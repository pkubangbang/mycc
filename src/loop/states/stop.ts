/**
 * stop.ts - STOP state handler
 *
 * Handles the no-tool-call case: neglected mode wrap-up or team awaiting.
 * Branches to COLLECT (continue working) or PROMPT (turn complete).
 *
 * CENTRALIZED NEGLECTION WRAP-UP:
 * This is the single choke point for all ESC/neglection wrap-up. When any
 * state handler (LLM, TOOL, COLLECT, HOOK) detects neglection mid-execution,
 * it returns STOP (instead of PROMPT). STOP's neglection block then either:
 *   - Calls startWrapUp() for a background letter-box summary (mid-execution
 *     ESC paths — last triologue role is NOT 'assistant'), or
 *   - Calls presentResult() to display the LLM's text-only response (the
 *     HOOK→STOP path where the LLM ran in neglected mode with empty tools —
 *     last triologue role IS 'assistant').
 * The AWAIT handler is the exception: it turns off auto mode and returns
 * PROMPT directly (no wrap-up needed — the previous turn already presented
 * its result via STOP→PROMPT before entering AWAIT).
 */

import chalk from 'chalk';
import { AgentState, presentResult } from '../state-machine.js';
import type { StateHandler } from '../state-machine.js';
import { agentIO } from '../agent-io.js';
import { autoState } from '../auto-state.js';
import { startWrapUp, setWrapUpReporter } from '../esc-wrap-up.js';
import { setWrapUpStateReporter } from '../wrap-up-state.js';
import { exitAutoMode } from '../exit-auto.js';
import { loader } from '../../context/shared/loader.js';
import { stopSpinner } from '../../engine/chat-helpers.js';
import { checkPreventStop } from './stop-prevent-stop.js';
import { nameChapterIfDeclared } from './stop-conclusion.js';

/**
 * STOP reads the environment and the CHAT DATA (the pass's final assistant
 * text, which the guard judges). It takes no per-turn vars: a held guard
 * continues the turn without a state boundary, so the gate's memory cannot live
 * on per-turn state — that is why the counter was removed rather than kept.
 */
