/**
 * ollama.ts - Ollama provider
 *
 * Ollama-specific: client init, retryChat, reconstructResponse, retryMultipleChoice.
 * Provider-agnostic utilities are imported from ./chat-helpers.js.
 */

import chalk from 'chalk';
import { OllamaHttpClient } from './ollama-http.js';
import type { ChatRequest, ChatResponse, WebSearchResult, WebFetchResponse } from './provider-types.js';
import {
  getOllamaHost,
  getOllamaApiKey,
  getChatModel,
  getVisionModel,
  isVisionEnabled,
  getHintModel
} from '../config.js';
import { agentIO } from '../loop/agent-io.js';
import type { HealthCheckResult } from './health-check.js';
import { probeModel, probeEmbeddingModel } from './health-check.js';
import {
  collectStream,
  isTransientError,
  calculateDelay,
  escalateFirstTokenTimeout,
  sleep,
  startSpinner,
  stopSpinner,
  updateSpinnerTokens,
  retryWithBackoff,
  StreamAbortedError,
  StreamTimeoutError,
  cancelledByCaller,
  isCancellationError,
  normalizeFetchError,
  DEFAULT_RETRY_CONFIG,
  DEFAULT_TOKEN_LIVENESS_TIMEOUT_MS,
  DEFAULT_THINKING_LIVENESS_TIMEOUT_MS,
  type RetryConfig,
  type RetryChatRequest,
  type RetryChatConfig
} from './chat-helpers.js';
import { estimateTextTokens } from '../utils/token.js';
import { createOllamaWebClient } from './ollama-web.js';

// Chat model is resolved per request via getChatModel(); a module-level
// snapshot would freeze whatever loadEnv() had merged at import time.

// Private module state
const OLLAMA_HOST = getOllamaHost();
const OLLAMA_API_KEY = getOllamaApiKey();

const ollama = new OllamaHttpClient({
  host: OLLAMA_HOST,
  apiKey: OLLAMA_API_KEY,
  // Inject the real error classes so an aborted POST surfaces as
  // StreamAbortedError / StreamTimeoutError (with the cause named) rather than
  // a bare `AbortError: This operation was aborted`. Injected, not imported by
  // ollama-http.ts — that would close an import cycle and break startup (see
  // ConnectFailureErrors).
  errors: {
    cancelled: (cause) => new StreamAbortedError(cause),
    timedOut: (message, reason, cause) => new StreamTimeoutError(message, reason, cause)
  }
});
const ollamaWeb = createOllamaWebClient({ host: OLLAMA_HOST, apiKey: OLLAMA_API_KEY });

const NEGLECTED_SPINNER_TEXT = 'Hold on';

// ─── Ollama-specific: reconstructResponse ──────────────────────────────

/**
 * Strip inline "thinking" tags from content.
 *
 * The Ollama API moved thinking into a dedicated `message.thinking` field,
 * but some server versions / models still emit legacy inline
 * `<think>...</think>` (or `<think_>...</think_>`) tags directly into
 * `content`. To stay robust against both delivery forms, we strip any
 * inline think blocks from the assembled content and (if no dedicated
 * `thinking` field was sent) recover the stripped text as reasoning.
 *
 * Also removes a stray trailing closing tag (e.g. content that is all
 * reasoning with no opening tag, ending in `</think>`), which is the
 * symptom some models produce when `think` is unexpectedly on.
 */
