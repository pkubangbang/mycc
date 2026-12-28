/**
 * hint-round.ts - Hint round: a LOOP-ENHANCER that owns the WHOLE feature
 * (policy + mechanism) and receives its dependencies per call.
 *
 * LOOP ENHANCERS
 * --------------
 * A loop enhancer is a stateless participant OF THE LOOP — one collaborator a
 * state consults inside its step, holding no `MachineEnv` binding and no
 * cross-round state, and INSTALLED as an instance the composition root mounts
 * on the env. `HintRound` (COLLECT's step-3 policy) and `SteeringManager` (the
 * revisioned steering queue) are the two enhancers today; both arrive through
 * `MachineEnv.hintRound` / `MachineEnv.steering`, never as a module singleton,
 * so a test substitutes a fake by building an env instead of mocking a module.
 *
 * OWNERSHIP
 * ---------
 *     collect.ts → env.hintRound.run(env) → HintOutcome
 *                     ├─ gate + breakdown + escAware + outcome  (policy)
 *                     └─ generate → retryLoop
 *                                   ├─ validateHintData
 *                                   └─ preFilterWikiSuggestion
 *
 * The enhancer holds NO reference to `MachineEnv`. `run()` takes the live
 * env as an argument and threads it down to `generate()` / the wiki pre-filter,
 * so the dependency surface is visible at the call site and a test can drive
 * the feature with any env — no binding step, no module-level mutable state.
 *
 * The enhancer holds no cross-round state either: the only dedup signal is
 * the cross-cutting confusion index on `ctx.core`, which other states
 * (llm/hook/prompt) also reset. A second composition therefore shares it
 * safely.
 *
 * The [HINT] note is NOT written here: `run()` reports it in the returned
 * `HintOutcome` and the CALLER (COLLECT) lands it on the triologue, so the
 * enhancer never writes the CONVERSATION — it only posts briefs, while the
 * confusion-index reset belongs to the CALLER once the note has landed. It
 * DOES emit its verdict on the observability channel (`hint_round`), which is
 * a separate, read-only path: a trace is not a conversation write.
 *
 * SCOPE
 * -----
 * Main process only. Children (teammates) never run a hint round: they request
 * guidance from the lead via `mail_to` (see triologue-lite.ts). COLLECT gates
 * its call on `env.scope === 'main'`, so a child never invokes `run()` at all.
 *
 * OUTCOME CONTRACT
 * ----------------
 *  - `{ kind: 'continue' }` — the hint was skipped (the gate closed), so the
 *                    confusion signal is untouched.
 *  - `{ kind: 'continue', confusionSpend }` — the analysis FAILED after its
 *                    bounded attempts. No guidance was produced, so the
 *                    signal is NOT cleared — but it is not preserved whole
 *                    either: the caller DEBITS `confusionSpend` so the same
 *                    failure cannot re-enter the round for free. A signal is a
 *                    one-shot token that buys AT MOST ONE advisory ROUND
 *                    (`A_SIGNAL_BUYS_ONE_ADVISORY_ROUND`); a partial spend is
 *                    how a bought-but-useless round is accounted for.
 *  - `{ kind: 'inject', note, focusOn }` — a hint was produced; the caller
 *                    posts `note` as a [HINT] triologue note, then records
 *                    `focusOn` as `turn.lastHintFocus` and clears the
 *                    confusion signal.
 *  - `{ kind: 'stop' }` — the round was interrupted: ESC during generation, a
 *                    standing neglected mode, or a fault that raced an ESC.
 *                    The caller returns STOP for centralized wrap-up.
 * Every conversation mutation stays with the CALLER: `resetConfusionIndex()`
 * and the failure debit are both its acts, after (or instead of) the note
 * landing — the enhancer never touches the signal.
 */

import type { MachineEnv } from './state-machine.js';
import type { SequenceEvent } from '../hook/sequence.js';
import { retryChat } from '../engine/chat-provider.js';
import { getHintModel } from '../config.js';
import type { WikiModule, SearchResult } from '../types.js';
import { minifyMessages } from '../utils/llm-chat-minifier.js';
import { agentIO } from './agent-io.js';
import { loopEvents, type HintRoundPayload } from './loop-events.js';
import { isCancellation } from './cancellation.js';
import { isCancellationError } from '../engine/chat-helpers.js';
import { formatLocalDateTime } from '../utils/time.js';

/** What a hint round produced and who is responsible for landing it. */
export type HintOutcome =
  | {
      kind: 'continue';
      /**
       * How much of the CONFUSION SIGNAL this round consumed, when it spent
       * some without producing guidance (`> 0` ⇒ decrement by this).
       *
       * A failed analysis cannot leave the signal untouched: the signal is a
       * one-shot token, and "free failure" means the next COLLECT — whose
       * `MIN_MESSAGES_FOR_HINT` gate is already satisfied — launches the whole
       * burst again with no new evidence. Reporting a PARTIAL spend makes the
       * token decay instead of repeating: the next round needs fresh evidence.
       *
       * The AMOUNT is policy and stays here; the DEBIT is the caller's act
       * (`ctx.core.increaseConfusionIndex(-spend)`), so the enhancer still
       * writes nothing and holds no cross-round state.
       */
      confusionSpend?: number;
    }
  | { kind: 'inject'; note: string; focusOn: string }
  | { kind: 'stop' };

// Confusion threshold for hint generation
const CONFUSION_THRESHOLD = 10;
// Minimum message count before hint generation
const MIN_MESSAGES_FOR_HINT = 6;

const ANALYSIS_INSTRUCTION = "Analyze the gap between the user's intent and current progress.";

/**
 * THE budget of one hint round: how many LLM attempts it may spend.
 *
 * The number is a projection of ONE invariant (`A_SIGNAL_BUYS_ONE_ADVISORY_ROUND`):
 * a confusion signal buys at most one advisory round — that budget, not one
 * HTTP call — so the round is a BOUNDED producer, not an unbounded retry burst. Two nested retry layers used
 * to multiply — this outer loop times `retryChat`'s own `DEFAULT_RETRY_CONFIG`
 * (`src/engine/chat-helpers.ts`) — so a single round could hold COLLECT's step 3
 * for minutes. Declaring the attempt cap here and forwarding `maxRetries: 0` to
 * `retryChat` makes this loop the ONLY multiplier.
 *
 * `attempts: 2` keeps ONE retry for the failure it can actually cure — a
 * malformed / unparseable response; a third attempt on the same prompt
 * statistically buys nothing and costs the whole budget again.
 *
 * The per-attempt DEADLINE is deliberately NOT set here: the hint round keeps
 * the chat model's own first-token / liveness windows, so a slow reasoning
 * model gets exactly the patience the main call gets. Only the RETRY LADDER is
 * removed — the round must not re-send four times, but it may take as long as
 * any one chat request would.
 */
const HINT_CALL_BUDGET = { attempts: 2 } as const;

/**
 * How much of the confusion signal a FAILED hint analysis consumes.
 *
 * A fixed absolute debit, NOT a fraction of whatever signal opened the round:
 * every failed analysis subtracts the same amount, so the decay shrinks with
 * the size of the signal instead of halving it. A signal that was already
 * marginal (index just past the gate) is pushed under the gate at once — one
 * useless round and it can no longer buy another. A large one (confusion
 * accumulates with no upper bound) survives several failures, losing the same
 * fixed step each time: from a start of 25 against a gate of 10 it re-enters
 * three more times and the gate closes on the fourth.
 *
 * The invariant it serves is monotonic decay, not a ratio: the signal SHRINKS
 * on every useless round, so retries must be re-earned by fresh confusion from
 * the loop rather than granted for free by the same stale evidence.
 *
 * Expressed as a fraction of the gate only so the two numbers cannot drift:
 * raising CONFUSION_THRESHOLD raises the per-failure debit with it.
 */
const HINT_FAILED_CONFUSION_SPEND = CONFUSION_THRESHOLD / 2;

/**
 * Deadline for ONE wiki pre-filter search inside the hint round.
 *
 * The pre-filter is the round's only unbounded await: its embedding call has no
 * timeout of its own, and ESC does not cover the non-ESC case. Five seconds is
 * generous for a warm local embedding model and short enough that a wedged one
 * cannot dominate the round.
 */
