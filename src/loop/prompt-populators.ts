/**
 * prompt-populators.ts - Project-context populators delivering live environment
 * sections (platform + calendar) to the LLM.
 *
 * These two sections (## Platform and ## Calendar) were historically baked into
 * the system prompt by prompts/common.ts via buildCommonSections() and rebuilt on
 * EVERY LLM call. But the system prompt is the FIRST tokens of the prompt-cache
 * prefix (system + projectContext + conversation + tools), so any change to it
 * mid-session (e.g. the date rolling over at midnight, or the coordinator PID)
 * invalidated the entire DeepSeek/Ollama prompt cache every turn.
 *
 * Moving them into a project-context populator (the pattern introduced in commit
 * ab73acc "refactor(projectContext): rebuild via populator registry on
 * compact/clear") freezes them between compact()/clear() boundaries — where the
 * conversation prefix already changes, so refreshing costs no cache penalty —
 * while keeping them delivered to the LLM in full. Between boundaries the
 * projectContext is byte-identical, so the cached prefix stays hot.
 *
 * This module exports ONE pure function, buildPlatformCalendarMessages()
 * (following the buildHookInfoMessages pattern from hook-bootstrap.ts), so both
 * the lead (agent-repl.ts) and teammate children (teammate-worker.ts) can
 * register it as a projectContext populator closure.
 */

import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { getShellInfo, type ShellKind } from '../utils/shell-detect.js';
import type { Message } from '../types.js';
import { getTokenThreshold } from '../config.js';

// ============================================================================
// Platform Detection
// ============================================================================

function getPlatformInfo(): {
  platform: string;
  shell: string;
  pathSep: string;
  home: string;
  escapeChar: string;
  /** The detected shell kind, for per-shell prompt tailoring. */
  shellKind: ShellKind;
} {
  const info = getShellInfo();

  // Exhaustive per-shell labels — no catch-all default. If a new ShellKind is
  // added without a branch here, this throws loudly instead of silently
  // emitting a wrong/generic label.
  let shellLabel: string;
  if (info.shell === 'pwsh7') {
    shellLabel = 'PowerShell 7 (pwsh)';
  } else if (info.shell === 'powershell5') {
    shellLabel = 'PowerShell 5.1 (powershell)';
  } else if (info.shell === 'zsh') {
    shellLabel = 'zsh';
  } else if (info.shell === 'bash') {
    shellLabel = 'bash';
  } else {
    throw new Error(`getPlatformInfo: unknown shell kind '${info.shell as string}'`);
  }

  return {
    platform: info.platform,
    shell: shellLabel,
    pathSep: info.isWin ? 'backslash (\\)' : 'forward slash (/)',
    home: os.homedir(),
    escapeChar: info.isWin ? 'backtick (`)' : 'backslash (\\)',
    shellKind: info.shell
  };
}

// ============================================================================
// Calendar Section
// ============================================================================

function buildCalendarSection(): string {
  const now = new Date();
  const currentDate = now.toISOString().split('T')[0];
  const currentYear = now.getFullYear();
  return `## Calendar\nCurrent date: ${currentDate} (year: ${currentYear})`;
}

// ============================================================================
// Platform Section
// ============================================================================

