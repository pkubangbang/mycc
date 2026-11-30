/**
 * chat-helpers.ts - Provider-agnostic utilities for LLM chat
 *
 * Extracted from ollama.ts. All functions here work with any LLM provider.
 * Provider-specific code lives in ollama.ts / deepseek.ts.
 */

import type { ChatRequest } from './provider-types.js';
import { agentIO } from '../loop/agent-io.js';
import { isPlainOutput } from '../config.js';
import { getQuestionCenter } from '../loop/question-center.js';

// ============================================================================
// Error Helpers
// ============================================================================

/**
 * Names that mean "this failure is a CANCELLATION", structurally recognised.
 *
 * Deliberately duplicated from `loop/cancellation.ts` (same two names) instead
 * of imported: `loop/cancellation.ts` is itself a leaf, but importing it here
 * pulls the `loop/` module graph into the engine's init path (through the
 * `chat-provider` / `esc-wrap-up` chain) and the engine then constructs
 * `OllamaHttpClient` while its class binding is still undefined in that cycle
 * — observed at runtime as "OllamaHttpClient is not a constructor". This module
 * is a LEAF for the engine, so it keeps its own copy of the two names. A
 * rename missed in one place is caught by `transient-classification.test.ts`,
 * which exercises this predicate directly.
 */
const CANCELLATION_ERROR_NAMES: ReadonlySet<string> = new Set(['AbortError', 'StreamAbortedError']);

/** Did this error come from cancellation rather than a genuine fault? */
export function isCancellationError(err: unknown): boolean {
  // The marker is tested BEFORE the `instanceof Error` gate: it is the one
  // value that must never be mistaken for a fault, and callers pass raw
  // abort reasons (which are not always Errors) through here.
  if ((err as { causedByCancellation?: unknown } | null | undefined)?.causedByCancellation === true) return true;
  if (!(err instanceof Error)) return false;
  return CANCELLATION_ERROR_NAMES.has(err.name);
}

/**
 * The reason `retryChat` records on its controller when the CALLER cancelled.
 *
 * An AbortSignal cannot distinguish "aborted with no reason" from "aborted
 * deliberately without a cause": the transport reports the former as a timeout
 * (a POST deadline that recorded nothing), so only this marker forces
 * cancellation.
 *
 * It IS an `Error` subclass on purpose. `fetch` rejects with the abort reason
 * itself when that reason is an Error, so this value can arrive at any catch
 * site, and the shared predicates must recognise it as cancellation there.
 * Note it does NOT satisfy `instanceof StreamAbortedError` (different class):
 * the two `teammate-worker` sites are made correct by their
 * `&& watchdog.signal.aborted` guard, not by the class check.
 *
 * A FACTORY, not a shared instance: each cancellation needs its own stack
 * pointing at the abort site, and its own `cause`. A module-level singleton
 * would report the import site for every cancellation in the process.
 */
export class CallerCancelledError extends Error {
  readonly causedByCancellation = true;

  constructor(cause?: unknown) {
    super('Request aborted by the caller', cause === undefined ? undefined : { cause });
    this.name = 'StreamAbortedError';
  }
}

/** Fresh caller-cancellation marker; see {@link CallerCancelledError}. */
export function cancelledByCaller(cause?: unknown): CallerCancelledError {
  return new CallerCancelledError(cause);
}

const TRANSIENT_ERROR_PATTERNS = [
  'econnreset',
  'econnrefused',
  'etimedout',
  'enotfound',
  'unexpected eof',
  'connection reset',
  'socket hang up',
  'network error',
  'fetch failed',
  'rate limit',
  'timeout',
  'timed out',
  // 'aborted' was removed: cancellation is decided structurally by
  // `isCancellationError()` BEFORE this list is consulted, so the substring
  // could only match a cancellation. It is NOT interchangeable with the
  // socket-level codes below, which are genuine transport faults whose codes
  // merely happen to contain the word — dropping it without these two would
  // have made a real connection abort look fatal.
  'econnaborted',
  'wsaeconnaborted',
  // Windows' PROSE wording for the same socket abort carries no code, so it
  // needs its own entry (measured: it was the one abort-family message that
  // stayed fatal).
  'aborted by the software',
  'service temporarily unavailable',
  '503',
  '500',
  '502',
  '504',
  'internal server error',
  'bad gateway',
  'gateway timeout',
  'overloaded',
  'overload',
  // HTTP/2 GOAWAY errors — recoverable connection teardown
  'goaway',
  'http2',
  'nghttp2',
  'protocol error',
  'stream error',
  'session',
  'socket is not writable',
  'premature close',
  'http2 session',
  'frame',
  'destroy',
  // Windows TCP errors (wsarecv) — the socket layer surfaces these when a
  // remote host hangs during connect/read (e.g. Ollama cloud endpoint
  // unreachable). Without these, the error message "A connection attempt
  // failed because the connected party did not properly respond..." would
  // fall through to 'fatal' and skip retry, yet the outer teammate loop
  // would still blindly retry the same hung endpoint. Classifying as
  // transient makes the retry count explicit (4× with backoff).
  'wsarecv',
  'connection attempt failed',
  'did not properly respond',
  'established connection failed',
  // Ollama library: AbortableAsyncIterator throws this when the HTTP stream
  // ends WITHOUT a final chunk carrying done:true (or status:"success"). It
  // is the symptom of a premature mid-stream connection close — the server
  // (often Ollama cloud) dropped the SSE/fetch body before sending the
  // terminator. This is a recoverable network condition (same family as
  // 'premature close' / 'unexpected eof' above), but its literal message
  // shares no substring with any existing pattern, so without this entry
  // isTransientError() returns false → classifyError() returns 'fatal' →
  // retryChat's `if (!isTransientError(err)) throw err;` rethrows on the
  // FIRST attempt with zero retries. The error then bubbles to the COLLECT
  // catch, which logs it and returns to PROMPT — silently aborting the
  // in-flight hint round (or chat) instead of retrying the dropped stream.
  'did not receive done or success response in stream'
];

