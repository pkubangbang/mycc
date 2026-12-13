/**
 * img-describe-ipc.test.ts - the child → parent hop of `core_img_describe`.
 *
 * A teammate has no vision engine of its own: `ChildCore.imgDescribe` sends
 * `core_img_describe` over IPC and decodes `{ vision }` from the reply. The
 * parent handler is the only place that produces that payload, so the SHAPE of
 * the reply is a cross-process contract that typecheck cannot prove (the two
 * sides live in different processes and the payload crosses as plain JSON).
 *
 * What is pinned here:
 *   - the reply key is `vision` and carries the whole structured result
 *     (description, confidence, disclaimer, annotations) — a regression to the
 *     old `{ description: '<string>' }` shape fails here;
 *   - the handler forwards image / prompt / secondImage in the documented
 *     order, and only creates an AbortSignal when the child asked to abort;
 *   - an engine failure comes back as `success: false` with the message, not a
 *     thrown rejection.
 *
 * No harness for ParentContext exists (it boots peer/filesync/wire state), so
 * the handler comes from the exported registration list (`buildIpcHandlers`)
 * and is driven with a minimal fake context.
 */

import { describe, it, expect, vi } from 'vitest';
import type { AgentContext, IpcMessageHandler, SendResponseCallback } from '../../types.js';
import type { VisionDescription } from '../../utils/vision-schema.js';
import { buildIpcHandlers } from '../../context/parent-context.js';
import { visionDescription } from '../test-utils/vision-fixtures.js';

const IMAGE = 'AAAA-base64-image';
const SECOND = 'BBBB-base64-second';
const PROMPT = 'what is on this screen?';

/** The registered handler for `messageType` in a handler list fresh from the
 *  source of truth (`buildIpcHandlers`), so a rename here fails loudly. */
function handlerFor(ctx: AgentContext, messageType: string): IpcMessageHandler {
  const registration = buildIpcHandlers().find((r) => r.messageType === messageType);
  if (!registration) throw new Error(`${messageType} handler was not registered`);
  // The context is injected by the dispatcher (IpcRegistry.dispatch), so the
  // test binds its own fake context instead of booting a ParentContext.
  const bound: IpcMessageHandler = (_sender, payload, _ctx, sendResponse) =>
    registration.handler(_sender, payload, ctx, sendResponse);
  return bound;
}

/** Records every response a handler sends. */
function fakeResponse() {
  const send = vi.fn<SendResponseCallback>();
  return { send, calls: send.mock.calls };
}

function setup(vision: VisionDescription | Error) {
  const imgDescribe = vi.fn(
    async (_image: string, _prompt?: string, _signal?: AbortSignal, _secondImage?: string): Promise<VisionDescription> =>
      vision instanceof Error ? Promise.reject(vision) : vision
  );
  // Only the core module is reached by these handlers.
  const ctx = { core: { imgDescribe } } as unknown as AgentContext;
  return { ctx, handler: handlerFor(ctx, 'core_img_describe'), imgDescribe };
}

describe('IPC handler core_img_describe', () => {
  it('replies with the structured result under the `vision` key', async () => {
    const vision = visionDescription('a settings form with two toggles', {
      confidence: 6,
      annotations: [{ label: 'Save button', x1: 10, y1: 20, x2: 110, y2: 60 }]
    });
    const { ctx, handler } = setup(vision);
    const { send, calls } = fakeResponse();

    await handler('tester', { image: IMAGE, prompt: PROMPT }, ctx, send);

    expect(calls).toHaveLength(1);
    const [responseType, success, data, error] = calls[0];
    expect(responseType).toBe('core_result');
    expect(success).toBe(true);
    expect(error).toBeUndefined();
    // The child reads `response.vision` (src/context/child/core.ts).
    const payload = data as { vision: VisionDescription; description?: string };
    expect(Object.keys(payload)).toEqual(['vision']);
    expect(payload.description).toBeUndefined();
    expect(payload.vision).toEqual(vision);
  });

  it('survives a JSON round-trip so the child gets the same trust metadata', async () => {
    const vision = visionDescription('a chart rising to the right', {
      confidence: 4,
      warnings: ['confidence below 1 — possibly 0..1 scaled']
    });
    const { ctx, handler } = setup(vision);
    const { send, calls } = fakeResponse();

    await handler('tester', { image: IMAGE }, ctx, send);

    // IPC serializes the payload; nothing in the contract may depend on
    // non-JSON values (undefined keys, class instances, Date, ...).
    const wire = JSON.parse(JSON.stringify(calls[0][2])) as { vision: VisionDescription };
    expect(wire.vision).toEqual(vision);
    expect(wire.vision.disclaimer.length).toBeGreaterThan(0);
    expect(wire.vision.confidence).toBe(4);
  });

  it('forwards image, prompt and secondImage in order with no signal by default', async () => {
    const { ctx, handler, imgDescribe } = setup(visionDescription('two images'));
    const { send } = fakeResponse();

    await handler('tester', { image: IMAGE, prompt: PROMPT, secondImage: SECOND }, ctx, send);

    expect(imgDescribe).toHaveBeenCalledTimes(1);
    const [image, prompt, signal, secondImage] = imgDescribe.mock.calls[0] as unknown[];
    expect(image).toBe(IMAGE);
    expect(prompt).toBe(PROMPT);
    expect(signal).toBeUndefined();
    expect(secondImage).toBe(SECOND);
  });

  it('creates a pre-aborted signal when the child asked to abort', async () => {
    const { ctx, handler, imgDescribe } = setup(visionDescription('unused'));
    const { send } = fakeResponse();

    await handler('tester', { image: IMAGE, aborted: true }, ctx, send);

    const signal = imgDescribe.mock.calls[0][2] as AbortSignal | undefined;
    expect(signal).toBeDefined();
    expect(signal?.aborted).toBe(true);
  });

  it('reports an engine failure as an unsuccessful core_result', async () => {
    const { ctx, handler } = setup(new Error('vision model unavailable'));
    const { send, calls } = fakeResponse();

    await handler('tester', { image: IMAGE }, ctx, send);

    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('core_result');
    expect(calls[0][1]).toBe(false);
    expect(calls[0][3]).toBe('vision model unavailable');
  });
});
