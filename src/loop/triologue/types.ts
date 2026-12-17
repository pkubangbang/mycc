/**
 * triologue/types.ts - Shared type definitions for the Triologue layer family
 *
 * Extracted from triologue.ts (Phase 1 of the layered refactor) so the
 * sibling modules (store, pending-tools, compact, wrap-up, truncate,
 * tp-guards) can share these types without importing the facade class.
 *
 * The facade (src/loop/triologue.ts) re-exports everything from this file,
 * so existing consumers importing from '../loop/triologue.js' are unaffected.
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

import type { Message } from '../../types.js';
import type { Tool } from '../../types.js';
import type { Mindmap } from '../../mindmap/types.js';

export interface MisorderWarning {
  from: Role;
  to: Role;
  gap: 'missing_assistant' | 'missing_tool_response' | 'unexpected_duplicate' | 'invalid_sequence';
  context: { lastMessage?: Message; newMessage?: Partial<Message> };
}

export interface ToolAlignmentWarning {
  functionName: string;
  toolCallId?: string;
  issue: 'no_pending_calls' | 'id_not_found' | 'name_mismatch' | 'orphan_result';
  expectedId?: string;
  expectedName?: string;
}

export interface TriologueBaseOptions {
  /** Token threshold for auto-compact (default: 100000) */
  tokenThreshold?: number;
  /** Called when misordered role transition detected */
  onMisorder?: (warning: MisorderWarning) => void;
  /** Called when tool call/result alignment issue detected */
  onToolMisalign?: (warning: ToolAlignmentWarning) => void;
  /** Called when auto-compact is triggered */
  onCompact?: (transcriptPath: string) => void;
  /** Called after each message is added
   *
   * Per-piece contract (the {A, AB} backlog fix): the callback receives the
   * single appended/merged message piece (a shallow copy stamped with the
   * collation metadata `kind`/`user_origin`), NOT the full
   * snapshot. Consumers that need the current full state call the second
   * parameter `getTriologue()` lazily — it re-reads the live store at call
   * time, so it survives compact()/clear() store swaps.
   */
  onMessage?: (msg: Message, getTriologue: () => Message[]) => void;
}

/**
 * What the SUBCONSCIOUS maintainer needs to reach the project's memory: the
 * loaded tree, the same tool schema the main loop sends, and the work dir
 * locating `.mycc/mindmap-patch.jsonl`.
 */
export interface MindmapAwareOptions {
  /**
   * The loaded project mindmap — the subject of the SUBCONSCIOUS maintainer
   * (src/loop/mindmap-maintainer.ts). `null` (or absent) makes the maintainer
   * inert, which is the correct state for a project without a mindmap.
   */
  getMindmap?: () => Mindmap | null;
  /**
   * The SAME tool schema the main loop sends (including its neglected-mode
   * `[]`), reused verbatim so the maintainer's fork hits the prompt cache
   * instead of paying for a cold prefix. Absent → empty list.
   */
  getTools?: () => Tool[];
  /** Project dir, locating `.mycc/mindmap-patch.jsonl`. */
  getWorkDir?: () => string;
}

/**
 * The LEAD facade's options: what every facade shares, plus the maintainer's
 * memory dependencies and the wrap-up/hint domains a teammate chapter never
 * reaches (`mycc_title` is scope ['main'] and the lite facade has no
 * SegmentArchiver). The base alone is what the lite facade accepts — the type
 * says so.
 */
export type TriologueOptions = TriologueBaseOptions & MindmapAwareOptions & LeadOnlyOptions;

/**
 * The LEAD facade's wrap-up and hint domains. A teammate has neither, so the
 * lite facade never reads these — they live here, NOT in the base, so the lite
 * type stays the base alone rather than an `Omit` of the lead type.
 */
export interface LeadOnlyOptions {
  /** Result size threshold in chars (default: 20000) */
  resultThreshold?: number;
  /** Message threshold for hint round (default: 10) */
  hintThreshold?: number;
}

/** Resolved (defaults applied) form of {@link TriologueBaseOptions}. */
export interface ResolvedTriologueBaseOptions {
  tokenThreshold: number;
  onMisorder: (warning: MisorderWarning) => void;
  onToolMisalign: (warning: ToolAlignmentWarning) => void;
  onCompact: (transcriptPath: string) => void;
  onMessage: (msg: Message, getTriologue: () => Message[]) => void;
}

/** Resolved form of {@link LeadOnlyOptions}: the thresholds only the lead has domains for. */
export interface ResolvedLeadOnlyOptions {
  resultThreshold: number;
  hintThreshold: number;
}

/**
 * The resolved options the lead facade carries: base plus the lead-only
 * thresholds, composed additively so a field added to either side never gets
 * silently dropped.
 */
export type ResolvedTriologueOptions = ResolvedTriologueBaseOptions & ResolvedLeadOnlyOptions;
