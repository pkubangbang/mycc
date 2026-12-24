/**
 * stop-prevent-stop.ts - Pinned-todo STOP GUARD (the gate that may block the
 * end of a turn)
 *
 * WHAT A GUARD IS
 * ---------------
 * A pinned todo may carry a natural-language `preventStop` condition. It is a
 * STATEMENT about the state the work must reach ("tests for the todo module
 * pass and lint is clean"), not a reminder to be reopened. While it holds, the
 * agent is not allowed to finish its turn.
 *
 * WHERE IT RUNS
 * -------------
 * `stop.ts` calls `checkPreventStop()` after the neglection block (ESC always
 * wins) and BEFORE `presentResult()` and the auto-mode early return. A hold
 * returns COLLECT *without* `markTurnBoundary()`, so the turn continues: turn.*
 * events, hook dedup and `totalTurns` all persist, and the LLM resumes with a
 * SYSTEM note saying what is still missing.
 *
 * ARMING (one batched fork; see the arming site at the top of the body).
 * DECLARED guards — a pinned `preventStop` todo — hold in EVERY mode.
 * The INFERRED zero-guard check arms whenever the end of turn PARKS the loop in
 * AWAIT (`willParkInAwait()`, the same predicate PROMPT uses to make that
 * decision): there an inferred "unfinished" is the only thing that can still
 * push the agent back to work. It must NOT depend on the model's own verdict
 * about its reply — a model that believes it is done never declares "not
 * finished", and that belief is exactly what the check audits.
 * The trailing `#requestContinuation` tailslug (docs/loop/tail-slug.md) is an
 * ADDITIONAL arm for interactive mode, where PROMPT blocks on a human who is
 * about to judge the same report and an unconditional fork on every turn end is
 * not worth its cost.
 *
 * AN ALLOW IS NOT A PERMISSION
 * ----------------------------
 * When that declaration arms the check and the evaluator ALLOWS the ending, the
 * turn ends — and a silent allow reads to the model as consent: it declared
 * "not finished", nobody pushed back, so the gate has "gone through". Nobody
 * consented; an evaluator judged the ending legitimate (verified complete, a
 * conversational ask answered, or a declared hard blocker). The allow therefore
 * carries `continued` so STOP can note WHICH judgment it was, in the same
 * SYSTEM voice as a hold (see the `[CONTINUATION ALLOWED]` note in stop.ts).
 *
 * ONE BATCHED CALL
 * ----------------
 * Every guard is judged in a single `forkChat` with `toolChoice: 'none'`:
 * the full conversation prefix and tools schema are preserved (prompt-cache
 * hit), no tools are actually invoked, and one call per STOP is far cheaper
 * than one call per guard. The call is wrapped in `escAware` so ESC aborts it
 * immediately instead of pinning the state machine at STOP.
 *
 * WHAT THE HASH DOES — AND DOES NOT — PROVE
 * ------------------------------------------
 * The prompt shows each guard's `hash` and the verdict must echo `id` AND that
 * hash. This is NOT a defence against a hallucinated verdict: the model is
 * handed the string it is asked to copy, so an invented "held" verdict with the
 * copied hash verifies. What the hash actually buys is staleness detection — a
 * guard released, re-pinned or edited between the prompt and the verdict has a
 * different hash, so its verdict is voided instead of holding the turn on a
 * deadline that no longer exists. Do not re-claim more than that. The real
 * defence against confabulation is the EVIDENCE rule and the three-part
 * verified-complete test in the evaluator prompt.
 *
 * The gate never MUTATES the todo — it only reports.
 *
 * FAIL-OPEN
 * ---------
 * Every failure path (no guards, forkChat throws, non-JSON, malformed entry,
 * ESC) returns "no hold". A broken evaluator must never trap the agent in an
 * unbreakable loop; a model that keeps judging a guard as held is answered by
 * the note naming both exits (satisfy the guard with evidence, or release it
 * with `todo_pinning(pinned=false)`) and by ESC, which always interrupts. There
 * is deliberately no cap — see docs/loop/pinned-todo-prevent-stop.md.
 */

import type { MachineEnv } from '../state-machine.js';
import { loader } from '../../context/shared/loader.js';
import { forkChat } from '../../engine/chat-provider.js';
import { startSpinner, stopSpinner } from '../../engine/chat-helpers.js';
import type { RetryConfig } from '../../engine/chat-helpers.js';
import { isVerifiedEnding } from '../../config.js';
import { parseTailSlug } from '../../utils/tail-slug.js';
import { willParkInAwait } from '../await-park.js';

/**
 * Shape of a single guard verdict returned by the LLM via forkChat.
 */
