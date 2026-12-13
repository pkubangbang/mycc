/**
 * path-scope-picker.test.ts - the webui path picker's hover/click semantics
 *
 * CardItem.vue is presentation; every decision it renders comes from
 * src/web/src/path-scope.ts, which is DOM-free exactly so this can be a node
 * test. Pinned here:
 *  - hovering a chip highlights the chain up to it and previews its prefix
 *    (hovering `dev\` under `D:\` previews `D:\dev`);
 *  - a folder chip answers `folder_recursive` (`yy`), the last chip answers
 *    `file` (`y`), DENY answers `n`;
 *  - the hint line names what the selection would allow.
 */
import { describe, it, expect } from 'vite-plus/test';
import { computed, ref } from 'vue';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CardPayload, PathScopePayload } from '../../web/src/types';
import {
  answerForChip,
  chipStates,
  compactChips,
  pathScopeOf,
  scopeHint,
  usePickerView,
  PICKER_DEEP_THRESHOLD,
  PICKER_HEAD
} from '../../web/src/path-scope';
import { decodePathScopeAnswer } from '../../loop/path-scope-ask';

const SCOPE: PathScopePayload = {
  requestedPath: 'D:\\dev\\mycc-test\\.mycc\\.env',
  tool: 'edit_file',
  segments: [
    { label: 'D:\\', prefix: 'D:\\' },
    { label: 'dev\\', prefix: 'D:\\dev' },
    { label: 'mycc-test\\', prefix: 'D:\\dev\\mycc-test' },
    { label: '.mycc\\', prefix: 'D:\\dev\\mycc-test\\.mycc' },
    { label: '.env', prefix: 'D:\\dev\\mycc-test\\.mycc\\.env', terminal: true }
  ]
};

describe('chipStates', () => {
  it('renders one chip per segment plus a trailing DENY chip', () => {
    const chips = chipStates(SCOPE, null);
    expect(chips.map((c) => c.label)).toEqual(['D:\\', 'dev\\', 'mycc-test\\', '.mycc\\', '.env', 'DENY']);
  });

  it('keeps DENY last so the row can pin it to the right edge', () => {
    const chips = chipStates(SCOPE, null);
    const deny = chips[chips.length - 1];
    // The stylesheet right-aligns the row's final chip (`margin-left: auto`);
    // moving DENY anywhere else would silently right-align a grant segment.
    expect(deny.grants).toBe('none');
    expect(chips.slice(0, -1).every((c) => c.grants !== 'none')).toBe(true);
    expect(deny.index).toBe(SCOPE.segments.length);
  });

  it('highlights the hovered chip and its ancestors only', () => {
    const chips = chipStates(SCOPE, 1);
    expect(chips.map((c) => c.active)).toEqual([true, true, false, false, false, false]);
    expect(chips.map((c) => c.focused)).toEqual([false, true, false, false, false, false]);
  });

  it('grants the subtree for folder chips and the file for the last chip', () => {
    const chips = chipStates(SCOPE, null);
    expect(chips.slice(0, 4).every((c) => c.grants === 'folder_recursive')).toBe(true);
    expect(chips[4].grants).toBe('file');
    expect(chips[5].grants).toBe('none');
  });

  it('highlights nothing when no chip is hovered', () => {
    expect(chipStates(SCOPE, null).every((c) => !c.active)).toBe(true);
  });
});

describe('answers', () => {
  it('encodes a folder chip click as folder_recursive naming THAT chip’s prefix', () => {
    const chip = chipStates(SCOPE, null)[1];
    // The prefix is the answer: `dev\` promises `D:\dev`, not the file's folder.
    expect(JSON.parse(answerForChip(chip))).toEqual({ scope: 'folder_recursive', path: 'D:\\dev' });
  });

  it('encodes the file chip as file (y)', () => {
    const chip = chipStates(SCOPE, null)[4];
    expect(JSON.parse(answerForChip(chip))).toEqual({ scope: 'file' });
  });

  it('encodes DENY as the bare n token', () => {
    const deny = chipStates(SCOPE, null)[5];
    expect(answerForChip(deny)).toBe('n');
  });

  it('describes what the selection would allow', () => {
    const chips = chipStates(SCOPE, null);
    expect(scopeHint(chips[1])).toContain('D:\\dev');
    expect(scopeHint(chips[4])).toContain(SCOPE.requestedPath);
    // DENY says nothing: the button already reads DENY, and a resting hint
    // would only repeat it under the row.
    expect(scopeHint(chips[5])).toBe('');
  });
});

