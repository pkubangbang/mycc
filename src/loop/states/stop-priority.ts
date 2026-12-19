/**
 * stop-priority.ts - `#requestPriority` → ONE todo-list audit fork
 *
 * WHAT IT DOES
 * ------------
 * A reply that CLOSES with `#requestPriority` declares "audit my todo list."
 * STOP therefore runs ONE forkChat over the same conversation the model just
 * saw (trilogue.getMessages() + the full tools schema, so the prompt cache
 * hits) plus the current `printTodoList()`, and the evaluator recreates the
 * list — correct items, correct priority order — ONLY when it judges the
 * current list deficient.
 *
 * VERDICT SEMANTICS (tri-state)
 * -----------------------------
 *   replace:false            → leave the todo list untouched (also the
 *                              fail-closed parse of any malformed verdict).
 *   replace:true + items     → clear() then recreate the items in order,
 *                              re-pinning pinned/preventStop entries.
 *   replace:true + items:[]  → clear() the list (the work is done or the
 *                              items are obsolete). Distinct from
 *                              replace:false — never wipe on a parse glitch:
 *                              a missing `items` field with replace:true is
 *                              malformed → replace:false.
 *
 * EDGE CASES
 * ----------
 * - Empty/no todo list: the fork still runs — the slug declares an audit, and
 *   a `replace:true` with items may CREATE a list the work implies should exist.
 * - Empty verdict items: clears the list (see above).
 * - Fork failure (timeout, ESC, non-JSON): no-op. The slug NEVER holds the
 *   turn; it is a pure side effect, exactly like #requestConclusion.
 *
 * WEBUI
 * -----
 * TodoCard.vue renders the LATEST todo-labeled log message, so after a
 * replace the gate emits brief('info', 'todo_update', printTodoList()) — the
 * existing message pipeline updates the card; no new WS frame is needed.
 *
 * FAIL-OPEN
 * ---------
 * Every failure path (not closing with the slug, non-main scope, plan mode,
 * fork throws, ESC, malformed verdict) leaves the todo list untouched.
 */

import type { MachineEnv } from '../state-machine.js';
import { loader } from '../../context/shared/loader.js';
import type { RetryConfig } from '../../engine/chat-helpers.js';
import { forkChat } from '../../engine/chat-provider.js';
import { startSpinner, stopSpinner } from '../../engine/chat-helpers.js';
import { agentIO } from '../agent-io.js';
import { closesWithPriority } from '../../utils/tail-slug.js';

/** One recreated todo item in the evaluator's verdict. */
export interface PriorityItem {
  name: string;
  note?: string;
  pinned?: boolean;
  preventStop?: string;
}

/** What the checker decided about the closing tailslug. */
export interface PriorityVerdict {
  /**
   * True when the current todo list is deficient and must be replaced.
   * False in every other case, including every malformed shape (fail-closed).
   */
  replace: boolean;
  /** Recreated items in priority order; empty array means CLEAR the list. */
  items: PriorityItem[];
  reason?: string;
}

/**
 * Tight retry budget, mirroring CONCLUSION_RETRY_CONFIG / PREVENT_STOP_RETRY_CONFIG:
 * STOP is the worst place to hang, and every failure is fail-open.
 */
const PRIORITY_RETRY_CONFIG: Partial<RetryConfig> = {
  firstTokenTimeoutMs: 10_000,
  responseTimeoutMs: 30_000,
  maxRetries: 1,
  baseDelayMs: 500,
  maxDelayMs: 3_000
};

/**
 * The checker prompt. The current todo list is appended by the caller (it is
 * dynamic per turn); this is the static instruction part.
 */
const PRIORITY_PROMPT = [
  'You are a TODO-LIST auditor for a coding agent.',
  '',
  'The agent just ended its reply with `#requestPriority`, declaring that its todo list should be audited.',
  "The CURRENT todo list is appended below. Judge it against the actual conversation above (the user's request,",
  'the work done, the artifacts produced):',
  "- Are the items the RIGHT items (every outstanding piece of the user's request tracked, nothing bogus)?",
  '- Is the ORDER a sensible priority order (most urgent / blocking first)?',
  '- If the list is EMPTY but the conversation implies outstanding work that should be tracked, that is deficient too.',
  '',
  'Decide whether the list must be REPLACED:',
  '- "replace": false when the current list is already correct and correctly ordered — leave it alone.',
  '- "replace": true when it is not. Then "items" is the RECREATED list: outstanding items only, in priority',
  '  order, each {"name", "note"?, "pinned"?, "preventStop"?}. Preserve pinned/preventStop on items that keep them.',
  '- "replace": true with "items": [] means the list should be EMPTY (all done or obsolete) — clear it.',
  '',
  'Reply with ONE JSON object and nothing else:',
  '{"replace": true|false, "items": [{"name": "...", "note": "...", "pinned": true, "preventStop": "..."}], "reason": "<one short sentence>"}',
  'When replace is false, "items" may be omitted or empty. Never invent work that is not in the conversation.'
].join('\n');