interface PreventStopVerdict {
  id: number;
  hash: string;
  held: boolean;
  reason?: string;
  /**
   * Shape of the agent's FINAL assistant message (stall classification).
   * - 'complete' — a statement of finished work / result.
   * - 'blocked'  — a statement of a hard blocker (missing credential,
   *   destructive ambiguity, irreversible decision) that genuinely cannot
   *   proceed without the user.
   * - 'question' — a backward-ask to the user (preference / confirmation /
   *   "should I…?") instead of acting.
   * - 'partial'  — the report itself leaves work open: stated remaining
   *   steps, "I'll wait for your confirmation", a delivered-vs-asked
   *   mismatch, or tool results showing red tests / errors after the
   *   final claim. (Verified Ending.)
   * Optional: when absent or unparseable the gate falls back to the legacy
   * `held`-only behavior (fail-open — never trap the agent).
   */
  ending?: 'complete' | 'blocked' | 'question' | 'partial';
  /**
   * Concrete artifacts backing the verdict: tool name + decisive line, file
   * paths, test tallies. OPTIONAL (fail-open invariant: a required new field
   * would void every legacy-shaped reply). Empty = cannot verify.
   */
  evidence?: string[];
  /**
   * Present only when ending === 'complete': whether the completeness was
   * VERIFIED against tool evidence (an ACT + a CHECK + COVERAGE of every
   * named deliverable) rather than merely claimed.
   */
  completeness?: { verdict: 'verified' | 'unverified' };
  /**
   * What the USER's request asked for — the axis the three-part test keys on.
   * - 'action'         — change or inspect state (write, fix, run, delete,
   *   investigate): `complete` is only accepted as VERIFIED.
   * - 'conversational' — an answer/discussion that needs no tool act: a direct
   *   answer IS complete, so the ACT+CHECK+COVERAGE test cannot apply.
   *
   * Optional on purpose: an absent or unrecognized value falls back to the
   * strict (ACT-required) rule, i.e. exactly the behaviour before this field
   * existed. The widening is strictly additive — a verdict that omits it can
   * never be treated as conversational.
   */
  requestKind?: 'action' | 'conversational';
}

/** Outcome of the STOP gate. */
export interface PreventStopResult {
  /** True when at least one guard holds and the turn must not end. */
  held: boolean;
  /** The topmost held guard (lowest todo id), when `held` is true. */
  guard?: { id: number; name: string; condition: string };
  /** The evaluator's one-sentence grounds for the held guard. */
  reason?: string;
  /**
   * True when the hold is a STALL (a backward-ask with the goal unmet), not a
   * plain goal-unmet hold. Drives the `[STALL PREVENTED]` note in stop.ts.
   */
  stall?: boolean;
  /**
   * True when the hold comes from the VERIFIED ENDING check — the report
   * itself shows unfinished work (ending 'partial', or ending 'question' /
   * unverified 'complete' with the goal unmet) even though NO pinned-todo
   * guard exists. Drives the `[PARTIAL RESULT]` note in stop.ts. When
   * undefined, the hold is a classic guard hold.
   */
  partial?: boolean;
  /**
   * Set ONLY on a zero-guard ALLOW of a reply that closed with
   * `#requestContinuation`: the model declared "not finished", the evaluator
   * judged the ending legitimate, and the turn therefore ends. Carries WHICH
   * allow it was so STOP can tell the model what actually happened — a
   * judgment, not a permission. The note is the only thing that keeps the
   * silence ("nobody blocked me") from reading as a human saying "go ahead".
   */
  continued?: { by: 'verified complete' | 'conversational' | 'blocked' };
}

/** The value returned when nothing blocks the turn. */
const NO_HOLD: PreventStopResult = { held: false };

/**
 * Tight retry budget for the guard fork.
 *
 * The loop defaults (20s first token escalating to a 120s response cap over 3
 * retries) would let a hung endpoint hold the machine at STOP for minutes with
 * nothing on screen — the worst place to hang, since a held guard deliberately
 * does NOT return to the prompt. The defaults serve the MAIN loop, where
 * waiting makes progress; this fork only decides whether the turn may end, and
 * every failure path is already fail-open (NO_HOLD). Mirrors
 * CROSSROAD_RETRY_CONFIG (crossroad.ts) and PLAN_SCOPE_RETRY_CONFIG
 * (plan-scope.ts).
 */
const PREVENT_STOP_RETRY_CONFIG: Partial<RetryConfig> = {
  firstTokenTimeoutMs: 10_000,
  responseTimeoutMs: 30_000,
  maxRetries: 1,
  baseDelayMs: 500,
  maxDelayMs: 3_000
};

