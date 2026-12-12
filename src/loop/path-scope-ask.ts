/**
 * path-scope-ask.ts - the external-path permission ask's structured wire shape
 *
 * Pure, framework-free, side-effect-free: no imports at all (not even node
 * `path`), so both the loop-side ask (`agent-io.askViaCard`) and its unit tests
 * can use it without dragging in the serve module graph.
 *
 * ── One question, two surfaces ──
 * The ask is carried as a single answer STRING on every surface (terminal
 * LineEditor, auto mode's `onEsc`, the webui card's `card-response`), because
 * that is the one channel all three share. The path-aware answers are therefore
 * JSON documents `{"scope":"…"}` — see {@link encodePathScopeAnswer} /
 * {@link decodePathScopeAnswer} — so the terminal user can TYPE a path, the
 * card can submit a clicked segment, and `Core.requestExternalPathAccess`
 * reads both through one decoder. Loose text (`y`, `yy`, `n`, a bare path) is
 * still accepted as a shorthand; only an ABANDONED card's answer (a plain
 * sentence) fails to decode, which is exactly the intent: it must never be
 * mistaken for a user verdict.
 *
 * ── The ask is a QUESTION; the legend is a SURFACE artefact ──
 * {@link pathScopeQuestion} returns the question alone ("mycc wants to edit the
 * file at …"). The `y`/`yy`/`n`/`<path>` shorthand legend is printed by the
 * TERMINAL, because the terminal user answers by typing those tokens. A surface
 * with its own answer controls (the webui card: one chip per path segment plus
 * DENY) shows the question and nothing else. No surface ever parses the
 * question to decide what to display — the ask's `mode` decides that.
 */

/** What a path-scope answer grants. */
export type PathScopeKind = 'file' | 'folder_recursive' | 'custom';

/** One clickable segment of the requested absolute path. */
export interface PathSegment {
  /** The text on the chip, e.g. `D:\`, `dev\`, `.env`. */
  label: string;
  /**
   * The absolute path this segment stands for, e.g. `D:\dev`. Empty on the
   * last (file) segment: clicking it grants THAT FILE only (`y`), not its
   * parent folder.
   */
  prefix: string;
  /** True on the final segment, which is the file the tool asked about. */
  terminal?: boolean;
}

/** The structured permission ask carried on a `pathscope` card. */
export interface PathScopeAsk {
  /** The absolute path the tool wants to touch. */
  requestedPath: string;
  /** The tool that raised the ask. */
  tool: string;
  /** Clickable path segments, root first. */
  segments: PathSegment[];
}

/** The typed answer for a path-scope ask. */
export interface PathScopeAnswer {
  scope: PathScopeKind;
  /**
   * The path the answer actually grants.
   *
   * REQUIRED for `custom` (the path the user typed) and for a chip answer to
   * `folder_recursive` — a chip stands for the prefix it displays (`D:\dev`,
   * not the requested file's parent folder), so dropping it here would make
   * the card promise one scope and grant another. Absent means "the tool's own
   * folder" (the terminal `yy` shorthand, which has no chip to name).
   */
  path?: string;
}

/** Encode an answer for the single-string answer channel. */
export function encodePathScopeAnswer(answer: PathScopeAnswer): string {
  return JSON.stringify(answer);
}

/**
 * Decode an answer string. Returns undefined for anything that is not a
 * path-scope answer (a bare `y`/`n`, an abandoned-card sentence, garbage), so
 * the caller keeps its own shorthand handling.
 */
export function decodePathScopeAnswer(text: string): PathScopeAnswer | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { scope?: unknown; path?: unknown };
    const scope = parsed.scope;
    if (scope !== 'file' && scope !== 'folder_recursive' && scope !== 'custom') return undefined;
    const path = typeof parsed.path === 'string' ? parsed.path.trim() : undefined;
    if (scope === 'custom') {
      // A custom answer without a usable path cannot be interpreted at all.
      if (!path) return undefined;
      return { scope, path };
    }
    // `folder_recursive` may or may not name its prefix; `file` never does.
    if (scope === 'folder_recursive' && path) return { scope, path };
    return { scope };
  } catch {
    return undefined;
  }
}

