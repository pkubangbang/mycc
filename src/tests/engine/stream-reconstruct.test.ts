import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../loop/agent-io.js', () => ({ agentIO: { verbose: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../engine/health-check.js', () => ({ probeModel: vi.fn(), probeEmbeddingModel: vi.fn() }));
vi.mock('../../config.js', () => ({
  isVisionEnabled: vi.fn(() => false),
  DEFAULT_DEEPSEEK_VISION_MODEL: 'deepseek-flash'
}));

const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal('fetch', fetchMock);

import { retryChat } from '../../engine/deepseek.js';
import { DEFAULT_RETRY_CONFIG } from '../../engine/chat-helpers.js';

/**
 * The stream path below the retry loop (SSE frame accumulation, tool-call
 * fragment reassembly, truncated-argument handling, abort propagation) has no
 * other direct coverage: `deepseek-parity.test.ts` pins the request/response
 * contract as a whole, and every other suite mocks `chat-provider.js` away.
 *
 * These drive the real provider functions end to end with a stubbed `fetch`,
 * so the assertions are on behaviour rather than on internal modules — the
 * code can move, the contract cannot.
 *
 * Framing note: the provider's SSE reader consumes whole lines only, so nothing
 * after the final newline of a stream is ever seen. Every fixture therefore
 * appends one extra blank line after `[DONE]`.
 */

/** Streaming Response made of literal SSE frames. */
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

/** A Response that never arrives until the caller's signal aborts. */
function stalledResponse(signal: AbortSignal | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('aborted by caller')));
  });
}

const DONE = 'data: [DONE]';

describe('OpenAI-compatible stream reconstruction', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    process.env.DEEPSEEK_API_KEY = 'test-key';
  });

  it('reassembles tool-call arguments streamed as multiple fragments', async () => {
    // Arguments arrive as an incremental string: the three fragments below only
    // form valid JSON once concatenated in arrival order.
    const frag1 = '{"pa';
    const frag2 = 'th": "a';
    const frag3 = 'b.txt"}';

    const f1 = {
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: frag1 } }] } }]
    };
    const f2 = { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: frag2 } }] } }] };
    const f3 = { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: frag3 } }] } }] };
    const f4 = { choices: [{ delta: {}, finish_reason: 'tool_calls' }] };

    fetchMock.mockResolvedValue(
      sseResponse(
        `data: ${JSON.stringify(f1)}\n`,
        `data: ${JSON.stringify(f2)}\n`,
        `data: ${JSON.stringify(f3)}\n`,
        `data: ${JSON.stringify(f4)}\n`,
        `${DONE}\n`,
        '\n'
      )
    );

    const response = await retryChat({ model: 'deepseek-v4-pro', messages: [] }, { noSpinner: true });

    expect(response.done_reason).toBe('tool_calls');
    expect(response.message.tool_calls).toHaveLength(1);
    expect(response.message.tool_calls?.[0].function.name).toBe('read_file');
    expect(response.message.tool_calls?.[0].function.arguments).toEqual({ path: 'ab.txt' });
  });

  it('never passes truncated tool arguments off as a complete tool call', async () => {
    // A stream cut off by max_tokens leaves the argument fragments as
    // incomplete JSON. Whatever layer raises it, the contract is: truncation
    // either surfaces as a transient failure the retry loop handles, or as a
    // response carrying no tool call — never a silently truncated one.
    const f1 = {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"path": "unterminated' } }
            ]
          }
        }
      ]
    };
    const f2 = { choices: [{ delta: {}, finish_reason: 'length' }] };

    fetchMock.mockResolvedValue(
      sseResponse(`data: ${JSON.stringify(f1)}\n`, `data: ${JSON.stringify(f2)}\n`, `${DONE}\n`, '\n')
    );

    let response: Awaited<ReturnType<typeof retryChat>> | null = null;
    let failure: Error | null = null;
    try {
      response = await retryChat({ model: 'deepseek-v4-pro', messages: [] }, { noSpinner: true });
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    }

    if (failure) {
      // Truncation is transient by design: it must be retried, which means the
      // message carries the substring `isTransientError()` matches.
      expect(failure.message).toContain('premature close');
      expect(fetchMock).toHaveBeenCalledTimes(DEFAULT_RETRY_CONFIG.maxRetries + 1);
    } else {
      expect(response?.message.tool_calls).toBeUndefined();
    }
  });

  it('surfaces caller cancellation as StreamAbortedError, not a retryable fault', async () => {
    // A cancelled stream unwinds the shutdown path quietly. Reporting it as
    // transient instead would spend every retry against an already-aborted
    // signal.
    fetchMock.mockImplementationOnce((_url, init) => stalledResponse(init?.signal ?? undefined));

    const controller = new AbortController();
    const pending = retryChat({ model: 'deepseek-v4-pro', messages: [] }, { noSpinner: true, signal: controller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'StreamAbortedError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
