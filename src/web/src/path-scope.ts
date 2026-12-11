/**
 * path-scope.ts - the nested path picker's pure logic
 *
 * DOM-free on purpose: CardItem.vue renders what these functions return, and
 * the node-environment Vitest suite can pin the chip/hover semantics without
 * mounting a component.
 *
 * Semantics (the whole picker in three lines):
 *  - hovering/focusing chip i highlights chips 0..i and previews prefix[i] —
 *    hovering `dev\` under `D:\` shows "D:\dev";
 *  - clicking chip i (i < last) grants prefix[i] AND everything under it (`yy`);
 *  - clicking the LAST chip grants that file only (`y`).
 *
 * The answer is the single string the server decodes (src/loop/path-scope-ask.ts):
 * `{"scope":"folder_recursive"|"file"}` for chips, `{"scope":"custom","path":…}`
 * for a typed path, and the bare `n` the classifier gives the DENY button.
 */
import type { CardPayload, PathScopePayload, PathScopeSegment } from './types';

/** How one chip renders for a given hover/preview index. */
export interface ChipState {
  /** 0..n-1 are normal chips, n is the DENY chip. */
  index: number;
  label: string;
  /** The absolute path this chip grants, '' for DENY. */
  prefix: string;
  terminal: boolean;
  /** True when this chip is inside the hovered chain (highlighted). */
  active: boolean;
  /** True for the chip being hovered/focused (the strongest highlight). */
  focused: boolean;
  /** What clicking grants: a file for DENY, a folder subtree otherwise. */
  grants: 'file' | 'folder_recursive' | 'none';
}

/** The path ask carried by a card, if any. */
export function pathScopeOf(card: CardPayload): PathScopePayload | undefined {
  if (card.kind !== 'pathscope') return undefined;
  const scope = card.pathscope;
  // The payload crosses the journal and the wire, so its SHAPE is not trusted:
  // a malformed one degrades to an empty ask instead of throwing inside a
  // render function (which would blank the whole card row).
  if (!scope || !Array.isArray(scope.segments)) return undefined;
  return scope;
}

/**
 * Render the chip row. `hoverIndex` is the chip under the pointer/focus (null
 * when nothing is hovered); it highlights every chip up to and including it.
 */
export function chipStates(scope: PathScopePayload, hoverIndex: number | null): ChipState[] {
  const last = scope.segments.length - 1;
  // Hovering DENY highlights ONLY DENY: lighting the whole ancestor chain while
  // the action says "deny" would show the opposite of what the click does.
  const denyFocused = hoverIndex === scope.segments.length;
  const states: ChipState[] = scope.segments.map((seg: PathScopeSegment, i: number) => ({
    index: i,
    label: seg.label,
    prefix: seg.prefix,
    // TERMINAL IS POSITIONAL: only the last chip stands for the file itself. A
    // stray `terminal` flag on a middle chip would make it promise "this file
    // only" while the answer grants the requested path elsewhere.
    terminal: i === last,
    active: !denyFocused && hoverIndex !== null && i <= hoverIndex,
    focused: !denyFocused && hoverIndex === i,
    grants: i === last ? 'file' : 'folder_recursive'
  }));
  states.push({
    index: scope.segments.length,
    label: 'DENY',
    prefix: '',
    terminal: false,
    active: denyFocused,
    focused: denyFocused,
    grants: 'none'
  });
  return states;
}

/**
 * The live preview shown while hovering: the full path the click would grant.
 * `prefix` is already the cumulative absolute path of the chip (see
 * splitPathSegments on the server), so `D:\` → `dev\` reads `D:\dev`.
 */
export function previewPath(scope: PathScopePayload, hoverIndex: number | null): string {
  if (hoverIndex === null || hoverIndex < 0 || hoverIndex >= scope.segments.length) return scope.requestedPath;
  return scope.segments[hoverIndex].prefix;
}

/** The answer string for clicking a chip (`n` for DENY). */
export function answerForChip(state: ChipState): string {
  if (state.grants === 'none') return 'n';
  // A chip stands for the path it DISPLAYS. Sending only the scope let the
  // server fall back to the requested file's own folder, so clicking `D:\`
  // granted `D:\dev` while the UI promised `D:\` — the prefix is the answer.
  if (state.grants === 'folder_recursive') {
    return JSON.stringify({ scope: 'folder_recursive', path: state.prefix });
  }
  return JSON.stringify({ scope: 'file' });
}

/** The answer string for a typed path: grant that path and everything inside. */
export function answerForTypedPath(typed: string): string {
  // Trailing separators are NOT trimmed: `path.resolve` normalises them, and
  // stripping them turns a drive root (`D:\`) into the drive-relative `D:`.
  return JSON.stringify({ scope: 'custom', path: typed.trim() });
}

/** The hint under the chip row: what the current selection would allow. */
export function scopeHint(state: ChipState): string {
  if (state.grants === 'none') return '拒绝，不允许访问该文件';
  if (state.grants === 'file') return `仅允许这一文件：${state.prefix}`;
  return `允许该目录及其所有子目录：${state.prefix}`;
}
