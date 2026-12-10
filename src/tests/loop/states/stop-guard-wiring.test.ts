import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * Wiring tests for the tree guard inside handleStop.
 *
 * The tree guard is ADVISORY for the hold (the guarded evaluator owns it) but
 * its state machine is real: the file appears at the first STOP, advances one
 * round per STOP, and releases on its own when a branch has reached distance
 * 0. Each case below pins ONE of those outputs and would go red if the tree
 * branch were gutted; none of them may pass through handleStop's catch block.
 */

const forkChatMock = vi.fn();
vi.mock('../../../engine/chat-provider.js', () => ({
  forkChat: (...args: unknown[]) => forkChatMock(...args)
}));
vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => []) }
}));
vi.mock('../../../engine/chat-helpers.js', () => ({
  startSpinner: vi.fn(),
  stopSpinner: vi.fn()
}));
vi.mock('../../../loop/agent-io.js', () => ({
  agentIO: {
    isNeglectedMode: () => false,
    log: vi.fn(),
    flushOutput: vi.fn(),
    setNeglectedMode: vi.fn()
  }
}));
vi.mock('../../../loop/auto-state.js', () => ({
  autoState: { getAuto: () => false, setAuto: vi.fn(), isAuto: () => false }
}));

import * as config from '../../../config.js';
import { handleStop } from '../../../loop/states/stop.js';
import { AgentState } from '../../../loop/state-machine.js';
import type { MachineEnv } from '../../../loop/state-machine.js';
import { Todo } from '../../../context/shared/todo.js';
import { resolveTree, writeTreeFile } from '../../../loop/states/stop-guard-tree.js';

interface Harness {
  env: MachineEnv;
  todo: Todo;
  notes: string[];
  briefs: string[];
  turn: { verifiedEndingHolds: number; preventStopHolds?: Record<number, number> };
}

