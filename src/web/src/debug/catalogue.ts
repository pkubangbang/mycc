/**
 * catalogue.ts — THE chat-debug catalogue: one list for the page and the suite.
 *
 * WHY ONE MODULE. The page and the test used to build their own list from the
 * same parts, which let a case be green in the browser and red in the suite.
 * This module assembles the catalogue ONCE, applies the scoring/pruning pass
 * (`selectCatalogue`), and exports the result — so `ChatDebug.vue` and
 * `chat-debug.test.ts` cannot disagree about which cases exist.
 *
 * THE SHAPE OF THE CATALOGUE:
 *   • c01–c50  — the incident cases. Each pins one real bug (a doubled bubble,
 *                a lost row, a resurrected cleared log); never pruned.
 *   • r001–..  — the reliability half: the delivery property stated family by
 *                family (reconnect replays, snapshot races, clear races,
 *                surfaces, storms).
 *   • e/f/h/x/y — the parameter grids that widen those families over length,
 *                delivery shape, boundary, surface, echo timing and state
 *                frames, closing the sweep at exactly 1000 cases.
 *
 * The generated half is scored by delivery + expectation coverage and pruned to
 * `KEEP_SHARE` of its size; the surviving cases are what both surfaces use.
 */

import type { DebugCase } from './chat-debug-cases';
import { DEBUG_CASES } from './chat-debug-cases';
import { RELIABILITY_CASES } from './reliability-cases';
import { EXPANSION_CASES } from './reliability-expansion-cases';
import { GRID_CASES } from './reliability-grid-cases';
import { FINAL_CASES } from './reliability-final-cases';
import { TAIL_CASES } from './reliability-tail-cases';
import { CLOSE_CASES } from './reliability-close-cases';
import { selectCatalogue } from './catalogue-select';

/** How much of the GENERATED half survives the coverage pruning. */
export const KEEP_SHARE = 0.6;

/** The generated half, before pruning: everything but the incident cases. */
export const GENERATED_CASES: DebugCase[] = [
  ...RELIABILITY_CASES,
  ...EXPANSION_CASES,
  ...GRID_CASES,
  ...FINAL_CASES,
  ...TAIL_CASES,
  ...CLOSE_CASES
];

/**
 * The retained catalogue: the incident cases (never pruned) followed by the
 * generated cases that survived coverage pruning.
 */
export const ALL_CASES: DebugCase[] = selectCatalogue(GENERATED_CASES, DEBUG_CASES, 1 - KEEP_SHARE).kept;

/** What the pruning pass dropped, for the page's "why is this not here" view. */
export const DROPPED_CASES = selectCatalogue(GENERATED_CASES, DEBUG_CASES, 1 - KEEP_SHARE).dropped;