/**
 * Check if an error is transient (recoverable with retry)
 *
 * Cancellation is NEVER transient, and this check comes FIRST.
 *
 * History: the pattern list used to contain the generic word 'aborted' so that
 * NETWORK-level aborts (a server- or undici-level abort mid-body) kept being
 * retried as transport faults. But the same substring matched an intentional
 * cancellation — a fetch rejected by its AbortSignal carries
 * `AbortError: This operation was aborted` — so an ESC (or a teammate
 * shutdown) was classified as "transient", and `retryChat` re-sent the whole
 * request (4 attempts with backoff) with the spinner up, then `COLLECT`'s own
 * transient branch asked "retry the turn?". The user pressed ESC *because* the
 * request was large (messages(raw)=445, tokens=226758): the "recovery" cost a
 * full re-transmission of the conversation and surfaced a bare AbortError as
 * if the network had failed.
 *
 * That entry is gone. It could never help: cancellation is decided
 * structurally by `isCancellationError()` below, so by the time the patterns
 * are consulted no abort-shaped error reaches them. Genuine transport aborts
 * still retry through their own entries — ECONNRESET / 'connection reset' /
 * 'socket hang up' / 'fetch failed' / 'unexpected eof' / 'transport terminated'
 * (from `normalizeFetchError`).
 *
 * Recognition of cancellation is structural (error name, our own
 * StreamAbortedError, or the `causedByCancellation` marker), never a message
 * match — see `isCancellation` in ../loop/cancellation.ts.
 */
export function isTransientError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (isCancellationError(err)) return false;
  const status = (err as Error & { status?: unknown }).status;
  if (typeof status === 'number' && (status === 408 || status === 429 || status >= 500)) return true;
  const msg = err.message.toLowerCase();
  return TRANSIENT_ERROR_PATTERNS.some((pattern) => msg.includes(pattern));
}

/**
 * Normalize a bare `TypeError: terminated` into a descriptive error the
 * existing retry logic already covers.
 *
 * This is a **transport-termination normalizer**, not an undici-specific
 * detector. Node's global `fetch()` (undici) surfaces several transport-level
 * failures as a bare
 *   TypeError: terminated
 *   at Fetch.onAborted (node:internal/deps/undici/undici:...)
 * including mid-stream socket closes (UND_ERR_SOCKET) and client-side body
 * timeouts (UND_ERR_BODY_TIMEOUT). The literal message is just the word
 * "terminated" regardless of which transport condition caused it, and it
 * shares no substring with any entry in TRANSIENT_ERROR_PATTERNS, so
 * `isTransientError()` returns false → `retryWithBackoff` / `retryChat`
 * rethrow on the FIRST attempt (zero retries), and the COLLECT catch skips
 * its transient-recovery branch → returns PROMPT → in auto/daemon mode
 * PROMPT routes to AWAIT, BLOCKING forever for an external event that never
 * arrives.
 *
 * Scope of the predicate: the check is `err instanceof TypeError && err.message
 * === 'terminated'`. It does NOT inspect `err.cause`, so it does not prove the
 * error came from undici specifically — any code that constructs exactly this
 * error will be normalized. That is intentional: this helper only runs inside
 * the fetch/stream catch blocks of `retryWithBackoff` and the two providers'
 * `retryChat`, where every caught error originates from a fetch/undici code
 * path (the ollama library's fetch POST, the raw `fetch()` SSE reader, or the
 * for-await over an undici-backed `collectStream` reader). In that context a
 * `TypeError: terminated` IS a transport termination worth retrying, and
 * narrowing the predicate to specific cause codes (UND_ERR_SOCKET /
 * UND_ERR_BODY_TIMEOUT) would risk missing real termination variants and
 * re-introduce the stall. The deliberately generic message ("transport
 * terminated") reflects what the predicate actually proves — it does NOT claim
 * the remote endpoint closed the connection, since undici can surface
 * client-side timeouts through the same top-level error.
 *
 * Rather than add the generic word "terminated" to the pattern list (which
 * would risk false-positives on any unrelated TypeError whose message is
 * exactly "terminated" outside these catch blocks), this helper rewrites the
 * error into one whose message matches TWO existing patterns — 'fetch failed'
 * and 'premature close' — so the existing retry-with-backoff path covers it
 * with no pattern-list change. The original error is preserved as `cause` for
 * diagnostics.
 */
