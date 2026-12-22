/**
 * config.ts - Global runtime configuration and directory helpers
 *
 * Stores CLI-derived settings accessible throughout the codebase.
 * Also contains directory helpers and session context (migrated from db.ts).
 * Uses minimist for argument parsing.
 *
 * Environment loading:
 * - User-level: ~/.mycc-store/.env (global, applies to all projects)
 * - Project-level: ./.mycc/.env (local, overrides user-level)
 */

import minimist from 'minimist';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { getUserConfigPath, getProjectConfigPath } from './setup/paths.js';
import { getProviderEntry, resolveProviderId, type ProviderId } from './engine/provider-registry.js';
import { sanitizeId, validatePeerName } from './utils/id-guard.js';
import {
  BOOLEAN_FLAGS as SHARED_BOOLEAN_FLAGS,
  STRING_FLAGS as SHARED_STRING_FLAGS,
  DEFAULTS as SHARED_ARG_DEFAULTS,
  formatLaunchArgs,
  buildCmdArgsEnv
} from './utils/arg-canonical.js';

// ============================================================================
// Inline .env File Parser
// ============================================================================

/**
 * Parse a .env file and return key-value pairs.
 * Handles: comments (#), empty lines, KEY=VALUE, quoted values,
 * export KEY=VALUE prefix, UTF-8 BOM on first line.
 */
export function parseEnvFile(filePath: string): Record<string, string> {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const result: Record<string, string> = {};

  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();

    // Strip UTF-8 BOM from the first line
    if (i === 0 && line.codePointAt(0) === 0xfeff) {
      line = line.slice(1).trim();
    }

    // Skip empty lines and comments
    if (!line || line.startsWith('#')) continue;

    // Strip optional 'export ' prefix
    if (line.startsWith('export ')) {
      line = line.slice(7).trim();
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue; // no '=', skip

    const key = line.slice(0, eqIdx).trim();
    if (!key) continue; // empty key, skip

    let value = line.slice(eqIdx + 1).trim();

    // Unwrap matching quotes
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }

    result[key] = value;
  }

  return result;
}

// ============================================================================
// Environment Loading
// ============================================================================

/**
 * Load environment variables from .env files and merge into process.env.
 *
 * Priority (lowest to highest): user .env → project .env → system env → cmd-args
 * Encoded directly via Object.assign argument order.
 *
 * Cmd-args (e.g. --ollama-model, --token-threshold) are the highest priority,
 * overriding .env files and system environment variables.
 *
 * INHERITANCE (the one statement of this rule — row lead-012): CLI flags are
 * written into `process.env`, so they ARE inherited by every child process
 * (a teammate, a `--from` spawn, a `/reload` respawn) and by anything this
 * process later starts. A per-getter "reads argv, not process.env" comment only
 * protects THAT getter inside THIS process; it cannot protect a child, whose
 * own argv carries no flag. Consequence in practice: a flag is a one-way grant
 * (`--debug-tp`, `--allow-plan-off`, …) that propagates downward, and reading
 * process.env in a child sees the parent's flag. If a future change must stop
 * that, it has to happen HERE (keep flags in this module and stop writing them
 * into process.env) — not at the getters.
 */
export function loadEnv(): void {
  const userConfig = fs.existsSync(getUserConfigPath()) ? parseEnvFile(getUserConfigPath()) : {};
  const projConfig = fs.existsSync(getProjectConfigPath()) ? parseEnvFile(getProjectConfigPath()) : {};

  // Later arguments override earlier ones
  const result = Object.assign({}, userConfig, projConfig, process.env, cmdArgsEnv);
  Object.assign(process.env, result);
}

// Parse CLI args once at startup.
//
// The flag table itself lives in utils/arg-canonical.ts — the SINGLE source of
// truth shared with the `mycc-compose` bin, which parses a spec's `args` string
// through the same table. Keeping the table here only would force the script to
// duplicate it and drift.
const args = minimist(process.argv.slice(2), {
  // NOTE: 'serve' is intentionally NOT declared in `boolean` or `string`,
  // and has no default, so minimist auto-detects it:
  //   `--serve`        -> true      (bare flag -> serve mode ON, default port)
  //   `--serve 9000`   -> 9000      (serve mode ON, port 9000)
  //   `--serve=9000`   -> 9000      (serve mode ON, port 9000)
  //   (absent)           -> undefined (serve mode OFF)
  // Putting it in `string` would break bare `--serve` (yields "" not true);
  // putting it in `boolean` would swallow `--serve 9000` (port ignored).
  boolean: SHARED_BOOLEAN_FLAGS,
  string: SHARED_STRING_FLAGS,
  alias: { v: 'verbose' },
  default: SHARED_ARG_DEFAULTS
});

// `--session-id` was REMOVED: sessions are NEVER reused — a launch always mints
// a fresh id, and the stable peer handle is now `--name <group>:<peer>`. The old
// flag pinned a caller-chosen session id so `mycc-compose` could re-join channel
// files on relaunch; that conflated identity with a per-run id and is gone.
//
// The flag is simply IGNORED if it still appears in argv: it was never a
// specified arg, nothing reads `args['session-id']`, and it carries no capability
// that needs blocking. minimist drops it into `args` where it is inert, exactly
// like any other unknown token — no reader, no effect. Fail-fast would only turn
// a harmless stale invocation (a leftover alias, script, or supervisor config)
// into a fatal boot crash, so we deliberately let it pass through.

/**
 * Cmd-args → env-var mapping (and the builder) live in
 * utils/arg-canonical.ts, next to the flag table: they speak the SAME key
 * vocabulary, so keeping them apart would let the two drift. config.ts is now
 * purely a consumer — it parses argv once (below) and hands the result to the
 * shared builder.
 */
