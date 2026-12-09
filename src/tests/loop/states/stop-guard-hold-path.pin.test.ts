import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * PINNING TEST (pitfall c552ad0b05502a33): captures the CURRENT hold-path
 * behavior of the stop guard BEFORE any tree-based rewrite. If this file
 * fails after the refactor, the refactor changed observable hold behavior.
 *
 * Pinned invariants:
 *  - a held guard returns { held: true, guard: {id,name,condition}, reason }
 *    and stop.ts turns that into COLLECT (turn continues);
 *  - a not-held verdict or any evaluator malfunction returns { held: false }
 *    (fail-open) — the turn may stop;
 *  - a stale hash voids the verdict (fail-open);
 *  - one batched forkChat per STOP.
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

import { checkPreventStop } from '../../../loop/states/stop-prevent-stop.js';
import { Todo } from '../../../context/shared/todo.js';
import type { MachineEnv } from '../../../loop/state-machine.js';

function makeEnv(todo: Todo): MachineEnv {
  return {
    scope: 'main',
    triologue: { getMessages: () => [] },
    ctx: {
      todo,
      core: {
        escAware: async (op: (ac: AbortController) => Promise<string>) => op(new AbortController()),
        verbose: vi.fn(),
        brief: vi.fn()
      }
    }
  } as unknown as MachineEnv;
}

describe('PIN: current hold-path behavior of checkPreventStop', () => {
  let todo: Todo;
  let env: MachineEnv;

  beforeEach(() => {
    process.env.MYCC_VERIFIED_ENDING = 'false';
    todo = new Todo();
    env = makeEnv(todo);
    forkChatMock.mockReset();
  });

  it('held verdict → { held: true, guard, reason } in ONE batched call', async () => {
    const a = todo.createTodo('Fix flaky test');
    todo.pinTodo(a.id, a.hash, true, 'the test passes');
    const item = todo.getItems().find((i) => i.id === a.id)!;
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([{ id: a.id, hash: item.hash, held: true, reason: 'still fails' }])
    );
    const r = await checkPreventStop(env);
    expect(r).toEqual({
      held: true,
      guard: { id: a.id, name: 'Fix flaky test', condition: 'the test passes' },
      reason: 'still fails'
    });
    expect(forkChatMock).toHaveBeenCalledTimes(1);
  });

  it('not-held verdict → { held: false } (allow stop)', async () => {
    const a = todo.createTodo('Fix flaky test');
    todo.pinTodo(a.id, a.hash, true, 'the test passes');
    const item = todo.getItems().find((i) => i.id === a.id)!;
    forkChatMock.mockResolvedValueOnce(JSON.stringify([{ id: a.id, hash: item.hash, held: false }]));
    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it('stale hash voids the verdict → fail-open', async () => {
    const a = todo.createTodo('Fix flaky test');
    todo.pinTodo(a.id, a.hash, true, 'the test passes');
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([{ id: a.id, hash: 'stalehash', held: true, reason: 'x' }])
    );
    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it('forkChat throw → fail-open { held: false }', async () => {
    const a = todo.createTodo('Fix flaky test');
    todo.pinTodo(a.id, a.hash, true, 'the test passes');
    forkChatMock.mockRejectedValueOnce(new Error('endpoint down'));
    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it('non-JSON reply → fail-open { held: false }', async () => {
    const a = todo.createTodo('Fix flaky test');
    todo.pinTodo(a.id, a.hash, true, 'the test passes');
    forkChatMock.mockResolvedValueOnce('not json at all');
    expect((await checkPreventStop(env)).held).toBe(false);
  });
});
