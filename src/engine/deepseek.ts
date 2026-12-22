/**
 * deepseek.ts - DeepSeek provider
 *
 * A {@link ProviderProfile} plus the pieces that are genuinely DeepSeek's own:
 * the `/responses` server-side web search, and the request-body keys its
 * `chat/completions` accepts (`thinking`, `reasoning_effort`, `max_tokens`,
 * `response_format`). Everything that is plain OpenAI wire — SSE frame
 * iteration, tool-call reassembly, the retry/liveness loop, multimodal blocks,
 * the non-streaming JSON path — comes from `openai-compat.ts`.
 *
 * The module's export shape is unchanged (same names, same signatures as
 * ollama.ts) so callers do not care where the transport lives.
 */

import chalk from 'chalk';
import type { ChatRequest, ChatResponse, WebSearchResult, WebFetchResponse } from './provider-types.js';
import { retryWithBackoff, type RetryConfig, type RetryChatRequest, type RetryChatConfig } from './chat-helpers.js';
import { stopSpinner, startSpinner } from './chat-helpers.js';
import { probeModel, probeEmbeddingModel, type HealthCheckResult } from './health-check.js';
import { getChatModel, getVisionModel, isVisionEnabled } from '../config.js';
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

// The chat model is read per call via getChatModel(): a module-level snapshot
// would freeze whatever DEEPSEEK_MODEL held at import time.

const DEEPSEEK_LABEL = 'DeepSeek';

function getHost(): string {
  return process.env.DEEPSEEK_HOST || 'https://api.deepseek.com';
}

function getApiKey(): string {
  return process.env.DEEPSEEK_API_KEY || '';
}

/** DeepSeek's own output ceiling for this account tier. */
const DEEPSEEK_MAX_TOKENS = 65536;

// ============================================================================
// ProviderProfile
// ============================================================================

/**
 * DeepSeek thinking-enabled profile.
 *
 * The body keys below are DeepSeek's wire contract, not a shared convention:
 * `thinking:{type}` toggles the reasoning pass, and the explicit `max_tokens`
 * avoids the API's undocumented default (inherited from legacy deepseek-chat,
 * ~4096) silently truncating large tool calls — e.g. write_file with a 35K-token
 * file. Truncation produces incomplete tool-call argument JSON, which surfaces
 * as "Unterminated string in JSON" errors.
 *
 * 65536 comfortably covers large file writes while staying well within the V4
 * 384K output ceiling; mycc keeps the prompt under TOKEN_THRESHOLD, so there is
 * ample context budget. max_tokens is an upper bound, not a forced length — the
 * model still stops naturally (finish_reason='stop') when done.
 */