function stripInlineThinking(content: string): { content: string; thinking: string | undefined } {
  if (!content) return { content, thinking: undefined };

  let recovered = '';
  let working = content;

  // Match <think...>...</think...> blocks (tolerant of tag-name suffixes
  // like <think>, <think_>, </think_>, </think>, etc.). Non-greedy, global.
  const blockRe = /<think[^>]*>[\s\S]*?<\/think[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(working)) !== null) {
    const inner = match[0].replace(/^<think[^>]*>/i, '').replace(/<\/think[^>]*>$/i, '');
    if (inner) recovered += inner;
  }
  working = working.replace(blockRe, '');

  // Stray closing tag with NO matching opening (the reported symptom:
  // content is all reasoning text ending in `</think>` / `</think_>`).
  // When a model emits a closing think tag without an opening one, the
  // text before it is almost certainly leaked thinking — models don't
  // append `</think>` after real content. Recover that text as thinking
  // rather than leaving it as visible content (which was the bug).
  // Only recover when no opening tag was ever seen (so we don't clobber
  // real content that happens to contain a stray closer), and only when
  // nothing else was already recovered as thinking.
  const strayCloseRe = /<\/think[^>]*>/gi;
  const hasStrayClose = strayCloseRe.test(working);
  strayCloseRe.lastIndex = 0;
  const hasOpening = /<think[^>]*>/i.test(working);
  if (hasStrayClose && !hasOpening && !recovered) {
    const before = working.replace(strayCloseRe, '').trim();
    if (before) {
      recovered = before;
      working = '';
    } else {
      working = working.replace(strayCloseRe, '');
    }
  } else {
    working = working.replace(strayCloseRe, '');
  }
  // Strip any orphan opening tag that survived (no closer).
  working = working.replace(/<think[^>]*>/gi, '');

  const trimmed = working.trim();
  // If everything was stripped (pure thinking block with no real content),
  // the recovered text is the reasoning; content becomes empty.
  return {
    content: trimmed,
    thinking: recovered.trim() || undefined
  };
}

function reconstructResponse(chunks: ChatResponse[], model: string): ChatResponse {
  const contentParts: string[] = [];
  const thinkingParts: string[] = [];
  let toolCalls = undefined;
  let doneReason = '';
  let totalDuration = 0;
  let loadDuration = 0;
  let promptEvalCount = 0;
  let evalCount = 0;

  for (const chunk of chunks) {
    if (chunk.message?.content) {
      contentParts.push(chunk.message.content);
    }
    // New API: thinking delivered as a dedicated field (separate from content).
    if (chunk.message?.thinking) {
      thinkingParts.push(chunk.message.thinking as string);
    }
    if (chunk.message?.tool_calls && chunk.message.tool_calls.length > 0) {
      if (!toolCalls) toolCalls = chunk.message.tool_calls;
    }
    if (chunk.done_reason) doneReason = chunk.done_reason;
    if (chunk.total_duration) totalDuration = chunk.total_duration;
    if (chunk.load_duration) loadDuration = chunk.load_duration;
    if (chunk.prompt_eval_count) promptEvalCount = chunk.prompt_eval_count;
    if (chunk.eval_count) evalCount = chunk.eval_count;
  }

  // Defensive: handle both delivery forms.
  // (1) New API → dedicated `thinking` field (collected above).
  // (2) Legacy/inline → `<think>...</think>` tags inside content; strip them
  //     and recover as thinking if the dedicated field was empty.
  let content = contentParts.join('');
  let thinking = thinkingParts.length > 0 ? thinkingParts.join('') : undefined;
  const stripped = stripInlineThinking(content);
  content = stripped.content;
  if (!thinking && stripped.thinking) {
    thinking = stripped.thinking;
  }

  return {
    model,
    created_at: new Date(),
    message: {
      role: 'assistant' as const,
      content,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
      ...(thinking ? { thinking } : {})
    },
    done: true,
    done_reason: doneReason,
    total_duration: totalDuration,
    load_duration: loadDuration,
    prompt_eval_count: promptEvalCount,
    prompt_eval_duration: 0,
    eval_count: evalCount,
    eval_duration: 0
  };
}

// ─── retryChat ──────────────────────────────────────────────────────────