describe('picker ↔ server codec agreement', () => {
  // The picker stringify()s its own answers while the server decodes them with
  // decodePathScopeAnswer. Asserting each side against its own shape would let
  // a field rename break the real chain with both suites still green, so the
  // two are wired together HERE.
  it('a folder chip answer decodes to the same scope and prefix', () => {
    const chip = chipStates(SCOPE, null)[3];
    expect(decodePathScopeAnswer(answerForChip(chip))).toEqual({
      scope: 'folder_recursive',
      path: 'D:\\dev\\mycc-test\\.mycc'
    });
  });

  it('the file chip answer decodes to file', () => {
    const chip = chipStates(SCOPE, null)[4];
    expect(decodePathScopeAnswer(answerForChip(chip))).toEqual({ scope: 'file' });
  });

  it('DENY stays the bare token the server’s own shorthand handles', () => {
    const deny = chipStates(SCOPE, null)[5];
    expect(decodePathScopeAnswer(answerForChip(deny))).toBeUndefined();
  });
});

/**
 * What CardItem.vue draws in its query line: `card.query` for EVERY kind,
 * pathscope included. The chip row states the scopes; the query states the
 * request ("mycc wants to edit the file at …"), which no chip can say.
 *
 * Asserted against the SFC SOURCE, not a mirror of the template: a local
 * `return card.query` helper passes even when the template re-adds a
 * `v-if="kind !== 'pathscope'"` guard.
 */
const CARD_ITEM_SRC = readFileSync(resolve(__dirname, '../../web/src/components/CardItem.vue'), 'utf8');

describe('CardItem query line', () => {
  it('is drawn on a pathscope card — the request sentence is the title', () => {
    expect(CARD_ITEM_SRC).toMatch(/<div class="card-query">\{\{ card\.query \}\}<\/div>/);
    // The query line itself must never be kind-gated; only the DECISION line
    // moves below the chip row for pathscope cards.
    expect(CARD_ITEM_SRC).not.toMatch(/<div v-if="[^"]*card\.kind[^"]*" class="card-query">/);
  });

  it('right-aligns the DENY chip, which is the last chip of the row', () => {
    // The row's final chip carries the right push; DENY's trailing position is
    // what makes that rule land on the refusal instead of a grant segment.
    expect(CARD_ITEM_SRC).toMatch(/\.path-chip\.path-chip-deny\s*\{[^}]*margin-left:\s*auto/);
  });

  it('keeps the chip row a single unbroken strip at rest', () => {
    // A non-zero COLUMN gap would insert spacing between `D:\` and `dev\` and
    // break the hover chain into separate pills; only the row gap may be set.
    const row = /\.path-chips\s*\{([^}]*)\}/.exec(CARD_ITEM_SRC);
    expect(row).not.toBeNull();
    expect(row![1]).toMatch(/gap:\s*var\(--path-chip-row-gap\) 0\b/);
  });

  it('is drawn for every other card kind', () => {
    // The same unguarded `<div class="card-query">` serves every kind, so the
    // source assertion above covers choice/confirm/input/notice as well.
    expect((CARD_ITEM_SRC.match(/class="card-query"/g) ?? []).length).toBe(1);
  });
});

/**
 * The hover line under the chip row. It states the CONSEQUENCE of the pointed
 * chip (`scopeHint`), not its prefix — the prefix is already spelled by the
 * chips themselves, so repeating it makes the card say the same path twice.
 * It renders only while a chip is hovered: at rest the request sentence above
 * already names the path.
 */
