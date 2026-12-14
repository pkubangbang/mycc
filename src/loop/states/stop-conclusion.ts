/**
 * stop-conclusion.ts - `#requestConclusion` → ONE `mycc_title` round-trip
 *
 * WHAT IT DOES
 * ------------
 * A reply that CLOSES with `#requestConclusion` declares a chapter boundary, but
 * the model never names the chapter itself. STOP therefore decides, with ONE
 * forkChat, whether that segment still NEEDS ARCHIVING and — when it does —
 * what the title should be. `needsArchiving: true` gets a synthesized
 * `mycc_title` round-trip placed in front of the final assistant message, which
 * is what drives title-anchor segment archiving (title-archive-trigger.ts).
 *
 * PATH a (needsArchiving false / evaluator failure / no title): nothing happens.
 * The store is untouched and the letterbox prints the reply as always.
 * `needsArchiving` is false whenever the chapter is ALREADY named — a
 * `mycc_title` call covering this turn's work already drew the boundary, so
 * archiving again would compact the same segment twice.
 *
 * PATH b (needsArchiving true + title): the REAL handler runs through the
 * ordinary executor (`loader.execute`), so the banner and the window title are
 * set exactly as a model-issued call would set them; the result then becomes the
 * tool result of a synthesized round-trip, and archiving is triggered
 * (fire-and-forget).
 *
 * WHY IT DOES NOT GO THROUGH THE TOOL STAGE
 * -----------------------------------------
 * `states/tool.ts` is the executor for a WHOLE model turn: it walks
 * `chat.hookResult`, honours hook blocking, scores confusion, feeds the
 * embedding tracker, records read files and emits `tool_executed`. None of that
 * applies here — there is one call, chosen by STOP, with no hook in the middle.
 * Only the EXECUTOR is shared (`loader.execute` + the same `escAware` contract),
 * so a tool's own behavior stays identical; the surrounding framework is not.
 *
 * The call is recorded in the turn's `Sequence` (so `/sequence` and hook
 * conditions see that the chapter was named) but deliberately NOT fed to the
 * embedding tracker: a synthesizer-issued call must not score as the agent
 * repeating itself.
 *
 * FAIL-OPEN
 * ---------
 * Every failure (fork throws, non-JSON, ESC, empty title, a tool error, a store
 * that cannot be re-seated) is path a. Naming a chapter is cosmetic relative to
 * finishing the turn; a broken evaluator must never wedge it.
 */

import type { MachineEnv } from '../state-machine.js';
import { loader } from '../../context/shared/loader.js';
import type { RetryConfig } from '../../engine/chat-helpers.js';
import { forkChat } from '../../engine/chat-provider.js';
import { agentIO } from '../agent-io.js';
import { closesWithConclusion } from '../../utils/end-keyword.js';
import { triggerTitleArchive } from '../title-archive-trigger.js';

/** What the checker decided about the closing keyword. */
export interface ConclusionVerdict {
  /**
   * True when the segment this reply closes still needs to be COMPACTED
   * (archived behind a `mycc_title` boundary). False in two cases: the reply
   * closes nothing navigable, OR the chapter is ALREADY named by a `mycc_title`
   * round-trip — its boundary is drawn, and compacting again would archive the
   * same segment twice.
   */
  needsArchiving: boolean;
  /** The window/banner title for that chapter; '' when `needsArchiving` is false. */
  title: string;
  reason?: string;
}

/**
 * Upper bound on the checker's text. The verdict is one small JSON object; a
 * model that starts writing an essay has misunderstood the task.
 */
export const CONCLUSION_MAX_TITLE_LEN = 40;

/**
 * Tight retry budget, mirroring PREVENT_STOP_RETRY_CONFIG: STOP is the worst
 * place to hang. Every failure is fail-open, so a short leash costs nothing but
 * a missed chapter name.
 */
const CONCLUSION_RETRY_CONFIG: Partial<RetryConfig> = {
  firstTokenTimeoutMs: 10_000,
  responseTimeoutMs: 30_000,
  maxRetries: 1,
  baseDelayMs: 500,
  maxDelayMs: 3_000
};

/**
 * The checker prompt. Addressed to the evaluator, not to the user: it states
 * the rule (evidence, not self-declaration) and the title grammar, and it asks
 * for one JSON object only.
 *
 * The question it asks is "does this closing segment still need COMPACTING?" —
 * not "is this a chapter end". The two differ exactly where a `mycc_title`
 * round-trip already named the chapter: the boundary is drawn, so nothing is
 * left to compact even though a chapter did end.
 */
const CONCLUSION_PROMPT = [
  'You are a CHAPTER-ARCHIVING checker for a coding agent.',
  '',
  'The agent just ended its reply with `#requestConclusion`. Archiving a chapter means: run `mycc_title` to draw the boundary of the segment just finished, and compact (summarize) everything up to the previous boundary. You must decide whether that archiving still NEEDS to happen.',
  '',
  'Judge ONLY against the actual artifacts in the conversation above (files created or changed, commands run, tests executed, results reported).',
  '',
  'Set "needsArchiving": false when ANY of these holds:',
  '- the conversation already contains a `mycc_title` call that covers the work this reply reports (the chapter was named — by a real call or by an earlier chapter naming — so its boundary is already drawn and archiving again would compact the same segment twice);',
  '- the work is merely paused, the reply only asks the user a question, or nothing was actually done;',
  '- the reply does not close a coherent piece of work the user may later want to jump back to.',
  '',
  'Set "needsArchiving": true ONLY when the reply delivers a coherent piece of work AND no `mycc_title` call in the conversation covers it yet. Then also write the title for it:',
  '- at most 40 characters;',
  '- a noun or gerund phrase naming what THIS chapter did, e.g. "fixing the bash timeout" or "peer wire reconnect";',
  '- no tool names, no quotes, no trailing punctuation, and do not repeat the keyword itself.',
  '',
  'Reply with ONE JSON object and nothing else:',
  '{"needsArchiving": true|false, "title": "<title, or empty string when needsArchiving is false>", "reason": "<one short sentence>"}'
].join('\n');