export async function retryChat(request: RetryChatRequest, config?: RetryChatConfig): Promise<ChatResponse> {
  const cfg = { ...DEFAULT_RETRY_CONFIG, ...config };
  const signal = config?.signal;
  const neglected = config?.neglected ?? false;
  const noSpinner = config?.noSpinner ?? false;
  let lastError: Error | null = null;

  let spinnerStarted = false;
  if (!noSpinner) {
    startSpinner(neglected ? NEGLECTED_SPINNER_TEXT : 'Thinking');
    spinnerStarted = true;
  }

  try {
    for (let attempt = 1; attempt <= cfg.maxRetries + 1; attempt++) {
      if (signal?.aborted) throw new StreamAbortedError();

      if (attempt > 1) {
        agentIO.verbose('ollama', `Retry attempt ${attempt}/${cfg.maxRetries + 1}`);
      }

      // Escalate the first-token timeout when the previous attempt failed with
      // a first-token timeout. Doubling per attempt (20→40→80→120s) lets a slow
      // model eventually make out instead of hitting the same wall 4× in a row.
      // Non-timeout transient errors (ECONNRESET, etc.) keep the base — more
      // time won't help a connectivity issue.
      const previousWasTimeout = lastError instanceof StreamTimeoutError;
      const attemptTimeoutMs = escalateFirstTokenTimeout(
        cfg.firstTokenTimeoutMs ?? 20000,
        attempt,
        cfg.responseTimeoutMs ?? 120000,
        previousWasTimeout
      );
      // Escalate BOTH liveness windows (response + thinking) on the same
      // previousWasTimeout trigger. The thinking window is wider than the
      // response window (reasoning is slower with longer intermissions), and
      // both double per attempt so a model that stalls mid-stream gets
      // progressively more room to ride through a pause on each retry instead
      // of hitting the same fixed wall 4× in a row (the bug: a stalled LLM
      // never resumed because every retry used the identical liveness timeout).
      const attemptLivenessMs = escalateFirstTokenTimeout(
        cfg.tokenLivenessTimeoutMs ?? DEFAULT_TOKEN_LIVENESS_TIMEOUT_MS,
        attempt,
        cfg.responseTimeoutMs ?? 120000,
        previousWasTimeout
      );
      const attemptThinkingLivenessMs = escalateFirstTokenTimeout(
        cfg.thinkingLivenessTimeoutMs ?? DEFAULT_THINKING_LIVENESS_TIMEOUT_MS,
        attempt,
        cfg.responseTimeoutMs ?? 120000,
        previousWasTimeout
      );
      if (previousWasTimeout && attempt > 1) {
        agentIO.verbose(
          'ollama',
          `Escalating first-token timeout to ${attemptTimeoutMs}ms, liveness (response) to ${attemptLivenessMs}ms, liveness (thinking) to ${attemptThinkingLivenessMs}ms for attempt ${attempt}`
        );
      }

      try {
        // Own cancellation before calling chat(): ESC and the first-token
        // deadline must abort the initial POST even before response headers.
        // The caller's `reason` is forwarded so connect() can name the real
        // trigger instead of surfacing a bare `AbortError` (see
        // describeConnectFailure in ollama-http.ts).
        const chatController = new AbortController();
        // Distinguish the TWO ways this controller aborts. Forwarding
        // `signal?.reason` blindly made an internal deadline abort look like a
        // caller cancellation: `connect()` sees `callerSignal.aborted` and
        // reports cancellation, discarding the descriptive timeout recorded on
        // this controller. Record a cancellation marker instead, which is only
        // produced when the caller's own signal fired.
        const abortChat = () =>
          chatController.abort(isCancellationError(signal?.reason) ? signal?.reason : cancelledByCaller());
        if (signal) signal.addEventListener('abort', abortChat);
        const chatPromise = ollama.chat(
          {
            ...request,
            stream: true
          } as ChatRequest & { stream: true },
          chatController.signal
        );

        const postTimeoutMs = attemptTimeoutMs;
        let postTimeoutId: ReturnType<typeof setTimeout> | undefined;
        // Track the abort listener so the finally block can remove it on the
        // normal chatPromise-wins path. { once: true } only auto-removes on
        // actual abort; without this the listener stays on the retryChat-
        // reused signal and accumulates across attempts / hint-round retries.
        let postAbortListener: (() => void) | undefined;
        const postRacePromise = new Promise<never>((_, reject) => {
          postTimeoutId = setTimeout(() => {
            const timeoutError = new StreamTimeoutError(
              `Ollama POST timed out after ${postTimeoutMs}ms (connection hang)`,
              'first-token'
            );
            // Record the reason BEFORE rejecting, so a fetch rejection that
            // outruns this rejection still resolves (via connect()'s
            // describeConnectFailure) to this descriptive error instead of a
            // bare `AbortError: This operation was aborted`.
            chatController.abort(timeoutError);
            reject(timeoutError);
          }, postTimeoutMs);
          if (signal) {
            postAbortListener = () => {
              if (postTimeoutId) clearTimeout(postTimeoutId);
              reject(new StreamAbortedError());
            };
            signal.addEventListener('abort', postAbortListener, { once: true });
          }
        });

        let stream;
        try {
          stream = await Promise.race([chatPromise, postRacePromise]);
        } catch (raceErr) {
          // Abort now, not only if the pending connection eventually yields a
          // stream. Suppress its expected post-abort rejection.
          chatController.abort(raceErr);
          chatPromise.catch(() => {});
          throw raceErr;
        } finally {
          if (postTimeoutId) clearTimeout(postTimeoutId);
          if (signal && postAbortListener) signal.removeEventListener('abort', postAbortListener);
          if (signal) signal.removeEventListener('abort', abortChat);
        }

        const chunks = await collectStream<ChatResponse>(stream, () => stream.abort(), {
          // Stall observability: tag every PROGRESS/STALL/TTFT line with the
          // model and attempt so a cloud-model silent hang (e.g.
          // mimo-v2.6-pro:cloud sitting >300s with no token) is identifiable
          // in the log and attributable to a specific attempt.
          obs: { attempt, model: request.model ?? getChatModel() },
          firstTokenTimeoutMs: attemptTimeoutMs,
          tokenLivenessTimeoutMs: attemptLivenessMs,
          signal,
          // Phase-aware liveness: thinking chunks (message.thinking only)
          // get a wider window than response chunks (message.content).
          // The thinking process is slower with longer intermissions, so a
          // normal server-side scheduling pause during reasoning should not
          // kill the stream. A chunk carrying response content (with or
          // without thinking) uses the tighter response window — the model
          // is producing visible output and should keep flowing. A chunk
          // carrying neither (e.g. a done-only terminator) returns undefined
          // so the current window is preserved.
          livenessMsForChunk: (chunk) => {
            const msg = chunk.message;
            if (!msg) return undefined;
            const hasResponse = !!msg.content;
            const hasThinking = !!(msg.thinking as string | undefined);
            if (hasResponse) return attemptLivenessMs;
            if (hasThinking) return attemptThinkingLivenessMs;
            return undefined;
          },
          // Feed each chunk's content + thinking text into the spinner's
          // live token counter so the "thinking... (Xs, Y tokens)" suffix
          // updates every frame. The inter-token liveness window is applied
          // by collectStream itself (phase-aware via livenessMsForChunk
          // above); responseTimeoutMs is no longer a total cap — it remains
          // only as the first-token escalation ceiling.
          onChunk: (chunk) => {
            const msg = chunk.message;
            if (!msg) return;
            let delta = 0;
            if (msg.content) delta += estimateTextTokens(msg.content);
            if (msg.thinking) delta += estimateTextTokens(msg.thinking as string);
            if (delta > 0) updateSpinnerTokens(delta);
          }
        });

        const response = reconstructResponse(chunks, request.model);
        return response;
      } catch (e) {
        if (e instanceof StreamAbortedError) throw e;
        // Same conversion as deepseek.ts: a caller abort can reach here as a
        // raw `DOMException: AbortError` (e.g. when the POST already resolved
        // and the stream is read directly), and since cancellation became
        // structural `isTransientError` no longer lets it fall through to the
        // next attempt's `signal.aborted` check.
        if (signal?.aborted) throw new StreamAbortedError(e);
        // Normalize undici's bare `TypeError: terminated` (mid-stream socket
        // close) into a descriptive error isTransientError() recognizes, so
        // the retry loop covers it instead of rethrowing on the first attempt.
        const err = normalizeFetchError(e);

        if (err instanceof StreamTimeoutError) {
          lastError = err;
        } else if (!isTransientError(err)) {
          throw err;
        } else {
          lastError = err instanceof Error ? err : new Error(String(err));
        }

        const isLastAttempt = attempt > cfg.maxRetries;
        if (!isLastAttempt) {
          const delay = calculateDelay(attempt, cfg);
          agentIO.verbose(
            'ollama',
            `Attempt ${attempt}/${cfg.maxRetries + 1} failed: ${lastError.message}. Retrying in ${delay}ms...`
          );
          await sleep(delay, signal);
        }
      }
    }

    throw lastError || new Error('All retry attempts failed');
  } finally {
    if (spinnerStarted) stopSpinner();
  }
}