/**
 * Split an absolute path into clickable segments, root first.
 *
 * Platform-agnostic on purpose (the workspace's separator is not necessarily
 * the requested path's — a path pasted into a WSL or Windows prompt keeps its
 * own): a leading drive (`C:\`, `C:/`), UNC root (`\\server\share`), POSIX
 * root (`/`), or `~` becomes the first chip, then each name keeps the
 * separator that followed it so the chips concatenate back to the path.
 */
export function splitPathSegments(absolutePath: string, sep = '/'): PathSegment[] {
  const segments: PathSegment[] = [];
  if (!absolutePath) return segments;

  let rest = absolutePath;
  let consumed = '';

  // ── root ──
  const drive = /^[A-Za-z]:[\\/]/.exec(rest);
  const unc = /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?/.exec(rest);
  if (drive) {
    consumed = drive[0];
  } else if (unc) {
    consumed = unc[0];
  } else if (rest.startsWith('~')) {
    consumed = '~';
    if (rest[1] === sep || rest[1] === '/' || rest[1] === '\\') consumed += rest[1];
  } else if (rest.startsWith('/') || rest.startsWith('\\')) {
    consumed = rest[1] === '\\' ? '\\' : '/';
  }

  if (consumed) {
    segments.push({ label: consumed, prefix: consumed });
    rest = rest.slice(consumed.length);
  }

  // ── names ──
  while (rest.length > 0) {
    const match = /^[^\\/]*[\\/]?/.exec(rest);
    const part = match ? match[0] : rest;
    if (!part) break;
    consumed += part;
    segments.push({ label: part, prefix: consumed.replace(/[\\/]$/, '') });
    rest = rest.slice(part.length);
  }

  if (segments.length > 0) {
    // The last chip stands for the file itself, not its parent folder.
    const last = segments[segments.length - 1];
    last.terminal = true;
    last.prefix = absolutePath.replace(/[\\/]+$/, '');
  }
  return segments;
}

/**
 * Build the permission ask for `requestedPath`, or undefined when the path has
 * no segments (an empty/drive-less string the card could not render).
 */
export function buildPathScopeAsk(tool: string, requestedPath: string, sep = '/'): PathScopeAsk | undefined {
  const segments = splitPathSegments(requestedPath, sep);
  if (segments.length === 0) return undefined;
  return { requestedPath, tool, segments };
}

/**
 * The QUESTION, and only the question. `action` is a verb phrase (`edit`,
 * `read`, `write`) so one card serves read_file / write_file / edit_file
 * without pretending a read is a write.
 *
 * The terminal appends its own answer legend (see {@link pathScopeLegend});
 * a surface with its own
 * answer controls (the webui card) shows this sentence alone.
 */
export function pathScopeQuestion(action: string, requestedPath: string): string {
  return `mycc wants to ${action} the file at "${requestedPath}".`;
}

/**
 * The answer legend the TERMINAL prints under a pathscope question. Every token
 * here is one the terminal's own parser accepts (`parsePathScopeShorthand`), so
 * the legend can never advertise an answer the surface cannot take.
 */
export function pathScopeLegend(requestedPath: string, sep = '/'): string {
  const segments = splitPathSegments(requestedPath, sep);
  const fileName = segments.length > 0 ? (segments[segments.length - 1].label ?? '') : '';
  const dirName = requestedPath.replace(/[\\/][^\\/]*$/, '');
  return (
    `  y  = allow ${fileName} only\n` +
    `  yy = allow ${dirName}${sep} and all subdirectories\n` +
    `  n  = deny\n` +
    `  <path> = allow that path and everything inside it`
  );
}

/** Map a tool name to the verb its card should use. */
export function actionForTool(tool: string): string {
  if (tool === 'write_file') return 'write';
  if (tool === 'edit_file') return 'edit';
  return 'read';
}
