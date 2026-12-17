/**
 * segment-archive-helpers.test.ts — the three private helpers of the archiver,
 * tested directly.
 *
 * Every one of them was reached only transitively, and each has a failure mode
 * that a transitive test cannot see:
 *
 *   - `clipMiddle` charges an ellipsis, so an uncharged budget makes the
 *     assembled evidence exceed the consumer's cap and lose the head or tail it
 *     deliberately keeps. It also trims a surrogate pair.
 *   - `firstUserLine` must skip BOTH the summary head and injected `[CATEGORY]`
 *     notes, or every chapter after the first is titled after the archive that
 *     preceded it.
 *   - `summaryHeadLength` is structural: a real user message quoting the summary
 *     prefix must NOT be mistaken for an installed triple.
 */

import { describe, it, expect } from 'vite-plus/test';
import { clipMiddle, firstUserLine, skippedHeadRows, summaryHeadLength } from '../../loop/triologue/segment-archive.js';
import type { Message, ToolCall } from '../../types.js';

/** The triple the archiver installs; `summaryHeadLength` must recognise it. */
function summaryTriple(head = '[Conversation compressed. Transcript: t]'): Message[] {
  return [
    { role: 'user', content: head },
    {
      role: 'assistant',
      content: 'noted',
      // `summaryHeadLength` identifies the installed triple by the brief CALL ID
      // shared between this row and the tool result below, so the id is part of the
      // contract under test — `ToolCall` (types.ts:24) extends `ProviderToolCall`
      // with exactly that field.
      tool_calls: [{ id: 'b1', function: { name: 'brief', arguments: {} } }] as ToolCall[]
    },
    { role: 'tool', tool_name: 'brief', content: 'OK', tool_call_id: 'b1' }
  ];
}

describe('clipMiddle', () => {
  it('keeps BOTH ends and charges exactly one ellipsis', () => {
    const text = 'A'.repeat(50) + 'B'.repeat(50);
    const out = clipMiddle(text, 10);
    // 5 head + "…" + 5 tail: the marker is EXTRA, never paid out of the budget.
    expect(out).toBe('AAAAA…BBBBB');
    expect(out.length).toBe(11);
    expect(out.startsWith('AAAAA')).toBe(true);
    expect(out.endsWith('BBBBB')).toBe(true);
  });

  it('returns the text untouched when it already fits', () => {
    expect(clipMiddle('short', 10)).toBe('short');
    // Exactly at the budget: no ellipsis, no loss.
    expect(clipMiddle('0123456789', 10)).toBe('0123456789');
  });

  it('never cuts a surrogate pair in half', () => {
    // Each emoji is TWO code units, so a naive slice at an odd offset leaves a
    // lone high or low surrogate — serialised into the provider payload as a
    // broken character.
    const text = '😀'.repeat(20);
    for (let max = 3; max <= 11; max += 2) {
      const out = clipMiddle(text, max);
      expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(out).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});

describe('firstUserLine', () => {
  it('reports the chapter opening, not the summary head it inherits', () => {
    const segment = [...summaryTriple(), { role: 'user', content: 'refactor the archiver' }];
    expect(firstUserLine(segment)).toBe('refactor the archiver');
  });

  it('skips an injected [CATEGORY] note and reports the real opening', () => {
    // From chapter 2 on, the first post-summary row is often a platform note.
    // Titling the chapter "[NUDGE] Update your todos" misleads the maintainer
    // about what the chapter established.
    const segment = [
      ...summaryTriple(),
      { role: 'user', content: '[NUDGE] Update your todos' },
      { role: 'user', content: 'real opening' }
    ];
    expect(firstUserLine(segment)).toBe('real opening');
  });

  it('skips a TORN summary head (prefix only) and reports the real opening', () => {
    // The crash case both helpers were rewritten for: the triple's third line
    // never landed, so a head row sits in front of the chapter with no `brief`
    // tool result to pair with it. `summaryHeadLength` is structurally 0 there;
    // the prefix alone must still skip it, or the label becomes the inherited
    // "[Conversation compressed. …" head — every chapter titled after the archive
    // that preceded it.
    const [head, call] = summaryTriple();
    const torn: Message[] = [head, call, { role: 'user', content: 'real opening' }];
    expect(summaryHeadLength(torn)).toBe(0);
    expect(skippedHeadRows(torn)).toBe(1);
    expect(firstUserLine(torn)).toBe('real opening');
  });

  it('caps the label and falls back to a placeholder', () => {
    const long = 'x'.repeat(400);
    expect(firstUserLine([{ role: 'user', content: long }])).toHaveLength(160);
    expect(firstUserLine([{ role: 'assistant', content: 'no user row' }])).toBe('(untitled chapter)');
  });
});

describe('summaryHeadLength', () => {
  it('is 3 only for a structurally complete triple', () => {
    expect(summaryHeadLength(summaryTriple())).toBe(3);
  });

  it('is 0 when the prefix is quoted by a real message but the triple is absent', () => {
    // Content is NOT the discriminator: a user row may quote the prefix verbatim.
    const quoted: Message[] = [
      { role: 'user', content: '[Conversation compressed. Transcript: t]' },
      { role: 'assistant', content: 'sure, that prefix means a summary' },
      { role: 'user', content: 'carry on' }
    ];
    expect(summaryHeadLength(quoted)).toBe(0);
  });

  it('is 0 when the brief tool result is missing', () => {
    const [head, call] = summaryTriple();
    expect(summaryHeadLength([head, call])).toBe(0);
  });
});