// Built once at module load — used by loadEnv() to merge into process.env
const cmdArgsEnv = buildCmdArgsEnv(args);

/**
 * Global runtime configuration singleton
 */
class GlobalConfig {
  /** Verbose mode - show detailed debug output */
  get verbose(): boolean {
    return process.env.MYCC_VERBOSE === 'true';
  }

  set verbose(value: boolean) {
    process.env.MYCC_VERBOSE = String(value);
  }
}

const globalConfig = new GlobalConfig();

/**
 * Get the source session id from CLI args (--from flag).
 *
 * `--from <id>` means "branch a NEW session pre-filled from the old session
 * <id>". The old session's files are read-only; a brand-new session (new id,
 * new triologue) is created and continued. Reads from parsed minimist args
 * directly (not process.env) to avoid inheriting a stale MYCC_FROM_SESSION
 * env var from a parent process.
 */
export function getSessionArg(): string | null {
  return args.from || null;
}

/**
 * Get the peer NAME from the CLI (--name flag), of the form `<group>:<peer>`.
 *
 * `--name <group>:<peer>` is the STABLE handle a peer is addressed by. In the
 * pre-fix design a peer's identity WAS its session id, and `mycc-compose` pinned
 * one via `--session-id <uuid>` so channel files would be re-joined on relaunch.
 * That conflated identity with a per-run id and is gone: sessions are never
 * reused, and a peer's identity is now this name — written into identity.json
 * and channel-file ownership fields and matched by the launcher/consumers.
 *
 * Returns null when `--name` was not passed. The value's SHAPE is validated by
 * `validatePeerName()` (shared with the compose CLI, in src/utils/id-guard.ts);
 * a malformed name throws here, at boot, rather than confusing a later
 * filename guard. Reads parsed CLI args directly (not process.env) to avoid
 * inheriting a stale value from a parent process.
 */
export function getPeerName(): string | null {
  const name = args.name;
  if (typeof name !== 'string' || name.length === 0) return null;
  // Validate the shape eagerly: a malformed name must fail at boot with a clear
  // message, not surface later as an opaque discovery/channel guard error.
  validatePeerName(name);
  return name;
}

/**
 * Check if health check should be skipped
 */
export function shouldSkipHealthCheck(): boolean {
  return process.env.MYCC_SKIP_HEALTHCHECK === 'true';
}

/**
 * Check if setup mode is requested.
 * Reads the parsed CLI args directly (not process.env) because this is called
 * at module top-level, before loadEnv() merges cmd-args into process.env.
 * Setup is a pre-agent wizard, not part of the agent lifecycle.
 */
export function shouldRunSetup(): boolean {
  return args.setup === true;
}

/**
 * Quick check for verbose mode (convenience)
 */
export function isVerbose(): boolean {
  return globalConfig.verbose;
}

/**
 * Check if debug-eval mode is enabled (--debug-eval flag)
 * When enabled, expression evaluation prints AST trees via agentIO.brief.
 */
export function isDebuggingEval(): boolean {
  return process.env.MYCC_DEBUG_EVAL === 'true';
}

/**
 * Check if debug-tp mode is enabled (--debug-tp flag)
 * When enabled, TP violations print the call site stack trace.
 */
export function isDebuggingTp(): boolean {
  return process.env.MYCC_DEBUG_TP === 'true';
}

/**
 * Check if crossroad detection is disabled (--disable-crossroad flag).
 * When enabled, the LLM state skips turning-word detection entirely —
 * no truncation, no continuation generation. Useful when crossroad fires
 * false positives (e.g. when the LLM's output legitimately mentions words
 * that match a turning-word pattern, such as the state name "AWAIT").
 */
export function isCrossroadDisabled(): boolean {
  return process.env.MYCC_DISABLE_CROSSROAD === 'true';
}

/**
 * Check whether decorated console output must be suppressed ("plain output").
 *
 * Returns true when either:
 *   - `MYCC_PLAIN` is '1' — set by the Coordinator when it detected that its
 *     own stdout is NOT a TTY (a pipe, a redirect to a file, or another
 *     program on the other end), or
 *   - `MYCC_DEBUG_ANSI` is 'true' — the user forced the plain path with
 *     `--debug-ansi` while sitting in a real terminal, to reproduce the
 *     piped rendering without leaving their shell.
 *
 * "Decorated output" means every writer that draws in place or repaints the
 * screen: the thinking spinner (engine/chat-helpers.ts), the `/wiki rebuild`
 * progress bar (slashes/wiki.ts), the mindmap compile/diff ProgressTracker
 * (mindmap/compile-utils.ts), the window-title OSC sequence and banner
 * (tools/mycc_title.ts), and ANSI colour (chalk level, loop/agent-repl.ts).
 *
 * CRITICAL — never derive this from `process.stdout.isTTY` inside the Lead:
 * the Lead is spawned by the Coordinator with piped stdio
 * (src/index.ts startLead, `stdio: ['pipe','pipe','pipe','ipc']`), so its
 * `isTTY` is ALWAYS falsy and such a check is dead code in the always-plain
 * direction. Only the Coordinator may inspect `isTTY` (it inherits the real
 * terminal via bin/mycc.js `stdio: 'inherit'`); it publishes the verdict as
 * `MYCC_PLAIN` and every writer consults THIS predicate instead. The same
 * class of mistake once disabled the `/wiki rebuild` progress bar entirely
 * and killed plain `mycc` with "Web UI unavailable and no terminal".
 *
 * The verdict is recomputed on every spawn (env is re-read as
 * `{...process.env}`), so `/load` and `/reload` keep the correct value.
 */
