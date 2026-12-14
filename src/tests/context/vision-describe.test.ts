/**
 * vision-describe.test.ts - the Core.imgDescribe boundary.
 *
 * The disclaimer is the one property the model can never author: the parser
 * stamps it on every result, including garbage.
 */

import { describe, it, expect } from 'vite-plus/test';

import { VISION_DISCLAIMER, parseVisionDescription } from '../../utils/vision-schema.js';

describe('Core.imgDescribe — JSON contract boundary', () => {
  it('the parser alone yields the disclaimer even for garbage input', () => {
    const v = parseVisionDescription('not json at all');
    expect(v.disclaimer).toBe(VISION_DISCLAIMER);
    expect(v.confidence).toBe(0);
  });
});