function buildPlatformSection(): string {
  const info = getPlatformInfo();

  // Exhaustive per-shell guidance — no catch-all default. Each known ShellKind
  // gets its own branch; an unknown kind throws so a new shell added without a
  // prompt branch fails loudly instead of emitting generic/wrong guidance.
  let shellCommands: string;
  if (info.shellKind === 'pwsh7') {
    shellCommands =
      '- Use PowerShell 7 (pwsh) syntax: `Get-Content file`, `Copy-Item src dest`\n- The bash tool executes commands via pwsh (not cmd). Multiple commands should be concatenated using ";"; `&&`/`||` chaining also works in pwsh 7.\n- pwsh 7 defaults to UTF-8 without BOM for both file reads and writes, so `Get-Content`/`Set-Content`/`Out-File` are UTF-8-safe by default (no mojibake, no BOM). Prefer the built-in `read_file`/`edit_file` tools which handle UTF-8 automatically.';
  } else if (info.shellKind === 'powershell5') {
    shellCommands =
      '- Use Windows PowerShell 5.1 syntax: `Get-Content file`, `Copy-Item src dest`\n- The bash tool executes commands via Windows PowerShell 5.1 (not cmd). Note that multiple commands should be concatenated using ";", not "&&" (5.1 lacks `&&`/`||` pipeline operators).\n- **File encoding (avoid mojibake):** `Get-Content`/`Set-Content` default to the system ANSI codepage on Windows PowerShell 5.1, garbling UTF-8 files with non-ASCII chars. ALWAYS pass `-Encoding UTF8` when reading/writing source files (e.g. `Get-Content file -Encoding UTF8`). Prefer the built-in `read_file`/`edit_file` tools which handle UTF-8 automatically.\n- **BOM trap (PowerShell 5.1):** `Set-Content -Encoding UTF8` prepends a UTF-8 BOM (EF BB BF) that corrupts formats needing pure ASCII headers (e.g. `jar cfm` fails with `invalid header field name`). For no-BOM writes use `[IO.File]::WriteAllText($path, $content, [Text.UTF8Encoding]::new($false))`. The `write_file` tool already writes UTF-8 without a BOM (pass `bom: true` only when needed).\n- Note: the bash tool already sets the default write encoding of `Set-Content`/`Add-Content`/`Out-File` to no-BOM UTF-8 via `$PSDefaultParameterValues`; an explicit `-Encoding UTF8` still writes a BOM, so prefer `[IO.File]::WriteAllText` or the built-in tools for no-BOM writes.';
  } else if (info.shellKind === 'zsh' || info.shellKind === 'bash') {
    shellCommands = '- Use bash/zsh syntax: `cat file`, `cp src dest`';
  } else {
    throw new Error(`buildPlatformSection: unknown shell kind '${info.shellKind as string}'`);
  }

  let escaping: string;
  if (info.shellKind === 'pwsh7' || info.shellKind === 'powershell5') {
    escaping = '- In PowerShell: use backtick ` to escape special chars (e.g., `$ for literal $)';
  } else if (info.shellKind === 'zsh' || info.shellKind === 'bash') {
    escaping = '- In bash/zsh: use backslash \\ to escape (e.g., \\$ for $)';
  } else {
    throw new Error(`buildPlatformSection: unknown shell kind '${info.shellKind as string}'`);
  }

  // --- Process PIDs ---
  // Expose the lead's own PID and the coordinator (parent) PID so the LLM
  // can avoid killing them when stopping dev servers or running broad kill
  // commands. The coordinator PID is injected by index.ts via env var; the
  // lead's own PID is available via process.pid.
  const coordinatorPid = process.env.MYCC_COORDINATOR_PID;
  const pidLines: string[] = ['', '### Process PIDs', `Your own process PID: ${process.pid}`];
  if (coordinatorPid) {
    pidLines.push(
      `Coordinator (parent) PID: ${coordinatorPid}`,
      '',
      '**WARNING**: Never kill the coordinator PID or your own PID. Killing the coordinator',
      'will terminate your own process as well. When stopping dev servers or running broad',
      'kill commands (e.g. `taskkill /F`, `kill $(lsof -t -i:PORT)`), always exclude these PIDs.'
    );
  } else {
    pidLines.push(
      '',
      'NOTE: Coordinator PID is not available. Be cautious when running broad kill commands',
      '— avoid killing processes you did not start.'
    );
  }

  return [
    '## Platform',
    `Platform: ${info.platform}`,
    `Shell: ${info.shell}`,
    `Path separator: ${info.pathSep}`,
    `Escape character: ${info.escapeChar}`,
    `Home: ${info.home}`,
    '',
    '### Shell Commands',
    shellCommands,
    '- Always use forward slashes (/) in file paths for cross-platform compatibility',
    '- Prefer relative paths. If you must use absolute paths, use forward slashes.',
    '',
    '### Escaping',
    escaping,
    '- For JSON/strings: use double quotes and escape inner quotes with backslash',
    '- When in doubt: use single quotes for literal strings in bash/zsh, double quotes in PowerShell',
    ...pidLines
  ].join('\n');
}