export function isPlainOutput(): boolean {
  return process.env.MYCC_PLAIN === '1' || process.env.MYCC_DEBUG_ANSI === 'true';
}

/**
 * Check if autonomous (auto) mode is requested via the --auto CLI flag.
 *
 * When true, the lead starts in auto mode: the PROMPT stage is replaced by
 * an AWAIT stage (block for mail/teammate/steering events) and every
 * interactive question() auto-replies with its onEsc default. Plan/normal
 * mode is preserved — auto only governs prompting. The user can exit auto
 * mode at any time by pressing ESC.
 *
 * Reads the parsed CLI args directly (not process.env) to avoid inheriting a
 * stale MYCC_AUTO env var from a parent process.
 */
export function shouldAuto(): boolean {
  return args.auto === true;
}

/**
 * Get the daemon skill name from the --daemon CLI arg.
 *
 * When mycc is started with `--daemon <skill-name>`, the Lead process runs
 * headless in auto mode and auto-loads the named skill. When `--daemon` is
 * given without a skill name, the Lead runs as a passive auto-mode daemon
 * (no skill, waits for external mail_to). Returns undefined when --daemon
 * is not set (normal interactive mode) or when --daemon is bare (empty
 * string).
 *
 * Reads parsed CLI args directly (not process.env) to avoid inheriting a
 * stale value from a parent process.
 */
export function getDaemonSkill(): string | undefined {
  const d = args.daemon;
  return typeof d === 'string' && d.length > 0 ? d : undefined;
}

/**
 * Check if daemon mode is requested via the --daemon CLI arg.
 *
 * Returns true for both `--daemon` (bare) and `--daemon <skill-name>`. When
 * true, the Lead runs headless in auto mode (no terminal interaction). Only
 * daemon mode activates the cron timer for skills with `service_cron`.
 *
 * Reads parsed CLI args directly (not process.env) to avoid inheriting a
 * stale value from a parent process.
 */
export function shouldDaemon(): boolean {
  return args.daemon !== undefined;
}

/**
 * True when this launch has NO human at the terminal to interact with —
 * i.e. `--auto`, `--daemon`, or `--serve`.
 *
 * WHY THIS EXISTS (and why it is not `autoState.getAuto()`): a few boot-time
 * flows need to ask "is anyone there to answer a prompt?" BEFORE the agent
 * loop starts — e.g. the DOSQ review in `restoreSession()` (`--from`) and the
 * mid-session `/load` flow, both of which open an editor and await an
 * `agentIO.ask()` confirmation. The runtime auto flag is NOT usable for that
 * question: `initializeSession()` runs at agent-repl.ts:92 while
 * `autoState.setAuto(true)` only happens later (:381 for --auto, and inside
 * initDaemonMode for --daemon), so at session-init time `getAuto()` is still
 * false. These are pure CLI predicates (read from parsed argv, never mutated
 * mid-process), so they are correct at any point in boot.
 *
 * `--serve` is included because the boot path for a served instance is the
 * same headless path: the web UI (when a browser is even attached) is a
 * different process, and `activateServe()` runs at agent-repl.ts:474 — well
 * AFTER `restoreSession()`. A `--serve --from` boot would therefore deadlock
 * on the DOSQ `agentIO.ask()` with no one able to answer, exactly like
 * `--auto`/`--daemon`. Including `--serve` makes all three headless boot
 * shapes skip the interactive review.
 *
 * `isPlainOutput()` is deliberately NOT used as the signal: it is set merely
 * because stdout is not a TTY (src/index.ts), so `mycc --from x > log.txt`
 * with a real human at the keyboard would wrongly be treated as headless.
 *
 * Consumers use it to SKIP the interactive review step and substitute a
 * default first query; see restoreSession() and the /load slash command.
 */
export function shouldSkipInteractiveReview(): boolean {
  return shouldAuto() || shouldDaemon() || shouldServe();
}

/**
 * Return a sanitized summary of the CLI flags this instance was launched with,
 * suitable for inclusion in the system prompt so the LLM can self-identify
 * how it was started (e.g. `--auto --daemon skill-manager --skip-healthcheck`).
 *
 * Secret-bearing flags (--ollama-api-key, --deepseek-api-key) are redacted to
 * `--<flag> ***` — the LLM sees that a key was provided without learning its
 * value. Flags that are `false`/`null`/`undefined` (not set) are omitted.
 * Positional args (`_`) are skipped. Returns `(none)` when no flags are set.
 *
 * Reads the module-private parsed `args` object directly (not process.env)
 * so the launch-time CLI invocation is reported faithfully.
 *
 * Delegates the rendering to utils/arg-canonical.ts so the SAME formatter
 * produces the string a peer publishes in identity.json — which the
 * `mycc-compose` script parses back and compares flag-by-flag.
 */
export function getLaunchArgs(): string {
  return formatLaunchArgs(args);
}

/**
 * Check if auto-mode plan_off should auto-approve (skip user confirmation).
 *
 * When true AND the lead is in auto mode, plan_off bypasses the user
 * confirmation question() and directly switches back to normal mode.
 * This prevents an unattended peer (started with --auto) from being
 * permanently locked in plan mode after the agent self-enters it via
 * plan_on (plan_on is a one-way entry: agent can self-lock, but plan_off
 * normally requires user confirmation that auto-mode auto-denies).
 *
 * Immutable: set only via CLI arg, no slash-command toggle, cannot be
 * flipped mid-session. Reads parsed CLI args directly (not process.env)
 * to avoid inheriting a stale MYCC_ALLOW_PLAN_OFF env var from a parent
 * process.
 */
