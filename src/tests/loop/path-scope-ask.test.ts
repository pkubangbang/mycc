/**
 * path-scope-ask.test.ts - the external-path permission ask's wire contract
 *
 * The ask travels as one answer STRING on every surface (terminal LineEditor,
 * auto mode's onEsc, the webui card's card-response). These tests pin:
 *  - the chip decomposition of a Windows path (root chip, cumulative prefixes,
 *    the last chip standing for the file itself);
 *  - that a chip click / typed path encodes to a document the server decodes
 *    back to the same scope, so the picker and the tool agree;
 *  - that anything that is NOT a path-scope answer (a bare `n`, an abandoned
 *    card's sentence, malformed JSON) decodes to undefined, the server-side
 *    rule that keeps "nobody answered" from reading as consent.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  actionForTool,
  buildPathScopeAsk,
  decodePathScopeAnswer,
  encodePathScopeAnswer,
  pathScopeQuestion,
  splitPathSegments
} from '../../loop/path-scope-ask.js';

describe('splitPathSegments', () => {
  it('splits a Windows path into a root chip plus cumulative segments', () => {
    const segments = splitPathSegments('D:\\dev\\mycc-test\\.mycc\\.env', '\\');
    expect(segments.map((s) => s.label)).toEqual(['D:\\', 'dev\\', 'mycc-test\\', '.mycc\\', '.env']);
    expect(segments.map((s) => s.prefix)).toEqual([
      'D:\\',
      'D:\\dev',
      'D:\\dev\\mycc-test',
      'D:\\dev\\mycc-test\\.mycc',
      'D:\\dev\\mycc-test\\.mycc\\.env'
    ]);
    // Only the LAST chip is the file; every earlier chip is a folder subtree.
    expect(segments.filter((s) => s.terminal)).toHaveLength(1);
    expect(segments[segments.length - 1].terminal).toBe(true);
  });

  it('splits a POSIX path with the leading slash as the root chip', () => {
    const segments = splitPathSegments('/home/u/notes.md', '/');
    expect(segments.map((s) => s.label)).toEqual(['/', 'home/', 'u/', 'notes.md']);
    expect(segments[1].prefix).toBe('/home');
    expect(segments[segments.length - 1].prefix).toBe('/home/u/notes.md');
  });

  it('keeps a UNC root as one chip', () => {
    const segments = splitPathSegments('\\\\server\\share\\a\\b.txt', '\\');
    expect(segments[0].label).toBe('\\\\server\\share\\');
    expect(segments.map((s) => s.label)).toEqual(['\\\\server\\share\\', 'a\\', 'b.txt']);
  });

  it('returns no segments for an empty path', () => {
    expect(splitPathSegments('')).toEqual([]);
  });
});

describe('buildPathScopeAsk', () => {
  it('carries the requested path, the tool and the segments', () => {
    const ask = buildPathScopeAsk('edit_file', 'D:\\dev\\x\\.env', '\\');
    expect(ask).toBeDefined();
    expect(ask!.requestedPath).toBe('D:\\dev\\x\\.env');
    expect(ask!.tool).toBe('edit_file');
    expect(ask!.segments.length).toBe(4);
  });

  it('is undefined for an empty path (a card with no chips cannot be rendered)', () => {
    expect(buildPathScopeAsk('read_file', '')).toBeUndefined();
  });
});

describe('path-scope answer encoding', () => {
  it('round-trips a chip click (folder subtree)', () => {
    const encoded = encodePathScopeAnswer({ scope: 'folder_recursive' });
    expect(decodePathScopeAnswer(encoded)).toEqual({ scope: 'folder_recursive' });
  });

  it('round-trips the file-only chip', () => {
    const encoded = encodePathScopeAnswer({ scope: 'file' });
    expect(decodePathScopeAnswer(encoded)).toEqual({ scope: 'file' });
  });

  it('round-trips a typed path and trims it', () => {
    const encoded = encodePathScopeAnswer({ scope: 'custom', path: '  D:\\dev\\other  ' });
    expect(decodePathScopeAnswer(encoded)).toEqual({ scope: 'custom', path: 'D:\\dev\\other' });
  });

  it('rejects a custom answer with no path', () => {
    expect(decodePathScopeAnswer('{"scope":"custom"}')).toBeUndefined();
    expect(decodePathScopeAnswer('{"scope":"custom","path":"   "}')).toBeUndefined();
  });

  it('leaves shorthand tokens and the abandoned-card sentence undecoded', () => {
    // These are the SERVER's shorthand inputs, not documents — decoding must
    // not claim them, so requestExternalPathAccess keeps its own parser.
    expect(decodePathScopeAnswer('y')).toBeUndefined();
    expect(decodePathScopeAnswer('yy')).toBeUndefined();
    expect(decodePathScopeAnswer('n')).toBeUndefined();
    expect(decodePathScopeAnswer('The user is not present and cannot answer.')).toBeUndefined();
    expect(decodePathScopeAnswer('{not json')).toBeUndefined();
  });

  it('rejects an unknown scope', () => {
    expect(decodePathScopeAnswer('{"scope":"everything"}')).toBeUndefined();
  });
});

describe('prompt copy', () => {
  it('names the action for each tool', () => {
    expect(actionForTool('write_file')).toBe('write');
    expect(actionForTool('edit_file')).toBe('edit');
    expect(actionForTool('read_file')).toBe('read');
  });

  it('quotes the requested path in the sentence', () => {
    const q = pathScopeQuestion('edit', 'D:\\dev\\mycc-test\\.mycc\\.env');
    expect(q).toContain('edit');
    expect(q).toContain('"D:\\dev\\mycc-test\\.mycc\\.env"');
  });
});