describe('CardItem hover preview', () => {
  it('renders the derived hint, not a re-run of the chip logic', () => {
    // The hint is `picker.preview` (computed once per hover in path-scope.ts);
    // re-deriving it in the template would re-run chipStates on every render.
    expect(CARD_ITEM_SRC).toMatch(/<div class="path-preview"[^>]*>\{\{ picker\.preview \}\}<\/div>/);
    expect(CARD_ITEM_SRC).not.toMatch(/previewLabel\(\)/);
  });

  it('reserves the preview line so hovering never adds a row', () => {
    // At rest the line exists (empty) and keeps one line's height; a
    // `v-if` on it would reflow the whole card on every hover. The line
    // must NOT be clamped (no max-height/overflow): on a narrow screen a
    // long path hint wraps, and clipping it there drops the tail.
    const block = /\.path-preview\s*\{([^}]*)\}/.exec(CARD_ITEM_SRC);
    expect(block).not.toBeNull();
    expect(block![1]).toMatch(/min-height:\s*1\.5em/);
    expect(block![1]).not.toMatch(/max-height/);
    expect(block![1]).not.toMatch(/overflow:\s*hidden/);
  });
});

/**
 * Hover must not resize the card. The chip band reserves a FIXED height (one
 * source: the `--path-chip-line` arithmetic in `.path-chip-box`), clips what
 * wraps past it, and no hover/focus state may change a chip's box (weight,
 * padding or border width) — all three are what caused the pointer moving
 * across chip rows to reflow the content below the card.
 */
describe('CardItem path picker height stability', () => {
  it('caps the chip box height at the two reserved rows from the shared line variable', () => {
    const block = /\.path-chip-box\s*\{([^}]*)\}/.exec(CARD_ITEM_SRC);
    expect(block).not.toBeNull();
    expect(block![1]).toMatch(/--path-chip-line:\s*calc\(14px \* 1\.5 \+ 4px \+ 2px\)/);
    // max-height (not a fixed height): a short path's unused second row
    // collapses, a deep path still clips at the cap.
    expect(block![1]).toMatch(/max-height:\s*calc\(2 \* var\(--path-chip-line\) \+ var\(--path-chip-row-gap\)\)/);
    expect(block![1]).not.toMatch(/^\s*height:/m);
    // The clip/scroll boundary lives on the box, not on the chip row.
    expect(block![1]).toMatch(/overflow:\s*auto/);
    expect(block![1]).toMatch(/contain:\s*layout paint/);
  });

  it('keeps the chip row gap sourced from the box variable', () => {
    const row = /\.path-chips\s*\{([^}]*)\}/.exec(CARD_ITEM_SRC);
    expect(row).not.toBeNull();
    expect(row![1]).toMatch(/gap:\s*var\(--path-chip-row-gap\) 0\b/);
  });

  it('declares the chip line-height the fixed height is computed from', () => {
    const chip = /\.path-chip\s*\{([^}]*)\}/.exec(CARD_ITEM_SRC);
    expect(chip).not.toBeNull();
    expect(chip![1]).toMatch(/line-height:\s*1\.5/);
    expect(chip![1]).toMatch(/font-weight:\s*400/);
    expect(chip![1]).toMatch(/padding:\s*2px 1px/);
    expect(chip![1]).toMatch(/border-bottom:\s*2px solid transparent/);
  });

  it('changes no size-affecting property on the focused chip', () => {
    const focused = /\.path-chip\.path-chip-focused\s*\{([^}]*)\}/.exec(CARD_ITEM_SRC);
    expect(focused).not.toBeNull();
    expect(focused![1]).not.toMatch(/font-weight/);
    expect(focused![1]).not.toMatch(/padding/);
    expect(focused![1]).not.toMatch(/border(?:-width)?\s*:/);
  });

  it('clips every chip label to one ellipsised line so a long segment cannot widen the card', () => {
    const chip = /\.path-chip\s*\{([^}]*)\}/.exec(CARD_ITEM_SRC);
    expect(chip).not.toBeNull();
    expect(chip![1]).toMatch(/max-width:\s*100%/);
    expect(chip![1]).toMatch(/white-space:\s*nowrap/);
    expect(chip![1]).toMatch(/overflow:\s*hidden/);
    expect(chip![1]).toMatch(/text-overflow:\s*ellipsis/);
  });

  it('skips layout/paint for chips scrolled out of a collapsed deep row', () => {
    const deep = /\.path-chips\.is-deep\s*\{([^}]*)\}/.exec(CARD_ITEM_SRC);
    expect(deep).not.toBeNull();
    expect(deep![1]).toMatch(/content-visibility:\s*auto/);
  });
});

describe('pathScopeOf', () => {
  it('exposes the payload only on a pathscope card', () => {
    const card = { cardId: 'c1', query: 'q', kind: 'pathscope', pathscope: SCOPE } as CardPayload;
    expect(pathScopeOf(card)).toBe(SCOPE);
    const other = { cardId: 'c2', query: 'q', kind: 'choice' } as CardPayload;
    expect(pathScopeOf(other)).toBeUndefined();
  });
});