const HINT_PRE_FILTER_DEADLINE_MS = 5_000;

/**
 * Emit one `hint_round` verdict. Called on EVERY exit of `run()` — the gate's
 * silent `continue`, ESC's `stop`, the exhausted-retry `continue`, and a real
 * `inject` — so a trace always answers "what did this round decide, and on what
 * inputs?", including when it decided not to run at all.
 *
 * `loopEvents.emit` is a Map lookup that returns immediately when no listener
 * is attached, so the production path pays nothing for this.
 */
function emitHintRound(payload: HintRoundPayload): void {
  loopEvents.emit('hint_round', payload);
}

/**
 * Similarity bar for the hint's wiki PRE-FILTER (0-1).
 *
 * Set to the SYSTEM bar (matching getSkillMatchThreshold, 0.5): a wiki
 * suggestion must clear the same relevance bar the rest of the system treats
 * as "actually related". A lower, hint-specific bar (e.g. 0.25) was tried and
 * rejected as too tolerant — it admits weak matches that name a plausible but
 * irrelevant document, which is more misleading than muting the line.
 *
 * Consequence: honest corpus hits that score below 0.5 are muted. That is the
 * intended trade-off — the pre-filter's job is to suppress doubt, not to
 * manufacture a wiki lead.
 *
 * Overridable via HINT_WIKI_SIMILARITY_BAR for tuning.
 */
const HINT_WIKI_SIMILARITY_BAR = (() => {
  const val = process.env.HINT_WIKI_SIMILARITY_BAR;
  const parsed = val ? parseFloat(val) : NaN;
  return Number.isFinite(parsed) ? parsed : 0.5;
})();

const HINT_SCHEMA = {
  type: 'object',
  properties: {
    blocker: {
      type: 'string',
      description:
        'What is preventing progress. Use "no blockers" if there are no real blockers. Be specific and concise.'
    },
    next_step: {
      type: 'string',
      description:
        'Concrete, actionable next step describing what the remaining task IS (not a "Continue ..." authorization to progress past a review point). May also carry efficiency guidance (e.g. batch independent tool calls) when the agent is making cautious single-tool turns, or land an undone task the briefs keep restating by naming `todo_create` / `todo_update` for it.'
    },
    focus_on: {
      type: 'string',
      description: 'Key area or priority to focus on.'
    },
    wiki_domain: {
      type: 'string',
      description:
        'One domain name copied EXACTLY from the "Available Wiki Domains" list in the prompt. NEVER invent a domain name — a domain not in that list has no documents.'
    },
    wiki_query: {
      type: 'string',
      description:
        'Search query for the wiki knowledge base. Use 3-8 keywords describing the specific knowledge gap, NOT a full sentence. Base the query on the actual error messages, tool names, or concepts visible in the conversation. Examples: "intent language verb object table", "ollama retry timeout configuration", "worktree branch switching git". Guessing is encouraged — a rough keyword query is far better than leaving this empty. Leave empty only when the blocker is purely about code logic or syntax.'
    }
  },
  // The three GUIDANCE fields, and only those, are required. wiki_domain /
  // wiki_query stay in the schema so the model still aims at a search, but a
  // missing one must not void the analysis: an OpenAI-compatible endpoint takes
  // `format` as plain `response_format:{type:'json_object'}` (src/engine/
  // deepseek.ts), which guarantees VALID JSON and not schema conformance — so
  // requiring them turned the most common response into a retry, and the wiki
  // line is already muted wholesale when the pre-filter finds no hit. A missing
  // suggestion costs nothing downstream; a voided analysis costs a whole call.
  required: ['blocker', 'next_step', 'focus_on']
} as const;

/**
 * The analysis system prompt.
 *
 * FIELD SEMANTICS LIVE IN HINT_SCHEMA, not here. That schema is attached to the
 * request as its `format` field, so the model reads each field's rules at the
 * field it must fill in; restating them in prose added a second copy of every
 * rule (the wiki 3-8-keyword construction in particular), and the two copies
 * could drift. This prompt carries only what a schema description cannot: the
 * ORDER of the analysis, the evidence-reading rules, and what NOT to do.
 *
 * Every example is inline with the rule it illustrates, for the same reason —
 * a trailing EXAMPLES block repeated the rules above it.
 *
 * HARD CONSTRAINTS that must survive any edit here:
 *  - wiki_domain may only copy a name from the "Available Wiki Domains" list;
 *    an invented domain has no documents, so the suggestion is a dead end.
 *  - No example may name a fixed domain: the list is dynamic.
 *  - The sentence ANALYSIS_INSTRUCTION must not appear in this text —
 *    retryLoop splits the USER prompt on it, and sanitizeField defuses any
 *    occurrence in injected values; a copy here would be invisible to both.
 */
const HINT_SYSTEM_PROMPT = `You are a problem-analysis assistant. Analyze the gap between the user's intent and the agent's current progress, then output a structured JSON analysis.

CRITICAL INSTRUCTIONS:
1. If there are NO REAL blockers preventing progress, set blocker to exactly: "no blockers" — never fabricate one.
2. Even with "no blockers", still fill next_step / focus_on / wiki_query with a genuine description of the current task.
   - Good: {"blocker":"no blockers","next_step":"The remaining work is completing test coverage for the compact module","focus_on":"completing test coverage"}
   - Never frame next_step as a "Continue ..." or "you're fine, keep going" authorization to move past a review point. Describe what the remaining task IS. The [HINT] note is always injected, so the agent will read whatever you write here.
3. Any prior [HINT] notes in the context are your own earlier analyses. If the same advice was already given and not acted on, escalate — change the advice, widen the scope, or name why the previous suggestion failed — instead of repeating it.
4. When the blocker involves errors, unfamiliar tools, or missing knowledge, suggest a wiki search by setting wiki_domain and wiki_query; leave both empty only when the blocker is purely about code logic or syntax.
   - wiki_domain: pick ONLY from the "Available Wiki Domains" list below — copy a name exactly; NEVER invent one. A domain not in that list has no documents, so the suggestion is a dead end. No example below names a domain: the list is dynamic.
   - wiki_query: build it exactly as its schema description mandates (3-8 space-separated keywords, not a sentence, guessing encouraged, filled even when there are no blockers).
   - Example (wiki fields omitted on purpose — fill them from the list and the schema): {"blocker":"Agent doesn't know how to register a new wiki domain programmatically","next_step":"Search wiki for the domain-registration API and follow the documented pattern","focus_on":"wiki domain registration API"}
5. In the conversation context, tool calls tagged as ti[hook-name]|tool-name|args were injected by a hookish skill, NOT chosen by the agent. When diagnosing confusion, consider whether a hook is misbehaving — injecting the wrong tool, blocking spuriously, replacing incorrectly, or firing when it shouldn't. If a hook is the blocker, name the hook skill in the blocker field and describe what it is doing wrong.
6. Cautious moves: repeated single-tool-call turns where independent calls could have been batched (reading files one at a time, pinning todos one by one, creating issues one per turn) are an efficiency gap, not a blocker — set blocker to "no blockers" and put a concrete batch encouragement in next_step. Do NOT encourage batching when one call's arguments depend on another's result (creating a todo then pinning it by id, reading a file then editing it) or for brief and recap, which must each be called alone.
   - Example: {"blocker":"no blockers","next_step":"You are making one tool call per turn. Batch independent calls — emit all the read_file / todo_pinning / issue_create calls with no data dependency on each other in a single response. Do not batch calls where one needs another's result, and keep brief and recap alone.","focus_on":"batching independent tool calls"}
7. JUDGE STUCK-NESS FROM EVIDENCE, NOT LENGTH. The prompt carries out-of-band state under "## Todo List", "## Mode & Write Scope", "## Recent Permission Blocks" and "## Loop Evidence". Never infer a blocker from how long the conversation is.
   - Name the blocked todo (its number) in next_step when one is clearly the obstacle.
   - When "## Recent Permission Blocks" is present, the goal is right but the REQUEST is wrong: name the rule and give the exact fix (reformat the intent to VERB OBJECT PARAM TO PURPOSE, switch off plan mode, call git_commit instead of bash git commit, or ask the lead to run it).
   - Example: {"blocker":"Agent repeatedly gets 'Error: [Intent]' when calling bash","next_step":"Review the intent-language VERB/OBJECT vocabulary and reformat the bash intent","focus_on":"intent-language syntax for bash tool"}
   - "No repeated-action evidence in the recent window" is EVIDENCE OF ABSENCE: do not invent a tool loop; treat the blocker as an unresolved task.
8. "## Recent Briefs (this session)" lists the last status updates YOUR agent posted, oldest first — its own words about what it is doing. Use them to judge whether the work has drifted from the user's request or from its own stated plan; a loop is often an agent faithfully executing a stale intention. Do NOT copy a brief into next_step, and do NOT treat a brief as the user's request. When the briefs restate the SAME work as still undone and "## Todo List" does not track it, that work belongs in the todo list: point next_step at \`todo_create\` (or \`todo_update\` on the existing row) to land it, instead of letting it be restated in another brief.
9. Reply with ONLY a JSON object matching the JSON schema attached as this request's format field, with no commentary and no markdown fences. The five fields are blocker, next_step, focus_on, wiki_domain, wiki_query; wiki_domain and wiki_query may be empty strings.
`;

