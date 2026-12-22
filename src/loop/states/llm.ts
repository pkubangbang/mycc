/**
 * llm.ts - LLM state handler
 *
 * Builds the system prompt, calls retryChat with internal retry loop,
 * handles abort and transient errors, and stores the response data
 * on ChatData for downstream states.
 *
 * Crossroad feature:
 * - After LLM response, detect turning words (However, Wait, 但, etc.)
 * - If found, truncate output, generate alternative continuations, select best
 * - Discard tool calls — LLM will regenerate them after crossroad
 *   (brief-only tool calls are exempted: their text is mid-thought narration,
 *   not a committed direction reversal; see docs/crossroad/crossroad-design.md)
 *
 * Why crossroad rarely fires (measured 2026-12-14, session ff82ada3 replay:
 * 27/27 eligible replies scored turn:false at threshold 0.5): two gates
 * installed here leave an agent that "just works" almost nothing detectable.
 *   1. tools.length > 0 — since the feature's first commit (2732df57,
 *      2026-06-11) only replies WITH tool calls are examined, so text-only
 *      answers (the one case that genuinely reverses mid-prose) are never
 *      seen. Typical assistant turns are ~186 chars of narration + a tool
 *      call and simply never turn — no_turn is the correct verdict.
 *   2. isBriefOnly exemption — added in ffe403f5 (2026-08-26); brief-only
 *      replies are skipped because their hedging is mid-thought reasoning.
 * Net effect: a reply that both narrates and acts passes the gates but rarely
 * contains a turn; a reply that only narrates is invisible. The low trigger
 * rate is therefore by construction, not a detector/threshold fault.
 *
 * Quick-return ESC behavior:
 * - When ESC is pressed during LLM call, start background wrap-up
 * - Return PROMPT immediately so user sees the prompt ASAP
 * - Wrap-up continues in background and shows as letter-box above prompt
 */

import chalk from 'chalk';
import { AgentState } from '../state-machine.js';
import type { MachineEnv, TurnVars, ChatData, HandlerResult } from '../state-machine.js';
import type { ToolCall } from '../../types.js';
import { retryChat, getChatModel } from '../../engine/chat-provider.js';
import { stopSpinner } from '../../engine/chat-helpers.js';
import { buildPlanModePrompt, buildNormalModePrompt, isInPlanMode } from '../prompts/lead.js';
import { agentIO } from '../agent-io.js';
import { autoState } from '../auto-state.js';
import { loader } from '../../context/shared/loader.js';
import { handleCrossroad, initCrossroad } from '../crossroad.js';
import { segmentsOf as crossroadSegmentsOf } from '@pkubangbang/crossroad-detector';
import { loopEvents } from '../loop-events.js';
import { briefToolCall, newBriefCallId } from '../triologue/brief.js';
import { briefResultLine } from '../triologue/recap-note.js';
import * as fs from 'fs';
import * as path from 'path';
import { getSessionContext, getSessionDir, isCrossroadDisabled } from '../../config.js';

// The crossroad cut grid is the detector package's segmentation, wired HERE,
// once, at module load: the host owns the dependency and the module owns the
// policy. If the package import ever fails, the wiring call never happens and
// crossroad refuses to cut — it never falls back to a segmentation of its own.
initCrossroad(crossroadSegmentsOf);

