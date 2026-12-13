/**
 * vision-schema.ts - the structured contract for ONE vision description.
 *
 * The vision model is asked to answer in JSON (description + confidence +
 * annotations) so the chat LLM receives machine-readable evidence instead of
 * prose. Three properties of a vision answer shape this module:
 *
 *  - A vision model is an UNRELIABLE producer: it may return prose, a fenced
 *    block, JSON with a preamble, out-of-range boxes, or an inverted
 *    rectangle. `parseVisionDescription` therefore never throws — every input
 *    yields a usable value, and anything it had to repair is reported in
 *    `warnings` so the chat LLM can see the damage instead of inheriting it.
 *
 *  - Confidence is a SELF-REPORT on a 0..10 scale (larger = more confident).
 *    It is not calibrated, and a model that used a 0..1 scale would be read as
 *    near-zero certainty. The parser never invents a rescaled number; it
 *    keeps what the model said and records the ambiguity in `warnings`.
 *
 *  - Boxes must land in ORIGINAL-image pixels, because `imgDescribe`
 *    downscales anything wider than VISION_MAX_WIDTH and every consumer (a
 *    click target, an accessibility tree, a device-pixel-ratio) speaks
 *    original pixels. The model is asked for coordinates in the frame it
 *    SEES; the exact multiply happens HERE (`frameScale`), where it is
 *    deterministic.
 *
 * The disclaimer is authored here, by us, never by the model: a hallucinating
 * model must not vouch for itself. It rides inside the same JSON document as
 * the answer so the chat LLM reads the trust warning in-band.
 *
 * Pure and fs-free, like its sibling vision-frame.ts.
 */

import { frameScale, isResized, type VisionFrame } from './vision-frame.js';

/**
 * A single labelled rectangle the vision model located.
 *
 * Coordinates are ORIGINAL-image pixels: (x1,y1) is the top-left corner and
 * (x2,y2) the bottom-right, with x2 > x1 and y2 > y1 after parsing.
 */
export interface VisionAnnotation {
  /** Short human label for the box, e.g. "ok button". */
  label: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** The structured result of one vision call. */
export interface VisionDescription {
  /** The model's prose answer to the caller's prompt. */
  description: string;
  /** Model self-report, 0..10 (10 = certain, 0 = pure guess). Not calibrated. */
  confidence: number;
  /** Fixed text (VISION_DISCLAIMER) telling the reader how much to trust this. */
  disclaimer: string;
  /** Zero-to-many located rectangles, in ORIGINAL-image pixels. */
  annotations: VisionAnnotation[];
  /** The coordinate convention the boxes above are expressed in. */
  coordinates: string;
  /** Geometry of the call, when measurable — what was measured vs what was sent. */
  frame?: VisionFrame;
  /** Repairs/ambiguities the parser detected; empty when the answer was clean. */
  warnings: string[];
}

/** Upper bound on returned annotations — keeps a runaway answer bounded. */
export const MAX_ANNOTATIONS = 50;

/** Longest label kept per annotation; longer labels are truncated. */
export const MAX_ANNOTATION_LABEL = 80;

/** Confidence ceiling for a downscaled frame: fine detail is already lost. */
export const RESIZED_CONFIDENCE_CAP = 8;

/** The coordinate convention stated for `annotations`. */
export const VISION_COORDINATES = 'original-image pixels; (x1,y1) = top-left, (x2,y2) = bottom-right';

/**
 * The trust warning that travels with every vision result.
 *
 * Written once here so every caller (screen, read_picture, the child IPC
 * path) carries the same wording, and so the 0..10 scale of `confidence` is
 * explained next to the field it describes.
 */
export const VISION_DISCLAIMER =
  'Vision output is ADVISORY, not ground truth. "confidence" is a self-reported number from 0 to 10, ' +
  'where larger means the model is more confident (10 = certain, 0 = pure guess); it is not calibrated ' +
  'against reality, so treat it as a hint rather than a probability. Text may be misread, visible ' +
  'elements may be missed or invented, and annotation boxes may be off by tens of pixels or carry the ' +
  'wrong label. Before acting on any of this (clicking, deleting, sending, typing, overwriting), verify ' +
  'it against an independent source — a DOM/accessibility tree, file contents, or a command — and ask ' +
  'the user when nothing can verify it.';

/**
 * The JSON Schema handed to the provider (`format` for Ollama,
 * `response_format: json_object` + prompt restatement for OpenAI-compatible
 * servers, which cannot take a raw schema).
 */
export const VISION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    description: { type: 'string', description: 'Your prose answer to the prompt.' },
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 10,
      description: 'Your own certainty from 0 to 10 (10 = certain, 0 = pure guess).'
    },
    annotations: {
      type: 'array',
      description: 'Zero-to-many labelled rectangles in the pixel space of the image you see.',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string', description: 'Short label, e.g. "ok button".' },
          x1: { type: 'number', description: 'Left edge.' },
          y1: { type: 'number', description: 'Top edge.' },
          x2: { type: 'number', description: 'Right edge.' },
          y2: { type: 'number', description: 'Bottom edge.' }
        },
        required: ['label', 'x1', 'y1', 'x2', 'y2']
      }
    }
  },
  required: ['description', 'confidence', 'annotations']
};

