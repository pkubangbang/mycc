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
import type { MachineEnv, TurnVars, ChatData, HandlerResult } from '../state-machine.js';
import { agentIO } from '../agent-io.js';
import { autoState } from '../auto-state.js';
import { startWrapUp, setWrapUpReporter } from '../esc-wrap-up.js';
import { setWrapUpStateReporter } from '../wrap-up-state.js';
import { exitAutoMode } from '../exit-auto.js';
import { loader } from '../../context/shared/loader.js';
import { stopSpinner } from '../../engine/chat-helpers.js';
import { estimateTree, applyTreeEstimate } from './stop-prevent-stop.js';
import { applyRoundRepulsion, evaluateGuard, resolveTree, writeTreeFile } from './stop-guard-tree.js';
import { getSessionDir, getSessionContext } from '../../config.js';
import { parseEndKeyword, stripEndKeywords } from '../../utils/end-keyword.js';
import { getSteeringManager } from '../steering-manager.js';

/**
 * Consecutive rounds with NO node touched before the saturation valve releases
 * the turn (option 丙). The valve is bound to "is the estimator doing any
 * work", never to a distance ceiling: a working estimator can hold for as
 * many rounds as it needs, and distances stay unbounded.
 */
const SATURATION_ROUNDS = 3;

/**
 * Tree-owned stop gate (docs/loop/stop-guard-mental-model.md).
 *
 * File-as-source-of-truth contract: the JSON tree under the session dir is
 * the ONLY data source. Every guard run READS it from disk at start (so
 * human edits between turns are always seen), asks the estimator for this
 * round's touches, applies round repulsion to every node the estimator did
 * NOT touch, evaluates, and writes it back atomically. In-memory state is
 * never the data source; the file is never a backup.
 *
 * Order is fixed: estimate → apply touches → repulsion → evaluate → write.
 * Repulsion must follow the touches (it skips the stamped nodes) and precede
 * the evaluation (the write must persist exactly what was judged).
 *
 * Decision: release (allow stop) iff `crowdDistance === 0` — some node sits at
 * d === 0, and repulsion never moves a zero. Otherwise hold and name the
 * deterministic argmin-ed pick (ed = d·(1−u) + 100·u).
 *
 * SATURATION VALVE (option 丙): when the estimator touches nothing for
 * SATURATION_ROUNDS consecutive STOPs, the evaluator is not doing its job, so
 * the tree is released and the release is briefed. The round counter of the
 * untouched streak lives on the tree itself (`idleRounds`), so it survives
 * compaction and a restart exactly like the distances do.
 *
 * Returns null when no pinned todo carries a preventStop guard (A1: the tree's
 * life is bound to a pinned guard — no guard, no tree, no evaluation). A
 * missing or unreadable tree fails open (allow the stop); malformed tree
 * files are skipped LOUDLY (each one is briefed), never silently repaired.
 */
async function evaluateTreeGuard(env: MachineEnv): Promise<{ held: boolean; note?: string } | null> {
  // Tree resolution rule (user-locked): if a tree file already exists in
  // this session, REUSE the latest well-formed one; otherwise CREATE a new
  // one rooted at the topmost guard's condition.
  const guards = env.ctx.todo.getPreventStopTodos();
  if (guards.length === 0) return null;
  const topGuard = guards.slice().sort((a, b) => a.id - b.id)[0];
  if (!topGuard?.preventStop) return null;
  const sessionDir = getSessionDir(getSessionContext());
  let resolved: ReturnType<typeof resolveTree>;
  try {
    resolved = resolveTree(sessionDir, topGuard.preventStop);
  } catch (err) {
    // Fail open: unreadable fs state (permissions, disk) must never trap the
    // turn. A malformed file never reaches here — resolveTree skips it.
    env.ctx.core.brief('error', 'stop', `Stop-guard tree unreadable (${(err as Error).message}) — failing open`);
    return { held: false };
  }
  const { tree, file } = resolved;
  if (resolved.skipped.length > 0) {
    // A hand-edited tree that fails validation is dropped and replaced, so the
    // user MUST hear about it: the edit is gone and the reason must be visible.
    env.ctx.core.brief('error', 'stop', `Malformed stop-guard tree skipped: ${resolved.skipped.join('; ')}`);
  }
  if (resolved.created) {
    env.ctx.core.verbose('stop-guard-tree', `created tree ${file} for guard #${topGuard.id}`);
  }
  if (resolved.goalReset) {
    // The guard text changed, so every estimate was made against a different
    // goal: they were reset to the placeholder, and the user should know why
    // the tree looks "unexplored" again.
    env.ctx.core.brief(
      'info',
      'stop',
      `Stop-guard goal changed to "${topGuard.preventStop}" — every node distance reset to the placeholder`
    );
  }

  // ── 1. Estimate: the LLM writes distances; it never decides the stop. ──
  const estimate = await estimateTree(env, tree, topGuard.preventStop);
  const touched = applyTreeEstimate(tree, estimate);

  // ── 2. Repulsion: every node the estimator did NOT touch drifts outward. ──
  applyRoundRepulsion(tree);

  // ── 3. Evaluate: the script alone turns distances into the stop decision. ──
  const result = evaluateGuard(tree);

  // ── 4. Saturation valve (option 丙) + persist. ──
  if (touched.length === 0) {
    tree.idleRounds = (tree.idleRounds ?? 0) + 1;
  } else {
    tree.idleRounds = 0;
  }
  const saturated = tree.idleRounds >= SATURATION_ROUNDS;
  writeTreeFile(file, tree); // atomic write-back to the SAME file that was read
  env.ctx.core.verbose(
    'stop-guard-tree',
    `tree=${file} round=${tree.round} crowdDistance=${result.crowdDistance} touched=${touched.length} idle=${tree.idleRounds} pick=${result.pick ? `${result.pick.hash}(d=${result.pick.distance})` : 'none'} ties=${result.pickTies.length} selfCheck=${result.selfCheckFlags.length} nodes=${JSON.stringify([tree.root, ...tree.nodes].map((n) => ({ h: n.hash, d: n.distance, s: n.status, rd: n.updatedRound })))}`
  );
  if (saturated) {
    env.ctx.core.brief(
      'warn',
      'stop',
      `Stop-guard tree saturated: the estimator touched no node for ${SATURATION_ROUNDS} rounds — releasing the turn`
    );
    return { held: false };
  }
  if (result.crowdDistance === 0) return { held: false };
  const pick = result.pick;
  const note = pick
    ? `Direction from the session tree: "${pick.approach ?? pick.hash}" (hash ${pick.hash}, d=${pick.distance})${result.selfCheckFlags.length ? `\nSelf-check flags: ${result.selfCheckFlags.join('; ')}` : ''}`
    : 'Direction from the session tree: no pickable node.';
  return { held: true, note };
}

