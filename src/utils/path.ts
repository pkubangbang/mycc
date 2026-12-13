/**
 * path.ts - Shared path resolution utilities
 *
 * Provides consistent path handling for read/write/edit tools:
 * - Expands ~ to user's home directory
 * - Resolves relative paths against workdir
 * - Handles absolute paths
 */

import * as path from 'path';
import * as os from 'os';

/**
 * Resolve a path that may include ~, relative paths, or absolute paths.
 *
 * 1. Expands ~ to the user's home directory
 * 2. Resolves relative paths against workdir
 * 3. Returns the canonical absolute path
 *
 * @param p - The raw path from tool arguments (may include ~)
 * @param workdir - The current working directory
 * @returns The resolved absolute path
 */
export function resolvePath(p: string, workdir: string): string {
  // Guard against missing/non-string path argument. Tool callers (the LLM)
  // may omit `path` or pass a non-string value; without this guard we throw
  // "Cannot read properties of undefined (reading 'startsWith')" from the
  // .startsWith call below, which escapes to the tool dispatcher as an
  // opaque "Error executing <tool>: ..." and is hard to diagnose.
  if (typeof p !== 'string' || p.length === 0) {
    throw new Error('path argument is required and must be a non-empty string. Provide a valid file path.');
  }

  // Expand ~ to home directory
  if (p.startsWith('~')) {
    const home = os.homedir();
    p = path.join(home, p.slice(1));
  }

  // Resolve relative to workdir (no-op if already absolute)
  return path.resolve(workdir, p);
}

/**
 * Robust workspace-containment check.
 *
 * A bare `resolved.startsWith(workdir)` is unsafe: a sibling directory that
 * shares a prefix (e.g. workdir `/proj/mycc` vs `/proj/mycc-evil/escape.txt`)
 * passes the prefix test and escapes the workspace. The correct check is
 * `path.relative(workdir, resolved)`:
 *   - ''        → resolved IS the workdir (contained)
 *   - '..'/'..' → resolved is outside or an ancestor (not contained)
 *   - otherwise → resolved is inside (contained)
 * On Windows `path.relative` is case-insensitive for drive letters, so this
 * also avoids false "external" results from case differences.
 *
 * @param resolved - already-absolute path (run through resolvePath first)
 * @param workdir  - the workspace root (absolute)
 * @returns true if `resolved` is the workdir itself or inside it
 */
export function isInsideWorkspace(resolved: string, workdir: string): boolean {
  if (workdir === '') return false;
  const rel = path.relative(workdir, resolved);
  return rel === '' || (!path.isAbsolute(rel) && !rel.startsWith('..'));
}

/**
 * A `read_file` continuation anchor: `<path>::<line>` with a 1-based line.
 *
 * The greedy `.*` prefix makes the match split on the LAST `::`, so a Windows
 * drive letter (`d:\dir\f.ts`) or a file whose name itself contains `::` still
 * parses correctly. The 1–9 digit cap keeps an overflowing line number from
 * being accepted. The anchor is read_file's own OUTPUT (a presentation of an
 * unread remainder), never a filesystem identity: it is stripped here before
 * the path reaches resolvePath / path grants.
 */
const READ_ANCHOR_RE = /^(.*)::(\d{1,9})$/;

/**
 * Split a read continuation anchor into its filesystem path and start line.
 *
 * A string that is not an anchor is returned unchanged with `startLine: 1`,
 * so callers can apply this unconditionally.
 */
export function splitReadAnchor(rawPath: string): { path: string; startLine: number } {
  const m = READ_ANCHOR_RE.exec(rawPath);
  if (!m) return { path: rawPath, startLine: 1 };
  const startLine = Number(m[2]);
  if (m[1].length === 0 || startLine < 1) return { path: rawPath, startLine: 1 };
  return { path: m[1], startLine };
}

/** Render the anchor a truncated `read_file` result appends for continuation. */
export function formatReadAnchor(rawPath: string, line: number): string {
  return `${rawPath}::${line}`;
}

/**
 * Equality test for two directory paths, tolerant of the differences the OS
 * itself ignores.
 *
 * A raw `a === b` string compare is wrong for the same directory spelled two
 * ways:
 *   - On Windows the drive letter case is not significant (`D:\proj` and
 *     `d:\proj` are the same folder). Node's `process.cwd()` preserves the
 *     case the shell used, so a session recorded from `D:\proj` fails to
 *     restore from a shell sitting in `d:\proj` (and vice versa) — the
 *     `/fork` "Working directory mismatch" false positive.
 *   - Trailing separators (`D:\proj\`) and `.`/`..` segments differ textually
 *     but resolve to the same place.
 *
 * Implementation: `path.resolve` removes trailing separators and collapses
 * `.`/`..`; `path.normalize` folds separator style. On Windows the comparison
 * is then case-folded (NTFS/ReFS are case-insensitive by default); on POSIX
 * it stays case-SENSITIVE, where `/Proj` and `/proj` are genuinely different.
 *
 * Symlinks are NOT resolved — this is a lexical check. Callers only need to
 * decide "same project?", which a textual comparison answers safely: a
 * mismatch merely triggers a prompt/refusal, never a wrong-directory write.
 *
 * @param a - absolute or relative path (resolved against cwd)
 * @param b - absolute or relative path (resolved against cwd)
 * @returns true if both spell the same directory on this platform
 */
export function isSamePath(a: string, b: string): boolean {
  const norm = (p: string) => path.normalize(path.resolve(p));
  const na = norm(a);
  const nb = norm(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}
