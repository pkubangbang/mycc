/**
 * state-machine.ts - Agent state machine types and runner
 *
 * Replaces the imperative while(true) in agent-loop.ts with
 * isolated state handlers connected by explicit transitions.
 *
 *        ┌────────────────────────────────────────┐
 *        │                                        │
 *   ┌─── PROMPT ◄────────────────────┐           │
 *   │    │   ▲                       │           │
 *   │    ▼   │                       │           │
 *   │  SLASH─┘                       │           │
 *   │                                │           │
 *   │    ▼                           │           │
 *   │  COLLECT ◄─────── TOOL ─────┐ │           │
 *   │    │              ▲         │ │           │
 *   │    ▼              │         │ │           │
 *   │  LLM ────► HOOK ──┘       STOP ──────────┘
 *   │                │              │
 *   │          has calls        no calls
 *   └── (pendingSlashQuery set by SLASH)
 */

import type { AgentContext, ToolScope } from '../types.js';
import type { ToolCall } from '../types.js';
import type { Triologue } from './triologue.js';
import type { ConditionRegistry } from '../hook/conditions.js';
import type { Sequence } from '../hook/sequence.js';
import type { HookExecutor, AugmentedToolCall, ProcessToolCallsResult } from '../hook/hook-executor.js';
import type { InputProvider } from './input-provider.js';
import type { RequestEmbeddingTracker } from './request-embedding.js';
import { displayLetterBox } from '../utils/letter-box.js';
import { loopEvents } from './loop-events.js';
import { agentIO } from './agent-io.js';
import { skillSuggester } from './states/collect-skill.js';
import { hintRound } from './hint-round.js';

// ============================================================================
// States
// ============================================================================

export enum AgentState {
  PROMPT = 'prompt',
  SLASH = 'slash',
  COLLECT = 'collect',
  LLM = 'llm',
  HOOK = 'hook',
  TOOL = 'tool',
  STOP = 'stop',
  AWAIT = 'await'
}

// ============================================================================
// Data Tiers
// ============================================================================

/** Machine lifetime — constructed once, never reset. Mutable fields are request-scoped (set+clear atomically). */
export interface MachineEnv {
  triologue: Triologue;
  ctx: AgentContext;
  scope: ToolScope;
  conditions: ConditionRegistry;
  sequence: Sequence;
  hookExecutor: HookExecutor;
  inputProvider: InputProvider;
  /** Session file path for bookmark capture */
  sessionFilePath: string;
  /**
   * Set by SLASH handler when a command (e.g., /load) produces a query.
   * Consumed and cleared by PROMPT handler on next entry.
   */
  pendingSlashQuery: string | null;
  /** Tracks whether the previous LLM pass had a crossroad (for consecutive detection) */
  crossroadOccurred: boolean;
  /** Semantic duplication tracker for embedding-based confusion scoring */
  requestEmbeddingTracker: RequestEmbeddingTracker;
  /** Countdown to the next worktree cleanup nudge (0 = no worktrees present) */
  nextWtNudge: number;
}

