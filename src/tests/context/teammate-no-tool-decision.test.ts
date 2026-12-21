/**
 * teammate-no-tool-decision.test.ts — BEHAVIOURAL gate for the no-tool-call
 * branch of the teammate loop.
 *
 * `teammate-worker.ts` cannot be instantiated in a unit test (it owns an IPC
 * link, a triologue file and a model loop), so the decision it makes on a
 * tool-less turn was lifted into `decideNoToolCall` — pure, no I/O, no timers.
 * The test asserts the DECISION and the COUNTERS it returns, not source text,
 * so a mutation that changes behaviour fails here even when every anchor the
 * old text-gate looked for is still present.
 *
 * Mutations this file is built to catch (the ones the text gate missed):
 *   M2  delete the idle transition of the blocked branch → the branch stops
 *       being observable as `blocked`, and `expect(d).toBe('blocked')` fails;
 *   M4  change the increment amount of the streak / retry counters → the
 *       returned counters no longer match the expected post-decision value;
 *   M5  drop the saturation reset → the re-armed phase is forced idle on its
 *       first turn and `noToolStreak` stays at the cap instead of 0;
 *   M6  gate `finish` on the budget (INV-1 regression) → `finish` becomes
 *       unreachable for an undeclared budget; the truth table pins it as
 *       reachable with no extra state at all.
 *
 * What is NOT asserted here: the side-effect ORDER (mail before idle) and the
 * "exactly one notification per terminal" rule. Those live in the worker, not
 * in this pure function, and stay covered by the source-shape assertions in
 * teammate-worker-liveness.test.ts — see the note there for why that is the
 * only option.
 */

import { describe, it, expect } from 'vite-plus/test';
import {
  decideNoToolCall,
  emptyResponsesNoticeCount,
  type NoToolDecision,
  type NoToolState
} from '../../context/teammate-no-tool-decision.js';

/** The worker's live constants — keep in sync with teammate-worker.ts. */
const MAX_ALLOWED_NO_TOOL_TURNS = 4;
const MAX_EMPTY_TURN_RETRIES = 3;

function state(overrides: Partial<NoToolState> = {}): NoToolState {
  return {
    hasContent: true,
    hasOpenTodo: true,
    maxNoToolTurns: MAX_ALLOWED_NO_TOOL_TURNS,
    emptyTurnRetries: 0,
    maxEmptyTurnRetries: MAX_EMPTY_TURN_RETRIES,
    ...overrides
  };
}

/** The four inputs that select a branch, in the order the function checks them. */
interface Case {
  name: string;
  s: Partial<NoToolState>;
  streak: number;
  decision: NoToolDecision;
  emptyTurnRetries: number;
  noToolStreak: number;
}