/**
 * Parse the checker's reply. Tolerant by design (same policy as
 * parsePreventStopResult): direct JSON first, then the first {...} block, then
 * giving up — a malformed reply is "no archiving", never a throw.
 *
 * `needsArchiving` is fail-closed to FALSE for every shape that is not an
 * explicit `true` WITH a title: a missing, misspelled or non-boolean field
 * means "nothing to archive", which costs at most one chapter title this turn
 * and can never archive the same segment twice.
 */
export function parseConclusionVerdict(raw: string): ConclusionVerdict | null {
  if (typeof raw !== 'string') return null;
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
    if (!match) return null;
    parsed = tryParse(match[0]);
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const title = typeof record.title === 'string' ? record.title.trim().slice(0, CONCLUSION_MAX_TITLE_LEN) : '';
  const reason = typeof record.reason === 'string' ? record.reason : undefined;
  return { needsArchiving: record.needsArchiving === true && title.length > 0, title, reason };
}

/**
 * Ask the checker whether the closing declaration is true, and what the chapter
 * is called. `undefined` means "treat as path a" (failure or abstention).
 */
export async function evaluateConclusion(
  env: MachineEnv,
  finalContent: string | undefined
): Promise<ConclusionVerdict | undefined> {
  const { triologue, ctx, scope } = env;
  // Main only: the banner and the window title belong to the lead's terminal.
  if (scope !== 'main') return undefined;
  if (!closesWithConclusion(finalContent)) return undefined;

  try {
    const raw = await ctx.core.escAware(
      (ac) =>
        forkChat(
          triologue.getMessages(),
          loader.getToolsForScope(scope),
          CONCLUSION_PROMPT,
          ac.signal,
          'none',
          CONCLUSION_RETRY_CONFIG
        ),
      () => ''
    );
    const verdict = parseConclusionVerdict(raw);
    if (!verdict || !verdict.needsArchiving) return undefined;
    return verdict;
  } catch (err) {
    agentIO.verbose(
      'stop',
      `conclusion check failed, skipping the chapter title: ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }
}

/**
 * The STOP hook: name the chapter the reply just closed, when it really closed
 * one. Runs BEFORE the letterbox so the synthesized round-trip and its archiving
 * trigger land before the result is printed.
 *
 * @returns the title that was applied, or undefined when path a was taken.
 */
export async function nameChapterIfDeclared(
  env: MachineEnv,
  finalContent: string | undefined
): Promise<string | undefined> {
  // PLAN MODE: a plan turn produces a plan, not delivered work, so there is no
  // chapter to jump back to — and the checker fork would be a wasted round.
  // Gate BEFORE the fork: plan mode costs zero LLM calls here.
  if (env.sequence.isPlanMode()) return undefined;

  const verdict = await evaluateConclusion(env, finalContent);
  if (!verdict) return undefined;

  // ESC RE-CHECK: the neglected branch in STOP ran BEFORE this hook, so an ESC
  // pressed during the checker fork would otherwise be observed by nobody —
  // the turn would keep going, print a letterbox and, in auto mode, leave auto
  // ON. The user asked for control back: drop the naming entirely.
  if (agentIO.isNeglectedMode()) return undefined;

  const { triologue, ctx } = env;
  const title = verdict.title;

  // Run the REAL handler through the shared executor — same entry point and
  // same ESC semantics as states/tool.ts, without that stage's framework.
  let result: string;
  try {
    result = await ctx.core.escAware(
      (ac) => loader.execute('mycc_title', ctx, { title }, ac.signal),
      () => 'Tool interrupted by user.'
    );
  } catch (err) {
    agentIO.verbose(
      'stop',
      `mycc_title failed, chapter left unnamed: ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }

  // ESC may also land while the handler runs; escAware resolves to its cleanup
  // string, so the user's interrupt is visible here even though the executor
  // swallowed the abort. Same rule as above: no naming after an interrupt.
  if (agentIO.isNeglectedMode()) return undefined;

  // No result sentinel: whatever the executor returned (`OK`, an
  // `Error executing …` string) is the tool's real output and becomes the tool
  // result verbatim. The only thing that stops the splice is the store itself
  // refusing to re-seat — and then the turn simply ends: START re-seats, then
  // STOP ends the turn, then the caller prints F (the letterbox the user reads)
  // and returns to PROMPT.
  const index = triologue.synthesizeToolRoundTripBeforeFinal({
    toolName: 'mycc_title',
    args: { title },
    result
  });
  if (index === null) return undefined;

  // The turn's sequence records the naming (one entry, like a real call). The
  // embedding tracker is deliberately NOT fed: this call was not model-issued.
  env.sequence.add({ tool: 'mycc_title', args: { title }, result, timestamp: Date.now() });

  // Fire-and-forget, exactly like the real-tool path.
  triggerTitleArchive(triologue, index);
  return title;
}
