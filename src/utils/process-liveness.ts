/**
 * process-liveness.ts — the SINGLE liveness decision shared by the peer
 * subsystem (src/peer/identity.ts, src/loop/daemon-init.ts) and the
 * mycc-compose launcher (scripts/mycc-compose/lib/discovery.ts).
 *
 * WHY CENTRALIZED: a PID that exists does NOT prove the ORIGINAL holder is
 * still alive. The original process may have exited leaving a still-fresh
 * heartbeat, and the OS may have reused its PID for an unrelated process. A
 * bare `process.kill(pid, 0)` probe then succeeds, and a restart/duplicate
 * decision gated on it alone wrongly concludes "the live peer is still here":
 *   - daemon deduplication (daemon-init.ts) rejects a legitimate new daemon;
 *   - name registration (identity.ts assertNameNotLive) refuses a new peer.
 * `stopPeer` (mycc-compose) already narrowed recycled pids with {@link
 * didPidStartAfter}; folding that evidence into the shared predicate makes the
 * RESTART decisions agree with the STOP decision instead of drifting.
 *
 * CONSERVATIVE FALLBACK: when process-start evidence is unavailable we treat
 * the pid as a LIVE holder (never assume a recycled pid to bypass a guard).
 */

import fs from 'fs';
import { execFileSync } from 'child_process';

/**
 * Shared options for both Windows start-time probes
 * ({@link readStartTimeViaWmic}, {@link readStartTimeViaPowerShell}).
 *
 * `windowsHide` hides the console WINDOW but does NOT capture the child's
 * stdio — without `stdio`, both probes inherit the terminal and their expected
 * diagnostics leak into it. That is not cosmetic: at startup
 * `pruneStaleEntries()` probes every stale peer in identity.json, so a few dead
 * sessions print dozens of raw lines into the middle of the launch banner.
 * `execFileSync` still throws on a non-zero exit, so error detection is
 * unaffected.
 */
const WIN_PROBE_OPTS = {
  encoding: 'utf-8' as const,
  timeout: 5_000,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe']
};

/**
 * Run `ps` with a PINNED C locale. Every `ps` call in mycc goes through here.
 *
 * WHY: `ps` output is locale-sensitive. With `LANG=zh_CN.UTF-8` (and `LC_ALL`
 * unset) `ps -o lstart=` prints `日 10月 18 22:50:52 2026`, which
 * `Date.parse()` cannot read → NaN → "start time unknown". Downstream that is
 * NOT a harmless unknown: `didPidStartAfter()` returns false and the caller
 * concludes the ORIGINAL pid holder is still alive — a silently recycled pid
 * reads as live. The failure is invisible whenever the developer's own locale
 * happens to be C/UTF-8-English, which is why it survives testing.
 *
 * Fixing it here rather than at the call site is deliberate: inheriting the
 * caller's env would relocate the dependency instead of removing it, and every
 * future `ps` call would have to remember to repeat the incantation.
 */
export function runPs(args: string[]): string {
  return execFileSync('ps', args, {
    encoding: 'utf-8',
    timeout: 5_000,
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' }
  });
}

/**
 * True when `pid` looks like a live process. `process.kill(pid, 0)` sends no
 * signal but throws ESRCH when the pid does not exist; EPERM means it exists
 * but is owned by another user (treat as alive).
 */
