/**
 * core.ts - Core module: workdir and logging
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import sharp from 'sharp';
import type { CoreModule, PictureResult, AskResult } from '../../types.js';
import { imgDescribe } from '../../engine/chat-provider.js';
import { agentIO } from '../../loop/agent-io.js';
import { autoState, type AutoCommitEntry } from '../../loop/auto-state.js';
import type { CrossroadCardWire } from '../../loop/crossroad-card.js';
import { getVisionModel, isVisionEnabled, getImgCacheDir, getApiProvider } from '../../config.js';
import { getProviderEntry } from '../../engine/provider-registry.js';
import { filetypeinfo } from '../../utils/magic-bytes.js';
import {
  formatVisionFramePrompt,
  formatVisionAnnotationPrompt,
  VISION_MAX_WIDTH,
  type VisionFrame
} from '../../utils/vision-frame.js';
import {
  VISION_JSON_SCHEMA,
  formatVisionJsonPrompt,
  parseVisionDescription,
  validateVisionCacheEntry,
  VISION_CACHE_VERSION,
  type VisionDescription
} from '../../utils/vision-schema.js';
import { BaseCore } from '../shared/base-core.js';
import { evaluateGrant, isPathContained, isPlanModeWritablePath } from '../grant/grant-evaluator.js';
import { tryGetServeHub } from '../../serve/serve-registry.js';
import { atomicWrite } from '../../utils/atomic-write.js';
import {
  actionForTool,
  buildPathScopeAsk,
  decodePathScopeAnswer,
  pathScopeLegend,
  pathScopeQuestion,
  type PathScopeKind,
  type PathScopeAsk
} from '../../loop/path-scope-ask.js';
import { isSamePath, resolvePath } from '../../utils/path.js';

/**
 * Appended to the vision prompt when a pixel-difference frame rides along as
 * the second image. Kept next to `imgDescribe` because it documents the
 * ordering contract both engines rely on (`images[0]` = current, `images[1]` =
 * difference) — nothing else in the pipeline is allowed to reorder them.
 */
const DIFF_PROMPT_SUFFIX =
  '\n\n[Two images are attached. Image 1 is the CURRENT screen. Image 2 is the PIXEL DIFFERENCE ' +
  'between image 1 and an earlier capture of the same screen: black means unchanged, bright means ' +
  'changed. Base your description on image 1, and use image 2 to state precisely WHAT changed ' +
  'since the earlier capture and WHERE.]';

/**
 * One REFUSED grant verdict, recorded at the lead's grant chokepoint.
 *
 * The `kind` field is derived from the verdict's own reason string AT RECORD
 * TIME (where the reason was produced), not later from tool output — that is
 * the whole point of recording here: the classification is structural, and no
 * unrelated tool result can be mistaken for a refusal.
 */
export interface GrantDenial {
  /** Which tool was refused. */
  tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare';
  /** The refused target: a path, or the command for bash. */
  target: string;
  /** Verdict reason (already user-facing prose from the gate). */
  reason: string;
  /** Structural class, derived from the reason at record time. */
  kind: 'plan-mode' | 'intent' | 'dangerous' | 'batch-delete' | 'git-commit' | 'denied' | 'other';
  /** Record order — monotonic, used by consumers to judge recency. */
  seq: number;
}

/** Bounded size of the denial ring — the hint prompt only needs the recent past. */
const MAX_RECENT_DENIALS = 8;

/**
 * Classify a refusal reason into a structural kind.
 *
 * Order matters: the most specific markers first. These mirror the reason
 * strings produced by bash-judge.ts and this file's plan-mode branch.
 */
function classifyDenial(reason: string | undefined): GrantDenial['kind'] {
  const r = (reason || '').toLowerCase();
  if (r.includes('plan mode')) return 'plan-mode';
  if (r.includes('[intent]') || r.includes('intent')) return 'intent';
  if (r.includes('git commit')) return 'git-commit';
  if (r.includes('batch deletion')) return 'batch-delete';
  if (r.includes('blocked') || r.includes('dangerous') || r.includes('modifies state')) return 'dangerous';
  if (r.includes('denied') || r.includes('not permitted')) return 'denied';
  return 'other';
}

/**
 * Grant scope for external path access
 */
type GrantScope = 'file' | 'folder' | 'folder_recursive' | 'folder_recursive_readonly';

/**
 * What a READ ask is allowed to open. `file` is exact-path and read tools only;
 * any folder scope from a read ask is the readonly one, so a click that says
 * "let me read this" can never authorise a write.
 */
function readScopeFor(scope: GrantScope): GrantScope {
  return scope === 'folder_recursive' ? 'folder_recursive_readonly' : scope;
}

/**
 * A cached [focus, description] pair for an image.
 *
 * `description` is the FULL structured result (prose + confidence + disclaimer
 * + annotations), not a string: a cache hit must hand the reader the same
 * contract a fresh vision call produces, or the trust metadata would silently
 * disappear on the second read.
 */
interface FocusPair {
  focus: string; // original prompt string, or "general description" if none given
  description: VisionDescription; // structured vision model output for this focus
}

/**
 * On-disk cache entry for a described image, stored at .mycc/imgcache/<hash>.json
 *
 * Validity (version + structured payload) is checked by
 * `validateVisionCacheEntry` in vision-schema.ts.
 */
interface PictureCacheEntry {
  version: number;
  statKey: string; // `${mtimeMs}|${size}|${format}` — staleness check
  // (folding the magic-byte format in means a format change
  //  in place invalidates the old entry once; self-healing)
  pairs: FocusPair[]; // accumulated focus+description pairs
}

/**
 * Sniff a file's image format from its leading magic bytes.
 * Returns the detected mime (e.g. 'image/png') or 'unknown' when the header is
 * unrecognised. Used only to build a stable cache key that changes when the
 * on-disk format changes — it does NOT decide what is sent on the wire (each
 * provider owns that).
 */
function sniffFileFormat(filePath: string): string {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(32);
      const read = fs.readSync(fd, head, 0, 32, 0);
      const info = filetypeinfo(head.subarray(0, read));
      return info[0]?.mime ?? 'unknown';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'unknown';
  }
}

/**
 * Core module implementation for parent process
 * Extends BaseCore for workDir and mindmap management
 */
