/**
 * read.test.ts - Tests for the read tool
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';
import * as fs from 'fs';
import * as path from 'path';
import { readTool } from '../../tools/read.js';

import type { AgentContext } from '../../types.js';
import { splitReadAnchor, formatReadAnchor } from '../../utils/path.js';
import { createMockContext, createTempDir, removeTempDir, runTool, testSignal } from './test-utils.js';
describe('readTool', () => {
  let tempDir: string;
  let ctx: AgentContext;

  beforeEach(() => {
    tempDir = createTempDir();
    ctx = createMockContext(tempDir);
  });

  afterEach(() => {
    removeTempDir(tempDir);
  });

  it('should read file contents', async () => {
    const testFile = path.join(tempDir, 'test.txt');
    fs.writeFileSync(testFile, 'Hello, World!');

    const result = await runTool(readTool, ctx, { path: 'test.txt' }, testSignal);

    // Result now includes header with file stats
    expect(result).toContain('Hello, World!');
    expect(result).toContain('File: test.txt');
    expect(result).toContain('Chars:');
  });

  it('should read file with limit parameter', async () => {
    const testFile = path.join(tempDir, 'test.txt');
    const content = 'line1\nline2\nline3\nline4\nline5';
    fs.writeFileSync(testFile, content);

    const result = await runTool(readTool, ctx, { path: 'test.txt', limit: 2 }, testSignal);

    // The limit must actually truncate: lines beyond it are NOT returned.
    expect(result).toContain('File: test.txt');
    expect(result).toContain('line1');
    expect(result).toContain('line2');
    expect(result).not.toContain('line3');
    expect(result).not.toContain('line5');
    // The header advertises the truncation so the LLM knows more remains.
    expect(result).toContain('Lines: 2/5');
  });

  it('should handle limit larger than file', async () => {
    const testFile = path.join(tempDir, 'test.txt');
    fs.writeFileSync(testFile, 'single line');

    const result = await runTool(readTool, ctx, { path: 'test.txt', limit: 100 }, testSignal);

    // Result now includes header
    expect(result).toContain('single line');
    expect(result).toContain('File: test.txt');
  });

  it('should block path traversal attacks', async () => {
    const result = await runTool(readTool, ctx, { path: '../../../etc/passwd' }, testSignal);

    // read has no sensitive-path guard; every external path goes through
    // requestExternalPathAccess, which the mock denies with 'Path escapes workspace'.
    expect(result).toContain('Error: Path escapes workspace');
  });

  it('should block absolute path outside workspace', async () => {
    const result = await runTool(readTool, ctx, { path: '/etc/passwd' }, testSignal);

    expect(result).toContain('Error: Path escapes workspace');
  });

  it('should block null byte injection', async () => {
    const result = await runTool(readTool, ctx, { path: 'test.txt\x00../../../etc/passwd' }, testSignal);

    // The null-byte path resolves outside the workspace, so it is denied via
    // requestExternalPathAccess (not silently read).
    expect(result).toContain('Error: Path escapes workspace');
  });

  it('should read file from subdirectory', async () => {
    const subdir = path.join(tempDir, 'subdir');
    fs.mkdirSync(subdir);
    const testFile = path.join(subdir, 'nested.txt');
    fs.writeFileSync(testFile, 'nested content');

    const result = await runTool(readTool, ctx, { path: 'subdir/nested.txt' }, testSignal);

    expect(result).toContain('nested content');
    expect(result).toContain('File: subdir/nested.txt');
  });

  it('should handle non-existent file', async () => {
    const result = await runTool(readTool, ctx, { path: 'nonexistent.txt' }, testSignal);

    expect(result).toContain('Error:');
    expect(result).toContain('File not found');
  });

  it('should show head/tail preview for minified files with extremely long lines', async () => {
    const testFile = path.join(tempDir, 'large.txt');
    // Create a file with one very long line (300,000 chars, no newlines)
    // This exceeds MAX_LINE_LENGTH (5000) and should show a preview
    const largeContent = 'x'.repeat(300000);
    fs.writeFileSync(testFile, largeContent);

    const result = await runTool(readTool, ctx, { path: 'large.txt' }, testSignal);

    // Should show a preview with head + tail of the long line, not an error
    expect(result).toContain('File: large.txt');
    // Source emits "Extremely long lines (likely minified)" — capital E.
    expect(result).toContain('Extremely long lines');
    expect(result).toContain('minified');
    // Should still contain actual file content (the x's)
    expect(result).toContain('x');
    // Should show the omitted chars count
    expect(result).toContain('chars omitted');
  });

  it('should handle file with only newlines', async () => {
    const testFile = path.join(tempDir, 'newlines.txt');
    fs.writeFileSync(testFile, '\n\n\n');

    const result = await runTool(readTool, ctx, { path: 'newlines.txt' }, testSignal);

    // Result now includes header
    expect(result).toContain('\n\n\n');
    expect(result).toContain('File: newlines.txt');
  });

  it('should handle symlink within workspace', async () => {
    // Skip on Windows: symlink creation requires admin privileges
    if (process.platform === 'win32') {
      return;
    }
    const realFile = path.join(tempDir, 'real.txt');
    fs.writeFileSync(realFile, 'real content');

    const symlink = path.join(tempDir, 'link.txt');
    fs.symlinkSync(realFile, symlink);

    const result = await runTool(readTool, ctx, { path: 'link.txt' }, testSignal);

    expect(result).toContain('real content');
    expect(result).toContain('File: link.txt');
  });

  it('should handle paths with spaces', async () => {
    const dir = path.join(tempDir, 'space folder');
    fs.mkdirSync(dir);
    const testFile = path.join(dir, 'space file.txt');
    fs.writeFileSync(testFile, 'space content');

    const result = await runTool(readTool, ctx, { path: 'space folder/space file.txt' }, testSignal);

    expect(result).toContain('space content');
    expect(result).toContain('File: space folder/space file.txt');
  });

  it('should strip BOM from UTF-8 file', async () => {
    const testFile = path.join(tempDir, 'bom.txt');
    fs.writeFileSync(testFile, '﻿' + 'Hello, World!');

    const result = await runTool(readTool, ctx, { path: 'bom.txt' }, testSignal);

    // Should contain the content but NOT the BOM character
    expect(result).toContain('Hello, World!');
    expect(result).not.toContain('﻿');
  });

  it('should read normal file without BOM unchanged', async () => {
    const testFile = path.join(tempDir, 'no-bom.txt');
    fs.writeFileSync(testFile, 'Normal content');

    const result = await runTool(readTool, ctx, { path: 'no-bom.txt' }, testSignal);

    expect(result).toContain('Normal content');
  });

  it('should handle CJK content with BOM', async () => {
    const testFile = path.join(tempDir, 'cjk-bom.txt');
    fs.writeFileSync(testFile, '﻿' + '你好世界');

    const result = await runTool(readTool, ctx, { path: 'cjk-bom.txt' }, testSignal);

    expect(result).toContain('你好世界');
    expect(result).not.toContain('﻿');
  });

  it('should have correct metadata', () => {
    expect(readTool.name).toBe('read_file');
    expect(readTool.scope).toEqual(['main', 'child']);
    expect(readTool.input_schema.required).toContain('path');
  });

  // ── continuation anchor: `path::line` ──

  /** A file whose line N is `lineN`, long enough to force a line-limit read. */
  function writeNumberedFile(name: string, lineCount: number): string {
    const file = path.join(tempDir, name);
    const body = Array.from({ length: lineCount }, (_, i) => `line${i + 1}`).join('\n');
    fs.writeFileSync(file, body);
    return file;
  }

  it('should emit a continuation anchor when the line limit truncates', async () => {
    writeNumberedFile('big.txt', 1200);

    const result = await runTool(readTool, ctx, { path: 'big.txt' }, testSignal);

    // 1200 lines, default cap 1000 → the 1001st line is the unread remainder.
    expect(result).toContain('Lines: 1000/1200');
    expect(result).toContain('200 more lines not shown');
    expect(result).toContain('big.txt::1001');
    // The anchor is on its own line so a copy-paste yields a clean path.
    expect(result.split('\n')).toContain('big.txt::1001');
  });

  it('should read from a continuation anchor for the remainder', async () => {
    writeNumberedFile('big.txt', 1200);

    const result = await runTool(readTool, ctx, { path: 'big.txt::1001' }, testSignal);

    // Only the tail is returned, and the header names the range it covers.
    expect(result).toContain('line1001');
    expect(result).toContain('line1200');
    expect(result).not.toContain('line1000\n');
    expect(result).toContain('Lines: 1001-1200/1200');
    // Reaching EOF emits no further anchor.
    expect(result).not.toContain('big.txt::1201');
    expect(result).not.toContain('more lines not shown');
  });

  it('should chain anchors so a continuation is itself continuable', async () => {
    writeNumberedFile('big.txt', 2500);

    const first = await runTool(readTool, ctx, { path: 'big.txt' }, testSignal);
    expect(first).toContain('big.txt::1001');

    const second = await runTool(readTool, ctx, { path: 'big.txt::1001' }, testSignal);
    expect(second).toContain('line1001');
    expect(second).toContain('Lines: 1001-2000/2500');
    expect(second).toContain('big.txt::2001');

    const third = await runTool(readTool, ctx, { path: 'big.txt::2001' }, testSignal);
    expect(third).toContain('line2500');
    expect(third).toContain('Lines: 2001-2500/2500');
  });

  it('should apply limit from the anchor start line', async () => {
    writeNumberedFile('big.txt', 10);

    const result = await runTool(readTool, ctx, { path: 'big.txt::3', limit: 2 }, testSignal);

    expect(result).toContain('line3');
    expect(result).toContain('line4');
    expect(result).not.toContain('line1\n');
    expect(result).not.toContain('line2\n');
    expect(result).not.toContain('line5');
    expect(result).toContain('Lines: 3-4/10');
    expect(result).toContain('big.txt::5');
  });

  it('should round-trip an anchor through a subdirectory path', async () => {
    const subdir = path.join(tempDir, 'subdir');
    fs.mkdirSync(subdir);
    fs.writeFileSync(path.join(subdir, 'nested.txt'), 'a\nb\nc\nd');

    const result = await runTool(readTool, ctx, { path: 'subdir/nested.txt::2' }, testSignal);

    expect(result).toContain('File: subdir/nested.txt');
    expect(result).toContain('Lines: 2-4/4');
    expect(result).not.toContain('\nb\nb');
  });

  it('should report an anchor past the end of the file instead of an empty body', async () => {
    writeNumberedFile('short.txt', 5);

    const result = await runTool(readTool, ctx, { path: 'short.txt::99' }, testSignal);

    expect(result).toContain('No content at line 99');
    expect(result).toContain('short.txt has only 5 lines');
    expect(result).not.toContain('::100');
  });

  it('should not emit an anchor for a complete read', async () => {
    fs.writeFileSync(path.join(tempDir, 'small.txt'), 'one\ntwo');

    const result = await runTool(readTool, ctx, { path: 'small.txt' }, testSignal);

    expect(result).toContain('one\ntwo');
    expect(result).not.toContain('small.txt::');
    expect(result).toContain('Lines: 2');
  });

  it('should emit a continuation anchor when the char limit truncates', async () => {
    const previous = process.env.TOKEN_THRESHOLD;
    process.env.TOKEN_THRESHOLD = '100'; // char limit = 50 chars
    try {
      const file = path.join(tempDir, 'chars.txt');
      fs.writeFileSync(file, Array.from({ length: 40 }, (_, i) => `row${i + 1}`).join('\n'));

      const result = await runTool(readTool, ctx, { path: 'chars.txt' }, testSignal);

      expect(result).toContain('more chars not shown');
      // The anchor resumes at the first line not fully shown.
      expect(result).toMatch(/chars\.txt::\d+/);
      expect(result).toContain('by passing this anchor');
    } finally {
      if (previous === undefined) delete process.env.TOKEN_THRESHOLD;
      else process.env.TOKEN_THRESHOLD = previous;
    }
  });

  it('should treat a non-numeric :: suffix as part of the file path', async () => {
    // A literal `::` is not expressible in a Windows name (NTFS rejects `:`),
    // so the parse-level contract is pinned by the splitReadAnchor cases below;
    // here we only assert the handler reads a normal file whose path ends in a
    // non-numeric `::`-free suffix without inventing an anchor.
    fs.writeFileSync(path.join(tempDir, 'normal.txt'), 'literal content');

    const result = await runTool(readTool, ctx, { path: 'normal.txt' }, testSignal);

    expect(result).toContain('literal content');
    expect(result).toContain('File: normal.txt');
    expect(result).not.toContain('normal.txt::');
  });

  it('should keep the security guard on the stripped path', async () => {
    // The anchor must not smuggle a traversal past requestExternalPathAccess.
    const result = await runTool(readTool, ctx, { path: '../../../etc/passwd::5' }, testSignal);

    expect(result).toContain('Error: Path escapes workspace');
  });

  describe('splitReadAnchor / formatReadAnchor', () => {
    it('should return a plain path unchanged', () => {
      expect(splitReadAnchor('src/tools/bash.ts')).toEqual({ path: 'src/tools/bash.ts', startLine: 1 });
      expect(splitReadAnchor('')).toEqual({ path: '', startLine: 1 });
    });

    it('should split a relative anchor', () => {
      expect(splitReadAnchor('README.md::20')).toEqual({ path: 'README.md', startLine: 20 });
    });

    it('should split an absolute Windows anchor on the last ::', () => {
      expect(splitReadAnchor('d:\\dev\\mycc\\README.md::120')).toEqual({
        path: 'd:\\dev\\mycc\\README.md',
        startLine: 120
      });
    });

    it('should split on the last :: when the name itself contains ::', () => {
      expect(splitReadAnchor('weird::name.txt::7')).toEqual({ path: 'weird::name.txt', startLine: 7 });
    });

    it('should ignore a non-numeric suffix', () => {
      expect(splitReadAnchor('a::b')).toEqual({ path: 'a::b', startLine: 1 });
      expect(splitReadAnchor('a::b12')).toEqual({ path: 'a::b12', startLine: 1 });
    });

    it('should ignore a zero or empty-base anchor', () => {
      expect(splitReadAnchor('a.txt::0')).toEqual({ path: 'a.txt::0', startLine: 1 });
      expect(splitReadAnchor('::12')).toEqual({ path: '::12', startLine: 1 });
    });

    it('should format and re-split symmetrically', () => {
      const anchor = formatReadAnchor('src/tools/read.ts', 1001);
      expect(anchor).toBe('src/tools/read.ts::1001');
      expect(splitReadAnchor(anchor)).toEqual({ path: 'src/tools/read.ts', startLine: 1001 });
    });
  });

  it('should pass the start-line offset as the brief detail argument', async () => {
    writeNumberedFile('big.txt', 1200);
    const brief = ctx.core.brief as unknown as ReturnType<typeof vi.fn>;
    brief.mockClear();

    await runTool(readTool, ctx, { path: 'big.txt::1001' }, testSignal);

    // The 4th argument is the greyed detail after the tool tag:
    //   [read] big.txt (text) from line 1001
    const readCall = brief.mock.calls.find((c: unknown[]) => c[1] === 'read' && String(c[2]).includes('big.txt'));
    expect(readCall).toBeDefined();
    expect(readCall![2]).toBe('big.txt (text)');
    expect(readCall![3]).toBe('from line 1001');
  });

  it('should pass no detail argument for a first-page read', async () => {
    fs.writeFileSync(path.join(tempDir, 'small.txt'), 'one\ntwo');
    const brief = ctx.core.brief as unknown as ReturnType<typeof vi.fn>;
    brief.mockClear();

    await runTool(readTool, ctx, { path: 'small.txt' }, testSignal);

    const readCall = brief.mock.calls.find((c: unknown[]) => c[1] === 'read' && String(c[2]).includes('small.txt'));
    expect(readCall).toBeDefined();
    expect(readCall![2]).toBe('small.txt (text)');
    expect(readCall![3]).toBeUndefined();
  });

  // ── pure read: no handler intercepts special file types ──

  it('should return full content for a crossroad JSON file (no handler intercepts)', async () => {
    // read_file is now pure: it always returns the actual file content to the
    // LLM. Previously a crossroad-json-handler intercepted and returned a short
    // summary instead of the content — the LLM could never edit what it
    // "read". Now the full JSON is returned, so edit_file old_text matching
    // works. The display/replay concern moved to bash display=true +
    // mycc-pretty-print --type=crossroad.
    const record = {
      sessionId: 'test-session',
      timestamp: 1700000000000,
      prefix: 'I was about to say one thing.',
      candidates: ['go forward option', 'go backward option', 'synthesize option'],
      continuation: 'But actually, let me reconsider the assumptions.'
    };
    const testFile = path.join(tempDir, 'crossroad-1700000000000.json');
    fs.writeFileSync(testFile, JSON.stringify(record, null, 2));

    const result = await runTool(readTool, ctx, { path: 'crossroad-1700000000000.json' }, testSignal);

    // The FULL JSON content is returned to the LLM (with header), not a short
    // confirmation. The LLM can see the real text and edit it.
    expect(result).toContain('File: crossroad-1700000000000.json');
    expect(result).toContain('"prefix"');
    expect(result).toContain('"continuation"');
    expect(result).toContain('I was about to say one thing.');
    expect(result).toContain('But actually, let me reconsider the assumptions.');
    // No handler summary — that mechanism was removed.
    expect(result).not.toContain('replayed to terminal');
  });
});
