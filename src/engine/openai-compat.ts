/**
 * openai-compat.ts - the shared OpenAI wire transport.
 *
 * Every OpenAI-compatible endpoint (chat/completions with SSE streaming,
 * Bearer auth, streamed `tool_calls` fragments, `image_url` content blocks)
 * needs the same code: a frame iterator, a tool-call reassembler, and the
 * retry/liveness loop. That code lives here once and is parameterised by a
 * {@link ProviderProfile}, so a provider module is a PROFILE plus only the
 * differences its server actually has — never a second copy of the wire.
 *
 * What a profile does NOT carry: vendor request-body keys (`thinking`,
 * `reasoning_effort`, `max_tokens`, `response_format`) and vendor endpoints
 * (`/responses`). Both live in the provider that owns them; the profile owns
 * endpoint, credentials, identity and model resolution.
 *
 * A provider is a capability profile — endpoint + wire shape + auth + model
 * lifecycle — not a vendor name.
 */

import type { ChatRequest, ChatResponse, ProviderMessage, ProviderToolCall } from './provider-types.js';
import type { Message } from '../types.js';
import { agentIO } from '../loop/agent-io.js';
import {
  collectStream,
  isTransientError,
  calculateDelay,
  escalateFirstTokenTimeout,
  sleep,
  startSpinner,
  stopSpinner,
  updateSpinnerTokens,
  StreamAbortedError,
  StreamTimeoutError,
  normalizeFetchError,
  DEFAULT_RETRY_CONFIG,
  DEFAULT_TOKEN_LIVENESS_TIMEOUT_MS,
  DEFAULT_THINKING_LIVENESS_TIMEOUT_MS,
  type RetryConfig,
  type RetryChatRequest,
  type RetryChatConfig
} from './chat-helpers.js';
import { estimateTextTokens } from '../utils/token.js';
import { filetypeinfo } from '../utils/magic-bytes.js';

// ============================================================================
// ProviderProfile — what a provider declares, not what the transport assumes
// ============================================================================

/**
 * Everything the shared transport needs to talk to one OpenAI-compatible
 * server. Read through {@link getProfile} on every request, never captured at
 * import time, so a provider can resolve its model during its health check and
 * have later requests use it.
 */
export interface ProviderProfile {
  /** Human name used in spinner text and error messages. */
  label: string;
  /** Base URL, no trailing slash (e.g. `https://api.deepseek.com`). */
  host: string;
  /** Bearer token sent on every request. */
  apiKey: string;
  /** Env var the key comes from; named in {@link MissingCredentialError}. */
  keyEnvName?: string;
  /**
   * Refuse to send a request when {@link apiKey} is empty. Providers whose
   * server always requires a key set this so a missing key fails loudly at the
   * first request instead of being sent as an empty `Bearer `.
   */
  authRequired: boolean;
  /** Model id sent in the request body. */
  model: string;
  /** Spinner text shown while waiting for the first attempt. */
  waitingText: string;
  /**
   * Optional per-attempt hook that mutates the request body before it is sent.
   * This is where a provider adds its own wire keys (`thinking`,
   * `reasoning_effort`, `max_tokens`, `response_format`) — the shared
   * transport never invents a vendor field.
   */
  extendBody?: (body: Record<string, unknown>, request: RetryChatRequest) => void;
}

/** Thrown when a provider that requires credentials has none. */
export class MissingCredentialError extends Error {
  constructor(
    readonly envName: string,
    label: string
  ) {
    super(`${envName} is not set. ${label} requires an API key on every request — set ${envName} in .mycc/.env.`);
    this.name = 'MissingCredentialError';
  }
}

// ============================================================================
// Message Normalization (Ollama format → OpenAI format)
// ============================================================================

export interface NormalizedMessage extends Omit<ProviderMessage, 'content' | 'tool_calls'> {
  content: string | ContentBlock[];
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: ProviderToolCall[];
}

/**
 * OpenAI-compatible content block (used for multimodal image input):
 * a `text` block or an `image_url` block whose `image_url.url` is a base64
 * data URL.
 */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'original' | 'auto' } };