export class Core extends BaseCore implements CoreModule {
  private modeState: 'plan' | 'normal' = 'normal';
  private allowedFile?: string;
  /** Mode-mirroring callback (WebUI `mode` broadcast); set by the serve wiring. */
  private onModeChange: ((mode: 'plan' | 'normal', allowedFile?: string) => void) | null = null;

  /**
   * Ring buffer of the most recent REFUSED grant verdicts (lead scope).
   *
   * GRANTS KEEP NO HISTORY otherwise: `judgeBash` / `evaluateGrant` return a
   * verdict object that is consumed and dropped, so a refusal survives only as
   * a tool-result STRING. The hint round used to reconstruct refusals by
   * regex-classifying those strings — which mis-classifies any tool output that
   * merely QUOTES a block message (reading bash-judge.ts, grepping its tests)
   * and cannot report which path/rule was refused.
   *
   * Recording here makes the evidence exact and structural, and cheap: this is
   * the single chokepoint every lead-side verdict passes through.
   *
   * In-memory and bounded ON PURPOSE — a sealed session must not gain new
   * persisted state, and the hint prompt only ever needs the recent past.
   * NOT wired into the child IPC grant path: children never run a hint round
   * (they mail the lead), so their refusals have no reader.
   */
  private recentDenials: GrantDenial[] = [];

  /** Monotonic sequence number for recorded denials (recency ordering). */
  private denialSeq = 0;

  /**
   * Session-scoped grants for external path access.
   * Maps resolved path → granted scope.
   * One-way open: grants are never revoked during the session.
   */
  private externalGrants: Map<string, GrantScope> = new Map();

  /**
   * Directory for the disk-based image description cache (.mycc/imgcache/).
   * Cached read_picture results live here as <hash>.json files.
   */
  private readonly pictureCacheDir: string;

  constructor(workDir?: string) {
    super(workDir || process.cwd());
    this.pictureCacheDir = getImgCacheDir();
    // No default mode reporter: the serve wiring installs it once at boot
    // (wireServeCallbacks → setModeChangeReporter), so the context layer keeps
    // no serve dependency and there is exactly one path from setMode to the
    // WebUI. A terminal session simply has no reporter → no-op.
  }

  /**
   * Get current mode (implementation-only, NOT in CoreModule interface)
   */
  getMode(): 'plan' | 'normal' {
    return this.modeState;
  }

  /**
   * Get allowed file for plan mode (implementation-only, NOT in CoreModule interface)
   */
  getAllowedFile(): string | undefined {
    return this.allowedFile;
  }

  /**
   * Set mode (implementation-only, NOT in CoreModule interface)
   * @param mode - The mode to set ('plan' or 'normal')
   * @param allowedFile - Optional file path that can be edited in plan mode
   *
   * Mode is a state the USER must be able to see (row obs-002): a browser user
   * whose edits are being refused has no other clue why. Every write goes
   * through here, so this is the one place that notifies — the mirroring
   * callback is installed by the serve wiring and is a no-op in a terminal.
   */
  setMode(mode: 'plan' | 'normal', allowedFile?: string): void {
    this.modeState = mode;
    this.allowedFile = allowedFile;
    this.onModeChange?.(mode, allowedFile);
  }

  /**
   * Install the mode-mirroring callback (the WebUI `mode` broadcast). Injected
   * rather than imported so the context layer keeps no serve dependency.
   */
  setModeChangeReporter(cb: ((mode: 'plan' | 'normal', allowedFile?: string) => void) | null): void {
    this.onModeChange = cb;
  }

  /**
   * Whether the lead is in autonomous (auto) mode. Orthogonal to plan/normal.
   * Delegates to the shared `autoState` singleton (single source of truth,
   * shared with AgentIO).
   * @returns true if auto mode is on
   */
  getAuto(): boolean {
    return autoState.getAuto();
  }

  /**
   * Enable or disable auto mode (lead only). Delegates to the `autoState`
   * singleton, which is idempotent, resets the streak when leaving auto mode,
   * and fires `onAutoChange` to mirror the change to the webui.
   * @param value - true to enter auto mode, false to exit
   */
  setAuto(value: boolean): void {
    autoState.setAuto(value);
  }

  /**
   * The LIVE auto-commit branch allow-list (`branch` / `branch:autoAdd`
   * entries). Owned by the shared `autoState` singleton; seeded once from
   * `--allow-auto-commit` and then edited by `/auto-commit`.
   */
  getAutoCommitBranches(): string[] {
    return autoState.getAutoCommitBranches();
  }

  /** Add branches to the allow-list (the `/auto-commit on` path). */
  addAutoCommitBranches(branches: readonly string[], autoAdd: boolean): AutoCommitEntry[] {
    return autoState.addAutoCommitBranches(branches, autoAdd);
  }

  /** Remove branches from the allow-list (the `/auto-commit off <b>` path). */
  removeAutoCommitBranches(branches: readonly string[]): string[] {
    return autoState.removeAutoCommitBranches(branches);
  }

  /** Clear the whole allow-list, launch seed included (`off --all`). */
  clearAutoCommitBranches(): string[] {
    return autoState.clearAutoCommitBranches();
  }

  /** Branches that authorize a commit under the given mode. */
  effectiveAutoCommitBranches(autoMode: boolean): string[] {
    return autoState.effectiveAutoCommitBranches(autoMode);
  }

  /**
   * Get agent name (main process is always 'lead')
   */
  getName(): string {
    return 'lead';
  }

  /**
   * Log a message to console
   * Thread-safe: console.log is atomic in Node.js
   * @param detail - Optional greyed text to show after tool name (for showing intent)
   */
  brief(
    level: 'info' | 'warn' | 'error',
    tool: string,
    message: string,
    detail?: string,
    opts?: { synthetic?: boolean; crossroad?: CrossroadCardWire; echoOf?: 'message' }
  ): void {
    agentIO.brief(level, tool, message, detail, opts);
  }

  /**
   * Verbose-only logging
   * Only outputs when -v flag is set
   * @param tool - Tool/module name
   * @param message - Log message
   * @param data - Optional data to pretty-print as JSON
   */
  verbose(tool: string, message: string, data?: unknown): void {
    agentIO.verbose(tool, message, data);
  }

