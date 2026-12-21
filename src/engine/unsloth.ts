/**
 * unsloth.ts - Unsloth Studio provider
 *
 * Unsloth Studio (`unsloth studio --api-only -H 127.0.0.1 -p 8888`) speaks the
 * OpenAI wire: `POST /v1/chat/completions` with SSE streaming, `tools` /
 * `tool_choice` "exactly as OpenAI", `image_url` content blocks, and
 * `GET /v1/models`. Everything wire-level therefore comes from
 * `openai-compat.ts`; this module only declares the profile plus the two facts
 * that are Studio's own.
 *
 * What is genuinely Studio's:
 *
 * 1. **`model` is a label, not a selector.** The server is single-model: any
 *    name serves whatever GGUF is loaded, and model switching happens only when
 *    the user enables "Switch model by request" in the UI (off by default).
 *    `UNSLOTH_MODEL` is therefore a FALLBACK LABEL — the identity shown in the
 *    banner and sent in the body — not a way to pick a model. Resolution order:
 *    `UNSLOTH_MODEL`, then the single `loaded` model reported by
 *    `GET /v1/models`, then a fixed placeholder.
 *
 * 2. **Auth is required by default.** Keys are minted in Settings → API and are
 *    sent as `Authorization: Bearer sk-unsloth-…` on every request; a revoked
 *    key answers 401. `authRequired` is therefore true, so a missing
 *    `UNSLOTH_API_KEY` fails loudly at the first request (with the variable
 *    named) instead of being sent as an empty `Bearer `.
 *
 * Readiness is `GET /v1/models` (+ the per-model `loaded` flag), which is the
 * documented check; the `/v1/status` and `/v1/load` aliases exist but are
 * unadvertised router mounts, so no probe depends on them.
 */

import chalk from 'chalk';
import type { ChatRequest, ChatResponse, WebSearchResult, WebFetchResponse } from './provider-types.js';
import type { RetryConfig, RetryChatRequest, RetryChatConfig } from './chat-helpers.js';
import { stopSpinner, startSpinner } from './chat-helpers.js';
import { probeEmbeddingModel, type HealthCheckResult } from './health-check.js';
import { isVisionEnabled } from '../config.js';
import {
  openaiImgDescribe,
  openaiStructuredChat,
  retryOpenaiChat,
  retryOpenaiMultipleChoice,
  type ProviderProfile
} from './openai-compat.js';

// ============================================================================
// Configuration
// ============================================================================

/** Label used when neither `UNSLOTH_MODEL` nor a loaded model can be named. */
const FALLBACK_MODEL_LABEL = 'unsloth';

/**
 * The model label sent in the request body and shown in the banner.
 *
 * Read at call time (not captured at import) so the health check can resolve
 * the loaded model and have later requests use it.
 */
export const MODEL = process.env.UNSLOTH_MODEL || FALLBACK_MODEL_LABEL;

/**
 * Resolved model label. Set once by {@link healthCheck} from `GET /v1/models`;
 * `UNSLOTH_MODEL` always wins over the discovered name.
 */
let resolvedModel: string | undefined;

const UNSLOTH_LABEL = 'Unsloth';

/**
 * Base URL INCLUDING the API version prefix.
 *
 * The shared transport appends `/chat/completions` verbatim, which is right for
 * a host whose own base already carries the version (DeepSeek's API serves
 * `/chat/completions` at its root). Studio serves the OpenAI surface under
 * `/v1`, so the prefix belongs to THIS host value, not to the transport.
 * A configured `UNSLOTH_HOST` that already ends in `/v1` is not doubled.
 */
function getHost(): string {
  const configured = (process.env.UNSLOTH_HOST || 'http://127.0.0.1:8888').replace(/\/+$/, '');
  return configured.endsWith('/v1') ? configured : `${configured}/v1`;
}

/** Base URL for the non-chat endpoints (`/models`, outside the transport). */
function getServerHost(): string {
  return getHost().replace(/\/v1$/, '');
}

function getApiKey(): string {
  return process.env.UNSLOTH_API_KEY || '';
}

function currentModel(): string {
  return process.env.UNSLOTH_MODEL || resolvedModel || MODEL;
}

// ============================================================================
// ProviderProfile
// ============================================================================

