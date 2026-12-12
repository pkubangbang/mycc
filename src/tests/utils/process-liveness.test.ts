/**
 * Regression tests for the shared process-liveness primitives.
 *
 * WHY THESE EXIST: both bugs guarded here were INVISIBLE under a friendly
 * environment — they only appeared when the environment was left alone:
 *
 *  1. `ps -o lstart=` is locale-dependent. With `LANG=zh_CN.UTF-8` it prints
 *     `日 10月 18 22:50:52 2026`, which `Date.parse` cannot read → null →
 *     `didPidStartAfter()` false → `isOriginalHolderAlive()` answers "the
 *     original holder is alive" for a RECYCLED pid. Failing open toward
 *     "alive" is the dangerous direction: it makes a restart/duplicate-name
 *     guard refuse to admit a legitimate instance, and makes `stopPeer`
 *     believe a dead peer is still running.
 *  2. `ps -o args=` truncates the command line to `COLUMNS`, so the trailing
 *     `--name <peer>` disappears and an exact-name identity match fails for a
 *     process mycc itself launched.
 *
 * The tests therefore assert the CONTRACT while the hostile environment is
 * explicitly installed — a test that only runs under the default environment
 * is not testing environment-dependence.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vite-plus/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawn } from 'child_process';
import {
  runPs,
  isPidAlive,
  getProcessStartTime,
  didPidStartAfter,
  isOriginalHolderAlive,
  isDetachedMyccLaunch
} from '../../utils/process-liveness.js';
import { readProcessCommandLine } from '../../../scripts/mycc-compose/lib/peers-lifecycle.js';

const HOSTILE_ENV = {
  LANG: 'zh_CN.UTF-8',
  LC_ALL: '',
  COLUMNS: '20'
};

let savedEnv: Record<string, string | undefined> = {};
let tempDir = '';

beforeAll(() => {
  savedEnv = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, COLUMNS: process.env.COLUMNS };
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycc-liveness-'));
  // Install the hostile environment in THIS process. It propagates to ps via
  // runPs's `env: {...process.env}`, which is what makes the assertions below
  // meaningful: they must hold even though the caller's env is unfriendly.
  process.env.LANG = HOSTILE_ENV.LANG;
  process.env.LC_ALL = HOSTILE_ENV.LC_ALL;
  delete process.env.COLUMNS;
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/** `env` minus COLUMNS — ps truncates to an internal default when it is absent. */
function withoutColumns(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { COLUMNS: _dropped, ...rest } = env;
  return rest;
}

/** The plain `ps -o args=` read for a pid, with an explicit environment. */
function plainArgs(pid: number, env: NodeJS.ProcessEnv): string {
  return execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf-8', env }).trim();
}

/**
 * The width a BSD/macOS `ps` truncates to, read from the terminal it inherits
 * (`process.stdout`). `null` when there is no terminal: with no tty BSD ps
 * prints the WIDE form regardless of COLUMNS, so no narrow width exists to
 * reproduce the defect with.
 *
 * GNU ps takes its width from COLUMNS instead — callers use that directly and
 * never reach here.
 */
function ttyColumns(): number | null {
  const columns = process.stdout.columns;
  return typeof columns === 'number' && columns > 0 ? columns : null;
}

/** The module whose `ps` argv this suite pins (identity read for stopPeer). */
const LIFECYCLE_SRC = path.join(process.cwd(), 'scripts', 'mycc-compose', 'lib', 'peers-lifecycle.ts');

/** A live child whose argv is a known, long string we can search for.
 *
 * The argv shape mirrors a real peer launch: `node <script.js> --name <name>`
 * (a script FILE, like startMyccShapedProcess in mycc-compose-peers.test.ts).
 * `node -e <code>` is deliberately avoided: with `-e` node execs the script
 * path and `ps` sees the short-lived wrapper as `[node] <defunct>` instead of
 * the intended command line. */