export function getProfile(): ProviderProfile {
  return {
    label: DEEPSEEK_LABEL,
    host: getHost(),
    apiKey: getApiKey(),
    keyEnvName: 'DEEPSEEK_API_KEY',
    // An empty key still goes out today (the API answers 401), and health check
    // reports the missing credential with a clearer message than a preflight.
    authRequired: false,
    model: getChatModel(),
    waitingText: 'Thinking',
    extendBody: (body, request) => {
      body['thinking'] = { type: 'enabled' };
      body['reasoning_effort'] = 'high';
      body['max_tokens'] = DEEPSEEK_MAX_TOKENS;

      // Convert the Ollama-style `think` param to DeepSeek's thinking toggle.
      // `true` / `'high'` / `'medium'` / `'low'` all map to enabled.
      if (request.think === false) {
        body['thinking'] = { type: 'disabled' };
        delete body['reasoning_effort'];
      }

      // DeepSeek only supports { type: 'json_object' | 'text' }, not a raw JSON
      // Schema. The schema is communicated through the prompt instead.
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
 * Image description via the vision model. Images travel as an `image_url`
 * content block whose `url` is a base64 `data:` URL, and MUST appear in a
 * `user` message (the API answers 400 otherwise). Routing through retryChat
 * inherits the per-attempt first-token timeout, the collectStream watchdog,
 * ESC-abort via the threaded signal, and retry-with-backoff.
 *
 * @param image - Base64-encoded image (no `data:` prefix)
 * @param prompt - Optional custom prompt
 * @param signal - Optional AbortSignal for ESC handling
 * @param secondImage - Optional second image, emitted as an extra block. Both
 *   come from the same PNG pipeline, so one `imageMime` is correct for both.
 */
export async function imgDescribe(
  image: string,
  prompt?: string,
  signal?: AbortSignal,
  secondImage?: string,
  jsonSchema?: object
): Promise<string> {
  const model = getVisionModel();
  return openaiImgDescribe(image, model, prompt, retryChat, signal, secondImage, jsonSchema);
}

/**
 * One-shot JSON-object completion (non-streaming).
 *
 * `response_format:{type:'json_object'}` is honoured by the transport; the
 * caller's JSON Schema is communicated through the prompt text.
 */
export async function structuredChat(
  messages: { role: string; content: string }[],
  _format: object,
  options?: { signal?: AbortSignal; timeoutMs?: number; maxRetries?: number }
): Promise<ChatResponse> {
  return openaiStructuredChat(messages, getProfile(), options);
}

// ============================================================================
// Web Search via DeepSeek Responses API
// ============================================================================
//
// DeepSeek exposes server-side web search ONLY through the Responses API
// (`POST /responses`), not `/chat/completions`. The `web_search` tool type is
// executed entirely on the server: the model decides whether to search, the
// server performs the search / page opens, and the model synthesises a final
// answer from the results.
//
// Wire format (verified live): the response `output` array is a list of items.
// Each `web_search_call` item records one search action:
//   { type: 'web_search_call', status, action: { type: 'search'|'open_page',
//     queries?: string[], url?: string } }
// and each `message` item carries model output in `content[].text` with a
// `phase` ('commentary' | 'final_answer'). The raw search snippets are NOT
// exposed to the client — the server folds them into the model's context and
// the distilled result appears in the final_answer message text.
//
// For mycc's `webSearch()` contract (`WebSearchResult[]`, each rendered as a
// numbered block) we return ONE result whose `content` is the obtained answer,
// prefixed with a compact search-activity summary (queries run / pages opened)
// so the caller can see what was actually searched. Mirrors ollama.ts's use of
// retryWithBackoff and throws on hard (non-transient) errors.

/** Shape of the `output` items returned by `POST /responses`. */
interface ResponsesOutputItem {
  type?: string;
  status?: string;
  id?: string;
  action?: {
    type?: string;
    queries?: string[];
    url?: string;
  };
  content?: Array<{ type?: string; text?: string }>;
  phase?: string;
  role?: string;
}

interface ResponsesResponse {
  status?: string;
  error?: { code?: string; message?: string } | null;
  output?: ResponsesOutputItem[];
}

/**
 * Call the DeepSeek Responses API (non-streaming) and extract the useful
 * content for a web search. Returns the synthesis (final answer) along with a
 * summary of the search actions the server performed.
 */
async function deepseekResponsesWebSearch(query: string, signal?: AbortSignal): Promise<string> {
  const url = `${getHost()}/responses`;
  const apiKey = getApiKey();

  const response = await fetch(url, {
    method: 'POST',
    // Same 30s ceiling the Ollama web client uses, combined with the caller's
    // signal so ESC/cancellation reaches the request itself rather than only
    // unwinding the await.
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: getChatModel(),
      input: query,
      tools: [{ type: 'web_search' }],
      stream: false
    })
  });

  if (!response.ok) {
    let errorBody = '';
    try {
      errorBody = await response.text();
    } catch {
      // ignore
    }
    throw new Error(`DeepSeek Responses API error ${response.status}: ${errorBody.slice(0, 500)}`);
  }

  const data = (await response.json()) as ResponsesResponse;
  if (data.status === 'failed') {
    throw new Error(`DeepSeek Responses API failed: ${data.error?.message || 'unknown error'}`);
  }

  const items = data.output || [];

  // Collect search activity for a transparency summary.
  const searchLines: string[] = [];
  for (const item of items) {
    const action = item.action;
    if (!action) continue;
    if (action.type === 'search' && action.queries?.length) {
      searchLines.push(`Searched: ${action.queries.join('; ')}`);
    } else if (action.type === 'open_page' && action.url) {
      searchLines.push(`Opened page: ${action.url}`);
    }
  }

  // Extract the final answer: prefer the message whose phase is 'final_answer',
  // falling back to the last message item that carries output_text.
  let answer = '';
  const messages = items.filter((i) => i.type === 'message');
  const finalMsg = messages.find((m) => m.phase === 'final_answer') || messages[messages.length - 1];
  if (finalMsg?.content) {
    answer = finalMsg.content
      .filter((c) => c.type === 'output_text' && c.text)
      .map((c) => c.text as string)
      .join('\n')
      .trim();
  }

  // If the model produced no message text (e.g. answered only in reasoning or
  // returned an empty message), surface something actionable rather than an
  // empty result the caller would misread as "no results found".
  if (!answer) {
    const reason = items
      .filter((i) => i.type === 'reasoning')
      .flatMap((r) => (r.content || []).map((c) => c.text || ''))
      .join('\n')
      .trim();
    answer = reason
      ? `(No answer text returned; model reasoning: ${reason})`
      : '(No answer text returned by web search)';
  }

  const header =
    searchLines.length > 0 ? `Web search "${query}" — DeepSeek server-side result:\n${searchLines.join('\n')}\n\n` : '';

  return `${header}${answer}`;
}

/**
 * Web search via DeepSeek's Responses API.
 *
 * The public signature mirrors the Ollama provider exactly (see CoreModule in
 * src/types.ts): `(query, signal)`.
 */
export async function webSearch(query: string, signal?: AbortSignal): Promise<WebSearchResult[]> {
  return retryWithBackoff(
    async () => {
      const content = await deepseekResponsesWebSearch(query, signal);
      return [{ content }];
    },
    { maxRetries: 2, signal }
  );
}

/**
 * Web fetch is not offered by DeepSeek. Declared `async` so the failure is a
 * REJECTED promise: a synchronous throw would violate the CoreModule contract
 * and escape any caller that attaches its error handling after the call.
 */
export async function webFetch(_url: string, _signal?: AbortSignal): Promise<WebFetchResponse> {
  throw new Error('webFetch not supported by DeepSeek provider');
}

// ============================================================================
// Health Check
// ============================================================================

const DEEPSEEK_CONTEXT_LENGTH = 1048576;

export async function healthCheck(tokenThreshold: number): Promise<HealthCheckResult> {
  startSpinner('Powered by DeepSeek. Initializing');
  const startTime = Date.now();

  try {
    const { motd } = await probeModel(retryChat, getChatModel());

    stopSpinner();
    const elapsed = Date.now() - startTime;
    console.log(`[deepseek] Health check passed (${elapsed}ms)`);
    console.log(chalk.cyan(`✨ ${motd}`));

    const maxThreshold = Math.floor(DEEPSEEK_CONTEXT_LENGTH * 0.8);
    if (tokenThreshold > maxThreshold) {
      return {
        ok: false,
        error: `TOKEN_THRESHOLD (${tokenThreshold}) exceeds 80% of model context length (${DEEPSEEK_CONTEXT_LENGTH}). Reduce TOKEN_THRESHOLD to ${maxThreshold} or less.`
      };
    }

    // Probe embedding model. DeepSeek does not provide embeddings — Ollama
    // does, regardless of the chat API provider. A failure is a WARNING,
    // not a hard error — the agent can still run chat-only; RAG features
    // just fail at first use with an actionable hint.
    const embeddingWarning = await probeEmbeddingModel();

    // Assemble warnings: vision-model disabled + embedding probe failure.
    // This health check only runs under API_PROVIDER=deepseek, so it speaks
    // only the DeepSeek vision var. Vision is OFF unless DEEPSEEK_VISION_MODEL
    // names a model — an unset key and an explicit "none" are the same thing.
    const warnings: string[] = [];
    if (!isVisionEnabled()) {
      warnings.push(
        'Vision features (screen/read_picture tools) are disabled (DEEPSEEK_VISION_MODEL is not set).',
        'Set DEEPSEEK_VISION_MODEL to a vision model to enable them.'
      );
    }
    if (embeddingWarning) {
      warnings.push(embeddingWarning);
    }

    return {
      ok: true,
      warnings: warnings.length > 0 ? warnings : undefined,
      modelInfo: {
        name: getChatModel(),
        contextLength: DEEPSEEK_CONTEXT_LENGTH
      }
    };
  } catch (err) {
    stopSpinner();
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `DeepSeek API error for model '${getChatModel()}'. ${msg}. Check DEEPSEEK_API_KEY and DEEPSEEK_MODEL in .mycc/.env.`
    };
  }
}