  /**
   * True iff the WebUI can actually ANSWER an ask right now — a running serve
   * hub with at least one attached browser. Deliberately the same condition
   * `agentIO.ask` uses to pick its transport: the terminal branch (which
   * carries the y/yy/n/<path> legend) is the one taken when the card branch is
   * NOT, so a running hub with no browser must land there.
   */
  private static webClientAttached(): boolean {
    const hub = tryGetServeHub();
    return !!(hub?.isRunning() && hub.hasWebClient());
  }

  /**
   * Ask user a question and wait for response
   * In main process: uses agentIO.ask() directly
   * In child process: routes to main via IPC (overridden in ChildCore)
   * @param query - The question to ask — the QUESTION ONLY. A surface with its
   *                own answer controls (the webui card) shows exactly this; the
   *                terminal appends the shorthand legend its own parser accepts
   *                (`terminalNote`), so no surface ever displays a token it
   *                cannot answer or parses the text to decide what to show.
   * @param asker - Name of who is asking (required)
   * @param options - `terminalNote` is TERMINAL-ONLY display text (the y/yy/n/
   *                  <path> legend); it never reaches the webui card.
   */
  async question(
    query: string,
    asker: string,
    options?: { onEsc?: string; onEnter?: string; pathScope?: PathScopeAsk; terminalNote?: string }
  ): Promise<AskResult> {
    // Validate query
    if (!query || typeof query !== 'string') {
      throw new Error('Question query must be a non-empty string');
    }

    // Auto mode: never block on the user. Resolve immediately with the
    // onEsc default (the conservative/safe option) so the loop stays
    // non-interactive. The returned AskResult carries `source: 'auto'` so
    // consumers (e.g. git_commit) can distinguish a by-design auto-rejection
    // from a real user "No" WITHOUT calling getAuto() — the detection
    // travels with the answer. Concrete effects:
    //  - git_commit (onEsc:'n')        → never succeeds (auto-rejected)
    //  - plan_on/plan_off with file    → strict plan mode / no switch
    //  - external path access (onEsc:'n') → deny (edits stay in workdir)
    //  - bash grant (evaluates via question) → auto-denied
    // Where onEsc is unset, default to '' (empty = no answer / deny).
    if (autoState.getAuto()) {
      const onEscValue = options?.onEsc ?? '';
      return {
        question: query,
        answer: onEscValue,
        reason:
          onEscValue === ''
            ? 'Auto mode: no onEsc default provided, answered with empty string'
            : `Auto mode: answered with onEsc default ('${onEscValue}')`,
        source: 'auto'
      };
    }

    // In serve (webui) mode the ask routes through agentIO.ask's serve
    // branch, where it is a BLOCKING card (`askViaCard`): the loop stops
    // until the card is answered, and the composer is locked while it is
    // pending. The asker name is not part of the card — the dashed
    // '--------------------' separator brief below stays a terminal-only
    // visual divider, which is why the serve branch skips it.
    //
    // The browser-presence answer is passed DOWN as the transport decision
    // instead of being re-derived inside ask(): ask() also evaluates this
    // predicate, and asking the hub twice would let a disconnect in between
    // move the ask to the terminal — which, on this path, carries the legend
    // only when the caller knows it took the terminal branch.
    const webClientAttached = Core.webClientAttached();
    if (webClientAttached) {
      const answer = await agentIO.ask(query, {
        onEsc: options?.onEsc,
        onEnter: options?.onEnter,
        pathScope: options?.pathScope,
        forceTerminal: !webClientAttached
      });
      return { question: query, answer, reason: '', source: 'user' };
    }

    // The terminal shows the question followed by its OWN answer legend; the
    // card receives the question alone (the legend is display text for a
    // keyboard, not part of what the user is being asked).
    const terminalQuery = options?.terminalNote ? `${query}\n${options.terminalNote}` : query;
    this.brief('info', 'question', '--------------------', `${asker} has a question`);
    const answer = await agentIO.ask(terminalQuery, {
      onEsc: options?.onEsc,
      onEnter: options?.onEnter,
      forceTerminal: !webClientAttached
    });
    return { question: query, answer, reason: '', source: 'user' };
  }