// ── Long-list rendering: compactChips ──
//
// A path deep enough to wrap far past the reserved chip rows is collapsed to
// head + `…` + tail, so the browser lays out a bounded number of buttons no
// matter how many segments the server sent. Identity below the threshold keeps
// the ordinary card one-chip-per-segment.
const DEEP: PathScopePayload = {
  requestedPath: 'D:\\a\\b\\c\\d\\e\\f\\g\\h\\i\\j\\k\\l\\m\\n\\o\\p\\q\\r\\s\\t\\u\\v\\w\\x\\y\\z\\file.txt',
  tool: 'edit_file',
  segments: 'abcdefghijklmnopqrstuvwxyz'.split('').map((ch) => ({ label: `${ch}\\`, prefix: `D:\\${ch}` }))
};

describe('compactChips', () => {
  it('is the identity for a path at or below the threshold', () => {
    const chips = chipStates(SCOPE, null);
    expect(chips.length).toBeLessThanOrEqual(PICKER_DEEP_THRESHOLD);
    expect(compactChips(chips)).toBe(chips);
  });

  it('bounds a deep path to head + ellipsis + tail + DENY', () => {
    const full = chipStates(DEEP, null);
    expect(full.length).toBeGreaterThan(PICKER_DEEP_THRESHOLD);
    const compact = compactChips(full);
    expect(compact.length).toBe(PICKER_HEAD + 1 + 3);
    expect(compact.length).toBeLessThan(full.length);
  });

  it('keeps the drive, the collapsing chip and the requested item', () => {
    const compact = compactChips(chipStates(DEEP, null));
    expect(compact[0].label).toBe('a\\');
    expect(compact[2].collapsed).toBe(true);
    expect(compact[2].label).toMatch(/^… \d+ …$/);
    // The requested file and its parent stay reachable, so `y` / `yy` on the
    // tail still answer exactly what they answered on the full row.
    expect(compact[compact.length - 3].grants).toBe('folder_recursive');
    expect(compact[compact.length - 2].grants).toBe('file');
    expect(compact[compact.length - 2].label).toBe('z\\');
    expect(compact[compact.length - 1].label).toBe('DENY');
  });

  it('keys every chip uniquely and resolves a click to a real chip', () => {
    // Two separate contracts: the v-for KEY is unique (`chip.key`), while a
    // click resolves by `index` — and the `…` deliberately carries the tail
    // chip's index, so `pickChip`'s exact-index lookup lands on the real chip
    // and the template's `collapsed` guard keeps the dead entry unclickable.
    const compact = compactChips(chipStates(DEEP, 3));
    const keys = compact.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
    const ellipsis = compact.find((c) => c.collapsed);
    expect(ellipsis?.key).toBe('collapsed');
    expect(ellipsis?.grants).toBe('none');
    const firstTail = compact.filter((c) => !c.collapsed).find((c) => c.index === ellipsis!.index);
    expect(firstTail?.label).toBe('y\\');
    expect(firstTail?.grants).toBe('folder_recursive');
  });

  it('keeps the hover chain highlighted through the collapse', () => {
    // Hovering the requested file still lights the head and the tail chips.
    const compact = compactChips(chipStates(DEEP, DEEP.segments.length - 1));
    expect(compact[0].active).toBe(true);
    expect(compact[compact.length - 2].focused).toBe(true);
  });
});

describe('usePickerView', () => {
  it('derives chips and the preview once per hover index', () => {
    const hover = ref<number | null>(null);
    const view = usePickerView(SCOPE, computed(() => hover.value));
    expect(view.value.preview).toBe('');
    hover.value = 1;
    expect(view.value.chips.find((c) => c.focused)?.label).toBe('dev\\');
    expect(view.value.preview).toBe(scopeHint(chipStates(SCOPE, 1)[1]));
    hover.value = SCOPE.segments.length;
    expect(view.value.preview).toBe('');
  });

  it('is empty for a card without a pathscope payload', () => {
    const view = usePickerView(undefined, computed(() => null));
    expect(view.value).toEqual({ chips: [], preview: '', deep: false });
  });
});