/**
 * Why a hint round stopped, when it stopped. Three sources used to collapse
 * into one `{kind:'stop'}`: the caller's ESC, neglected mode (an earlier ESC
 * still standing), and a real fault that raced an ESC and was swallowed by the
 * cancellation check. They call for different follow-ups, so the trace names
 * which one fired.
 */
export type HintAbortCause = 'esc' | 'neglected' | 'fault-during-esc';

/** Shape of the parsed hint data from the LLM response. */
interface HintData {
  blocker: string;
  next_step: string;
  focus_on: string;
  wiki_domain: string;
  wiki_query: string;
  /**
   * Why the wiki pre-filter dropped the suggestion, when it did.
   *
   * Without this, THREE different situations render identically inside the
   * [HINT] note: the model proposed no search at all, it proposed one whose
   * domain/query never matched a document, or the search itself threw. A reader
   * of the note (the agent, deciding whether to search by hand) cannot tell
   * "the knowledge base had nothing" from "the lookup broke".
   *
   * Absent = the suggestion survived (or none was proposed).
   */
  wikiMuted?: 'no-hit' | 'search-error';
}

/**
 * Detect repeated tool actions that signal a dead-loop, to feed the hint round
 * as objective evidence (so the LLM's next_step advice targets the actual loop)
 * instead of a vague "the conversation feels long" feeling.
 *
 * A "repeated action" = the same tool called 3+ times in the recent window with
 * results that share the same error-ish prefix. We look at the trailing events
 * (the recent window) and group consecutive same-tool calls; if 3+ share a
 * common error prefix, we report it. Bash is keyed by its first command clause
 * (so repeated `pnpm test` runs group together even when the tail differs);
 * other tools are keyed by a stable arg (path/name/command).
 *
 * Returns a human-readable line like:
 *   "Repeated actions: edit_file ×4 (results start with "Error: old_text not found")"
 * or null if no repetition is found. The hint-round prompt surfaces this line
 * to the LLM as objective evidence of a loop.
 *
 * Exported for unit testing (see src/tests/loop/states/collect-repeated.test.ts).
 */
export function detectRepeatedActions(events: SequenceEvent[]): string | null {
  if (events.length < 3) return null;
  // Inspect only the trailing window — a dead-loop is a RECENT phenomenon.
  const window = events.slice(-8);
  // Group consecutive same-tool calls; report the largest group with 3+ that
  // also share an error prefix in their results.
  const groups: Array<{ tool: string; events: SequenceEvent[] }> = [];
  for (const ev of window) {
    const last = groups[groups.length - 1];
    if (last && last.tool === ev.tool) {
      last.events.push(ev);
    } else {
      groups.push({ tool: ev.tool, events: [ev] });
    }
  }
  let best: { tool: string; count: number; prefix: string } | null = null;
  for (const g of groups) {
    if (g.events.length < 3) continue;
    const prefix = commonErrorPrefix(g.events.map((e) => e.result || ''));
    if (prefix) {
      const candidate = { tool: g.tool, count: g.events.length, prefix };
      if (!best || candidate.count > best.count) best = candidate;
    }
  }
  if (!best) return null;
  return `Repeated actions: ${best.tool} ×${best.count} (results start with "${best.prefix}")`;
}

/**
 * Find the longest common error prefix across results that look like errors.
 * Only considers results that start with an error-ish marker; if fewer than
 * 3 share a prefix, returns null (not a dead-loop signal).
 */
function commonErrorPrefix(results: string[]): string | null {
  const errorish = results.filter((r) => {
    const lower = r.toLowerCase();
    return (
      lower.startsWith('error:') ||
      lower.startsWith('error ') ||
      lower.startsWith('failed') ||
      lower.includes('not found') ||
      lower.includes('no such') ||
      lower.includes('does not match')
    );
  });
  if (errorish.length < 3) return null;
  // Longest common prefix of the first 40 chars (enough to identify the
  // repeated error class without dumping a whole message into the breakdown).
  const snippets = errorish.map((r) => r.slice(0, 40));
  let prefix = snippets[0];
  for (const s of snippets) {
    while (prefix && !s.startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
    }
    if (!prefix) break;
  }
  return prefix && prefix.length >= 6 ? prefix : null;
}

/**
 * HintRound — stateless enhancer owning the whole hint-round feature.
 *
 * Entry point:
 *   run(env) — COLLECT step 3: gate → generate → handle the outcome.
 *                    The live MachineEnv is an ARGUMENT, not a field; the
 *                    returned HintOutcome tells the caller whether it must
 *                    land a [HINT] note on the triologue.
 *
 * Carries NO per-turn throttle state: its only dedup is the cross-cutting
 * confusion index on `ctx.core`, which other states (llm/hook/prompt) also
 * reset. So the state machine never resets it at turn boundaries, and one
 * instance serves every composition.
 */