  /**
   * Describe an image using the vision model
   * @param image - Base64-encoded image string or file path
   * @param prompt - Optional custom prompt for the vision model
   * @param signal - Optional AbortSignal for ESC handling, threaded into the
   *   engine's imgDescribe (which routes through retryChat). Without it a slow
   *   cloud vision model hangs the call and ESC cannot interrupt it.
   * @param secondImage - Optional second image (base64) sent alongside `image`
   *   in the SAME vision call. Used by `screen` to attach a pixel-difference
   *   frame. Appended as the last parameter so every existing caller compiles
   *   unchanged. The returned `frame` describes the FIRST image only: that is
   *   the frame whose pixels the model is asked to quote coordinates in.
   * @returns The structured vision result (description, confidence 0..10,
   *   disclaimer, annotations in original-image pixels, frame, warnings)
   */
  async imgDescribe(
    image: string,
    prompt?: string,
    signal?: AbortSignal,
    secondImage?: string
  ): Promise<VisionDescription> {
    // Vision is off unless the provider's vision model is set — an unset key
    // and an explicit disable word are the same state. Say so in the caller's
    // own terms before attempting a request that cannot succeed.
    if (!isVisionEnabled()) {
      throw new Error(
        `Vision is disabled: ${getProviderEntry(getApiProvider()).visionEnv} is not set. ` +
          'Set it to a vision-capable model to use screen/read_picture.'
      );
    }

    const VISION_MODEL = getVisionModel();
    const DEFAULT_PROMPT =
      'You are an image analyzer. Carefully examine this image and describe all visible content in detail. Include: text content, UI elements, objects, people, colors, layout, and any other relevant details. Be thorough and precise.';

    const customPrompt = prompt || DEFAULT_PROMPT;
    let base64Image: string;
    let imagePath: string | undefined;

    // Check if input is a file path or base64 data
    if (fs.existsSync(image)) {
      // It's a file path
      imagePath = image;
      const imageBuffer = fs.readFileSync(image);
      base64Image = imageBuffer.toString('base64');
      this.brief('info', 'img_describe', `Reading image file: ${image} (${imageBuffer.length} bytes)`);
    } else {
      // Assume it's already base64 encoded
      base64Image = image;
      this.brief('info', 'img_describe', `Processing base64 image (${base64Image.length} chars)`);
    }

    // Resize image if too large (width > 1920px) to keep payload manageable.
    // The step also reports the frame geometry: after a downscale the model
    // sees DIFFERENT pixels than the file holds, and only the model can read
    // coordinates — so without these numbers no caller could map a reported
    // position back to the original image (see src/utils/vision-frame.ts).
    const frameSource = await this.resizeImageIfNeeded(base64Image, imagePath);
    base64Image = frameSource.base64;

    // Attaching the frame block HERE (not in each tool) is what gets the size
    // info to every call path at once: screen, read_picture's cache miss, and
    // read_picture's new-focus merge all reach the model through this method.
    //
    // Prompt order: the caller's instruction, then the JSON output contract,
    // then the annotation coordinate rule, then the frame geometry, and —
    // last — the two-image diff clause. The diff clause stays last because it
    // is the only block that says "image 2 exists", and a trailing rule is
    // what the model reads as the final constraint.
    const promptBase =
      customPrompt +
      formatVisionJsonPrompt() +
      formatVisionAnnotationPrompt(frameSource.frame) +
      formatVisionFramePrompt(frameSource.frame);

    // Second image: resize it under the same width cap so both frames the model
    // receives share one geometry. A second frame that fails to decode must not
    // fail the describe call — the first frame is what the answer is about, so
    // a broken diff degrades to today's single-image behavior.
    let secondB64: string | undefined;
    if (secondImage) {
      try {
        secondB64 = (await this.resizeImageIfNeeded(secondImage)).base64;
      } catch (err) {
        this.brief('warn', 'img_describe', `Second image dropped: ${(err as Error).message}`);
        secondB64 = undefined;
      }
    }
    const promptWithDiff = secondB64 ? promptBase + DIFF_PROMPT_SUFFIX : promptBase;

    try {
      const raw = await imgDescribe(base64Image, promptWithDiff, signal, secondB64, VISION_JSON_SCHEMA);
      // The parser is the ONLY place a model answer becomes structured data:
      // it repairs, rescales to original pixels, and records every ambiguity
      // in `warnings`. It never throws, so a prose answer still yields a
      // usable, clearly-untrusted result.
      const vision = parseVisionDescription(raw, frameSource.frame);
      this.brief(
        'info',
        'img_describe',
        `Image description complete (${vision.description.length} chars, confidence ${vision.confidence}/10, ` +
          `${vision.annotations.length} annotation(s)${vision.warnings.length ? `, ${vision.warnings.length} warning(s)` : ''})`
      );
      return vision;
    } catch (err) {
      const errMsg = (err as Error).message;
      this.brief('error', 'img_describe', `Vision model error: ${errMsg}`);

      // Provide actionable guidance based on common failure modes.
      // Provider-aware: under DeepSeek there is no local Ollama server to
      // start and no `ollama pull` for the vision model — those hints would
      // send the user to the wrong fix.
      let guidance: string;
      const visionProfile = getProviderEntry(getApiProvider());
      if (errMsg.toLowerCase().includes('not found') || errMsg.toLowerCase().includes('does not exist')) {
        guidance = `The model "${VISION_MODEL}" is not available. Check ${visionProfile.visionEnv} and that your ${visionProfile.label} credentials have access to it.`;
      } else if (errMsg.toLowerCase().includes('connection') || errMsg.toLowerCase().includes('econnrefused')) {
        guidance = `The ${visionProfile.label} endpoint is not reachable. Check ${visionProfile.hostEnv} and your network connection.`;
      } else if (errMsg.toLowerCase().includes('timeout') || errMsg.toLowerCase().includes('timed out')) {
        guidance = `The vision model timed out. Try using a smaller image or a faster vision model.`;
      } else {
        guidance = `Unexpected error from vision model. Verify:\n  1. ${visionProfile.hostEnv} is correct: ${process.env[visionProfile.hostEnv] || visionProfile.defaultHost}\n  2. ${visionProfile.keyEnv} is set\n  3. ${visionProfile.visionEnv} is a vision-capable model`;
      }

      throw new Error(`Vision model failed: ${errMsg}\n\nGuidance: ${guidance}`, { cause: err });
    }
  }

  /**
   * Resize image if width > 1920px using sharp (cross-platform)
   * Returns the base64-encoded image and optional temp file path for cleanup
   * @throws Error if resize is needed but fails
   */
  private async resizeImageIfNeeded(
    base64Image: string,
    _originalPath?: string
  ): Promise<{ base64: string; frame?: VisionFrame }> {
    const maxWidth = VISION_MAX_WIDTH;

    try {
      // Decode base64 to buffer
      const imageBuffer = Buffer.from(base64Image, 'base64');
      const image = sharp(imageBuffer);

      // Get metadata to check dimensions
      const metadata = await image.metadata();
      const originalWidth = metadata.width ?? 0;
      const originalHeight = metadata.height ?? 0;

      if (!originalWidth || originalWidth <= maxWidth) {
        // No resize needed. Report the frame anyway: the geometry is what lets
        // the model answer "how big is this" and the agent map coordinates.
        return {
          base64: base64Image,
          frame: originalWidth
            ? { originalWidth, originalHeight, sentWidth: originalWidth, sentHeight: originalHeight }
            : undefined
        };
      }

      // Resize needed
      this.brief('info', 'img_describe', `Resizing image from ${originalWidth}px to ${maxWidth}px wide`);

      // Resize and convert to buffer
      const resizedBuffer = await sharp(imageBuffer).resize(maxWidth).toBuffer();
      // Re-read the ACTUAL output geometry instead of computing it: the
      // resize is width-locked so the height should be
      // round(originalHeight * maxWidth / originalWidth), but rounding and any
      // future `fit` change must not be guessed at — the model's scale factor
      // depends on these exact numbers.
      const resizedMeta = await sharp(resizedBuffer).metadata();
      const sentWidth = resizedMeta.width ?? maxWidth;
      const sentHeight = resizedMeta.height ?? 0;

      return {
        base64: resizedBuffer.toString('base64'),
        frame: { originalWidth, originalHeight, sentWidth, sentHeight }
      };
    } catch (err) {
      // An undecodable image must not fail the describe call: return the
      // original bytes and an undefined frame, which the prompt formatter turns
      // into the explicit "dimensions unknown" wording.
      if (base64Image) {
        this.brief('warn', 'img_describe', `Could not measure image geometry: ${(err as Error).message}`);
        return { base64: base64Image };
      }
      throw new Error(`Failed to process image: ${(err as Error).message}`, { cause: err });
    }
  }

