/**
 * title-archive-trigger.ts - THE way a landed `mycc_title` round-trip triggers
 * title-anchor segment archiving.
 *
 * Two producers end a chapter: the real tool call (states/tool.ts, which only
 * knows the call id) and STOP's synthesized round-trip (states/stop-conclusion.ts,
 * which already knows the assistant index). Both funnel through this one
 * function so the archiving trigger cannot drift between them.
 *
 * Fire-and-forget by contract: the caller is mid-turn and must not wait for a
 * summarization. `SegmentArchiver` caps itself with its own watchdog.
 */

import { agentIO } from './agent-io.js';
import type { Triologue } from './triologue.js';

/**
 * @param titleAssistantIndex - TRUE-array index of the assistant message whose
 *   `tool_calls` include the `mycc_title` call. Negative values are ignored.
 */
export function triggerTitleArchive(triologue: Triologue, titleAssistantIndex: number): void {
  if (titleAssistantIndex < 0) return;
  void triologue.compactSegment(titleAssistantIndex).catch((err) => {
    agentIO.brief('warn', 'tool', `compactSegment failed: ${err instanceof Error ? err.message : String(err)}`);
  });
}
