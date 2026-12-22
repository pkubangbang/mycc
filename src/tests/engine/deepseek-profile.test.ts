import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../loop/agent-io.js', () => ({ agentIO: { verbose: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../engine/health-check.js', () => ({ probeModel: vi.fn(), probeEmbeddingModel: vi.fn() }));
vi.mock('../../config.js', () => ({
  isVisionEnabled: vi.fn(() => false),
  getChatModel: vi.fn(() => 'deepseek-test-model'),
  getVisionModel: vi.fn(() => 'deepseek-test-vision')
}));

const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal('fetch', fetchMock);

import { retryChat } from '../../engine/deepseek.js';
import { getChatModel } from '../../config.js';
import { DEFAULT_RETRY_CONFIG } from '../../engine/chat-helpers.js';

/**
 * Contract for the DeepSeek endpoint as built by its ProviderProfile. The
 * request body is where a provider is allowed to differ, so these tests pin it:
 * the wire-level stream behaviour is covered by `stream-reconstruct.test.ts`.
 */

/** Streaming Response made of literal SSE frames (see stream-reconstruct.test.ts). */
function sseResponse(...frames: string[]): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      }
    }),
    { status: 200 }
  );
}

const DONE = 'data: [DONE]';

function chunkFrame(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ choices: [{ delta: payload }] })}\n`;
}

/** Last request body sent to fetch. */
function lastBody(): Record<string, unknown> {
  const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return JSON.parse(String(call?.[1]?.body));
}

describe('DeepSeek provider profile', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    process.env.DEEPSEEK_API_KEY = 'test-key';
    delete process.env.DEEPSEEK_MODEL;
    delete process.env.DEEPSEEK_HOST;
  });

  it('sends its own thinking keys and an explicit output budget', async () => {
    fetchMock.mockResolvedValue(
      sseResponse(chunkFrame({ content: 'hi' }), `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n`, `${DONE}\n`, '\n')
    );

    await retryChat({ model: getChatModel(), messages: [] }, { noSpinner: true });

    const body = lastBody();
    expect(body['thinking']).toEqual({ type: 'enabled' });
    expect(body['reasoning_effort']).toBe('high');
    // An explicit max_tokens avoids the API's undocumented legacy default
    // (~4096) silently truncating a large file write.
    expect(body['max_tokens']).toBe(65536);
    expect(body['stream']).toBe(true);
  });

  it('disables thinking when the caller passes think:false', async () => {
    fetchMock.mockResolvedValue(
      sseResponse(chunkFrame({ content: 'hi' }), `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n`, `${DONE}\n`, '\n')
    );

    await retryChat({ model: getChatModel(), messages: [], think: false }, { noSpinner: true });

    const body = lastBody();
    expect(body['thinking']).toEqual({ type: 'disabled' });
    expect(body['reasoning_effort']).toBeUndefined();
    expect(body['max_tokens']).toBe(65536);
  });

  it('maps format to a json_object response_format', async () => {
    fetchMock.mockResolvedValue(
      sseResponse(chunkFrame({ content: '{}' }), `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n`, `${DONE}\n`, '\n')
    );

    await retryChat({ model: getChatModel(), messages: [], format: 'json' }, { noSpinner: true });

    expect(lastBody()['response_format']).toEqual({ type: 'json_object' });
  });

  it('posts to the configured host with a Bearer key', async () => {
    process.env.DEEPSEEK_HOST = 'https://example.invalid';
    fetchMock.mockResolvedValue(
      sseResponse(chunkFrame({ content: '' }), `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n`, `${DONE}\n`, '\n')
    );

    await retryChat({ model: getChatModel(), messages: [] }, { noSpinner: true });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://example.invalid/chat/completions');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer test-key');
  });

  it('names DeepSeek in a failed-response error', async () => {
    fetchMock.mockResolvedValue(new Response('boom', { status: 500 }));

    await expect(retryChat({ model: getChatModel(), messages: [] }, { noSpinner: true })).rejects.toThrow(/DeepSeek API error 500/);
    expect(fetchMock).toHaveBeenCalledTimes(DEFAULT_RETRY_CONFIG.maxRetries + 1);
  });
});