export function normalizeFetchError(err: unknown): unknown {
  if (err instanceof TypeError && err.message === 'terminated') {
    return new Error('fetch failed: transport terminated (premature close)', { cause: err });
  }
  return err;
}

/**
 * Error types for different handling strategies
 */
export type ErrorType = 'transient' | 'auth' | 'model' | 'config' | 'fatal';

/**
 * Classify an error by type for appropriate handling
 */
export function classifyError(err: unknown): ErrorType {
  if (!(err instanceof Error)) return 'fatal';
  const msg = err.message.toLowerCase();

  if (msg.includes('401') || msg.includes('403') || msg.includes('unauthorized') || msg.includes('forbidden')) {
    return 'auth';
  }

  if (msg.includes('model') && (msg.includes('not found') || msg.includes('does not exist'))) {
    return 'model';
  }

  if (msg.includes('context') && msg.includes('exceed')) {
    return 'config';
  }

  if (isTransientError(err)) return 'transient';

  return 'fatal';
}

// ============================================================================
// Retry Configuration
// ============================================================================

/**
 * Default inter-token liveness window for RESPONSE chunks. The liveness
 * timer is reset on every streamed chunk; if no chunk arrives within this
 * window the stream is considered stalled and aborted. This replaces the
 * former hard total-cap (responseTimeoutMs=120s) so a slow-but-steady
 * stream that keeps producing tokens can finish in the long run instead of
 * being killed mid-generation at an arbitrary wall-clock ceiling.
 *
 * `responseTimeoutMs` on {@link RetryConfig} is retained, but only as the
 * escalation ceiling for {@link escalateFirstTokenTimeout} (the first-token
 * timeout doubles per retry attempt, capped at responseTimeoutMs). It is no
 * longer a total-response cap inside collectStream.
 */
export const DEFAULT_TOKEN_LIVENESS_TIMEOUT_MS = 10_000;

/**
 * Default inter-token liveness window for THINKING chunks (reasoning_content
 * / thinking). The thinking process is by design slower than the real
 * responding process and has a bigger spur — more tokens between longer
 * intermissions. A cloud server may pause scheduling during a long reasoning
 * chain for longer than the response window without the stream being dead.
 * This wider window (30s) tolerates such a normal thinking-phase pause so the
 * stream is not killed mid-reasoning, losing all streamed thinking tokens and
 * forcing a from-scratch retry. A genuine stall (no chunk of any kind for 30s
 * during thinking) still trips.
 */
export const DEFAULT_THINKING_LIVENESS_TIMEOUT_MS = 30_000;

export interface RetryConfig {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  firstTokenTimeoutMs?: number;
  responseTimeoutMs?: number;
  /**
   * Inter-token liveness window for RESPONSE chunks (content, not thinking).
   * Response generation should produce tokens steadily; a gap longer than
   * this is a genuine stall. Defaults to
   * {@link DEFAULT_TOKEN_LIVENESS_TIMEOUT_MS} (10s).
   */
  tokenLivenessTimeoutMs?: number;
  /**
   * Inter-token liveness window for THINKING chunks (reasoning_content /
   * thinking). The thinking process is by design slower than responding and
   * has a bigger spur — more tokens between longer intermissions — so it
   * gets a more tolerant window. A normal server-side scheduling pause
   * during a long reasoning chain should not kill the stream. Defaults to
   * {@link DEFAULT_THINKING_LIVENESS_TIMEOUT_MS} (30s).
   */
  thinkingLivenessTimeoutMs?: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 10000,
  firstTokenTimeoutMs: 20000,
  responseTimeoutMs: 120000,
  tokenLivenessTimeoutMs: DEFAULT_TOKEN_LIVENESS_TIMEOUT_MS,
  thinkingLivenessTimeoutMs: DEFAULT_THINKING_LIVENESS_TIMEOUT_MS
};

/** Standard retryChat request shape used by all providers. */
export type RetryChatRequest = Omit<ChatRequest, 'stream'> & {
  stream?: false;
  /** Force tool choice for structured output (deepseek also reads this) */
  tool_choice?: string;
};

