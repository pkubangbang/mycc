/**
 * Tests for tail-slug.ts — the TAILSLUG contract.
 *
 * The grammar has four load-bearing rules, each locked here:
 *   1. `#` + identifier, and ONLY a registered name counts.
 *   2. The tailslug declares something only as the LAST non-whitespace content.
 *   3. One tailslug per message — the closing one wins.
 *   4. Only the CLOSING occurrence is display machinery; non-closing occurrences
 *      are ordinary prose and survive every projection verbatim.
 */
import { describe, it, expect } from 'vite-plus/test';
import { parseTailSlug, splitTailSlug, END_TAIL_SLUGS } from '../../utils/tail-slug.js';

describe('END_TAIL_SLUGS registry', () => {
  it('registers requestContinuation', () => {
    expect(END_TAIL_SLUGS.requestContinuation).toBe(true);
  });

  it('registers requestConclusion and requestPriority', () => {
    expect(END_TAIL_SLUGS.requestConclusion).toBe(true);
    expect(END_TAIL_SLUGS.requestPriority).toBe(true);
  });
});

describe('parseTailSlug — requestPriority', () => {
  it('detects a closing #requestPriority', () => {
    expect(parseTailSlug('Audit my list. #requestPriority').name).toBe('requestPriority');
    expect(parseTailSlug('Done #requestPriority\r\n \u00a0').name).toBe('requestPriority');
  });

  it('rejects a non-closing or punctuation-tailed #requestPriority', () => {
    expect(parseTailSlug('#requestPriority.').name).toBeUndefined();
    expect(parseTailSlug('mid #requestPriority body').name).toBeUndefined();
    expect(parseTailSlug('foo#requestPriority').name).toBeUndefined();
  });

  it('splits the closing #requestPriority from the body', () => {
    expect(splitTailSlug('List looks stale. #requestPriority')).toEqual({
      name: 'requestPriority',
      body: 'List looks stale.'
    });
  });
});

describe('parseTailSlug — closing position', () => {
  it('detects the tailslug as the last token', () => {
    expect(parseTailSlug('Work remains. #requestContinuation').name).toBe('requestContinuation');
  });

  it('tolerates trailing whitespace and newlines', () => {
    expect(parseTailSlug('Work remains. #requestContinuation   \n\n').name).toBe('requestContinuation');
  });

  it('detects the tailslug as the whole body', () => {
    expect(parseTailSlug('#requestContinuation').name).toBe('requestContinuation');
  });

  it('rejects a tailslug followed by punctuation', () => {
    expect(parseTailSlug('Done #requestContinuation.').name).toBeUndefined();
    expect(parseTailSlug('#requestContinuation)').name).toBeUndefined();
  });

  it('rejects a tailslug that is followed by another sentence', () => {
    expect(parseTailSlug('#requestContinuation because tests fail').name).toBeUndefined();
  });

  it('rejects a tailslug in the middle of the body', () => {
    expect(parseTailSlug('mid #requestContinuation body').name).toBeUndefined();
  });

  it('takes the LAST occurrence when the tailslug appears twice', () => {
    expect(parseTailSlug('#requestContinuation and more text #requestContinuation').name).toBe(
      'requestContinuation'
    );
  });

  it('rejects unregistered names', () => {
    expect(parseTailSlug('done #hashtag').name).toBeUndefined();
    expect(parseTailSlug('#!/bin/bash').name).toBeUndefined();
    expect(parseTailSlug('see #123 and #issue-42').name).toBeUndefined();
  });

  it('is case-sensitive', () => {
    expect(parseTailSlug('#RequestContinuation').name).toBeUndefined();
    expect(parseTailSlug('#REQUESTCONTINUATION').name).toBeUndefined();
  });

  it('does not match inside a word', () => {
    expect(parseTailSlug('foo#requestContinuation').name).toBeUndefined();
  });

  it('rejects ordinary prose without a hash', () => {
    expect(parseTailSlug('I am finished.').name).toBeUndefined();
    expect(parseTailSlug('').name).toBeUndefined();
  });
});