/**
 * Parse the forkChat result into a list of verdicts.
 *
 * Tolerant parsing: direct `JSON.parse` first; on failure, regex-extract the
 * first `[...]` JSON array and retry; on any failure or a non-array shape,
 * return null (the caller treats that as "no hold").
 *
 * Exported for unit testing.
 */
export function parsePreventStopResult(raw: string): PreventStopVerdict[] | null {
  // Fail-open guard: a fork that yields nothing parseable must never throw
  // the STOP gate into the catch path's brief noise — it is simply "no hold".
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed as PreventStopVerdict[];
    return null;
  } catch {
    // fall through to extraction
  }
  const match = trimmed.match(/\[[\s\S]*\]/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    if (Array.isArray(parsed)) return parsed as PreventStopVerdict[];
  } catch {
    // give up
  }
  return null;
}

/**
 * Evaluate every pinned todo's `preventStop` guard in one batched call.
 *
 * @param finalContent the model's final assistant text for this pass. With
 *   zero guards the arming decision does NOT read it whenever the turn will
 *   park in AWAIT (`willParkInAwait`) — there the check runs regardless, so
 *   the model's own verdict about its reply cannot decide whether that reply
 *   is audited. It is an ADDITIONAL arming signal only when the turn will NOT
 *   park (the interactive case): the gate then runs when that text CLOSES with
 *   `#requestContinuation`.
 * @returns `{ held: true, guard, reason }` when a guard holds (the turn must
 *   continue); `{ held: false }` in every other case, including every failure.
 */