  // ─── Multi-Focus Image Cache (readPictureCached) ───────────────────────

  /**
   * Normalize an absolute path to a stable, cross-platform string before hashing.
   * - Replace backslashes with forward slashes (Windows-safe)
   * - Lowercase the Windows drive letter
   * - Strip a trailing slash (but keep root '/')
   */
  private normalizeForHash(p: string): string {
    let n = p.replace(/\\/g, '/');
    if (/^[A-Z]:\//.test(n)) {
      n = n[0].toLowerCase() + n.slice(1);
    }
    if (n.length > 1 && n.endsWith('/')) {
      n = n.slice(0, -1);
    }
    return n;
  }

  /**
   * Compute the cache file path for a given image absolute path.
   * 16 hex chars of SHA-256 — filesystem-safe, fixed length, project-consistent
   * (matches wiki.ts and todo.ts hash conventions).
   */
  private getCacheFilePath(absolutePath: string): string {
    const hash = createHash('sha256').update(this.normalizeForHash(absolutePath)).digest('hex').slice(0, 16);
    return path.join(this.pictureCacheDir, `${hash}.json`);
  }

  /**
   * Compute the M cache token from the normalized path + all focuses (in order).
   * The token encodes the current state of the cache entry. The LLM passes it
   * back to authorize adding a new focus; a stale token returns the current
   * state without a vision call.
   *
   * Uses JSON.stringify of the [path, ...focuses] array rather than plain
   * string concatenation: `["a","bc"]` and `["ab","c"]` would produce the same
   * joined string, causing a token collision. JSON.stringify preserves the
   * element boundaries.
   */
  private computeCacheToken(absolutePath: string, focuses: string[]): string {
    const normalizedPath = this.normalizeForHash(absolutePath);
    return createHash('sha256')
      .update(JSON.stringify([normalizedPath, ...focuses]))
      .digest('hex')
      .slice(0, 16);
  }

  /**
   * Read a cache file. Returns null if the file is missing, corrupt, or
   * structurally invalid — the caller treats null as a cache miss.
   */
  /**
   * Read a cache file. Returns null if the file is missing, corrupt, or
   * structurally invalid — the caller treats null as a cache miss.
   */
  private readCacheFile(filePath: string): PictureCacheEntry | null {
    try {
      if (!fs.existsSync(filePath)) return null;
      const raw = fs.readFileSync(filePath, 'utf-8');
      // The validity rule (version + structured payload) lives in
      // vision-schema.ts so an entry written before the JSON contract — a plain
      // string `description`, or no `version` at all — is a self-healing miss.
      return validateVisionCacheEntry(JSON.parse(raw)) as PictureCacheEntry | null;
    } catch {
      return null; // corrupt JSON → treat as cache miss
    }
  }

  /**
   * Atomically write a cache entry. Delegates to the shared atomicWrite
   * (PID-suffixed temp + rename with Windows-EPERM retry + orphan cleanup),
   * so concurrent writers from different processes never observe a torn
   * write.
   */
  private writeCacheFile(filePath: string, entry: PictureCacheEntry): void {
    atomicWrite(filePath, JSON.stringify(entry, null, 2));
  }

  /**
   * Read an image with multi-focus caching. Returns accumulated [focus, description]
   * pairs and a cache token (M). Pass the token back to add a new focus.
   *
   * Flow:
   * - Cache miss (no file or stale statKey): vision call, write fresh entry, return pairs + M.
   * - Cache hit, no cache token: return cached pairs + M_current, no vision call (prompt ignored).
   * - Cache hit, valid token + new focus: vision call, add pair, return all pairs + new M.
   * - Cache hit, valid token + existing focus: no vision call, return all pairs + same M.
   * - Cache hit, stale token: no vision call, return current pairs + M_current.
   *
   * @param imagePath - Absolute path to the image file
   * @param prompt - Optional prompt (becomes the focus label; defaults to "general description")
   * @param cacheToken - Optional M token from a previous read; authorizes adding a new focus
   * @returns PictureResult with accumulated pairs and the current cache token
   */
  async readPictureCached(
    imagePath: string,
    prompt?: string,
    cacheToken?: string,
    signal?: AbortSignal
  ): Promise<PictureResult> {
    const focus = (prompt || 'general description').trim();
    const stat = fs.statSync(imagePath);
    // Include the file's magic-number format in the stat key: the same
    // path+size+mtime can denote different image bytes if the file is
    // re-encoded to a different format in place. Folding the format into the
    // key prevents a stale cached description from being reused across a
    // format change, without the shared layer knowing which provider is active.
    const format = sniffFileFormat(imagePath);
    const statKey = `${stat.mtimeMs}|${stat.size}|${format}`;
    const cacheFile = this.getCacheFilePath(imagePath);

    const entry = this.readCacheFile(cacheFile);
    const cacheHit = !!entry && entry.statKey === statKey;

    // Frame geometry for the RESULT (not the cache): it belongs to the file on
    // disk, so it is measured fresh on every call — a cache entry written
    // before this field existed must not yield a frame-less result. Reuses the
    // same sharp metadata read the describe path performs; a failure here only
    // means the note is omitted, never that the read fails.
    const frameForResult = async (): Promise<PictureResult['frame']> => {
      try {
        const metadata = await sharp(imagePath).metadata();
        const width = metadata.width ?? 0;
        const height = metadata.height ?? 0;
        if (!width) return undefined;
        return { originalWidth: width, originalHeight: height, sentWidth: width, sentHeight: height };
      } catch {
        return undefined;
      }
    };

    // Cache miss: vision call, write fresh entry
    if (!cacheHit) {
      this.brief('info', 'read_picture_cached', `cache miss: ${imagePath}`);
      const vision = await this.imgDescribe(imagePath, prompt, signal);
      // The entry records the frame the vision call actually measured: a cache
      // hit hands back the SAME geometry the coordinates in the annotations
      // belong to.
      const newEntry: PictureCacheEntry = {
        version: VISION_CACHE_VERSION,
        statKey,
        pairs: [{ focus, description: vision }]
      };
      this.writeCacheFile(cacheFile, newEntry);
      const token = this.computeCacheToken(imagePath, [focus]);
      return { pairs: newEntry.pairs, cacheToken: token, frame: vision.frame };
    }

    // Cache hit: compute the current token from existing focuses
    const currentFocuses = entry!.pairs.map((p) => p.focus);
    const currentToken = this.computeCacheToken(imagePath, currentFocuses);

    // No cache token passed: return cached pairs, no vision call (prompt ignored)
    if (!cacheToken) {
      this.brief('info', 'read_picture_cached', `cache hit (no token): ${imagePath}`);
      return { pairs: entry!.pairs, cacheToken: currentToken, frame: await frameForResult() };
    }

    // Stale token: return current state, no vision call
    if (cacheToken !== currentToken) {
      this.brief('info', 'read_picture_cached', `cache hit (stale token): ${imagePath}`);
      return { pairs: entry!.pairs, cacheToken: currentToken, frame: await frameForResult() };
    }

    // Valid token: check if focus exists (exact string match, trimmed)
    const existing = entry!.pairs.find((p) => p.focus.trim() === focus);
    if (existing) {
      this.brief('info', 'read_picture_cached', `cache hit (focus exists): ${imagePath}`);
      return { pairs: entry!.pairs, cacheToken: currentToken, frame: await frameForResult() };
    }

    // New focus: vision call, add pair, return all pairs + new token
    this.brief('info', 'read_picture_cached', `cache merge (new focus): ${imagePath}`);
    const vision = await this.imgDescribe(imagePath, prompt, signal);
    const updatedEntry: PictureCacheEntry = {
      version: VISION_CACHE_VERSION,
      statKey,
      pairs: [...entry!.pairs, { focus, description: vision }]
    };
    this.writeCacheFile(cacheFile, updatedEntry);
    const newToken = this.computeCacheToken(imagePath, [...currentFocuses, focus]);
    return { pairs: updatedEntry.pairs, cacheToken: newToken, frame: vision.frame };
  }

