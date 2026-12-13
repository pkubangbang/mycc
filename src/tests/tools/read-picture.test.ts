/**
 * read-picture.test.ts - Tests for the read_picture tool
 *
 * The tool is a thin wrapper over ctx.core.readPictureCached(). These tests
 * cover: path validation, result formatting, delegation to readPictureCached,
 * and error handling. The caching/vision logic itself lives in Core and is
 * not exercised here (readPictureCached is mocked).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';
import * as fs from 'fs';
import * as path from 'path';
import { readPictureTool } from '../../tools/read-picture.js';

import type { AgentContext, PictureResult } from '../../types.js';
import { createMockContext, createTempDir, removeTempDir, runTool, testSignal } from './test-utils.js';
import { visionDescription } from '../test-utils/vision-fixtures.js';
describe('readPictureTool', () => {
  let tempDir: string;
  let ctx: AgentContext;

  beforeEach(() => {
    tempDir = createTempDir();
    ctx = createMockContext(tempDir);
  });

  afterEach(() => {
    removeTempDir(tempDir);
    vi.restoreAllMocks();
  });

  /** Create a dummy image file (any bytes; readPictureCached is mocked). */
  function makeImage(name: string): string {
    const file = path.join(tempDir, name);
    fs.writeFileSync(file, Buffer.from('89504E470D0A1A0A', 'hex')); // PNG header bytes
    return file;
  }

  // ── Delegation & formatting ────────────────────────────────────────────

  it('should delegate to readPictureCached and format pairs + token on first read', async () => {
    makeImage('img.png');
    const result: PictureResult = {
      pairs: [{ focus: 'general description', description: visionDescription('A login form with two fields.') }],
      cacheToken: 'aaaaaaaaaaaaaaaa'
    };
    (ctx.core.readPictureCached as ReturnType<typeof vi.fn>).mockResolvedValue(result);

    const out = await runTool(readPictureTool, ctx, { path: 'img.png' }, testSignal);

    expect(ctx.core.readPictureCached).toHaveBeenCalledTimes(1);
    // Called with the absolute path, undefined prompt, undefined cache token
    const [absPath, prompt, cacheToken] = (ctx.core.readPictureCached as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(absPath).toBe(path.join(tempDir, 'img.png'));
    expect(prompt).toBeUndefined();
    expect(cacheToken).toBeUndefined();

    // Output renders the pair as a JSON document: focus, description, the
    // 0..10 confidence and the disclaimer ride together, so the reader cannot
    // see an answer without its trust metadata.
    expect(out).toContain('"focus": "general description"');
    expect(out).toContain('"description": "A login form with two fields."');
    expect(out).toContain('"confidence": 7');
    expect(out).toContain('self-reported number from 0 to 10');
    expect(out).toContain('```json');
    expect(out).toContain('Cache token: aaaaaaaaaaaaaaaa');
    expect(out).toContain('cache="aaaaaaaaaaaaaaaa"');
  });

  it('should pass prompt and cache token through to readPictureCached', async () => {
    makeImage('img.png');
    const result: PictureResult = {
      pairs: [
        { focus: 'general description', description: visionDescription('desc1') },
        { focus: 'What text is visible?', description: visionDescription('desc2') }
      ],
      cacheToken: 'bbbbbbbbbbbbbbbb'
    };
    (ctx.core.readPictureCached as ReturnType<typeof vi.fn>).mockResolvedValue(result);

    const out = await runTool(
      readPictureTool,
      ctx,
      {
        path: 'img.png',
        prompt: 'What text is visible?',
        cache: 'aaaaaaaaaaaaaaaa'
      },
      testSignal
    );

    const [absPath, prompt, cacheToken] = (ctx.core.readPictureCached as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(absPath).toBe(path.join(tempDir, 'img.png'));
    expect(prompt).toBe('What text is visible?');
    expect(cacheToken).toBe('aaaaaaaaaaaaaaaa');

    // Both pairs are rendered
    expect(out).toContain('"description": "desc1"');
    expect(out).toContain('"description": "desc2"');
    // The returned (new) token is surfaced
    expect(out).toContain('Cache token: bbbbbbbbbbbbbbbb');
  });

  it('should return cached pairs only when readPictureCached returns them (no vision detail at tool layer)', async () => {
    makeImage('img.png');
    const result: PictureResult = {
      pairs: [{ focus: 'general description', description: visionDescription('cached desc') }],
      cacheToken: 'cccccccccccccccc'
    };
    (ctx.core.readPictureCached as ReturnType<typeof vi.fn>).mockResolvedValue(result);

    const out = await runTool(readPictureTool, ctx, { path: 'img.png' }, testSignal);

    expect(out).toContain('cached desc');
    expect(out).toContain('Cache token: cccccccccccccccc');
  });

  // ── Path validation (unchanged from before) ────────────────────────────

  it('should block path traversal attacks', async () => {
    const out = await runTool(readPictureTool, ctx, { path: '../../../etc/passwd' }, testSignal);
    expect(out).toContain('Error: Path escapes workspace');
    expect(ctx.core.readPictureCached).not.toHaveBeenCalled();
  });

  it('should block absolute path outside workspace', async () => {
    const out = await runTool(readPictureTool, ctx, { path: '/etc/passwd' }, testSignal);
    expect(out).toContain('Error: Path escapes workspace');
    expect(ctx.core.readPictureCached).not.toHaveBeenCalled();
  });

  it('should expand ~ to home dir and reject it as escaping the workspace', async () => {
    // Regression: safePath previously used a bare path.resolve(workdir, p) that
    // did NOT expand `~`, so `~/some.png` resolved to `<workdir>/~/some.png`
    // (inside the workspace) and the tool reported "file not found" — silently
    // masking the wrong location. Now safePath uses resolvePath (matching
    // read/write/edit), so `~/some.png` expands to <home>/some.png, which is
    // outside the temp workdir and is rejected as escaping the workspace.
    const out = await runTool(readPictureTool, ctx, { path: '~/some.png' }, testSignal);
    expect(out).toContain('Error: Path escapes workspace: ~/some.png');
    expect(ctx.core.readPictureCached).not.toHaveBeenCalled();
  });

  it('should handle non-existent file', async () => {
    const out = await runTool(readPictureTool, ctx, { path: 'nope.png' }, testSignal);
    expect(out).toBe('Error: Image file not found: nope.png');
    expect(ctx.core.readPictureCached).not.toHaveBeenCalled();
  });

  it('should return an Error on unsupported extension (so isErrorResult bumps confusion)', async () => {
    // Regression: unsupported extensions previously returned a `Warning:`
    // prefix, which isErrorResult (tool.ts) does not match — the TOOL state
    // treated the result as a non-error (even decrementing confusion by 1
    // for "progress"), giving the agent a false success signal when nothing
    // was actually read. Now it returns `Error:` so the failure surfaces.
    const file = path.join(tempDir, 'doc.txt');
    fs.writeFileSync(file, 'hello');

    const out = await runTool(readPictureTool, ctx, { path: 'doc.txt' }, testSignal);

    expect(out).toContain('Error:');
    expect(out).toContain('.txt');
    expect(out).toContain('not a supported image format');
    expect(ctx.core.readPictureCached).not.toHaveBeenCalled();
  });

  it('should reject .bmp with a clear Error (not advertised as supported)', async () => {
    // Regression: .bmp used to be in the accept-list, but neither the vision
    // pipeline's decoder (sharp — no BMP decoder in this build) nor the
    // provider wire (DeepSeek rejects image/bmp with HTTP 400) supports it.
    // The accept-list must equal (decodable ∧ transmittable), so .bmp is now
    // rejected HERE with a clear message instead of failing later opaquely.
    const file = path.join(tempDir, 'pic.bmp');
    // "BM" magic + minimal body; content is irrelevant since it is rejected on
    // extension before any decode is attempted.
    fs.writeFileSync(file, Buffer.from('424D0000000000000000000000000000', 'hex'));

    const out = await runTool(readPictureTool, ctx, { path: 'pic.bmp' }, testSignal);

    expect(out).toContain('Error:');
    expect(out).toContain('.bmp');
    expect(out).toContain('not a supported image format');
    // The supported list must NOT include .bmp.
    expect(out).not.toContain('.bmp,');
    expect(ctx.core.readPictureCached).not.toHaveBeenCalled();
  });

  it('should read image from subdirectory', async () => {
    const sub = path.join(tempDir, 'sub');
    fs.mkdirSync(sub);
    const file = path.join(sub, 'nested.png');
    fs.writeFileSync(file, Buffer.from('89504E470D0A1A0A', 'hex'));

    (ctx.core.readPictureCached as ReturnType<typeof vi.fn>).mockResolvedValue({
      pairs: [{ focus: 'general description', description: visionDescription('nested') }],
      cacheToken: 'dddddddddddddddd'
    });

    const out = await runTool(readPictureTool, ctx, { path: 'sub/nested.png' }, testSignal);

    const [absPath] = (ctx.core.readPictureCached as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(absPath).toBe(path.join(tempDir, 'sub', 'nested.png'));
    expect(out).toContain('nested');
  });

  // ── Error handling ──────────────────────────────────────────────────────

  it('should return an error message if readPictureCached throws', async () => {
    makeImage('img.png');
    (ctx.core.readPictureCached as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('vision model failed'));

    const out = await runTool(readPictureTool, ctx, { path: 'img.png' }, testSignal);

    expect(out).toContain('Error:');
    expect(out).toContain('vision model failed');
  });

  // ── Tool metadata ──────────────────────────────────────────────────────

  it('should have correct metadata', () => {
    expect(readPictureTool.name).toBe('read_picture');
    expect(readPictureTool.scope).toEqual(['main', 'child']);
    expect(readPictureTool.input_schema.required).toContain('path');
    // cache and prompt are optional properties
    const props = readPictureTool.input_schema.properties as Record<string, unknown>;
    expect(props).toHaveProperty('cache');
    expect(props).toHaveProperty('prompt');
  });
});