const CASES: Case[] = [
  // 1. emptyGiveUp — an EMPTY turn with nothing open is a non-response. It is
  //    retried, then given up on; the counter saturates at the cap.
  {
    name: 'empty turn, first retry → nudge, retry counted',
    s: { hasContent: false, hasOpenTodo: false, emptyTurnRetries: 0 },
    streak: 0,
    decision: 'nudge',
    emptyTurnRetries: 1,
    noToolStreak: 0
  },
  {
    name: 'empty turn, last retry → nudge, retries now at the cap',
    s: { hasContent: false, hasOpenTodo: false, emptyTurnRetries: MAX_EMPTY_TURN_RETRIES - 1 },
    streak: 2,
    decision: 'nudge',
    emptyTurnRetries: MAX_EMPTY_TURN_RETRIES,
    noToolStreak: 2
  },
  {
    name: 'empty turn past the cap → emptyGiveUp, retries re-armed',
    s: { hasContent: false, hasOpenTodo: false, emptyTurnRetries: MAX_EMPTY_TURN_RETRIES },
    streak: 2,
    decision: 'emptyGiveUp',
    emptyTurnRetries: 0,
    noToolStreak: 2
  },
  {
    name: 'empty turn WITH an open todo is a nudge, never a give-up (the todo branch owns it)',
    s: { hasContent: false, hasOpenTodo: true, emptyTurnRetries: MAX_EMPTY_TURN_RETRIES },
    streak: 0,
    decision: 'nudge',
    emptyTurnRetries: 0,
    noToolStreak: 1
  },

  // 2. finish — a contentful turn with nothing open, ALWAYS reachable (INV-1:
  //    no budget, no tool, no permission required).
  {
    name: 'contentful turn with no open todo → finish, counters re-armed',
    s: { hasContent: true, hasOpenTodo: false },
    streak: MAX_ALLOWED_NO_TOOL_TURNS,
    decision: 'finish',
    emptyTurnRetries: 0,
    noToolStreak: 0
  },

  // 3. blocked — open work plus a text-only turn, bounded by the streak.
  {
    name: 'first text-only turn with open work → nudge',
    s: { hasContent: true, hasOpenTodo: true },
    streak: 0,
    decision: 'nudge',
    emptyTurnRetries: 0,
    noToolStreak: 1
  },
  {
    name: 'streak still below the cap → nudge, streak advanced by exactly one',
    s: { hasContent: true, hasOpenTodo: true },
    streak: MAX_ALLOWED_NO_TOOL_TURNS - 1,
    decision: 'nudge',
    emptyTurnRetries: 0,
    noToolStreak: MAX_ALLOWED_NO_TOOL_TURNS
  },
  {
    name: 'streak one past the cap → blocked (the transition exists)',
    s: { hasContent: true, hasOpenTodo: true },
    streak: MAX_ALLOWED_NO_TOOL_TURNS,
    decision: 'blocked',
    emptyTurnRetries: 0,
    noToolStreak: 0
  },
  {
    name: 'a long streak → still blocked, streak re-armed to 0',
    s: { hasContent: true, hasOpenTodo: true },
    streak: MAX_ALLOWED_NO_TOOL_TURNS * 3,
    decision: 'blocked',
    emptyTurnRetries: 0,
    noToolStreak: 0
  }
];

describe('decideNoToolCall — truth table', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const out = decideNoToolCall(state(c.s), c.streak);
      expect(out).toEqual({
        decision: c.decision,
        emptyTurnRetries: c.emptyTurnRetries,
        noToolStreak: c.noToolStreak
      });
    });
  }
});

