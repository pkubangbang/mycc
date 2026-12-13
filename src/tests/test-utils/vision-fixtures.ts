/**
 * vision-fixtures.ts - sample vision results for tests.
 *
 * The vision contract (description + confidence + disclaimer + annotations) is
 * shared by `screen`, `read_picture`, the child IPC path and the on-disk cache.
 * Building the sample in ONE place keeps every test asserting against the same
 * shape, and keeps `VISION_DISCLAIMER` authoritative: no test hand-copies the
 * disclaimer text, so a change to it cannot leave a stale copy behind.
 */

import { VISION_COORDINATES, VISION_DISCLAIMER, type VisionDescription } from '../../utils/vision-schema.js';
import type { VisionFrame } from '../../utils/vision-frame.js';

/**
 * A clean vision result for `text`, with no annotations.
 *
 * @param text - the prose description
 * @param overrides - fields to replace (e.g. confidence, annotations, frame)
 */
export function visionDescription(text: string, overrides: Partial<VisionDescription> = {}): VisionDescription {
  return {
    description: text,
    confidence: 7,
    disclaimer: VISION_DISCLAIMER,
    annotations: [],
    coordinates: VISION_COORDINATES,
    warnings: [],
    ...overrides
  };
}

/** A frame that was NOT downscaled (original == sent). */
export function unscaledFrame(width: number, height: number): VisionFrame {
  return { originalWidth: width, originalHeight: height, sentWidth: width, sentHeight: height };
}
