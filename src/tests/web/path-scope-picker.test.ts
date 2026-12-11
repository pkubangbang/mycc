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
 *  - a typed path answers `custom` with that path.
 */
import { describe, it, expect } from 'vite-plus/test';
import type { CardPayload, PathScopePayload } from '../../web/src/types';
import { answerForChip, answerForTypedPath, chipStates, pathScopeOf, previewPath, scopeHint } from '../../web/src/path-scope';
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

describe('previewPath', () => {
  it('previews the hovered prefix, not the full requested path', () => {
    expect(previewPath(SCOPE, 1)).toBe('D:\\dev');
    expect(previewPath(SCOPE, 3)).toBe('D:\\dev\\mycc-test\\.mycc');
  });

  it('falls back to the full requested path when nothing is hovered', () => {
    expect(previewPath(SCOPE, null)).toBe(SCOPE.requestedPath);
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

  it('encodes a typed path as custom, keeping it verbatim', () => {
    // `path.resolve` on the server normalises separators; trimming them here
    // would turn a drive root (`D:\`) into the drive-relative `D:`.
    expect(JSON.parse(answerForTypedPath('D:\\dev\\other'))).toEqual({ scope: 'custom', path: 'D:\\dev\\other' });
    expect(JSON.parse(answerForTypedPath('D:\\'))).toEqual({ scope: 'custom', path: 'D:\\' });
  });

  it('describes what the selection would allow', () => {
    const chips = chipStates(SCOPE, null);
    expect(scopeHint(chips[1])).toContain('D:\\dev');
    expect(scopeHint(chips[4])).toContain(SCOPE.requestedPath);
    expect(scopeHint(chips[5])).toContain('拒绝');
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

  it('a typed path decodes to a custom answer with that path', () => {
    expect(decodePathScopeAnswer(answerForTypedPath('D:\\dev\\other'))).toEqual({
      scope: 'custom',
      path: 'D:\\dev\\other'
    });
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