/** One raw annotation as the model may have emitted it, before repair. */
type RawAnnotation = Partial<Record<'label' | 'x1' | 'y1' | 'x2' | 'y2', unknown>>;

/** Coerce a model-emitted number (number or numeric string) to a finite number. */
function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Extract the JSON object out of a model answer that may wrap it in prose or a
 * fenced code block. Returns undefined when no balanced `{...}` object parses.
 */
function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const candidates: string[] = [];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) candidates.push(fenced[1]);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start !== -1 && end > start) candidates.push(raw.slice(start, end + 1));
  candidates.push(raw);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate.trim()) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

/**
 * Normalize one raw annotation into original-image pixels, or drop it.
 *
 * Drops (with a reason appended to `warnings`): missing/non-numeric edges,
 * non-positive or inverted rectangles, and degenerate boxes narrower or
 * shorter than 1px. Clamps edges into the original frame when the frame is
 * known, and rescales boxes given as 0..1 fractions.
 */
function normalizeAnnotation(
  raw: RawAnnotation,
  frame: VisionFrame | undefined,
  index: number,
  warnings: string[]
): VisionAnnotation | undefined {
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, MAX_ANNOTATION_LABEL) : '';
  if (!label) {
    warnings.push(`annotation[${index}] dropped: missing label`);
    return undefined;
  }

  const nums = [toNumber(raw.x1), toNumber(raw.y1), toNumber(raw.x2), toNumber(raw.y2)];
  if (nums.some((n) => n === undefined)) {
    warnings.push(`annotation[${index}] dropped: non-numeric coordinates`);
    return undefined;
  }
  let [x1, y1, x2, y2] = nums as [number, number, number, number];

  // The model sees the SENT frame; convert to original pixels exactly.
  const scale = frame ? frameScale(frame) : 1;
  if (scale !== 1) {
    x1 *= scale;
    y1 *= scale;
    x2 *= scale;
    y2 *= scale;
  }

  const originalWidth = frame?.originalWidth ?? 0;
  const originalHeight = frame?.originalHeight ?? 0;

  // All coordinates within 0..1 on an image bigger than one pixel: the model
  // emitted fractions. Rescale rather than dropping a usable location.
  const fractional =
    originalWidth > 1 && originalHeight > 1 && x1 <= 1 && y1 <= 1 && x2 <= 1 && y2 <= 1 && x2 !== x1 && y2 !== y1;
  if (fractional) {
    x1 *= originalWidth;
    y1 *= originalHeight;
    x2 *= originalWidth;
    y2 *= originalHeight;
    warnings.push(`annotation[${index}] rescaled from normalized 0..1 fractions`);
  }

  if (x2 < x1) [x1, x2] = [x2, x1];
  if (y2 < y1) [y1, y2] = [y2, y1];

  if (x2 - x1 < 1 || y2 - y1 < 1) {
    warnings.push(`annotation[${index}] dropped: zero-area rectangle`);
    return undefined;
  }

  let clamped = false;
  if (originalWidth > 0) {
    const cx1 = Math.min(Math.max(x1, 0), originalWidth);
    const cx2 = Math.min(Math.max(x2, 0), originalWidth);
    clamped ||= cx1 !== x1 || cx2 !== x2;
    x1 = cx1;
    x2 = cx2;
  }
  if (originalHeight > 0) {
    const cy1 = Math.min(Math.max(y1, 0), originalHeight);
    const cy2 = Math.min(Math.max(y2, 0), originalHeight);
    clamped ||= cy1 !== y1 || cy2 !== y2;
    y1 = cy1;
    y2 = cy2;
  }
  if (clamped) warnings.push(`annotation[${index}] clamped into the image bounds`);
  if (x2 - x1 < 1 || y2 - y1 < 1) {
    warnings.push(`annotation[${index}] dropped: rectangle lies outside the image`);
    return undefined;
  }

  return {
    label,
    x1: Math.round(x1),
    y1: Math.round(y1),
    x2: Math.round(x2),
    y2: Math.round(y2)
  };
}