export class HintRound {
  /**
   * COLLECT step 3: generate a hint round when confusion is high.
   *
   * @param env  the live machine environment (triologue + ctx + sequence +
   *             embedding tracker); passed per call, never stored.
   * @returns `{ kind: 'stop' }` if ESC aborted the hint round (caller returns
   *          STOP for centralized wrap-up); `{ kind: 'inject', note, focusOn }`
   *          when a hint was produced — the caller posts `note` as a [HINT]
   *          note and only then records `focusOn` as `turn.lastHintFocus` and
   *          clears the confusion signal (`ctx.core.resetConfusionIndex()`).
   *          The caller owns all three acts, so neither the focus nor the reset
   *          can describe a hint that failed to land; `{ kind: 'continue' }`
   *          for a skipped round or a FAILED analysis (no hint injected — the
   *          confusion signal is deliberately NOT cleared, but the failure
   *          path additionally reports a partial `confusionSpend`, so the
   *          signal decays rather than repeating whole).
   */
  async run(env: MachineEnv): Promise<HintOutcome> {
    const { triologue, ctx } = env;
    // One clock for the whole round: every verdict exit reports how long the
    // caller was held, and the model it was held for.
    const startedAt = Date.now();
    const duration = (): number => Date.now() - startedAt;
    const hintModel = getHintModel();
    const confusionIndex = ctx.core.getConfusionIndex();
    const messageCount = triologue.getMessagesRaw().length;

    if (confusionIndex < CONFUSION_THRESHOLD || messageCount < MIN_MESSAGES_FOR_HINT) {
      // The gate closes on most passes and used to say nothing, which is why
      // "why was there no hint this round?" could only be answered by reading
      // the source. Emitting on this path is the whole point of the event: the
      // two inputs ride along so a report can tell which side missed.
      emitHintRound({
        gateOpen: false,
        confusionIndex,
        messageCount,
        outcome: 'skipped',
        attempts: 0,
        focusOn: '',
        promptChars: 0,
        durationMs: duration(),
        model: hintModel
      });
      return { kind: 'continue' };
    }

    // Use brief for hint round notification (user-facing)
    ctx.core.brief('info', 'loop', 'Generating hint...');
    const pendingSkills = env.conditions.getPending();
    // Use escAware for ESC-interruptible hint generation
    const result = await ctx.core.escAware(
      async (abortController) => {
        return await this.generate(env, abortController, pendingSkills);
      },
      () => {
        // ESC pressed during hint generation — report it in the same shape the
        // enhancer's own exits use, so `run()` has ONE narrowing rule and the
        // stop path still reaches STOP for centralized wrap-up (stop.ts handles
        // startWrapUp + auto-off + setNeglectedMode).
        return { status: 'aborted', abortCause: 'esc', attempts: 0, promptChars: 0 } as const;
      }
    );

    // A stop, from any of the three sources: a fresh ESC during generation, a
    // standing neglected mode (the pre-check in generate()), or a genuine fault
    // that raced an ESC and was swallowed by the cancellation check. They share
    // the same consequence — STOP, for centralized wrap-up — but they need
    // different follow-ups, so the cause rides on the trace instead of being
    // flattened into "aborted".
    if (result.status === 'aborted') {
      emitHintRound({
        gateOpen: true,
        confusionIndex,
        messageCount,
        outcome: 'aborted',
        // The attempts actually spent before the abort. Reporting 0 here made
        // an ESC on attempt 3 indistinguishable from one on attempt 1, which
        // is precisely what this event exists to tell apart.
        attempts: result.attempts,
        focusOn: '',
        promptChars: result.promptChars,
        durationMs: duration(),
        model: hintModel,
        abortCause: result.abortCause
      });
      return { kind: 'stop' };
    }
    // Capture focus_on from a successful hint round (hint source for the
    // composite keyword extraction in collect-skill.ts step 6). Reported to
    // the caller, which records it only once the note has actually landed —
    // so a focus can never describe a hint the user never saw.
    const success = result.status === 'success' ? result : null;
    const focusOn = success ? success.focusOn : '';
    // If the hint analysis FAILED (malformed output exhausted the bounded
    // attempt budget), NO hint was injected — so this must NOT be treated as a
    // successful intervention. The confusion signal is NOT cleared: clearing it
    // would hide the fact that no guidance was delivered and force confusion to
    // re-accumulate from scratch before the loop retries.
    //
    // It is not PRESERVED untouched either. A free failure re-enters the round
    // on the very next COLLECT (MIN_MESSAGES_FOR_HINT is long satisfied), so the
    // round would repeat forever on evidence that produced nothing. Returning a
    // PARTIAL spend makes the signal DECAY: the same failure twice costs the
    // whole threshold, and a retry then needs fresh confusion. The debit is the
    // caller's act (collect.ts step 3) — the amount is policy and stays here.
    if (result.status === 'failed') {
      emitHintRound({
        gateOpen: true,
        confusionIndex,
        messageCount,
        outcome: 'failed',
        attempts: result.attempts,
        focusOn: '',
        promptChars: result.promptChars,
        durationMs: duration(),
        model: hintModel
      });
      ctx.core.brief(
        'warn',
        'loop',
        'Hint analysis failed (malformed output); spending part of the confusion signal so the round re-arms only on fresh evidence.'
      );
      return { kind: 'continue', confusionSpend: HINT_FAILED_CONFUSION_SPEND };
    }
    // 'aborted' and 'failed' returned above. The reset belongs to the CALLER,
    // which performs it after landing the note: clearing the signal is the
    // caller's verdict that the hint IS in the conversation.
    emitHintRound({
      gateOpen: true,
      confusionIndex,
      messageCount,
      outcome: 'injected',
      attempts: result.attempts,
      focusOn,
      promptChars: result.promptChars,
      durationMs: duration(),
      model: hintModel
    });
    return { kind: 'inject', note: result.note, focusOn };
  }

