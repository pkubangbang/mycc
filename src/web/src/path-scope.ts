/**
 * path-scope.ts - the nested path picker's pure logic
 *
 * DOM-free on purpose: CardItem.vue renders what these functions return, and
 * the node-environment Vitest suite can pin the chip/hover semantics without
 * mounting a component.
 *
 * Semantics (the whole picker in three lines):
 *  - hovering/focusing chip i highlights chips 0..i and shows what chip i
 *    would GRANT ({@link scopeHint}) — the row itself already spells the path;
 *  - clicking chip i (i < last) grants prefix[i] AND everything under it (`yy`);
 *  - clicking the LAST chip grants that file only (`y`).
 *
 * The answer is the single string the server decodes (src/loop/path-scope-ask.ts):
 * `{"scope":"folder_recursive"|"file"}` for chips, `{"scope":"custom","path":…}`
 * for a typed path, and the bare `n` the classifier gives the DENY button.
 *
 * ── Row layout (the order is part of the contract) ──
 * DENY is the LAST chip ({@link chipStates} pushes it after the segments) and
 * the stylesheet pins that last chip to the right edge (`margin-left: auto`),
 * mirroring the terminal ask, whose `n = deny` line closes the legend:
 *
 *   ┌──────────────────────────────────────────────────────────┐
 *   │ D:\  dev\  mycc-test\  .mycc\  .env                  DENY │
 *   └──────────────────────────────────────────────────────────┘
 *    └────────── grant segments (y / yy) ──────────┘      └ n ┘
 *
 * Reordering the chips would silently right-align a GRANT segment, so the
 * trailing position is asserted in path-scope-picker.test.ts.
 */
import { computed, type ComputedRef } from 'vue';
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
  /** What clicking grants: a folder subtree, the last chip's file, or nothing for DENY. */
  grants: 'file' | 'folder_recursive' | 'none';
  /** True for the non-interactive `…` chip that stands for a collapsed run. */
  collapsed?: boolean;
  /**
   * The v-for key. Unique across the row — the `…` chip carries its own key
   * because its `index` deliberately repeats the tail chip a click there would
   * mean, and `index` is what a click resolves against.
   */
  key: string;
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
    key: `chip-${i}`,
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
    key: `chip-${scope.segments.length}`,
    label: 'DENY',
    prefix: '',
    terminal: false,
    active: denyFocused,
    focused: denyFocused,
    grants: 'none'
  });
  return states;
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

/** The hint line under the chip row. Empty for DENY: the button already says it. */
export function scopeHint(state: ChipState): string {
  if (state.grants === 'none') return '';
  if (state.grants === 'file') return `仅允许这一文件：${state.prefix}`;
  return `允许该目录及其所有子目录：${state.prefix}`;
}

/**
 * Interpret a card's decision into user-facing prose. Path-scope answers are
 * JSON documents (`{"scope":"file"}` etc.), which are never shown verbatim:
 * a grant renders as `√ <path>` naming exactly what was clicked (the file's
 * full path for a terminal chip, the chip's own prefix for a folder chip), and
 * a DENY renders as `× DENIED`. Anything else (a bare token, free text) is
 * shown as-is.
 */
export function friendlyDecision(answer: string, requestedPath?: string): string {
  const trimmed = answer.trim();
  if (trimmed === 'n' || trimmed.toLowerCase() === 'no') return '× DENIED';
  if (!trimmed.startsWith('{')) return answer;
  let parsed: { scope?: unknown; path?: unknown };
  try {
    parsed = JSON.parse(trimmed) as { scope?: unknown; path?: unknown };
  } catch {
    return answer;
  }
  const scope = parsed.scope;
  const path = typeof parsed.path === 'string' && parsed.path.trim() !== '' ? parsed.path : requestedPath;
  if (scope === 'file') {
    // A file chip stands for the file itself: show its NAME (`√ test.md`),
    // not the whole absolute path.
    const name = path
      ? path
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .pop()
      : '';
    return name ? `√ ${name}` : '√';
  }
  if (scope === 'folder_recursive') return path ? `√ ${path}` : '√';
  if (scope === 'custom') return path ? `√ ${path}` : '√';
  return answer;
}

// ── Long-list rendering: the deep-path collapse ──
//
// The chip box a card reserves holds `PICKER_ROWS` chip lines. A path with more
// segments than that still fits the box, but every extra chip is a DOM node the
// browser lays out on each hover (the hover chain re-styles every chip up to the
// pointed one) — measurable on a deep path, pointless below ~25 segments.
// Past {@link PICKER_DEEP_THRESHOLD} chips the row keeps the first head, the
// two ancestors of the requested item, and the item itself, drawing one
// non-interactive ellipsis chip (`grants: 'none'`, `collapsed: true`) for the
// hidden run. The chain semantics are untouched: the hidden middle chips only
// ever grant a folder prefix the head already grants a superset of.
export const PICKER_ROWS = 2;
/** Chip count (DENY included) above which the hidden middle is collapsed. */
export const PICKER_DEEP_THRESHOLD = 25;
/** Head chips kept by the collapse: the drive and the first folder. */
export const PICKER_HEAD = 2;

/**
 * Collapse the hidden middle of a deep path. Identity for a path at or below
 * {@link PICKER_DEEP_THRESHOLD} chips, so the common card renders one chip per
 * segment exactly as before.
 */
export function compactChips(chips: ChipState[]): ChipState[] {
  if (chips.length <= PICKER_DEEP_THRESHOLD) return chips;
  // Last two grant chips = the requested item's parent and the item itself.
  const tailStart = Math.max(PICKER_HEAD, chips.length - 1 - 2);
  const hidden = tailStart - PICKER_HEAD;
  if (hidden <= 0) return chips;
  // The ellipsis takes the index of the chip it STANDS FOR + 1 (the first tail
  // chip), so it can never shadow a real chip's index when `pickChip` resolves
  // the clicked chip by index. The template renders it non-interactive
  // (`collapsed`), so the dead entry is never a click target.
  const ellipsis: ChipState = {
    index: tailStart,
    key: 'collapsed',
    label: `… ${hidden} …`,
    prefix: '',
    terminal: false,
    active: false,
    focused: false,
    grants: 'none',
    collapsed: true
  };
  return [...chips.slice(0, PICKER_HEAD), ellipsis, ...chips.slice(tailStart)];
}

/** Everything the picker renders, derived once per hover change. */
export interface PickerView {
  chips: ChipState[];
  /** What the pointed chip grants; '' at rest and for the ellipsis/DENY. */
  preview: string;
  /** True when the chip list needs the box to scroll instead of clip. */
  deep: boolean;
}

/**
 * The reactive view model of one pathscope card, for `CardItem.vue` to render.
 *
 * `hoverIndex` is the only writable input; `chips` is a computed so hovering
 * recomputes the chip array ONCE per pointer move instead of re-running
 * `chipStates` inside the template on every render, and the static
 * (non-hover) fields of chips outside the hovered chain are reused by identity
 * — the row keeps stable vnodes for the chips a hover does not touch.
 */
export function usePickerView(
  scope: PathScopePayload | undefined,
  hoverIndex: ComputedRef<number | null>
): ComputedRef<PickerView> {
  return computed<PickerView>(() => {
    if (!scope) return { chips: [], preview: '', deep: false };
    const full = chipStates(scope, hoverIndex.value);
    // '' at rest (null) and for DENY: both have nothing to promise.
    const preview = hoverIndex.value === null ? '' : scopeHint(full[hoverIndex.value]);
    const chips = compactChips(full);
    return { chips, preview, deep: chips.length > PICKER_ROWS * 6 };
  });
}
