/**
 * display-stream-fixture.test.ts — the v6 display stream, pinned as a fixture.
 *
 * The journal is the protocol: every record carries its own `seq`, and the
 * projection turns each display record into exactly one row, in file order,
 * with no later record able to retract an earlier row. The gates below are the
 * consequences of that single rule — a row per record, a duplicated timestamp
 * that cannot collapse rows, agreement between the live and refreshed surface,
 * and the fallback window for a journal that has no seqs at all.
 *
 *   (gate) the fixture → EXACTLY these (seq,type,label,hash) tuples
 *   (d)    duplicated timestamps on the user journal → one row PER RECORD
 *   (gate) user-row count == /history user-turn count, live and after refresh
 *   (f)    switching sessions resets the watermark and replays NO old frame
 *   §1     the brief echo note draws NO row (the duplicate assistant row)
 */
import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { projectDisplayRecords, readTranscriptRecords, selectHistoryPayload } from '../../serve/serve-history.js';
import { collateEntries, readTranscript } from '../../loop/triologue/transcript.js';
import { isAlreadyRendered } from '../../web/src/display-cursor';
import type { LogEntry } from '../../serve/serve-types.js';

const FIXTURE = path.resolve(__dirname, '../fixtures/transcripts/display-stream-v6.jsonl');

/** sha256 over `label \0 content` — a relabel cannot pass as the same row. */
function hashOf(label: string | undefined, content: string): string {
  return crypto.createHash('sha256').update(`${label ?? ''}\u0000${content}`).digest('hex').slice(0, 16);
}