export function shouldAllowPlanOff(): boolean {
  return args['allow-plan-off'] === true;
}

/**
 * Parse the `--allow-auto-commit=<branch,branch,...>` allow-list.
 *
 * Returns the SEED value: the branches the operator pre-authorized at launch.
 * This is the STARTING state of `ctx.core.autoCommitBranches`, not the live
 * list — the `/auto-commit` slash command adds to / removes from that runtime
 * copy, so the commit gate must read the Core list, never this function.
 * Keeping the flag itself immutable is what lets `/reload` restore the original
 * value: the respawned Lead re-reads this seed and any session edits are gone.
 *
 * MATCHING IS EXACT STRING EQUALITY — NO GLOBS. `release/*` does NOT match the
 * branch `release/1.2`; only a literal `release/1.2` entry does. This is
 * deliberate: an authorization list that silently fails-closed on an
 * unintended pattern is far safer than one that "helpfully" globs. Fail
 * direction is safe (a non-matching entry falls through to the normal deny
 * path), so listing a glob is a footgun, not a security hole.
 *
 * Reads the module-private parsed `args` object directly (not process.env) so
 * the launch-time value is reported faithfully and a stale MYCC_ALLOW_AUTO_COMMIT
 * env var inherited from a parent process can never widen the grant.
 */
export function getAllowAutoCommitBranches(): string[] {
  const raw = args['allow-auto-commit'];
  if (typeof raw !== 'string') return [];
  return parseAutoCommitBranchList(raw);
}

/**
 * Split a comma-separated branch list into normalized entries.
 *
 * Shared by `getAllowAutoCommitBranches()` and the `/auto-commit` slash command
 * so the seed value and the runtime edits can never disagree about trimming or
 * about which empty entries to drop.
 */
export function parseAutoCommitBranchList(raw: string | undefined): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
}

/**
 * Whether the `--allow-auto-commit` pre-authorization is active (i.e. at least
 * one branch is listed).
 *
 * When true AND the lead is in auto mode AND it is NOT in plan mode AND the
 * current git branch is in the allow-list, `git_commit` skips the interactive
 * confirmation and commits directly, appending an audit trailer.
 *
 * IMMUTABLE: set only via CLI arg / env, no slash-command toggle, no runtime
 * setter — the agent can never self-grant. Plan mode always overrides it (the
 * flag is a capability grant, never a mode override). Pair with CI on the
 * protected branches, which remain the real authority.
 */
export function isAllowAutoCommit(): boolean {
  return getAllowAutoCommitBranches().length > 0;
}

/**
 * Check if autofly debug mode is enabled (--debug-autofly CLI flag).
 *
 * When enabled, the PROMPT state will automatically engage auto mode once the
 * streak of consecutive successful LLM stages exceeds the autofly threshold
 * (--autofly=N, default from the AutoState singleton). This flag is immutable:
 * it is set only via the CLI arg and has no slash-command toggle, so it cannot
 * be flipped mid-session.
 *
 * Reads the parsed CLI args directly (not process.env) to avoid inheriting a
 * stale MYCC_DEBUG_AUTOfLY env var from a parent process.
 */
export function isDebugAutofly(): boolean {
  return args['debug-autofly'] === true;
}

/**
 * Get the autofly streak threshold from the --autofly=N CLI arg.
 *
 * Returns the parsed integer when --autofly is a valid positive number,
 * otherwise null (the caller falls back to the AutoState singleton's default
 * threshold, currently 3). Reads the parsed CLI args directly so a stale env
 * var never overrides the explicit CLI value.
 */