/**
 * Parse the checker's reply. Tolerant (same policy as parseConclusionVerdict):
 * direct JSON first, then the first {...} block. Fail-closed to replace:false
 * on every malformed shape — in particular a replace:true without a valid
 * items ARRAY is treated as replace:false, never as a silent clear.
 */
export function parsePriorityVerdict(raw: string): PriorityVerdict {
  const fallback: PriorityVerdict = { replace: false, items: [] };
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  const tryParse = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  let parsed: unknown = tryParse(trimmed);
  if (parsed === undefined) {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) return fallback;
    parsed = tryParse(match[0]);
  }
  if (!parsed || typeof parsed !== 'object') return fallback;
  const record = parsed as Record<string, unknown>;
  if (record.replace !== true)
    return { ...fallback, ...(typeof record.reason === 'string' ? { reason: record.reason } : {}) };
  if (!Array.isArray(record.items)) return fallback; // replace:true without items array → fail-closed
  const items: PriorityItem[] = [];
  for (const entry of record.items) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.name !== 'string' || e.name.trim() === '') continue;
    items.push({
      name: e.name,
      ...(typeof e.note === 'string' ? { note: e.note } : {}),
      ...(e.pinned === true ? { pinned: true } : {}),
      ...(typeof e.preventStop === 'string' ? { preventStop: e.preventStop } : {})
    });
  }
  // A NON-EMPTY array that parses to nothing (every item lacked a name — e.g.
  // the checker emitted "title" instead) is a malformed answer, not an
  // instruction to empty the list: applying it would clear the whole table.
  // Only an explicitly empty array means "clear it".
  if (record.items.length > 0 && items.length === 0) return fallback;
  return {
    replace: true,
    items,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {})
  };
}

/**
 * Apply a replace:true verdict: clear the list, recreate items in order,
 * re-pin pinned/preventStop entries, then emit the todo_update brief so the
 * WebUI TodoCard (which renders the latest todo-labeled log message) mirrors
 * the new state through the existing pipeline.
 */
export function applyPriorityVerdict(env: MachineEnv, verdict: PriorityVerdict): void {
  const { ctx, triologue } = env;
  ctx.todo.clear();
  for (const item of verdict.items) {
    const created = ctx.todo.createTodo(item.name, item.note);
    if (item.pinned) {
      ctx.todo.pinTodo(created.id, created.hash, true, item.preventStop);
    }
  }
  const summary =
    verdict.items.length === 0
      ? 'Todo list cleared by #requestPriority audit (all done or obsolete).'
      : `Todo list replaced by #requestPriority audit: ${verdict.items.length} item(s) recreated in priority order.`;
  // Producer-side retirement, same as stop.ts for 'preventstop': the topic is
  // deliberately absent from REMINDER_POLICY (STOP is not a COLLECT producer),
  // so blank the previous audit note here before writing the new one.
  triologue.blankNotesByTopic('todopriority', 0);
  triologue.note(
    'SYSTEM',
    `${summary}${verdict.reason ? ` Reason: ${verdict.reason}` : ''}`,
    undefined,
    'todopriority'
  );
  ctx.core.brief('info', 'todo_update', ctx.todo.printTodoList());
}

/**
 * The STOP hook: audit the todo list when the reply closes with
 * `#requestPriority`. Never holds the turn; every failure is a no-op.
 *
 * @returns the verdict that was applied, or undefined when nothing changed.
 */
export async function reconcileTodoPriority(
  env: MachineEnv,
  finalContent: string | undefined
): Promise<PriorityVerdict | undefined> {
  // Main only: teammates mail the lead, which owns the displayed checklist.
  if (env.scope !== 'main') return undefined;
  // PLAN MODE: a plan turn produces a plan, not executed work — nothing to audit.
  if (env.sequence.isPlanMode()) return undefined;
  if (!closesWithPriority(finalContent)) return undefined;

  const { triologue, ctx } = env;
  const prompt = `${PRIORITY_PROMPT}\n\nCurrent todo list:\n${ctx.todo.printTodoList()}`;

  let raw: string;
  try {
    startSpinner('Auditing todo list...');
    try {
      raw = await ctx.core.escAware(
        (ac) =>
          forkChat(
            triologue.getMessages(),
            loader.getToolsForScope(env.scope),
            prompt,
            ac.signal,
            'none',
            PRIORITY_RETRY_CONFIG
          ),
        () => ''
      );
    } finally {
      stopSpinner();
    }
  } catch (err) {
    agentIO.verbose(
      'stop',
      `priority check failed, leaving todo list unchanged: ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }

  // ESC pressed during the fork: the user wants control back — do not mutate.
  if (agentIO.isNeglectedMode()) return undefined;

  const verdict = parsePriorityVerdict(raw);
  if (!verdict.replace) return undefined;

  applyPriorityVerdict(env, verdict);
  return verdict;
}