describe('handleStop: the tree guard file is live, its hold is advisory', () => {
  let dir: string;
  let h: Harness;
  let previousVerifiedEnding: string | undefined;

  beforeEach(() => {
    previousVerifiedEnding = process.env.MYCC_VERIFIED_ENDING;
    process.env.MYCC_VERIFIED_ENDING = 'false';
    dir = mkdtempSync(path.join(os.tmpdir(), 'sgw-'));
    vi.spyOn(config, 'getSessionContext').mockReturnValue('test-session');
    vi.spyOn(config, 'getSessionDir').mockReturnValue(dir);
    const todo = new Todo();
    const notes: string[] = [];
    const briefs: string[] = [];
    const turn = { verifiedEndingHolds: 0 } as Harness['turn'];
    const env = {
      scope: 'main',
      triologue: {
        getMessages: () => [],
        getMessagesRaw: () => [],
        getLastRole: () => 'assistant',
        note: (_category: string, message: string) => notes.push(message)
      },
      ctx: {
        todo,
        team: { listTeammates: () => [], awaitTeammates: async () => 'awaiting' },
        core: {
          escAware: async (op: (ac: AbortController) => Promise<string>) => op(new AbortController()),
          verbose: vi.fn(),
          brief: (_level: string, _tool: string, message: string) => briefs.push(message)
        }
      },
      sequence: { markPromptBoundary: vi.fn(), incrementTotalTurns: vi.fn() },
      hookExecutor: { resetTurn: vi.fn() },
    } as unknown as MachineEnv;
    h = { env, todo, notes, briefs, turn };
    forkChatMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    if (previousVerifiedEnding === undefined) delete process.env.MYCC_VERIFIED_ENDING;
    else process.env.MYCC_VERIFIED_ENDING = previousVerifiedEnding;
  });

  function pinGuard(): { id: number; hash: string } {
    const a = h.todo.createTodo('Fix flaky test');
    h.todo.pinTodo(a.id, a.hash, true, 'the test passes');
    return { id: a.id, hash: h.todo.getItems().find((i) => i.id === a.id)!.hash };
  }

  function verdict(v: Record<string, unknown>): void {
    forkChatMock.mockResolvedValueOnce(JSON.stringify([v]));
  }

  function treeFile(): string {
    return path.join(dir, readdirSync(dir).find((f) => f.startsWith('stop-guard-tree_'))!);
  }

  const chat = { assistantContent: 'done' } as never;

  it('keeps the hold with the evaluator: COLLECT, no error brief, hold counted per guard', async () => {
    const g = pinGuard();
    verdict({ id: g.id, hash: g.hash, held: true, reason: 'test still fails', ending: 'partial' });
    expect(await handleStop(h.env, h.turn as never, chat)).toBe(AgentState.COLLECT);
    expect(h.briefs.filter((b) => b.includes('STOP state error'))).toHaveLength(0);
    expect(h.turn.preventStopHolds?.[g.id]).toBe(1);
    expect(h.notes.join('\n')).toContain('test still fails');
  });

  it('lets the turn end when the evaluator releases, even though the tree holds', async () => {
    const g = pinGuard();
    verdict({ id: g.id, hash: g.hash, held: false, ending: 'complete', completeness: { verdict: 'verified' } });
    expect(await handleStop(h.env, h.turn as never, chat)).not.toBe(AgentState.COLLECT);
    expect(h.briefs.filter((b) => b.includes('STOP state error'))).toHaveLength(0);
    // A hold owned ONLY by the tree is silent on purpose: no SYSTEM note, no
    // brief. The tree is advisory (its anyZero has no authority over a
    // human-declared guard), so a tree hold must not surface as a hold to the
    // agent or the user — the evaluator's release ends the turn as if the tree
    // did not exist. Pinned here so "invisible" stays a decision, not an
    // accident; see docs/loop/stop-guard-mental-model.md (Status section).
    expect(h.notes).toHaveLength(0);
    expect(h.briefs).toHaveLength(0);
  });

  it('creates the tree at the first STOP and advances exactly one round per STOP', async () => {
    const g = pinGuard();
    expect(readdirSync(dir).filter((f) => f.startsWith('stop-guard-tree_'))).toHaveLength(0);
    forkChatMock.mockResolvedValue(
      JSON.stringify([
        { id: g.id, hash: g.hash, held: false, ending: 'complete', completeness: { verdict: 'verified' } }
      ])
    );
    await handleStop(h.env, h.turn as never, chat);
    expect(JSON.parse(readFileSync(treeFile(), 'utf8')).round).toBe(1);
    await handleStop(h.env, h.turn as never, chat);
    expect(JSON.parse(readFileSync(treeFile(), 'utf8')).round).toBe(2);
  });

  it('releases on a branch that already reached distance 0 (never re-pushed, no tree hold)', async () => {
    const g = pinGuard();
    const { tree, file } = resolveTree(dir, 'the test passes');
    tree.root.distance = 0;
    writeTreeFile(file, tree);
    verdict({ id: g.id, hash: g.hash, held: true, reason: 'evaluator reason', ending: 'partial' });
    await handleStop(h.env, h.turn as never, chat);
    expect(JSON.parse(readFileSync(treeFile(), 'utf8')).root.distance).toBe(0);
    // The tree released (it never held), so its own note sentence is absent.
    expect(h.notes.join('\n')).not.toContain('Direction from the session tree:');
    expect(h.briefs.filter((b) => b.includes('STOP state error'))).toHaveLength(0);
    expect(h.notes.join('\n')).toContain('evaluator reason');
  });

  it('never runs the tree code without a pinned guard', async () => {
    expect(await handleStop(h.env, h.turn as never, chat)).not.toBe(AgentState.COLLECT);
    expect(h.briefs.filter((b) => b.includes('STOP state error'))).toHaveLength(0);
    expect(readdirSync(dir).filter((f) => f.startsWith('stop-guard-tree_'))).toHaveLength(0);
  });
});