/** Turn lifetime — fresh when entering PROMPT from STOP/startup, persists across COLLECT→LLM→HOOK iterations */
export interface TurnVars {
  isFirstRound: boolean;
  nextTodoNudge: number;
  lastTodoState: string;
  nextBriefNudge: number;
  /** User's last real query, preserved across compaction */
  lastUserQuery: string;
  /** Last brief message (brief source) — agent's self-reported focus, set in TOOL state */
  lastBriefMessage: string;
  /** Last hint round focus_on (hint source) — recovery guidance, captured in COLLECT */
  lastHintFocus: string;
  /**
   * Files read via `read_file` during the PREVIOUS LLM round of this turn.
   * Written by TOOL, consumed and cleared by COLLECT, which uses them as the
   * query source for the pitfall-wiki injection. Scoped to one reasoning round
   * (not the whole user turn) so a batch of files is never re-injected on every
   * later round; `read_file` (not bash cat) is what lands here.
   */
  lastReadFiles?: string[];
  /**
   * Consecutive transient COLLECT errors within the current turn (circuit
   * breaker). When a transient error (e.g. a TLS handshake timeout during
   * hint-round generation) aborts the in-flight turn, handleCollect retries
   * by returning COLLECT (instead of abandoning the turn to PROMPT→AWAIT,
   * which blocks the daemon indefinitely). This counter caps those retries
   * so a truly-down endpoint cannot spin COLLECT→error→COLLECT forever.
   * Reset to 0 on any successful COLLECT pass (return LLM/compact). Lives on
   * TurnVars so the PROMPT/AWAIT turn boundary naturally clears it.
   */
  collectTransientRetries: number;
  /**
   * Consecutive STOP-guard holds per todo id, within the current turn.
   *
   * Lives on TurnVars because a hold does NOT end the turn (STOP→COLLECT skips
   * `markTurnBoundary()`), so nothing that normally clears state runs. It lets
   * the hold note escalate from the second hold onward (naming the count and
   * the release call) instead of repeating the identical message. There is NO
   * hard cap — a residual spin is possible if the evaluator never accepts the
   * evidence; that risk is documented in docs/loop/pinned-todo-prevent-stop.md.
   */
  preventStopHolds?: Record<number, number>;

  /**
   * Ids whose most recent hold was a STALL (a backward-ask with the goal
   * unmet), as opposed to a plain goal-unmet hold. Lives alongside
   * `preventStopHolds` so the hint round can tag WHY the turn keeps
   * continuing (act-on-assumption vs satisfy-the-guard) instead of inventing
   * a generic blocker. Set/cleared by stop.ts on each hold.
   */
  preventStopStalls?: Record<number, true>;

  /**
   * VERIFIED ENDING: consecutive general (zero-guards) holds within the
   * current turn. Same lifecycle as `preventStopHolds` (compaction-proof —
   * TurnVars is never summarized) — drives the [PARTIAL RESULT] note's
   * escalation wording from the 2nd hold onward. There is deliberately NO
   * cap: the count exists so the user can SEE the hold, not so the machine
   * can stop it (the value hierarchy — visibility over silent release).
   */
  verifiedEndingHolds?: number;

  /**
   * VERIFIED ENDING: the evaluator's one-sentence reason from the LAST
   * general hold. Compaction-exempt (TurnVars survives summarization), so
   * the next hold note can name what the previous attempt failed on instead
   * of letting the loop retry forgotten failures. Cleared when the turn ends.
   */
  verifiedEndingLastReason?: string;
}

/** Pass lifetime — fresh at every COLLECT entry, flows LLM→HOOK→{TOOL|STOP} */
export interface ChatData {
  abortController: AbortController | null;
  rawToolCalls: ToolCall[];
  /** Text content from the LLM assistant message */
  assistantContent: string;
  /** Reasoning content from thinking mode (must be echoed back for DeepSeek) */
  assistantReasoningContent?: string;
  augmentedCalls: AugmentedToolCall[];
  hookResult: ProcessToolCallsResult | null;
  /** If crossroad was triggered, the best continuation text (injected in hook.ts) */
  crossroadContinuation?: string;
  /** If crossroad was triggered, the candidate continuations (generation order)
   *  and the selected index — carried here so hook.ts can render the
   *  best-of-three brief BETWEEN the prefix and the outcome (the intended
   *  3-part order). Not persisted; cleared alongside crossroadContinuation. */
  crossroadCandidates?: string[];
  crossroadSelectedIndex?: number;
  /** If crossroad was triggered, the turning segment the detector identified
   *  (turning word + its trailing separator). Rendered by hook.ts between the
   *  prefix and the outcome so the join is visible instead of a bare space.
   *  Cleared alongside crossroadContinuation. */
  crossroadCutpoint?: string;
  /** Original text that followed the cutpoint — the direction the selected
   *  continuation replaced. Kept for display/replay only. */
  crossroadOriginal?: string;
  /** If crossroad was triggered, the path to the crossroad record JSON file
   *  (written to the session dir by llm.ts, injected into the brief tool result
   *  by hook.ts so the LLM knows where the full decision record lives). */
  crossroadFilePath?: string;
  /**
   * Set by HOOK when a hook requests compaction (e.g. compact-on-intent-trap).
   * Consumed and cleared by the LLM stage, which performs the compact there
   * (where tools are available for a cache-friendly forkChat) rather than
   * inside the HOOK state. Deferring avoids compacting mid-tool-execution
   * where the tool list is not in scope.
   */
  deferredCompact: boolean;
  /**
   * Set when HOOK delivered the round's deferred hook messages as REMINDER
   * notes. A no-call round that carried hook feedback must loop back to
   * COLLECT once instead of ending the turn, so the LLM can respond to it.
   * Pass-scoped: reset with every ChatData rebuild.
   */
  hookFeedbackDelivered?: boolean;
}

