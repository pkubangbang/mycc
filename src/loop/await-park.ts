/**
 * await-park.ts - "will THIS turn end park the loop in AWAIT?"
 *
 * PROMPT decides whether to prompt a human or run autonomously; the STOP gate's
 * inferred zero-guard check (the Verified Ending branch) has to ask the SAME
 * question, because that check exists for exactly one situation: the end of turn
 * parks the loop in AWAIT, where nothing pushes the agent back to work. It must
 * not arm on a SUPERSET of those turns (it would pay a `forkChat` whose
 * justification is false) nor on a SUBSET (it would miss the turn it exists for).
 *
 * So the decision lives here ONCE, and PROMPT and the STOP gate both read it.
 *
 * WHY A MODULE OF ITS OWN: the three inputs live in three different places —
 * the auto singleton (`getAuto`/`getStreak`/`getAutoflyThreshold`), the immutable
 * `--debug-autofly` CLI flag (config.ts), and the peer channel state (env.ctx).
 * The seeded-first-query flag also belongs to this decision, so it moved here
 * from prompt.ts: importing prompt.ts into the STOP gate would drag the whole
 * PROMPT dependency graph (session restore, serve registry, slash registry) into
 * every consumer and every unit test. This module imports only leaf state.
 *
 * THREE WAYS TO PARK, AND ONLY THESE
 * ----------------------------------
 *   1. Auto mode is already on. PROMPT redirects unconditionally.
 *   2. Autofly is armed (`--debug-autofly`, or a joined channel with a fresh
 *      peer) AND the turn accumulated at least `autoflyThreshold` LLM stages.
 *      PROMPT then ENGAGES auto and parks. `getAuto()` is still FALSE at this
 *      point — which is precisely why `getAuto()` alone is the wrong signal for
 *      the STOP gate.
 *   3. A seeded first query is pending: PROMPT must run that query, so the turn
 *      is NOT parked no matter how the other two read.
 *
 * COST: the streak comparison runs BEFORE the trigger test, so an ordinary turn
 * end (streak 0) never reaches `hasActiveChannel()`. That reorder is safe, but
 * NOT because the call is pure — it is not: `listChannels()` persists a newly
 * discovered peer via `writeChannelFile` (channel.ts:260), so the first call for
 * a pair writes the sibling's session-id into our channel file.
 *
 * Skipping it here only DEFERS that write: PROMPT evaluates the same predicate
 * at the next turn start and performs it then, and the write does not feed the
 * return value (the answer comes from the files already read). So neither the
 * decision nor the persistence is lost — but any future caller must not assume
 * this predicate is side-effect free. Note PROMPT tests the trigger BEFORE the
 * streak; the two orders agree on the VALUE in every case, they differ only in
 * when that one-time persist happens.
 */

import { isDebugAutofly } from '../config.js';
import type { MachineEnv } from './state-machine.js';
import { autoState } from './auto-state.js';

/**
 * Restored-session first query (a `--from` launch seeds one), consumed by the
 * first PROMPT. Module-private on purpose: the loop knows only that "a first
 * query is pending", never that `--from` exists.
 */
let initialQuery: string | null = null;

export function setInitialQuery(query: string | null): void {
  initialQuery = query;
}

/** True while a seeded first query has not been consumed yet. */
export function hasSeededFirstQuery(): boolean {
  return initialQuery !== null;
}

/**
 * Consume and return the seeded first query, or null when none is pending.
 * Single-use: the caller owns it after this returns.
 */
export function takeInitialQuery(): string | null {
  const query = initialQuery;
  initialQuery = null;
  return query;
}

/**
 * Whether the turn ending NOW will park the loop in AWAIT rather than return to
 * a prompt. See the header for the three cases and why they are exactly these.
 */
export function willParkInAwait(env: MachineEnv): boolean {
  if (initialQuery !== null) return false;
  if (autoState.getAuto()) return true;
  if (autoState.getStreak() < autoState.getAutoflyThreshold()) return false;
  return isDebugAutofly() || env.ctx.peer.hasActiveChannel();
}