function spawnNamedChild(padding: number): Promise<{ pid: number; kill: () => void }> {
  const script = path.join(tempDir, 'liveness-owner.js');
  fs.writeFileSync(script, 'setTimeout(function(){},600000);');
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [script, '--name', 'grp:owner', '--pad', 'x'.repeat(padding)],
      // Deliberately NO COLUMNS in the child's env. Measured on this host:
      //   COLUMNS=20 set  → plain args= 20 bytes, -ww 289 bytes
      //   COLUMNS absent  → plain args= 20 bytes, -ww 289 bytes
      //   COLUMNS=100 set → plain args= 101 bytes, -ww 310 bytes  (name intact!)
      // An explicit COLUMNS is therefore the WRONG lever: 20 is honoured, but
      // the host's own 100 is wide enough that truncation would not occur and
      // the test would pass with `-ww` removed. Absent is also what a real
      // daemon inherits when nobody exports one.
      { stdio: 'ignore', env: withoutColumns(process.env) }
    );
    child.once('spawn', () => {
      // Let node finish exec'ing the script so `ps` reports the final argv,
      // not the transient wrapper.
      setTimeout(() => resolve({ pid: child.pid as number, kill: () => child.kill() }), 150);
    });
    child.once('error', reject);
  });
}

describe('runPs — the single ps invocation primitive', () => {
  // `ps` does not exist on Windows (spawnSync ENOENT). getProcessStartTime has
  // a separate wmic → PowerShell branch there, so these two tests assert a
  // POSIX-only contract; they are skipped rather than deleted.
  const itPosix = process.platform === 'win32' ? it.skip : it;

  itPosix('ignores a non-C locale: `lstart` comes back in a form Date.parse can read', () => {
    // The raw ps, WITHOUT the pinned locale, in the hostile env.
    const raw = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], {
      encoding: 'utf-8',
      env: { ...process.env, LANG: HOSTILE_ENV.LANG, LC_ALL: HOSTILE_ENV.LC_ALL }
    }).trim();
    // Premise check: this host's zh_CN ps must actually produce a locale-
    // specific (unparseable) stamp, otherwise the test below proves nothing.
    const premiseHolds = !Number.isFinite(Date.parse(raw));
    if (!premiseHolds) {
      // Nothing to prove on a host whose zh_CN.UTF-8 ps falls back to English.
      expect(Date.parse(raw)).toBeGreaterThan(0);
    }

    const pinned = runPs(['-p', String(process.pid), '-o', 'lstart=']).trim();
    expect(Number.isFinite(Date.parse(pinned))).toBe(true);
  });

  itPosix('does not truncate the command line to COLUMNS', async (ctx) => {
    const PADDING = 200; // far beyond COLUMNS=20
    const child = await spawnNamedChild(PADDING);
    try {
      // GUARD THE MEASUREMENT: assert the argv the module actually builds.
      // Calling readProcessCommandLine alone cannot catch a missing `-ww` —
      // if both the module and the test lost it, the test would agree with
      // the bug. This reads the module SOURCE and pins the flag.
      const src = fs.readFileSync(LIFECYCLE_SRC, 'utf-8');
      expect(src).toMatch(/'ps'|runPs\(/);
      expect(src).toMatch(/\['-ww',\s*'-p'/);

      // BEHAVIOUR: with a narrow width the plain read truncates and loses the
      // identity tail — this is the defect, reproduced.
      //
      // COLUMNS is forced onto the MEASURING ps invocation, not the child: ps
      // reads terminal width from its OWN env, and `runPs` inherits
      // `process.env` (COLUMNS deleted in beforeAll → ps's default, which on
      // this host is wide enough to keep the name). Without forcing it here
      // the "plain read truncates" premise silently holds-and-passes and the
      // test cannot see a removed `-ww`.
      //
      // The narrow width is PLATFORM-SPECIFIC because the width ps honours is:
      // GNU ps reads `COLUMNS` from the environment, BSD/macOS ps ignores it
      // and reads the terminal width (falling back to a default with no tty).
      // A hard-coded `COLUMNS=20` reproduces the defect on Linux only; on BSD
      // the premise must be checked, never assumed.
      const truncated =
        process.platform === 'linux'
          ? plainArgs(child.pid, { ...process.env, COLUMNS: '20' })
          : (() => {
              const columns = ttyColumns();
              if (columns === null) return null;
              return plainArgs(child.pid, { ...process.env, COLUMNS: String(columns) });
            })();
      // A host that refuses to truncate at any obtainable width cannot
      // reproduce the defect; skip with the reason instead of asserting a
      // premise the host contradicts.
      if (truncated === null) ctx.skip(`ps does not truncate to a narrow width on ${process.platform}`);
      const raw = truncated;
      expect(raw.length).toBeLessThan(PADDING);
      expect(raw).not.toContain('--name grp:owner');

      // CONTRACT: the module's reader recovers the full command line even
      // though the caller's env carries the same narrow width.
      const savedColumns = process.env.COLUMNS;
      process.env.COLUMNS = '20';
      let wide: string;
      try {
        wide = (readProcessCommandLine(child.pid) ?? '').trim();
      } finally {
        if (savedColumns === undefined) delete process.env.COLUMNS;
        else process.env.COLUMNS = savedColumns;
      }
      expect(wide).toContain('--name grp:owner');
      expect(wide.length).toBeGreaterThan(raw.length);
    } finally {
      child.kill();
    }
  });
});

