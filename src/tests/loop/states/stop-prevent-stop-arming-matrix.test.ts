import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * stop-prevent-stop-arming-matrix.test.ts — the two zero-guard ARMING cases the
 * main gate suite does not cover.
 *
 * Both cases are about WHO arms the inferred check, never about the verdict:
 * what the evaluator answers is mocked away, so a change to the verdict rule
 * does not turn these into false failures.
 *
 *   1. AUTO mode arms with NO final content at all. The arming rule reads
 *      `autoState.getAuto() || end.name === 'requestContinuation'`; with auto on,
 *      the second operand must be irrelevant — including when the caller has no
 *      text to pass. PASSES today.
 *
 *   2. INTERACTIVE mode arms on a CRLF-terminated closing tailslug. The tail of
 *      the closing rule must accept EVERY character a producer or transport can
 *      leave after the declaration — `\r\n` here. A tail that cannot consume
 *      `\r` is a SILENT miss: the gate never arms and nothing reports it.
 *
 *   3. The AUTOFly turn arms while `getAuto()` is still FALSE. This is the
 *      regression lock for the defect the AUTO arming rule fixed: PROMPT decides
 *      to park from `willParkInAwait()`, and on an autofly turn that is true
 *      while `getAuto()` is false (PROMPT engages auto only AFTER deciding).
 *      A gate that reads `getAuto()` alone skips exactly this turn.
 *
 *      The `--debug-autofly` flag is immutable (config.ts:489 reads parsed CLI
 *      args with no setter), so the ARMED half is proved through the peer
 *      channel path — the other arm of the same predicate, and the one a real
 *      joined channel takes.
 */
const forkChatMock = vi.fn();
vi.mock('../../../engine/chat-provider.js', () => ({
  forkChat: (...args: unknown[]) => forkChatMock(...args)
}));

vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => []) }
}));

const startSpinnerMock = vi.fn();
const stopSpinnerMock = vi.fn();
vi.mock('../../../engine/chat-helpers.js', () => ({
  startSpinner: (...args: unknown[]) => startSpinnerMock(...args),
  stopSpinner: (...args: unknown[]) => stopSpinnerMock(...args)
}));

import { checkPreventStop } from '../../../loop/states/stop-prevent-stop.js';
import { Todo } from '../../../context/shared/todo.js';
import { autoState } from '../../../loop/auto-state.js';
import type { MachineEnv } from '../../../loop/state-machine.js';

/**
 * Minimal MachineEnv with the REAL Todo store and no pinned guard.
 *
 * `hasActiveChannel` is the peer arm of the parking predicate; it defaults to
 * false so every non-autofly case is an ordinary interactive turn end.
 */
function makeEnv(todo: Todo, hasActiveChannel = false): MachineEnv {
  return {
    scope: 'main',
    triologue: { getMessages: () => [] },
    ctx: {
      todo,
      peer: { hasActiveChannel: () => hasActiveChannel },
      core: {
        escAware: async (op: (ac: AbortController) => Promise<string>) => op(new AbortController()),
        verbose: vi.fn(),
        brief: vi.fn()
      }
    }
  } as unknown as MachineEnv;
}

/** The autofly threshold these tests pin against, stated so it cannot drift. */
const THRESHOLD = 3;

/** Put the real singleton in the "autofly turn" shape: auto OFF, streak at N. */
function setStreak(streak: number): void {
  autoState.setAuto(false);
  autoState.setAutoflyThreshold(THRESHOLD);
  autoState.resetStreak();
  for (let i = 0; i < streak; i++) autoState.recordLlmSuccess();
}

describe('checkPreventStop — zero-guard arming matrix', () => {
  let todo: Todo;
  let env: MachineEnv;

  beforeEach(() => {
    delete process.env.MYCC_VERIFIED_ENDING; // flag ON
    todo = new Todo(); // NO pinned guard: the zero-guard branch is the subject
    env = makeEnv(todo);
    forkChatMock.mockReset();
    forkChatMock.mockResolvedValue('[]'); // an empty verdict = no hold
    autoState.setAuto(false);
    autoState.resetStreak(); // an ordinary interactive turn end — nothing parked
  });

  afterEach(() => {
    autoState.setAuto(false);
    autoState.resetStreak();
    autoState.setAutoflyThreshold(THRESHOLD);
    process.env.MYCC_VERIFIED_ENDING = 'false';
  });

  it('ARMS in AUTO mode when the caller passes no final content at all', async () => {
    autoState.setAuto(true);

    const r = await checkPreventStop(env);

    // The invariant: arming does not read `finalContent` in auto. One fork is
    // the whole assertion — what it answers is the verdict rule's business.
    expect(forkChatMock).toHaveBeenCalledTimes(1);
    expect(r.held).toBe(false); // '[]' — fail-open, the arming is what is pinned
  });

  it('does NOT fork in INTERACTIVE mode with no final content (the contrasting half)', async () => {
    const r = await checkPreventStop(env);

    expect(r.held).toBe(false);
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('ARMS in INTERACTIVE mode on a CRLF-terminated closing tailslug', async () => {
    const r = await checkPreventStop(env, 'Still working on it. #requestContinuation\r\n');

    expect(forkChatMock).toHaveBeenCalledTimes(1);
    expect(r.held).toBe(false);
  });
});

describe('checkPreventStop — the AUTOFly turn (getAuto() false, parking anyway)', () => {
  let todo: Todo;

  beforeEach(() => {
    delete process.env.MYCC_VERIFIED_ENDING; // flag ON
    todo = new Todo(); // NO pinned guard: the zero-guard branch is the subject
    forkChatMock.mockReset();
    forkChatMock.mockResolvedValue('[]'); // empty verdict = no hold
    autoState.setAuto(false);
  });

  afterEach(() => {
    autoState.setAuto(false);
    autoState.resetStreak();
    autoState.setAutoflyThreshold(THRESHOLD); // never leak a threshold forward
    process.env.MYCC_VERIFIED_ENDING = 'false';
  });

  it('ARMS on an autofly turn (streak ≥ threshold + joined channel) with getAuto() FALSE', async () => {
    // THE REGRESSION LOCK: this is the turn PROMPT parks while `getAuto()` is
    // still false, and the turn a `getAuto()`-only gate skipped entirely.
    setStreak(THRESHOLD);
    const env = makeEnv(todo, true); // joined channel → willParkInAwait() true

    expect(autoState.getAuto()).toBe(false); // asserted at call time, not assumed
    expect(autoState.getStreak()).toBeGreaterThanOrEqual(autoState.getAutoflyThreshold());

    const r = await checkPreventStop(env);

    // No tailslug: on a parking turn the arming must not depend on the model's
    // own verdict about its reply.
    expect(forkChatMock).toHaveBeenCalledTimes(1);
    expect(r.held).toBe(false);
  });

  it('does NOT fork when the streak is BELOW the threshold (nothing parks)', async () => {
    // Same joined channel, same zero guards, one LLM stage short of the trigger.
    setStreak(THRESHOLD - 1);
    const env = makeEnv(todo, true);

    expect(autoState.getAuto()).toBe(false);

    const r = await checkPreventStop(env);

    expect(forkChatMock).not.toHaveBeenCalled();
    expect(r.held).toBe(false);
  });

  it('does NOT fork at the threshold with NO channel and auto off (interactive turn end)', async () => {
    // The threshold alone is not a trigger: something must be ARMED to fly.
    setStreak(THRESHOLD + 1);
    const env = makeEnv(todo, false);

    const r = await checkPreventStop(env);

    expect(forkChatMock).not.toHaveBeenCalled();
    expect(r.held).toBe(false);
  });
});
