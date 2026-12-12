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
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CardPayload, PathScopePayload } from '../../web/src/types';
import { answerForChip, chipStates, pathScopeOf, scopeHint } from '../../web/src/path-scope';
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
    expect(CARD_ITEM_SRC).not.toMatch(/v-if="[^"]*card\.kind[^"]*pathscope/);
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
    expect(row![1]).toMatch(/gap:\s*6px 0\b/);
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
  it('labels the hovered chip with its scope hint, not its prefix', () => {
    const fn = /function previewLabel\(\)[^}]*\}/.exec(CARD_ITEM_SRC);
    expect(fn).not.toBeNull();
    expect(fn![0]).toMatch(/scopeHint\(/);
    expect(fn![0]).toMatch(/hoverIndex\.value === null/);
  });

  it('renders nothing when no chip is hovered', () => {
    expect(CARD_ITEM_SRC).toMatch(/<div v-if="previewLabel\(\)" class="path-preview">/);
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
