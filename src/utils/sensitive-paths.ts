/**
 * sensitive-paths.ts - Sensitive path detection
 *
 * Used by write_file and edit_file to block access to system
 * and security-critical paths, even if a grant is obtained.
 */

import * as path from 'path';
import * as os from 'os';

/**
 * Whether the Unix-style system prefixes of `SENSITIVE_PREFIXES` apply.
 *
 * They are POSIX concepts: on Windows there is no `/dev`, `/etc` or `/bin`, and
 * a drive-stripped project path such as `D:\dev\app` normalizes to `/dev/app`.
 * Matching it there would reject an ordinary project directory as "device
 * files" — so the prefix list is consulted on POSIX only. The home-relative
 * security paths below are anchored on the user's home and apply everywhere.
 */
const UNIX_PREFIXES_APPLY = process.platform !== 'win32';

/**
 * Sensitive path prefixes that should NEVER be writable.
 * These are system-critical or security-sensitive directories.
 *
 * Stored as Unix-style prefixes (POSIX convention). They only apply on POSIX
 * (see UNIX_PREFIXES_APPLY): Windows has no such system directories, and the
 * drive-stripped form of an ordinary project path (`D:\dev\app` → `/dev/app`)
 * would otherwise match `/dev` and be rejected as "device files".
 */
const SENSITIVE_PREFIXES: { prefix: string; reason: string }[] = [
  // System directories
  { prefix: '/etc', reason: 'system configuration directory' },
  { prefix: '/boot', reason: 'boot loader directory' },
  { prefix: '/sys', reason: 'kernel sysfs' },
  { prefix: '/proc', reason: 'process information filesystem' },
  { prefix: '/dev', reason: 'device files' },
  { prefix: '/usr/lib', reason: 'system libraries' },
  { prefix: '/usr/bin', reason: 'system binaries' },
  { prefix: '/usr/sbin', reason: 'system admin binaries' },
  { prefix: '/lib', reason: 'system libraries' },
  { prefix: '/bin', reason: 'system binaries' },
  { prefix: '/sbin', reason: 'system admin binaries' },
  { prefix: '/root', reason: 'root user home directory' }
];

/**
 * Normalize a path so it can be compared against the prefix and home lists.
 *
 * On POSIX the input is already absolute and needs only separator unification.
 * On Windows the drive letter is stripped so a home-relative suffix matches
 * regardless of which drive the home sits on. Callers must NOT rely on the
 * stripped form for matching Unix system prefixes — those are POSIX-only (see
 * UNIX_PREFIXES_APPLY), because a drive-stripped `D:\dev\...` would otherwise
 * collide with `/dev`.
 */
function normalizeForComparison(p: string): string {
  let n = path.resolve(p);
  // Strip a Windows drive prefix (e.g. "C:") if present.
  if (/^[A-Za-z]:/.test(n)) {
    n = n.slice(2);
  }
  return n.replace(/\\/g, '/');
}

/**
 * Check if a path points to a sensitive system location that should
 * never be written to, regardless of grant.
 *
 * Comparison against the Unix system prefixes happens only on POSIX (see
 * UNIX_PREFIXES_APPLY). Home-relative security paths (`.ssh`, `.gnupg`, `.aws`,
 * `.gitconfig`) are matched against the CURRENT user's home directory on every
 * platform, drive-agnostically.
 *
 * @param p - The resolved absolute path to check
 * @returns `null` if the path is safe, or a `{ reason }` object if it is sensitive
 */
export function checkSensitivePath(p: string): { reason: string } | null {
  const normalized = normalizeForComparison(p);

  // The Unix-style prefixes (/dev, /etc, /bin, ...) are POSIX-only concepts.
  // On Windows a drive-stripped path like `D:\dev\...` normalizes to
  // `/dev/...`, which would match `/dev` and reject an ordinary project
  // directory as "device files". Windows has no such system paths, so the
  // prefix list is skipped there; home-relative security paths still apply.
  if (UNIX_PREFIXES_APPLY) {
    for (const { prefix, reason } of SENSITIVE_PREFIXES) {
      // Prefix match: exact or subdirectory.
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
        return { reason };
      }
    }
  }

  // Home-relative security directories — anchored on the current user's home
  // (NOT a drive-guessed /root, which would only be right on POSIX where the
  // home IS /root). Compare drive-agnostically so a differently-cased or
  // differently-driven home path still matches.
  const homeAnchored: { suffix: string; reason: string }[] = [
    { suffix: normalizeForComparison(path.join(os.homedir(), '.ssh')), reason: 'SSH keys directory' },
    { suffix: normalizeForComparison(path.join(os.homedir(), '.gnupg')), reason: 'GPG keys directory' },
    { suffix: normalizeForComparison(path.join(os.homedir(), '.aws')), reason: 'AWS credentials directory' },
    { suffix: normalizeForComparison(path.join(os.homedir(), '.gitconfig')), reason: 'global git configuration' }
  ];
  for (const { suffix, reason } of homeAnchored) {
    if (normalized === suffix || normalized.startsWith(`${suffix}/`)) {
      return { reason };
    }
  }

  return null;
}