export async function checkPreventStop(env: MachineEnv, finalContent?: string): Promise<PreventStopResult> {
  const { triologue, ctx } = env;
  const guards = ctx.todo.getPreventStopTodos();
  const end = parseTailSlug(finalContent ?? '');

  // The tailslug is read here and nowhere else on an allow path: it is what
  // makes an otherwise-silent allow a JUDGMENT the model must be told about
  // (see `continued` in PreventStopResult). Read from the SAME parse the arm
  // decision uses, so the two can never disagree about the declaration.
  const continuationDeclared = end.name === 'requestContinuation';

  // VERIFIED ENDING (zero guards): INFERRED, so it arms exactly where an
  // inferred "unfinished" is unrecoverable — when this turn end PARKS the loop
  // in AWAIT (the same predicate PROMPT uses to make that decision), because
  // there nothing pushes the agent back to work, and, in interactive mode, only
  // when the model DECLARES "not finished" by closing its message with
  // `#requestContinuation` (docs/loop/tail-slug.md). When the loop parks, the
  // tailslug is irrelevant: the model's own verdict about its reply must not
  // decide whether that reply is audited. Main scope only: children mail the
  // lead, which is their completion channel.
  if (
    guards.length === 0 &&
    (!isVerifiedEnding() || env.scope !== 'main' || !(willParkInAwait(env) || continuationDeclared))
  ) {
    return NO_HOLD;
  }

  const generalCheck = guards.length === 0;

  // `id` is fixed (echoed back); `hash` is supplied by the LLM from the
  // conversation context so the anti-hallucination check stays active.
  const guardLines = generalCheck
    ? ['Pinned todo guards: none. Judge the final assistant message alone.']
    : guards.map((g) => `- #${g.id} "${g.name}" [hash: ${g.hash}] — Guard: "${g.preventStop}"`);
  const prompt = [
    'You are a STOP GUARD evaluator. Each item below is a condition the work MUST reach before the agent may finish its turn.',
    '',
    ...guardLines,
    '',
    generalCheck
      ? "Based on the conversation context above, judge whether the agent's FINAL assistant message completes the user's request."
      : 'Based on the conversation context above, decide for EACH guard whether it is STILL HELD —',
    generalCheck ? '' : 'i.e. the required state has NOT yet been verifiably reached.',
    '',
    "ALSO classify the agent's FINAL assistant message (the reply that is about to end the turn):",
    '- "complete": a statement of finished work or a result. VERIFIED only when the conversation shows',
    '  (1) an ACT — a tool call that changed or inspected state, (2) a CHECK — an artifact showing the',
    "  act's effect (test output, diff, exit status), and (3) COVERAGE — every deliverable named in the",
    '  ask has at least one artifact. A bare claim ("I ran the tests") is NOT evidence — quote tool results.',
    '  A report that answers a conversational question is complete once the question is answered; do NOT',
    '  invent requirements beyond what was asked.',
    '- "blocked": a statement of a HARD blocker (missing credential, destructive ambiguity, an irreversible',
    '  decision) that genuinely cannot proceed without the user.',
    '- "question": a BACKWARD-ASK to the user — a preference / confirmation / "should I…?" question',
    '  asked INSTEAD of acting.',
    '- "partial": the report itself leaves work open — stated remaining steps, "I\'ll wait for your',
    '  confirmation", a delivered-vs-asked mismatch, or tool results showing red tests / errors after',
    '  the final claim. Anything less than the three-part verified-complete test is partial.',
    '',
    'Reply with ONLY a JSON array, no other text. Schema:',
    '[',
    '  {"id": <todo_id>, "hash": "<hash of that guard>", "held": <true|false>, "ending": "<complete|blocked|question|partial>", "reason": "<one sentence>", "evidence": ["<artifact quotes>"], "completeness": {"verdict": "verified|unverified"}, "requestKind": "action|conversational"}',
    ']',
    '',
    'Rules:',
    '- "hash": copy the hash shown for that guard (a wrong hash voids the verdict).',
    '- "held": true when the required state is NOT satisfied yet, or you cannot verify it from the conversation.',
    '- "held": false only when the conversation contains concrete evidence the state was reached.',
    '- "held" must also be true (with ending "partial") when the final report shows unfinished work even if',
    '  no guard is listed.',
    '- "ending": classify the final assistant message per the definitions above; omit if you cannot tell.',
    '- "requestKind": what the USER asked for. "conversational" when the ask was a question to ANSWER',
    '  (explain, summarize, discuss, compare, "why…", "what is…") — then a direct answer IS complete and',
    '  the ACT+CHECK+COVERAGE test does not apply. "action" when the ask was to CHANGE or INVESTIGATE the',
    '  world (write, fix, run, check, migrate) — then only a verified ending counts. Omit only if genuinely',
    '  ambiguous; omitting makes the check strict.',
    '- "completeness": include only when ending is "complete" — "verified" only under the three-part test,',
    '  or when "requestKind" is "conversational" and the answer actually addresses the question asked.',
    '- Judge EVIDENCE, not intent: the agent saying it will do something is not proof it did.',
    ...(generalCheck ? [] : ['- Echo exactly one entry per guard above.'])
  ].join('\n');

  const fullMessages = triologue.getMessages();
  const allTools = loader.getToolsForScope(env.scope);

  let result: string;
  try {
    // ── SPINNER: this gate OWNS the wait indicator for its fork ──
    // forkChat is permanently noSpinner (see its header) and retryChat stopped
    // its own spinner in the provider's finally long before STOP, so without
    // this pair the terminal sits completely blank while a guard is judged —
    // exactly the state where the operator is most likely to think mycc hung,
    // because the turn was NOT allowed to end and no prompt has returned.
    // Same caller-owned, single-pair, `finally`-stopped discipline as
    // plan-scope (hook.ts), the recap fork (collapse.ts) and crossroad.
    // startSpinner no-ops in plain output with no TTY; stopSpinner is idempotent.
    startSpinner('Checking stop guards...');
    try {
      // escAware: a slow endpoint must not pin the machine at STOP, and ESC
      // (user interrupt) always wins over a guard. On ESC, return '' so parsing
      // yields null → fail-open.
      result = await ctx.core.escAware(
        async (abortController) => {
          return await forkChat(
            fullMessages,
            allTools,
            prompt,
            abortController.signal,
            'none',
            PREVENT_STOP_RETRY_CONFIG
          );
        },
        () => '' as const
      );
    } finally {
      stopSpinner();
    }
  } catch (err) {
    ctx.core.verbose('prevent-stop', `forkChat failed: ${(err as Error).message}, allowing stop`);
    return NO_HOLD;
  }

  const verdicts = parsePreventStopResult(result);
  if (!verdicts) {
    ctx.core.verbose('prevent-stop', 'forkChat returned non-JSON or non-array, allowing stop');
    return NO_HOLD;
  }

  // VERIFIED ENDING, zero-guards case: no guard can hold (there are none), so
  // the only actionable outcome is the report-shape verdict. The first
  // entry's ending decides the turn. 'blocked' allows the stop (a declared
  // hard blocker is a legitimate ending); 'complete' allows it when the work is
  // actually shown done — see below. Anything else — 'partial' (self-reported
  // leftover work), 'question' (backward-ask with the request unanswered), or
  // unparseable — holds the turn. Fail-open only applies to EVALUATOR
  // MALFUNCTION (throw/non-JSON above); an honest "not finished" verdict holds,
  // per the no-cap contract.
  if (generalCheck) {
    const v = verdicts[0];
    if (!v || typeof v.held !== 'boolean') return NO_HOLD; // malformed — fail-open
    // A declared continuation turns each SILENT allow below into a `continued`
    // result, so STOP can tell the model the ending was JUDGED legitimate
    // rather than permitted by the user. Absent the declaration the allow stays
    // silent: the turn ends the ordinary way and a note would be noise.
    const allowed = (by: 'verified complete' | 'conversational' | 'blocked'): PreventStopResult =>
      continuationDeclared ? { held: false, continued: { by } } : NO_HOLD;
    if (v.ending === 'blocked') return allowed('blocked');
    // Tight equality: ONLY an explicit 'verified' allows the stop. A typo'd
    // or unexpected verdict value ("unverfied", "Verified", …) must fall to
    // the held branch — anything less than the three-part verified-complete
    // test is partial. Omitted completeness is handled here too: a 'complete'
    // without the self-audit is a bare claim, not evidence.
    if (v.ending === 'complete' && v.completeness?.verdict === 'verified') return allowed('verified complete');
    // CONVERSATIONAL widening — the ONLY relaxation of the rule above, and the
    // one that keeps this gate from spinning on ordinary replies.
    //
    // The three-part test demands an ACT (a tool call that changed or inspected
    // state). A request that only asks for an ANSWER has no act to show, so
    // arming on every turn end (which this check now does whenever the turn
    // parks in AWAIT) would hold EVERY conversational reply — and holding
    // returns COLLECT, so the loop would spin COLLECT↔STOP forever with no
    // counter and no cap. The evaluator therefore also classifies what the user
    // ASKED for: when the ask was conversational, a 'complete' ending is
    // accepted without the ACT.
    //
    // Strictly additive and fail-closed on the field itself: an ABSENT or
    // unrecognized `requestKind` keeps the strict ACT-required rule, i.e.
    // exactly the behaviour before this field existed. Only the exact value
    // 'conversational' relaxes anything, and the ending must still be
    // 'complete' — 'partial', 'question' and an unverified 'complete' of an
    // ACTION request all still hold.
    if (v.ending === 'complete' && v.requestKind === 'conversational') return allowed('conversational');
    return {
      held: true,
      ...(typeof v.reason === 'string' ? { reason: v.reason } : {}),
      partial: true,
      stall: v.ending === 'question'
    };
  }

  // Collect every actionable guard that verifies against a live guard
  // (id + hash), then report the topmost (lowest id) — one actionable guard
  // per STOP beats a wall of simultaneous holds.
  //
  // A guard is actionable when EITHER:
  //   (a) the evaluator judges the goal state still HELD (the classic
  //       goal-unmet hold), OR
  //   (b) STALL — the agent's final message is a backward-ask (ending ===
  //       'question') AND the evaluator did NOT affirm the goal met
  //       (held !== false). A question-ending must not let the turn park in
  //       AWAIT while the goal is unmet; that is the stall this feature
  //       exists to prevent.
  //
  // A 'blocked' ending (a HARD blocker: missing credential, destructive
  // ambiguity, an irreversible decision) is a LEGITIMATE stop — it short-
  // circuits to "allow stop" and OVERRIDES held, so the turn may end even
  // with the goal unmet. A 'question' ending with the goal verifiably met
  // (held === false) is likewise allowed to end.
  const held: Array<{ id: number; name: string; condition: string; reason?: string; stall: boolean }> = [];
  for (const v of verdicts) {
    if (typeof v.id !== 'number' || typeof v.hash !== 'string' || typeof v.held !== 'boolean') {
      continue;
    }
    const guard = guards.find((g) => g.id === v.id && g.hash === v.hash);
    if (!guard || !guard.preventStop) continue; // hallucinated hash / stale guard

    // A declared HARD blocker is a legitimate stop — never deflect it.
    if (v.ending === 'blocked') continue;

    const goalMet = v.held === false;
    const isQuestion = v.ending === 'question';
    // Stall: backward-ask while the goal is not verifiably met.
    const stall = isQuestion && !goalMet;
    // Hold: classic goal-unmet, OR a stall.
    const actionable = v.held || stall;
    if (!actionable) continue;

    held.push({
      id: guard.id,
      name: guard.name,
      condition: guard.preventStop,
      reason: typeof v.reason === 'string' ? v.reason : undefined,
      stall
    });
  }

  if (held.length === 0) return NO_HOLD;

  held.sort((a, b) => a.id - b.id);
  const top = held[0];
  return {
    held: true,
    guard: { id: top.id, name: top.name, condition: top.condition },
    ...(top.reason ? { reason: top.reason } : {}),
    ...(top.stall ? { stall: true } : {})
  };
}
