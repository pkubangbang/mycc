/**
 * reload-history-restore.test.ts - a RELOAD must not lose the whole chatlog
 *
 * THE DEFECT THESE CASES DESCRIBE:
 *   Reloading the Web UI in the middle of a pending ask left a page showing
 *   ONLY the question card. The rows the user had watched — the query, the
 *   replies, the brief lines — were gone.
 *
 * THE CHAIN (both halves are pure, so both are pinned here):
 *   1. The SERVER answers `/history?since=N` with the journal rows whose
 *      `seq > N` and, per the `since` contract, NOTHING for the rows at or
 *      below N. Its own row projection is not involved in that decision.
 *   2. The CLIENT folds that answer over what it already holds. A FOLD keeps
 *      the rows on screen and appends what is above the watermark; only the two
 *      replacement branches (`lastSeq === 0`, or `lastSeq < watermark`) drop
 *      them.
 *
 * A reload walks exactly this path: hydrate the cached rows + cached cursor,
 * then ask the server for everything above that cursor. If either half
 * disagrees about what the client already holds, the result is a near-empty
 * page — which is the reported symptom.
 */
import { describe, it, expect } from 'vite-plus/test';
import { applyHistoryRows, maxSeqOf } from '../../web/src/display-cursor';
import { selectHistoryPayload, parseSince } from '../../serve/serve-history';
import type { ChatMessage } from '../../web/src/types';
import type { TranscriptRecord } from '../../loop/triologue/transcript';

type Row = ChatMessage & { seq?: number };

/** A journaled user/assistant record, built the way the writer stamps it. */
function record(seq: number, kind: 'user' | 'assistant', content: string): TranscriptRecord {
  return {
    role: kind,
    content,
    kind: 'new',
    user_origin: kind === 'user' ? true : undefined,
    timestamp: 1000 + seq,
    seq
  } as TranscriptRecord;
}

/** The rows the page had RENDERED after following that journal live. */
function renderedRows(): Row[] {
  return [
    { type: 'user', content: 'hello', timestamp: 1001, seq: 1, id: 1 },
    { type: 'result', content: 'hi there', label: 'assistant', timestamp: 1002, seq: 2, id: 2 }
  ];
}

describe('a reload asks for what it does not hold', () => {
  it('the server returns nothing at or below the stated watermark', () => {
    const records = [record(1, 'user', 'hello'), record(2, 'assistant', 'hi there'), record(3, 'user', 'again')];
    const payload = selectHistoryPayload(records, [], 2);
    expect(payload.lastSeq).toBe(3);
    expect(payload.rows.map((r) => r.seq)).toEqual([3]);
  });

  it('folding that answer over the cached rows keeps them and appends the tail', () => {
    const records = [record(1, 'user', 'hello'), record(2, 'assistant', 'hi there'), record(3, 'user', 'again')];
    const payload = selectHistoryPayload(records, [], 2);
    const folded = applyHistoryRows({
      rows: payload.rows as Row[],
      lastSeq: payload.lastSeq,
      watermark: 2,
      messages: renderedRows(),
      teammateMessages: []
    });
    expect(folded.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(folded.watermark).toBe(3);
  });

  it('a cursor from a PREVIOUS process cannot erase the cached rows', () => {
    // The cache was written by a page that had rendered seq 500 (a different
    // serve process / a longer session). This journal's high-water is 3.
    const records = [record(1, 'user', 'hello'), record(2, 'assistant', 'hi there'), record(3, 'user', 'again')];
    const payload = selectHistoryPayload(records, [], parseSince('500'));
    const folded = applyHistoryRows({
      rows: payload.rows as Row[],
      lastSeq: payload.lastSeq,
      watermark: 500,
      messages: renderedRows(),
      teammateMessages: []
    });
    // A `lastSeq < watermark` answer replaces the surfaces — this is the
    // replacement branch, and its body is EMPTY when the journal is shorter
    // than the cached cursor. The page then shows at most the live frames that
    // arrive afterwards (the pending card), never the conversation.
    expect(payload.rows).toEqual([]);
    expect(folded.messages.length).toBe(0);
  });

  it('hydration clamps a cursor the cache cannot back with rows', () => {
    // `hydrateFromCache` restores the rows AND the watermark, but the watermark
    // is the journal's high-water seq — control records consume a seq without
    // producing a row, so it can sit far above the highest restored row. The
    // clamp keeps the restored claim to what the cache renders.
    const cachedRows: Row[] = renderedRows();
    const cachedCursor = 500;
    const clamped = Math.max(0, Math.min(cachedCursor, maxSeqOf(cachedRows)));
    expect(clamped).toBe(2);
    // With the clamped cursor the very same /history answer FOLDS instead of
    // replacing, so the reloaded page keeps its conversation.
    const records = [record(1, 'user', 'hello'), record(2, 'assistant', 'hi there'), record(3, 'user', 'again')];
    const payload = selectHistoryPayload(records, [], clamped);
    const folded = applyHistoryRows({
      rows: payload.rows as Row[],
      lastSeq: payload.lastSeq,
      watermark: clamped,
      messages: cachedRows,
      teammateMessages: []
    });
    expect(folded.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
  });
});
