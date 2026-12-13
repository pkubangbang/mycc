/**
 * vision-describe.test.ts - the Core.imgDescribe boundary.
 *
 * Locks the three properties the JSON contract exists for:
 *  1. the vision REQUEST carries the JSON schema (so the model is constrained),
 *  2. the returned boxes are in ORIGINAL-image pixels even when the image was
 *     downscaled before the call (the automatic shrinkage),
 *  3. every result carries the fixed disclaimer — the model never authors it.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import sharp from 'sharp';

vi.mock('../../engine/chat-provider.js', () => ({
  imgDescribe: vi.fn(),
  MODEL: 'test-model',
  retryChat: vi.fn(),
  retryMultipleChoice: vi.fn(),
  webSearch: vi.fn(),
  webFetch: vi.fn(),
  structuredChat: vi.fn(),
  healthCheck: vi.fn()
}));

import { Core } from '../../context/parent/core.js';
import { imgDescribe as engineImgDescribe } from '../../engine/chat-provider.js';
import {
  VISION_DISCLAIMER,
  VISION_JSON_SCHEMA,
  parseVisionDescription
} from '../../utils/vision-schema.js';

const engine = vi.mocked(engineImgDescribe);

/** A solid PNG of the given size, written to a temp file; the caller deletes it. */
async function makeImage(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 20, g: 20, b: 20 } }
  })
    .png()
    .toBuffer();
}

describe('Core.imgDescribe — JSON contract boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Vision must not be "disabled": the default provider profile is ollama,
    // whose vision model is configured by default.
    delete process.env.OLLAMA_API_KEY;
  });

  it('sends the JSON schema to the engine and parses the answer', async () => {
    const core = new Core();
    engine.mockResolvedValueOnce(
      JSON.stringify({ description: 'A login form.', confidence: 6, annotations: [] })
    );

    const png = await makeImage(640, 480);
    const v = await core.imgDescribe(png.toString('base64'), 'Describe it.');

    expect(engine).toHaveBeenCalledTimes(1);
    const [, promptArg, , , schemaArg] = engine.mock.calls[0];
    expect(schemaArg).toBe(VISION_JSON_SCHEMA);
    // The prompt states the contract and the 0..10 scale.
    expect(String(promptArg)).toContain('"confidence"');
    expect(String(promptArg)).toContain('from 0 to 10');
    // The prompt names the frame the model sees and the annotation rule.
    expect(String(promptArg)).toContain('640×480');
    expect(String(promptArg)).toContain('Annotations');

    expect(v.description).toBe('A login form.');
    expect(v.confidence).toBe(6);
    expect(v.disclaimer).toBe(VISION_DISCLAIMER);
    expect(v.frame).toEqual({ originalWidth: 640, originalHeight: 480, sentWidth: 640, sentHeight: 480 });
  });

  it('converts boxes from the downscaled frame back to ORIGINAL pixels', async () => {
    const core = new Core();
    // The engine "sees" a 1920-wide image; a box at 400..450 must come back ×2.
    engine.mockResolvedValueOnce(
      JSON.stringify({
        description: 'An OK button.',
        confidence: 8,
        annotations: [{ label: 'ok button', x1: 400, y1: 300, x2: 450, y2: 320 }]
      })
    );

    const png = await makeImage(3840, 2160);
    const v = await core.imgDescribe(png.toString('base64'), 'Describe it.');

    expect(v.frame).toEqual({ originalWidth: 3840, originalHeight: 2160, sentWidth: 1920, sentHeight: 1080 });
    expect(v.annotations).toEqual([{ label: 'ok button', x1: 800, y1: 600, x2: 900, y2: 640 }]);
    // Downscaled input: fine detail may be lost, so confidence is capped.
    expect(v.confidence).toBeLessThanOrEqual(8);
    expect(v.warnings.join(' ')).toContain('downscaled');
  });

  it('keeps a prose answer usable and clearly untrusted', async () => {
    const core = new Core();
    engine.mockResolvedValueOnce('The screen shows a browser.');

    const png = await makeImage(640, 480);
    const v = await core.imgDescribe(png.toString('base64'), 'Describe it.');

    expect(v.description).toBe('The screen shows a browser.');
    expect(v.confidence).toBe(0);
    expect(v.disclaimer).toBe(VISION_DISCLAIMER);
    expect(v.warnings.length).toBeGreaterThan(0);
  });

  it('the parser alone yields the disclaimer even for garbage input', () => {
    const v = parseVisionDescription('not json at all');
    expect(v.disclaimer).toBe(VISION_DISCLAIMER);
    expect(v.confidence).toBe(0);
  });
});
