/**
 * pathscope-card-replay.test.ts - the ask is journaled as a QUESTION, so the
 * /history replay must hand the browser exactly that question.
 *
 * Since AskSpec, a card's `query` is `spec.question`: the sentence the user is
 * asked, with no terminal legend, because the legend is printed by the terminal
 * from the ask's `mode`. The projector therefore passes `query` through
 * VERBATIM — a projection that trimmed it would be a second source of truth for
 * what the browser displays.
 *
 * The second case pins the regression this file exists for: an OLD journal row
 * (written before AskSpec, when the query embedded the legend) still replays
 * verbatim. That is deliberate — rewriting history on read would make the same
 * stored row render differently depending on when it is loaded.
 */
import { describe, it, expect } from 'vite-plus/test';
import { projectDisplayRecord } from '../../serve/serve-history';
import type { TranscriptRecord } from '../../loop/triologue/transcript';

function cardNote(card: Record<string, unknown>): TranscriptRecord {
  return {
    kind: 'note',
    seq: 7,
    timestamp: 1,
    note: { tool: 'question', text: String(card.query ?? ''), card }
  } as unknown as TranscriptRecord;
}

describe('projectDisplayRecord — pathscope card replay', () => {
  it('replays the journaled question verbatim', () => {
    const question = 'mycc wants to edit the file at "D:\\dev\\mycc-test\\.mycc\\test.md".';
    const row = projectDisplayRecord(
      cardNote({
        type: 'card',
        cardId: 'ask-1',
        kind: 'pathscope',
        query: question,
        options: [{ label: 'Deny', value: 'n', isDefault: true }]
      })
    );
    expect(row?.type).toBe('card');
    expect(row!.card!.query).toBe(question);
  });

  it('keeps the card kind so the picker renders on reload', () => {
    const row = projectDisplayRecord(
      cardNote({
        type: 'card',
        cardId: 'ask-1',
        kind: 'pathscope',
        query: 'mycc wants to edit the file at "D:\\x".',
        pathscope: { requestedPath: 'D:\\x', tool: 'edit_file', segments: [{ label: 'D:\\', prefix: 'D:\\' }] }
      })
    );
    expect(row!.card!.kind).toBe('pathscope');
    expect(row!.card!.pathscope).toBeDefined();
  });

  it('replays an OLD row (question + embedded legend) unchanged', () => {
    const legacy = 'Edit external file D:\\dev\\mycc-test\\.mycc\\test.md?\n  y  = allow test.md only\n  n  = deny';
    const row = projectDisplayRecord(
      cardNote({ type: 'card', cardId: 'ask-old', kind: 'pathscope', query: legacy })
    );
    expect(row!.card!.query).toBe(legacy);
  });

  it('leaves every other card kind’s query untouched (multi-line included)', () => {
    const row = projectDisplayRecord(
      cardNote({
        type: 'card',
        cardId: 'ask-2',
        kind: 'confirm',
        query: 'Commit with message: "fix(x): y"?\nsecond line is legitimate here'
      })
    );
    expect(row!.card!.query).toContain('second line is legitimate here');
  });
});