// ============================================================================
// Handler Type
// ============================================================================

/** Returns the next state, or null to signal machine exit */
export type HandlerResult = AgentState | null;

export type StateHandler = (env: MachineEnv, turn: TurnVars, chat: ChatData) => Promise<HandlerResult>;

// ============================================================================
// Runner
// ============================================================================

export class AgentStateMachine {
  private env: MachineEnv;
  private handlers: Record<AgentState, StateHandler>;
  /** The live TurnVars instance, or null before run() starts. Read by the
   *  double-Ctrl+L fresh-session callback (agent-repl) so it can invalidate
   *  stale turn composite sources — a clear has no state transition, so the
   *  turn-boundary guard does not run. */
  private currentTurn: TurnVars | null = null;

  constructor(
    triologue: Triologue,
    ctx: AgentContext,
    scope: ToolScope,
    conditions: ConditionRegistry,
    sequence: Sequence,
    hookExecutor: HookExecutor,
    inputProvider: InputProvider,
    sessionFilePath: string,
    handlers: Record<AgentState, StateHandler>,
    requestEmbeddingTracker: RequestEmbeddingTracker
  ) {
    this.env = {
      triologue,
      ctx,
      scope,
      conditions,
      sequence,
      hookExecutor,
      inputProvider,
      sessionFilePath,
      pendingSlashQuery: null,
      crossroadOccurred: false,
      requestEmbeddingTracker,
      nextWtNudge: 0
    };
    // Bind the hint-round singleton to the live env for the main process.
    // Children never run a hint round (they mail the lead), so they stay
    // unbound — HintRound.run() then returns 'continue' via its null guard.
    if (scope === 'main') {
      hintRound.init(this.env);
    } else {
      hintRound.reset();
    }
    this.handlers = handlers;
  }

  /**
   * The live TurnVars instance, or null before run() has started.
   *
   * Exposed so an out-of-band "start fresh" event (double-Ctrl+L in
   * agent-repl.ts) can invalidate the current turn's composite sources. Such
   * a clear runs with NO state transition, so the turn-boundary guard in
   * run() never fires for it — the caller needs a handle to the live turn to
   * reset it explicitly and keep skill discovery from re-firing on stale
   * context (PR #22 review, P1).
   */
  getTurn(): TurnVars | null {
    return this.currentTurn;
  }