  /**
   * Request grant for sensitive operations
   * Parent is trusted but still respects mode
   * For bash: delegates to grant evaluator (6-step judging process)
   * For files: checks mode and allowed file
   * @param tool - The tool requesting grant
   * @param args - Tool arguments (path for file ops, command and intent for bash)
   * @returns Grant result with approval status and optional reason
   */
  async requestGrant(
    tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare',
    args: {
      path?: string;
      command?: string;
      intent?: string;
    }
  ): Promise<{ approved: boolean; reason?: string }> {
    const verdict = await this.evaluateGrantForLead(tool, args);
    // Record EVERY refusal at this chokepoint so downstream consumers (the
    // hint round's "## Recent Permission Blocks") get exact, structural
    // evidence instead of regex-classifying tool-result prose.
    if (!verdict.approved) {
      this.recordDenial(tool, args, verdict.reason);
    }
    return verdict;
  }

  /** The verdict computation, split out so requestGrant can record refusals. */
  private async evaluateGrantForLead(
    tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare',
    args: {
      path?: string;
      command?: string;
      intent?: string;
    }
  ): Promise<{ approved: boolean; reason?: string }> {
    // For bash: delegate to grant evaluator
    if (tool === 'bash') {
      return evaluateGrant('lead', { tool, ...args }, this);
    }

    // For files: existing logic
    if (this.modeState === 'plan') {
      // Knowledge capture is NOT a code change: `wiki_put` / `wiki_prepare`
      // only write the user-level knowledge base, never the project tree, so
      // plan mode allows them. They are listed here EXPLICITLY rather than
      // left to "the gate only knows about write_file/edit_file/bash", so a
      // future widening of the gate cannot silently start blocking them.
      if (tool === 'wiki_put' || tool === 'wiki_prepare') {
        return { approved: true };
      }
      // Check if the requested file matches the allowed file
      if (args.path && this.allowedFile) {
        const resolvedRequested = path.isAbsolute(args.path) ? args.path : path.resolve(this.workDir, args.path);
        const resolvedAllowed = path.isAbsolute(this.allowedFile)
          ? this.allowedFile
          : path.resolve(this.workDir, this.allowedFile);

        if (resolvedRequested === resolvedAllowed) {
          return { approved: true };
        }
      }

      // Allow writes into plan-mode-writable tool-output directories
      // (e.g. .mycc/longtext, .mycc/imgcache). These hold transient analysis
      // artifacts, not project source, so they stay writable in plan mode.
      if (args.path) {
        const resolvedRequested = path.isAbsolute(args.path) ? args.path : path.resolve(this.workDir, args.path);
        if (isPlanModeWritablePath(resolvedRequested, this.workDir)) {
          return { approved: true };
        }
      }

      return {
        approved: false,
        reason: `Error: You are in plan mode. DO NOT make any code change${this.allowedFile ? ` except editing the file at ${this.allowedFile}` : ''}`
      };
    }
    return { approved: true };
  }

  /**
   * Record a CHILD's refusal in the same ring as the lead's. The child's grant
   * path reaches evaluateGrant through the IPC handler, never through
   * Core.requestGrant, so without this a teammate's block is invisible to the
   * hint round. Public: the IPC handler is the caller.
   */
  recordChildDenial(
    sender: string,
    tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare',
    args: { path?: string; command?: string; intent?: string },
    reason: string | undefined
  ): void {
    this.recordDenial(tool, args, reason ? `${reason} (requested by @${sender})` : `requested by @${sender}`);
  }

  /**
   * Record a refusal and return the recorded entry (for callers that want it).
   *
   * Ring-buffer semantics: the newest MAX_RECENT_DENIALS are kept, oldest
   * dropped. `target` is the path for file ops and the command for bash, so a
   * consumer can say exactly WHAT was refused rather than "a write failed".
   */
  private recordDenial(
    tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare',
    args: { path?: string; command?: string; intent?: string },
    reason: string | undefined
  ): void {
    this.denialSeq += 1;
    this.recentDenials.push({
      tool,
      target: (tool === 'bash' ? args.command : args.path) ?? '(unknown)',
      reason: reason ?? '(no reason given)',
      kind: classifyDenial(reason),
      seq: this.denialSeq
    });
    if (this.recentDenials.length > MAX_RECENT_DENIALS) {
      this.recentDenials.shift();
    }
  }