// ============================================================================
// Public populator
// ============================================================================

/**
 * Build the platform + calendar projectContext deliverable as a user/assistant
 * pair. Register this via triologue.registerProjectContextPopulator(() =>
 * buildPlatformCalendarMessages()). The content is held steady between rebuilds
 * by the populator registry, so the prompt-cache prefix stays hot.
 *
 * Section order matches the original inline prompt composition: Platform before
 * Calendar.
 */
export function buildPlatformCalendarMessages(): Message[] {
  const content = `[System - Platform & Calendar]\n\n` + `${buildPlatformSection()}\n\n` + `${buildCalendarSection()}`;
  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content: 'Understood. I have noted the current date and platform/shell environment.'
    }
  ];
}

// ============================================================================
// Project Root Doc Files (README.md / AGENTS.md)
// ============================================================================

/** Minimal logger surface the doc populator needs (satisfied by agentIO and Core). */
export interface DocPopulatorLogger {
  brief(level: 'info' | 'warn' | 'error', scope: string, message: string): void;
}

/** Options for buildProjectDocMessages(). */
export interface ProjectDocOptions {
  /** File name read from the project root, e.g. 'README.md' or 'AGENTS.md'. */
  fileName: string;
  /** Upper bound for the file body, in characters. Defaults to 10% of the token budget. */
  maxChars?: number;
  /** Optional logger for "too large, skipping" notices. */
  log?: DocPopulatorLogger;
}

/** Matches the first markdown heading line in a document. */
const FIRST_HEADING = /^#{1,6}\s+(.+)$/m;

/**
 * The CANONICAL project-doc name. `AGENTS.md` is the convention every other
 * agent tool uses, so it is the only accepted standard here.
 */
export const CANONICAL_PROJECT_DOC = 'AGENTS.md';

/**
 * Accepted DEPRECATED spelling. `AGENT.md` (singular) is read only when the
 * canonical file is absent, and the caller is expected to warn: silently
 * accepting both spellings means a project can end up with two rulebooks that
 * drift apart, and the reader can never tell which one the agent actually saw.
 */
export const LEGACY_PROJECT_DOC = 'AGENT.md';

/** True when `fileName` is a case/plural variant of the legacy spelling. */
function isLegacyDocName(fileName: string): boolean {
  return normalizeDocName(fileName) === normalizeDocName(LEGACY_PROJECT_DOC);
}

/**
 * Canonical-first resolution: the STANDARD spelling wins over the legacy one.
 */
export function resolveProjectDoc(dir: string, fileName: string): { path: string; legacy: boolean } | null {
  const exact = path.join(dir, fileName);
  if (fs.existsSync(exact)) {
    return { path: exact, legacy: isLegacyDocName(path.basename(exact)) };
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const wanted = normalizeDocName(fileName);
  const match = entries.find(
    (entry) => normalizeDocName(entry) === wanted && fs.statSync(path.join(dir, entry)).isFile()
  );
  return match ? { path: path.join(dir, match), legacy: isLegacyDocName(match) } : null;
}

/**
 * Legacy-only resolution: used when the canonical file is absent and the
 * project still ships the deprecated spelling. Kept separate so the fallback
 * is visible at the call site rather than buried in a regex.
 */
function resolveLegacyProjectDoc(dir: string): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const canonical = normalizeDocName(CANONICAL_PROJECT_DOC);
  const match = entries.find(
    (entry) => normalizeDocName(entry) === normalizeDocName(LEGACY_PROJECT_DOC) && normalizeDocName(entry) !== canonical
  );
  // `.md` is the only accepted extension here: LEGACY_PROJECT_DOC carries it,
  // the comparison above does not, so confirm the match is a markdown FILE.
  if (!match || path.extname(match).toLowerCase() !== '.md') return null;
  const full = path.join(dir, match);
  return fs.statSync(full).isFile() ? full : null;
}