// ─── retryMultipleChoice ────────────────────────────────────────────────

export async function retryMultipleChoice(
  request: Omit<ChatRequest, 'stream'>,
  choices: string[],
  config?: Partial<RetryConfig> & { signal?: AbortSignal }
): Promise<string | null> {
  const cfg = { ...DEFAULT_RETRY_CONFIG, ...config };
  const validChoices = choices.map((c) => c.toUpperCase());

  for (let attempt = 1; attempt <= cfg.maxRetries + 1; attempt++) {
    if (config?.signal?.aborted) {
      return null;
    }

    try {
      const response = await retryChat(request, { ...config, noSpinner: true });
      const content = response.message?.content?.trim().toUpperCase() || '';

      for (const choice of validChoices) {
        if (content === choice || content.includes(choice)) {
          return choice;
        }
      }

      if (attempt <= cfg.maxRetries) {
        const delay = calculateDelay(attempt, cfg);
        if (request.messages && request.messages.length > 0) {
          const lastMessage = request.messages[request.messages.length - 1];
          if (lastMessage && lastMessage.role === 'user') {
            lastMessage.content += `\n\nYour previous response was invalid. You must respond with exactly one of: ${validChoices.join(', ')}. No other text.`;
          }
        }
        await sleep(delay);
      }
    } catch {
      if (attempt <= cfg.maxRetries) {
        const delay = calculateDelay(attempt, cfg);
        await sleep(delay);
      }
    }
  }

  return null;
}

