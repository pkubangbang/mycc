import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * Estimator tests: `estimateTree()` / `parseTreeEstimate()` /
 * `applyTreeEstimate()`.
 *
 * This module no longer decides the stop — it reports per-node distances and
 * the caller turns them into `crowdDistance === 0`. So the contracts pinned
 * here are the ESTIMATOR's: one batched fork, one spinner pair owned by the
 * caller, the tight retry budget, fail-open on every malfunction, and the
 * touch semantics the saturation valve in stop.ts relies on.
 */

const forkChatMock = vi.fn();
vi.mock('../../../engine/chat-provider.js', () => ({
  forkChat: (...args: unknown[]) => forkChatMock(...args)
}));

vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => []) }
}));

// The fork owns a caller-side spinner pair. Unmocked, the real module would
// start an interval writing cursor escapes into the test process's stdout.
const startSpinnerMock = vi.fn();
const stopSpinnerMock = vi.fn();
vi.mock('../../../engine/chat-helpers.js', () => ({
  startSpinner: (...args: unknown[]) => startSpinnerMock(...args),
  stopSpinner: (...args: unknown[]) => stopSpinnerMock(...args)
}));

import {
  applyTreeEstimate,
  estimateTree,
  parseTreeEstimate
} from '../../../loop/states/stop-prevent-stop.js';
import type { DecisionTree } from '../../../loop/states/stop-guard-tree.js';
import type { MachineEnv } from '../../../loop/state-machine.js';

/** Minimal MachineEnv: a fake triologue/ctx surface (the todo is not read). */
function makeEnv(esc = false): MachineEnv {
  return {
    scope: 'main',
    triologue: {
      getMessages: () => [],
      getMessagesRaw: () => [],
      getLastRole: () => 'assistant',
      note: vi.fn()
    },
    ctx: {
      todo: { getPreventStopTodos: () => [] },
      core: {
        escAware: async (op: (ac: AbortController) => Promise<string>) =>
          esc ? '' : op(new AbortController()),
        verbose: vi.fn(),
        brief: vi.fn()
      }
    }
  } as unknown as MachineEnv;
}

function tree(): DecisionTree {
  return {
    round: 3,
    root: { hash: 'g0', goal: 'tests pass', distance: 2, status: 'open', updatedRound: 2 },
    nodes: [
      { hash: 'a1', parentHash: 'g0', approach: 'fix flaky', distance: 3, updatedRound: 2 },
      { hash: 'a2', parentHash: 'g0', approach: 'rerun', distance: 1, updatedRound: 3 }
    ]
  };
}