  /**
   * Generate a hint round and hand the rendered [HINT] text back to the caller.
   *
   * Extracts focused context from the triologue's messages, queries the LLM
   * for structured problem analysis and formats it. Posting is the CALLER's
   * job — this method only reports the note text. Supports abort via
   * AbortController for ESC.
   *
   * @param env - the live machine environment (never stored)
   * @param abortController - Abort controller for ESC handling
   * The prompt is assembled from OUT-OF-BAND state only (state the transcript
   * cannot reconstruct) plus the transcript view — see the buildStateSections() helper.
   * @param pendingSkills - Skills with 'when' but no compiled condition
   * @returns 'aborted' if ESC was pressed, 'failed' after bounded malformed-output retries,
   *   or a success object carrying the rendered note.
   */
  private async generate(
    env: MachineEnv,
    abortController: AbortController,
    pendingSkills?: string[]
  ): Promise<
    | { status: 'aborted'; abortCause: HintAbortCause; attempts: number; promptChars: number }
    | { status: 'failed'; attempts: number; promptChars: number }
    | { status: 'success'; focusOn: string; note: string; attempts: number; promptChars: number }
  > {
    // Neglected mode is its own abort source: an EARLIER ESC is still standing,
    // so nothing was interrupted here and no LLM call was even attempted.
    if (agentIO.isNeglectedMode()) return { status: 'aborted', abortCause: 'neglected', attempts: 0, promptChars: 0 };

    // Build compact conversation context for analysis
    const messages = env.triologue.getMessagesRaw();

    // Filter out system noise messages that would distract hint analysis.
    // REMINDER covers the one-shot reminders (steering, uploads, hand-over
    // output); NUDGE covers the periodic COLLECT nudges.
    // WRAP_UP remains a hardcoded string prefix (no longer a NoteCategory, but
    // the literal "[WRAP_UP] ..." still appears in the triologue from beginWrapUp()).
    //
    // [HINT] notes need finer handling: the category is shared by TWO producers —
    // this analyzer ("Problem Analysis: ...") and the skill suggester
    // (collect-skill.ts injectSkillHint: "New relevant skills / Still available").
    // Keep ONLY this analyzer's own prior output (identified by its body heading),
    // so it can see what it already advised and escalate instead of re-deriving
    // the same blocker every cycle (B-2). A skill-suggestion hint is NOT problem
    // analysis; feeding it in would make the analyzer mistake a skill nudge for
    // its own earlier advice.
    const filteredMessages = messages.filter((msg) => {
      if (msg.role === 'system') return false;
      if (msg.role === 'user' && msg.content) {
        // NUDGE joins the excluded set: periodic COLLECT nudges (todo/brief/
        // worktree/team snapshots) carry no diagnosis, so feeding them to the
        // analyzer would read as conversation. Note this runs on
        // getMessagesRaw() — the UNFOLDED array — so the rationale is "not
        // diagnostic", not "already elided"; see docs/loop/note-taxonomy.md §3.
        if (/^\[(?:NUDGE|REMINDER|WRAP_UP)\]/.test(msg.content)) return false;
        if (msg.content.startsWith('[HINT]') && !/^\[HINT\]\s*Problem Analysis:/s.test(msg.content)) return false;
      }
      return true;
    });

    const compactContext = minifyMessages(filteredMessages, {
      maxContentLength: 300,
      maxArgsLength: 100,
      truncateToolOutput: true
    });

    // Derive wiki domains from the live wiki module. Guarded: in a child
    // process listDomains() is an IPC round-trip that can reject — a failed
    // domain list must degrade to 'No domains available', not fail the whole
    // hint round.
    let domains: Awaited<ReturnType<WikiModule['listDomains']>> = [];
    if (env.ctx.wiki) {
      try {
        domains = await env.ctx.wiki.listDomains();
      } catch (err) {
        agentIO.verbose(
          'triologue',
          `Hint wiki listDomains failed; proceeding with no domains: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    const wikiDomainNames = new Set(domains.map((d) => d.domain_name));
    const domainInfo =
      domains.length > 0
        ? domains.map((d) => `- ${d.domain_name}${d.description ? `: ${d.description}` : ''}`).join('\n')
        : 'No domains available';

    const duplicationReport = env.requestEmbeddingTracker.getDuplicationReport();

    const userPrompt = [
      ...buildStateSections(env),
      '## Conversation Context',
      compactContext,
      '',
      '## Available Wiki Domains',
      domainInfo,
      '',
      duplicationReport,
      '',
      ANALYSIS_INSTRUCTION
    ].join('\n');

    // Malformed output is retryable but must be bounded — by HINT_CALL_BUDGET,
    // the ONE place this round's cost is declared.
    // retryLoop owns one request/parse/validation attempt; generate() owns the
    // attempt cap.
    //
    // `rejected` carries WHY the previous attempt was refused into the next
    // one. It is a LOCAL of this method on purpose (see the assignment below):
    // the reason is scoped to the round that produced it, so the first attempt
    // of every round starts with no reason at all.
    let rejected: string | undefined;
    for (let attempt = 1; attempt <= HINT_CALL_BUDGET.attempts; attempt++) {
      if (abortController.signal.aborted) {
        return { status: 'aborted', abortCause: 'esc', attempts: attempt - 1, promptChars: userPrompt.length };
      }
      const outcome = await this.retryLoop(env, abortController, userPrompt, wikiDomainNames, pendingSkills, rejected);
      if (outcome.status !== 'retry') {
        return outcome.status === 'aborted'
          ? outcome
          : { ...outcome, attempts: attempt, promptChars: userPrompt.length };
      }
      // The rejection reason lives HERE and nowhere else: a local of this
      // method, so it dies with the round. It is never a field of the
      // enhancer — a lingering reason would be prepended to the first attempt
      // of the NEXT round, describing an output that round never produced.
      rejected = outcome.reason;
      agentIO.verbose(
        'triologue',
        `Hint round attempt ${attempt}/${HINT_CALL_BUDGET.attempts} needs retry (${outcome.reason})`
      );
    }
    // The failed branch used to return the bare string 'failed', which carried
    // no attempt count — so a trace could not tell "the model never emitted
    // JSON" from "it emitted JSON that failed validation on every attempt".
    // The count now rides on the outcome itself.
    return { status: 'failed', attempts: HINT_CALL_BUDGET.attempts, promptChars: userPrompt.length };
  }

  /**
   * One iteration of the hint-round retry loop.
   *
   * Issues a single retryChat call with the assembled user prompt, parses the
   * JSON response, validates the required fields, and formats the HINT note —
   * which it RETURNS rather than posting; the caller lands it on the
   * triologue.
   *
   * @param abortController - Abort handling
   * @param userPrompt - The fully assembled analysis prompt (context + score + domains)
   * @param wikiDomainNames - Set of registered wiki domain names (for pre-filter validation)
   * @param pendingSkills - Skills with 'when' but no compiled condition (for notification)
   * @param retryHint - WHY the previous attempt of THIS round was refused, if
   *   there was one. The caller (generate()) owns it; it is never stored on the
   *   enhancer, so it cannot outlive the round that produced it. Appended to a
   *   COPY of the prompt — the caller's `userPrompt` is never mutated, or the
   *   reason would accumulate across attempts and the reported `promptChars`
   *   would stop measuring the base prompt.
   * @returns 'aborted' if ESC was pressed, 'success' if a hint was rendered
   *   and returned for the caller to post, `{status:'retry'}` carrying the
   *   rejection REASON if the response was malformed/unparseable or failed
   *   validation and the caller should loop. The reason is what makes the
   *   second attempt different from the first instead of a verbatim resend.
   *   Any non-abort error is rethrown to the caller.
   */
  private async retryLoop(
    env: MachineEnv,
    abortController: AbortController,
    userPrompt: string,
    wikiDomainNames: Set<string>,
    pendingSkills?: string[],
    retryHint?: string
  ): Promise<
    | { status: 'aborted'; abortCause: HintAbortCause; attempts: number; promptChars: number }
    | { status: 'retry'; reason: string }
    | { status: 'success'; focusOn: string; note: string; promptChars: number }
  > {
    try {
      agentIO.verbose('triologue', 'Hint round request');
      const truncatedPrompt = `${userPrompt.split(ANALYSIS_INSTRUCTION)[0]}${ANALYSIS_INSTRUCTION}`;
      agentIO.verbose('triologue', truncatedPrompt, '');

      // The repair line is built on a LOCAL copy of the prompt: mutating
      // `userPrompt` would append it again on every further attempt of the
      // same round and inflate the promptChars this round reports.
      const attemptPrompt = retryHint
        ? [
            userPrompt,
            '',
            '## Previous Output Rejected',
            `Your previous output was rejected before it could be used: ${retryHint}.`,
            'Reply with ONLY a JSON object matching the attached schema — every required field must be a non-empty string.'
          ].join('\n')
        : userPrompt;

      const response = await retryChat(
        {
          // The hint round may run a DIFFERENT model from the chat model, but
          // always one of the ACTIVE provider: getHintModel() reads that
          // provider's hint-model env key and falls back to the chat model.
          model: getHintModel(),
          messages: [
            { role: 'system', content: HINT_SYSTEM_PROMPT },
            { role: 'user', content: attemptPrompt }
          ],
          format: HINT_SCHEMA,
          think: true
        },
        {
          signal: abortController.signal,
          neglected: agentIO.isNeglectedMode(),
          // HINT_CALL_BUDGET, not retryChat's DEFAULT_RETRY_CONFIG: an advisory
          // analysis must not inherit the transport retry ladder built for the
          // user-facing chat call (maxRetries 3 = 4 POSTs with a first-token
          // deadline escalating 20→40→80→120s). maxRetries 0 keeps ONE POST per
          // attempt, so generate()'s attempt cap is the only multiplier. The
          // per-attempt timeouts stay at the chat model's own defaults — the
          // hint round is as patient as one chat request, it just does not
          // repeat it four times.
          maxRetries: 0
        }
      );

      const rawContent = response.message.content || '{}';

      let hintData: HintData;
      try {
        const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
        if (!jsonMatch) {
          agentIO.verbose('triologue', 'No JSON found in hint response, retrying...');
          return { status: 'retry', reason: 'no JSON object was found in your reply' };
        }
        hintData = JSON.parse(jsonMatch[0]);
        agentIO.verbose('triologue', `Hint round parsed result: ${JSON.stringify(hintData, null, 2)}`);
      } catch {
        agentIO.verbose('triologue', 'JSON parse failed in hint response, retrying...');
        return { status: 'retry', reason: 'your reply was not valid JSON' };
      }

      // Schema validation: per-field checks via validateHintData(). On
      // failure, log the named bad fields and retry. On success, the method
      // also normalizes (trims) the text fields in place.
      //
      // The named bad fields ARE the repair instruction: they travel back to
      // the model as the next attempt's rejection reason, which is the one
      // failure class a verbatim resend could never cure.
      const validationErrors = this.validateHintData(hintData);
      if (validationErrors.length > 0) {
        agentIO.verbose('triologue', `Hint round invalid fields, retrying: ${validationErrors.join('; ')}`);
        return {
          status: 'retry',
          reason: `these required fields were missing, empty or not strings: ${validationErrors.join('; ')}`
        };
      }

      // Executed semantic pre-filter: the hint LLM GUESSES a domain+query (a
      // blind suggestion). Before surfacing it we EXECUTE a real semantic
      // search so the emitted line is always verifiably helpful — a suggestion
      // that finds nothing is dropped entirely rather than handed to the main
      // agent as a dead-end. This is the enforcement layer: the manager, not
      // the main LLM's goodwill, guarantees the wiki line is actionable.
      await this.preFilterWikiSuggestion(env, hintData, wikiDomainNames, abortController);

      // ESC may have landed during the pre-filter's awaited search. Check
      // before injecting so the interrupt still aborts the hint (the loop top
      // only guards the next iteration, not this note).
      if (abortController.signal.aborted) {
        return { status: 'aborted', abortCause: 'esc', attempts: 0, promptChars: userPrompt.length };
      }

      // Format hint data for better readability
      const hintLines: string[] = ['Problem Analysis:'];
      hintLines.push('');
      hintLines.push(`**Blocker:** ${hintData.blocker}`);
      hintLines.push(`**Next Step:** ${hintData.next_step}`);
      hintLines.push(`**Focus On:** ${hintData.focus_on}`);
      if (hintData.wiki_domain && hintData.wiki_query) {
        hintLines.push(
          `**Wiki Search:** call \`wiki_get(domain="${hintData.wiki_domain}", query="${hintData.wiki_query}")\` to check the knowledge base for background on this blocker.`
        );
      } else if (hintData.wikiMuted) {
        // The two muted cases need different next actions: "the base has
        // nothing" means search by hand with different words, "the lookup
        // broke" means retry or check the wiki wiring. Rendering neither (the
        // old behaviour) made them look like "no search was ever proposed".
        hintLines.push(
          hintData.wikiMuted === 'search-error'
            ? '**Wiki:** a knowledge-base search was attempted and FAILED (not a miss) — retry it, or check the wiki wiring.'
            : '**Wiki:** the knowledge base returned no match for the suggested query — search by hand with different words.'
        );
      }
      if (pendingSkills && pendingSkills.length > 0) {
        hintLines.push(
          `**Also:** ${pendingSkills.map((s) => `'${s}'`).join(', ')} ${pendingSkills.length === 1 ? 'needs' : 'need'} compiling via \`skill_compile\` before the hook system can process ${pendingSkills.length === 1 ? 'it' : 'them'}.`
        );
      }
      hintLines.push('');

      // Posting is the CALLER's job — hand the rendered text back.
      return {
        status: 'success',
        focusOn: hintData.focus_on,
        note: hintLines.join('\n'),
        promptChars: userPrompt.length
      };
    } catch (err) {
      // Structural, not message-sniffing: an abort reaches here in several
      // shapes (StreamAbortedError, a bare DOMException, the caller-cancel
      // marker, or a raw non-Error abort reason). Matching the literal string
      // 'Request aborted' recognised exactly one of them.
      if (isCancellation(err, abortController.signal)) {
        // `isCancellation` also returns true for ANY error once the caller's
        // signal is aborted — so a genuine fault (a failed embedding call, a
        // corrupt wiki file) that races an ESC would be silently converted to
        // 'aborted' with no trace. The unwind is still right (the user asked to
        // stop), but the lost error must be observable, and — crucially — a real
        // fault must be distinguishable from the user's ESC and from neglected
        // mode, which all end up as the same `{kind:'stop'}`.
        const abortCause: HintAbortCause = isCancellationError(err) ? 'esc' : 'fault-during-esc';
        if (abortCause === 'fault-during-esc') {
          agentIO.verbose(
            'hint',
            `hint request rejected while ESC was pending; reporting '${abortCause}' and dropping: ${
              err instanceof Error ? `${err.name}: ${err.message}` : String(err)
            }`
          );
        }
        return { status: 'aborted', abortCause, attempts: 0, promptChars: userPrompt.length };
      }
      throw err;
    }
  }

