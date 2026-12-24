import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * STOP-guard gate tests: `checkPreventStop()` and its escalation in STOP.
 *
 * The gate is a forkChat boundary, so forkChat and the loader are mocked; the
 * todo store is the REAL `Todo` class so the id+hash verification runs against
 * live items (a stub would let a wrong hash pass and hide the
 * anti-hallucination property this gate depends on).
 */

const forkChatMock = vi.fn();
vi.mock('../../../engine/chat-provider.js', () => ({
  forkChat: (...args: unknown[]) => forkChatMock(...args)
}));

vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => []) }
}));

// The guard fork now owns a caller-side spinner pair. Unmocked, the real
// module would start an 80ms interval writing cursor escapes into the test
// process's stdout. Mocking it also pins the ownership contract.
const startSpinnerMock = vi.fn();
const stopSpinnerMock = vi.fn();
vi.mock('../../../engine/chat-helpers.js', () => ({
  startSpinner: (...args: unknown[]) => startSpinnerMock(...args),
  stopSpinner: (...args: unknown[]) => stopSpinnerMock(...args)
}));

import { checkPreventStop } from '../../../loop/states/stop-prevent-stop.js';
import { parsePreventStopResult } from '../../../loop/states/stop-prevent-stop.js';
import { Todo } from '../../../context/shared/todo.js';
import { autoState } from '../../../loop/auto-state.js';
import type { MachineEnv } from '../../../loop/state-machine.js';

/** Minimal MachineEnv: real Todo + a fake triologue/ctx surface. */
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

/** Reply with a single verdict for `todo`, echoing its real hash. */
function reply(todo: Todo, id: number, held: boolean, reason?: string): void {
  const item = todo.getItems().find((i) => i.id === id)!;
  forkChatMock.mockResolvedValueOnce(JSON.stringify([{ id, hash: item.hash, held, ...(reason ? { reason } : {}) }]));
}