/**
 * Lowercase for case-insensitive comparison — and NOTHING else.
 *
 * An earlier version also stripped a trailing plural `s` (AGENTS.md → agent.md)
 * to "equate" the two spellings. That is exactly wrong once they mean different
 * things: folding them makes `AGENTS.md` indistinguishable from the deprecated
 * `AGENT.md`, so the canonical-first rule could never fire and the fallback
 * warning could never be suppressed. Case folding is all a platform needs.
 */
function normalizeDocName(name: string): string {
  return name.toLowerCase();
}

/**
 * Build a project-context deliverable from a markdown doc at the project root
 * (README.md, AGENTS.md, ...). The file is RE-READ on every call, so edits to
 * the doc surface after the next compact/clear rebuild — the same contract the
 * README populator has always had.
 *
 * `AGENTS.md` is the STANDARD spelling. `AGENT.md` (singular) is accepted only
 * as a DEPRECATED fallback: it is read when no `AGENTS.md` exists, and a warn
 * line tells the reader to rename it. Canonical-first means a project holding
 * both files still has exactly one rulebook — the plural one — and the
 * warning names the file that was ignored. Resolving the request
 * case-insensitively keeps a case-sensitive Linux CI checkout working.
 *
 * The message label echoes the RESOLVED file name, so the injected context
 * always says which physical file it came from.
 *
 * Returns an empty array (a zero-cost no-op) when the file is absent, empty,
 * or larger than `maxChars`. Oversize is logged rather than truncated: a
 * half-loaded spec is worse than none, and the agent can still read_file it.
 *
 * The assistant acknowledgment names the document's first heading when it has
 * one, so the "understood" turn reflects what was actually loaded.
 */
export function buildProjectDocMessages(options: ProjectDocOptions): Message[] {
  const { fileName, log } = options;
  const maxChars = options.maxChars ?? Math.floor(getTokenThreshold() * 4 * 0.1);

  const root = process.cwd();
  const resolved = resolveProjectDoc(root, fileName);
  let filePath = resolved?.path ?? null;
  let usedLegacy = resolved?.legacy === true;

  // STANDARD NAME ONLY: `AGENT.md` is a fallback, never a peer of AGENTS.md.
  if (!filePath) {
    filePath = resolveLegacyProjectDoc(root);
    usedLegacy = filePath !== null;
  }
  if (!filePath) return [];
  const resolvedName = path.basename(filePath);

  // A silent fallback is how a project ends up maintained under the wrong name
  // forever. Say it once per load, on the surface the user actually reads.
  if (usedLegacy) {
    log?.brief(
      'warn',
      'project-doc',
      `${resolvedName} is a DEPRECATED name — rename it to ${CANONICAL_PROJECT_DOC}; the singular spelling is only read as a fallback`
    );
  }

  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }
  if (content.trim().length === 0) return [];

  if (content.length > maxChars) {
    log?.brief('info', 'triologue', `${resolvedName} is too large to load, skipping`);
    return [];
  }

  const heading = FIRST_HEADING.exec(content)?.[1]?.trim();
  const ack = heading
    ? `Understood. I have read the project context from ${resolvedName} ("${heading}").`
    : `Understood. I have read the project context from ${resolvedName}.`;

  return [
    { role: 'user', content: `[Project Context - ${resolvedName} from project root, FYI]\n\n${content}` },
    { role: 'assistant', content: ack }
  ];
}

// ============================================================================
// Skill Keywords
// ============================================================================

// NOTE: The skill-keywords list is NO LONGER delivered via a project-context
// populator here. It was folded into extractKeywords() (now a private method
// on the SkillSuggester class in src/loop/states/collect-skill.ts):
// the extraction LLM call now receives the available skill keywords as a
// system-message input (so the LLM selects relevant keywords FROM the actual
// available list based on the X+Y+Z composite), instead of a separate
// always-on project-context populator that injected the full keyword list
// into the byte-stable system prompt. This removes a dynamic-content
// injection that broke the prompt-cache prefix on every skill reload
// (see the "do not inject dynamic content into projectContext" pitfall) and
// consolidates skill discovery into a single LLM-driven path
// (skillSuggester.suggestSkill in collect.ts step 6).