  /**
   * Run the state machine loop.
   *
   * Conversational turns: PROMPT → ... → STOP → PROMPT (reset TurnVars)
   * Pipeline passes:      COLLECT → LLM → HOOK → {TOOL → COLLECT | STOP}
   * Slash:                PROMPT → SLASH → PROMPT (no TurnVars reset)
   *
   * Returns when the PROMPT handler returns null (user exit).
   * Errors propagate to the caller.
   */
  async run(): Promise<void> {
    let turn: TurnVars = {
      isFirstRound: true,
      nextTodoNudge: 3,
      lastTodoState: '',
      nextBriefNudge: 5,
      lastUserQuery: '',
      lastBriefMessage: '',
      lastHintFocus: '',
      lastReadFiles: [],
      collectTransientRetries: 0
    };
    this.currentTurn = turn;
    skillSuggester.reset();
    let chat: ChatData = {
      abortController: null,
      rawToolCalls: [],
      assistantContent: '',
      augmentedCalls: [],
      hookResult: null,
      deferredCompact: false
    };
    // Initial state is always PROMPT. PROMPT is the single decision point for
    // whether to run autonomously: it redirects to AWAIT when auto mode is on
    // (e.g. started via --auto, which calls autoState.setAuto(true)) or when
    // the --debug-autofly autofly trigger fires. Starting at PROMPT (instead
    // of branching on getAuto() here) keeps the engagement policy in one
    // place and avoids duplicating the AWAIT-vs-PROMPT choice at startup.
    let state: AgentState = AgentState.PROMPT;
    let prevState: AgentState | null = null;

    while (true) {
      // ── Lifetime boundaries ──
      // PROMPT = new conversational turn — but only when coming from STOP or startup.
      // When coming from SLASH we preserve TurnVars (same turn, slash was a side trip).
      // AWAIT is also a turn boundary in auto mode: each autonomous cycle starts a
      // fresh turn (fresh nudges, lastUserQuery cleared). AWAIT never follows SLASH.
      if ((state === AgentState.PROMPT || state === AgentState.AWAIT) && prevState !== AgentState.SLASH) {
        turn = {
          isFirstRound: true,
          nextTodoNudge: 3,
          lastTodoState: '',
          nextBriefNudge: 5,
          lastUserQuery: '',
          lastBriefMessage: '',
          lastHintFocus: '',
          lastReadFiles: [],
          collectTransientRetries: 0
        };
        this.currentTurn = turn;
        // Reset the skill-discovery singleton's throttle state at the turn
        // boundary — the same lifecycle point where lastSkillY /
        // skill-discovery state is not re-initialized on TurnVars.
        skillSuggester.reset();
        // The crossroad cooldown is a PER-TURN fact: it exists to give the LLM
        // one clear pass after a resolution, inside the turn that resolved it.
        // It is cleared HERE rather than at each PROMPT entry because PROMPT is
        // not the only way into a turn — AWAIT is a turn boundary too, and the
        // input paths in prompt.ts return AWAIT before their own resets, so a
        // flag armed in turn N could arrive armed in turn N+1 (auto mode would
        // then silently skip detection on its first pass). This block is the one
        // place every PROMPT/AWAIT entry passes through.
        this.env.crossroadOccurred = false;
        // deferredCompact belongs to the previous pass/turn. It survives
        // COLLECT resets only until its LLM consumer runs, never across turns.
        chat.deferredCompact = false;
      }
      // COLLECT = fresh pipeline pass — always reset. Preserve
      // `deferredCompact`: HOOK sets it (e.g. compact-on-intent-trap) and
      // returns COLLECT so the LLM stage can run the compact where the tool
      // list is in scope. Resetting it to false here wipes the request before
      // the LLM stage ever sees it, leaving the deferred-compact branch dead.
      if (state === AgentState.COLLECT) {
        chat = {
          abortController: null,
          rawToolCalls: [],
          assistantContent: '',
          augmentedCalls: [],
          hookResult: null,
          deferredCompact: chat.deferredCompact
        };
      }

      // ── Execute ──
      const handler: StateHandler = this.handlers[state];
      const result: HandlerResult = await handler(this.env, turn, chat);

      // null = exit signal (from PROMPT handler)
      if (result === null) return;

      // Observability: emit state transition (silent when no listeners)
      loopEvents.emit('state_transition', { from: state, to: result });
      // AWAIT is otherwise invisible: "waiting for an event" and "hung" look
      // identical to the user. Give the wait a one-line trace (verbose-only —
      // `verbose()` is a no-op unless the session is verbose).
      if (result === AgentState.AWAIT) {
        agentIO.verbose('loop', `waiting in AWAIT (from ${state})`);
      }

      prevState = state;
      state = result;
    }
  }
}

// ============================================================================
// Helpers
// ============================================================================

/** Display the final assistant response in a letter-style box */
export function presentResult(triologue: Triologue): void {
  const lastMsg = triologue.getMessagesRaw().at(-1);
  if (lastMsg?.content) {
    displayLetterBox(lastMsg.content);
  }
}