  /**
   * Execute the hint LLM's GUESSED wiki suggestion as a real semantic search,
   * mutating hintData so the emitted line is only kept when it verifiably hits.
   *
   * The hint LLM proposes domain+query BLIND (it cannot see document contents),
   * so the proposal is treated as a hypothesis, not an answer. This method runs
   * the actual search and reconciles the result:
   *  - If the guessed domain is registered, search THAT domain first.
   *  - Otherwise (or on zero hits) fall back to an all-domains search
   *    (WikiModule.get with no `domain` -> SEARCHABLE_PREDICATE alone).
   *  - On >=1 hit, snap wiki_domain to the top hit's REAL domain so the line
   *    can never name a domain that has no matching document.
   *  - On zero hits, clear BOTH fields -> the caller's `if (wiki_domain &&
   *    wiki_query)` guard drops the line silently.
   *
   * Never retries and never fails the hint: a search error mutes the line but
   * the hint itself still returns 'success' (the blocker/next_step guidance is
   * independently useful). The bar is HINT_WIKI_SIMILARITY_BAR — a filter-local
   * constant (NOT the skill-match threshold; see its declaration).
   *
   * @param env - the live machine environment (never stored); only its wiki is read
   * @param hintData - Parsed hint data (mutated in place: domain/query may be cleared or domain re-pointed)
   * @param wikiDomainNames - Registered domain names, for validating the guessed domain
   * @param abortController - Honoured: on abort the suggestion is left UNTOUCHED (the caller aborts)
   */
  private async preFilterWikiSuggestion(
    env: MachineEnv,
    hintData: HintData,
    wikiDomainNames: Set<string>,
    abortController: AbortController
  ): Promise<void> {
    if (!hintData.wiki_domain || !hintData.wiki_query) return;
    const wiki = env.ctx.wiki;
    if (!wiki) {
      // No wiki module wired (e.g. lite/test wiring) — keep the line as-is.
      return;
    }

    const threshold = HINT_WIKI_SIMILARITY_BAR;
    const query = hintData.wiki_query;
    const topK = 5;

    let hits: SearchResult[] = [];
    try {
      if (wikiDomainNames.has(hintData.wiki_domain)) {
        hits = await this.searchWithDeadline(wiki, query, { domain: hintData.wiki_domain, topK, threshold });
      }
      if (hits.length === 0) {
        // ESC during the first search: leave hintData UNTOUCHED and bail — the
        // caller's abort path must not be turned into a mute of a valid line.
        if (abortController.signal.aborted) return;
        // Unregistered domain, or a registered one that found nothing: widen to
        // an all-domains search before giving up (domain-less get()).
        hits = await this.searchWithDeadline(wiki, query, { topK, threshold });
      }
    } catch (err) {
      // A failed search must NOT fail the hint — mute the line and keep going.
      // Record WHY, so the note can say the lookup broke instead of rendering
      // the same "no wiki line" that a genuinely empty knowledge base produces.
      // A DEADLINE EXCEEDED lands here too, and that is deliberate: the honest
      // report is "the lookup did not answer", not "the knowledge base is empty".
      hintData.wikiMuted = 'search-error';
      agentIO.verbose(
        'triologue',
        `Hint wiki pre-filter search failed; muting suggestion: ${err instanceof Error ? err.message : String(err)}`
      );
      hintData.wiki_domain = '';
      hintData.wiki_query = '';
      return;
    }

    // ESC landed during the (awaited) search — leave the suggestion untouched;
    // the caller checks the signal and aborts before injecting the note.
    if (abortController.signal.aborted) return;

    if (hits.length > 0) {
      const hit = hits[0];
      // Snap to the real domain of the best hit. In the focused branch this is
      // the domain we searched (a no-op); on the all-domains fallback it is what
      // keeps the emitted line from naming a domain with no matching document.
      hintData.wiki_domain = hit.document.domain;
      const sim = typeof hit.similarity === 'number' ? hit.similarity.toFixed(3) : 'n/a';
      agentIO.verbose('triologue', `Hint wiki pre-filter hit (sim=${sim}, domain=${hit.document.domain})`);
      return;
    }

    hintData.wikiMuted = 'no-hit';
    agentIO.verbose('triologue', `Hint wiki pre-filter found no relevant hit (bar=${threshold}); muting suggestion`);
    hintData.wiki_domain = '';
    hintData.wiki_query = '';
  }