// ============================================================================
// node_modules Detection
// ============================================================================

/**
 * Build the node_modules exclusion reminder as a projectContext deliverable.
 *
 * There is NO dedicated search tool: searching happens through `bash`, which
 * does not exclude node_modules by itself — and the LLM frequently uses
 * `ls` / `Get-ChildItem` / `rg` via bash to explore the working directory,
 * which would dump thousands of node_modules entries. This populator detects
 * whether node_modules/ exists in the cwd and, if so, emits a reminder.
 *
 * The existence check runs at registration time and at every rebuild
 * (compact/clear boundary), not on every LLM call — so the prompt-cache
 * prefix stays stable between rebuilds. This matches the README populator
 * pattern (re-reads from disk on every rebuild) and the pitfall rule that
 * projectContext must be stable between rebuild boundaries.
 *
 * Returns an empty array when node_modules/ does not exist, so no messages
 * are injected for non-Node.js projects (a zero-cost no-op).
 */
export function buildNodeModulesReminderMessages(): Message[] {
  const nodeModulesPath = path.join(process.cwd(), 'node_modules');
  if (!fs.existsSync(nodeModulesPath)) return [];

  const content =
    `[System - node_modules detected]\n\n` +
    `A "node_modules" directory exists in the project root. This directory ` +
    `contains thousands of installed dependency files and should NEVER be ` +
    `listed or searched directly.\n\n` +
    `When using the bash tool for ls/directory listing:\n` +
    `- Exclude node_modules from recursive listings. On Unix: ` +
    `\`ls --ignore=node_modules\` or \`find . -not -path '*/node_modules/*'\`. ` +
    `On Windows PowerShell: \`Get-ChildItem -Recurse | Where-Object { $_.FullName -notmatch 'node_modules' }\`.\n\n` +
    `When searching with rg / grep (the search path is always bash — there is ` +
    `no dedicated search tool): always exclude it — ` +
    `\`rg -n --glob "!**/node_modules/**" pattern\` on every platform, or ` +
    `\`--exclude-dir=node_modules\` for GNU grep, or pipe Get-ChildItem ` +
    `through \`Where-Object { $_ -notmatch 'node_modules' }\` before ` +
    `\`Select-String \`(Windows PowerShell).`;

  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content:
        'Understood. I will exclude node_modules from ls and search commands ' +
        'to avoid listing or searching installed dependencies.'
    }
  ];
}

// ============================================================================
// Wiki Domains
// ============================================================================

/**
 * Build the live wiki-domain list as a projectContext deliverable.
 *
 * The wiki_get tool requires a valid `domain` argument, but the domain set is
 * per-project state (registered via wiki_prepare / wiki_put) and was previously
 * not surfaced anywhere: the tool description just told the LLM the domain was
 * "unknown at start, but you will find it during chat". This populator puts the
 * ACTUAL registered domain names in front of the agent so it stops inventing
 * domains (a failed lookup wastes a tool round-trip).
 *
 * The domain list is read through loadDomains() (domains.json) at registration
 * time and at every rebuild (compact/clear boundary) — NOT on every LLM call —
 * so the prompt-cache prefix stays byte-stable between rebuilds. This mirrors
 * the README populator (re-reads from disk on each rebuild) and the pitfall
 * rule that projectContext must not carry dynamic content between boundaries.
 *
 * Returns an empty array when there are no domains, so nothing is injected for
 * a project that has not registered any wiki domain yet (a zero-cost no-op).
 */