export const handleStop: StateHandler = async (env, _turn, chat) => {
  const { triologue, ctx } = env;

  // ── Turn boundary (STOP→PROMPT) ──
  // Mark the turn boundary helper: clears turn.* events, resets per-turn hook
  // dedup, and increments the completed-turn counter. These run ONLY on the
  // STOP→PROMPT paths below (neglected+assistant, neglected+mid-ESC, the
  // auto-mode early return, the switch default (esc/all done), and the catch
  // block). STOP is reached in all modes (normal, webui, daemon, neglected),
  // so placing the boundary here unifies turn.* semantics across modes —
  // fixing the daemon-mode bug where PROMPT short-circuited to AWAIT before
  // markPromptBoundary() could fire.
  //
  // NOT called on the STOP→COLLECT paths (interactive-mode teammate mail /
  // steering, and the switch's COLLECT arms): those are turn CONTINUATIONS
  // (the agent keeps working on the same task), so turn.* events, hook dedup,
  // and totalTurns all persist. 'holding' and 'timeout' END the turn (nothing
  // for the lead to do — see the switch below).
  const markTurnBoundary = (): void => {
    env.sequence.markPromptBoundary();
    env.hookExecutor.resetTurn();
    env.sequence.incrementTotalTurns();
  };

  try {
    // ── Universal neglection wrap-up (centralized) ──
    // Any state handler that detects neglection returns STOP. This block
    // handles ALL neglection paths: mid-execution ESC (LLM/TOOL/COLLECT/HOOK)
    // and the HOOK→STOP text-only-response path.
    if (agentIO.isNeglectedMode()) {
      // ESC always means "give me control back". The leave-auto sequence
      // (flag flip, neglected-mode clear, output flush, the single
      // "auto mode is off" line) is owned by exitAutoMode() — AWAIT's ESC
      // branch calls the same helper, so the two entry points cannot drift.
      exitAutoMode('stop');

      // Steering notes queued during the interrupted run are NOT drained
      // here. They stay in both the backend steeringQueue and the frontend
      // steeringBuffer. When STOP returns PROMPT, web-input-provider.ts
      // broadcasts 'prompt', and the frontend's prompt handler
      // (message-dispatch.ts) moves any non-empty steeringBuffer into
      // pendingSteeringReview — surfacing a "继续…" review card so the user
      // can send them as a fresh query or discard them. Draining here (the
      // old behavior) broadcast steer-flush BEFORE the prompt broadcast,
      // clearing the frontend buffer before the review-card path could read
      // it — silently losing the notes.
      //
      // Tight-loop safety: STOP turns auto OFF above, and auto re-engagement
      // requires streak >= threshold (default 3) LLM stages in a turn —
      // impossible at PROMPT (streak was just reset). If the user re-clicks
      // auto with notes queued, AWAIT re-wakes → COLLECT drains them (one
      // cycle) → queue empty → AWAIT blocks. One cycle, not a tight loop.

      // Branch on the last triologue role:
      // - 'assistant' → HOOK→STOP path: the LLM ran in neglected mode (empty
      //   tools) and produced a text-only response. The text IS the final
      //   response — display it via presentResult. No startWrapUp needed.
      // - anything else → direct ESC→STOP path: ESC fired mid-execution
      //   (during LLM call, tool execution, hint generation, or recap). The
      //   LLM did not produce a usable response. Start a background wrap-up
      //   so the user sees a letter-box summary while the prompt shows ASAP.
      if (triologue.getLastRole() === 'assistant') {
        agentIO.setNeglectedMode(false); // Clear FIRST for isInteractionMode()

        const teammates = ctx.team.listTeammates();
        if (teammates.some((t) => t.status === 'working')) {
          agentIO.log(chalk.yellow('teammates still working (use /team to check status)'));
        }

        agentIO.flushOutput();
        presentResult(triologue);
        markTurnBoundary();
        return AgentState.PROMPT;
      }

      // Mid-execution ESC path: start background wrap-up for a letter-box summary.
      stopSpinner(); // Ensure spinner is stopped before returning to PROMPT
      const tools = loader.getToolsForScope(env.scope);
      // A failed wrap-up must be visible, not silent.
      setWrapUpReporter((level, tool, message) => env.ctx.core.brief(level, tool, message));
      // Same for a wrap-up DISCARDED by a context reset (/clear, compact):
      // the state-module reporter is otherwise never installed, so the
      // "visible instead of swallowed" contract would be a dead seam.
      setWrapUpStateReporter((level, tool, message) => env.ctx.core.brief(level, tool, message));
      startWrapUp(triologue, tools);
      agentIO.setNeglectedMode(false);
      markTurnBoundary();
      return AgentState.PROMPT;
    }

    // STOP GUARD. Two declarative sources: a pinned todo's `preventStop`
    // (DECLARED, holds in every mode) and the model's closing
    // `#requestContinuation` tailslug (the additional arm for the inferred
    // zero-guard check in interactive mode — see stop-prevent-stop.ts and
    // docs/loop/tail-slug.md). Placement still matters: in auto, STOP→PROMPT
    // parks the loop, so the gate must fire before the `getAuto()` return
    // below. ESC above always wins.
    //
    // A hold returns COLLECT WITHOUT markTurnBoundary(): the turn continues, so
    // turn.* events, hook dedup and totalTurns all persist. The SYSTEM note is
    // all the LLM sees — the gate never mutates the todo (the agent must
    // release the guard itself).
    const guardResult = await checkPreventStop(env, chat.assistantContent);
    if (guardResult.held && (guardResult.guard || guardResult.partial)) {
      const stall = guardResult.stall === true;
      const isPartialHold = guardResult.partial === true && !guardResult.guard;
      const held = guardResult.guard;

      const lines = isPartialHold
        ? [
            `[PARTIAL RESULT] The turn may not end yet — the evaluator judged the request not fully addressed.`,
            `Evaluator's grounds: ${guardResult.reason ?? 'the request is not fully addressed'}`,
            'Continue and complete the work with concrete artifacts (tool results): do not ask, do not wait for approval.',
            'Restating the same state in different words will not clear this; every hold is visible to the user and',
            'ESC always interrupts. Or, if you are genuinely blocked by a hard blocker (missing credential,',
            'destructive ambiguity, an irreversible decision), declare the blocker as a STATEMENT and finish with',
            'that explanation.'
          ]
        : stall
          ? [
              `[STALL PREVENTED] Pinned todo #${held!.id} "${held!.name}" has an active stop-guard goal, ` +
                `and your last message was a QUESTION to the user.`,
              `Guard: "${held!.condition}"`,
              'The user is not available to answer preference/confirmation questions in auto mode. ' +
                'Proceed with the most reasonable action toward the goal and state your assumption explicitly. ' +
                `If the goal genuinely no longer applies, release the guard with ` +
                `todo_pinning(id=${held!.id}, hash=<current hash>, pinned=false); if you are genuinely blocked by ` +
                'a hard blocker (missing credential, destructive ambiguity, an irreversible decision), declare ' +
                'the blocker as a STATEMENT and call brief with low confidence.'
            ]
          : [
              `[STOP BLOCKED] Pinned todo #${held!.id} "${held!.name}" prevents finishing this turn.`,
              `Guard: "${held!.condition}"`,
              'Satisfy the guard with concrete, verifiable evidence — repeating the same claim will not clear it. ' +
                `Release it with todo_pinning(id=${held!.id}, hash=<current hash>, pinned=false) once it no longer ` +
                'applies. ESC always interrupts.'
            ];
      // Retire the PREVIOUS hold note before writing this one. The `preventstop`
      // topic's retention is `once` (collect.ts REMINDER_POLICY): the newest
      // note is current, older copies must not survive. The COLLECT-owned sweep
      // only blanks topics that COLLECT itself replaced, and STOP is not a
      // COLLECT producer — so the producer retires its own predecessor here,
      // the same way the empty-todo retirement does at collect.ts:537.
      // Without it a long uncapped hold would accumulate one full note row per
      // iteration, and with the hold counter gone this is the only bound left.
      triologue.blankNotesByTopic('preventstop', 0);
      triologue.note('SYSTEM', lines.join('\n'), undefined, 'preventstop');
      ctx.core.brief(
        'info',
        'stop',
        isPartialHold
          ? 'Partial result held (verified ending) — pushing to completion'
          : stall
            ? `Stall prevented (#${held!.id}) — backward-ask deflected`
            : `Stop guard held (#${held!.id})`
      );
      return AgentState.COLLECT;
    }

    // CONTINUATION ALLOWED — the `#requestContinuation` declaration opened the
    // gate and the evaluator judged the ending legitimate, so the turn ends.
    // Say so. Without this note the silence ("nothing pushed me back") is the
    // only signal the model gets, and it reads that silence as CONSENT: it
    // declared "not finished", nobody objected, so the user must have waved it
    // through. Nobody waved anything through — `by` names what actually
    // decided, and the closing half of the note states what the allow does NOT
    // carry. It rides the CONTEXT, not the screen, so the next turn's model
    // still knows the ending was audited.
    //
    // The note is phrased entirely in the model's own vocabulary: no gate, no
    // evaluator, no guard is mentioned, because the model has no picture of
    // those internals and naming them would invite reasoning about a mechanism
    // it cannot inspect. Its `[SYSTEM]` prefix is the only machinery it sees.
    //
    // It shares the `preventstop` topic with the hold note above: one SYSTEM
    // statement about this STOP, whichever way the gate went, and the newer one
    // retires the older — so a hold followed by an allow never leaves the stale
    // hold visible to the next evaluation.
    if (guardResult.continued) {
      const by = guardResult.continued.by;
      const grounds =
        by === 'verified complete'
          ? 'your report of finished work is backed by tool evidence in this conversation'
          : by === 'conversational'
            ? 'the user asked a question, and you answered it'
            : 'you declared a hard blocker only the user can clear';
      triologue.blankNotesByTopic('preventstop', 0);
      triologue.note(
        'SYSTEM',
        [
          `[SYSTEM] Your \`#requestContinuation\` ending was accepted — ${grounds}.`,
          'That is not user consent: no human has spoken. Continue any work that remains, and ask plainly ' +
            'anything you must not decide alone; do not assume it was answered.'
        ].join('\n'),
        undefined,
        'preventstop'
      );
      ctx.core.brief(
        'info',
        'stop',
        'Continuation accepted (#requestContinuation) — judged complete, NOT user consent'
      );
    }

    // Normal mode: wait for teammates to stop, responding to steering so the
    // WebUI chat is not blocked. The unified awaitTeammates polls teammate
    // status + mailbox + steering + ESC + a max-wait safety valve every 1s
    // and returns the reason it stopped, so STOP picks the next state.
    // Show the final response (letter-box) BEFORE awaiting, so the user sees
    // the result immediately and doesn't think the lead is frozen while it
    // waits on teammates.
    //
    // CHAPTER NAMING RUNS FIRST: a reply closing with `#requestConclusion` gets
    // one `mycc_title` round-trip synthesized in front of it, which triggers
    // title-anchor archiving. The round-trip replaces the held journal piece, so
    // it must land BEFORE the letterbox prints the (re-seated) tail message.
    // Path a (not a chapter end, evaluator failure, no title) is a no-op.
    await nameChapterIfDeclared(env, chat.assistantContent);

    presentResult(triologue);

    const teammates = ctx.team.listTeammates();
    if (teammates.some((t) => t.status === 'working')) {
      agentIO.log(chalk.yellow('awaiting teammate(s) — use ESC to interrupt'));
    }

    // ── Mode-aware teammate wait ─────────────────────────────────────────────
    // STOP must do two things that pull in opposite directions:
    //
    //   (a) WAKE on teammate events — when a teammate sends mail, queues a
    //       question ('holding'), or the user queues a steering note, the lead
    //       must notice promptly rather than sit deaf at the prompt. Mail and
    //       steering are actionable (COLLECT); 'holding' is not (PROMPT).
    //
    //   (b) NEVER let a still-working teammate's periodic mail (~30s heartbeats
    //       / progress mails) drive an infinite STOP→COLLECT→LLM→STOP cycle that
    //       never reaches PROMPT (the "停止 / WebUI frozen" bug).
    //
    // These are reconciled by MODE, not by the `reasons` allow-list:
    //
    //   • AUTO mode — skip this wait entirely and return PROMPT. PROMPT's auto
    //     gate (if (getAuto()) return AWAIT) hands off to AWAIT, which is the
    //     unbounded teammate-event wait that OWNS this concern in auto mode.
    //     No STOP→COLLECT cycle can form: STOP never consumes a teammate event.
    //
    //   • INTERACTIVE mode — a genuinely bounded wait. Accept the full teammate-
    //     event set; mail/steering re-enter COLLECT so the lead acts, while
    //     'holding' hands the turn back to PROMPT (see the switch below).
    //
    // The user-interrupt (ESC / 停止) MUST be in the allow-list: awaitTeammates
    // reports it through `accepts('esc') && isNeglectedMode()` (team.ts), so an
    // omitted 'esc' silently disables the interrupt and the lead waits out the
    // full 60s bound.
    if (autoState.getAuto()) {
      // Turn is over from the user's perspective; the loop continues in AWAIT.
      markTurnBoundary();
      return AgentState.PROMPT;
    }

    const reason = await ctx.team.awaitTeammates({
      reasons: ['all done', 'failed', 'holding', 'mail', 'steering', 'esc', 'timeout'],
      timeoutMs: 60_000
    });
    switch (reason) {
      // Teammate events that need the lead to ACT — continue the turn.
      case 'mail':
      case 'steering':
        return AgentState.COLLECT;
      case 'holding':
        // A teammate is blocked on a question for a human. The lead has no
        // way to answer it, so COLLECT would spend a round on "still waiting"
        // and land back here: hand control back instead. PROMPT projects the
        // queue as the terminal Stage-B card and the webui dock, which ARE the
        // answer surface.
        //
        // New mail, a queued steering note, or a failed teammate wins the tie:
        // awaitTeammates reports 'holding' BEFORE 'failed'/'mail'/'steering'
        // (team.ts), so any of those arriving while a teammate holds would
        // otherwise sit unread behind the prompt. COLLECT consumes them; the
        // question stays queued and the next STOP sees 'holding' alone, so this
        // stays bounded at one extra round.
        if (
          ctx.mail.hasNewMails() ||
          env.steering.isNonEmpty() ||
          ctx.team.listTeammates().some((t) => t.status === 'failed')
        ) {
          return AgentState.COLLECT;
        }
        markTurnBoundary();
        return AgentState.PROMPT;
      // A crashed teammate ('failed') ENDS the turn, exactly like 'all done'.
      // The status is sticky until tm_remove/dismissTeam, so returning COLLECT
      // here re-entered STOP forever (COLLECT -> LLM -> STOP -> 'failed' again).
      // The turn closes and the crash stays visible through the working-teammate
      // notice and /team; the lead inspects, re-spawns or dismisses it from the
      // next turn. Re-spawning the same name is blocked until then (team.ts).
      case 'failed':
        markTurnBoundary();
        return AgentState.PROMPT;
      case 'timeout': {
        // The timeout IS the end of the wait — not a reason to keep working.
        // Returning COLLECT here re-ran the whole STOP→await(60s)→COLLECT cycle
        // forever, which is exactly the "prompt never reached" bug this bound
        // exists to prevent. Report it once and give the turn back: the user
        // decides whether to wait longer (tm_await) or stop the teammate.
        const teamInfo = await ctx.team.printTeam();
        ctx.core.brief(
          'warn',
          'stop',
          `Still waiting on teammates after 60s.\n${teamInfo}\n` +
            'Use tm_await to wait longer, or tm_remove to terminate.'
        );
        markTurnBoundary();
        return AgentState.PROMPT;
      }
      case 'esc':
      case 'all done':
      default:
        // 'esc' → PROMPT. Reached only in INTERACTIVE mode (auto mode returned
        // above), so clearing neglected mode here lands the user on the
        // interactive prompt. 'all done' is the normal turn end.
        if (reason === 'esc') {
          agentIO.setNeglectedMode(false);
          agentIO.flushOutput();
        }
        markTurnBoundary();
        return AgentState.PROMPT;
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    ctx.core.brief('error', 'stop', `STOP state error: ${errorMessage}`);
    markTurnBoundary();
    return AgentState.PROMPT;
  } finally {
    // A message held back for chapter naming must reach the journal EXACTLY
    // ONCE on every exit path — naming declined, evaluator failed, a re-seat
    // that could not happen, an exception. Idempotent, so an already-emitted
    // piece is a no-op here.
    triologue.flushPendingFinal();
  }
};