/**
 * Studio's profile. The body keys below are the ones Studio documents as
 * accepted: `max_tokens` is sent explicitly because the server otherwise
 * inherits a legacy default that truncates large tool-call arguments, and
 * `enable_thinking: false` is the documented switch that turns off the
 * reasoning pass when the caller asked for it.
 */
export function getProfile(): ProviderProfile {
  return {
    label: UNSLOTH_LABEL,
    host: getHost(),
    apiKey: getApiKey(),
    keyEnvName: 'UNSLOTH_API_KEY',
    authRequired: true,
    model: currentModel(),
    waitingText: 'Thinking',
    extendBody: (body, request) => {
      // Studio accepts a `max_tokens` ceiling; an absent value falls back to a
      // legacy default that can truncate a large `write_file` tool call into
      // unparsable JSON.
      if (body['max_tokens'] === undefined) {
        body['max_tokens'] = 65536;
      }

      // Thinking controls: Studio documents `enable_thinking` (llama.cpp
      // relay) and also accepts `reasoning_effort`. Both are emitted so the
      // server honours whichever it prefers for the loaded template.
      if (request.think === false) {
        body['enable_thinking'] = false;
        delete body['reasoning_effort'];
      } else {
        body['enable_thinking'] = true;
        if (typeof request.think === 'string') {
          body['reasoning_effort'] = request.think;
        }
      }

      // Studio implements OpenAI's `response_format`; the caller's JSON Schema
      // travels in the prompt text.
      if (request.format) {
        body['response_format'] = { type: 'json_object' };
      }
    }
  };
}

// ============================================================================
// Chat
// ============================================================================

/** Streaming chat with retries, liveness watchdogs and a spinner. */
export async function retryChat(request: RetryChatRequest, config?: RetryChatConfig): Promise<ChatResponse> {
  return retryOpenaiChat(request, getProfile, config);
}

/** Pick one of `choices` from a multiple-choice question; null when undecided. */
export async function retryMultipleChoice(
  request: Omit<ChatRequest, 'stream'>,
  choices: string[],
  config?: Partial<RetryConfig> & { signal?: AbortSignal }
): Promise<string | null> {
  return retryOpenaiMultipleChoice(request, choices, retryChat, config);
}

/**
 * Image description via the vision model. Images travel as `image_url` content
 * blocks whose `url` is a base64 `data:` URL — the documented vision path;
 * Studio's internal `image_base64` field is not used.
 */
export async function imgDescribe(
  image: string,
  prompt?: string,
  signal?: AbortSignal,
  secondImage?: string
): Promise<string> {
  const model = process.env.UNSLOTH_VISION_MODEL || currentModel();
  return openaiImgDescribe(image, model, prompt, retryChat, signal, secondImage);
}

/** One-shot JSON-object completion (non-streaming). */
export async function structuredChat(
  messages: { role: string; content: string }[],
  _format: object,
  options?: { signal?: AbortSignal; timeoutMs?: number; maxRetries?: number }
): Promise<ChatResponse> {
  return openaiStructuredChat(messages, getProfile(), options);
}

// ============================================================================
// Web Search / Fetch
// ============================================================================

/**
 * Studio has no server-side web search comparable to DeepSeek's Responses
 * `web_search` tool: the documented server-side tools are `python`,
 * `terminal` and `web_search` ONLY as llama.cpp tool shorthands whose results
 * arrive as custom `tool_result` SSE events — not a `WebSearchResult[]`.
 * Declared `async` so the failure is a rejected promise (the CoreModule
 * contract), not a synchronous throw that escapes the caller's handler.
 */
export async function webSearch(_query: string, _signal?: AbortSignal): Promise<WebSearchResult[]> {
  throw new Error('webSearch not supported by Unsloth provider');
}

/** Web fetch is not offered by Studio. See {@link webSearch} for the shape. */
export async function webFetch(_url: string, _signal?: AbortSignal): Promise<WebFetchResponse> {
  throw new Error('webFetch not supported by Unsloth provider');
}

// ============================================================================
// Health Check
// ============================================================================

/** Context reported when `/v1/models` does not name one. */
const DEFAULT_CONTEXT_LENGTH = 32768;

interface StudioModel {
  id?: string;
  loaded?: boolean;
  context_length?: number;
  max_context_length?: number;
  quant?: string;
  display_name?: string;
}

