/**
 * path-validation.test.ts - Tests for path validation across tools
 *
 * Strengthened (PR-B, test-strength gap flagged in dir-3/dir-4 code reviews):
 * the old assertions used a bare `toContain('Error:')`, which is satisfied by
 * ANY error string — including an incidental error from a regression that
 * silently allowed the traversal. Each assertion now pins the EXACT rejection
 * reason each tool emits for the pattern under test, locking the security
 * guard end-to-end:
 *   - Traversal patterns (`../../../etc/passwd`) resolve outside the workspace
 *     but are NOT sensitive system paths → the tools call
 *     requestExternalPathAccess(), the mock denies with reason
 *     'Path escapes workspace', and the tools return `Error: Path escapes workspace`.
 *   - Absolute system paths (`/etc/passwd`, `/root/.ssh/id_rsa`) resolve
 *     outside the workspace AND match checkSensitivePath() → write/edit
 *     short-circuit to `Error: Cannot <write|edit> to <path> — <reason>.
 *     This path is protected from automated modification.` BEFORE the
 *     external-access check. read has no sensitive-path guard, so it still
 *     goes through requestExternalPathAccess → `Error: Path escapes workspace`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import { readTool } from '../../tools/read.js';
import { writeTool } from '../../tools/write.js';
import { editTool } from '../../tools/edit.js';

import type { AgentContext } from '../../types.js';
import {
  createMockContext,
  createTempDir,
  pathTraversalPatterns,
  removeTempDir,
  runTool,
  testSignal
} from './test-utils.js';
// Traversal patterns: resolve outside the workspace but are NOT sensitive
// system paths, so they reach the requestExternalPathAccess() denial.
//
// IMPORTANT: the target must NOT itself match checkSensitivePath() — a
// traversal like `../../../etc/passwd` RESOLVES to `/etc/passwd`, which IS a
// sensitive system path, so write/edit short-circuit to the protected-path
// rejection ("Cannot write to /etc/passwd — system configuration directory")
// BEFORE the external-access check. That is correct, secure behavior — but
// it means /etc/passwd is the WRONG target for asserting the external-access
// branch. Use a non-sensitive external target (`../../../tmp/...`) so the
// traversal genuinely reaches requestExternalPathAccess → 'Path escapes
// workspace'. The sensitive-path branch is covered separately below.
const traversalPatterns = ['../../../tmp/mycc-traversal-probe.txt'];

// Absolute system paths: resolve outside the workspace AND match
// checkSensitivePath(), so write/edit short-circuit to the protected-path
// rejection. (read has no sensitive-path guard, so it denies via
// requestExternalPathAccess regardless.)
//
// The sensitive-path guard is platform-split: Unix system prefixes apply on
// POSIX only, while drive-letter paths such as `D:\root\...` stay writable on
// Windows. These cases are skipped there.
const sensitiveSystemPaths = ['/etc/passwd', '/root/.ssh/id_rsa'];
const isWindows = process.platform === 'win32';

describe('path validation', () => {
  let tempDir: string;
  let ctx: AgentContext;

  beforeEach(() => {
    tempDir = createTempDir();
    ctx = createMockContext(tempDir);
  });

  afterEach(() => {
    removeTempDir(tempDir);
  });

  describe('readTool', () => {
    // read has no checkSensitivePath guard — every external path goes through
    // requestExternalPathAccess(), which the mock denies with 'Path escapes workspace'.
    for (const pattern of [...traversalPatterns, ...sensitiveSystemPaths]) {
      it(`should block path traversal pattern: ${pattern}`, async () => {
        const result = await runTool(readTool, ctx, { path: pattern }, testSignal);
        expect(result).toContain('Error: Path escapes workspace');
      });
    }

    // The shared security corpus (`pathTraversalPatterns`) must NOT be refused
    // vacuously: every entry has to reach the guard and be denied, and the
    // denial reason must be the traversal rule — not e.g. "file not found".
    it.each(pathTraversalPatterns)(
      'denies the shared traversal corpus entry %s at the guard (not by accident)',
      async (pattern) => {
        const result = await runTool(readTool, ctx, { path: pattern }, testSignal);
        expect(result).toContain('Error: Path escapes workspace');
        expect(result).not.toContain('File not found');
      }
    );
  });

  describe('writeTool', () => {
    for (const pattern of traversalPatterns) {
      it(`should block path traversal pattern: ${pattern}`, async () => {
        const result = await runTool(
          writeTool,
          ctx,
          {
            path: pattern,
            content: 'malicious'
          },
          testSignal
        );
        // Traversal patterns reach the external-access denial.
        expect(result).toContain('Error: Path escapes workspace');
      });
    }
    for (const pattern of sensitiveSystemPaths) {
      it.skipIf(isWindows)(`should block sensitive system path: ${pattern}`, async () => {
        const result = await runTool(
          writeTool,
          ctx,
          {
            path: pattern,
            content: 'malicious'
          },
          testSignal
        );
        // Sensitive system paths short-circuit to the protected-path
        // rejection before the external-access check — assert that exact
        // branch, not a generic 'Error:'.
        expect(result).toContain('Error: Cannot write to ');
        expect(result).toContain('protected from automated modification');
      });
    }
  });

  describe('editTool', () => {
    for (const pattern of traversalPatterns) {
      it(`should block path traversal pattern: ${pattern}`, async () => {
        const result = await runTool(
          editTool,
          ctx,
          {
            path: pattern,
            old_text: 'test',
            new_text: 'test'
          },
          testSignal
        );
        // Traversal patterns reach the external-access denial.
        expect(result).toContain('Error: Path escapes workspace');
      });
    }
    for (const pattern of sensitiveSystemPaths) {
      it.skipIf(isWindows)(`should block sensitive system path: ${pattern}`, async () => {
        const result = await runTool(
          editTool,
          ctx,
          {
            path: pattern,
            old_text: 'test',
            new_text: 'test'
          },
          testSignal
        );
        // Sensitive system paths short-circuit to the protected-path
        // rejection before the external-access check — assert that exact
        // branch, not a generic 'Error:'.
        expect(result).toContain('Error: Cannot edit ');
        expect(result).toContain('protected from automated modification');
      });
    }
  });
});