describe('getProcessStartTime — locale-independent (recycled-pid detection)', () => {
  it('resolves a start time for this very process under LANG=zh_CN.UTF-8', () => {
    const startedAt = getProcessStartTime(process.pid);
    // The bug's observable effect: a NULL here means every caller downstream
    // concludes "unknown start time" → "original holder is alive".
    expect(startedAt).not.toBeNull();
    expect(Number.isFinite(startedAt as number)).toBe(true);
    // Sanity: this process started in the past, not the future.
    expect(startedAt as number).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it('returns null for a pid that does not exist (unknown, not "started recently")', () => {
    expect(getProcessStartTime(2_147_483_647)).toBeNull();
  });
});

describe('didPidStartAfter / isOriginalHolderAlive — the recycled-pid decision', () => {
  it('detects a pid that started AFTER the heartbeat (recycled)', async () => {
    const child = await spawnNamedChild(10);
    try {
      // Give the process a moment so its own start time is clearly in the past.
      const heartbeatBeforeStart = Date.now() - 60 * 60 * 1_000; // an hour ago
      expect(didPidStartAfter(child.pid, heartbeatBeforeStart)).toBe(true);
      expect(isOriginalHolderAlive(child.pid, heartbeatBeforeStart)).toBe(false);
    } finally {
      child.kill();
    }
  });

  it('treats a pid that started BEFORE the heartbeat as the original holder', async () => {
    const child = await spawnNamedChild(10);
    try {
      const heartbeatAfterStart = Date.now() + 60 * 60 * 1_000; // an hour ahead
      expect(didPidStartAfter(child.pid, heartbeatAfterStart)).toBe(false);
      expect(isOriginalHolderAlive(child.pid, heartbeatAfterStart)).toBe(true);
    } finally {
      child.kill();
    }
  });

  it('fails CLOSED on unknown start time: an unknown pid is never assumed recycled', () => {
    // A pid with no process at all is simply not alive.
    expect(isPidAlive(2_147_483_647)).toBe(false);
    expect(isOriginalHolderAlive(2_147_483_647, Date.now())).toBe(false);
    // A missing heartbeat timestamp is not evidence of recycling.
    expect(isOriginalHolderAlive(process.pid, 0)).toBe(true);
  });
});

describe('isDetachedMyccLaunch — dead parent is NOT orphan evidence for daemons', () => {
  // Regression: a news-collector daemon (lead.ts --daemon) whose parent (the
  // one-shot Go wrapper) had already exited BY DESIGN was misclassified as an
  // orphan and force-killed. The wrapper/Coordinator is a one-shot launcher,
  // so every daemon Lead legitimately has a dead ParentProcessId — the verdict
  // must key on the process's own command line, not parent liveness.
  it('recognizes a daemon Lead command line regardless of parent state', () => {
    expect(
      isDetachedMyccLaunch('"C:\\Program Files\\nodejs\\node.exe" --import file:///D:/dev/mycc/node_modules/tsx/dist/esm/index.mjs D:\\dev\\mycc\\src\\lead.ts --daemon news-collector --skip-healthcheck')
    ).toBe(true);
  });

  it('recognizes the one-shot Go wrapper', () => {
    expect(isDetachedMyccLaunch('D:\\dev\\mycc\\bin\\mycc-daemon.exe node.exe loader.mjs lead.ts --daemon')).toBe(true);
  });

  it('accepts forward-slash and case variants (cross-platform quoting)', () => {
    expect(isDetachedMyccLaunch('node d:/dev/mycc/src/lead.ts --daemon news-collector')).toBe(true);
  });

  it('does NOT flag a plain (attached) lead or unrelated processes', () => {
    expect(isDetachedMyccLaunch('node D:\\dev\\mycc\\src\\lead.ts --serve 3173')).toBe(false);
    expect(isDetachedMyccLaunch('node C:\\Users\\admin\\npm/node_modules/@pkubangbang/mycc/bin/mycc.js skills build')).toBe(false);
    expect(isDetachedMyccLaunch('')).toBe(false);
    expect(isDetachedMyccLaunch(null)).toBe(false);
    expect(isDetachedMyccLaunch(undefined)).toBe(false);
  });
});