/**
 * Turn a raw model answer into a `VisionDescription`. NEVER throws.
 *
 * @param raw - the vision model's text content
 * @param frame - geometry of the call (what was measured vs what was sent), or
 *   undefined when the caller could not measure it
 */
export function parseVisionDescription(raw: string, frame?: VisionFrame): VisionDescription {
  const warnings: string[] = [];
  const text = (raw ?? '').trim();
  const object = extractJsonObject(text);

  let description: string;
  let confidence: number;
  let rawAnnotations: unknown[] = [];

  if (!object) {
    // Pure prose (or unparseable): keep the answer, but strip it of any
    // trust it did not earn.
    description = text;
    confidence = 0;
    warnings.push('model did not return JSON; description kept verbatim, confidence forced to 0');
  } else {
    description = typeof object.description === 'string' ? object.description.trim() : '';
    if (!description) {
      description = text;
      warnings.push('JSON carried no description string; raw answer kept verbatim');
    }

    const confidentValue = toNumber(object.confidence);
    if (confidentValue === undefined) {
      confidence = 0;
      warnings.push('confidence missing or unparseable; treated as 0');
    } else if (confidentValue < 0 || confidentValue > 10) {
      confidence = Math.min(Math.max(confidentValue, 0), 10);
      warnings.push(`confidence ${confidentValue} clamped into 0..10`);
    } else {
      confidence = confidentValue;
    }
    // A 0..1 answer on a 0..10 scale reads as near-zero certainty. Do NOT
    // multiply — the model never stated that number; flag it instead.
    if (confidence > 0 && confidence < 1) {
      warnings.push(
        `confidence ${confidence} is below 1 — the model may have used a 0..1 scale (${confidence} ≈ ${Math.round(confidence * 10)}/10)`
      );
    }

    if (Array.isArray(object.annotations)) {
      rawAnnotations = object.annotations;
    } else if (object.annotations !== undefined && object.annotations !== null) {
      warnings.push('annotations was not an array; ignored');
    }
  }

  const annotations: VisionAnnotation[] = [];
  for (let i = 0; i < rawAnnotations.length; i++) {
    const rawBox = rawAnnotations[i];
    if (!rawBox || typeof rawBox !== 'object' || Array.isArray(rawBox)) {
      warnings.push(`annotation[${i}] dropped: not an object`);
      continue;
    }
    if (annotations.length >= MAX_ANNOTATIONS) {
      warnings.push(`annotations capped at ${MAX_ANNOTATIONS}; ${rawAnnotations.length - i} dropped`);
      break;
    }
    const normalized = normalizeAnnotation(rawBox as RawAnnotation, frame, i, warnings);
    if (normalized) annotations.push(normalized);
  }

  if (frame && isResized(frame)) {
    if (confidence > RESIZED_CONFIDENCE_CAP) {
      confidence = RESIZED_CONFIDENCE_CAP;
    }
    const scale = frameScale(frame);
    warnings.push(
      `image was downscaled ${frame.sentWidth}×${frame.sentHeight} → ${frame.originalWidth}×${frame.originalHeight} ` +
        `(scale ×${scale.toFixed(scale % 1 === 0 ? 0 : 3)}); annotations rescaled to original pixels and fine detail may be lost`
    );
  }

  return {
    description,
    confidence,
    disclaimer: VISION_DISCLAIMER,
    annotations,
    coordinates: VISION_COORDINATES,
    frame,
    warnings
  };
}

