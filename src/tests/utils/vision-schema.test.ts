/**
 * vision-schema.test.ts - the JSON contract of one vision description.
 *
 * Two properties are locked here:
 *  1. The parser NEVER throws and NEVER invents a number the model did not
 *     state: prose falls back with confidence 0, out-of-range values are
 *     clamped, and an ambiguous 0..1 answer is flagged instead of rescaled.
 *  2. Annotation rectangles reported in the SENT frame are converted back to
 *     ORIGINAL-image pixels — the whole point of the downscale bridge, since a
 *     3840px monitor reaches the model as 1920px (scale ×2).
 */

import { describe, it, expect } from 'vite-plus/test';
import {
  MAX_ANNOTATIONS,
  RESIZED_CONFIDENCE_CAP,
  VISION_DISCLAIMER,
  formatVisionJsonPrompt,
  parseVisionDescription,
  renderVisionResult
} from '../../utils/vision-schema.js';
import type { VisionFrame } from '../../utils/vision-frame.js';

const unchanged: VisionFrame = { originalWidth: 1280, originalHeight: 720, sentWidth: 1280, sentHeight: 720 };
/** A 4K monitor sent at 1920 wide: every coordinate the model reports is ×2. */
const downscaled: VisionFrame = { originalWidth: 3840, originalHeight: 2160, sentWidth: 1920, sentHeight: 1080 };

describe('parseVisionDescription — answer shape', () => {
  it('parses a clean JSON answer', () => {
    const v = parseVisionDescription(
      JSON.stringify({ description: 'A login form.', confidence: 7, annotations: [] }),
      unchanged
    );
    expect(v.description).toBe('A login form.');
    expect(v.confidence).toBe(7);
    expect(v.disclaimer).toBe(VISION_DISCLAIMER);
    expect(v.annotations).toEqual([]);
    expect(v.warnings).toEqual([]);
  });

  it('parses JSON wrapped in a markdown fence', () => {
    const raw = '```json\n{"description":"fenced","confidence":4,"annotations":[]}\n```';
    const v = parseVisionDescription(raw, unchanged);
    expect(v.description).toBe('fenced');
    expect(v.confidence).toBe(4);
  });

  it('parses JSON surrounded by prose', () => {
    const raw = 'Here is my answer:\n{"description":"surrounded","confidence":6,"annotations":[]}\nHope it helps.';
    const v = parseVisionDescription(raw, unchanged);
    expect(v.description).toBe('surrounded');
    expect(v.confidence).toBe(6);
  });

  it('falls back to prose with confidence 0 and says so', () => {
    const v = parseVisionDescription('just some prose about a screen', unchanged);
    expect(v.description).toBe('just some prose about a screen');
    expect(v.confidence).toBe(0);
    expect(v.warnings.join(' ')).toContain('did not return JSON');
  });

  it('keeps the raw text when JSON carries no description string', () => {
    const v = parseVisionDescription('{"confidence":3,"annotations":[]}', unchanged);
    expect(v.description).toContain('"confidence":3');
    expect(v.warnings.join(' ')).toContain('no description');
  });
});

describe('parseVisionDescription — confidence is 0..10', () => {
  const parseConfidence = (confidence: unknown): ReturnType<typeof parseVisionDescription> =>
    parseVisionDescription(JSON.stringify({ description: 'd', confidence, annotations: [] }), unchanged);

  it('keeps a value inside the range', () => {
    expect(parseConfidence(0).confidence).toBe(0);
    expect(parseConfidence(10).confidence).toBe(10);
    expect(parseConfidence(7.5).confidence).toBe(7.5);
  });

  it('clamps a value above 10', () => {
    const v = parseConfidence(17);
    expect(v.confidence).toBe(10);
    expect(v.warnings.join(' ')).toContain('clamped');
  });

  it('clamps a negative value to 0', () => {
    expect(parseConfidence(-3).confidence).toBe(0);
  });

  it('coerces a numeric string', () => {
    expect(parseConfidence('7').confidence).toBe(7);
  });

  it('treats a missing confidence as 0 and flags it', () => {
    const v = parseConfidence(undefined);
    expect(v.confidence).toBe(0);
    expect(v.warnings.join(' ')).toContain('confidence missing');
  });

  it('flags a sub-1 answer as possibly 0..1 scaled WITHOUT rescaling it', () => {
    const v = parseConfidence(0.7);
    // Never invent 7 — the model never said 7.
    expect(v.confidence).toBe(0.7);
    expect(v.warnings.join(' ')).toContain('0..1 scale');
    expect(v.warnings.join(' ')).toContain('7/10');
  });

  it('caps confidence on a downscaled frame', () => {
    const v = parseVisionDescription(
      JSON.stringify({ description: 'd', confidence: 10, annotations: [] }),
      downscaled
    );
    expect(v.confidence).toBe(RESIZED_CONFIDENCE_CAP);
    expect(v.warnings.join(' ')).toContain('downscaled');
  });
});

