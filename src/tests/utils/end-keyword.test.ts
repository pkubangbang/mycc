/**
 * Tests for end-keyword.ts — the END-KEYWORD contract.
 *
 * The grammar has four load-bearing rules, each locked here:
 *   1. `#` + identifier, and ONLY a registered name counts.
 *   2. The keyword declares something only as the LAST non-whitespace content.
 *   3. One keyword per message — the closing one wins.
 *   4. Only the CLOSING occurrence is display machinery; non-closing occurrences
 *      are ordinary prose and survive every projection verbatim.
 */
import { describe, it, expect } from 'vite-plus/test';
import { parseEndKeyword, splitEndKeyword, END_KEYWORDS } from '../../utils/end-keyword.js';

describe('END_KEYWORDS registry', () => {
  it('registers requestContinuation', () => {
    expect(END_KEYWORDS.requestContinuation).toBe(true);
  });
});

describe('parseEndKeyword — closing position', () => {
  it('detects the keyword as the last token', () => {
    expect(parseEndKeyword('Work remains. #requestContinuation').name).toBe('requestContinuation');
  });

  it('tolerates trailing whitespace and newlines', () => {
    expect(parseEndKeyword('Work remains. #requestContinuation   \n\n').name).toBe('requestContinuation');
  });

  it('detects the keyword as the whole body', () => {
    expect(parseEndKeyword('#requestContinuation').name).toBe('requestContinuation');
  });

  it('rejects a keyword followed by punctuation', () => {
    expect(parseEndKeyword('Done #requestContinuation.').name).toBeUndefined();
    expect(parseEndKeyword('#requestContinuation)').name).toBeUndefined();
  });

  it('rejects a keyword that is followed by another sentence', () => {
    expect(parseEndKeyword('#requestContinuation because tests fail').name).toBeUndefined();
  });

  it('rejects a keyword in the middle of the body', () => {
    expect(parseEndKeyword('mid #requestContinuation body').name).toBeUndefined();
  });

  it('takes the LAST occurrence when the keyword appears twice', () => {
    expect(parseEndKeyword('#requestContinuation and more text #requestContinuation').name).toBe(
      'requestContinuation'
    );
  });

  it('rejects unregistered names', () => {
    expect(parseEndKeyword('done #hashtag').name).toBeUndefined();
    expect(parseEndKeyword('#!/bin/bash').name).toBeUndefined();
    expect(parseEndKeyword('see #123 and #issue-42').name).toBeUndefined();
  });

  it('is case-sensitive', () => {
    expect(parseEndKeyword('#RequestContinuation').name).toBeUndefined();
    expect(parseEndKeyword('#REQUESTCONTINUATION').name).toBeUndefined();
  });

  it('does not match inside a word', () => {
    expect(parseEndKeyword('foo#requestContinuation').name).toBeUndefined();
  });

  it('rejects ordinary prose without a hash', () => {
    expect(parseEndKeyword('I am finished.').name).toBeUndefined();
    expect(parseEndKeyword('').name).toBeUndefined();
  });
});

describe('splitEndKeyword — the display split', () => {
  it('separates the closing keyword from the body it closes', () => {
    expect(splitEndKeyword('Still working. #requestContinuation')).toEqual({
      name: 'requestContinuation',
      body: 'Still working.'
    });
  });

  it('returns the text untouched when it does not close with a keyword', () => {
    const quoted = 'Teach it as "#requestContinuation" at the end of a message.';
    expect(splitEndKeyword(quoted)).toEqual({ body: quoted });
  });

  it('keeps a NON-closing occurrence inside the body verbatim', () => {
    // The reported defect: a quoted keyword mid-prose was being deleted.
    const body = 'The gate reads #requestContinuation only at the end. #requestContinuation';
    expect(splitEndKeyword(body)).toEqual({
      name: 'requestContinuation',
      body: 'The gate reads #requestContinuation only at the end.'
    });
  });

  it('yields an empty body when the message is only the keyword', () => {
    expect(splitEndKeyword('#requestContinuation')).toEqual({ name: 'requestContinuation', body: '' });
  });
});

describe('CLOSING tail — every whitespace shape a real producer emits', () => {
  /**
   * The tail class is `\s*` and MUST stay that wide. A narrower class is a
   * SILENT miss: the keyword is not detected, the STOP gate does not arm and the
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
      expect(parseEndKeyword(text).name).toBe('requestContinuation');
      expect(splitEndKeyword(text)).toEqual({ name: 'requestContinuation', body: 'Still working.' });
    });
  }

  it('closes through a mixed tail of every shape at once', () => {
    expect(parseEndKeyword('Done #requestContinuation\r\n \u00a0\u3000\f\n').name).toBe('requestContinuation');
  });

  it('still refuses a tail that carries real content', () => {
    // The widened tail must not swallow punctuation or prose after the keyword.
    expect(parseEndKeyword('Done #requestContinuation.').name).toBeUndefined();
    expect(parseEndKeyword('Done #requestContinuation。').name).toBeUndefined();
    expect(parseEndKeyword('Done #requestContinuation and more').name).toBeUndefined();
  });
});

describe('splitEndKeyword().body — the closing-only removal it still provides', () => {
  it('removes the closing keyword and its trailing space', () => {
    expect(splitEndKeyword('Done. #requestContinuation').body).toBe('Done.');
  });

  it('removes ONLY the closing occurrence, never a mid-body one', () => {
    expect(splitEndKeyword('Use #requestContinuation when unfinished. #requestContinuation').body).toBe(
      'Use #requestContinuation when unfinished.'
    );
    expect(splitEndKeyword('a #requestContinuation b').body).toBe('a #requestContinuation b');
  });

  it('leaves the line ending intact and drops stray trailing whitespace', () => {
    expect(splitEndKeyword('line one\nline two #requestContinuation\n').body).toBe('line one\nline two');
  });

  it('leaves unregistered tokens untouched', () => {
    expect(splitEndKeyword('#hashtag and #!/bin/bash stay').body).toBe('#hashtag and #!/bin/bash stay');
  });

  it('leaves text without a hash untouched (fast path)', () => {
    const text = 'plain text\nwith lines';
    expect(splitEndKeyword(text).body).toBe(text);
  });

  it('yields an empty body when the message is only the keyword', () => {
    expect(splitEndKeyword('#requestContinuation').body).toBe('');
  });
});