describe('estimateTree', () => {
  let env: MachineEnv;

  beforeEach(() => {
    env = makeEnv();
    forkChatMock.mockReset();
    startSpinnerMock.mockReset();
    stopSpinnerMock.mockReset();
  });

  it('sends ONE batched fork and returns the parsed touches', async () => {
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify({ updates: [{ hash: 'a1', distance: 0, artifacts: ['pnpm test: 3 passed'] }] })
    );
    const estimate = await estimateTree(env, tree(), 'tests pass');
    expect(forkChatMock).toHaveBeenCalledTimes(1);
    expect(estimate.updates).toHaveLength(1);
    // The tree, its round and the goal are all carried in the prompt.
    const prompt = forkChatMock.mock.calls[0][2] as string;
    expect(prompt).toContain('"hash": "a2"');
    expect(prompt).toContain('Working round: 3');
    expect(prompt).toContain('"tests pass"');
  });

  it('paints the wait: one spinner pair, start → fork → stop', async () => {
    forkChatMock.mockResolvedValueOnce(JSON.stringify({ updates: [] }));
    await estimateTree(env, tree(), 'tests pass');
    expect(startSpinnerMock).toHaveBeenCalledTimes(1);
    expect(stopSpinnerMock).toHaveBeenCalledTimes(1);
  });

  it('stops the spinner on a FAILING fork (no leaked line at STOP)', async () => {
    forkChatMock.mockRejectedValueOnce(new Error('endpoint down'));
    await estimateTree(env, tree(), 'tests pass');
    expect(stopSpinnerMock).toHaveBeenCalledTimes(1);
  });

  it('runs on the tight budget, not the loop defaults', async () => {
    forkChatMock.mockResolvedValueOnce(JSON.stringify({ updates: [] }));
    await estimateTree(env, tree(), 'tests pass');
    const retry = forkChatMock.mock.calls[0][5] as Record<string, unknown>;
    expect(retry['firstTokenTimeoutMs']).toBe(10_000);
    expect(retry['responseTimeoutMs']).toBe(30_000);
    expect(retry['maxRetries']).toBe(1);
  });

  it('FAILS OPEN to no touches when forkChat throws', async () => {
    forkChatMock.mockRejectedValueOnce(new Error('endpoint down'));
    expect((await estimateTree(env, tree(), 'g')).updates).toEqual([]);
  });

  it('FAILS OPEN to no touches on non-JSON output', async () => {
    forkChatMock.mockResolvedValueOnce('not json at all');
    expect((await estimateTree(env, tree(), 'g')).updates).toEqual([]);
  });

  it('FAILS OPEN when ESC aborts the fork (escAware path)', async () => {
    const escEnv = makeEnv(true);
    expect((await estimateTree(escEnv, tree(), 'g')).updates).toEqual([]);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('never mutates the todo (releasing a guard is the agent\'s job)', async () => {
    const todo = { getPreventStopTodos: vi.fn(() => []) };
    const stub = { ...makeEnv(), ctx: { ...makeEnv().ctx, todo } } as unknown as MachineEnv;
    forkChatMock.mockResolvedValueOnce(JSON.stringify({ updates: [] }));
    await estimateTree(stub, tree(), 'g');
    expect(todo.getPreventStopTodos).not.toHaveBeenCalled();
  });
});

describe('parseTreeEstimate', () => {
  it('drops entries without a usable hash/distance and keeps the rest', () => {
    const parsed = parseTreeEstimate(
      JSON.stringify({
        updates: [
          { hash: 'a1', distance: 2.5 },
          { hash: 'a2' },
          { distance: 1 },
          { hash: 'a3', distance: -1 },
          { hash: 'a4', distance: 0, child: { approach: 'new direction' } }
        ]
      })
    )!;
    expect(parsed.updates.map((u) => u.hash)).toEqual(['a1', 'a4']);
    expect(parsed.updates[1].child).toEqual({ approach: 'new direction' });
  });

  it('extracts the object out of surrounding prose', () => {
    const parsed = parseTreeEstimate('here you go {"updates": [{"hash": "g0", "distance": 0}]} done')!;
    expect(parsed.updates).toHaveLength(1);
  });

  it('returns null on a non-array `updates` and on non-string input', () => {
    expect(parseTreeEstimate('{"updates": 3}')).toBeNull();
    expect(parseTreeEstimate(undefined as unknown as string)).toBeNull();
  });
});

describe('applyTreeEstimate', () => {
  it('writes the distances, stamps the working round and reports the touched hashes', () => {
    const t = tree();
    const touched = applyTreeEstimate(t, {
      updates: [{ hash: 'a1', distance: 0, artifacts: ['pnpm test: 3 passed'] }],
      touched: ['a1'],
      unknownHashes: []
    });
    expect(touched).toEqual(['a1']);
    expect(t.nodes[0].distance).toBe(0);
    expect(t.nodes[0].updatedRound).toBe(3);
    expect(t.nodes[0].artifacts).toEqual(['pnpm test: 3 passed']);
  });

  it('drops a hash the tree does not know, never attaching it nowhere', () => {
    const t = tree();
    const touched = applyTreeEstimate(t, {
      updates: [{ hash: 'nope', distance: 0 }],
      touched: ['nope'],
      unknownHashes: []
    });
    expect(touched).toEqual([]);
    expect(t.nodes).toHaveLength(2);
  });

  it('never overwrites the root goal: the guard text owns it', () => {
    const t = tree();
    applyTreeEstimate(t, {
      updates: [{ hash: 'g0', distance: 1, approach: 'ignore the goal' }],
      touched: ['g0'],
      unknownHashes: []
    });
    expect(t.root.goal).toBe('tests pass');
    expect(t.root.approach).toBeUndefined();
  });

  it('attaches an optional child direction under its parent', () => {
    const t = tree();
    const touched = applyTreeEstimate(t, {
      updates: [{ hash: 'a1', distance: 2, child: { approach: 'patch the fixture' } }],
      touched: [],
      unknownHashes: []
    });
    const child = t.nodes.find((n) => n.approach === 'patch the fixture')!;
    expect(child.parentHash).toBe('a1');
    expect(child.distance).toBe(1);
    expect(touched).toContain(child.hash);
  });
});