export function getAutoflyThresholdArg(): number | null {
  const raw = args.autofly;
  if (raw === undefined || raw === null) return null;
  const n = parseInt(String(raw), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Check if serve mode is requested via --serve CLI flag.
 *
 * `--serve` may be passed bare (→ true) or with a port value
 * (`--serve 9000`, `--serve=9000` → number/string). All truthy forms enable
 * serve mode; only an absent flag (undefined) or an empty value disables it.
 */
export function shouldServe(): boolean {
  return (
    args.serve === true ||
    (typeof args.serve === 'number' && Number.isFinite(args.serve)) ||
    (typeof args.serve === 'string' && args.serve.length > 0)
  );
}

/**
 * Get the serve port. Priority (first valid wins):
 *   1. A numeric value attached to --serve (e.g. `--serve 9000`, `--serve=9000`)
 *   2. The --port flag
 *   3. Default 3173
 * Validates port is in range 1–65535; falls back to default otherwise.
 */
export function getServePort(): number {
  const candidates: unknown[] = [args.serve, args.port];
  for (const c of candidates) {
    if (typeof c !== 'string' && typeof c !== 'number') continue;
    const p = parseInt(String(c), 10);
    if (Number.isFinite(p) && p > 0 && p <= 65535) return p;
  }
  return 3173;
}

/**
 * Get the serve host (--host flag). When --host is passed (even without a
 * value), the server binds to 0.0.0.0 (all interfaces). When --host is not
 * passed, returns null — meaning LOCALHOST-ONLY; `mountWebStack` resolves that
 * `null` to 127.0.0.1 via `listeningAddress()` (src/serve/serve-host-guard.ts).
 * Do NOT rely on a bare `server.listen(port)`: that binds every interface, and
 * doing so with this `null` was the v0.9.7–v0.11.12 exposure bug.
 * If --host is given a specific value (e.g. --host 192.168.1.5), that value
 * is used instead of 0.0.0.0.
 */
export function getServeHost(): string | null {
  if (args.host === undefined || args.host === null) return null;
  // --host (empty) or --host 0.0.0.0 → bind all
  if (args.host === '' || args.host === '0.0.0.0') return '0.0.0.0';
  return args.host;
}

/**
 * Max single-file upload size (MB) for the /serve Web UI chat input.
 *
 * Priority (highest first): --max-upload-mb CLI flag → MYCC_MAX_UPLOAD_MB
 * env var → default 50. The value is validated: non-finite or <=0 falls back
 * to the default. Used both as a client-side guard (exposed via /config) and
 * a server-side guard on pushFileUpload (defense in depth — a malicious or
 * stale client could bypass the JS check).
 */
const DEFAULT_MAX_UPLOAD_MB = 50;
export function getMaxUploadMb(): number {
  const raw = args['max-upload-mb'] ?? process.env.MYCC_MAX_UPLOAD_MB;
  const p = Number(raw);
  return Number.isFinite(p) && p > 0 ? p : DEFAULT_MAX_UPLOAD_MB;
}

/**
 * Whether the VERIFIED ENDING check is enabled (--verified-ending CLI flag /
 * MYCC_VERIFIED_ENDING env var; default ON).
 *
 * When enabled, the STOP gate runs even with ZERO pinned-todo guards: the
 * final assistant report itself is judged, and a report that shows unfinished
 * work (ending "partial") keeps the turn alive — the loop continues and pushes
 * the work to completion instead of ending on an unchecked partial result.
 * There is NO hold budget anywhere (a counter-based exit was deliberately
 * rejected: it converts "goal unmet" into "abandoned at an arbitrary count",
 * which in auto mode parks the loop with the goal unmet — the exact stall
 * this gate exists to prevent). The exits are: finish with evidence, declare
 * a hard blocker, ESC, or this flag off.
 *
 * Disabled = today's guards-only behavior, byte-identical (the zero-guards
 * early return is preserved behind this flag).
 *
 * Reads process.env per call (like isWireDebugLocal) so config reloads apply
 * without a restart; absence means ON.
 */
export function isVerifiedEnding(): boolean {
  return process.env.MYCC_VERIFIED_ENDING !== 'false';
}

/**
 * Check if the remote peer wire same-store/self escape hatch is enabled.
 *
 * Set via the `--debug-wire` CLI flag (which populates
 * MYCC_WIRE_ALLOW_LOCAL='true') OR the legacy `MYCC_WIRE_ALLOW_LOCAL=1` env
 * var. Both truthy spellings are accepted so the flag and the env var stay
 * interchangeable. This is a TEST-ONLY escape hatch: it lets a
 * same-machine instance wire to a peer whose sid is registered in the LOCAL
 * discovery store (identity.json) — e.g. the in-process and two-instance
 * smoke tests. In production a same-store peer is already reachable via
 * discovery mail + channel files, so the wire is refused (plan §2 step 1.5).
 */
export function isWireDebugLocal(): boolean {
  const v = process.env.MYCC_WIRE_ALLOW_LOCAL;
  return v === 'true' || v === '1';
}

/**
 * Bound filesync share ids from config (filesync.md §1). Sources: repeated
 * `--share <id>` flags and `MYCC_SHARES` (comma-separated) — the env form
 * keeps the capability secret out of `ps`/identity.json args. `--share` wins
 * when both are present (operator override).
 */
export function getFilesyncShareIds(): string[] {
  const fromEnv = (process.env.MYCC_SHARES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const args = process.argv;
  const fromFlags: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--share' && args[i + 1]) fromFlags.push(args[i + 1]!.trim());
    else if (args[i]?.startsWith('--share=')) fromFlags.push(args[i]!.slice('--share='.length).trim());
  }
  const all = [...fromFlags, ...fromEnv];
  return [...new Set(all)].filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id));
}

/** `--debug-filesync` / `MYCC_DEBUG_FILESYNC` — log every sync frame to
 *  `.mycc/filesync/.sync/<id>/frames-*.jsonl` for audit (filesync.md §7). */
export function isDebugFilesync(): boolean {
  const v = process.env.MYCC_DEBUG_FILESYNC;
  return v === 'true' || v === '1' || process.argv.includes('--debug-filesync');
}

/**
 * Get token threshold for context management
 */
export function getTokenThreshold(): number {
  return parseInt(process.env.TOKEN_THRESHOLD || DEFAULT_TOKEN_THRESHOLD, 10);
}

/**
 * THE default context budget (row lead-013). It lives in one named constant so
 * the docs, the flag table and the getter cannot disagree about it (they used
 * to: code 100000, README 50000).
 */
export const DEFAULT_TOKEN_THRESHOLD = '100000';

/** One knob of the effective configuration and the layer that supplied it. */
export interface EffectiveConfigEntry {
  key: string;
  value: string;
  source: 'cli' | 'env' | 'project-env' | 'user-env' | 'default';
}

/**
 * Describe the EFFECTIVE configuration with provenance (rows lead-012/lead-013).
 *
 * The four merge layers (user .env → project .env → system env → CLI) are
 * flattened into `process.env` by {@link loadEnv}, so once boot is over nothing
 * can say WHY a value is what it is. This recomputes the layers read-only and
 * reports the winning source per key — the diagnostic a user needs for "I set
 * TOKEN_THRESHOLD in ./.mycc/.env and something overrode it".
 *
 * Only KEYS the caller asks about (or the known table) are reported; values are
 * included verbatim (including secrets) because this is a local diagnostic —
 * callers that print it do so on explicit request (`--print-config`).
 */