interface StudioModelsResponse {
  data?: StudioModel[];
}

/**
 * Resolve the server's loaded model and context window, then validate the token
 * budget against it.
 *
 * The probe is the documented one — `GET /v1/models` and the per-model `loaded`
 * flag — so it keeps working if the unadvertised `/v1/status` alias is removed.
 * A reachable server with NO loaded model is a hard failure: every chat request
 * would answer 400/503 until the user loads a model in Studio.
 */
async function resolveStudioModel(): Promise<{ model: StudioModel; contextLength: number }> {
  const response = await fetch(`${getServerHost()}/v1/models`, {
    headers: getApiKey() ? { Authorization: `Bearer ${getApiKey()}` } : {},
    signal: AbortSignal.timeout(10_000)
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `Unsloth Studio rejected the credential (HTTP ${response.status}). Set UNSLOTH_API_KEY to a key minted in Settings → API (prefix sk-unsloth-).`
    );
  }
  if (!response.ok) {
    throw new Error(`GET /v1/models answered HTTP ${response.status}`);
  }

  const body = (await response.json()) as StudioModelsResponse;
  const models = body.data ?? [];
  const loaded = models.find((m) => m.loaded === true);

  if (!loaded && process.env.UNSLOTH_MODEL) {
    // No model is loaded, but a label is configured: report it so the failure
    // names what the user expects rather than an empty id.
    const named = models.find((m) => m.id === process.env.UNSLOTH_MODEL);
    if (named) {
      return { model: named, contextLength: pickedContext(named) };
    }
  }

  if (!loaded) {
    const available = models.map((m) => m.id).filter(Boolean);
    throw new Error(
      available.length > 0
        ? `No model is loaded in Unsloth Studio. Load one (Select model → load) or run \`unsloth run --model <repo>:<QUANT>\`. Known models: ${available.join(', ')}`
        : 'No model is loaded in Unsloth Studio and it reports no models. Load a GGUF before starting mycc.'
    );
  }

  return { model: loaded, contextLength: pickedContext(loaded) };
}

function pickedContext(model: StudioModel): number {
  return model.max_context_length || model.context_length || DEFAULT_CONTEXT_LENGTH;
}

export async function healthCheck(tokenThreshold: number): Promise<HealthCheckResult> {
  startSpinner('Powered by Unsloth. Initializing');
  const startTime = Date.now();

  try {
    const { model, contextLength } = await resolveStudioModel();
    resolvedModel = model.display_name || model.id;
    const modelName = currentModel();

    stopSpinner();
    const elapsed = Date.now() - startTime;
    console.log(`[unsloth] Health check passed (${elapsed}ms)`);
    console.log(
      chalk.cyan(`✨ Unsloth Studio is serving ${model.id ?? modelName}${model.quant ? ` (${model.quant})` : ''}`)
    );

    const maxThreshold = Math.floor(contextLength * 0.8);
    if (tokenThreshold > maxThreshold) {
      return {
        ok: false,
        error: `TOKEN_THRESHOLD (${tokenThreshold}) exceeds 80% of the loaded model's context length (${contextLength}). Reduce TOKEN_THRESHOLD to ${maxThreshold} or less.`
      };
    }

    // Embeddings: Studio has `/v1/embeddings` but only for a pooling-capable
    // model; mycc's RAG keeps using its own embedding provider. A failure is a
    // WARNING, not a hard error — chat works without RAG.
    const embeddingWarning = await probeEmbeddingModel();

    const warnings: string[] = [];
    if (!isVisionEnabled()) {
      warnings.push(
        'Vision features (screen/read_picture tools) are disabled (UNSLOTH_VISION_MODEL=none).',
        'Set UNSLOTH_VISION_MODEL to a multimodal model (or unset it to use the loaded model) to enable them.'
      );
    }
    if (embeddingWarning) {
      warnings.push(embeddingWarning);
    }

    return {
      ok: true,
      warnings: warnings.length > 0 ? warnings : undefined,
      modelInfo: {
        name: modelName,
        contextLength
      }
    };
  } catch (err) {
    stopSpinner();
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Unsloth API error (${getHost()}). ${msg} Check UNSLOTH_HOST, UNSLOTH_API_KEY and that Studio has a model loaded.`
    };
  }
}