export function isPidAlive(pid: number | undefined | null): boolean {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Best-effort read of when process `pid` started (ms since epoch), or null when
 * we cannot tell. Used to detect PID RECYCLING: a recycled pid started AFTER
 * the heartbeat file that names it, whereas the process that wrote a given
 * heartbeat necessarily started BEFORE that file was written.
 *
 * Every platform path returns null on failure — callers must treat null as
 * "unknown" (see didPidStartAfter for why unknown is never evidence).
 */
export function getProcessStartTime(pid: number): number | null {
  if (!pid || typeof pid !== 'number') return null;
  try {
    if (process.platform === 'win32') {
      const fromWmic = readStartTimeViaWmic(pid);
      if (fromWmic !== null) return fromWmic;
      return readStartTimeViaPowerShell(pid);
    }
    const out = runPs(['-p', String(pid), '-o', 'lstart=']);
    const ms = Date.parse(out.trim());
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/**
 * Windows probe #1: `wmic process where processid=<pid> get creationdate`.
 *
 * `wmic` is deprecated (absent from recent Windows builds and Server Core
 * images) and prints "No Instance(s) Available." to stderr — while still
 * exiting 0 — when the pid is gone. Both are handled here: an absent binary
 * throws and is caught, and the diagnostics are discarded because
 * {@link WIN_PROBE_OPTS} captures the child's stdio.
 *
 * Returns null when wmic is unusable or found no process, so the caller can
 * fall through to PowerShell — "no answer" and "not running" are
 * indistinguishable here, and the next probe settles it.
 */
function readStartTimeViaWmic(pid: number): number | null {
  try {
    const out = execFileSync(
      'wmic',
      ['process', 'where', `processid=${pid}`, 'get', 'creationdate', '/value'],
      WIN_PROBE_OPTS
    );
    const match = /CreationDate=(\d{14})/.exec(out);
    return match ? compactStampToMs(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Windows probe #2 (fallback): PowerShell `Get-Process`.
 *
 * The script asks a NON-THROWING question. The obvious one-liner,
 * `(Get-Process -Id N).StartTime.ToFileTimeUtc()`, produces a two-error crash
 * dump for an absent process (ObjectNotFound, then "cannot call a method on a
 * null-valued expression"). `-ErrorAction SilentlyContinue` plus the
 * `if ($p -and $p.StartTime)` guard makes a dead pid yield empty output, which
 * this function reports as null ("unknown") exactly as before.
 */
function readStartTimeViaPowerShell(pid: number): number | null {
  const script =
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
    `if ($p -and $p.StartTime) { $p.StartTime.ToFileTimeUtc() }`;
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], WIN_PROBE_OPTS);
  const fileTime = Number(out.trim());
  // FILETIME is 100-ns ticks since 1601-01-01; convert to Unix ms.
  if (!Number.isFinite(fileTime) || fileTime <= 0) return null;
  return fileTime / 10_000 - 11_644_473_600_000;
}

/**
 * `YYYYMMDDhhmmss` (local) → ms since epoch, or null.
 */
function compactStampToMs(stamp: string): number | null {
  const y = Number(stamp.slice(0, 4));
  const mo = Number(stamp.slice(4, 6)) - 1;
  const d = Number(stamp.slice(6, 8));
  const h = Number(stamp.slice(8, 10));
  const mi = Number(stamp.slice(10, 12));
  const s = Number(stamp.slice(12, 14));
  const ms = new Date(y, mo, d, h, mi, s).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * True when we can PROVE the process at `pid` started after `notBeforeMs` — a
 * strong indication the pid was recycled (the original owner is gone). Returns
 * false when the start time is unknown, so the caller never refuses a
 * legitimate instance just because introspection failed.
 */
export function didPidStartAfter(pid: number, notBeforeMs: number): boolean {
  if (!Number.isFinite(notBeforeMs)) return false;
  const startedAt = getProcessStartTime(pid);
  if (startedAt === null) return false;
  // 2s of slack absorbs coarse clock resolution (wmic stamps are whole
  // seconds; `ps lstart` likewise) so a genuine owner is never misjudged.
  return startedAt > notBeforeMs + 2_000;
}

/**
 * The pid-reuse-aware liveness predicate used for RESTART / duplicate-NAME
 * decisions: is the recorded pid a LIVE holder of the identity, or has the OS
 * merely recycled the pid onto an unrelated process?
 *
 * Evidence order:
 *   1. pid not alive → false (no holder).
 *   2. heartbeat mtime unavailable (0/non-finite) → true conservatively; missing
 *      timestamp is not evidence of a recycled PID.
 *   3. start time available AND the pid started AFTER the heartbeat file's
 *      mtime (beyond the clock-resolution slack) → false (PID was recycled).
 *   4. otherwise → true. Unknown start time or inconclusive ordering is the
 *      CONSERVATIVE branch: do not bypass a guard without evidence.
 *
 * @param pid The pid recorded in the heartbeat (or identity entry).
 * @param heartbeatMtimeMs The heartbeat file's mtime — the moment the recorded
 *   process last proved it was the writer. A pid that started after this cannot
 *   have written it.
 */
export function isOriginalHolderAlive(pid: number | undefined | null, heartbeatMtimeMs: number): boolean {
  if (typeof pid !== 'number' || !isPidAlive(pid)) return false;
  // mtime 0 is the sentinel returned when the heartbeat file cannot be statted.
  // It is not evidence that the process started after the heartbeat; fail
  // conservatively so a transient read/stat race cannot admit a duplicate name.
  if (!Number.isFinite(heartbeatMtimeMs) || heartbeatMtimeMs <= 0) return true;
  if (didPidStartAfter(pid, heartbeatMtimeMs)) return false;
  return true;
}

/** The heartbeat file's mtime (ms since epoch), or 0 when it cannot be read. */
export function heartbeatMtimeMs(heartbeatFile: string): number {
  try {
    return fs.statSync(heartbeatFile).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * True when a command line belongs to a mycc daemon Lead launched through the
 * deliberate detach chain (Coordinator → one-shot Go wrapper → Lead, or the
 * direct spawnTsx fallback): the wrapper/Coordinator is a ONE-SHOT launcher
 * (src/utils/daemon-launch.ts, src/native/daemon-wrapper/main.go) that exits
 * milliseconds after CreateProcessW, by design. On Windows the OS then leaves
 * the Lead's ParentProcessId pointing at a dead pid.
 *
 * INVARIANT: a DEAD PARENT IS NOT ORPHAN EVIDENCE for these processes. Any
 * "orphan" verdict must exclude mycc daemon Leads first — key on the process's
 * own command line (lead.ts + --daemon) via this predicate, never on parent
 * liveness alone. Treating a parent-dead daemon Lead as an orphan caused a
 * legitimate news-collector daemon to be force-killed in production.
 *
 * Recognized signatures (substring match, path-separator agnostic):
 *   - `<...>lead.ts --daemon ...`            — the daemon Lead itself
 *   - `<...>mycc-daemon.exe ...`             — the one-shot Go wrapper
 *   - `<...>lead.ts -d ...`                  — short-form --daemon, if used
 */
export function isDetachedMyccLaunch(commandline: string | null | undefined): boolean {
  if (!commandline) return false;
  // Normalize backslashes/forward slashes and case so "<path>lead.ts --daemon"
  // matches under any quoting style; --daemon can be `--daemon` or `-d`.
  const norm = commandline.replace(/\//g, '\\').toLowerCase();
  if (norm.includes('mycc-daemon.exe')) return true;
  if (norm.includes('lead.ts')) {
    return /(^|\s)--daemon(\s|$)/.test(norm) || /(^|\s)-d(\s|$)/.test(norm);
  }
  return false;
}
