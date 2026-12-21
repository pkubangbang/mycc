/**
 * teammate-no-tool-decision.ts — WHAT a tool-less teammate turn means.
 *
 * `teammate-worker.ts` is a process entry point: it owns an IPC link, a
 * triologue file and a model loop, so it cannot be instantiated in a unit
 * test. That made the one decision the no-tool-call block exists to make —
 * "is this turn completion, a stall, or a reminder?" — unreachable by any
 * behavioural test, and the regression test that shipped with the fix could
 * only assert the SOURCE TEXT of the branch order (a mutation that deleted the
 * idle transition entirely still passed).
 *
 * This module is that decision, lifted out verbatim. It is pure: no `ctx`, no
 * timers, no I/O, no mutation of its input. The worker still owns every
 * SIDE EFFECT (mail, triologue notes, idle); it only asks here which one to do.
 *
 * PRIORITY — the branch order is the whole point, and it is the order the
 * worker's block encodes:
 *   1. emptyGiveUp   an EMPTY turn is not a completion, it is a non-response.
 *                    Only reachable with no open todo (`hasContent` is false and
 *                    the todo branch owns the other case), retried a bounded
 *                    number of times.
 *   2. finish        a CONTENTFUL turn with no open todo is the teammate saying
 *                    it is done. Deliberately NOT gated on the budget: a
 *                    teammate forbidden to call `mail_to` must still reach a
 *                    terminal state.
 *   3. blocked       a text-only turn while work is still open, after the
 *                    streak cap. Closes the turn instead of re-prompting once
 *                    more.
 *   4. nudge         everything else: keep the loop alive with a reminder.
 */

/** What a tool-less teammate turn means, once counted. */
export type NoToolDecision = 'finish' | 'blocked' | 'emptyGiveUp' | 'nudge';

/** The state a single tool-less turn is decided against. */
export interface NoToolState {
  /** The turn produced text (trimmed, non-empty). An EMPTY turn is a
   *  non-response, never a completion. */
  hasContent: boolean;
  /** At least one todo is still open. */
  hasOpenTodo: boolean;
  /** How many tool-less turns this branch TOLERATES. Reaching the cap is
   *  still tolerated; the turn AFTER it closes the phase as `blocked`. The
   *  name says "allowed", not "cap on the streak", because the streak itself
   *  reaches this value + 1 before blocking. */
  maxNoToolTurns: number;
  /** Empty responses already retried in the current run. */
  emptyTurnRetries: number;
  /** The retry cap for empty responses. */
  maxEmptyTurnRetries: number;
}

/** Tolerated text-only turns before a `blocked` phase. Single source shared by
 *  the worker's decision input and the receipt wording. */
export const MAX_ALLOWED_NO_TOOL_TURNS_CAP = 4;

/** Empty-response RETRIES before a `gave_up` phase (the give-up itself fires on
 *  the (cap + 1)-th response, see {@link emptyResponsesNoticeCount}). */
export const MAX_EMPTY_TURN_RETRIES_CAP = 3;

/**
 * How many empty responses the give-up notice must report for a given cap.
 *
 * `decideNoToolCall` compares `emptyTurnRetries + 1` against the cap, so the
 * give-up fires on the (cap + 1)-th empty response. The cap counts RETRIES,
 * not responses — reporting it as the response count understates the stall by
 * one and hides that the last empty turn was the one that broke it.
 */
export function emptyResponsesNoticeCount(maxEmptyTurnRetries: number): number {
  return maxEmptyTurnRetries + 1;
}

/**
 * Decide, and report the counters the caller must persist.
 *
 * The returned counters are the POST-decision values: an empty turn consumes
 * one retry, an over-cap streak is reset (the worker re-arms it so a phase
 * woken later by fresh mail is not forced idle on its first turn), and a
 * `nudge` advances the streak by one.
 */
export interface NoToolOutcome {
  decision: NoToolDecision;
  /** Retries used AFTER this turn. */
  emptyTurnRetries: number;
  /** Streak length AFTER this turn. */
  noToolStreak: number;
}

/**
 * @param state   the turn's inputs (see {@link NoToolState})
 * @param streak  the streak length BEFORE this turn
 */
export function decideNoToolCall(state: NoToolState, streak: number): NoToolOutcome {
  // 1. An empty turn with nothing open is a non-response, not an ending.
  if (!state.hasContent && !state.hasOpenTodo) {
    const attempts = state.emptyTurnRetries + 1;
    return attempts > state.maxEmptyTurnRetries
      ? { decision: 'emptyGiveUp', emptyTurnRetries: 0, noToolStreak: streak }
      : { decision: 'nudge', emptyTurnRetries: attempts, noToolStreak: streak };
  }

  // 2. Completion comes FIRST and is not gated on the budget (INV-1).
  if (!state.hasOpenTodo) {
    return { decision: 'finish', emptyTurnRetries: 0, noToolStreak: 0 };
  }

  // 3. Open work + a text-only turn: tolerated up to maxNoToolTurns, then
  //    closed. The cap counts TOLERATED turns, so the streak reaches cap + 1
  //    on the turn that blocks — that is the contract the name states.
  const nextStreak = streak + 1;
  if (nextStreak > state.maxNoToolTurns) {
    return { decision: 'blocked', emptyTurnRetries: 0, noToolStreak: 0 };
  }

  // 4. Keep going.
  return { decision: 'nudge', emptyTurnRetries: 0, noToolStreak: nextStreak };
}