describe('parseVisionDescription — annotations', () => {
  it('returns boxes unchanged in original pixels when nothing was resized', () => {
    const v = parseVisionDescription(
      JSON.stringify({
        description: 'd',
        confidence: 8,
        annotations: [{ label: 'ok button', x1: 812, y1: 604, x2: 918, y2: 640 }]
      }),
      unchanged
    );
    expect(v.annotations).toEqual([{ label: 'ok button', x1: 812, y1: 604, x2: 918, y2: 640 }]);
    expect(v.coordinates).toContain('original-image pixels');
  });

  it('rescales a box reported in the SENT frame back to ORIGINAL pixels (×2)', () => {
    // The model saw 1920×1080; the file is 3840×2160.
    const v = parseVisionDescription(
      JSON.stringify({
        description: 'd',
        confidence: 8,
        annotations: [{ label: 'ok button', x1: 406, y1: 302, x2: 459, y2: 320 }]
      }),
      downscaled
    );
    expect(v.annotations).toEqual([{ label: 'ok button', x1: 812, y1: 604, x2: 918, y2: 640 }]);
  });

  it('swaps an inverted rectangle instead of dropping a real location', () => {
    const v = parseVisionDescription(
      JSON.stringify({
        description: 'd',
        confidence: 8,
        annotations: [{ label: 'box', x1: 900, y1: 600, x2: 800, y2: 500 }]
      }),
      unchanged
    );
    expect(v.annotations[0]).toMatchObject({ x1: 800, y1: 500, x2: 900, y2: 600 });
  });

  it('clamps a box that overflows the image bounds', () => {
    const v = parseVisionDescription(
      JSON.stringify({
        description: 'd',
        confidence: 8,
        annotations: [{ label: 'wide', x1: -20, y1: 10, x2: 5000, y2: 700 }]
      }),
      unchanged
    );
    expect(v.annotations[0]).toMatchObject({ x1: 0, y1: 10, x2: 1280, y2: 700 });
    expect(v.warnings.join(' ')).toContain('clamped');
  });

  it('rescales 0..1 fractions on an image bigger than a pixel', () => {
    const v = parseVisionDescription(
      JSON.stringify({
        description: 'd',
        confidence: 8,
        annotations: [{ label: 'left half', x1: 0, y1: 0, x2: 0.5, y2: 1 }]
      }),
      unchanged
    );
    expect(v.annotations[0]).toMatchObject({ x1: 0, y1: 0, x2: 640, y2: 720 });
    expect(v.warnings.join(' ')).toContain('normalized');
  });

  it('drops unusable boxes but keeps the usable ones', () => {
    const v = parseVisionDescription(
      JSON.stringify({
        description: 'd',
        confidence: 8,
        annotations: [
          { label: '', x1: 1, y1: 1, x2: 10, y2: 10 },
          { label: 'no numbers', x1: 'a', y1: 1, x2: 10, y2: 10 },
          { label: 'zero area', x1: 5, y1: 5, x2: 5, y2: 5 },
          { label: 'good', x1: 10, y1: 10, x2: 40, y2: 40 }
        ]
      }),
      unchanged
    );
    expect(v.annotations.map((a) => a.label)).toEqual(['good']);
    const warnings = v.warnings.join(' ');
    expect(warnings).toContain('missing label');
    expect(warnings).toContain('non-numeric');
    expect(warnings).toContain('zero-area');
  });

  it('caps the number of annotations', () => {
    const annotations = Array.from({ length: MAX_ANNOTATIONS + 5 }, (_, i) => ({
      label: `box ${i}`,
      x1: i,
      y1: i,
      x2: i + 10,
      y2: i + 10
    }));
    const v = parseVisionDescription(JSON.stringify({ description: 'd', confidence: 8, annotations }), unchanged);
    expect(v.annotations).toHaveLength(MAX_ANNOTATIONS);
    expect(v.warnings.join(' ')).toContain('capped');
  });

  it('ignores a non-array annotations field', () => {
    const v = parseVisionDescription(
      JSON.stringify({ description: 'd', confidence: 8, annotations: 'none' }),
      unchanged
    );
    expect(v.annotations).toEqual([]);
    expect(v.warnings.join(' ')).toContain('not an array');
  });
});

describe('prompt and rendering', () => {
  it('the JSON prompt names the 0..10 scale, the empty-array rule and the no-self-scaling rule', () => {
    const prompt = formatVisionJsonPrompt();
    expect(prompt).toContain('from 0 to 10');
    expect(prompt).toContain('larger');
    expect(prompt).toContain('empty');
    expect(prompt).toContain('do not scale them yourself');
  });

  it('the disclaimer explains the confidence scale, the advisory status and the need to verify', () => {
    expect(VISION_DISCLAIMER).toContain('from 0 to 10');
    expect(VISION_DISCLAIMER).toContain('larger means the model is more confident');
    expect(VISION_DISCLAIMER).toContain('ADVISORY');
    expect(VISION_DISCLAIMER).toContain('not calibrated');
    expect(VISION_DISCLAIMER).toContain('verify');
  });

  it('renders a JSON document the chat LLM can read', () => {
    const v = parseVisionDescription(
      JSON.stringify({
        description: 'A dialog with an OK button.',
        confidence: 9,
        annotations: [{ label: 'ok button', x1: 10, y1: 10, x2: 60, y2: 30 }]
      }),
      unchanged
    );
    const rendered = renderVisionResult(v);
    const parsed = JSON.parse(rendered) as Record<string, unknown>;
    expect(parsed.description).toBe('A dialog with an OK button.');
    expect(parsed.confidence).toBe(9);
    expect(parsed.confidenceScale).toBe('0..10, larger = more confident');
    expect(parsed.disclaimer).toBe(VISION_DISCLAIMER);
    expect(parsed.annotations).toEqual([{ label: 'ok button', x1: 10, y1: 10, x2: 60, y2: 30 }]);
    expect(parsed.coordinates).toContain('original-image pixels');
  });
});