export function buildWikiDomainsMessages(domains: Array<{ domain_name: string; description?: string }>): Message[] {
  if (domains.length === 0) return [];

  const lines = domains.map((d) => {
    const description = d.description ?? '';
    return description.length > 0 ? `- ${d.domain_name}: ${description}` : `- ${d.domain_name}`;
  });

  const content =
    `[System - Wiki Domains]\n\n` +
    `The following wiki domains are registered for this project. When calling ` +
    `wiki_get, you MUST pass the \`domain\` param as one of these exact names — ` +
    `never invent a domain.\n\n` +
    `${lines.join('\n')}`;

  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content: 'Understood. I will only query wiki_get with one of these registered domains.'
    }
  ];
}

// ============================================================================
// Skill Jargon
// ============================================================================

/**
 * Build the declared skill-jargon list as a projectContext deliverable.
 *
 * A skill declares jargon by putting a keyword ending in `*` (e.g. `backlog*`)
 * in its frontmatter. Such a word carries a project-specific meaning, so the
 * agent should not assume its plain-English sense — it should search the
 * skills, which is where the definition lives.
 *
 * The list is published UNCAPPED and WITHOUT the owning skill name: it is a
 * vocabulary declaration, not a directory. The agent decides what to do with
 * each word (search, ask, or attend to it).
 *
 * Read through `loader.getSkillJargons()` at registration time and at every
 * rebuild (compact/clear boundary) — NOT on every LLM call — so the
 * prompt-cache prefix stays byte-stable between rebuilds. Returns an empty
 * array when no skill declares a jargon (a zero-cost no-op).
 */
export function buildSkillJargonMessages(jargons: string[]): Message[] {
  if (jargons.length === 0) return [];

  const bullets = jargons.map((j) => `- ${j}`).join('\n');
  const content =
    `[System - Skill Jargon]\n\n` +
    `The following words are jargons which carry specific meanings in this project's context. ` +
    `Attend to them: when one appears in the conversation, search the skills for more ` +
    `information instead of assuming their meaning.\n\n${bullets}`;

  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content:
        'Understood. These words are jargon with project-specific meanings; ' +
        'I will search the skills when one appears.'
    }
  ];
}

// ============================================================================
// Tool Alternatives (search)
// ============================================================================

/**
 * Build the "how to search on THIS machine" line as a projectContext deliverable.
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
 */
export function buildToolAlternativesMessages(): Message[] {
  const info = getPlatformInfo();
  const win = info.shellKind === 'pwsh7' || info.shellKind === 'powershell5';
  const line = describeBestSearchTool(probeSearchTools(), win);
  return [
    { role: 'user', content: `[System - Search]\n\n${line}` },
    { role: 'assistant', content: 'Understood. I will search with the tool named there.' }
  ];
}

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
  searchToolCache = { rg: canRun('rg'), git: canRun('git') };
  return searchToolCache;
}

function canRun(bin: string): boolean {
  try {
    const probe = spawnSync(bin, ['--version'], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
      shell: false
    });
    return probe.status === 0;
  } catch {
    return false;
  }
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
      `Best search tool on this machine: rg (ripgrep) — use it for every content ` +
      `search: \`rg -n "pattern" [path] --glob "!**/node_modules/**"\`, ` +
      `\`rg --files | rg pattern\` to find a file by name. There is no grep tool; rg is faster ` +
      `and respects .gitignore, so reach for it first instead of walking directories.`
    );
  }
  if (tools.git) {
    return (
      `Best search tool on this machine: git + ${win ? 'Select-String' : 'grep'} ` +
      `(no rg installed) — use \`git ls-files | rg-or-find name\` to locate files and ` +
      `\`git ls-files | ${win ? 'Select-String' : 'xargs grep -n'} pattern ${bound}\` to search ` +
      `contents. There is no grep tool, so always bound the output and never walk node_modules.`
    );
  }
  return (
    `No search tool detected on this machine (rg and git are both missing) — use ` +
    `\`read_file\` to inspect specific files instead of scanning directories.`
  );
}

// ============================================================================
// Collaboration Mechanisms
// ============================================================================