export function describeEffectiveConfig(keys?: string[]): EffectiveConfigEntry[] {
  const userConfig = fs.existsSync(getUserConfigPath()) ? parseEnvFile(getUserConfigPath()) : {};
  const projConfig = fs.existsSync(getProjectConfigPath()) ? parseEnvFile(getProjectConfigPath()) : {};
  const cli = cmdArgsEnv as Record<string, string>;
  const systemEnv = process.env as Record<string, string | undefined>;

  const known = keys ?? [
    'API_PROVIDER',
    'OLLAMA_HOST',
    'OLLAMA_MODEL',
    'OLLAMA_VISION_MODEL',
    'OLLAMA_HINT_MODEL',
    'OLLAMA_EMBEDDING_MODEL',
    'DEEPSEEK_HOST',
    'DEEPSEEK_MODEL',
    'DEEPSEEK_HINT_MODEL',
    'TOKEN_THRESHOLD',
    'SKILL_MATCH_THRESHOLD',
    'MYCC_MAX_UPLOAD_MB',
    'EDITOR',
    'MYCC_ALLOW_PLAN_OFF',
    'MYCC_ALLOW_AUTO_COMMIT',
    'MYCC_DISCOVERY_DIR',
    'MYCC_DEBUG_TP',
    'MYCC_DEBUG_EVAL'
  ];

  const out: EffectiveConfigEntry[] = [];
  for (const key of known) {
    if (key in cli) {
      out.push({ key, value: cli[key], source: 'cli' });
      continue;
    }
    // A value in process.env that no .env layer supplied came from the shell.
    if (key in projConfig && systemEnv[key] === projConfig[key]) {
      out.push({ key, value: projConfig[key], source: 'project-env' });
      continue;
    }
    if (key in userConfig && systemEnv[key] === userConfig[key]) {
      out.push({ key, value: userConfig[key], source: 'user-env' });
      continue;
    }
    if (systemEnv[key] !== undefined) {
      out.push({ key, value: String(systemEnv[key]), source: 'env' });
      continue;
    }
    // Report the getter's default where one exists, without inventing one.
    const dflt = key === 'TOKEN_THRESHOLD' ? DEFAULT_TOKEN_THRESHOLD : undefined;
    if (dflt !== undefined) out.push({ key, value: dflt, source: 'default' });
  }
  return out;
}

/** Render {@link describeEffectiveConfig} as one line per knob. */
export function formatEffectiveConfig(keys?: string[]): string {
  return describeEffectiveConfig(keys)
    .map((e) => `${e.key.padEnd(26)} ${e.value.padEnd(24)} (${e.source})`)
    .join('\n');
}

/**
 * Get skill matching similarity threshold (0-1)
 */
export function getSkillMatchThreshold(): number {
  const val = process.env.SKILL_MATCH_THRESHOLD;
  return val ? parseFloat(val) : 0.5;
}

/**
 * Get Ollama host URL
 */
export function getOllamaHost(): string {
  return process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
}

/**
 * Get Ollama API key (optional)
 */
export function getOllamaApiKey(): string | undefined {
  return process.env.OLLAMA_API_KEY;
}

/**
 * Get Ollama model name
 */
export function getOllamaModel(): string {
  return process.env.OLLAMA_MODEL || 'glm-5:cloud';
}

/**
 * Get DeepSeek API host
 */
export function getDeepSeekHost(): string {
  return process.env.DEEPSEEK_HOST || 'https://api.deepseek.com';
}

/**
 * Get DeepSeek API key
 */
export function getDeepSeekApiKey(): string | undefined {
  return process.env.DEEPSEEK_API_KEY;
}

/**
 * Get DeepSeek model name
 */
export function getDeepSeekModel(): string {
  return process.env.DEEPSEEK_MODEL || 'deepseek-v4-pro';
}

/**
 * Get the active API provider
 */
export function getApiProvider(): ProviderId {
  return resolveProviderId(process.env.API_PROVIDER);
}

/**
 * Get the chat model name of the ACTIVE provider.
 *
 * The single place that answers "which model is this process talking to", so a
 * caller never has to compare provider ids to pick a getter.
 */
export function getChatModel(): string {
  return getApiProvider() === 'deepseek' ? getDeepSeekModel() : getOllamaModel();
}

/**
 * Get the model the HINT ROUND may use instead of the chat model.
 *
 * Falls back to {@link getChatModel()} when the provider's hint-model env key
 * is unset or empty; the hint round therefore always has a model. Resolution
 * goes through the ACTIVE provider's key (`ProviderEntry.hintModelEnv`), so a
 * model name belonging to the other provider can never be picked up.
 */
export function getHintModel(): string {
  const provider = getProviderEntry(getApiProvider());
  return process.env[provider.hintModelEnv] || getChatModel();
}

/**
 * Get the configured embedding model name (always via Ollama, even with DeepSeek).
 * Used for semantic search, skill matching, and wiki/RAG features.
 */
export function getEmbeddingModel(): string {
  return process.env.OLLAMA_EMBEDDING_MODEL || 'nomic-embed-text';
}

/**
 * RAG embedding provider type.
 *
 * The provider is auto-inferred from OLLAMA_EMBEDDING_MODEL:
 *   - starts with "embeddinggemma" → 'embeddinggemma' (needs prompt prefixes)
 *   - otherwise → 'nomic' (no prefixes, covers nomic-embed-text etc.)
 */
export type RagProvider = 'nomic' | 'embeddinggemma';

/**
 * Get the active RAG embedding provider based on the configured model name.
 * Used by rag-provider.ts to select the embedding implementation.
 */
export function getRagProvider(): RagProvider {
  const model = getEmbeddingModel();
  if (model.startsWith('embeddinggemma')) return 'embeddinggemma';
  return 'nomic';
}