export function normalizeMessage(msg: ProviderMessage): NormalizedMessage {
  // The codebase uses the extended `Message` type which adds tool_call_id + reasoning_content
  const extended = msg as Message;

  const normalized: NormalizedMessage = {
    role: extended.role,
    content: extended.content
  };

  if (extended.tool_call_id) {
    normalized.tool_call_id = extended.tool_call_id;
  }
  if (extended.reasoning_content) {
    normalized.reasoning_content = extended.reasoning_content;
  }

  // Ollama `thinking` → OpenAI-compatible `reasoning_content` (if none given)
  if (!normalized.reasoning_content && extended.thinking) {
    normalized.reasoning_content = extended.thinking;
  }

  // Tool calls on assistant messages — arguments must be JSON strings on the wire
  if (extended.tool_calls && extended.tool_calls.length > 0) {
    normalized.tool_calls = extended.tool_calls.map((tc) => ({
      ...tc,
      type: (tc as unknown as Record<string, unknown>).type || 'function',
      function: {
        ...tc.function,
        arguments:
          typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments)
      }
    })) as unknown as ProviderToolCall[];

    // Thinking-enabled servers require reasoning_content on ALL assistant
    // messages carrying tool_calls, including ones from before the mode switch.
    if (!normalized.reasoning_content) {
      normalized.reasoning_content = '';
    }
  }

  return normalized;
}

/**
 * Rewrite messages for the wire: a message carrying an Ollama-style `images[]`
 * array (used by `imgDescribe`) becomes an OpenAI block array — one text block
 * plus one `image_url` block per image. Images are only valid on `user`
 * messages, which is how `imgDescribe` builds its request.
 */
export function toWireMessages(messages: ProviderMessage[]): NormalizedMessage[] {
  return messages
    .filter((m): m is ProviderMessage => !!m && typeof m === 'object' && m.role !== undefined)
    .map((m) => {
      const extended = m as Message & { images?: string[]; imageMime?: string };
      const images = (m as { images?: string[] }).images;
      if (images && images.length > 0) {
        const mime = extended.imageMime || 'image/jpeg';
        const blocks: ContentBlock[] = [
          { type: 'text', text: typeof m.content === 'string' ? m.content : '' },
          ...images.map((img): ContentBlock => ({
            type: 'image_url',
            image_url: { url: `data:${mime};base64,${img}`, detail: 'auto' }
          }))
        ];
        return { role: extended.role, content: blocks } as NormalizedMessage;
      }
      return normalizeMessage(m);
    });
}

// ============================================================================
// Wire types
// ============================================================================

export interface ToolCallDelta {
  index?: number;
  id?: string;
  type?: 'function';
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface StreamChunk {
  choices?: Array<{
    index: number;
    delta?: {
      role?: string;
      content?: string;
      reasoning_content?: string;
      tool_calls?: ToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
}

// ============================================================================
// SSE Streaming via fetch()
// ============================================================================

class FetchAsyncIterable implements AsyncIterable<StreamChunk> {
  constructor(
    private reader: ReadableStreamDefaultReader<Uint8Array>,
    private abortFn: () => void
  ) {}

  abort(): void {
    this.abortFn();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await this.reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;

          const data = trimmed.slice(6);
          if (data === '[DONE]') return;

          try {
            yield JSON.parse(data);
          } catch {
            // Skip unparseable lines
          }
        }
      }
    } finally {
      this.reader.releaseLock();
    }
  }
}

/** POST a streaming chat request to `${profile.host}/chat/completions`. */
export async function openaiChat(
  body: Record<string, unknown>,
  profile: ProviderProfile,
  signal?: AbortSignal
): Promise<FetchAsyncIterable> {
  const p = profile;
  if (p.authRequired && !p.apiKey) {
    throw new MissingCredentialError(p.keyEnvName ?? 'API key', p.label);
  }

  const response = await fetch(`${p.host}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${p.apiKey}`
    },
    body: JSON.stringify(body),
    signal
  });

  if (!response.ok) {
    let errorBody = '';
    try {
      errorBody = await response.text();
    } catch {
      // ignore
    }
    throw new Error(`${p.label} API error ${response.status}: ${errorBody.slice(0, 500)}`);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error(`${p.label} API returned empty response body`);
  }

  return new FetchAsyncIterable(reader, () => reader.cancel());
}

// ============================================================================
// Chunk Reconstruction
// ============================================================================

type ProviderToolArgs = ProviderToolCall['function']['arguments'];

/**
 * Parse accumulated tool-call argument fragments into an object.
 *
 * Servers stream `function.arguments` as incremental string fragments that are
 * concatenated across chunks. If the stream ends prematurely (connection drop,
 * or a `finish_reason='length'` max_tokens cap), the accumulated string is
 * incomplete JSON and `JSON.parse` throws `SyntaxError: Unterminated string in
 * JSON ...`.
 *
 * Left unguarded, that SyntaxError is NOT matched by `isTransientError()` (the
 * message contains neither "premature" nor any network pattern), so `retryChat`
 * treats it as fatal and re-throws immediately — the user sees the raw
 * `Retry? [Y/n]` prompt instead of an automatic retry.
 *
 * We wrap the parse and, on failure, throw an error whose message includes
 * "premature close" so `isTransientError()` classifies it as transient and
 * `retryChat` auto-retries (a fresh stream usually completes successfully).
 */