/**
 * Build the "similar collaboration mechanisms" map as a projectContext
 * deliverable. This populator helps the lead distinguish the four ways
 * agents can collaborate in mycc, which look similar (all route through
 * `mail_to`) but differ sharply in process model, scope, and mechanism:
 *
 *   1. Teammate  — same-session, in-process child agents (one instance).
 *   2. Peer      — cross-session but LOCAL (separate mycc on this machine).
 *   3. Remote    — cross-machine, via the webui peer wire (peer_connect).
 *   4. Compose   — a declarative TOPOLOGY FILE materializing a peer group.
 *
 * It names the governing skill for each so the agent can `skill_load` the
 * full procedure when it needs to wire agents together, rather than
 * improvising. This is a STATIC reference (no disk/env read): the four
 * mechanisms and their skills are stable tooling facts, so the content is
 * byte-identical between rebuilds and never breaks the prompt-cache prefix.
 *
 * LEAD-ONLY: registered in agent-repl.ts (the lead), NOT in
 * teammate-worker.ts. Teammates never spawn teammates/peers (tm_create,
 * broadcast, peer_connect are lead-only tools), so the map would be
 * misleading noise in a teammate's context. A lead, by contrast, is the
 * sole agent that can build a topology of any of the four kinds.
 */
export function buildCollaborationMessages(): Message[] {
  const content =
    `[System - Collaboration Mechanisms]\n\n` +
    `mycc offers FOUR ways agents collaborate. They look alike (all route ` +
    `mail through \`mail_to\`) but differ in process model, scope, and ` +
    `mechanism. The **lead** picks among them; teammates and peers cannot ` +
    `spawn or wire others (tm_create / broadcast / peer_connect / ` +
    `mycc-compose \`up\` are lead-only).\n\n` +
    `1. **Teammate (same-session)** — a child process of THIS lead, sharing ` +
    `this instance's session directory. Spawned with \`tm_create\`, driven ` +
    `with \`mail_to\`/\`broadcast\`/\`issue_*\`. Cheapest, tightest coupling; ` +
    `used for parallel subtasks inside one instance. Governed by the ` +
    `\`coordination\` skill.\n\n` +
    `2. **Peer (cross-session, LOCAL)** — a SEPARATE mycc instance on the ` +
    `SAME machine (its own session id, process, and context). Discovered via ` +
    `\`~/.mycc-store/discovery/\` (identity.json + heartbeats + channel ` +
    `files); addressed with \`mail_to(name="<session-id>/lead", ...)\`. Wiring ` +
    `is by on-disk channel files. Governed by the \`mediator\` skill.\n\n` +
    `3. **Remote (cross-machine, via webui)** — an instance on ANOTHER ` +
    `machine, connected over the dialed WebSocket peer wire with ` +
    `\`peer_connect(<host:port>)\` (requires the remote to be serving its ` +
    `webui); \`peer_list\` shows liveness, \`peer_disconnect\` hangs up. Same ` +
    `\`mail_to("<session-id>/lead")\` interface — the LLM does not care where ` +
    `the peer lives. See \`docs/peers/remote-peer-protocol.md\`.\n\n` +
    `4. **Compose (most complex, via a topology FILE)** — a declarative, ` +
    `no-LLM materializer for a WHOLE GROUP of peers: you write a JSON ` +
    `topology spec (peers + launch args + which channels link them) and the ` +
    `\`mycc-compose\` CLI mints/reuses session ids, launches the peers ` +
    `detached, and writes every channel file. Reproducible and resumable ` +
    `(\`sync\`). Reach for it only when the group must survive restarts; it ` +
    `composes mechanisms 2 and 3. Governed by the \`mycc-compose\` skill.\n\n` +
    `Rule of thumb: one instance + parallelism → teammate; a few local ` +
    `instances/process isolation → peer; a peer on another machine → ` +
    `remote; a durable, relaunchable group → compose.`;
  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content:
        'Understood. I can use four collaboration mechanisms — teammate ' +
        '(same-session child), peer (local cross-session), remote ' +
        '(cross-machine via peer_connect), and compose (a declarative ' +
        'topology file) — and I will load the matching skill (coordination / ' +
        'mediator / mycc-compose) when I need to wire agents together.'
    }
  ];
}