/**
 * Default DeepSeek vision model.
 *
 * `deepseek-flash` is the model ID that accepts image input on
 * `/chat/completions` (verified live on 2026-10-08 against the configured
 * DEEPSEEK_HOST with a generated PNG carrying a known token; the vision path
 * echoed the token back, confirming the model ID, the `image_url` content
 * block, and that `thinking:{type:'enabled'}` does not cause a 400).
 *
 * Note: `docs/providers/deepseek-api-reference.md` lists the older `deepseek-v4-flash`
 * naming — that reference covers text chat/tools only and has no
 * vision/`image_url` section, so it does not contradict this ID.
 *
 * Unlike Ollama, DeepSeek has a usable vision default, so vision is enabled
 * out of the box under the DeepSeek provider.
 */
export const DEFAULT_DEEPSEEK_VISION_MODEL = 'deepseek-flash';

/**
 * Check if vision model is enabled.
 *
 * Provider-aware:
 *   - ollama  → OLLAMA_VISION_MODEL must be set and not "none" (no default;
 *               the user must name a pulled vision model).
 *   - deepseek→ DEEPSEEK_VISION_MODEL if set, else the built-in default
 *               (deepseek-flash). Only an explicit "none" disables it.
 * Returns false only when the applicable model is explicitly "none".
 */
export function isVisionEnabled(): boolean {
  const provider = getProviderEntry(getApiProvider());
  const model = process.env[provider.visionEnv] ?? provider.vision.default;
  return !!model && model !== provider.vision.disableWord;
}

/**
 * Get the vision model name for multimodal tasks.
 *
 * Provider-aware:
 *   - ollama  → OLLAMA_VISION_MODEL (required; no default).
 *   - deepseek→ DEEPSEEK_VISION_MODEL, defaulting to `deepseek-flash`.
 * @throws Error if the applicable model is unset (ollama) or set to "none".
 */
export function getVisionModel(): string {
  const provider = getProviderEntry(getApiProvider());
  const model = process.env[provider.visionEnv] ?? provider.vision.default;
  if (!model) {
    throw new Error(
      `${provider.visionEnv} is not set. Set it to a vision model or "${provider.vision.disableWord}" to disable vision features.`
    );
  }
  if (model === provider.vision.disableWord) {
    throw new Error(
      `Vision features are disabled (${provider.visionEnv}=${provider.vision.disableWord}). Set a vision model to enable screen and read_picture tools.`
    );
  }
  return model;
}

interface EnvValidationResult {
  valid: boolean;
  missing: Array<{ var: string; instruction: string }>;
  warnings: Array<{ var: string; instruction: string }>;
}

/**
 * Validate environment variables and return results
 * Returns missing required vars and warnings for optional ones
 */
export function validateEnv(): EnvValidationResult {
  const missing: Array<{ var: string; instruction: string }> = [];
  const warnings: Array<{ var: string; instruction: string }> = [];

  for (const req of ENV_REQUIREMENTS) {
    const value = process.env[req.name];

    // Check if required and missing
    if (req.required && !value) {
      missing.push({ var: req.name, instruction: req.instruction });
    }
  }

  // Special check: EDITOR or VISUAL (optional but useful)
  if (!process.env.EDITOR && !process.env.VISUAL) {
    warnings.push({
      var: 'EDITOR',
      instruction:
        'Neither EDITOR nor VISUAL is set. The open-editor tool will fail. Add to ~/.mycc-store/.env:\n  export EDITOR=code   # VS Code\n  export EDITOR=vim    # Vim\n(Process environment wins over .env — if the value here is ignored, unset EDITOR in your shell.)'
    });
  }

  return {
    valid: missing.length === 0,
    missing,
    warnings
  };
}

// ============================================================================
// Constants
// ============================================================================

export const MYCC_DIR = '.mycc';

// ============================================================================
// Session Context
// ============================================================================

let currentSessionId: string | null = null;

export function setSessionContext(sessionId: string): void {
  currentSessionId = sessionId;
}

export function getSessionContext(): string {
  if (!currentSessionId) {
    throw new Error('Session context not initialized. Call setSessionContext() first.');
  }
  return currentSessionId;
}

// ============================================================================
// Directory Helpers
// ============================================================================

export function getMyccDir(): string {
  return path.resolve(MYCC_DIR);
}

export function getSessionDir(sessionId: string): string {
  return path.join(MYCC_DIR, 'sessions', sessionId);
}

export function getToolsDir(): string {
  return path.join(MYCC_DIR, 'tools');
}

export function getSkillsDir(): string {
  return path.join(MYCC_DIR, 'skills');
}

export function getSessionsDir(): string {
  return path.join(MYCC_DIR, 'sessions');
}

export function getLongtextDir(): string {
  return path.join(MYCC_DIR, 'longtext');
}

export function getImgCacheDir(): string {
  return path.join(MYCC_DIR, 'imgcache');
}

/**
 * Directories under .mycc/ that hold tool-generated output (not user source
 * code). Writes into these directories are safe in plan mode because they do
 * not modify the project under review — they are analysis artifacts
 * (long-text dumps, image-description caches, etc.).
 *
 * Returns relative paths (joined under MYCC_DIR); callers resolve them
 * against the workDir to get absolute paths. Kept narrow on purpose: sessions,
 * tools, and skills dirs are NOT included because those are state/config, not
 * transient tool output.
 */
export function getPlanModeWritableDirs(): string[] {
  return [getLongtextDir(), getImgCacheDir()];
}

export function getUserToolsDir(): string {
  return path.join(os.homedir(), '.mycc-store', 'tools');
}

