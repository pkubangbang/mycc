/**
 * loop-events.ts - LoopEventEmitter singleton
 *
 * A lightweight event emitter for agent-loop observability.
 *
 * CRITICAL design goal: **zero production overhead when no listeners are
 * attached**.  `emit()` performs a single Map lookup and returns immediately
 * if no listeners exist for the event — no array allocation, no trace push,
 * no console output.  In production (no test harness running) the emitter is
 * effectively a no-op.
 *
 * In tests, `captureLoopEvents()` explicitly enables trace retention. Ordinary
 * production listeners (such as the WebUI state mirror) receive events without
 * causing the internal trace array to grow without bound.
 */

// ============================================================================
// Event Types
// ============================================================================

import type { HintAbortCause } from './hint-round.js';

export const LOOP_EVENT_TYPES = [
  'state_transition',
  'llm_call',
  'llm_empty',
  'tool_executed',
  'tool_error',
  'hook_result',
  'compact_triggered',
  'confusion_score',
  'triologue_event',
  'esc_interrupt',
  'brief_message',
  'serve_state',
  'crossroad_skipped',
  'crossroad_fired',
  'crossroad_merged',
  'hint_round'
] as const;

export type LoopEventType = (typeof LOOP_EVENT_TYPES)[number];

// ============================================================================
// Trace Entry
// ============================================================================

export interface TraceEntry<P = unknown> {
  event: LoopEventType;
  payload: P;
  timestamp: number;
}

// ============================================================================
// Payload Types
// ============================================================================

export interface StateTransitionPayload {
  from: string;
  to: string;
}

export interface LlmCallPayload {
  model?: string;
  toolCount: number;
}

export interface LlmEmptyPayload {
  retry: number;
  maxRetries: number;
}

export interface ToolExecutedPayload {
  tool: string;
  outputLength: number;
}

export interface ToolErrorPayload {
  tool: string;
  error: string;
  kind: 'result_too_large' | 'generic';
}

export interface HookResultPayload {
  blocked: boolean;
  compactRequested: boolean;
}

export interface CompactTriggeredPayload {
  reason: 'proactive' | 'deferred';
}

export interface ConfusionScorePayload {
  score: number;
}

export interface TriologueEventPayload {
  kind: 'compact' | 'misorder' | 'tool_misalign';
  detail: string;
}

export interface EscInterruptPayload {
  state: string;
}

export interface BriefMessagePayload {
  message: string;
  confidence: number;
}

/**
 * WebUI serve lifecycle flip — RETIRED as a signal.
 *
 * The flip now travels through the plain boolean holder at the bottom of this
 * file (setWebUiUp/isWebUiUp), which the loop/context layer reads directly. It
 * is deliberately NOT an event: routing it through this emitter required every
 * reader to reach a Core instance that owned the flag, and Core to consult the
 * serve layer — the coupling the holder removes (see the
 * `Reading ServeHub state pulls express/vite/ws…` pitfall).
 *
 * The type entry is kept so the event-type list (and the test harness that
 * subscribes to every type via captureLoopEvents) stays stable; nothing emits
 * it anymore.
 */
export interface ServeStatePayload {
  running: boolean;
}

/**
 * A crossroad resolution was NOT applied, and why. Every reason is a distinct
 * fact the field needs to see: "the detector never flagged anything" is silent,
 * but "it did and we chose not to use it" must not be.
 */
export interface CrossroadSkippedPayload {
  reason: 'cooldown' | 'esc' | 'compact' | 'cut_refused' | 'generation_failed';
}

/** A crossroad resolution was applied: which unit was replaced and by which draft. */
export interface CrossroadFiredPayload {
  cutStart: number;
  cutEnd: number;
  drafted: number;
  selectedIndex: number;
}

/** The resolved crossroad was merged into the conversation (the merge happened). */
export interface CrossroadMergedPayload {
  cutStart: number;
  cutEnd: number;
}

/**
 * One hint round's verdict, emitted on EVERY exit — including the silent gate.
 *
 * The gate closes most of the time and says nothing, which made "why was there
 * no hint this round?" unanswerable after the fact. `gateOpen: false` carries
 * the two inputs that decided it, so the two causes stay distinguishable
 * (`confusionIndex < 10` vs `messageCount < 6`); a fired round carries the
 * attempt count and what it produced.
 */
export interface HintRoundPayload {
  /** true when the gate let the round run. */
  gateOpen: boolean;
  confusionIndex: number;
  messageCount: number;
  /** `skipped` = gate closed; `injected` = a note is coming; `failed` = every attempt was rejected; `aborted` = ESC won. */
  outcome: 'skipped' | 'injected' | 'failed' | 'aborted';
  /** LLM attempts spent (0 when the gate never opened). */
  attempts: number;
  focusOn: string;
  /** Chars in the analysis user prompt (0 when the gate never opened). Lets a trace see the hint round's context size actually shrink. */
  promptChars: number;
  /**
   * Wall-clock milliseconds `run()` held its caller, from entry to verdict.
   *
   * This is the field that answers "is the hint round the bottleneck?" from a
   * trace instead of from inference: set against the turn it delayed, it shows
   * the round's real cost, and a regression (a slower hint model, a wedged wiki
   * pre-filter) becomes visible in the very next `-v` run. It is a TOTAL, so
   * `durationMs / attempts` is the per-attempt mean; do not read it as a
   * per-attempt cost. 0 when the gate closed before any work.
   */
  durationMs: number;
  /**
   * The model the analysis ran on (`getHintModel()`).
   *
   * NOT "empty when no call was made": the model is resolved once at the start
   * of `run()` and carried on every exit, so a gate-closed or ESC-aborted round
   * still names it. Only an env without a resolvable hint model yields ''.
   */
  model: string;
  /** Present only on `aborted`: which of the three stops fired. */
  abortCause?: HintAbortCause;
}