  /**
   * The most recent REFUSED grant verdicts, newest last.
   *
   * Consumed by the hint round's "## Recent Permission Blocks" section so the
   * analyzer gets exact evidence (which tool, which target, which rule) instead
   * of classifying tool-result prose. Returns a DEEP copy — a shallow
   * `[...arr]` still shares the entry objects, so a caller mutating
   * `denials[0].kind` would silently rewrite the recorded history (a test that
   * mutates one entry used to corrupt the ring until the next process restart).
   */
  getRecentDenials(): GrantDenial[] {
    return this.recentDenials.map((d) => ({ ...d }));
  }

  /**
   * Request access to a file/directory outside the workspace.
   *
   * Checks existing grants first (session-scoped, one-way open).
   * If not yet granted, asks the user via question() with options 1/2/3/4.
   *
   * @param tool - The tool requesting external access
   * @param requestedPath - The resolved absolute path
   * @returns Result with approval, resolvedPath, and optional reason
   */
  async requestExternalPathAccess(
    tool: 'read_file' | 'write_file' | 'edit_file',
    requestedPath: string
  ): Promise<{ approved: boolean; resolvedPath: string; reason?: string }> {
    // Check if already granted
    const existingGrant = this.findExistingGrant(requestedPath, tool);
    if (existingGrant) {
      return { approved: true, resolvedPath: requestedPath };
    }

    // The QUESTION is the ask's own sentence; the shorthand legend is the
    // TERMINAL's answer surface (`terminalNote`) — its parser accepts exactly
    // those tokens. The webui card receives the question alone and renders
    // chips instead, so it never shows an answer it cannot accept.
    const action = this.externalAction(tool);
    const prompt = pathScopeQuestion(action, requestedPath);
    const terminalNote = pathScopeLegend(requestedPath, path.sep);

    const { answer: response } = await this.question(prompt, 'lead', {
      onEsc: 'n',
      pathScope: buildPathScopeAsk(tool, requestedPath, path.sep),
      terminalNote
    });
    const answer = response.trim();

    // Card answers arrive as the encoded path-scope document; the terminal (and
    // auto mode) answers with a shorthand token or a typed path. Anything the
    // card encoder wrote is re-validated here before it can reach the grant map.
    const typed = decodePathScopeAnswer(answer);
    if (typed?.scope === 'custom' && (typed.path ?? '').trim() === '')
      return { approved: false, resolvedPath: requestedPath, reason: 'Access denied by user' };
    const shorthand = typed ? undefined : this.parsePathScopeShorthand(answer);
    const scope: PathScopeKind | undefined = typed?.scope ?? shorthand;

    if (!scope) {
      return { approved: false, resolvedPath: requestedPath, reason: 'Access denied by user' };
    }

    if (scope === 'custom') {
      // `~` is advertised by the shorthand parser, so it must be expanded here:
      // `path.resolve('~/x')` yields `<cwd>/~/x`, a path the user never meant.
      const target = resolvePath(typed?.path ?? answer, this.getWorkDir());
      // THE GRANT IS RECORDED ONLY WHEN IT COVERS THE REQUEST. A typed path that
      // does not contain the requested file is a refusal, and a refusal must
      // leave no trace in the session-wide grant map: recording first would let
      // the next call to anything under `target` (including write_file) pass
      // with no prompt — the operation just refused would silently succeed one
      // turn later.
      if (!isPathContained(requestedPath, target)) {
        return {
          approved: false,
          resolvedPath: requestedPath,
          reason: `Access denied by user (only ${target} was allowed)`
        };
      }
      this.externalGrants.set(target, this.readScope(tool, 'folder_recursive'));
      return { approved: true, resolvedPath: requestedPath };
    }

    if (scope === 'file') {
      this.externalGrants.set(requestedPath, this.readScope(tool, 'file'));
      return { approved: true, resolvedPath: requestedPath };
    }

    // `folder_recursive` may name its own prefix — a card chip stands for the
    // path it DISPLAYS (`D:\dev`, not the requested file's folder), and the
    // hint text under it promised exactly that. A named-but-unusable prefix is
    // MALFORMED (deny), never a silent fallback to `yy`; only an absent prefix
    // means the terminal `yy` shorthand (the requested file's folder).
    if (typed?.scope === 'folder_recursive' && typed.path !== undefined && typed.path.trim() === '') {
      return { approved: false, resolvedPath: requestedPath, reason: 'Access denied by user' };
    }
    const folderTarget =
      typed?.scope === 'folder_recursive' && typed.path ? path.resolve(typed.path) : path.dirname(requestedPath);
    // The prefix travels FROM THE CLIENT (card chip / typed path / hostile
    // page), so it is validated like the custom branch above: a prefix that
    // does not contain the requested file promises less than it grants and is
    // refused, leaving no trace in the grant map.
    if (!isPathContained(requestedPath, folderTarget)) {
      return {
        approved: false,
        resolvedPath: requestedPath,
        reason: `Access denied by user (only ${folderTarget} was allowed)`
      };
    }
    this.externalGrants.set(folderTarget, this.readScope(tool, 'folder_recursive'));
    return { approved: true, resolvedPath: requestedPath };
  }

  /** Narrow a grant opened by a READ ask to its read-only form. */
  private readScope(tool: 'read_file' | 'write_file' | 'edit_file', scope: GrantScope): GrantScope {
    return tool === 'read_file' ? readScopeFor(scope) : scope;
  }

  /** The verb the permission prompt uses for a tool. */
  private externalAction(tool: 'read_file' | 'write_file' | 'edit_file'): string {
    return actionForTool(tool);
  }

  /**
   * Read a TERMINAL-style answer: `y` / `yy` / `n` / anything else = a typed
   * path to allow recursively. Returns undefined when the text is not a usable
   * answer at all (empty, or the abandoned-card sentence), so a missing user is
   * never read as consent.
   */
  private parsePathScopeShorthand(text: string): PathScopeKind | undefined {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    if (lower === 'y' || lower === 'yes') return 'file';
    if (lower === 'yy' || lower === 'yyes' || lower === 'recursive') return 'folder_recursive';
    if (lower === 'n' || lower === 'no') return undefined;
    // A path-looking answer (absolute, home-relative, or drive/UNC-rooted).
    if (/^(~|[\\/]|[A-Za-z]:[\\/])/.test(trimmed)) return 'custom';
    return undefined;
  }

