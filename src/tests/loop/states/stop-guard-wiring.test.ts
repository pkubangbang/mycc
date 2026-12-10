import { readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * Wiring tests for the decision tree inside handleStop.
 *
 * The tree OWNS the hold: `crowdDistance === 0` releases, anything else keeps
 * the turn in COLLECT. Two exits run BEFORE the tree and never touch it — the
 * `#requestContinuation` short-circuit and "no pinned guard". Each case below
 * pins ONE of those outputs and would go red if the branch were gutted; none
 * of them may pass through handleStop's catch block.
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
const logMock = vi.fn();
vi.mock('../../../loop/agent-io.js', () => ({
  agentIO: {
    isNeglectedMode: () => false,
    log: (...args: unknown[]) => logMock(...args),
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
  turn: Record<string, never>;
}

describe('handleStop: the decision tree owns the hold', () => {
  let dir: string;
  let h: Harness;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'sgw-'));
    vi.spyOn(config, 'getSessionContext').mockReturnValue('test-session');
    vi.spyOn(config, 'getSessionDir').mockReturnValue(dir);
    const todo = new Todo();
    const notes: string[] = [];
    const briefs: string[] = [];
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
      hookExecutor: { resetTurn: vi.fn() }
    } as unknown as MachineEnv;
    h = { env, todo, notes, briefs, turn: {} };
    forkChatMock.mockReset();
    logMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function pinGuard(): { id: number; hash: string } {
    const a = h.todo.createTodo('Fix flaky test');
    h.todo.pinTodo(a.id, a.hash, true, 'the test passes');
    return { id: a.id, hash: h.todo.getItems().find((i) => i.id === a.id)!.hash };
  }

  function estimate(v: Record<string, unknown>): void {
    forkChatMock.mockResolvedValueOnce(JSON.stringify({ updates: [v] }));
  }

  function treeFile(): string {
    return path.join(dir, readdirSync(dir).find((f) => f.startsWith('stop-guard-tree_'))!);
  }

  it('holds: an estimator that reports no node at distance 0 keeps the turn in COLLECT', async () => {
    pinGuard();
    estimate({ hash: 'g0', distance: 2, approach: 'still working' });
    const r = await handleStop(h.env, h.turn as never, { assistantContent: 'done' } as never);
    expect(r).toBe(AgentState.COLLECT);
    expect(h.briefs.filter((b) => b.includes('STOP state error'))).toHaveLength(0);
    expect(h.notes.join('\n')).toContain('[STOP BLOCKED]');
    expect(forkChatMock).toHaveBeenCalledTimes(1);
  });

  it('releases when a node reaches distance 0', async () => {
    pinGuard();
    estimate({ hash: 'g0', distance: 0, artifacts: ['pnpm test: 3 passed'] });
    const r = await handleStop(h.env, h.turn as never, { assistantContent: 'done' } as never);
    expect(r).not.toBe(AgentState.COLLECT);
    expect(h.notes).toHaveLength(0);
  });

  it('#requestContinuation short-circuits to COLLECT with NO fork and no tree', async () => {
    const r = await handleStop(h.env, h.turn as never, {
      assistantContent: 'still working on it\n#requestContinuation'
    } as never);
    expect(r).toBe(AgentState.COLLECT);
    expect(forkChatMock).not.toHaveBeenCalled();
    expect(readdirSync(dir).filter((f) => f.startsWith('stop-guard-tree_'))).toHaveLength(0);
    // Display-only strip: the keyword never reaches the terminal line.
    expect(logMock).toHaveBeenCalledWith('still working on it');
  });

  it('the keyword short-circuit leaves a pinned guard in place (the paths are independent)', async () => {
    pinGuard();
    expect(
      await handleStop(h.env, h.turn as never, { assistantContent: 'more to do #requestContinuation' } as never)
    ).toBe(AgentState.COLLECT);
    expect(h.todo.getPreventStopTodos()).toHaveLength(1);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('no keyword, no pinned guard: the turn ends with zero LLM calls and no tree file', async () => {
    expect(await handleStop(h.env, h.turn as never, { assistantContent: 'done' } as never)).not.toBe(
      AgentState.COLLECT
    );
    expect(forkChatMock).not.toHaveBeenCalled();
    expect(readdirSync(dir).filter((f) => f.startsWith('stop-guard-tree_'))).toHaveLength(0);
  });

  it('creates the tree at the first held STOP and advances exactly one round per STOP', async () => {
    pinGuard();
    expect(readdirSync(dir).filter((f) => f.startsWith('stop-guard-tree_'))).toHaveLength(0);
    forkChatMock.mockResolvedValue(JSON.stringify({ updates: [] }));
    await handleStop(h.env, h.turn as never, { assistantContent: 'a' } as never);
    expect(JSON.parse(readFileSync(treeFile(), 'utf8')).round).toBe(1);
    await handleStop(h.env, h.turn as never, { assistantContent: 'b' } as never);
    expect(JSON.parse(readFileSync(treeFile(), 'utf8')).round).toBe(2);
  });

  it('saturation valve (option 丙): an estimator touching nothing for N rounds releases the turn', async () => {
    pinGuard();
    forkChatMock.mockResolvedValue(JSON.stringify({ updates: [] }));
    expect(await handleStop(h.env, h.turn as never, { assistantContent: 'a' } as never)).toBe(AgentState.COLLECT);
    expect(await handleStop(h.env, h.turn as never, { assistantContent: 'b' } as never)).toBe(AgentState.COLLECT);
    expect(await handleStop(h.env, h.turn as never, { assistantContent: 'c' } as never)).not.toBe(AgentState.COLLECT);
    expect(h.briefs.join('\n')).toContain('saturated');
  });

  it('a single touch resets the idle streak, so a working estimator is never cut off', async () => {
    pinGuard();
    forkChatMock.mockResolvedValue(JSON.stringify({ updates: [] }));
    await handleStop(h.env, h.turn as never, { assistantContent: 'a' } as never);
    await handleStop(h.env, h.turn as never, { assistantContent: 'b' } as never);
    forkChatMock.mockResolvedValueOnce(JSON.stringify({ updates: [{ hash: 'g0', distance: 2 }] }));
    expect(await handleStop(h.env, h.turn as never, { assistantContent: 'c' } as never)).toBe(AgentState.COLLECT);
    expect(JSON.parse(readFileSync(treeFile(), 'utf8')).idleRounds).toBe(0);
  });

  it('releases on a branch that already reached distance 0 (never re-pushed)', async () => {
    pinGuard();
    const { tree, file } = resolveTree(dir, 'the test passes');
    tree.root.distance = 0;
    writeTreeFile(file, tree);
    forkChatMock.mockResolvedValue(JSON.stringify({ updates: [] }));
    expect(await handleStop(h.env, h.turn as never, { assistantContent: 'done' } as never)).not.toBe(
      AgentState.COLLECT
    );
    expect(JSON.parse(readFileSync(treeFile(), 'utf8')).root.distance).toBe(0);
    expect(h.briefs.filter((b) => b.includes('STOP state error'))).toHaveLength(0);
  });
});