export function safeParseToolArgs(args: string, label = 'API'): ProviderToolArgs {
  try {
    return JSON.parse(args) as ProviderToolArgs;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${label} stream truncated: tool call arguments are incomplete JSON (${detail}). ` +
        `Likely finish_reason='length' or connection drop (premature close).`,
      { cause: err }
    );
  }
}

export function reconstructResponse(chunks: StreamChunk[], model: string, label = 'API'): ChatResponse {
  const contentParts: string[] = [];
  const reasoningParts: string[] = [];
  let finishReason = '';
  const toolCallBuilders = new Map<
    number,
    {
      id: string;
      type: string;
      functionName: string;
      functionArgs: string;
    }
  >();

  for (const chunk of chunks) {
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;

    if (delta?.content) {
      contentParts.push(delta.content);
    }
    if (delta?.reasoning_content) {
      reasoningParts.push(delta.reasoning_content);
    }
    if (choice?.finish_reason) {
      finishReason = choice.finish_reason;
    }

    if (delta?.tool_calls) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let builder = toolCallBuilders.get(idx);
        if (!builder) {
          builder = { id: '', type: 'function', functionName: '', functionArgs: '' };
          toolCallBuilders.set(idx, builder);
        }
        if (tc.id) builder.id = tc.id;
        if (tc.type) builder.type = tc.type;
        if (tc.function?.name) builder.functionName = tc.function.name;
        if (tc.function?.arguments) builder.functionArgs += tc.function.arguments;
      }
    }
  }

  const sortedBuilders = [...toolCallBuilders.entries()].sort(([a], [b]) => a - b).map(([, b]) => b);

  // Detect max_tokens truncation BEFORE attempting to parse tool-call
  // arguments. When finish_reason='length', the stream was cut off mid-
  // generation and the accumulated argument fragments are almost certainly
  // incomplete JSON. Surfacing this as a transient error (the message includes
  // "premature close" so isTransientError() matches) lets retryChat auto-retry
  // with a fresh stream instead of failing inside safeParseToolArgs or —
  // worse — silently returning truncated arguments.
  if (finishReason === 'length') {
    throw new Error(
      `${label} response truncated (finish_reason='length'): max_tokens limit ` +
        `hit mid-generation (premature close). Tool call arguments may be incomplete.`
    );
  }

  const toolCalls: ChatResponse['message']['tool_calls'] =
    sortedBuilders.length > 0
      ? sortedBuilders.map((b) => ({
          id: b.id,
          type: b.type as 'function',
          function: {
            name: b.functionName,
            arguments: b.functionArgs ? safeParseToolArgs(b.functionArgs, label) : {}
          }
        }))
      : undefined;

  return {
    model,
    created_at: new Date(),
    message: {
      role: 'assistant' as const,
      content: contentParts.join(''),
      ...(reasoningParts.length > 0 ? { reasoning_content: reasoningParts.join('') } : {}),
      ...(toolCalls ? { tool_calls: toolCalls } : {})
    },
    done: true,
    done_reason: finishReason,
    total_duration: 0,
    load_duration: 0,
    prompt_eval_count: 0,
    prompt_eval_duration: 0,
    eval_count: 0,
    eval_duration: 0
  };
}

// ============================================================================
// Retry loop
// ============================================================================

/**
 * Run one streaming chat with retries, liveness watchdogs and a spinner.
 *
 * Provider-specific request keys are added by `profile.extendBody`; everything
 * else here is wire-agnostic and identical for every OpenAI-compatible server.
 */
export async function retryOpenaiChat(
  request: RetryChatRequest,
  getProfile: () => ProviderProfile,
  config?: RetryChatConfig
): Promise<ChatResponse> {
  const cfg = { ...DEFAULT_RETRY_CONFIG, ...config };
  const signal = config?.signal;
  const neglected = config?.neglected ?? false;
  const noSpinner = config?.noSpinner ?? false;
  let lastError: Error | null = null;

  const profile = getProfile();

  let spinnerStarted = false;
  if (!noSpinner) {
    startSpinner(neglected ? 'Hold on' : profile.waitingText);
    spinnerStarted = true;
  }

  try {
    for (let attempt = 1; attempt <= cfg.maxRetries + 1; attempt++) {
      if (signal?.aborted) throw new StreamAbortedError();

      if (attempt > 1) {
        agentIO.verbose('openai', `Retry attempt ${attempt}/${cfg.maxRetries + 1}`);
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
      // progressively more room to ride through a pause.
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
          'openai',
          `Escalating first-token timeout to ${attemptTimeoutMs}ms, liveness (response) to ${attemptLivenessMs}ms, liveness (thinking) to ${attemptThinkingLivenessMs}ms for attempt ${attempt}`
        );
      }

      try {
        const messages = toWireMessages(request.messages || []);

        const body: Record<string, unknown> = {
          model: request.model || profile.model,
          messages,
          stream: true
        };

        if (request.tools && request.tools.length > 0) {
          body.tools = request.tools as unknown[];
        }

        // tool_choice is canonical; retain the legacy camelCase alias.
        const toolChoice = request.tool_choice ?? (request as Record<string, unknown>).toolChoice;
        if (toolChoice) {
          body.tool_choice = toolChoice;
        }

        // The provider owns its own wire keys.
        profile.extendBody?.(body, request);

        const stream = await openaiChat(body, profile, signal);

        const chunks = await collectStream<StreamChunk>(stream, () => stream.abort(), {
          firstTokenTimeoutMs: attemptTimeoutMs,
          tokenLivenessTimeoutMs: attemptLivenessMs,
          signal,
          // Phase-aware liveness: thinking chunks (delta.reasoning_content
          // only) get a wider window than response chunks (delta.content). A
          // chunk carrying neither keeps the current window.
          livenessMsForChunk: (chunk) => {
            const delta = chunk.choices?.[0]?.delta;
            if (!delta) return undefined;
            if (delta.content) return attemptLivenessMs;
            if (delta.reasoning_content) return attemptThinkingLivenessMs;
            return undefined;
          },
          // Feed content + reasoning text into the spinner's live token counter.
          onChunk: (chunk) => {
            const delta = chunk.choices?.[0]?.delta;
            if (!delta) return;
            let tokens = 0;
            if (delta.content) tokens += estimateTextTokens(delta.content);
            if (delta.reasoning_content) tokens += estimateTextTokens(delta.reasoning_content);
            if (tokens > 0) updateSpinnerTokens(tokens);
          }
        });

        return reconstructResponse(chunks, String(body.model), profile.label);
      } catch (e) {
        if (e instanceof StreamAbortedError) throw e;
        // A caller abort surfaces here as a raw `DOMException: AbortError`
        // (the transport fetches with the caller's signal directly). Convert it
        // BEFORE the transient check: cancellation is structural and must
        // unwind the shutdown path as a StreamAbortedError, never as a fault.
        if (signal?.aborted) throw new StreamAbortedError(e);
        // Normalize undici's bare `TypeError: terminated` (mid-stream socket
        // close) into a descriptive error isTransientError() recognizes.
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
            'openai',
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

// ============================================================================
// Multiple choice
// ============================================================================

/**
 * Ask a multiple-choice question and return the matched option (upper-cased),
 * or null when no option was selected within the retry budget.
 */
export async function retryOpenaiMultipleChoice(
  request: Omit<ChatRequest, 'stream'>,
  choices: string[],
  retryChatFn: (request: RetryChatRequest, config?: RetryChatConfig) => Promise<ChatResponse>,
  config?: Partial<RetryConfig> & { signal?: AbortSignal }
): Promise<string | null> {
  const cfg = { ...DEFAULT_RETRY_CONFIG, ...config };
  const validChoices = choices.map((c) => c.toUpperCase());

  for (let attempt = 1; attempt <= cfg.maxRetries + 1; attempt++) {
    if (config?.signal?.aborted) {
      return null;
    }

    try {
      const response = await retryChatFn(request, { ...config, noSpinner: true });
      const content = (response.message?.content || '').trim().toUpperCase();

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

// ============================================================================
// Vision
// ============================================================================

/**
 * Sniff the image MIME type from a base64 payload's magic bytes, reusing the
 * project's shared `magic-bytes` table (single source of truth — the same
 * signature list `read.ts` uses for text/binary detection). Falls back to
 * image/jpeg when the header is unrecognised — a mislabel is harmless because
 * OpenAI-compatible servers sniff the real bytes.
 *
 * Only PNG/JPEG/GIF/WebP ever reach here: those are the formats the vision
 * pipeline (read_picture/screen) can produce. A format the pipeline cannot
 * decode is rejected earlier at the tool layer with a clear message.
 */
export function sniffImageMime(base64: string): string {
  try {
    // Decode only the first bytes needed for magic-number checks.
    const head = Buffer.from(base64.slice(0, 32), 'base64');
    const info = filetypeinfo(head);
    return info[0]?.mime ?? 'image/jpeg';
  } catch {
    return 'image/jpeg';
  }
}

/**
 * Describe an image (or an image pair) through the vision model.
 *
 * `think: false` is required: a description needs no reasoning pass. The
 * profile's `extendBody` translates the flag into the provider's own wire keys.
 *
 * @param image - Base64-encoded image string
 * @param visionModel - Model that answers the description request
 * @param prompt - Custom prompt for the vision model
 * @param retryChatFn - The provider's retry loop (injected to avoid an import cycle)
 * @param signal - Optional AbortSignal for ESC handling
 * @param secondImage - Optional second image (base64) appended AFTER `image` in
 *   the same message. The provider decodes `images[]` in order, so the diff
 *   frame the prompt refers to as "image 2" really is the second one.
 * @param jsonSchema - Optional schema. An OpenAI-compatible server takes only
 *   `response_format: {type:'json_object'}` (the profile maps `request.format`
 *   to it), so the schema's content must ALSO be stated in the prompt by the
 *   caller; this param only turns the JSON mode on.
 * @returns The vision model's raw text content (JSON when `jsonSchema` is set)
 */
export async function openaiImgDescribe(
  image: string,
  visionModel: string,
  prompt: string | undefined,
  retryChatFn: (request: RetryChatRequest, config?: RetryChatConfig) => Promise<ChatResponse>,
  signal?: AbortSignal,
  secondImage?: string,
  jsonSchema?: object
): Promise<string> {
  const text = prompt || 'Describe this image in detail.';
  const mime = sniffImageMime(image);

  const response = await retryChatFn(
    {
      model: visionModel,
      think: false,
      ...(jsonSchema ? { format: jsonSchema } : {}),
      messages: [
        {
          role: 'user',
          // Keep the text prompt so normalizeMessage still has a string to work
          // with when building the block array.
          content: text,
          // Synthetic fields consumed by toWireMessages: `images[]` triggers
          // multimodal block emission, `imageMime` sets the data-URL media type.
          images: secondImage ? [image, secondImage] : [image],
          imageMime: mime
        } as ProviderMessage
      ]
    } as RetryChatRequest,
    { signal, noSpinner: true }
  );

  return response.message?.content || 'No description returned from vision model.';
}

// ============================================================================
// Structured output
// ============================================================================

/**
 * One-shot non-streaming JSON-object request with its own timeout/backoff.
 *
 * Deliberately does NOT go through the streaming retry loop: servers that
 * support `response_format:{type:'json_object'}` answer in a single body, and a
 * non-streaming call cannot stall mid-frame.
 */
export async function openaiStructuredChat(
  messages: { role: string; content: string }[],
  profile: ProviderProfile,
  options?: { signal?: AbortSignal; timeoutMs?: number; maxRetries?: number }
): Promise<ChatResponse> {
  const timeoutMs = options?.timeoutMs ?? 60000;
  const maxRetries = options?.maxRetries ?? 2;

  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Combine the caller's signal with a timeout signal so a hung API call can
    // be aborted (ESC via caller signal, or the built-in timeout).
    // AbortSignal.any() is available on Node 20.3+; the project targets Node 20+.
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (options?.signal) signals.push(options.signal);
    const combinedSignal = AbortSignal.any(signals);

    try {
      const response = await fetch(`${profile.host}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${profile.apiKey}`
        },
        body: JSON.stringify({
          model: profile.model,
          messages,
          response_format: { type: 'json_object' },
          stream: false
        }),
        signal: combinedSignal
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`${profile.label} API error ${response.status}: ${text.slice(0, 500)}`);
      }

      const data = await response.json();
      const choice = data.choices?.[0];

      return {
        model: data.model || profile.model,
        created_at: new Date(),
        message: {
          role: 'assistant' as const,
          content: choice?.message?.content || ''
        },
        done: true,
        done_reason: choice?.finish_reason || 'stop',
        total_duration: 0,
        load_duration: 0,
        prompt_eval_count: data.usage?.prompt_tokens || 0,
        prompt_eval_duration: 0,
        eval_count: data.usage?.completion_tokens || 0,
        eval_duration: 0
      };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      // Don't retry on caller abort — propagate immediately.
      if (options?.signal?.aborted) throw lastError;
      // Don't retry on non-transient 4xx errors (bad request, auth).
      if (err instanceof Error && new RegExp(`${profile.label} API error 4\\d\\d`).test(err.message)) {
        throw err;
      }
      if (attempt < maxRetries) {
        // Linear backoff: 1s, 2s, ...
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }
  throw lastError || new Error('structuredChat: all retries exhausted');
}