export type LoopEventPayload =
  | StateTransitionPayload
  | LlmCallPayload
  | LlmEmptyPayload
  | ToolExecutedPayload
  | ToolErrorPayload
  | HookResultPayload
  | CompactTriggeredPayload
  | ConfusionScorePayload
  | TriologueEventPayload
  | EscInterruptPayload
  | BriefMessagePayload
  | ServeStatePayload
  | CrossroadSkippedPayload
  | CrossroadFiredPayload
  | CrossroadMergedPayload
  | HintRoundPayload;

// ============================================================================
// Callback Type
// ============================================================================

export type LoopEventCallback = (payload: unknown, entry: TraceEntry) => void;

// ============================================================================
// LoopEventEmitter
// ============================================================================

class LoopEventEmitter {
  private listeners: Map<LoopEventType, Set<LoopEventCallback>> = new Map();
  private trace: TraceEntry[] = [];
  private traceEnabled = false;

  /** Enable trace retention explicitly (tests/debug tooling only). */
  setTraceEnabled(enabled: boolean): void {
    this.traceEnabled = enabled;
    if (!enabled) this.trace = [];
  }

  /**
   * Subscribe to an event.
   * @returns an unsubscribe function — call it to remove the listener.
   */
  on(event: LoopEventType, cb: LoopEventCallback): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);

    return () => {
      set!.delete(cb);
      if (set!.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  /**
   * Emit an event.
   *
   * No listeners: return before allocating an entry. With listeners, notify
   * them regardless of trace mode; retain entries only when tracing is enabled.
   *
   * A THROWING SUBSCRIBER CANNOT REACH THE CALLER. Observability is a channel,
   * never control flow: without this guard a listener's exception would
   * propagate out of whatever state emitted the event (e.g. `hint_round` is
   * emitted from inside the hint round) and change which state runs next. Each
   * subscriber is isolated, and the rest of the set still runs.
   */
  emit(event: LoopEventType, payload: unknown): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return; // silent — zero production overhead

    const entry: TraceEntry = { event, payload, timestamp: Date.now() };
    if (this.traceEnabled) this.trace.push(entry);
    for (const cb of set) {
      try {
        cb(payload, entry);
      } catch (err) {
        // Deliberately not re-thrown and not forwarded to agentIO: a broken
        // subscriber must not be able to re-enter the emitter from here.
        process.stderr.write(
          `[loopEvents] a '${event}' subscriber threw and was isolated: ${
            err instanceof Error ? err.message : String(err)
          }\n`
        );
      }
    }
  }

  /**
   * Get a copy of the explicitly captured trace. The array stays empty in
   * production unless trace retention was enabled.
   */
  getTrace(): TraceEntry[] {
    return [...this.trace];
  }

  /**
   * Clear the trace and remove ALL listeners.
   * Called by test cleanup to ensure isolation between tests.
   */
  clear(): void {
    this.listeners.clear();
    this.trace = [];
    this.traceEnabled = false;
  }
}

// ============================================================================
// Singleton Export
// ============================================================================

export const loopEvents = new LoopEventEmitter();

// ============================================================================
// WebUI serve-state holder
// ============================================================================

/**
 * Process-wide "is the WebUI server up?" flag.
 *
 * This is deliberately a plain boolean in a ZERO-IMPORT leaf module rather
 * than a `loopEvents` event or a field on Core. History:
 *
 *  - It was once a `'serve_state'` event on `loopEvents`; consumers had to
 *    reach a Core instance that owned the flag, and Core had to consult the
 *    serve layer — exactly the cross-layer coupling we work to avoid.
 *  - It was briefly homed in `src/serve/activate.ts`, but the loop layer
 *    importing activate.ts transitively drags in
 *    web-input-provider → agent-io → esc-wrap-up → serve-hub → express/vite/ws,
 *    defeating the lazy-`serve-hub` refactor. Measured: +60 modules / 13
 *    express/vite/ws modules on a plain (non-serving) boot.
 *
 * The invariant is therefore: **serve → holder, never holder → serve**. The
 * serve layer is the sole WRITER (the three seams are `activateServe()`,
 * `ServeHub.stop()`, and `ServeHub.restartServe()`); the loop/context layer
 * only READS via `isWebUiUp()`.
 *
 * Default `false`: a session that never loaded the serve layer is correctly
 * reported as "not up", with no import cost and no throw.
 */
let webUiUp = false;

/** Record whether the WebUI server is up. Called by the serve layer only. */
export function setWebUiUp(value: boolean): void {
  webUiUp = value;
}

/** Is the WebUI server currently up? Read by the loop/context layer. */
export function isWebUiUp(): boolean {
  return webUiUp;
}
