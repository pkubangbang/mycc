/**
 * Tests for end-keyword.ts — the END-KEYWORD contract.
 *
 * The grammar has four load-bearing rules, each locked here:
 *   1. `#` + identifier, and ONLY a registered name counts.
 *   2. The keyword declares something only as the LAST non-whitespace content.
 *   3. One keyword per message — the closing one wins.
 *   4. Stripping is display-only and removes every registered occurrence.
 */
import { describe, it, expect } from 'vite-plus/test';
import { parseEndKeyword, stripEndKeywords, END_KEYWORDS } from '../../utils/end-keyword.js';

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

describe('stripEndKeywords — display-only removal', () => {
  it('removes the closing keyword and its trailing space', () => {
    expect(stripEndKeywords('Done. #requestContinuation')).toBe('Done.');
  });

  it('removes every registered occurrence, including mid-body ones', () => {
    expect(stripEndKeywords('a #requestContinuation b #requestContinuation')).toBe('a  b');
  });

  it('leaves the line ending intact and drops stray trailing spaces', () => {
    expect(stripEndKeywords('line one #requestContinuation\nline two')).toBe('line one\nline two');
  });

  it('leaves unregistered tokens untouched', () => {
    expect(stripEndKeywords('#hashtag and #!/bin/bash stay')).toBe('#hashtag and #!/bin/bash stay');
  });

  it('leaves text without a hash untouched (fast path)', () => {
    const text = 'plain text\nwith lines';
    expect(stripEndKeywords(text)).toBe(text);
  });

  it('strips a body that is only the keyword', () => {
    expect(stripEndKeywords('#requestContinuation')).toBe('');
  });
});