export async function handleStop(env: MachineEnv, _turn: TurnVars, chat: ChatData): Promise<HandlerResult> {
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

    // STOP GATE. Two INDEPENDENT exits, mechanically decided before any LLM
    // call (see docs/loop/stop-guard-mental-model.md):
    //
    //   1. the model CLOSED its message with `#requestContinuation` — it
    //      declared "not finished" itself. The keyword is stripped on the
    //      DISPLAY face only (journal and context keep it verbatim) and the
    //      turn continues. No pinned todo is consulted and no tree runs.
    //   2. no pinned todo carries a `preventStop` guard — the turn ends.
    //
    // Only when neither holds does the decision tree run, and there it is the
    // ONLY judge: `crowdDistance === 0` releases, anything else holds. ESC
    // above always wins; placement matters because in auto STOP→PROMPT parks
    // the loop, so the gate must fire before the `getAuto()` return below.
    //
    // A hold returns COLLECT WITHOUT markTurnBoundary(): the turn continues, so
    // turn.* events, hook dedup and totalTurns all persist. The gate never
    // mutates the todo — only `todo_pinning` releases a guard. The keyword
    // short-circuit keeps its pinned guards untouched: both paths mean
    // "continue working", so the keyword only saves a fork.
    const endKeyword = parseEndKeyword(chat.assistantContent ?? '').name;
    if (endKeyword === 'requestContinuation') {
      // Display-only strip: the keyword stays in the journal and in the model's
      // own context (docs/loop/end-keyword.md). The turn continues, so no turn
      // boundary is marked and no guard state changes.
      const shown = stripEndKeywords(chat.assistantContent ?? '');
      if (shown.trim()) agentIO.log(shown);
      ctx.core.verbose(
        'stop-guard',
        `#requestContinuation short-circuit: COLLECT without touching the tree (pinned guards: ${ctx.todo.getPreventStopTodos().length})`
      );
      return AgentState.COLLECT;
    }
    const treeResult = await evaluateTreeGuard(env);
    if (treeResult?.held) {
      const lines = [
        `[STOP BLOCKED] The session decision tree has not reached the goal yet.`,
        ...(treeResult.note ? [treeResult.note] : []),
        'Continue with concrete, verifiable work toward the picked direction.',
        'The turn is held until some node reaches distance 0, you release the pinned guard with',
        'todo_pinning(id=<id>, hash=<current hash>, pinned=false), or the estimator saturates.'
      ];
      triologue.note('SYSTEM', lines.join('\n'));
      ctx.core.brief(
        'info',
        'stop',
        'Stop guard held (decision tree has no node at distance 0) — pushing to completion'
      );
      return AgentState.COLLECT;
    }
    // No keyword, no hold (no pinned guard, or the tree released): fall through
    // to the normal turn-end path below.

    // Normal mode: wait for teammates to stop, responding to steering so the
    // WebUI chat is not blocked. The unified awaitTeammates polls teammate
    // status + mailbox + steering + ESC + a max-wait safety valve every 1s
    // and returns the reason it stopped, so STOP picks the next state.
    // Show the final response (letter-box) BEFORE awaiting, so the user sees
    // the result immediately and doesn't think the lead is frozen while it
    // waits on teammates.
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
          getSteeringManager().isNonEmpty() ||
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
  }
}
