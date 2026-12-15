/**
 * prompt.ts - PROMPT state handler
 *
 * Entry point for each conversational turn. Handles:
 * - User input via InputProvider (or autonomous skip)
 * - Restored session initial query (first turn only)
 * - Pending slash query (from /load)
 * - Multi-line input (trailing backslash or Chinese enumeration comma)
 * - Exit commands (q/exit/quit)
 * - Bang commands (!)
 * - Slash command routing (→ SLASH)
 * - Adding query to triologue
 * - Bookmark title capture
 *
 * Quick-return ESC behavior:
 * - Check if wrap-up completed and determine append/discard based on timing
 * - If user submits after 3s grace period, append wrap-up to triologue
 * - If user submits before or within grace period, discard wrap-up
 */

import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';
import { AgentState } from '../state-machine.js';
import type { MachineEnv, TurnVars, ChatData, HandlerResult } from '../state-machine.js';
import { loader } from '../../context/shared/loader.js';
import { openMultilineEditor } from '../../utils/multiline-input.js';
import { resolveHeadlessFirstQuery } from '../../session/index.js';
import { setSlashQuery } from './slash.js';
import { evaluateWrapUp, clearWrapUp } from '../wrap-up-state.js';
import { getQuestionCenter } from '../question-center.js';
import { isDebugAutofly } from '../../config.js';
import { forkChat } from '../../engine/chat-provider.js';
import type { RetryConfig } from '../../engine/chat-helpers.js';
import { tryGetServeHub } from '../../serve/serve-registry.js';
import { agentIO, PromptAbortError } from '../agent-io.js';
import { autoState } from '../auto-state.js';
import { getProcessSignal } from '../cancel-token.js';

/**
 * Tighter retry config for steering synthesis. The synthesized query is a
 * short text-only merge of stale steering notes + a fresh user query, so the
 * generous defaults would cause unacceptable delays on network hiccups.
 */
const SYNTHESIS_RETRY_CONFIG: Partial<RetryConfig> = {
  firstTokenTimeoutMs: 10_000,
  responseTimeoutMs: 30_000,
  maxRetries: 1,
  baseDelayMs: 500,
  maxDelayMs: 3_000
};

/**
 * Synthesize stale steering notes with a fresh user query via forkChat.
 *
 * Used when the user interrupted the LLM with ESC and then submitted a new
 * query: any steering notes they queued during the previous run are now
 * stale (the run they were steering is gone), but they may still carry
 * informational value. Rather than discarding them or injecting stale
 * actionable intent, we ask the LLM to merge the steering notes into a
 * combined prompt that preserves the informational value while removing
 * stale direction.
 *
 * The synthesized text REPLACES the raw fresh query as the user message.
 * Steering notes are drained (consumed) after synthesis.
 *
 * @param messages - Current triologue messages (caller's copy before mutation)
 * @param tools - All available tools (for prompt cache preservation)
 * @param freshQuery - The fresh user query submitted after the interrupt
 * @param steeringNotes - Stale steering notes queued during the prior run
 * @returns Synthesized prompt, or the raw freshQuery if synthesis fails
 */
async function synthesizeWithSteering(
  messages: Parameters<typeof forkChat>[0],
  tools: Parameters<typeof forkChat>[1],
  freshQuery: string,
  steeringNotes: string[],
  signal?: AbortSignal
): Promise<string> {
  const notesBlock = steeringNotes.map((n, i) => `(${i + 1}) ${n}`).join('\n');
  const synthesisPrompt = `While you were working, the user queued the following steering notes (mid-task direction). The work they were steering has been interrupted, so these notes may be stale as actionable direction, but they may still carry informational value. Your latest fresh query is also given below.

Queued steering notes:
"""
${notesBlock}
"""

Fresh user query:
"""
${freshQuery}
"""

Synthesize a single combined user prompt that:
1. Preserves the informational value of the steering notes (context, constraints, references, facts).
2. Drops any stale actionable direction that no longer applies after the interrupt.
3. Integrates the fresh user query as the primary intent.
4. Is written in the user's voice, as a natural instruction — NOT a meta-description of the merge.

Output ONLY the synthesized user prompt — no preamble, no sign-off, no quotes.`;

  try {
    const synthesized = await forkChat(messages, tools, synthesisPrompt, signal, 'none', SYNTHESIS_RETRY_CONFIG);
    const clean = synthesized.trim();
    if (clean.length === 0) {
      agentIO.verbose('steer', 'Synthesis returned empty text; using raw fresh query');
      return freshQuery;
    }
    agentIO.verbose('steer', `Synthesized query: ${clean.slice(0, 120)}${clean.length > 120 ? '...' : ''}`);
    return clean;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    agentIO.verbose('steer', `Synthesis failed (${msg}); using raw fresh query`);
    return freshQuery;
  }
}

