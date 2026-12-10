/**
 * await-park.test.ts — `willParkInAwait()`, the predicate the STOP gate's
 * inferred zero-guard check arms on and PROMPT redirects on.
 *
 * The STOP gate used to read `autoState.getAuto()` alone. That is a SUBSET of
 * the turns that actually park: the autofly gate redirects to AWAIT while
 * `getAuto()` is still false (PROMPT engages auto only AFTER deciding). These
 * tests pin all three park cases and the two non-park cases, so the two callers
 * cannot drift apart again.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../config.js', () => ({
  isDebugAutofly: vi.fn(() => false)
}));

vi.mock('../../loop/auto-state.js', () => {
  let auto = false;
  let streak = 0;
  let threshold = 3;
  return {
    autoState: {
      getAuto: vi.fn(() => auto),
      setAuto: vi.fn((v: boolean) => {
        auto = v;
      }),
      getStreak: vi.fn(() => streak),
      getAutoflyThreshold: vi.fn(() => threshold),
      __set: (a: boolean, s: number, t: number) => {
        auto = a;
        streak = s;
        threshold = t;
      }
    }
  };
});

import { willParkInAwait, setInitialQuery, takeInitialQuery, hasSeededFirstQuery } from '../../loop/await-park.js';
import { autoState } from '../../loop/auto-state.js';
import { isDebugAutofly } from '../../config.js';
import type { MachineEnv } from '../../loop/state-machine.js';

const set = (autoState as unknown as { __set: (a: boolean, s: number, t: number) => void }).__set;

function makeEnv(activeChannel = false): MachineEnv {
  return { ctx: { peer: { hasActiveChannel: () => activeChannel } } } as unknown as MachineEnv;
}

describe('willParkInAwait', () => {
  beforeEach(() => {
    setInitialQuery(null);
    set(false, 0, 3);
    vi.mocked(isDebugAutofly).mockReturnValue(false);
    vi.mocked(autoState.getAuto).mockClear();
  });

  it('parks when auto mode is already on', () => {
    set(true, 0, 3);
    expect(willParkInAwait(makeEnv())).toBe(true);
  });

  it('parks under the autofly flag while getAuto() is still FALSE', () => {
    // The case `getAuto()` alone missed: PROMPT engages auto AFTER this
    // decision, so at STOP time the flag is false and the turn still parks.
    set(false, 3, 3);
    vi.mocked(isDebugAutofly).mockReturnValue(true);

    expect(autoState.getAuto()).toBe(false); // the whole point
    expect(willParkInAwait(makeEnv())).toBe(true);
  });

  it('parks on an active peer channel once the streak reaches the threshold', () => {
    set(false, 5, 3);
    expect(willParkInAwait(makeEnv(true))).toBe(true);
  });

  it('does NOT park below the autofly threshold, channel or flag aside', () => {
    set(false, 2, 3);
    vi.mocked(isDebugAutofly).mockReturnValue(true);
    expect(willParkInAwait(makeEnv(true))).toBe(false);
  });

  it('does NOT park on an ordinary interactive turn end (no flag, no channel)', () => {
    set(false, 9, 3); // streak high, but no trigger armed
    expect(willParkInAwait(makeEnv(false))).toBe(false);
  });

  it('does NOT park while a seeded first query is pending, even in auto mode', () => {
    // PROMPT must run the restored query instead of idling in AWAIT.
    set(true, 0, 3);
    setInitialQuery('summarize the previous session');
    expect(willParkInAwait(makeEnv())).toBe(false);
  });

  it('never pays the channel scan when the streak is below the threshold', () => {
    // Cost guard: hasActiveChannel() reads the channel directory, so the
    // streak comparison must short-circuit before it on the common path.
    set(false, 0, 3);
    const scan = vi.fn(() => true);
    const env = { ctx: { peer: { hasActiveChannel: scan } } } as unknown as MachineEnv;

    expect(willParkInAwait(env)).toBe(false);
    expect(scan).not.toHaveBeenCalled();
  });
});

describe('the seeded-first-query lifecycle', () => {
  beforeEach(() => {
    setInitialQuery(null);
  });

  it('takeInitialQuery is SINGLE-USE: the first call returns the seed and clears it', () => {
    setInitialQuery('summarize the previous session');

    expect(takeInitialQuery()).toBe('summarize the previous session');
    // A second take must not replay the restored query — a session resumed once
    // must not be fed the same prompt on every later PROMPT.
    expect(takeInitialQuery()).toBeNull();
  });

  it('returns null when nothing was ever seeded (no phantom first query)', () => {
    expect(takeInitialQuery()).toBeNull();
  });

  it('hasSeededFirstQuery flips false after the take and true after a seed', () => {
    expect(hasSeededFirstQuery()).toBe(false);

    setInitialQuery('x');
    expect(hasSeededFirstQuery()).toBe(true);

    takeInitialQuery();
    expect(hasSeededFirstQuery()).toBe(false);

    setInitialQuery('y');
    expect(hasSeededFirstQuery()).toBe(true);
  });

  it('setInitialQuery(null) clears a pending seed without consuming it', () => {
    setInitialQuery('pending');
    setInitialQuery(null);

    expect(hasSeededFirstQuery()).toBe(false);
    expect(takeInitialQuery()).toBeNull();
  });

  it('a pending seed suppresses parking until it is taken, then stops', () => {
    // The whole point of the flag: PROMPT runs the restored query first.
    setInitialQuery('restored');
    expect(willParkInAwait(makeEnv(true))).toBe(false);

    takeInitialQuery();
    // With the seed consumed, the same autofly shape now parks.
    set(false, 3, 3);
    expect(willParkInAwait(makeEnv(true))).toBe(true);
  });
});
