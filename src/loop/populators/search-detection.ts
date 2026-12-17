/**
 * search-detection.ts - Project-context populator naming the best search tool
 * available on THIS machine.
 *
 * mycc has NO grep tool (removed to free a schema slot), so search is a `bash`
 * job — and the right command depends on what is actually installed. This
 * populator PROBES the machine (`rg --version`, then `git --version`) and says
 * only which tool to use, in one or two lines, instead of documenting every
 * fallback.
 *
 * The probe reads the machine, so the text changes only when tools are
 * installed/removed — it is still stable across an ordinary session and sits
 * behind the projectContext boundary (rebuilt at compact/clear), not on every
 * LLM call. Registered for BOTH the lead and teammates — every scope that can
 * run bash needs it.
 *
 * `rg` is only reported when the binary really is ripgrep (its `--version`
 * output starts with `ripgrep `). A wrapper that merely answers `--version`
 * with exit status 0 is not a usable rg: it forwards argv but drops stdin, so
 * `… | rg pattern` would search the current directory instead of the pipe.
 */

import { spawnSync } from 'child_process';
import { getShellInfo } from '../../utils/shell-detect.js';
import type { Message } from '../../types.js';

/** Which search executables are runnable on this machine. */
export interface SearchTools {
  rg: boolean;
  git: boolean;
}

/**
 * Probe for a search binary by running `<bin> --version`.
 *
 * Cached for the life of the process: the populator runs at every
 * compact/clear boundary, and re-spawning two processes each time is pure
 * waste when installations do not change mid-session.
 */
let searchToolCache: SearchTools | undefined;

export function probeSearchTools(): SearchTools {
  if (searchToolCache) return searchToolCache;
  searchToolCache = { rg: isNativeRipgrep('rg'), git: canRun('git') };
  return searchToolCache;
}

/** Run `<bin> --version` and report whether it succeeded. */
function canRun(bin: string): boolean {
  return readVersion(bin) !== null;
}

/** Capture `<bin> --version` stdout, or null when the binary cannot run. */
function readVersion(bin: string): string | null {
  try {
    const probe = spawnSync(bin, ['--version'], {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
      shell: false
    });
    if (probe.status !== 0) return null;
    return typeof probe.stdout === 'string' ? probe.stdout : '';
  } catch {
    return null;
  }
}

/**
 * Native ripgrep prints `ripgrep 15.1.0 (rev …)` as the first line. Anything
 * else that answers `--version` with exit 0 (a node wrapper, a shell alias
 * shim) is not usable for piped filtering, so it must not be advertised.
 */
function isNativeRipgrep(bin: string): boolean {
  const version = readVersion(bin);
  return version !== null && /^ripgrep\s/.test(version);
}

/**
 * One-sentence verdict naming the best available search tool and encouraging
 * its use. `rg` wins whenever present; `git ls-files` + `Select-String` is the
 * fallback; otherwise the answer is plain `read_file`.
 */
export function describeBestSearchTool(tools: SearchTools, win: boolean): string {
  const bound = win ? '| Select-Object -First 100' : '| head -n 100';
  if (tools.rg) {
    return (
      `Best search tool on this machine: rg (ripgrep) — use it for every file-content ` +
      `search: \`rg -n "pattern" [path] --glob "!**/node_modules/**"\`. To locate a file by ` +
      `name: \`rg --files | grep pattern\`. There is no grep tool; rg is faster and respects ` +
      `.gitignore, so reach for it first instead of walking directories. rg searches files ` +
      `only — to filter stdin use \`grep\`, \`sed\` or \`awk\` instead of piping into rg. ` +
      `Because it respects .gitignore by default, git-ignored content is INVISIBLE to a plain ` +
      `rg: the backlog under \`./mycc/sessions/*.jsonl\` is ignored, so reaching it needs ` +
      `\`rg -uuu\` (\`-u\` = --no-ignore, \`-uu\` also searches hidden paths, \`-uuu\` also ` +
      `searches binary files). Name the directory explicitly (\`rg -uuu "pattern" ` +
      `./mycc/sessions\`) to keep the walk bounded.`
    );
  }
  if (tools.git) {
    return (
      `Best search tool on this machine: git + ${win ? 'Select-String' : 'grep'} ` +
      `(no rg installed) — use \`git ls-files | grep name\` to locate files and ` +
      `\`git ls-files | ${win ? 'Select-String' : 'xargs grep -n'} pattern ${bound}\` to search ` +
      `contents. There is no grep tool, so always bound the output and never walk node_modules.`
    );
  }
  return (
    `No search tool detected on this machine (rg and git are both missing) — use ` +
    `\`read_file\` to inspect specific files instead of scanning directories.`
  );
}

/**
 * Build the "how to search on THIS machine" line as a projectContext deliverable.
 */
export function buildToolAlternativesMessages(): Message[] {
  const { shell } = getShellInfo();
  const win = shell === 'pwsh7' || shell === 'powershell5';
  const line = describeBestSearchTool(probeSearchTools(), win);
  return [
    { role: 'user', content: `[System - Search]\n\n${line}` },
    { role: 'assistant', content: 'Understood. I will search with the tool named there.' }
  ];
}