  /**
   * Run one wiki search under a DEADLINE.
   *
   * The search path ends in `getEmbedding()` → `OllamaHttpClient.request()`,
   * whose `fetch` carries neither an AbortSignal nor a timeout, so a wedged
   * embedding endpoint would otherwise hold COLLECT's step 3 forever. ESC does
   * not cover it: `escAware` races the WHOLE round, and a search that outlives
   * an ESC becomes an orphan rather than a stop. This deadline is the only
   * bound on the non-ESC case.
   *
   * The abandoned request is read-only and its result is dropped: losing the
   * race changes no state, and the caller treats the rejection exactly like
   * any other search failure (`wikiMuted = 'search-error'`).
   */
  private async searchWithDeadline(
    wiki: WikiModule,
    query: string,
    options: { domain?: string; topK: number; threshold: number }
  ): Promise<SearchResult[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        wiki.get(query, options),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`wiki pre-filter search exceeded ${HINT_PRE_FILTER_DEADLINE_MS}ms`)),
            HINT_PRE_FILTER_DEADLINE_MS
          );
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Validate a parsed HintData object against the HINT_SCHEMA contract.
   *
   * Per-field checks with targeted diagnostics: empty strings are rejected
   * (not just wrong types) because the system prompt mandates concrete
   * values — blocker must be "no blockers" or a real description (never
   * empty); next_step / focus_on / wiki_query must carry actual guidance.
   * A generic "missing fields" retry log wastes a debugging round; naming
   * the bad field points straight at the cause.
   *
   * On success, also normalizes (trims) the text fields IN PLACE so downstream
   * formatting / wiki search never sees stray whitespace the LLM wrapped around
   * its values. wiki_domain is allowed to be empty (the blocker may be pure
   * code logic per system-prompt instruction 3).
   *
   * @param hintData - The parsed hint data (mutated: text fields trimmed on success)
   * @returns Array of human-readable error strings; empty array means valid.
   */
  private validateHintData(hintData: HintData): string[] {
    const errors: string[] = [];
    // The two wiki fields are OPTIONAL end to end — in the schema, in this
    // validator, and downstream. An OpenAI-compatible endpoint answers
    // `response_format:{type:'json_object'}`, which yields valid JSON and
    // nothing more, so the keys can be ABSENT (not merely empty); rejecting a
    // missing key here would void the whole analysis and re-send it, which is
    // exactly what the relaxed `required` list exists to prevent. Default them
    // to '' and type-check only.
    if (hintData.wiki_domain === undefined) hintData.wiki_domain = '';
    if (hintData.wiki_query === undefined) hintData.wiki_query = '';
    if (typeof hintData.blocker !== 'string' || hintData.blocker.trim() === '') {
      errors.push('blocker (must be a non-empty string, use "no blockers" if none)');
    }
    if (typeof hintData.next_step !== 'string' || hintData.next_step.trim() === '') {
      errors.push('next_step (must be a non-empty string)');
    }
    if (typeof hintData.focus_on !== 'string' || hintData.focus_on.trim() === '') {
      errors.push('focus_on (must be a non-empty string)');
    }
    if (typeof hintData.wiki_domain !== 'string') {
      errors.push('wiki_domain (must be a string)');
    }
    if (typeof hintData.wiki_query !== 'string') {
      errors.push('wiki_query (must be a string, possibly empty for pure logic blockers)');
    }
    if (errors.length > 0) {
      return errors;
    }
    // Normalize in place: trim the text fields.
    hintData.blocker = hintData.blocker.trim();
    hintData.next_step = hintData.next_step.trim();
    hintData.focus_on = hintData.focus_on.trim();
    hintData.wiki_domain = hintData.wiki_domain.trim();
    hintData.wiki_query = hintData.wiki_query.trim();
    return errors;
  }
}

/**
 * The structural shape the hint round needs from a recorded denial.
 *
 * Declared here (not imported) so the hint round stays decoupled from
 * parent/core.ts: the env's core is reached by duck-typing.
 */
interface RecordedDenial {
  tool: string;
  target: string;
  reason: string;
  kind: string;
}

/**
 * Read recorded denials from the bound env, or null when this context has no
 * recorder (child/lite contexts, test doubles that did not opt in).
 *
 * There is NO fallback classifier: an absent recorder means the section is
 * simply OMITTED. Reconstructing refusals by pattern-matching tool-result
 * prose was removed on purpose — it mis-classified any result that merely
 * QUOTED a block message (reading bash-judge.ts, grepping its tests) and
 * could not report which tool, target or rule was refused. Silence is the
 * truthful output for "no evidence available"; a fabricated label is not.
 *
 * The real recorder lives at the lead's grant chokepoint
 * (Core.requestGrant → recordDenial); see src/context/parent/core.ts.
 */
function readRecentDenials(env: MachineEnv): RecordedDenial[] | null {
  const core = env.ctx.core as unknown as { getRecentDenials?: () => RecordedDenial[] };
  if (typeof core.getRecentDenials !== 'function') return null;
  try {
    const denials = core.getRecentDenials();
    return Array.isArray(denials) ? denials : null;
  } catch {
    return null;
  }
}

/**
 * One recorded brief, as read back from this instance's own heartbeat file.
 * The shape mirrors `BriefEntry` in src/peer/identity.ts — restated here so the
 * hint round stays decoupled from the peer module (same reason
 * `readRecentDenials` duck-types core).
 */
interface RecentBriefLine {
  time: number;
  content: string;
  confidence: number;
}

/**
 * How many of this instance's own briefs the analysis prompt carries.
 *
 * THREE is not arbitrary: it is MAX_BRIEFS in src/peer/identity.ts — the same
 * rolling window the heartbeat file keeps and the `peer_list` tool displays. A
 * brief is a rewind anchor, so the last three ARE the
 * instance's working identity: the most recent one is its current focus, the
 * two before it show the direction it arrived from. Feeding them to the
 * analyzer lets it judge whether the agent has drifted from its own stated
 * intent — evidence the transcript view cannot give, because each brief's text
 * is already summarised into the conversation and the ORDER the briefs were
 * posted in is exactly what "drifting" means.
 *
 * Mirrors `identity.json` → heartbeat file: identity names WHERE each session's
 * mailbox lives per session-id; the heartbeat file holds the briefs. We read
 * OUR OWN session-id through that same registry (ctx.peer), so the briefs we
 * read are the ones `peer_list` would show for us — one source of truth.
 */
const RECENT_BRIEF_LIMIT = 3;

/**
 * Read this instance's own last {@link RECENT_BRIEF_LIMIT} briefs.
 *
 * Returns [] — and the section is then OMITTED — whenever the evidence is not
 * available: a child process (NoopPeerModule returns an empty session id and
 * no briefs), a lead whose discovery identity has not registered yet, or any
 * throw from the peer module. Following the module's out-of-band rule, silence
 * is the truthful output for "no briefs available"; a placeholder line is not.
 * A brief the agent posts DURING the current turn is included — it is part of
 * the same self-reported intent the analyzer judges.
 *
 * Exported for unit testing (the section builder is otherwise private).
 */
export function readRecentBriefs(env: MachineEnv): RecentBriefLine[] {
  try {
    const selfId = env.ctx.peer.getSelfSessionId();
    if (!selfId) return [];
    const briefs = env.ctx.peer.getBriefs(selfId);
    if (!Array.isArray(briefs) || briefs.length === 0) return [];
    return (
      briefs
        .filter((b) => b && typeof b.content === 'string' && b.content.trim() !== '')
        // Heartbeat files are append-ordered, but sort defensively: a peer listing
        // must never present a brief as "the latest" when it is not.
        .slice()
        .sort((a, b) => a.time - b.time)
        .slice(-RECENT_BRIEF_LIMIT)
    );
  } catch {
    return [];
  }
}

/**
 * One line per brief, plus an explicit reading instruction.
 *
 * Returns null on an empty list, which makes the caller OMIT the section — the
 * same self-omitting contract as `## Recent Permission Blocks`. Confidence is
 * rendered as the USER-FACING percentage the terminal shows (confidence × 10),
 * not the raw 0-10 score, so the analyzer and the user read the same number.
 */
function formatRecentBriefs(briefs: RecentBriefLine[]): string | null {
  if (briefs.length === 0) return null;
  const lines: string[] = [
    '## Recent Briefs (this session)',
    `The last ${briefs.length} status update${briefs.length === 1 ? '' : 's'} your agent posted, newest last.`,
    "These are its SELF-REPORTED intent, in order: the last one is what it is working on now, and the order reveals whether its direction has drifted from the user's request. Judge the gap against THEM — do not restate them as your next_step."
  ];
  for (const b of briefs) {
    const conf = Math.round((typeof b.confidence === 'number' ? b.confidence : 0) * 10);
    lines.push(`- [${formatLocalDateTime(b.time)}] (conf ${conf}%) ${sanitizeField(b.content)}`);
  }
  return lines.join('\n');
}

/**
 * One line per denial: what was refused, and why.
 *
 * Returns null on an empty list, which makes the caller OMIT the section
 * entirely — a clean session must not pad the prompt.
 */
function formatDenials(denials: RecordedDenial[]): string | null {
  if (denials.length === 0) return null;
  const lines: string[] = [
    '## Recent Permission Blocks',
    'Recorded at the grant gate (exact tool, target and rule). Fix the REQUEST, not the goal:'
  ];
  for (const d of denials.slice(-6)) {
    lines.push(`- ${d.tool} → ${sanitizeField(d.target)} [${d.kind}]: ${sanitizeField(d.reason)}`);
  }
  return lines.join('\n');
}

/**
 * The neutral Loop Evidence line used when the recent window holds no
 * repeated-action evidence.
 *
 * This line is NOT optional filler: `getDuplicationReport()` only reports
 * pairs touching the last 5 entries, while the confusion index accumulates
 * every pair — so a round can legitimately fire on index >= 10 with an empty
 * duplication report. Without an explicit "no evidence" statement the
 * analyzer tends to invent a tool loop from conversation length alone, which
 * is exactly the failure mode the counters were removed to stop.
 */