// ─── Auxiliary (gated capabilities) ─────────────────────────────────────

/**
 * Web search through the host-aware Ollama web client.
 */
export async function webSearch(query: string, signal?: AbortSignal): Promise<WebSearchResult[]> {
  return retryWithBackoff(
    async () => {
      const response = await ollamaWeb.webSearch({ query }, signal);
      return response.results || [];
    },
    { maxRetries: 2, signal }
  );
}

/**
 * Web fetch through the host-aware Ollama web client.
 */
export async function webFetch(url: string, signal?: AbortSignal): Promise<WebFetchResponse> {
  return retryWithBackoff(
    async () => {
      return ollamaWeb.webFetch({ url }, signal);
    },
    { maxRetries: 2, signal }
  );
}

/**
 * Image description via the Ollama vision model.
 *
 * The owned HTTP transport exposes abort() on its stream; retryChat threads
 * ESC and watchdog cancellation into that controller. Vision inherits the same
 * POST race, stream liveness checks, and retry behavior as ordinary chat.
 *
 * The fix: route through `retryChat` (stream:true) so imgDescribe inherits
 * the same robustness the main chat loop enjoys — the per-attempt POST-race
 * timeout (escalateFirstTokenTimeout), the `collectStream` watchdog
 * (first-token + response timeouts), ESC-abort via the threaded signal, and
 * retry-with-backoff on transient errors. This also fixes the latent
 * read_picture cache-miss path, which calls core.imgDescribe → here.
 *
 * @param image - Base64-encoded image string
 * @param prompt - Custom prompt for the vision model
 * @param signal - Optional AbortSignal for ESC handling (threaded from the
 *   tool handler's signal via core.imgDescribe)
 * @param secondImage - Optional second image (base64) appended AFTER `image` in
 *   the same message. Ollama decodes `images[]` in order, so the diff frame the
 *   prompt refers to as "image 2" really is the second one.
 * @returns The vision model's text description of the image
 */
/**
 * One shot image description (Ollama).
 *
 * @param image - Base64-encoded image string
 * @param prompt - Custom prompt for the vision model
 * @param signal - Optional AbortSignal for ESC handling (threaded from the
 *   tool handler's signal via core.imgDescribe)
 * @param secondImage - Optional second image (base64) appended AFTER `image` in
 *   the same message. Ollama decodes `images[]` in order, so the diff frame the
 *   prompt refers to as "image 2" really is the second one.
 * @param jsonSchema - Optional schema sent as Ollama's `format`. The server
 *   constrains the generated text to it; the caller still parses defensively,
 *   because a schema is a constraint, not a guarantee.
 * @returns The vision model's raw text content (JSON when `jsonSchema` is set)
 */
export async function imgDescribe(
  image: string,
  prompt?: string,
  signal?: AbortSignal,
  secondImage?: string,
  jsonSchema?: object
): Promise<string> {
  // noSpinner: the tool handler / core wrapper already briefs progress; a
  // second spinner would visually conflict with the parent "Thinking" one.
  const response = await retryChat(
    {
      model: getVisionModel(),
      // Reasoning is wasted work for a description call: the vision model is
      // asked one focused question, its answer is consumed verbatim, and a
      // thinking pass only adds latency and tokens (it also makes the
      // spinner-less timeout windows harder to tune). Pinned here rather than
      // relying on retryChat's default so the vision path keeps holding it if
      // that default ever changes. DeepSeek maps `think: false` to
      // `thinking: {type:'disabled'}` — the same pin, provider-neutral.
      think: false,
      // Ollama's `format` constrains generation to this schema. When absent
      // (a caller that wants prose) the request is byte-identical to before.
      ...(jsonSchema ? { format: jsonSchema } : {}),
      messages: [
        {
          role: 'user',
          content: prompt || 'Describe this image in detail.',
          images: secondImage ? [image, secondImage] : [image]
        }
      ]
    },
    { signal, noSpinner: true }
  );

  return response.message?.content || 'No description returned from vision model.';
}