/** Captured once per machine lifetime */
let bookmarkCaptured = false;

/**
 * Seeded-first-query + park predicates live in `await-park.ts` (a leaf module:
 * the STOP gate reads the same decision without importing this module's
 * dependency graph). See await-park.ts for the three parking cases.
 */
import { hasSeededFirstQuery as seededFirstQueryPending, takeInitialQuery } from '../await-park.js';

export async function handlePrompt(env: MachineEnv, turn: TurnVars, _chat: ChatData): Promise<HandlerResult> {
  const { triologue, inputProvider, sessionFilePath } = env;
  const { ctx } = env;

  // ── Seeded first query (restored session) takes precedence over auto ──
  // A restored session (`--from`) seeds a first query via setInitialQuery()
  // BEFORE the loop starts. That query is consumed by Priority 2 below, but
  // BOTH auto gates must yield to it: they sit ~65 lines ABOVE Priority 2, so
  // under `--auto`/autofly they would return AWAIT and the seeded query would
  // be silently dropped (the loop would just idle instead of summarizing the
  // inherited session). Hoisting the check here lets the query FALL THROUGH
  // into the existing Priority 2 body, which then runs the normal
  // user-query path (triologue.user / lastUserQuery / markPromptBoundary /
  // resetTurn / bookmark capture) and advances to COLLECT — exactly what a
  // human-typed first query does. After that first turn, initialQuery is null
  // and the gates behave normally.
  //
  // This is a LOOP-native predicate (await-park.ts owns the singleton) — the
  // loop must NOT learn about `--from`; it only knows a first query is pending.
  const hasSeededFirstQuery = seededFirstQueryPending();

  // ── Auto-mode engagement gate ──
  // PROMPT is the single decision point for whether the loop should skip
  // prompting the user and run autonomously. Two conditions, checked in
  // order, redirect to AWAIT instead of asking for input:
  //
  //   1. Auto mode is already on (e.g. engaged via /auto or a prior autofly
  //      trigger). Just jump to AWAIT — the loop keeps running.
  //
  //   2. Auto mode is off, but one of the autofly triggers is armed AND the
  //      streak of consecutive successful LLM stages exceeds the threshold N.
  //      Triggers: the immutable --debug-autofly CLI flag, OR an active peer
  //      channel (a joined channel with a fresh peer — see hasActiveChannel()).
  //      Having an active channel is equivalent to --debug-autofly: it engages
  //      auto mode now (setAuto(true)) so subsequent PROMPT entries take path 1,
  //      then jumps to AWAIT. ESC gives the user N turns (default 3) before the
  //      streak re-arms and auto re-engages.
  //
  // The threshold lives in the AutoState singleton — agent-repl seeds it once
  // at startup from --autofly=N (falling back to the built-in default), so
  // PROMPT reads a single source of truth instead of re-parsing the CLI arg.
  //
  // If neither condition holds, fall through to normal prompting. Plan/normal
  // mode is untouched by this gate (auto is orthogonal to plan/normal).
  //
  // Both gates are skipped when a seeded first query is pending
  // (hasSeededFirstQuery): the restored query must not be swallowed by auto
  // redirection — see the hoisted predicate above.
  //
  // `willParkInAwait()` (await-park.ts) is the SAME decision asked by the STOP
  // gate's inferred zero-guard check, which arms on it. The two must stay in
  // lockstep: changing either engagement condition here means changing that
  // predicate too, or the gate arms on a superset/subset of the turns that
  // actually park.
  if (autoState.getAuto() && !hasSeededFirstQuery) {
    autoState.setAuto(true); // idempotent re-sync (no-op, keeps onAutoChange calm)
    return AgentState.AWAIT;
  }
  // ── Autofly engagement gate (shared streak gate for both triggers) ──
  // Both --debug-autofly and an active peer channel share the SAME streak >=
  // threshold gate. The streak counts LLM stages WITHIN THE CURRENT TURN
  // (autofly "momentum"): it starts at 0 at PROMPT entry (resetStreak below)
  // and climbs 1 per LLM stage (llm.ts recordLlmSuccess). So this gate, which
  // runs at the NEXT PROMPT entry (end of the just-finished turn), sees the
  // count of LLM stages that turn: a turn with >= threshold (default 3) LLM
  // stages engages auto mode; a turn with fewer does not. The PROMPT-entry
  // reset makes the count strictly per-turn, so prior turns never carry over.
  //
  // ESC flips auto off and resets streak to 0 (auto-state.ts setAuto(false)),
  // so neither trigger re-engages auto until a turn again accumulates >=
  // threshold LLM stages. That window is when the user intervenes — e.g.
  // saying "try again" after a by-design git_commit rejection. Removing the
  // streak gate from either trigger would re-engage auto immediately after
  // ESC and reject the commit again with no breathing room.
  //
  // The comparison is `>=` (not `>`), so with the default threshold 3 the
  // streak needs to reach exactly 3 to engage. The || short-circuits
  // hasActiveChannel() away when isDebugAutofly() is true, so the channel
  // path's side effects (listChannels readdirSync + a writeChannelFile write
  // to persist a discovered peerSessionId) never run on a --debug-autofly-only
  // session. The && short-circuits the whole expression when streak <
  // threshold, so the gate is cheap on the common post-ESC path.
  //
  // This gate covers channels joined BEFORE the loop reached PROMPT. A channel
  // joining MID-PROMPT (after this gate fell through but while ask()/
  // waitForInput() is blocked) is handled by Layer B — the try/catch around
  // getInput() below, which catches a PromptAbortError rejection and returns
  // AWAIT. Layer B engages auto unconditionally because a channel DID just join
  // (the event itself is the signal); the next PROMPT then re-applies this
  // streak gate.
  if (
    (isDebugAutofly() || ctx.peer.hasActiveChannel()) &&
    autoState.getStreak() >= autoState.getAutoflyThreshold() &&
    !hasSeededFirstQuery
  ) {
    autoState.setAuto(true); // engage auto mode so subsequent loops take path 1
    console.log(chalk.gray('auto mode is on.'));
    return AgentState.AWAIT;
  }

  // ── QuestionDock Stage B (docs/question-dock-prototype.md §3.1) ──
  // Pending teammate questions surface at the PROMPT, one at a time, BEFORE
  // the normal input wait — in the TERMINAL. When a webui client is
  // attached, this blocking box is NOT shown: the webui's surface is the
  // dock, which projects the question queue from the question-state
  // snapshot, and the user answers through the dock dialog at any moment.
  // Showing BOTH (the dock + this Stage-B card re-asked through agentIO.ask
  // → the ask serve branch → a blocking card) is the duplicate flow this
  // guard prevents. Serve-without-browser still gets the blocking box (the hub runs
  // but nobody is attached to the dock).
  const questionCenter = getQuestionCenter();
  const webClientAttached = (() => {
    const hub = tryGetServeHub();
    // Optional-call: test stubs and older hub shapes may not expose the
    // member yet; a missing hasWebClient means "no web client known" and
    // keeps the blocking Stage-B flow (the safe default).
    return !!(hub?.isRunning() && hub.hasWebClient?.());
  })();
  if (!webClientAttached) {
    while (questionCenter.count() > 0) {
      const q = questionCenter.peekHead();
      if (!q) break; // raced empty between count() and peek — exit loop
      const total = questionCenter.count();
      console.log(
        chalk.yellow(
          `┌─ question from @${q.sender}${total > 1 ? ` (1 of ${total})` : ''} ${'─'.repeat(
            Math.max(0, 36 - q.sender.length)
          )}┐`
        )
      );
      console.log(chalk.yellow(`│ ${q.query.split('\n').join('\n│ ')}`));
      console.log(chalk.yellow(`└${'─'.repeat(40)}┘`));
      // Special answer footer: the LineEditor whisper rides the editor's own
      // re-render (swallow-proof per the design doc), telling the user that
      // ENTER submits the ANSWER, not a query. agentIO.ask reuses the
      // useAsPrompt mechanics; the whisper is set through the question text
      // itself below — ask() prints it above the prompt.
      const answer = await agentIO.ask(`${q.query}`, {
        useAsPrompt: true,
        onEsc: '',
        forceTerminal: true,
        questionId: q.id
      });
      // ESC (empty answer via onEsc '') breaks to the normal prompt, leaving
      // the question queued — the user can come back (or answer at COLLECT).
      if (answer === '') {
        console.log(chalk.gray('(question kept in queue — it will be asked again)'));
        break;
      }
      questionCenter.resolve(q.id, answer);
      console.log(chalk.green(`✓ answer sent to @${q.sender}`));
      // Journal the Q&A as existing record kinds: the question row rode the
      // DisplayNote path when it was enqueued (team.ts brief 'question');
      // the answer journals as a plain 'user' record via triologue.user so
      // /history renders the right-side bubble.
      triologue.user(`[answer to @${q.sender}] ${q.query}\n→ ${answer}`);
      turn.lastUserQuery = `answer to ${q.sender}'s question`;
    }
  }

  // ── Per-turn streak reset ──
  // The autofly streak counts LLM stages WITHIN THE CURRENT TURN. Reset it to
  // 0 at the start of every turn (every PROMPT entry that falls through the
  // auto/autofly gates above) so prior turns never carry over. This subsumes
  // the old fresh-input resetStreak() (which only covered the Priority-3
  // input-provider path and missed the slash-query and initial-query paths):
  // resetting here covers all turn-start paths uniformly. The two early
  // returns above (auto already on; autofly gate engaged) intentionally skip
  // this reset — in the auto-on case the streak is irrelevant (the loop is
  // already autonomous), and in the gate-engaged case setAuto(true) just
  // happened, which itself resets the streak.
  autoState.resetStreak();

  // Reset brief nudge when entering PROMPT state (start of new turn)
  turn.nextBriefNudge = 5;

  let query: string | null;

  // Steering-delivery provenance for the query this turn will journal: true
  // when the input wait was resolved by steering notes being DELIVERED rather
  // than by a freshly typed query, and when those notes' own `'steer'` rows are
  // durable (only then may the delivery row drop its display copy, since the
  // submission row is the surviving bubble).
  //
  // Declared at TURN scope because it is consumed post-loop at the
  // triologue.user() call — NOT inside the Priority-3 input block where it is
  // assigned. Both are assigned unconditionally on every getInput return: the
  // input loop has a `continue` (multiline reload), so a conditional assignment
  // would survive it and mark a genuinely typed second query as a delivery,
  // suppressing its bubble.
  let p0Delivered = false;
  let p0DeliveryJournaled = false;

  // Serve-mode flag, hoisted to function scope so both the Priority 3 input
  // loop (multi-line editor guard) and the downstream steering/file/user-log
  // logic can reference it without a redundant accessor call. LAZY: may be
  // null on a plain terminal boot — every use below is guarded with `?.`.
  const hub = tryGetServeHub();

  // Priority 1: pending slash query (from /load)
  if (env.pendingSlashQuery !== null) {
    query = env.pendingSlashQuery;
    env.pendingSlashQuery = null;
    console.log(chalk.gray(`Loaded query: ${query.slice(0, 50)}${query.length > 50 ? '...' : ''}`));
  }
  // Priority 2: restored session initial query (first turn only)
  else if (seededFirstQueryPending()) {
    query = takeInitialQuery()!;
    console.log(chalk.gray(`Restored query: ${query.slice(0, 50)}${query.length > 50 ? '...' : ''}`));
  }
  // Priority 3: ask the input provider (with optional pre-fill from editor reload)
  else {
    let p0Input: string | null = null;

    while (true) {
      // Layer B — catch a peer channel joining MID-PROMPT (after the Layer A
      // gate above was checked but while ask()/waitForInput() is blocked here).
      // The channel-join event rejects the blocked Promise with a
      // PromptAbortError (terminal via AgentIO.abortAsk, serve via
      // ServeHub.rejectInput); that rejection propagates as a thrown exception
      // through UserInputProvider.getInput() / WebInputProvider.getInput() to
      // here. We catch it and redirect to AWAIT — the channel is now active, so
      // the next PROMPT entry takes the Layer A hasActiveChannel() path. Any
      // other thrown error is a genuine failure: re-throw so it surfaces.
      try {
        p0Input = await inputProvider.getInput(p0Input ?? undefined);
      } catch (e) {
        if (e instanceof PromptAbortError) {
          autoState.setAuto(true); // engage auto; channel is active now
          return AgentState.AWAIT;
        }
        throw e;
      }

      // Steering-delivery provenance: read-and-CLEAR as the very first
      // statement after the wait resolves, before the exit-list/multiline
      // returns below can drop it — takeDelivered consumes on read, so a later
      // read would find nothing and the duplicate would return silently. Both
      // flags are assigned UNCONDITIONALLY: the loop may `continue`, and a stale
      // `true` would suppress a genuinely typed next query's bubble.
      p0Delivered = false;
      p0DeliveryJournaled = false;
      const steeringMarks = env.steering.takeDelivered();
      // Recognise a delivery only when the text the bridge handed over is
      // exactly what arrived: the synthesis below can rewrite `query`, and a
      // rewritten query must not be mistaken for a typed one later.
      if (steeringMarks.delivered > 0 && steeringMarks.text === p0Input) {
        p0Delivered = true;
        // Fail-open: suppress the delivery's bubble only when EVERY delivered
        // note's submission row is durable. A partial journal write leaves this
        // false, so the delivery row keeps rendering and the text cannot vanish.
        p0DeliveryJournaled = steeringMarks.journaled === steeringMarks.delivered;
      }
      // The decision above is the ONLY thing standing between a steering
      // delivery and a duplicated bubble, and it used to be silent: a report
      // could not tell "it never delivered" from "it delivered but a journal
      // write was partial". Both inputs and the resulting suppression are
      // recorded here, at the instant they are final.
      if (steeringMarks.delivered > 0) {
        agentIO.verbose(
          'steer',
          `Delivery provenance: delivered=${steeringMarks.delivered} journaled=${
            steeringMarks.journaled
          } textMatch=${steeringMarks.text === p0Input} ⇒ suppressBubble=${p0Delivered && p0DeliveryJournaled}`
        );
      }

      // null = autonomous skip or EOF → proceed without user message
      if (p0Input === null) {
        console.log(chalk.gray('(autonomous iteration)'));
        env.ctx.core.resetConfusionIndex();
        env.crossroadOccurred = false; // clear stale cooldown at turn start
        // Reset sequence boundary and per-turn hook state for the autonomous
        // path too. markPromptBoundary() and resetTurn() are called on the
        // real-user-query path (below), but this autonomous null-skip early
        // return bypassed them — so in daemon/--auto mode, turn.* hook
        // conditions accumulated across all iterations (never cleared) and
        // the per-turn stop+block/replace hook dedup cap never refreshed
        // (stopDisturbance is only cleared by resetTurn()). Calling them here
        // keeps both COLLECT-bound paths consistent.
        env.sequence.markPromptBoundary();
        env.hookExecutor.resetTurn();
        return AgentState.COLLECT;
      }

      // Exit commands (only handled when not pre-filled — i.e., first iteration)
      if (['q', 'exit', 'quit', ''].includes(p0Input.trim().toLowerCase())) {
        return null; // signal machine exit
      }

      // Multi-line input: trailing backslash or Chinese enumeration comma opens editor.
      // Never triggered in serve/webui mode — the terminal-based editor makes no
      // sense there; webui queries are always single-line submissions.
      const isMultiline =
        !hub?.isRunning() && (p0Input.endsWith('、') || (p0Input.endsWith('\\') && p0Input.trim() !== '\\'));
      if (isMultiline) {
        const result = await openMultilineEditor(p0Input.slice(0, -1));
        if (result.action === 'submit' && !result.content) {
          console.log(chalk.gray('Multi-line input cancelled.'));
          return AgentState.PROMPT;
        }
        if (result.action === 'reload') {
          // Reload: loop back to p0 with content pre-filled on the input line.
          // Clear stale wrap-up state so it doesn't bleed into the next p0 prompt.
          clearWrapUp();
          p0Input = result.content;
          continue;
        }
        // Submit: use the editor content
        p0Input = result.content;
      }

      query = p0Input;
      break;
    }

    // Fresh user input just arrived (normal query, slash typed at the prompt,
    // or a bang command). The autofly streak was already reset to 0 at the top
    // of this PROMPT entry (the per-turn reset, which covers all turn-start
    // paths uniformly), so no reset is needed here. The restored
    // pendingSlashQuery / initialQuery paths above and this input-provider
    // path all share that single reset. The autonomous null-skip path returns
    // early above (also after the per-turn reset).
  }

  // Bang commands: execute via hand_over tool
  if (query.trim().startsWith('!')) {
    // An empty command (user typed just "!") means "open an interactive
    // shell with no initial command". Pass the empty string through rather
    // than coercing to undefined — hand_over distinguishes "" (open a plain
    // shell) from a real command, and `undefined` would be stringified into
    // the literal text "undefined" typed into the pane.
    const command = query.trim().slice(1).trim();
    // `!` commands run at PROMPT, before the LLM turn: there is no ESC turn
    // controller to borrow, so hand the tool the process-wide token. hand_over
    // blocks on a human at the terminal and must not be aborted by anything
    // but process shutdown.
    const result = await loader.execute(
      'hand_over',
      env.ctx,
      {
        command,
        intent: `RUN USER TO execute interactive command from user`
      },
      getProcessSignal()
    );
    triologue.note(
      'REMINDER',
      `The user ran an interactive command in the handed-over terminal (${command || 'plain shell'}). Captured output:\n\n${result}`
    );
    env.ctx.core.resetConfusionIndex();
    env.crossroadOccurred = false; // clear stale cooldown at turn start
    return AgentState.PROMPT;
  }

  // Slash command routing
  if (query.trim().startsWith('/')) {
    setSlashQuery(query.trim());
    return AgentState.SLASH;
  }

  // Quick-return ESC: Handle wrap-up timing logic
  // The wrap-up turn is already in the triologue (from beginWrapUp + finishWrapUp).
  // We just need to commit or rollback based on timing.
  //
  // IMPORTANT: this MUST run BEFORE the steering/file-drain block below.
  // During the interrupted run the file uploads / steering notes were drained
  // into the triologue as a [REMINDER] note that got COMBINED into the
  // [WRAP_UP] user message (triologue.note() merges into the last user message).
  // If the wrap-up then rolls back (e.g. the wrap-up LLM returned empty or did
  // not complete before this PROMPT), rollbackWrapUp() truncates the whole
  // merged message — silently dropping the uploaded-file reminder the model
  // needed to see. Resolving the wrap-up FIRST means any reminder injected
  // afterwards lands past the rollback point and survives.
  if (triologue.hasActiveWrapUp()) {
    const action = evaluateWrapUp();
    if (action === 'commit') {
      triologue.commitWrapUp(); // keep user_wrap + agent_wrap permanently
    } else {
      triologue.rollbackWrapUp(); // remove user_wrap (and agent_wrap if present)
    }
  }

  clearWrapUp();

  // Steering synthesis (webui-originated): if the user queued steering notes
  // during the previous (now-interrupted) run, synthesize them with the fresh
  // query via forkChat. This preserves informational value while dropping
  // stale actionable direction. Only applies when the query came from the
  // input provider (not slash/initial-query), since those paths represent
  // restored/automated state, not a fresh post-interrupt submission. At this
  // point query is guaranteed non-null (the input-provider loop sets it only
  // after the null-check, and the slash/initial paths set non-null), so we
  // narrow with a const binding for type safety inside the closure.
  // Peek/drain go through the loop-homed manager (plan §6 — hub steering
  // methods would side-effect-instantiate a hub in non-serve runs, Δ3). The
  // old hub.isRunning() outer gate is dropped for the SAME reason as
  // collect.ts 2c: an empty manager is a natural no-op. The drain is reported
  // to the WebUI by the manager's onChange observer, so this state never
  // broadcasts steering itself.
  if (query !== null) {
    const staleNotes = env.steering.drainNotes().map((note) => note.text);
    if (staleNotes.length > 0) {
      // The drain already emitted its (now empty) snapshot before the await,
      // so the UI clears for exactly this drained set. Notes arriving during
      // the await remain queued and visible for later.
      const freshQuery: string = query;
      const fullMessages = [...triologue.getMessages()];
      const tools = loader.getToolsForScope(env.scope);
      const synthesized = await env.ctx.core.escAware(
        async (ac) => synthesizeWithSteering(fullMessages, tools, freshQuery, staleNotes, ac.signal),
        () => freshQuery
      );
      query = synthesized;
      // The snapshot was drained before awaiting synthesis, so it cannot be
      // stranded by late queue writes. Newly arrived notes remain queued.
      agentIO.verbose('steer', `Synthesized ${staleNotes.length} stale steering note(s) into fresh query`);
    }

    // Drain uploaded files (webui-only): if files were queued during the
    // interrupted run, save them now so the LLM can see them in the next turn.
    // Unlike steering notes, file uploads don't need synthesis — they are
    // informational resources to be saved and noted.
    const staleFiles = hub?.drainFileUploads() ?? [];
    if (staleFiles.length > 0) {
      const uploadDir = path.join(process.cwd(), '.mycc', 'uploaded');
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      const fileInfos: string[] = [];
      for (const file of staleFiles) {
        const safeName = `${Date.now()}_${file.filename}`;
        const filePath = path.join(uploadDir, safeName);
        fs.writeFileSync(filePath, Buffer.from(file.data, 'base64'));
        const relPath = path.relative(process.cwd(), filePath);
        fileInfos.push(
          `- ${file.filename} → ${relPath} (${file.mimeType})${file.text ? `\n  Text: "${file.text.slice(0, 200)}${file.text.length > 200 ? '...' : ''}"` : ''}`
        );
      }
      triologue.note('REMINDER', `Previously uploaded file(s) (from interrupted run):\n${fileInfos.join('\n')}`);
      agentIO.verbose('serve', `Saved ${staleFiles.length} stale uploaded file(s) at PROMPT`);
    }
  }

  // Add user message to triologue. This IS the journal write for a prompt
  // query: user() emits the 'user' journal record (plain query: a marked
  // 'new' piece) that /history renders as the right-side user bubble, so no
  // side file is needed and the query survives a page refresh even in
  // terminal mode.
  // `steerDelivery` is set only when the query WAS a steering delivery whose
  // notes all have a durable submission row: that row already is this
  // utterance's bubble, so the journal record for the query itself carries the
  // display marker and the serve projection skips it. The query still enters
  // the livelog as a normal user message — the model must see it either way.
  triologue.user(query, { steerDelivery: p0Delivered && p0DeliveryJournaled });
  turn.lastUserQuery = query;
  env.ctx.core.resetConfusionIndex();
  env.crossroadOccurred = false; // clear stale cooldown at turn start

  // Reset sequence to current turn (hooks only see events since last user query)
  env.sequence.markPromptBoundary();
  // Reset per-turn hook state (stop+block/replace hooks may act once per turn)
  env.hookExecutor.resetTurn();

  // Capture first query as bookmark title. resolveHeadlessFirstQuery unifies
  // the two capture cases into one session-layer call: a plain empty
  // first_query (normal interactive start) is written directly, and a
  // HEADLESS_FIRST_QUERY_MARKER (--auto started idle, the user pressed ESC
  // to leave auto mode, and typed the first real query) is replaced with
  // the real query — same archive outcome either way.
  //
  // SKIPPED for the SEEDED standby turn (--from in a headless launch): the
  // seeded query is BOOTSTRAP phrasing ('summarize the previous session,
  // then stand by'), not this session's genuine first instruction. Writing
  // it would consume the on-disk marker and bake boilerplate into the
  // archive's title, hiding the session's real purpose. We deliberately
  // LEAVE the marker so a genuine later wake event (mail / peer / cron /
  // steering note — resolved in collect.ts step 2d) claims the slot
  // instead. bookmarkCaptured stays false so THAT later real query is
  // still captured. A genuine interactive first query (hasSeededFirstQuery
  // false) is unaffected.
  if (!bookmarkCaptured && !hasSeededFirstQuery) {
    if (resolveHeadlessFirstQuery(sessionFilePath, query)) {
      bookmarkCaptured = true;
    }
  }

  // Keyword extraction has moved to the COLLECT state, where it composes
  // a composite of X (last brief) + Y (this query or steering note) + Z
  // (hint round focus_on). See docs/misc/plan-composite-keyword-extraction.md.

  return AgentState.COLLECT;
}