describe('splitTailSlug — the display split', () => {
  it('separates the closing tailslug from the body it closes', () => {
    expect(splitTailSlug('Still working. #requestContinuation')).toEqual({
      name: 'requestContinuation',
      body: 'Still working.'
    });
  });

  it('returns the text untouched when it does not close with a tailslug', () => {
    const quoted = 'Teach it as "#requestContinuation" at the end of a message.';
    expect(splitTailSlug(quoted)).toEqual({ body: quoted });
  });

  it('keeps a NON-closing occurrence inside the body verbatim', () => {
    // The reported defect: a quoted tailslug mid-prose was being deleted.
    const body = 'The gate reads #requestContinuation only at the end. #requestContinuation';
    expect(splitTailSlug(body)).toEqual({
      name: 'requestContinuation',
      body: 'The gate reads #requestContinuation only at the end.'
    });
  });

  it('yields an empty body when the message is only the tailslug', () => {
    expect(splitTailSlug('#requestContinuation')).toEqual({ name: 'requestContinuation', body: '' });
  });
});

describe('CLOSING tail — every whitespace shape a real producer emits', () => {
  /**
   * The tail class is `\s*` and MUST stay that wide. A narrower class is a
   * SILENT miss: the tailslug is not detected, the STOP gate does not arm and the
   * WebUI draws no capsule, with nothing anywhere to report it. Each row below
   * was rejected by the previous `[ \t]*\n*[ \t]*` tail.
   */
  const TAILS: ReadonlyArray<readonly [string, string]> = [
    ['CRLF', '\r\n'],
    ['bare CR', '\r'],
    ['space-only trailing line', ' \n \n'],
    ['NO-BREAK SPACE', '\u00a0'],
    ['IDEOGRAPHIC SPACE', '\u3000'],
    ['form feed', '\f']
  ];

  for (const [label, tail] of TAILS) {
    it(`closes through ${label} (${JSON.stringify(tail)})`, () => {
      const text = `Still working. #requestContinuation${tail}`;
      expect(parseTailSlug(text).name).toBe('requestContinuation');
      expect(splitTailSlug(text)).toEqual({ name: 'requestContinuation', body: 'Still working.' });
    });
  }

  it('closes through a mixed tail of every shape at once', () => {
    expect(parseTailSlug('Done #requestContinuation\r\n \u00a0\u3000\f\n').name).toBe('requestContinuation');
  });

  it('still refuses a tail that carries real content', () => {
    // The widened tail must not swallow punctuation or prose after the tailslug.
    expect(parseTailSlug('Done #requestContinuation.').name).toBeUndefined();
    expect(parseTailSlug('Done #requestContinuation。').name).toBeUndefined();
    expect(parseTailSlug('Done #requestContinuation and more').name).toBeUndefined();
  });
});

describe('splitTailSlug().body — the closing-only removal it still provides', () => {
  it('removes the closing tailslug and its trailing space', () => {
    expect(splitTailSlug('Done. #requestContinuation').body).toBe('Done.');
  });

  it('removes ONLY the closing occurrence, never a mid-body one', () => {
    expect(splitTailSlug('Use #requestContinuation when unfinished. #requestContinuation').body).toBe(
      'Use #requestContinuation when unfinished.'
    );
    expect(splitTailSlug('a #requestContinuation b').body).toBe('a #requestContinuation b');
  });

  it('leaves the line ending intact and drops stray trailing whitespace', () => {
    expect(splitTailSlug('line one\nline two #requestContinuation\n').body).toBe('line one\nline two');
  });

  it('leaves unregistered tokens untouched', () => {
    expect(splitTailSlug('#hashtag and #!/bin/bash stay').body).toBe('#hashtag and #!/bin/bash stay');
  });

  it('leaves text without a hash untouched (fast path)', () => {
    const text = 'plain text\nwith lines';
    expect(splitTailSlug(text).body).toBe(text);
  });

  it('yields an empty body when the message is only the tailslug', () => {
    expect(splitTailSlug('#requestContinuation').body).toBe('');
  });
});