/** Standard retryChat config shape. */
export type RetryChatConfig = Partial<RetryConfig> & {
  signal?: AbortSignal;
  neglected?: boolean;
  noSpinner?: boolean;
};

// ============================================================================
// Utilities
// ============================================================================

/**
 * Signal-aware sleep. Resolves after `ms` milliseconds, OR rejects with
 * StreamAbortedError if the optional `signal` fires first.
 *
 * Used by retryChat's backoff between attempts so a watchdog abort can
 * interrupt the backoff immediately (without this, a hung endpoint keeps
 * the teammate stuck for the full backoff delay even after the watchdog
 * fires). Existing callers pass only `ms` and are unaffected (the signal
 * param is optional).
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new StreamAbortedError());
      return;
    }
    // Declare onAbort before timeoutId so the resolve callback can reference
    // it for removeEventListener. { once: true } only auto-removes on abort;
    // on the normal setTimeout-resolve path the listener would otherwise stay
    // attached to the (shared, retryChat-reused) signal and accumulate.
    const onAbort = () => {
      clearTimeout(timeoutId);
      reject(new StreamAbortedError());
    };
    const timeoutId = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function calculateDelay(attempt: number, config: RetryConfig): number {
  const exponentialDelay = config.baseDelayMs * Math.pow(2, attempt - 1);
  const cappedDelay = Math.min(exponentialDelay, config.maxDelayMs);
  const jitter = cappedDelay * 0.25 * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(cappedDelay + jitter));
}

/**
 * Compute an escalated first-token timeout for the current retry attempt.
 *
 * When the previous attempt failed with a first-token timeout, double the
 * base timeout for the next attempt, capped at responseTimeoutMs. This
 * prevents a slow model from hitting the same 20s wall on every retry —
 * without it, all 4 attempts fail at the identical timeout and the call
 * can never make out (infinite retry loop reported by users).
 *
 * Non-timeout errors (e.g. ECONNRESET) keep the base timeout — more time
 * won't help a connectivity issue, so we don't waste wall-clock escalating
 * for errors that are independent of first-token latency.
 *
 * @param baseMs - The base first-token timeout (attempt 1 value).
 * @param attempt - 1-based attempt number in the retry loop.
 * @param capMs - Upper bound (typically responseTimeoutMs).
 * @param previousWasTimeout - Whether the previous attempt threw StreamTimeoutError.
 * @returns The timeout to use for this attempt's first-token wait.
 */
export function escalateFirstTokenTimeout(
  baseMs: number,
  attempt: number,
  capMs: number,
  previousWasTimeout: boolean
): number {
  if (!previousWasTimeout) return baseMs;
  const multiplier = Math.pow(2, attempt - 1);
  return Math.min(baseMs * multiplier, capMs);
}