describe('checkPreventStop', () => {
  let todo: Todo;
  let env: MachineEnv;

  beforeEach(() => {
    // Pin the LEGACY guards-only behavior for this suite's zero-guard tests:
    // the Verified Ending flag defaults ON (zero guards then judge the final
    // report), so "no guard → no fork" holds only with the flag off. The
    // verified-ending-on cases get their own describe block below.
    process.env.MYCC_VERIFIED_ENDING = 'false';
    todo = new Todo();
    env = makeEnv(todo);
    forkChatMock.mockReset();
  });

  it('does nothing (no LLM call) when no todo carries a guard', async () => {
    todo.createTodo('plain task');
    const r = await checkPreventStop(env);
    expect(r.held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('ignores a guard on a non-pinned todo', async () => {
    const a = todo.createTodo('unpinned');
    todo.pinTodo(a.id, a.hash, false, 'should be cleared');
    const r = await checkPreventStop(env);
    expect(r.held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('HELDS the turn and reports the guard when the evaluator says held', async () => {
    const a = todo.createTodo('Fix the flaky test');
    todo.pinTodo(a.id, a.hash, true, 'the test passes');
    reply(todo, a.id, true, 'the test still fails');

    const r = await checkPreventStop(env);

    expect(r.held).toBe(true);
    expect(r.guard).toEqual({ id: a.id, name: 'Fix the flaky test', condition: 'the test passes' });
    expect(r.reason).toBe('the test still fails');
  });

  it('allows the stop when the evaluator says not held', async () => {
    const a = todo.createTodo('Fix the flaky test');
    todo.pinTodo(a.id, a.hash, true, 'the test passes');
    reply(todo, a.id, false);

    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it('batches ALL guards into ONE call', async () => {
    const a = todo.createTodo('A');
    const b = todo.createTodo('B');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    todo.pinTodo(b.id, b.hash, true, 'gb');
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([
        { id: a.id, hash: todo.getItems()[0].hash, held: false },
        { id: b.id, hash: todo.getItems()[1].hash, held: false }
      ])
    );

    await checkPreventStop(env);

    expect(forkChatMock).toHaveBeenCalledTimes(1);
  });

  it('reports the TOPMOST (lowest id) held guard when several hold', async () => {
    const a = todo.createTodo('A');
    const b = todo.createTodo('B');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    todo.pinTodo(b.id, b.hash, true, 'gb');
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([
        { id: b.id, hash: todo.getItems()[1].hash, held: true, reason: 'b' },
        { id: a.id, hash: todo.getItems()[0].hash, held: true, reason: 'a' }
      ])
    );

    const r = await checkPreventStop(env);
    expect(r.guard?.id).toBe(a.id);
    expect(r.reason).toBe('a');
  });

  it('discards a verdict whose HASH does not match (hallucination)', async () => {
    const a = todo.createTodo('A');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([{ id: a.id, hash: 'deadbeef', held: true, reason: 'fabricated' }])
    );

    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it('discards a verdict for an unknown id', async () => {
    const a = todo.createTodo('A');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    forkChatMock.mockResolvedValueOnce(JSON.stringify([{ id: 999, hash: 'x', held: true }]));

    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it('skips malformed entries but honours a valid sibling', async () => {
    const a = todo.createTodo('A');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([
        { id: 'nope', hash: 'x', held: true },
        { id: a.id, hash: todo.getItems()[0].hash, held: true }
      ])
    );

    expect((await checkPreventStop(env)).held).toBe(true);
  });

  it('FAILS OPEN when forkChat throws', async () => {
    const a = todo.createTodo('A');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    forkChatMock.mockRejectedValueOnce(new Error('endpoint down'));

    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it('FAILS OPEN on non-JSON output', async () => {
    const a = todo.createTodo('A');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    forkChatMock.mockResolvedValueOnce('the guard is HELD, trust me');

    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it('FAILS OPEN when ESC aborts the fork (escAware clean-up path)', async () => {
    const a = todo.createTodo('A');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    // Simulate the escAware clean-up branch: the operation never resolves to
    // text, the wrapper returns ''.
    (env.ctx.core as unknown as { escAware: unknown }).escAware = async (_op: unknown, onCleanUp: () => string) =>
      onCleanUp();
    forkChatMock.mockResolvedValueOnce('[]');

    expect((await checkPreventStop(env)).held).toBe(false);
  });

  it("never mutates the todo (releasing a guard is the agent's job)", async () => {
    const a = todo.createTodo('A');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    const before = JSON.stringify(todo.getItems());
    reply(todo, a.id, true);

    await checkPreventStop(env);

    expect(JSON.stringify(todo.getItems())).toBe(before);
  });

  it('PAINTS the wait: one spinner pair around the guard fork, start → fork → stop', async () => {
    const a = todo.createTodo('guarded');
    todo.pinTodo(a.id, a.hash, true, 'condition met');
    reply(todo, a.id, true);
    startSpinnerMock.mockClear();
    stopSpinnerMock.mockClear();

    await checkPreventStop(env);

    // forkChat is permanently noSpinner and retryChat stopped its own spinner
    // before STOP, so the guard was judged against a completely blank terminal.
    // A held guard deliberately does not return to the prompt, so a silent wait
    // here reads as a hang.
    expect(startSpinnerMock).toHaveBeenCalledTimes(1);
    expect(stopSpinnerMock).toHaveBeenCalledTimes(1);
    const startedAt = startSpinnerMock.mock.invocationCallOrder[0];
    const forkedAt = forkChatMock.mock.invocationCallOrder[0];
    const stoppedAt = stopSpinnerMock.mock.invocationCallOrder[0];
    expect(startedAt).toBeLessThan(forkedAt);
    expect(forkedAt).toBeLessThan(stoppedAt);
  });

  it('stops the spinner on a FAILING fork (no leaked line at STOP)', async () => {
    const a = todo.createTodo('guarded');
    todo.pinTodo(a.id, a.hash, true, 'condition met');
    forkChatMock.mockRejectedValueOnce(new Error('provider down'));
    startSpinnerMock.mockClear();
    stopSpinnerMock.mockClear();

    expect((await checkPreventStop(env)).held).toBe(false); // fail-open
    expect(startSpinnerMock).toHaveBeenCalledTimes(1);
    expect(stopSpinnerMock).toHaveBeenCalledTimes(1);
  });

  it('spends NO spinner when there is nothing to judge', async () => {
    todo.createTodo('plain task');
    startSpinnerMock.mockClear();
    stopSpinnerMock.mockClear();

    await checkPreventStop(env);

    expect(startSpinnerMock).not.toHaveBeenCalled();
    expect(stopSpinnerMock).not.toHaveBeenCalled();
  });

  it('runs the guard fork on the tight budget, not the loop defaults', async () => {
    const a = todo.createTodo('guarded');
    todo.pinTodo(a.id, a.hash, true, 'condition met');
    reply(todo, a.id, true);

    await checkPreventStop(env);

    // Minutes of held STOP on a hung endpoint would be indistinguishable from
    // a dead process, and every failure path is fail-open anyway.
    const cfg = forkChatMock.mock.calls[0][5] as Record<string, number>;
    expect(cfg).toBeDefined();
    expect(cfg.firstTokenTimeoutMs).toBeLessThanOrEqual(10_000);
    expect(cfg.responseTimeoutMs).toBeLessThanOrEqual(30_000);
    expect(cfg.maxRetries).toBeLessThanOrEqual(1);
  });
});

describe('checkPreventStop — STALL PREVENTION (ending classification)', () => {
  let todo: Todo;
  let env: MachineEnv;

  /** Reply with a single verdict carrying an `ending` classification. */
  function replyEnding(
    t: Todo,
    id: number,
    held: boolean,
    ending?: 'complete' | 'blocked' | 'question',
    reason?: string
  ): void {
    const item = t.getItems().find((i) => i.id === id)!;
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([
        {
          id,
          hash: item.hash,
          held,
          ...(ending ? { ending } : {}),
          ...(reason ? { reason } : {})
        }
      ])
    );
  }

  beforeEach(() => {
    process.env.MYCC_VERIFIED_ENDING = 'false';
    todo = new Todo();
    env = makeEnv(todo);
    forkChatMock.mockReset();
  });

  it('STALLS: question-ending with the goal unmet holds the turn (stall:true)', async () => {
    const a = todo.createTodo('Migrate the schema');
    todo.pinTodo(a.id, a.hash, true, 'schema is migrated and tests pass');
    // Evaluator cannot affirm the goal met (held:true) AND the final message
    // is a backward-ask → this is the stall the feature exists to prevent.
    replyEnding(todo, a.id, true, 'question', 'asked which migration to run');

    const r = await checkPreventStop(env);
    expect(r.held).toBe(true);
    expect(r.stall).toBe(true);
    expect(r.guard?.id).toBe(a.id);
  });

  it('STALLS when the goal is not verifiably met and the ending is a question', async () => {
    // The critical regression case: a question-ending must not slip through
    // when the goal is unmet. held:true (not verifiably met) + question → stall.
    const a = todo.createTodo('Migrate the schema');
    todo.pinTodo(a.id, a.hash, true, 'schema is migrated');
    replyEnding(todo, a.id, true, 'question');
    expect((await checkPreventStop(env)).stall).toBe(true);
  });

  it('ALLOWS the stop: question-ending WITH the goal verifiably met (held:false)', async () => {
    const a = todo.createTodo('Migrate the schema');
    todo.pinTodo(a.id, a.hash, true, 'schema is migrated');
    // Goal met (held:false) → a trailing question is fine; no stall.
    replyEnding(todo, a.id, false, 'question');

    const r = await checkPreventStop(env);
    expect(r.held).toBe(false);
    expect(r.stall).toBeUndefined();
  });

  it('ALLOWS the stop: blocked-ending (hard blocker) is a legitimate stop even with the goal unmet', async () => {
    const a = todo.createTodo('Migrate the schema');
    todo.pinTodo(a.id, a.hash, true, 'schema is migrated');
    // Goal unmet (held:true) but the agent declared a HARD blocker → the turn
    // MUST be allowed to end: 'blocked' short-circuits and overrides held.
    replyEnding(todo, a.id, true, 'blocked', 'need the production DB password');

    const r = await checkPreventStop(env);
    // held:false (stop allowed), no stall — the gate does not deflect a real blocker.
    expect(r.held).toBe(false);
    expect(r.stall).toBeUndefined();
  });

  it('a blocked guard does not release OTHER guards that still hold', async () => {
    const a = todo.createTodo('Blocked task');
    const b = todo.createTodo('Unfinished task');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    todo.pinTodo(b.id, b.hash, true, 'gb');
    const items = todo.getItems();
    // a declares a hard blocker (allowed to stop); b is goal-unmet + complete
    // (still holds). The blocked verdict must not mask b's hold.
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([
        { id: a.id, hash: items[0].hash, held: true, ending: 'blocked' },
        { id: b.id, hash: items[1].hash, held: true, ending: 'complete' }
      ])
    );

    const r = await checkPreventStop(env);
    expect(r.held).toBe(true);
    expect(r.guard?.id).toBe(b.id); // b is the one reported, not the blocked a
    expect(r.stall).toBeUndefined();
  });

  it('complete-ending with the goal unmet is a plain goal-unmet hold (no stall)', async () => {
    const a = todo.createTodo('Migrate the schema');
    todo.pinTodo(a.id, a.hash, true, 'schema is migrated');
    replyEnding(todo, a.id, true, 'complete');

    const r = await checkPreventStop(env);
    expect(r.held).toBe(true);
    expect(r.stall).toBeUndefined();
  });

  it('FAILS OPEN to legacy held-only behavior when `ending` is absent', async () => {
    const a = todo.createTodo('Migrate the schema');
    todo.pinTodo(a.id, a.hash, true, 'schema is migrated');
    // No `ending` field (older model / unparseable) → fall back to `held`.
    replyEnding(todo, a.id, false, undefined);

    const r = await checkPreventStop(env);
    expect(r.held).toBe(false);
    expect(r.stall).toBeUndefined();
  });

  it('FAILS OPEN when `ending` is an unexpected value (not one of the three)', async () => {
    const a = todo.createTodo('Migrate the schema');
    todo.pinTodo(a.id, a.hash, true, 'schema is migrated');
    const item = todo.getItems()[0];
    forkChatMock.mockResolvedValueOnce(JSON.stringify([{ id: a.id, hash: item.hash, held: false, ending: 'maybe' }]));

    const r = await checkPreventStop(env);
    expect(r.held).toBe(false);
    expect(r.stall).toBeUndefined();
  });
});

describe('checkPreventStop — zero-guard arming (auto unconditional, tailslug additional)', () => {
  let todo: Todo;
  let env: MachineEnv;

  /** The closing declaration that arms the check in INTERACTIVE mode. */
  const DECLARED = 'Still working on it. #requestContinuation';

  beforeEach(() => {
    // Flag ON — the zero-guard check is live; the MODE decides arming.
    delete process.env.MYCC_VERIFIED_ENDING;
    todo = new Todo();
    env = makeEnv(todo);
    forkChatMock.mockReset();
    autoState.setAuto(false);
  });

  afterEach(() => {
    autoState.setAuto(false);
    process.env.MYCC_VERIFIED_ENDING = 'false';
  });

  it('ARMS in AUTO mode with no tailslug — the regression lock', async () => {
    // The audited party must not decide whether the reply is audited: a model
    // that believes it is done answers "complete" with no tailslug, and in auto
    // that used to park the loop in AWAIT on a half-finished turn.
    autoState.setAuto(true);
    forkChatMock.mockResolvedValueOnce(JSON.stringify([{ id: 0, hash: '', held: true, ending: 'partial' }]));

    const r = await checkPreventStop(env, 'All done, everything passes.');

    expect(forkChatMock).toHaveBeenCalledTimes(1);
    expect(r.held).toBe(true);
    expect(r.partial).toBe(true);
  });

  it('does NOT arm in INTERACTIVE mode without the tailslug (no fork, no hold)', async () => {
    const r = await checkPreventStop(env, 'All done, everything passes.');
    expect(r.held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('does NOT arm in INTERACTIVE mode when the tailslug is mid-body', async () => {
    const r = await checkPreventStop(env, 'Use #requestContinuation if unfinished.');
    expect(r.held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('does NOT arm in INTERACTIVE mode when no final content is supplied at all', async () => {
    expect((await checkPreventStop(env)).held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('ARMS on the closing tailslug in INTERACTIVE mode', async () => {
    const withPartial = () =>
      forkChatMock.mockImplementation(async () =>
        JSON.stringify([{ id: 0, hash: '', held: true, ending: 'partial' }])
      );

    // Baseline: no tailslug → the gate must not even fork.
    expect((await checkPreventStop(env, 'All done, everything passes.')).held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();

    withPartial();
    const r = await checkPreventStop(env, DECLARED);
    expect(forkChatMock).toHaveBeenCalledTimes(1);
    expect(r.held).toBe(true);
    expect(r.partial).toBe(true);
  });

  it('ALLOWS the stop when the declared ending is verified complete', async () => {
    forkChatMock.mockResolvedValueOnce(
      JSON.stringify([{ id: 0, hash: '', held: false, ending: 'complete', completeness: { verdict: 'verified' } }])
    );
    expect((await checkPreventStop(env, DECLARED)).held).toBe(false);
  });

  it('ALLOWS the stop on a declared hard blocker', async () => {
    forkChatMock.mockResolvedValueOnce(JSON.stringify([{ id: 0, hash: '', held: true, ending: 'blocked' }]));
    expect((await checkPreventStop(env, DECLARED)).held).toBe(false);
  });

  it('does NOT arm for a teammate scope, even in AUTO mode', async () => {
    autoState.setAuto(true);
    const teammateEnv = { ...env, scope: 'teammate' } as unknown as MachineEnv;
    expect((await checkPreventStop(teammateEnv, DECLARED)).held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('does NOT arm when the VERIFIED_ENDING flag is off, even in AUTO mode', async () => {
    autoState.setAuto(true);
    process.env.MYCC_VERIFIED_ENDING = 'false';
    expect((await checkPreventStop(env, DECLARED)).held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('a pinned guard still holds WITHOUT the tailslug (declared guards are independent)', async () => {
    const a = todo.createTodo('A');
    todo.pinTodo(a.id, a.hash, true, 'ga');
    reply(todo, a.id, true);
    const r = await checkPreventStop(env, 'Everything is done.');
    expect(r.held).toBe(true);
    expect(r.guard?.id).toBe(a.id);
  });
});

/**
 * THE ALLOW-SIDE CONTRACT.
 *
 * A declared `#requestContinuation` that the evaluator ALLOWS must not come
 * back as a bare "no hold": the model declared "not finished", nothing pushed
 * back, and a silent allow is exactly what it reads as human consent. The
 * result therefore names WHICH judgment allowed the ending, and only on a
 * declared continuation — an ordinary turn end stays silent.
 */
describe('checkPreventStop — allow side (`continued`)', () => {
  let todo: Todo;
  let env: MachineEnv;

  /** The closing declaration that opens the gate in INTERACTIVE mode. */
  const DECLARED = 'Still working on it. #requestContinuation';

  beforeEach(() => {
    delete process.env.MYCC_VERIFIED_ENDING; // zero-guard check live
    todo = new Todo();
    env = makeEnv(todo);
    forkChatMock.mockReset();
    autoState.setAuto(false);
  });

  afterEach(() => {
    autoState.setAuto(false);
    process.env.MYCC_VERIFIED_ENDING = 'false';
  });

  const verdict = (v: Record<string, unknown>) => {
    forkChatMock.mockResolvedValueOnce(JSON.stringify([{ id: 0, hash: '', held: false, ...v }]));
  };

  it('reports the VERIFIED-COMPLETE allow', async () => {
    verdict({ ending: 'complete', completeness: { verdict: 'verified' } });
    const r = await checkPreventStop(env, DECLARED);
    expect(r.held).toBe(false);
    expect(r.continued).toEqual({ by: 'verified complete' });
  });

  it('reports the CONVERSATIONAL allow', async () => {
    verdict({ ending: 'complete', requestKind: 'conversational' });
    const r = await checkPreventStop(env, DECLARED);
    expect(r.held).toBe(false);
    expect(r.continued).toEqual({ by: 'conversational' });
  });

  it('reports the BLOCKED allow', async () => {
    verdict({ ending: 'blocked' });
    const r = await checkPreventStop(env, DECLARED);
    expect(r.held).toBe(false);
    expect(r.continued).toEqual({ by: 'blocked' });
  });

  it('stays SILENT when the tailslug is mid-body (the gate never armed)', async () => {
    const r = await checkPreventStop(env, 'Use #requestContinuation if unfinished.');
    expect(r.continued).toBeUndefined();
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('stays SILENT on an ordinary AUTO turn end with no declaration', async () => {
    // The gate arms because the turn parks, not because the model declared
    // anything: there is no "I asked to continue" to answer, so a note would be
    // noise on every conversational auto turn.
    autoState.setAuto(true);
    verdict({ ending: 'complete', requestKind: 'conversational' });
    const r = await checkPreventStop(env, 'Here is the explanation.');
    expect(r.held).toBe(false);
    expect(r.continued).toBeUndefined();
  });

  it('reports NO allow when the ending is held (a hold outranks the allow)', async () => {
    verdict({ ending: 'partial', reason: 'still to do: X' });
    const r = await checkPreventStop(env, DECLARED);
    expect(r.held).toBe(true);
    expect(r.partial).toBe(true);
    expect(r.continued).toBeUndefined();
  });

  it('names a by value the STOP note can branch on, and nothing else', async () => {
    // The STOP note quotes `by` verbatim; an unexpected value there would
    // render a note about an allow that never happened.
    verdict({ ending: 'complete', completeness: { verdict: 'verified' } });
    const r = await checkPreventStop(env, DECLARED);
    expect(Object.keys(r.continued ?? {})).toEqual(['by']);
    expect(['verified complete', 'conversational', 'blocked']).toContain(r.continued!.by);
  });
});

describe('checkPreventStop — conversational widening (the AUTO spin fix)', () => {
  let todo: Todo;
  let env: MachineEnv;

  /** AUTO arms the zero-guard check; the verdict below is the subject. */
  const AUTO = 'Here is the explanation you asked for.';

  beforeEach(() => {
    delete process.env.MYCC_VERIFIED_ENDING;
    todo = new Todo();
    env = makeEnv(todo);
    forkChatMock.mockReset();
    autoState.setAuto(true); // arms on every turn end — the spin-prone path
  });

  afterEach(() => {
    autoState.setAuto(false);
    process.env.MYCC_VERIFIED_ENDING = 'false';
  });

  /** One verdict, as the evaluator would return it. */
  const verdict = (v: Record<string, unknown>) => {
    forkChatMock.mockResolvedValueOnce(JSON.stringify([{ id: 0, hash: '', held: false, ...v }]));
  };

  it('ALLOWS the stop for a conversational request answered without any tool act', async () => {
    // The regression this widening exists for: an answer has no ACT to show, so
    // the three-part test can never pass — holding here would spin
    // COLLECT↔STOP forever (no counter, no cap) on every ordinary reply.
    verdict({ ending: 'complete', requestKind: 'conversational' });

    const r = await checkPreventStop(env, AUTO);

    expect(forkChatMock).toHaveBeenCalledTimes(1);
    expect(r.held).toBe(false);
  });

  it('STILL HOLDS an action request whose completion is unverified', async () => {
    // The gate must keep auditing real work: 'action' + bare claim is a hold.
    verdict({ ending: 'complete', requestKind: 'action', completeness: { verdict: 'unverified' } });

    const r = await checkPreventStop(env, 'I ran the tests and everything passes.');

    expect(r.held).toBe(true);
    expect(r.partial).toBe(true);
  });

  it('ALLOWS the stop for an action request verified against artifacts', async () => {
    verdict({ ending: 'complete', requestKind: 'action', completeness: { verdict: 'verified' } });
    expect((await checkPreventStop(env, 'All green.')).held).toBe(false);
  });

  it('is STRICTLY ADDITIVE: an absent requestKind decides exactly as before', async () => {
    // Pre-widening reply shape — unverified complete with no requestKind must
    // still hold. If this ever passes through, the change stopped being additive.
    verdict({ ending: 'complete', completeness: { verdict: 'unverified' } });
    expect((await checkPreventStop(env, AUTO)).held).toBe(true);
  });

  it('does not relax an ACTION reading smuggled into a conversational request', async () => {
    // Only the exact 'conversational' value relaxes; an unknown value falls back
    // to the strict rule (fail-closed on the field itself).
    verdict({ ending: 'complete', requestKind: 'chatty' });
    expect((await checkPreventStop(env, AUTO)).held).toBe(true);
  });

  it('a conversational request that leaves work OPEN still holds', async () => {
    // Widening keys on the ASK, never on the ending: a partial report holds.
    verdict({ ending: 'partial', requestKind: 'conversational', reason: 'still to do: X' });
    const r = await checkPreventStop(env, AUTO);
    expect(r.held).toBe(true);
    expect(r.partial).toBe(true);
  });

  it('a conversational request ending in a backward-ask is still a stall', async () => {
    verdict({ ending: 'question', requestKind: 'conversational', held: true });
    const r = await checkPreventStop(env, AUTO);
    expect(r.held).toBe(true);
    expect(r.stall).toBe(true);
  });
});

describe('parsePreventStopResult — non-string fail-open', () => {
  it('returns null on a non-string input instead of throwing', () => {
    expect(parsePreventStopResult(undefined as unknown as string)).toBeNull();
    expect(parsePreventStopResult(null as unknown as string)).toBeNull();
  });
});