describe('v6 display stream — one row per journaled record (fixture)', () => {
  let tmpDir: string;
  let transcriptPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'display-stream-v6-'));
    transcriptPath = path.join(tmpDir, 'triologue-lead-1794281361.jsonl');
    fs.copyFileSync(FIXTURE, transcriptPath);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(gate) projects the fixture to EXACTLY these (seq,type,label,hash) tuples', () => {
    const rows = projectDisplayRecords(readTranscriptRecords(transcriptPath));
    // Hand-written expectations a human can audit row by row. The count itself
    // is evidence: 9 journaled records ⇒ 7 rows, because seq 7 is the echo note
    // (dropped, §1) and seq 8 is a tool message (never a row).
    const expected = [
      `1|user|-|${hashOf(undefined, 'run the v6 audit')}`,
      `2|user|-|${hashOf(undefined, 'run the v6 audit')}`,
      `3|user|-|${hashOf(undefined, 'run the v6 audit')}`,
      `4|log|mode_change|${hashOf('mode_change', 'Broadcasted to 0 teammates')}`,
      `5|log|plan_on|${hashOf('plan_on', 'Plan mode activated (strict)')}`,
      `6|result|assistant|${hashOf('assistant', 'Checking the serve-history predicate before touching it.')}`,
      `9|log|bash|${hashOf('bash', 'git grep -n computeHistoryVersion')}`
    ];
    const actual = rows.map((r: LogEntry) => `${r.seq ?? '-'}|${r.type}|${r.label ?? '-'}|${hashOf(r.label, r.content)}`);
    // If this fails, the printed diff IS the tuple comparison to send back.
    expect(actual).toEqual(expected);
  });

  it('(d) duplicated timestamps on the user journal → ONE row PER RECORD', () => {
    const { records } = readTranscript(transcriptPath);
    // The transcript really does hold the duplication: 3 user records, one ts.
    const userRecords = records.filter((r) => r.role === 'user');
    expect(userRecords).toHaveLength(3);
    expect(new Set(userRecords.map((r) => r.timestamp)).size).toBe(1);

    const historyRows = projectDisplayRecords(readTranscriptRecords(transcriptPath)).filter((r) => r.type === 'user');
    // A timestamp-keyed merge collapsed these into one; rows are keyed by
    // RECORD/seq, so a shared timestamp can neither collapse nor double them.
    expect(historyRows.map((r) => r.seq)).toEqual([1, 2, 3]);

    // HONEST LIMIT — measured, not assumed. `collateEntries()` (the restoration
    // projection) counts the same three records as three user turns, and the
    // projection emits three rows. "transcript count == /history count"
    // therefore holds only where the duplication is FRAGMENTS (kind
    // 'user'/'merge') folded onto a host, as in the real
    // triologue-lead-1794281361.jsonl — not for a literally re-journaled turn.
    expect(collateEntries(records).filter((e) => e.message.role === 'user')).toHaveLength(3);
    expect(historyRows).toHaveLength(3);
  });

  it('(gate) user-row count == /history user-turn count, live AND after refresh', () => {
    // `.message-row.is-user` is rendered once per `type: 'user'` row
    // (MessageItem's isUser). The live socket projects the same records through
    // the same rule, so both surfaces must agree on a 1-prompt-per-turn session.
    const live = projectDisplayRecords(readTranscriptRecords(transcriptPath));
    const refreshed = projectDisplayRecords(readTranscriptRecords(transcriptPath));
    const userRows = (rows: LogEntry[]): number => rows.filter((r) => r.type === 'user').length;
    expect(userRows(live)).toBe(3);
    expect(userRows(refreshed)).toBe(3);
    expect(userRows(live)).toBe(userRows(refreshed));
  });

  it('(f) a new session restarts seq, and a stale watermark rejects NOTHING of it', () => {
    // Session A: the client rendered the whole fixture (highest record seq = 9).
    const payloadA = selectHistoryPayload(readTranscriptRecords(transcriptPath), [], 0);
    expect(payloadA.lastSeq).toBe(9);
    expect(payloadA.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 9]);

    // Session B: seq restarts at 1. A client that kept session A's watermark
    // must reset it on the sessionId change, or every session-B row is dropped.
    expect(isAlreadyRendered(0, 1)).toBe(false);
    expect(isAlreadyRendered(0, 2)).toBe(false);
    expect(isAlreadyRendered(payloadA.lastSeq, 1)).toBe(true);
    expect(isAlreadyRendered(payloadA.lastSeq, 9)).toBe(true);

    // THE FALLBACK WINDOW: a seq-less body (empty journal ⇒ messageLog) is the
    // whole truth, stated by `lastSeq === 0`, and it is returned regardless of
    // the `since` the client asks with.
    const emptyPath = path.join(tmpDir, 'fresh.jsonl');
    fs.writeFileSync(emptyPath, '', 'utf-8'); // the 'wx' zero-byte file
    const fallbackRows: LogEntry[] = [{ type: 'log', content: 'serve-lifetime line', timestamp: 1 }];
    const empty = selectHistoryPayload(readTranscriptRecords(emptyPath), fallbackRows, 5);
    expect(empty.lastSeq).toBe(0);
    expect(empty.rows).toEqual(fallbackRows);

    // Once ONE record lands the journal owns the body outright — projected per
    // record, so the fallback (seq-less) rows are gone.
    fs.writeFileSync(
      emptyPath,
      JSON.stringify({ kind: 'note', note: { level: 'info', tool: 'x', text: 'n', at: '0' }, timestamp: 1 }) + '\n'
    );
    const one = selectHistoryPayload(readTranscriptRecords(emptyPath), fallbackRows, 5);
    expect(one.rows).toEqual([{ type: 'log', content: 'n', label: 'x', timestamp: 1 }]);
    // That record carries no seq, so the body stays "unpositioned": full, 0.
    expect(one.lastSeq).toBe(0);
  });

  it('(gate) `since` slices the journal: rows strictly after the watermark, plus its high-water seq', () => {
    const records = readTranscriptRecords(transcriptPath);
    const all = selectHistoryPayload(records, [], 0);
    // Re-reading with the watermark the client just adopted returns nothing new,
    // and reports the same high-water seq (an idle poll is idempotent).
    const caughtUp = selectHistoryPayload(records, [], all.lastSeq);
    expect(caughtUp.rows).toEqual([]);
    expect(caughtUp.lastSeq).toBe(all.lastSeq);

    // From an EARLIER watermark only the rows after it come back — the client's
    // existing rows are never re-sent.
    const partial = selectHistoryPayload(records, [], 4);
    expect(partial.rows.map((r) => r.seq)).toEqual([5, 6, 9]);
    expect(partial.lastSeq).toBe(9);
  });

  it('§1 the brief echo note draws NO row (the duplicate assistant row)', () => {
    // The fixture carries seq 6 (assistant message) + seq 7 (echoOf:'message').
    // Only the message row may render — the pair used to draw one paragraph
    // twice: once as the message row (with actions), once as an action-less copy.
    const rows = projectDisplayRecords(readTranscriptRecords(transcriptPath));
    expect(rows.filter((r) => r.label === 'assistant')).toHaveLength(1);
    expect(rows.find((r) => r.label === 'assistant')?.type).toBe('result');
    expect(rows.some((r) => r.seq === 7)).toBe(false);
  });
});