export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  config?: Partial<RetryConfig> & { timeoutMs?: number; signal?: AbortSignal }
): Promise<T> {
  const cfg = { ...DEFAULT_RETRY_CONFIG, ...config };
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= cfg.maxRetries + 1; attempt++) {
    try {
      if (config?.signal?.aborted) throw new StreamAbortedError();
      if (config?.timeoutMs) {
        return await Promise.race([
          operation(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Request timed out after ${config.timeoutMs}ms`)), config.timeoutMs)
          )
        ]);
      }
      return await operation();
    } catch (e) {
      if (config?.signal?.aborted || e instanceof StreamAbortedError) throw e;
      const err = normalizeFetchError(e);
      if (!isTransientError(err)) {
        throw err;
      }

      lastError = err instanceof Error ? err : new Error(String(err));

      const isLastAttempt = attempt > cfg.maxRetries;
      if (!isLastAttempt) {
        const retryAfterMs = (err as Error & { retryAfterMs?: unknown }).retryAfterMs;
        const delay =
          typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)
            ? Math.min(Math.max(0, retryAfterMs), cfg.maxDelayMs)
            : calculateDelay(attempt, cfg);
        agentIO.verbose(
          'retry',
          `Attempt ${attempt}/${cfg.maxRetries + 1} failed: ${lastError.message}. Retrying in ${delay}ms...`
        );
        await sleep(delay, config?.signal);
      }
    }
  }

  throw lastError || new Error('All retry attempts failed');
}

// ============================================================================
// Spinner
// ============================================================================
//
// The spinner is an in-place animation (`\r` + frame, cursor hidden) and is
// written to STDOUT — the same stream as the progress bars (`RebuildProgressBar`
// in slashes/wiki.ts, mindmap `ProgressTracker` in mindmap/compile-utils.ts).
//
// Why stdout and not stderr: the Lead does not own a terminal. The Coordinator
// spawns it with piped stdio (src/index.ts startLead, `stdio: ['pipe','pipe',
// 'pipe','ipc']`) and mirrors each pipe independently — stdout at :184-186,
// stderr at :189-191. Two separate OS pipes carry no ordering guarantee
// relative to each other, so a spinner on stderr and a bar on stdout could be
// delivered interleaved *inside* one escape sequence, and the terminal would
// then see a truncated `\x1b[1A` and misparse the screen. Keeping every
// in-place animation on ONE stream gives the bytes a single ordering domain.
//
// Suppression: `isPlainOutput()` (see config.ts) is the single gate. It is
// true when the Coordinator detected a non-TTY stdout, or when the user forced
// it with --debug-ansi. Never derive this from `process.stdout.isTTY` here —
// inside the Lead that value is always falsy, so such a check is dead code
// (see the /wiki rebuild progress-bar regression at slashes/wiki.ts).

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let spinnerInterval: ReturnType<typeof setInterval> | null = null;
let spinnerFrame = 0;
// Time + token statistics for the "thinking..." spinner. Reset in
// startSpinner, incremented via updateSpinnerTokens by the LLM stream's
// onChunk callback, and read every frame to render the live suffix
// "(27s, 4505 tokens)" once the wait exceeds 5 seconds.
let spinnerStartTime = 0;
let spinnerTokenCount = 0;
const SPINNER_STATS_THRESHOLD_S = 5;

export function startSpinner(prefix: string = 'Thinking'): void {
  if (spinnerInterval) return;
  // Plain output (piped stdout, or --debug-ansi): no spinner at all.
  if (isPlainOutput()) return;

  process.stdout.write('\x1b[?25l');
  spinnerFrame = 0;
  spinnerStartTime = Date.now();
  spinnerTokenCount = 0;
  spinnerInterval = setInterval(() => {
    const frame = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length];
    const elapsedS = Math.floor((Date.now() - spinnerStartTime) / 1000);
    // Only show time/token stats after the wait exceeds the threshold so
    // short responses keep the clean "⠋ thinking..." line. When stats are
    // shown, omit the token count if it is still 0 (e.g. health-check
    // spinners that have no LLM stream feeding tokens) to avoid a
    // misleading "(0 tokens)".
    let line: string;
    if (elapsedS >= SPINNER_STATS_THRESHOLD_S) {
      line =
        spinnerTokenCount > 0
          ? `\r${frame} ${prefix}... (${elapsedS}s, ${spinnerTokenCount.toLocaleString()} tokens)`
          : `\r${frame} ${prefix}... (${elapsedS}s)`;
    } else {
      line = `\r${frame} ${prefix}...`;
    }
    // QuestionDock Stage A (docs/question-dock-prototype.md §3.1): when a
    // teammate question is pending, ride the spinner frame with a ⚠ badge
    // naming the queue count and the ESC shortcut. Read live each frame so
    // the badge appears/disappears the moment the queue mutates, and is
    // rebuilt every 80ms — never flushed away by a result card.
    const questionCenter = getQuestionCenter();
    const questionCount = questionCenter.count();
    if (questionCount > 0) {
      const head = questionCenter.peekHead();
      const noun = questionCount === 1 ? 'question' : 'questions';
      const from = head ? ` from @${head.sender}` : '';
      const more = questionCount > 1 ? ` (+${questionCount - 1} more)` : '';
      line += ` ⚠ ${questionCount} ${noun}${from}${more} — press ESC to answer now`;
    }
    process.stdout.write(line);
    spinnerFrame++;
  }, 80);
}

/**
 * Increment the running spinner's token counter by `delta`.
 *
 * Called by the LLM stream's per-chunk callback (wired in ollama.ts /
 * deepseek.ts via collectStream's onChunk option) so each streamed chunk's
 * text is estimated and the spinner's live "(N tokens)" suffix updates
 * every frame. Safe to call when no spinner is running (noSpinner path or
 * before startSpinner): it only mutates the module-level counter, which
 * startSpinner resets to 0 on the next spin, so stray increments are
 * harmless.
 */
export function updateSpinnerTokens(delta: number): void {
  if (delta > 0) spinnerTokenCount += delta;
}

export function stopSpinner(): void {
  if (!spinnerInterval) return;

  clearInterval(spinnerInterval);
  spinnerInterval = null;
  process.stdout.write('\r\x1b[K');
  process.stdout.write('\x1b[?25h');
}

// ============================================================================
// Stream Collection (provider-agnostic)
// ============================================================================

// ============================================================================
// Stream Stall Observability
// ============================================================================
//
// The silent-hang problem: with some cloud models (e.g. mimo-v2.6-pro:cloud)
// the LLM stream can sit >300s without emitting a single token, yet the only
// user-visible feedback is the spinner's elapsed counter. When it finally
// resolves or errors there is no record of *where* the time went (first-token
// wait? mid-stream intermission? thinking pause? which attempt? which model?).
// The two observability layers below make a stall self-diagnosing.
//
// Layer 1 — PROGRESS (agentIO.verbose, every PROGRESS_LOG_INTERVAL_MS):
//   a heartbeat line while the stream is alive, carrying attempt, model,
//   elapsed, tokens so far, the gap since the last chunk, and the phase
//   (thinking/response). Verbose-only, so it costs nothing in normal runs
//   but with `-v` the timeline of a hang is fully recorded.
//
// Layer 2 — STALL WARNING (agentIO.warn, at STALL_WARN_AFTER_MS of silence):
//   fired ONCE per stream window when the gap since the last chunk crosses
//   the threshold. This one is NOT verbose-gated — a >300s silent hang must
//   be visible in a plain run too. It names the phase and the armed liveness
//   window so "is it about to trip the watchdog or still within tolerance?"
//   is answerable at a glance.

/** How often a verbose PROGRESS heartbeat line is emitted during streaming. */
export const PROGRESS_LOG_INTERVAL_MS = 30_000;

/** Gap since the last chunk that triggers a one-shot (per window) STALL
 *  warning line. Deliberately well below the liveness windows so the warning
 *  precedes the watchdog abort and the operator sees the stall before the
 *  stream is torn down. */
export const STALL_WARN_AFTER_MS = 20_000;

/** Live per-stream observability snapshot fed to the progress/stall logs. */
export interface StreamObsContext {
  /** 1-based attempt number within the retry loop. */
  attempt: number;
  /** Model identifier (or sub-op name like 'hint-round'). */
  model: string;
  /** Optional sub-operation tag for callers like imgDescribe / structured ops. */
  op?: string;
}

/** Format a millisecond duration compactly for log lines ("12.3s", "2m 05s"). */
function fmtMs(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalS = Math.floor(ms / 1000);
  const m = Math.floor(totalS / 60);
  const s = totalS % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export class StreamTimeoutError extends Error {
  constructor(
    message: string,
    public readonly reason: 'first-token' | 'liveness',
    /**
     * The low-level rejection that triggered the deadline (usually the abort
     * signal's own `AbortError: This operation was aborted`). Kept for
     * diagnostics: the MESSAGE names the real cause, the cause chain keeps the
     * raw DOMException for a stack when someone needs it.
     */
    cause?: unknown
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'StreamTimeoutError';
  }
}

export class StreamAbortedError extends Error {
  constructor(cause?: unknown) {
    super('Request aborted');
    this.name = 'StreamAbortedError';
    if (cause) this.cause = cause;
  }
}

export async function collectStream<T>(
  stream: AsyncIterable<T>,
  abort: (() => void) | undefined,
  config: {
    firstTokenTimeoutMs?: number;
    /**
     * Inter-token liveness window. The timer is reset on every chunk; if no
     * chunk arrives within this window the stream is considered stalled and
     * aborted. Defaults to {@link DEFAULT_TOKEN_LIVENESS_TIMEOUT_MS} (10s).
     * A slow-but-steady stream keeps resetting the timer and never trips.
     *
     * This is the BASE/fallback window. When {@link livenessMsForChunk} is
     * also supplied, it is called on each chunk to pick a per-chunk window
     * (e.g. a wider window for thinking chunks, a tighter one for response
     * chunks); the value returned overrides this for the window that
     * follows that chunk. The initial window (before the first chunk) is
     * always this base value.
     */
    tokenLivenessTimeoutMs?: number;
    /**
     * Optional per-chunk liveness classifier. Called on every chunk right
     * before the liveness timer is (re)armed; its return value becomes the
     * liveness window for the gap that follows this chunk. Return
     * `undefined` to keep the current window unchanged (e.g. for a chunk
     * that carries neither thinking nor response text).
     *
     * This lets a provider apply a MORE TOLERANT window during the thinking
     * phase (reasoning is slower with longer intermissions) and a TIGHTER
     * window during the response phase, without collectStream needing to
     * know provider-specific chunk field names. The provider already
     * inspects each chunk's fields in its `onChunk` callback, so the
     * classifier is a small lambda delegating to the same field checks.
     */
    livenessMsForChunk?: (chunk: T) => number | undefined;
    signal?: AbortSignal;
    /** Optional per-chunk callback invoked right after each chunk is
     *  collected. Used by the LLM providers to feed incremental token
     *  estimates into the spinner's live "(N tokens)" counter via
     *  updateSpinnerTokens. Receives the raw chunk; the provider decides
     *  which fields to estimate. Not invoked on abort or timeout. */
    onChunk?: (chunk: T) => void;
    /** Optional observability context (attempt, model, op) for the PROGRESS
     *  heartbeat and STALL warning lines. When omitted, no progress/stall
     *  logging happens (collectStream stays silent) — callers that want the
     *  stall timeline must opt in. */
    obs?: StreamObsContext;
  }
): Promise<T[]> {
  const { firstTokenTimeoutMs, tokenLivenessTimeoutMs, livenessMsForChunk, signal, onChunk, obs } = config;
  const baseLivenessMs = tokenLivenessTimeoutMs ?? DEFAULT_TOKEN_LIVENESS_TIMEOUT_MS;
  // The currently-active liveness window. Initialized to the base; updated
  // per chunk by livenessMsForChunk (e.g. widened for thinking chunks,
  // tightened for response chunks). Used in armLiveness() and in the
  // StreamTimeoutError messages.
  let currentLivenessMs = baseLivenessMs;

  let firstTokenTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let livenessTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let firstTokenReceived = false;
  let firstTokenTimeoutFired = false;
  let livenessTimeoutFired = false;

  // ── Stall observability trackers (Layer 1 + Layer 2, see top of section) ──
  // lastChunkAt / chunkCount / streamStart track the stream's liveness in
  // wall-clock terms independent of the liveness watchdog. progressInterval
  // emits a verbose heartbeat every PROGRESS_LOG_INTERVAL_MS; stallWarnId is
  // a one-shot-per-window timer that fires a warning once the gap since the
  // last chunk crosses STALL_WARN_AFTER_MS. All are cleared in cleanup().
  const streamStart = Date.now();
  let lastChunkAt = streamStart;
  let chunkCount = 0;
  let progressInterval: ReturnType<typeof setInterval> | null = null;
  let stallWarnId: ReturnType<typeof setTimeout> | null = null;
  // Only emit the STALL warning once per collectStream window (per phase gap):
  // rearmed on every chunk so a stream that alternates thinking/response gets
  // one warning per genuine silence, not one per timer tick.
  let stallWarnArmed = true;

  const obsTag = obs ? `${obs.op ? `${obs.op}/` : ''}${obs.model}#a${obs.attempt}` : undefined;

  const armStallWarn = () => {
    if (!obs || !stallWarnArmed) return;
    if (stallWarnId) clearTimeout(stallWarnId);
    stallWarnId = setTimeout(() => {
      stallWarnArmed = false;
      const gap = Date.now() - lastChunkAt;
      agentIO.warn(
        `STALL [${obsTag}] no chunk for ${fmtMs(gap)} ` +
          `(tokens so far: ${chunkCount}, liveness window: ${fmtMs(currentLivenessMs)}, ` +
          `first token: ${firstTokenReceived ? 'yes' : 'not yet'})`
      );
    }, STALL_WARN_AFTER_MS);
  };

  if (obs) {
    progressInterval = setInterval(() => {
      const gap = Date.now() - lastChunkAt;
      agentIO.verbose(
        'stream',
        `PROGRESS [${obsTag}] elapsed=${fmtMs(Date.now() - streamStart)} ` +
          `chunks=${chunkCount} sinceLastChunk=${fmtMs(gap)} ` +
          `phase-window=${fmtMs(currentLivenessMs)} firstToken=${firstTokenReceived}`
      );
    }, PROGRESS_LOG_INTERVAL_MS);
    // Do not let the heartbeat keep the event loop alive if a caller forgets
    // cleanup — collectStream always cleans up in `finally`, this is a safety net.
    if (typeof progressInterval.unref === 'function') progressInterval.unref();
  }

  const armLiveness = () => {
    if (livenessTimeoutId) clearTimeout(livenessTimeoutId);
    livenessTimeoutId = setTimeout(() => {
      livenessTimeoutFired = true;
      abort?.();
    }, currentLivenessMs);
  };

  // Handle for the abortPromise's anonymous listener, so cleanup() can
  // remove it on the normal-completion path. { once: true } only auto-removes
  // when the signal actually fires 'abort'; on a normal stream completion the
  // listener stays attached and (since retryChat reuses the same signal across
  // attempts, and hint-round.ts reuses one signal across malformed-JSON
  // retries) accumulates. Tracking + removing it here bounds the retention to
  // one collectStream call.
  let abortPromiseListener: (() => void) | null = null;

  const cleanup = () => {
    if (firstTokenTimeoutId) clearTimeout(firstTokenTimeoutId);
    if (livenessTimeoutId) clearTimeout(livenessTimeoutId);
    if (progressInterval) clearInterval(progressInterval);
    if (stallWarnId) clearTimeout(stallWarnId);
    if (signal) {
      signal.removeEventListener('abort', onAbort);
      if (abortPromiseListener) signal.removeEventListener('abort', abortPromiseListener);
    }
  };

  const onAbort = () => {
    abort?.();
    cleanup();
  };

  if (signal) {
    if (signal.aborted) throw new StreamAbortedError();
    signal.addEventListener('abort', onAbort, { once: true });
  }

  if (firstTokenTimeoutMs) {
    firstTokenTimeoutId = setTimeout(() => {
      if (!firstTokenReceived) {
        firstTokenTimeoutFired = true;
        abort?.();
      }
    }, firstTokenTimeoutMs);
  }

  // Arm the liveness timer at stream start. It is reset on every chunk below
  // so a stream that keeps producing tokens (even slowly) never trips it;
  // only a genuine stall (no chunk for `livenessMs`) fires it. This replaces
  // the former one-shot total cap (responseTimeoutMs) that killed slow
  // streams mid-generation at an arbitrary wall-clock ceiling.
  armLiveness();
  armStallWarn();

  // Sentinel value for the abort promise — resolves instead of rejects
  // to avoid unhandled Promise rejections when abort wins the race.
  const ABORT_SENTINEL = Symbol('abort-sentinel');

  const abortPromise = signal
    ? new Promise<typeof ABORT_SENTINEL>((resolve) => {
        abortPromiseListener = () => resolve(ABORT_SENTINEL);
        signal.addEventListener('abort', abortPromiseListener, { once: true });
      })
    : null;

  try {
    const streamPromise = (async () => {
      const chunks: T[] = [];

      for await (const chunk of stream) {
        if (!firstTokenReceived) {
          firstTokenReceived = true;
          if (firstTokenTimeoutId) {
            clearTimeout(firstTokenTimeoutId);
            firstTokenTimeoutId = null;
          }
          if (obs) {
            agentIO.verbose('stream', `TTFT [${obsTag}] first token after ${fmtMs(Date.now() - streamStart)}`);
          }
        }

        chunks.push(chunk);
        chunkCount++;
        lastChunkAt = Date.now();
        // A fresh chunk re-arms the one-shot STALL warning so a stream that
        // alternates active bursts and thinking pauses gets one warning per
        // genuine silence rather than latching after the first.
        stallWarnArmed = true;
        armStallWarn();
        onChunk?.(chunk);

        // Per-chunk liveness classification: the provider's classifier (if
        // supplied) picks the window for the gap that follows this chunk —
        // e.g. a wider window for a thinking chunk, a tighter one for a
        // response chunk. `undefined` keeps the current window (e.g. for a
        // done-only chunk carrying neither thinking nor response text).
        if (livenessMsForChunk) {
          const ms = livenessMsForChunk(chunk);
          if (ms !== undefined) currentLivenessMs = ms;
        }

        // Reset the liveness timer on every chunk — a stream that keeps
        // producing tokens (even slowly) never trips it. Only a genuine
        // stall (no chunk for the current window) fires it.
        armLiveness();

        if (signal?.aborted) throw new StreamAbortedError();
      }

      if (firstTokenTimeoutFired) {
        throw new StreamTimeoutError(
          `Request timed out after ${firstTokenTimeoutMs}ms (waiting for first token)`,
          'first-token'
        );
      }
      if (livenessTimeoutFired) {
        throw new StreamTimeoutError(`Stream stalled: no token received for ${currentLivenessMs}ms`, 'liveness');
      }

      return chunks;
    })();

    const promises: Promise<T[] | typeof ABORT_SENTINEL>[] = [streamPromise];
    if (abortPromise) promises.push(abortPromise);

    const result = await Promise.race(promises);

    // If the abort sentinel won the race, throw — but only after the race
    // resolves, so the rejection is handled by the caller's await/catch.
    if (result === ABORT_SENTINEL) {
      throw new StreamAbortedError();
    }

    return result;
  } catch (err) {
    if (err instanceof StreamAbortedError) throw err;
    // Timeout-induced abort: the first-token / response timeout callbacks call
    // abort?.() which makes the for-await loop throw a raw reader-cancel error
    // (NOT StreamAbortedError). Without these checks the raw cancel error
    // falls through to `throw err` below, so retryWithBackoff's
    // isTransientError() never sees a StreamTimeoutError → no retry/escalation
    // (all 4 retries hit the same wall once and fail). Convert the raw cancel
    // error into the proper StreamTimeoutError so retry escalation works.
    // These checks must run BEFORE the signal?.aborted check: the timeout
    // aborts the stream reader, not the user-supplied AbortSignal, so
    // signal?.aborted is false here.
    if (firstTokenTimeoutFired) {
      throw new StreamTimeoutError(
        `Request timed out after ${firstTokenTimeoutMs}ms (waiting for first token)`,
        'first-token'
      );
    }
    if (livenessTimeoutFired) {
      throw new StreamTimeoutError(`Stream stalled: no token received for ${currentLivenessMs}ms`, 'liveness');
    }
    if (signal?.aborted) throw new StreamAbortedError(err instanceof Error ? err : undefined);
    throw err;
  } finally {
    cleanup();
  }
}