export function getUserSkillsDir(): string {
  return path.join(os.homedir(), '.mycc-store', 'skills');
}

export function getWikiDir(): string {
  return path.join(os.homedir(), '.mycc-store', 'wiki');
}

export function getWikiLogsDir(): string {
  return path.join(getWikiDir(), 'logs');
}

export function getWikiDbDir(): string {
  return path.join(getWikiDir(), 'db');
}

/**
 * Path to the wiki-DB-level reindex lockfile, co-located with the LanceDB
 * table it protects (`~/.mycc-store/wiki/reindex.lock`). The parent
 * `getWikiDir()` is created by `ensureDirs()`, so the lockfile's directory
 * always exists. Used by `WikiManager.acquireReindexLock()` to serialize
 * concurrent `indexAllSkillsToWiki` runs across all mycc instances sharing
 * the (user-level) wiki DB.
 */
export function getWikiReindexLockFile(): string {
  return path.join(getWikiDir(), 'reindex.lock');
}

export function getWikiDomainsFile(): string {
  return path.join(getWikiDir(), 'domains.json');
}

// ============================================================================
// Discovery Protocol (myccdp)
// ============================================================================

export function getDiscoveryDir(): string {
  // MYCC_DISCOVERY_DIR overrides the real per-user discovery store, matching
  // the compose-side discovery.ts root and the convention every mycc-compose
  // test relies on (see mycc-compose-*.test.ts beforeEach). Without this the
  // session ownership lease below could only ever be exercised against the
  // live ~/.mycc-store/discovery, so tests leaked ownership files into the
  // developer's real store and cross-ran.
  return process.env.MYCC_DISCOVERY_DIR || path.join(os.homedir(), '.mycc-store', 'discovery');
}

export function getIdentityFile(): string {
  return path.join(getDiscoveryDir(), 'identity.json');
}

// sanitizeId() now lives in the shared module src/utils/id-guard.ts so the
// compose CLI (a thin .js shim that registers the tsx loader then imports the
// .ts lib modules) can apply the SAME guard to the channel labels it
// The guard is shared with the compose path (a private copy here would let a
// malformed `label` such as `x/../../identity` overwrite identity.json).
// `x/../../identity` was able to overwrite the machine-wide identity.json.
// Imported at the top of this file.

export function getHeartbeatDir(): string {
  return path.join(getDiscoveryDir(), 'heartbeat');
}

export function getHeartbeatFile(sessionId: string): string {
  return path.join(getHeartbeatDir(), `${sanitizeId(sessionId, 'sessionId')}.json`);
}

export function getChannelsDir(): string {
  return path.join(getDiscoveryDir(), 'channels');
}

export function getChannelFile(sessionId: string, channelId: string): string {
  const sid = sanitizeId(sessionId, 'sessionId');
  const cid = sanitizeId(channelId, 'channelId');
  return path.join(getChannelsDir(), `${sid}-${cid}.json`);
}

// ============================================================================
// Directory Initialization
// ============================================================================

export function ensureDirs(): void {
  const dirs = [MYCC_DIR, getToolsDir(), getSkillsDir(), getSessionsDir(), getLongtextDir(), getImgCacheDir()];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // Wiki directories are in ~/.mycc-store, not project .mycc
  const wikiDirs = [getWikiDir(), getWikiLogsDir(), getWikiDbDir()];
  for (const dir of wikiDirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // Discovery protocol directories (in ~/.mycc-store, not project .mycc)
  const discoveryDirs = [getDiscoveryDir(), getHeartbeatDir(), getChannelsDir()];
  for (const dir of discoveryDirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

// ============================================================================
// Tool Type Imports
// ============================================================================

import chalk from 'chalk';
import { ENV_REQUIREMENTS } from './setup/prompts.js';

/**
 * Ensure mycc is linked in a directory for type imports.
 * Creates a direct symlink to the mycc project root — no npm involved,
 * so it's fast and never times out. MYCC_ROOT is set by bin/mycc.js.
 */
function ensureMyccLink(dir: string, label: string): void {
  const nodeModules = path.join(dir, 'node_modules');
  const myccLink = path.join(nodeModules, 'mycc');

  // Create node_modules if needed
  if (!fs.existsSync(nodeModules)) {
    fs.mkdirSync(nodeModules, { recursive: true });
  }

  // Symlink mycc directly to the project root (resolved by bin/mycc.js)
  if (!fs.existsSync(myccLink)) {
    const myccRoot = process.env.MYCC_ROOT;
    if (!myccRoot) {
      console.warn(chalk.yellow(`[config] MYCC_ROOT not set — cannot link mycc for ${label}`));
      return;
    }
    try {
      const isWin = process.platform === 'win32';
      // 'junction' on Windows doesn't require admin; 'dir' on Unix resolves cleanly
      fs.symlinkSync(myccRoot, myccLink, isWin ? 'junction' : 'dir');
    } catch (err) {
      console.warn(chalk.yellow(`[config] Could not link mycc in ${dir}: ${(err as Error).message}`));
    }
  }
}

/**
 * Ensure type imports work for both user and project tools
 * - User tools: ~/.mycc-store/
 * - Project tools: current working directory (if .mycc exists)
 */
export function ensureToolTypeImports(): void {
  // User tools directory
  const userStore = path.join(os.homedir(), '.mycc-store');
  ensureMyccLink(userStore, 'user tools');

  // Project tools directory (if .mycc exists)
  const projectDir = process.cwd();
  const projectMycc = path.join(projectDir, MYCC_DIR);
  if (fs.existsSync(projectMycc)) {
    ensureMyccLink(projectDir, 'project tools');
  }
}