/**
 * The vision instruction appended to every vision prompt: the output contract
 * (JSON only) plus how to fill `confidence` and `annotations`.
 *
 * Kept here rather than in vision-frame.ts because it describes THIS module's
 * schema and must change with it.
 */
export function formatVisionJsonPrompt(): string {
  return (
    '\n\n[Output format: reply with ONE JSON object and nothing else — no prose before or after, ' +
    'no markdown fence. Shape: {"description": string, "confidence": number, "annotations": ' +
    '[{"label": string, "x1": number, "y1": number, "x2": number, "y2": number}]}. ' +
    '"description" is your full prose answer. "confidence" is your own certainty as a number from ' +
    '0 to 10, where larger means you are more confident: 10 means you are certain you read the image ' +
    'correctly, 0 means pure guess; use the full range and be conservative (5 or less when the image ' +
    'is blurry, downscaled, or you are inferring). "annotations" is zero or more labelled rectangles for ' +
    'the notable elements you can locate (e.g. {"label": "ok button", "x1": 812, "y1": 604, "x2": 918, ' +
    '"y2": 640}); use an empty array when there is nothing worth annotating. Give rectangle coordinates ' +
    'in the pixel space of the image you are looking at — do not scale them yourself, the caller ' +
    'converts them.]'
  );
}

/**
 * Render a vision result as the JSON text a tool hands to the chat LLM.
 *
 * The description leads; confidence, disclaimer, annotations and warnings
 * follow in a stable order so the reader sees the answer and its trust level
 * before the box list.
 */
export function renderVisionResult(vision: VisionDescription): string {
  return JSON.stringify(
    {
      description: vision.description,
      confidence: vision.confidence,
      confidenceScale: '0..10, larger = more confident',
      disclaimer: vision.disclaimer,
      annotations: vision.annotations,
      coordinates: vision.coordinates,
      frame: vision.frame,
      warnings: vision.warnings
    },
    null,
    2
  );
}

// ─── On-disk cache contract (.mycc/imgcache/<hash>.json) ────────────────

/**
 * Current shape version of a cached image description. Bump it whenever the
 * cached payload changes: a stored entry from another version is treated as a
 * cache miss and rewritten, never migrated or rendered in a shape its readers
 * no longer understand.
 */
export const VISION_CACHE_VERSION = 2;

/** One cached [focus, structured description] pair. */
export interface CachedVisionPair {
  focus: string;
  description: VisionDescription;
}

/** The on-disk entry shape for one image. */
export interface CachedVisionEntry {
  version: number;
  statKey: string;
  pairs: CachedVisionPair[];
}

/** True when a stored pair really carries the structured contract. */
function isStructuredDescription(value: unknown): value is VisionDescription {
  if (!value || typeof value !== 'object') return false;
  const d = value as Partial<VisionDescription>;
  return (
    typeof d.description === 'string' &&
    typeof d.confidence === 'number' &&
    typeof d.disclaimer === 'string' &&
    Array.isArray(d.annotations)
  );
}

/**
 * Validate a parsed cache entry. Returns null (→ cache miss) when:
 *  - the version is not the current one (an entry written before the JSON
 *    contract stored a plain string `description`),
 *  - `statKey` is missing or `pairs` is not an array,
 *  - any pair lacks a string focus or a structured description.
 *
 * Pure, so the invalidation rule is testable without touching the disk.
 */
export function validateVisionCacheEntry(value: unknown): CachedVisionEntry | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as Partial<CachedVisionEntry>;
  if (entry.version !== VISION_CACHE_VERSION) return null;
  if (!entry.statKey || !Array.isArray(entry.pairs)) return null;
  const pairs = entry.pairs;
  if (!pairs.every((p) => p && typeof p.focus === 'string' && isStructuredDescription(p.description))) {
    return null;
  }
  return { version: entry.version, statKey: entry.statKey, pairs };
}
