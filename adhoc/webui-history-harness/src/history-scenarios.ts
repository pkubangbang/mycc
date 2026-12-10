/**
 * history-scenarios.ts — anomalous CHAT HISTORIES, as wire/journal data.
 *
 * This is the harness's input: not a mock of the UI, but the raw event streams
 * the production client really consumes. There are TWO families, and the
 * difference is the STAGE they are fed at:
 *
 *   • DELIVERY cases (`chat-debug-cases.ts`) — HOW rows arrive: live socket
 *     frames, /history snapshot adoptions, local optimistic echoes, /clear
 *     boundaries. Replayed straight into the client pipeline.
 *
 *   • SHAPE cases (`transcript-cases.ts`) — WHAT a journal contains: one case
 *     per transcript record shape found by censusing every `*.jsonl` under
 *     `.mycc/sessions` (note / new·user / new·assistant+tool_calls / new·tool /
 *     new·assistant+reasoning / steer·user / role-less mail). Those are RAW
 *     RECORDS, so they must go through the SERVER projector
 *     (`projectDisplayRecords`) first — the browser never sees a raw record.
 *
 * Both families are replayed through the SAME production modules and rendered
 * by the SAME <ChatLog> component, so a stale rule shows up here as a wrong log.
 * Anything added must be a real wire/journal shape, with SYNTHETIC payloads.
 */

import { DEBUG_CASES } from '../../../src/web/src/debug/chat-debug-cases';
import type { DebugCase } from '../../../src/web/src/debug/chat-debug-cases';
import { TRANSCRIPT_CASES } from '../../../src/web/src/debug/transcript-cases';
import type { ShapeCase } from '../../../src/web/src/debug/transcript-cases';

export type { DebugCase, ShapeCase };

/**
 * A scenario the harness can load. `records` marks the SHAPE family: it is
 * projected server-side before replay (see load-scenario.ts).
 */
export interface HarnessScenario extends DebugCase {
  records?: unknown[];
}

/** Delivery cases, unchanged: they already are client-side event streams. */
const deliveryScenarios: HarnessScenario[] = DEBUG_CASES.map((c) => ({ ...c }));

/** Shape cases, tagged so the loader knows to project them first. */
const shapeScenarios: HarnessScenario[] = TRANSCRIPT_CASES.map((c) => ({ ...c, records: c.records }));

/** Every scenario the harness can load, delivery family first. */
export const SCENARIOS: readonly HarnessScenario[] = [...deliveryScenarios, ...shapeScenarios];

/** Grouped view for the sidebar: [group, scenarios][]. */
export function groupedScenarios(): Array<[string, HarnessScenario[]]> {
  const byGroup = new Map<string, HarnessScenario[]>();
  for (const s of SCENARIOS) {
    const list = byGroup.get(s.group);
    if (list) list.push(s);
    else byGroup.set(s.group, [s]);
  }
  return [...byGroup.entries()];
}