describe('decideNoToolCall — branch priority', () => {
  it('an empty turn never finishes even when nothing is open', () => {
    // The whole point of the empty-turn guard: silence is not "done".
    for (let retries = 0; retries <= MAX_EMPTY_TURN_RETRIES + 2; retries++) {
      const out = decideNoToolCall(state({ hasContent: false, hasOpenTodo: false, emptyTurnRetries: retries }), 0);
      expect(out.decision).not.toBe('finish');
    }
  });

  it('a non-empty turn with nothing open never nudges or blocks, whatever the streak', () => {
    // INV-1: the completion exit is not gated on the streak or the budget.
    for (const streak of [0, 1, MAX_ALLOWED_NO_TOOL_TURNS, MAX_ALLOWED_NO_TOOL_TURNS * 10]) {
      expect(decideNoToolCall(state({ hasContent: true, hasOpenTodo: false }), streak).decision).toBe('finish');
    }
  });

  it('the streak is a CONSECUTIVE run: a tool call (streak reset by the caller) restarts the allowance', () => {
    // The caller resets `noToolStreak` to 0 on any tool call. Play three
    // text-only turns, reset, then three more — the phase must still be alive.
    let streak = 0;
    for (let i = 0; i < MAX_ALLOWED_NO_TOOL_TURNS - 1; i++) {
      const out = decideNoToolCall(state(), streak);
      expect(out.decision).toBe('nudge');
      streak = out.noToolStreak;
    }
    streak = 0; // forward progress: a tool call happened
    for (let i = 0; i < MAX_ALLOWED_NO_TOOL_TURNS - 1; i++) {
      const out = decideNoToolCall(state(), streak);
      expect(out.decision).toBe('nudge');
      streak = out.noToolStreak;
    }
  });

  it('a blocked phase re-armed by a fresh mail gets a FULL allowance again', () => {
    // Saturation reset to 0 is what makes the post-idle phase usable; keeping
    // the cap here would force the next phase idle on its first turn.
    const blocked = decideNoToolCall(state(), MAX_ALLOWED_NO_TOOL_TURNS);
    expect(blocked.decision).toBe('blocked');
    expect(blocked.noToolStreak).toBe(0);
    const next = decideNoToolCall(state(), blocked.noToolStreak);
    expect(next.decision).toBe('nudge');
  });

  it('the decision is pure: the same input yields the same output', () => {
    const s = state();
    expect(decideNoToolCall(s, 1)).toEqual(decideNoToolCall(s, 1));
    // and the input object is not mutated
    expect(s).toEqual(state());
  });

  it('the caps are honoured from the state, not hard-coded', () => {
    // A worker that tightens its budget must take effect here.
    const strict = state({ maxNoToolTurns: 1, maxEmptyTurnRetries: 1 });
    expect(decideNoToolCall(strict, 1).decision).toBe('blocked');
    expect(decideNoToolCall({ ...strict, hasContent: false, hasOpenTodo: false, emptyTurnRetries: 1 }, 0).decision).toBe(
      'emptyGiveUp'
    );
  });

  it('reports the ACTUAL number of empty responses, not the retry cap', () => {
    // `attempts = emptyTurnRetries + 1` compares against the CAP, so the
    // give-up fires on the (cap + 1)-th empty response. The cap is not the
    // count that happened: with `maxEmptyTurnRetries = 3` the worker sees FOUR
    // empty responses and must say four.
    const state0 = state({ maxEmptyTurnRetries: 3 });
    let emptyTurnRetries = 0;
    let emptyResponses = 0;
    for (;;) {
      emptyResponses += 1;
      const verdict = decideNoToolCall({ ...state0, hasContent: false, hasOpenTodo: false, emptyTurnRetries }, 0);
      if (verdict.decision === 'emptyGiveUp') break;
      emptyTurnRetries = verdict.emptyTurnRetries;
    }
    expect(emptyResponses).toBe(state0.maxEmptyTurnRetries + 1);
    // The reported count is derived from the same fact the decision used.
    expect(emptyResponsesNoticeCount(state0.maxEmptyTurnRetries)).toBe(emptyResponses);
  });

  it('a tool call between text-only turns restarts the streak', () => {
    // The counter is a per-CONSECUTIVE-run measure. The worker clears it on
    // every turn that produced a tool call; replaying that lifecycle here is
    // the only way to prove a productive teammate cannot be blocked by
    // text-only turns scattered between successful tool calls.
    const open = state();
    let streak = 0;
    for (let cycle = 0; cycle < MAX_ALLOWED_NO_TOOL_TURNS * 3; cycle++) {
      const verdict = decideNoToolCall(open, streak);
      expect(verdict.decision).toBe('nudge');
      streak = verdict.noToolStreak;
      // …then a tool call: the worker resets the streak to 0.
      streak = 0;
    }
    expect(streak).toBe(0);
  });

  it('blocking is reached on the turn AFTER the tolerated allowance', () => {
    const open = state();
    let streak = 0;
    let blockedAt = -1;
    for (let turn = 1; turn <= MAX_ALLOWED_NO_TOOL_TURNS + 1; turn++) {
      const verdict = decideNoToolCall(open, streak);
      if (verdict.decision === 'blocked') {
        blockedAt = turn;
        break;
      }
      streak = verdict.noToolStreak;
    }
    // The constant counts TOLERATED turns; the notice reports the same number.
    expect(blockedAt).toBe(MAX_ALLOWED_NO_TOOL_TURNS + 1);
  });
});