  /**
   * Pre-grant external path access for a directory and all subdirectories.
   * Session-scoped — no user prompt is shown for paths under this directory.
   *
   * @param dir - Absolute directory path to auto-grant
   * @param writable - When true, grant read+write (folder_recursive) instead
   *   of the default read-only (folder_recursive_readonly). Used for shared
   *   cross-instance directories (e.g. the peer-discovery store
   *   ~/.mycc-store/discovery) that every mycc instance must freely read and
   *   write. Defaults to false so the default callers (skill directories)
   *   keep their read-only protection.
   */
  addExternalAutoGrant(dir: string, writable = false): void {
    this.externalGrants.set(dir, writable ? 'folder_recursive' : 'folder_recursive_readonly');
  }

  /**
   * Check if a path is covered by an existing session-scoped grant.
   *
   * A grant opened by a READ ask stays read-only: `folder_recursive` is the
   * write-capable scope, so letting a read click mint one would silently widen
   * the user's consent from "let me read this" to "let me write under here".
   *
   * Containment goes through `isPathContained` (path.relative based), never a
   * raw `startsWith`: a drive root (`D:\`) leaves a trailing separator that
   * `grantedPath + path.sep` double-counts, so a bare prefix comparison would
   * record a grant that can never match anything.
   *
   * @param requestedPath - The resolved absolute path to check
   * @param tool - The tool requesting access (read-only grants reject write tools)
   * @returns The matching GrantScope, or undefined if no grant covers this path
   */
  private findExistingGrant(
    requestedPath: string,
    tool?: 'read_file' | 'write_file' | 'edit_file'
  ): GrantScope | undefined {
    // Exact-file grants are compared tolerantly for the same reason folder
    // grants go through isPathContained: `D:\Dev\a.txt` and `d:\dev\a.txt` are
    // one file on Windows, and an exact string lookup would re-prompt (or, in
    // auto mode, silently deny) the file just granted.
    for (const [grantedPath, scope] of this.externalGrants) {
      if (scope !== 'file') continue;
      if (!isSamePath(grantedPath, requestedPath)) continue;
      // A file grant opened by a READ ask stays read-only.
      return tool === 'read_file' || tool === undefined ? 'file' : undefined;
    }

    // Check folder grants
    for (const [grantedPath, scope] of this.externalGrants) {
      if (scope === 'file') continue;
      // Read-only grants only allow read_file (the read-only tool)
      if (scope === 'folder_recursive_readonly' && tool !== 'read_file') {
        continue;
      }
      const contained = isPathContained(requestedPath, grantedPath);
      if (scope === 'folder_recursive_readonly' && contained) {
        return 'folder_recursive_readonly';
      }
      if (scope === 'folder_recursive' && contained) {
        return 'folder_recursive';
      }
      if (scope === 'folder' && path.dirname(path.resolve(requestedPath)) === path.resolve(grantedPath)) {
        return 'folder';
      }
    }

    return undefined;
  }

  /**
   * Wrap a slow operation with ESC-aware quick return
   *
   * When ESC is pressed during a slow operation:
   * - The original promise continues in background
   * - onCleanUp is called immediately
   * - The result of onCleanUp is returned to caller
   *
   * If ESC is not pressed, returns the original promise result.
   *
   * @param operation - A function that receives an AbortController and returns the slow operation promise
   * @param onCleanUp - Called when ESC is pressed, must return the fallback result
   * @returns Original result if not interrupted, or onCleanUp result if ESC pressed
   */
  async escAware<T>(
    operation: (abortController: AbortController) => Promise<T>,
    onCleanUp: () => T | Promise<T>
  ): Promise<T> {
    // Check if already in neglected mode (ESC already pressed before entering escAware)
    if (agentIO.isNeglectedMode()) {
      // Use verbose logging instead of brief to avoid showing internal messages to user
      this.verbose('escAware', 'ESC already pressed - returning cleanup result');
      return onCleanUp();
    }

    // Create abort controller for this operation and register it on agentIO's
    // global slot so triggerNeglection()'s getLlmAbortController()?.abort()
    // can reach it. This revives the dead-code abort path in triggerNeglection()
    // The slot is populated on entry so a neglected run aborts the same
    // The slot holds the same controller the caller's escAware resolves, so a
    // neglected run aborts it; the onNeglected callback below still fires too
    // controller, so they compose harmlessly. Belt-and-suspenders: the global
    // slot is a redundant backup that makes triggerNeglection()'s existing
    // abort call actually do something.
    const abortController = agentIO.createLlmAbortController();

    // Create a deferred promise that can be resolved when ESC is pressed
    let escResolver: ((value: T) => void) | null = null;
    const escPromise = new Promise<T>((resolve) => {
      escResolver = resolve;
    });

    // Register callback BEFORE starting the operation
    const onNeglectedHandler = async () => {
      // Use verbose logging instead of brief to avoid showing internal messages to user
      this.verbose('escAware', 'ESC pressed during slow operation - returning cleanup result');
      abortController.abort();
      const result = await onCleanUp();
      if (escResolver) {
        escResolver(result);
      }
    };
    const unsubscribe = agentIO.onNeglected(onNeglectedHandler);

    try {
      // Start the operation AFTER callback is registered, passing the abort controller
      const operationPromise = operation(abortController);

      // Suppress unhandled rejection from the losing promise BEFORE the race.
      // When ESC wins the race, operationPromise may reject during the race
      // itself (e.g., retryChat throws StreamAbortedError on the aborted signal
      // as soon as abortController.abort() fires inside onNeglectedHandler).
      // The .catch() must be attached before Promise.race, otherwise Node.js
      // detects an UnhandledPromiseRejection between the rejection and the
      // late .catch() attachment after the await.
      operationPromise.catch(() => {});

      // Race between the operation and ESC
      // MUST use await so finally runs after the race completes, not immediately
      return await Promise.race([operationPromise, escPromise]);
    } finally {
      // Release the global slot so the next escAware call (or a concurrent
      // self-registering retryChat) can register its own controller.
      agentIO.clearLlmAbortController();
      unsubscribe();
    }
  }
}
