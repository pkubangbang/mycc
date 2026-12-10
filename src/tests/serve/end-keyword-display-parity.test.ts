import { describe, it, expect } from 'vite-plus/test';
import { projectDisplayRecord } from '../../serve/serve-history.js';
import { closingEndKeyword, bodyWithoutEndKeyword } from '../../web/src/submitted-text.js';
import type { TranscriptRecord } from '../../loop/triologue/transcript.js';

/**
 * end-keyword-display-parity.test.ts — ONE display rule, every surface.
 *
 * The projection emits nothing but the model's text: no `endKeyword`, no `body`,
 * no rewriting. The WebUI decides at render time whether a row CLOSES with a
 * registered keyword (draw a capsule) and what body to draw (that text minus the
 * one closing token). Because the decision lives in the client copy of the
 * closing rule (src/web/src/submitted-text.ts), this file pins the pair
 * (projection, render rule) together:
 *
 *   - a marked row's drawn body is `bodyWithoutEndKeyword(content)`, i.e. the
 *     token appears EXACTLY once (in the capsule, not also in the prose);
 *   - a row that only QUOTES the keyword keeps it verbatim and draws no capsule;
 *   - a USER row keeps the token (it is their text) and, by the component's
 *     guard, draws no capsule;
 *   - a CARD row's content is never drawn (CardItem renders `card.query`).
 *
 * Kept at the projection + rule level deliberately: mounting the Vue component
 * would duplicate the `endKeyword` computed instead of asserting its inputs.
 */

function assistantRecord(content: string): TranscriptRecord {
  return { role: 'assistant', content, kind: 'new', timestamp: 1 } as unknown as TranscriptRecord;
}

function userRecord(content: string): TranscriptRecord {
  return {
    role: 'user',
    content,
    kind: 'new',
    timestamp: 1,
    user_origin: true
  } as unknown as TranscriptRecord;
}

const DECLARED = 'Still working on it. #requestContinuation';
const QUOTED = 'The gate reads #requestContinuation only at the end, so this is prose.';

describe('assistant rows', () => {
  it('carry the text verbatim — the client decides what to draw', () => {
    const row = projectDisplayRecord(assistantRecord(DECLARED));

    expect(row).not.toBeNull();
    expect(row!.content).toBe(DECLARED);
    expect('endKeyword' in row!).toBe(false);
    expect('body' in row!).toBe(false);
    // What the renderer then does with it.
    expect(closingEndKeyword(row!.content)).toBe('requestContinuation');
    expect(bodyWithoutEndKeyword(row!.content)).toBe('Still working on it.');
  });

  it('draw exactly once: body + capsule never repeat the token', () => {
    const row = projectDisplayRecord(assistantRecord(DECLARED))!;
    const drawn = `${bodyWithoutEndKeyword(row.content)} #${closingEndKeyword(row.content)}`;
    const occurrences = drawn.split('requestContinuation').length - 1;
    expect(occurrences).toBe(1);
  });

  it('keep a mid-prose keyword and draw no capsule for it', () => {
    const row = projectDisplayRecord(assistantRecord(QUOTED))!;

    expect(row.content).toBe(QUOTED);
    expect(closingEndKeyword(row.content)).toBeNull();
    expect(bodyWithoutEndKeyword(row.content)).toBe(QUOTED);
  });

  it('mark a CRLF-terminated closing keyword for the capsule', () => {
    const text = 'Still working on it. #requestContinuation\r\n';
    const row = projectDisplayRecord(assistantRecord(text))!;

    expect(row.content).toBe(text);
    expect(closingEndKeyword(row.content)).toBe('requestContinuation');
    expect(bodyWithoutEndKeyword(row.content)).toBe('Still working on it.');
  });
});

describe('user rows', () => {
  it('keep their own token verbatim and stay unmarked', () => {
    const row = projectDisplayRecord(userRecord(DECLARED));

    expect(row).not.toBeNull();
    expect(row!.content).toBe(DECLARED);
    expect('endKeyword' in row!).toBe(false);
    // The component guards on `isUser`, so the capsule is never drawn for these
    // rows even though the text closes with the keyword.
    expect(row!.type).toBe('user');
  });
});

describe('card rows', () => {
  it('carry only the card contract — no display marker, content never drawn', () => {
    const record = {
      kind: 'note',
      note: {
        level: 'info',
        tool: 'question',
        text: 'Pick one #requestContinuation',
        at: '10:00:00',
        card: { type: 'card', cardId: 'c1', query: 'Pick one', kind: 'question', options: [] }
      },
      timestamp: 1
    } as unknown as TranscriptRecord;

    const row = projectDisplayRecord(record)!;

    expect(row.type).toBe('card');
    expect('endKeyword' in row).toBe(false);
    expect('body' in row).toBe(false);
  });
});
