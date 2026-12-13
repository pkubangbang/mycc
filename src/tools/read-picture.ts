/**
 * read-picture.ts - Read and describe image files using vision model
 *
 * Multi-focus caching: each read returns accumulated [focus, description] pairs
 * and a cache token (M). Pass M back with a new prompt to add a focus without
 * re-reading the image from scratch. Without M, a cache hit returns the cached
 * pairs only (no vision call).
 *
 * The cache lives on disk at .mycc/imgcache/ and is owned by the parent's Core
 * (children delegate via IPC). Image resizing is handled by imgDescribe.
 *
 * Scope: ['main', 'child'] - Available to lead and teammate agents
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolvePath, isInsideWorkspace } from '../utils/path.js';
import { formatVisionFrameNote } from '../utils/vision-frame.js';
import { renderVisionResult, type VisionDescription } from '../utils/vision-schema.js';
import type { ToolDefinition, AgentContext } from '../types.js';
import { isCancellation } from '../loop/cancellation.js';

/**
 * Validate path doesn't escape workspace.
 * Uses the shared resolvePath (which expands `~` to the user's home
 * directory, matching read/write/edit) before the isInsideWorkspace guard
 * (robust against sibling directories sharing a prefix with the workdir,
 * which a bare startsWith would wrongly admit).
 *
 * NOTE: previously this used a bare `path.resolve(workdir, p)` that did NOT
 * expand `~`, so a user-supplied `~/pic.png` was resolved under the workdir
 * instead of home — a divergence from the sibling read/write/edit tools that
 * all go through resolvePath. Reusing the shared primitive fixes that and
 * keeps path handling in one place.
 */
function safePath(p: string, workdir: string): string {
  const resolved = resolvePath(p, workdir);
  if (!isInsideWorkspace(resolved, workdir)) {
    throw new Error(`Path escapes workspace: ${p}`);
  }
  return resolved;
}

/**
 * Format the tool result string from the accumulated focus pairs and cache token.
 *
 * Each pair is rendered as its own JSON document, so the chat LLM always reads
 * the vision answer together with its confidence, disclaimer and annotation
 * boxes — a cache hit is formatted exactly like a fresh call.
 */
function formatResult(
  imagePath: string,
  pairs: Array<{ focus: string; description: VisionDescription }>,
  cacheToken: string,
  frameNote: string
): string {
  const pairsBlock = pairs
    .map(
      (p) =>
        `\`\`\`json\n${JSON.stringify({ focus: p.focus, ...JSON.parse(renderVisionResult(p.description)) }, null, 2)}\n\`\`\``
    )
    .join('\n\n');
  const hint = `To ask a question about this image, call read_picture again with cache="${cacheToken}" and your new prompt. The new focus will be merged into the cache.`;
  // The frame note is what lets the agent convert a coordinate the model
  // reported back to the file's own pixels; omitted when unmeasurable.
  const frame = frameNote ? `\n${frameNote}` : '';
  return `## Image: ${imagePath}\n\n${pairsBlock}\n\n---\n💡 Cache token: ${cacheToken}\n${hint}${frame}`;
}

export const readPictureTool: ToolDefinition = {
  name: 'read_picture',
  description:
    'Read and describe an image file using the vision model. Returns accumulated [focus, description] pairs ' +
    'as JSON documents ({focus, description, confidence, disclaimer, annotations, coordinates, frame, warnings}) ' +
    'plus a cache token (M): "confidence" is the vision model’s self-report from 0 to 10 (larger = more ' +
    'confident) and is NOT calibrated; "annotations" are labelled rectangles [x1,y1,x2,y2] in ORIGINAL image ' +
    'pixels. Read the disclaimer before trusting anything load-bearing. Reading the same image again without ' +
    'the token returns cached pairs without re-invoking the vision model. Pass the token back with a new prompt ' +
    'to add a new focus.',
  input_schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Path to the image file (forward slashes), e.g. "screenshots/image.png". Supports PNG, JPG, GIF, WEBP.'
      },
      prompt: {
        type: 'string',
        description:
          'Optional custom prompt for the vision model (e.g., "What text is visible?"). The prompt becomes the focus label in the cache.'
      },
      cache: {
        type: 'string',
        description:
          'Cache token (M) from a previous read_picture call on the same image. Pass it back with a new prompt to add a focus without re-reading from scratch. If omitted on a cached image, cached pairs are returned with no vision call.'
      }
    },
    required: ['path']
  },
  scope: ['main', 'child'],
  handler: async (ctx: AgentContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    const imagePath = args.path as string;
    const prompt = args.prompt as string | undefined;
    const cacheToken = args.cache as string | undefined;

    ctx.core.brief('info', 'read_picture', imagePath);

    try {
      // Validate path
      const safe = safePath(imagePath, ctx.core.getWorkDir());

      // Check file exists
      if (!fs.existsSync(safe)) {
        return `Error: Image file not found: ${imagePath}`;
      }

      // Check it's likely an image file.
      // Returns an `Error:` (not `Warning:`) so the downstream isErrorResult
      // check in the TOOL state (tool.ts) recognizes it as a failure and
      // bumps the confusion index — an unsupported extension means nothing
      // was read, and the agent must not mistake the result for partial
      // progress. There is no "try anyway" fallback: the handler returns
      // here and never reaches readPictureCached, so an `Error:` cannot
      // suppress a legitimate attempt.
      const ext = path.extname(safe).toLowerCase();
      // Accept-list MUST equal the intersection of (a) formats the vision
      // pipeline can decode and (b) formats the provider accepts on the wire.
      // sharp (the pipeline's decoder) has no BMP decoder in this build, and
      // DeepSeek rejects image/bmp with HTTP 400 — so .bmp is deliberately
      // NOT accepted. It is rejected here with a clear message rather than
      // failing later as an opaque "unsupported image format" / 400 error.
      const validExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
      if (!validExtensions.includes(ext)) {
        return `Error: File extension "${ext}" is not a supported image format. Supported formats: ${validExtensions.join(', ')}`;
      }

      // Delegate to core.readPictureCached (handles caching, vision call, M token).
      // Thread the handler's signal so ESC can interrupt the vision call on a
      // cache miss / new focus (the latent twin of the screen tool bug).
      const result = await ctx.core.readPictureCached(safe, prompt, cacheToken, signal);

      return formatResult(imagePath, result.pairs, result.cacheToken, formatVisionFrameNote(result.frame));
    } catch (error: unknown) {
      // A cancelled vision call is rethrown, not reported: the caller (Loader,
      // then TOOL) owns the STOP/wrap-up decision. See src/loop/cancellation.ts.
      if (isCancellation(error, signal)) throw error;
      const err = error as Error;
      ctx.core.brief('error', 'read_picture', err.message);
      return `Error: ${err.message}`;
    }
  }
};