/**
 * Structured chat with JSON format enforcement (Ollama-specific).
 */
export async function structuredChat(
  messages: { role: string; content: string }[],
  format: object
): Promise<ChatResponse> {
  return ollama.chat({
    model: getChatModel(),
    messages: messages as ChatRequest['messages'],
    format,
    options: { temperature: 0 }
  });
}

// ─── Health check ─────────────────────────────────────────────────────────

export async function healthCheck(tokenThreshold: number): Promise<HealthCheckResult> {
  try {
    await ollama.list();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Cannot connect to Ollama at ${OLLAMA_HOST}. ${msg}. Make sure Ollama is running.`
    };
  }

  try {
    const modelInfo = await ollama.show(getChatModel());

    startSpinner('Powered by Ollama. Initializing');
    const startTime = Date.now();

    // Pass model_info to probeModel so the LLM can parse it for context_length.
    // Keys are architecture-dependent (e.g. glm5.context_length, qwen3.context_length),
    // so the LLM is best placed to identify the right key. Fails fast if extraction fails.
    const { contextLength, motd } = await probeModel(
      retryChat,
      getChatModel(),
      modelInfo.model_info as unknown as Record<string, unknown> | undefined
    );

    stopSpinner();
    const elapsed = Date.now() - startTime;
    console.log(`[ollama] Health check passed (${elapsed}ms)`);
    console.log(chalk.cyan(`✨ ${motd}`));

    const maxThreshold = Math.floor(contextLength * 0.8);
    if (tokenThreshold > maxThreshold) {
      return {
        ok: false,
        error: `TOKEN_THRESHOLD (${tokenThreshold}) exceeds 80% of model context length (${contextLength}). Reduce TOKEN_THRESHOLD to ${maxThreshold} or less.`
      };
    }

    // Probe embedding model (required for wiki/RAG/skill matching). A
    // failure is a WARNING, not a hard error — the agent can still run
    // chat-only; RAG features just fail at first use with an actionable hint.
    const embeddingWarning = await probeEmbeddingModel();

    // Assemble warnings: vision-model absence + embedding probe failure.
    // This health check only runs under API_PROVIDER=ollama (chat-provider.ts
    // dispatches to deepseek.healthCheck for the DeepSeek provider), so it
    // speaks only the Ollama vision var — no provider branch belongs here.
    const warnings: string[] = [];
    if (!isVisionEnabled()) {
      warnings.push(
        'OLLAMA_VISION_MODEL is not set. Vision features (screen/read_picture tools) are disabled.',
        'Set it to a vision model (e.g., OLLAMA_VISION_MODEL=gemma4:31b-cloud) or "none" to dismiss this warning.'
      );
    }
    if (embeddingWarning) {
      warnings.push(embeddingWarning);
    }
    // Hint-model typo guard: the hint round is the ONLY caller of this model,
    // so a wrong name surfaces first as a failed hint at the worst moment.
    // A warning, never fatal — the chat path is unaffected.
    const hintModel = getHintModel();
    if (hintModel !== getChatModel()) {
      warnings.push(
        `The hint round will use OLLAMA_HINT_MODEL=${hintModel} instead of OLLAMA_MODEL (${getChatModel()}).`,
        "If that model is not pulled, the hint round will fail; run 'ollama list' to verify it."
      );
    }

    return {
      ok: true,
      warnings: warnings.length > 0 ? warnings : undefined,
      modelInfo: {
        name: getChatModel(),
        contextLength,
        family: modelInfo.details?.family,
        parameterSize: modelInfo.details?.parameter_size
      }
    };
  } catch (err) {
    stopSpinner();
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Model '${getChatModel()}' not found or unavailable. ${msg}. Run 'ollama list' to see available models.`
    };
  }
}