export async function handleLlm(env: MachineEnv, turn: TurnVars, chat: ChatData): Promise<HandlerResult> {
  const { triologue, ctx, scope, inputProvider } = env;

  // =====================================================================
  // Auto-compact at the top of the LLM stage
  // =====================================================================
  // Two sources trigger compaction, both handled HERE (not in TOOL/HOOK):
  //
  // 1. Proactive — triologue.needsCompact(): a prior tool result pushed the
  //    token count over the threshold. This fires in the LLM stage, where
  //    loader.getToolsForScope(scope) is in scope and triologue.getMessages()
  //    is the EXACT cache prefix the next retryChat will use — so the forkChat
  //    inside compact() is a guaranteed cache hit.
  //
  // 2. Deferred — chat.deferredCompact: a hook (e.g. compact-on-intent-trap)
  //    requested compaction during the HOOK state. Rather than compacting
  //    mid-HOOK (no tools in scope), the HOOK set this flag and we consume it
  //    here for the same cache-friendliness reason.
  //
  // Both reset the stale stat counts (confusion, sequence, crossroad cooldown)
  // because the old context is summarized away.
  if (triologue.needsCompact() || chat.deferredCompact) {
    const compactTools = loader.getToolsForScope(scope);
    const reason = chat.deferredCompact
      ? 'Compacting context (hook-deferred)...'
      : 'Context threshold exceeded, compacting...';
    ctx.core.brief('info', 'autoCompact', reason);
    // Observability: emit compact_triggered (silent when no listeners)
    loopEvents.emit('compact_triggered', { reason: chat.deferredCompact ? 'deferred' : 'proactive' });
    await triologue.compact(turn.lastUserQuery || undefined, undefined, compactTools, await ctx.wiki.listDomains());
    chat.deferredCompact = false;
    // Reset stat counts — old context is summarized away.
    ctx.core.resetConfusionIndex();
    env.requestEmbeddingTracker.clear();
    // compactReset() clears session-level data ONLY (turn.events[] and
    // totalTurns survive — a turn spans across compaction). resetTurn()
    // re-arms per-turn hook dedup so a stop+replace hook suppressed by the
    // cap can re-fire after auto-compact. Auto-compact fires mid-turn (at
    // the LLM stage) with no subsequent turn boundary, so without resetTurn()
    // the dedup cap would persist for the rest of the turn even though the
    // session.* counters it was deduping against have been reset.
    env.sequence.compactReset();
    env.hookExecutor.resetTurn();
    env.crossroadOccurred = false;
  }

  // Build system prompt based on mode
  const workDir = ctx.core.getWorkDir();
  const hasTeam = ctx.team.printTeam() !== 'No teammates.';

  let systemPrompt: string;
  if (isInPlanMode(ctx)) {
    systemPrompt = buildPlanModePrompt(workDir, hasTeam);
  } else {
    systemPrompt = buildNormalModePrompt(workDir, undefined, hasTeam);
  }
  triologue.setSystemPrompt(systemPrompt);

  // Retry loop: internal backoff (via retryChat) + user-prompted retry
  //
  // emptyRetries counts consecutive empty LLM responses within THIS handleLlm
  // invocation. Reset to 0 each time the loop produces usable output (it is
  // scoped to the handler, so a later non-empty pass naturally resets the
  // streak because the loop returns to HOOK). See the empty-output handler
  // below for why this backstop is needed.
  const MAX_EMPTY_RETRIES = 3;
  let emptyRetries = 0;
  while (true) {
    // Determine tools (empty in neglected mode = text-only response)
    const tools = agentIO.isNeglectedMode() ? [] : loader.getToolsForScope(scope);

    try {
      // If ESC was already pressed before entering escAware, return STOP for
      // centralized wrap-up (stop.ts handles startWrapUp + auto-off).
      if (agentIO.isNeglectedMode()) {
        ctx.core.verbose('llm', 'ESC pressed before LLM call - returning to STOP for wrap-up');
        // Observability: emit esc_interrupt (silent when no listeners)
        loopEvents.emit('esc_interrupt', { state: 'llm' });
        return AgentState.STOP;
      }

      const response = await ctx.core.escAware(
        async (abortController) => {
          // Store abort controller for potential external abort
          chat.abortController = abortController;

          // Observability: emit llm_call (silent when no listeners)
          loopEvents.emit('llm_call', { toolCount: tools.length });

          return await retryChat(
            {
              model: getChatModel(),
              messages: triologue.getMessages(),
              tools,
              think: agentIO.isNeglectedMode() || isInPlanMode(ctx)
            },
            { signal: abortController.signal, neglected: agentIO.isNeglectedMode() }
          );
        },
        () => {
          // This runs when ESC is pressed DURING the LLM call.
          // Just return null — the null check below returns STOP for
          // centralized wrap-up (stop.ts handles startWrapUp).
          return null;
        }
      );

      // Check if ESC was pressed (null response from cleanup)
      if (!response) {
        ctx.core.verbose('llm', 'LLM response discarded due to ESC interruption');
        // Observability: emit esc_interrupt (silent when no listeners)
        loopEvents.emit('esc_interrupt', { state: 'llm' });
        // Return STOP for centralized wrap-up (stop.ts handles startWrapUp
        // + auto-off + setNeglectedMode). Neglected mode is NOT cleared here.
        return AgentState.STOP;
      }

      // Store response data on pass for downstream states
      const assistantMessage = response.message;
      chat.rawToolCalls = assistantMessage.tool_calls ? [...(assistantMessage.tool_calls as ToolCall[])] : [];
      chat.assistantContent = assistantMessage.content || '';
      // Read the assistant's reasoning/thinking. Ollama exposes it as the
      // `thinking` field; DeepSeek exposes it as `reasoning_content`. Read
      // both, preferring whichever is present (Ollama path, DeepSeek path).
      const assistantReasoning = assistantMessage.thinking || assistantMessage.reasoning_content;
      chat.assistantReasoningContent = assistantReasoning;

      // Release the LLM call's abort controller — it's no longer needed
      chat.abortController = null;

      // =====================================================================
      // Crossroad: detect turning words, generate alternative continuations
      // =====================================================================
      // Runs when tools are available AND the LLM did not emit a brief-only
      // tool-call set. A `brief`-only response is mid-thought narration — its
      // accompanying text naturally contains "However"/"But"/"Wait" as
      // hedging while the LLM reasons through alternatives, NOT a genuine
      // direction reversal. Firing crossroad on it truncates the reasoning,
      // discards a harmless status call, and injects an alien continuation
      // (a mis-direction documented in crossroad-1787189812709.json). So
      // `brief`-only calls are exempted.
      //
      // Non-brief tool calls (read_file, bash, edit_file, ...) alongside
      // turning words ARE a committed action the LLM then pivoted away from
      // — genuine indecision worth intercepting. Crossroad discards those
      // tool calls (rawToolCalls = []); the LLM regenerates them after the
      // continuation in the next COLLECT round. See docs/crossroad/crossroad-design.md.
      //
      // Wrapped in escAware so ESC during crossroad processing returns null
      // (transparent skip), using the original LLM output as-is.
      const isBriefOnly = chat.rawToolCalls.length > 0 && chat.rawToolCalls.every((tc) => tc.function.name === 'brief');
      // The entire crossroad block is skipped when --disable-crossroad is set.
      // This is an escape hatch for when crossroad fires false positives — e.g.
      // when the LLM's output legitimately mentions a word matching a turning
      // pattern (such as a state name), which the detector cannot distinguish
      // from a genuine interjection. With the flag on, the LLM output passes
      // through unchanged and the cooldown flag is simply reset.
      if (tools.length > 0 && !isBriefOnly && !isCrossroadDisabled()) {
        // ── COOLDOWN GATE ──
        // If crossroad fired last chat, skip detection this pass to let the LLM
        // execute its committed actions. Crossroad can re-fire next pass if
        // turning words persist. See docs/crossroad/crossroad-cooldown.md.
        if (env.crossroadOccurred) {
          // Consume cooldown: pass through unchanged, reset the flag. Report
          // it — otherwise "not examined" and "examined, nothing found" look
          // identical to the user.
          env.crossroadOccurred = false;
          ctx.core.verbose('crossroad', 'detection skipped: cooldown from the previous turn');
          loopEvents.emit('crossroad_skipped', { reason: 'cooldown' });
        } else {
          const crossroadOutcome = await ctx.core.escAware(
            async (abortController) => {
              return await handleCrossroad(
                triologue.getMessages(),
                chat.assistantContent,
                tools,
                abortController.signal
              );
            },
            () => null
          );
          // ESC pressed during crossroad processing - return STOP for wrap-up
          if (agentIO.isNeglectedMode()) {
            return AgentState.STOP;
          }
          // escAware's cleanup yields a null outcome — treat it as a
          // transparent skip: reset, no charge (in practice unreachable; the
          // neglected-mode STOP above returns first).
          const crossroadResult = crossroadOutcome?.fired ? crossroadOutcome.result : null;
          if (crossroadResult) {
            ctx.core.verbose(
              'llm',
              `Crossroad: cut at ${crossroadResult.cutStart}-${crossroadResult.cutEnd} on "${crossroadResult.cutpoint.trim()}"`,
              `Continuation: "${crossroadResult.continuation.slice(0, 80)}..."`
            );
            // Replace content with truncated prefix + continuation will be injected in hook.ts
            chat.assistantContent = crossroadResult.truncated;
            chat.crossroadContinuation = crossroadResult.continuation;
            // The three parts render in order (prefix → candidates → outcome):
            // the best-of-three brief is built in HOOK, after the prefix, so the
            // summary never appears above the content it summarizes.
            chat.crossroadCandidates = crossroadResult.candidates;
            chat.crossroadSelectedIndex = crossroadResult.selectedIndex;
            // The turning segment itself, so HOOK can show prefix → cutpoint →
            // outcome instead of hiding the join behind a bare space.
            chat.crossroadCutpoint = crossroadResult.cutpoint;
            chat.crossroadOriginal = crossroadResult.original;
            // Discard original tool calls — LLM will regenerate them after
            // crossroad. (The brief-only case never reaches here: it was
            // exempted by the guard above.)
            chat.rawToolCalls = [];

            // Write a crossroad record file to the session directory so the
            // full decision (prefix, the turning segment, all candidates, the
            // selected continuation) is persisted on disk. The file path is
            // stored on chat.crossroadFilePath and injected into the brief tool
            // result by hook.ts, enabling the replay mechanism: the LLM runs
            //   bash(command="mycc-pretty-print --type=crossroad <path>", display=true)
            // to merge prefix + continuation to stdout, which the display flag
            // briefs to the terminal. Because the display is a bash tool result
            // (not chat.assistantContent), the detector never scans it, so
            // replaying a crossroad cannot re-trigger it.
            //
            // FIELD ORDER is the reading order of the three segments:
            //   prefix → cutpoint → continuation (candidates follow as detail).
            // `cutpoint` is the segment the detector identified as the turn —
            // the turning word plus its trailing separator; `original` is what
            // followed it and was replaced. prefix + cutpoint + original
            // reassembles the untouched response, so the record is lossless.
            try {
              const sessionId = getSessionContext();
              const sessionDir = getSessionDir(sessionId);
              const timestamp = Date.now();
              const crossroadFilePath = path.join(sessionDir, `crossroad-${timestamp}.json`);
              const crossroadData = {
                sessionId,
                timestamp,
                prefix: crossroadResult.truncated,
                cutpoint: crossroadResult.cutpoint,
                cutStart: crossroadResult.cutStart,
                cutEnd: crossroadResult.cutEnd,
                continuation: crossroadResult.continuation,
                original: crossroadResult.original,
                candidates: crossroadResult.candidates,
                selectedIndex: crossroadResult.selectedIndex
              };
              fs.writeFileSync(crossroadFilePath, JSON.stringify(crossroadData, null, 2), 'utf-8');
              chat.crossroadFilePath = crossroadFilePath;
            } catch (writeErr) {
              // Non-fatal: crossroad still works without the file; the replay
              // bypass just won't be available for this resolution.
              ctx.core.verbose('llm', `Failed to write crossroad file: ${(writeErr as Error).message}`);
            }

            // Every crossroad fire counts towards the hint round (confusion threshold).
            // This is unconditional: the crossroad cooldown makes consecutive fires
            // impossible, so the +2 keeps the hint escape valve functional.
            ctx.core.increaseConfusionIndex(2);
            env.crossroadOccurred = true; // arm cooldown for next pass
            loopEvents.emit('crossroad_fired', {
              cutStart: crossroadResult.cutStart,
              cutEnd: crossroadResult.cutEnd,
              drafted: crossroadResult.candidates.length,
              selectedIndex: crossroadResult.selectedIndex
            });
          } else if (crossroadOutcome && !crossroadOutcome.fired && crossroadOutcome.cause === 'generation_failed') {
            // THE BILL WAS PAID: continuations were generated (up to ~7
            // forkChats plus a retry round, plus the selector call) but nothing
            // usable came out. Resetting the flag would let the next pass
            // repeat the whole bill, and the hint escape valve (+2 per fire)
            // would never advance — the cooldown doc's '~7 passes to the hint'
            // arithmetic assumes every detection is charged. Charge it, arm the
            // cooldown, and say so: a failure must not look like silence.
            env.crossroadOccurred = true;
            ctx.core.increaseConfusionIndex(2);
            ctx.core.verbose('crossroad', 'generation failed after paying the fork bill — cooldown armed');
            loopEvents.emit('crossroad_skipped', { reason: 'generation_failed' });
          } else if (crossroadOutcome && !crossroadOutcome.fired && crossroadOutcome.cause === 'cut_refused') {
            // The detector DID flag a turn, but the cut guards refused it —
            // zero forkChats (guards run before any fork). A refusal must not
            // look like silence, so report the cause; but the bill was NOT
            // paid, so charging or arming here would suppress the next pass's
            // genuine detection for free — the failure mode this fix removes.
            env.crossroadOccurred = false;
            ctx.core.verbose('crossroad', 'detector fired but the cut was refused — pass-through, no cooldown');
            loopEvents.emit('crossroad_skipped', { reason: 'cut_refused' });
          } else {
            // Zero-fork pass-through: the detector reported no turn (the
            // healthy common case — silence is the contract) or was
            // unavailable. Nothing was spent; nothing is charged; the flag
            // resets so the next pass detects normally. Arming here would halve
            // detection cadence and inflate the hint arithmetic on ordinary
            // passes (the db5af9f9 overreach).
            env.crossroadOccurred = false;
          }
        }
      } else {
        // No tools available (e.g. neglected mode), OR crossroad disabled via
        // --disable-crossroad — reset the flag either way.
        env.crossroadOccurred = false;
      }

      // Handle edge case where LLM returns empty content AND no tool calls.
      //
      // The synthetic brief is injected whenever no tool result carries the
      // last role: after e.g. a long screen/img_describe description the
      // loop would `continue` and call retryChat with the IDENTICAL message
      // array. Near the context boundary the LLM keeps returning empty, producing a TIGHT INFINITE LOOP:
      // the process stays alive (spinner spinning, no output) and only ESC
      // (which aborts retryChat via escAware and returns PROMPT) recovers it.
      //
      // Fix: ALWAYS inject a synthetic brief() on empty output regardless of
      // lastRole. triologue.agent()/tool() call attemptAutoFix, which safely
      // bridges tool → assistant for both providers (ollama/deepseek even allow
      // tool → user natively), so injecting after a 'tool' role is safe. This
      // guarantees every empty iteration adds NEW content to context, breaking
      // the identical-input loop. As a backstop against an LLM that keeps
      // returning empty even after the prompt, bail to PROMPT after
      // MAX_EMPTY_RETRIES consecutive empties so the agent never spins forever.
      if (!chat.assistantContent && chat.rawToolCalls.length === 0) {
        emptyRetries++;
        // Observability: emit llm_empty (silent when no listeners)
        loopEvents.emit('llm_empty', { retry: emptyRetries, maxRetries: MAX_EMPTY_RETRIES });
        ctx.core.verbose(
          'llm',
          `LLM returned empty response (no content, no tool calls). Injecting synthetic brief() to prompt re-engagement. (empty retry ${emptyRetries}/${MAX_EMPTY_RETRIES})`
        );

        // Stale-continuation leak guard: crossroad may have set
        // chat.crossroadContinuation this pass (when the turning word was at
        // position 0, producing an empty prefix ""). In that case the
        // empty-output check fires and we `continue` the while loop — but the
        // continuation was never consumed by hook.ts. Without this clear, the
        // NEXT iteration's unrelated LLM response would reach HOOK and the
        // crossroad branch would merge the STALE continuation onto it, applying
        // a wrong continuation to a wrong response. Clear it so the next pass
        // starts clean. (crossroadFilePath is cleared too for symmetry.)
        chat.crossroadContinuation = undefined;
        chat.crossroadFilePath = undefined;
        chat.crossroadCandidates = undefined;
        chat.crossroadSelectedIndex = undefined;
        // The same staleness argument covers the two display fields: a cutpoint
        // or remainder left over from this pass would be shown against the NEXT
        // response's merge.
        chat.crossroadCutpoint = undefined;
        chat.crossroadOriginal = undefined;

        if (emptyRetries > MAX_EMPTY_RETRIES) {
          // Context is likely unrecoverable on its own — give control back to
          // the user. A subsequent COLLECT/PROMPT may also drain any queued
          // steering note that was stuck while the loop was spinning.
          ctx.core.verbose(
            'llm',
            `Empty-output retries exhausted (${MAX_EMPTY_RETRIES}). Returning to PROMPT to avoid infinite loop.`
          );
          stopSpinner();
          return AgentState.PROMPT;
        }

        // Inject a synthetic brief tool call so the LLM sees its own
        // "Let me see what to do next." thought in the conversation,
        // rather than a passive [REMINDER] note. Confidence 7 means
        // slightly uncertain, nudging confusion index toward hint threshold.
        // `synthetic: true` marks the MESSAGE as infrastructure-injected (see
        // types.ts Message.synthetic) so a reader never mistakes
        // this boilerplate brief for the model's own. It is stripped from the
        // provider payload.
        const recoveryBrief = briefToolCall('Let me see what to do next.', 7, newBriefCallId('brief_recover'));
        triologue.agent('', [recoveryBrief], { synthetic: true });
        triologue.tool('brief', briefResultLine(recoveryBrief.id), recoveryBrief.id);
        continue; // Re-run the while loop and call LLM again with new context
      }

      // Record a successful LLM stage for the autofly streak counter. This is
      // the single success cutpoint — the LLM produced usable output (content
      // and/or tool calls) and is about to exit to HOOK. The empty-response
      // `continue` retry path and the ESC/aborted `return PROMPT` paths above
      // do NOT count: only a clean, completed stage advances the streak.
      //
      // The streak counts LLM stages WITHIN THE CURRENT TURN (autofly
      // "momentum"): it starts at 0 at PROMPT entry (resetStreak in prompt.ts)
      // and climbs 1 per LLM stage. The autofly gate at the NEXT PROMPT entry
      // evaluates streak >= threshold — so a turn with 3+ LLM stages engages
      // auto mode (→ AWAIT + "auto mode is on" note), while a turn with fewer
      // does not. The PROMPT-entry reset makes the count per-turn, so prior
      // turns never carry over.
      autoState.recordLlmSuccess();

      return AgentState.HOOK;
    } catch (err) {
      // For transient errors that exhausted retryChat's internal retries
      // but might still be recoverable — ask the input provider
      const errorMessage = err instanceof Error ? err.message : String(err);
      let shouldRetry: boolean;
      try {
        shouldRetry = await inputProvider.promptRetry(errorMessage);
      } catch (promptErr) {
        const retryPromptError = promptErr instanceof Error ? promptErr.message : String(promptErr);
        ctx.core.verbose('llm', `Retry prompt failed (${retryPromptError}); returning to prompt`);
        console.log(chalk.yellow('Could not ask about retry. Returning to prompt.'));
        return AgentState.PROMPT;
      }

      if (shouldRetry) {
        console.log(chalk.cyan('Retrying...'));
        continue;
      }

      // User declined retry — return to PROMPT instead of throwing
      // This keeps the agent alive; user can inspect state and continue
      console.log(chalk.yellow('LLM call failed. Returning to prompt.'));
      return AgentState.PROMPT;
    }
  }
}