const NO_LOOP_EVIDENCE =
  'No repeated-action evidence in the recent window — treat the current blocker as an unresolved task, not a duplicate tool loop.';

/** Hard cap applied to any user/peer-authored text spliced into the prompt. */
const INJECTED_FIELD_MAX = 60;

/**
 * Sanitize a user- or peer-authored value before splicing it into the prompt.
 *
 * The todo list echoes `note` / `preventStop` conditions, which are natural
 * language written by the user or a peer — the transcript view never had this
 * exposure because it is minimised and truncated. Flatten newlines, collapse
 * whitespace and cap the length so a crafted todo cannot smuggle a heading or
 * an instruction into the analyzer's prompt.
 */
function sanitizeField(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  // ANALYSIS_INSTRUCTION must stay unique in the prompt (retryLoop splits on
  // it), so a value containing it is defused rather than passed through.
  const safe = flat.split(ANALYSIS_INSTRUCTION).join('[gap analysis]');
  return safe.length > INJECTED_FIELD_MAX ? `${safe.slice(0, INJECTED_FIELD_MAX)}…` : safe;
}

/**
 * One LIVE STOP guard, as read from the todo store.
 *
 * NOT a record of what blocked the turn: a guard here may never have fired.
 * The actual hold (its cause, the evaluator's grounds, whether it was a stall)
 * is the `[STOP BLOCKED]` / `[STALL PREVENTED]` / `[PARTIAL RESULT]` note in the
 * transcript — this section supplies only the guard's CONDITION, which the
 * transcript cannot reconstruct.
 */
interface LiveGuardLine {
  id: number;
  name: string;
  condition: string;
}

/**
 * Read the LIVE guards that can block the turn, or [] when none can.
 *
 * Sourced entirely from the todo store — the same authority the STOP gate
 * itself reads, so the section can never name a guard the store no longer has.
 * Each item's own `preventStop` IS the condition. This deliberately reports an
 * INVENTORY, not a verdict: it must never claim a guard "blocked" the turn,
 * because a turn can be held with zero guards (the zero-guard partial-result
 * path), and reporting a live guard as a past block is exactly the kind of
 * invented evidence the analyzer must not be handed.
 *
 * Duck-typed on purpose: the hint round stays decoupled from the state
 * machine's TurnVars shape.
 */
function readLiveGuards(env: MachineEnv): LiveGuardLine[] {
  return env.ctx.todo
    .getPreventStopTodos()
    .map((todo) => ({ id: todo.id, name: todo.name, condition: todo.preventStop ?? '' }))
    .sort((a, b) => a.id - b.id);
}

/**
 * Build the OUT-OF-BAND state sections prefixed to the analysis prompt.
 *
 * The module's design rule: the prompt carries only state `minifyMessages`
 * cannot reconstruct from the transcript. Todos, the write scope, recent
 * permission blocks and the instance's own recent briefs all qualify; counters
 * do not, which is why the confusion score / turn count / error count are absent.
 *
 * Every section self-omits when it has nothing to say, so a quiet session adds
 * little beyond `## Todo List`.
 */
function buildStateSections(env: MachineEnv): string[] {
  const parts: string[] = [];

  // ── Todo List ──
  // Rendered from getItems() rather than printTodoList(): the printer echoes
  // the raw note + preventStop bodies, which are user/peer-authored.
  let todos: ReturnType<MachineEnv['ctx']['todo']['getItems']>;
  try {
    todos = env.ctx.todo.getItems();
  } catch {
    todos = [];
  }
  const todoLines = ['## Todo List'];
  if (todos.length === 0) {
    todoLines.push('No todos — the task is not tracked; decide whether it needs one.');
  } else {
    for (const item of todos) {
      const marker = item.done ? '[x]' : '[ ]';
      const pin = item.pinned ? ' [pinned]' : '';
      const note = item.note ? ` — ${sanitizeField(item.note)}` : '';
      todoLines.push(`- ${marker}${pin} ${item.id}. ${sanitizeField(item.name)}${note}`);
    }
  }
  parts.push(todoLines.join('\n'));

  // ── Recent Briefs (this session) ──
  // Out-of-band: the briefs are read from this instance's own heartbeat file
  // (the file identity.json points at for OUR session-id), NOT from the
  // transcript. The transcript only carries the brief TOOL RESULTS, not the
  // posted messages, and it never preserves "which of these was the latest" —
  // so drift between the agent's stated intent and its actual work is
  // invisible to a transcript-only analysis. Omitted when unavailable (child
  // process, unregistered identity, or a session with no briefs yet).
  const briefEvidence = formatRecentBriefs(readRecentBriefs(env));
  if (briefEvidence) parts.push(briefEvidence);

  // ── Mode & Write Scope ──
  // Plan mode only: "normal — writes permitted" is a constant and would be the
  // no-signal padding this redesign exists to delete.
  if (env.sequence.isPlanMode()) {
    const core = env.ctx.core as unknown as { getAllowedFile?: () => string | undefined };
    let allowed: string | undefined;
    try {
      allowed = core.getAllowedFile?.();
    } catch {
      allowed = undefined;
    }
    parts.push(
      [
        '## Mode & Write Scope',
        `plan mode — writes are blocked except: ${allowed ? sanitizeField(allowed) : '(no file allowed)'}`
      ].join('\n')
    );
  }

  // ── Recent Permission Blocks ──
  // EXACT evidence only, recorded at the grant chokepoint
  // (Core.requestGrant → recordDenial). An absent recorder omits the section
  // rather than guessing from tool-output prose — see readRecentDenials().
  const permissionEvidence = formatDenials(readRecentDenials(env) ?? []);
  if (permissionEvidence) parts.push(permissionEvidence);

  // ── Stop Guards (live) ──
  // An INVENTORY of guards that COULD block, never a claim that one did: the
  // actual hold is the note in the transcript. Each guard's condition is not
  // echoed there, so without this section the analyzer sees a repeated "I'm
  // done" and invents a generic blocker instead of naming what the guard waits
  // for. Neither a hold count nor the last hold's cause is duplicated here.
  const liveGuards = readLiveGuards(env);
  if (liveGuards.length > 0) {
    const guardLines = ['## Stop Guards (live — may not have fired)'];
    guardLines.push('These guards CAN block the turn. Repeating the same claim will not release one:');
    for (const g of liveGuards) {
      guardLines.push(
        `- #${g.id} "${sanitizeField(g.name)}" — guard: ${sanitizeField(g.condition)} — satisfy it with concrete, ` +
          'verifiable evidence, or release it with todo_pinning(pinned=false) once it no longer applies'
      );
    }
    parts.push(guardLines.join('\n'));
  }
  // ── Loop Evidence ──
  // detectRepeatedActions() names the tool, the repeat count and the shared
  // error prefix — evidence, not a metric. It is the ONE piece of the old
  // breakdown that survives: dead loops are the hint round's documented job.
  parts.push(['## Loop Evidence', detectRepeatedActions(env.sequence.getEvents()) ?? NO_LOOP_EVIDENCE].join('\n'));

  return [...parts, ''];
}

/**
 * Render one `hint_round` verdict as the single operator-readable line.
 *
 * The loop enhancer EMITS a verdict and never narrates it (see the module
 * header): observability is a channel, not a conversation write. This
 * formatter is the projection half of that contract, kept beside the payload
 * producer so the fields and their labels cannot drift, and exportable so a
 * test can assert the LINE rather than the source text that builds it.
 */
export function formatHintVerdict(p: HintRoundPayload): string {
  const cause = p.abortCause ? ` abortCause=${p.abortCause}` : '';
  const focus = p.focusOn ? ` focus=${JSON.stringify(p.focusOn)}` : '';
  return (
    `hint_round gateOpen=${p.gateOpen} confusion=${p.confusionIndex} messages=${p.messageCount} ` +
    `outcome=${p.outcome} attempts=${p.attempts} promptChars=${p.promptChars} durationMs=${p.durationMs} ` +
    `model=${p.model === '' ? '-' : p.model}${cause}${focus}`
  );
}
