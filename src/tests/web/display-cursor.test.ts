/**
 * display-cursor.test.ts - the client's seq watermark (S3)
 *
 * /history is fetched BEFORE the socket opens, and the server does not replay
 * the journal over the wire. Any record journaled in that window is in neither
 * the store nor the live stream, so it would stay invisible until a reload —
 * the silent gap this slice closes.
 *
 * The mechanism is one number: the highest journal `seq` the page has rendered.
 * Every chat row carries it on BOTH paths (the /history snapshot and the live
 * socket frame, both projected from the same record — see
 * display-record-seam.test.ts), so the overlap between a snapshot and the live
 * stream is recognised by identity instead of guessed at by content.
 *
 * This file pins the pure cursor arithmetic. The browser wiring (fetchHistory
 * adopting the snapshot's maximum, ws.onmessage advancing per frame, ws.onopen
 * re-validating) is deliberately thin and sits on top of these two functions.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  maxSeqOf,
  advanceCursor,
  isAlreadyRendered,
  mergeSnapshot,
  reconcileOptimisticUserRow,
  wasRenderedBefore,
  isClearedByBoundary,
  withoutClearedRows,
  dedupeBySeq,
  reattachPendingEchoes,
  adoptHistorySnapshot,
  horizonOfEchoes
} from '../../web/src/display-cursor.js';
import { sameSubmittedText, normalizeSubmittedText } from '../../web/src/submitted-text.js';

const row = (seq?: number) => ({ type: 'log' as const, content: 'x', ...(seq === undefined ? {} : { seq }) });

describe('maxSeqOf — the snapshot watermark', () => {
  it('returns the highest seq in the row set', () => {
    expect(maxSeqOf([row(1), row(7), row(3)])).toBe(7);
  });

  it('is 0 when nothing carries a seq (legacy rows, state frames)', () => {
    // Records written before the field existed have no identity to compare, so
    // they must not claim a position — 0 keeps the cursor at "nothing journaled
    // seen", which is the truth for a pre-seq transcript.
    expect(maxSeqOf([row(), row()])).toBe(0);
    expect(maxSeqOf([])).toBe(0);
  });

  it('ignores non-numeric seqs rather than trusting them', () => {
    const junk = [{ type: 'log' as const, content: 'x', seq: 'nope' }] as unknown as Parameters<typeof maxSeqOf>[0];
    expect(maxSeqOf(junk)).toBe(0);
  });
});

describe('advanceCursor — monotonic, never rewinds', () => {
  it('advances past a newer frame', () => {
    expect(advanceCursor(5, 9)).toBe(9);
  });

  it('ignores an older or equal frame (out-of-order delivery, duplicate)', () => {
    // A live frame can arrive after a snapshot that already contains it: the
    // snapshot adopted seq 9, the socket then delivers 9 and 8. Neither may pull
    // the cursor back, or a later comparison would think records were missing
    // and re-fetch on every open.
    expect(advanceCursor(9, 9)).toBe(9);
    expect(advanceCursor(9, 8)).toBe(9);
  });

  it('ignores a frame with no seq (a state frame is not a journal position)', () => {
    expect(advanceCursor(4, undefined)).toBe(4);
    expect(advanceCursor(4, 0)).toBe(4);
  });

  it('is not confused by a NaN/Infinity seq from a malformed frame', () => {
    expect(advanceCursor(4, Number.NaN)).toBe(4);
    expect(advanceCursor(4, Number.POSITIVE_INFINITY)).toBe(4);
  });
});

/**
 * B3 TEETH: before these rules existed, `lastRenderedSeq` was assigned, advanced
 * and never READ — it enforced nothing, so a frame the snapshot already covered
 * was applied twice (the duplicate-card defect, on the live path). The tests
 * below fail if either rule is removed from main.ts's wiring, which is why the
 * logic was extracted here instead of living as two inline expressions.
 */
describe('isAlreadyRendered — the live-frame gate', () => {
  it('drops a frame the snapshot already covered', () => {
    expect(isAlreadyRendered(7, 7)).toBe(true);
    expect(isAlreadyRendered(7, 3)).toBe(true);
  });

  it('admits a frame beyond the watermark', () => {
    expect(isAlreadyRendered(7, 8)).toBe(false);
  });

  it('always admits a frame with no journal position (state, prompt, steer)', () => {
    // These carry state the watermark says nothing about: dropping them would
    // freeze the phase indicator.
    expect(isAlreadyRendered(7, undefined)).toBe(false);
    expect(isAlreadyRendered(7, Number.NaN)).toBe(false);
  });
});

/**
 * SESSION CHANGE resets the watermark.
 *
 * `seq` restarts at 1 for every new session (a fresh transcript ⇒ the writer
 * starts at 1), but `advanceCursor` is monotonic by design and never lowers it.
 * An unreset cursor therefore judges EVERY frame of the new session "already
 * rendered" and drops it before the store — the live stream dies until the new
 * session out-runs the old watermark, and no later 200 can repair it because the
 * cursor cannot rewind. main.ts resets `lastRenderedSeq = 0` in the session-change
 * block beside `lastHistoryEtag = null`; the assertion below is the rule that
 * reset exists to preserve.
 */
describe('a session change must not leave a stale watermark', () => {
  it('after the reset, the new session\u2019s FIRST frame is admitted', () => {
    const staleCursor = 500; // session A ended here
    const afterReset = 0; // main.ts session-change block
    expect(isAlreadyRendered(staleCursor, 1)).toBe(true); // the bug: dropped
    expect(isAlreadyRendered(afterReset, 1)).toBe(false); // fixed: admitted
    expect(advanceCursor(staleCursor, 1)).toBe(staleCursor); // monotonic, cannot heal itself
  });
});

describe('reconcileOptimisticUserRow — the sender must not see their prompt twice', () => {
  type Row = { type: string; content: string; seq?: number; optimistic?: boolean };
  const echo = (content: string): Row => ({ type: 'user', content, optimistic: true });
  const journaled = (content: string, seq: number): Row => ({ type: 'user', content, seq });
  const logRow = (content: string): Row => ({ type: 'log', content });

  it('replaces the echo with the journaled row (found by the real-machine run)', () => {
    // /history had ONE user row (seq 2) while the DOM had TWO .message-row.is-user.
    // The cursor gate could not help: the echo carries no seq to compare.
    const messages: Row[] = [echo('PONG please'), logRow('await')];
    const out = reconcileOptimisticUserRow(messages, journaled('PONG please', 2));
    expect(out).not.toBeNull();
    expect(out).toHaveLength(2); // replaced, not appended
    expect(out?.[0]).toMatchObject({ type: 'user', seq: 2 });
    expect(out?.some((m) => m.optimistic)).toBe(false);
  });

  it('keeps the echo POSITION so the line does not jump down the log', () => {
    const messages: Row[] = [echo('a'), logRow('mid'), echo('b')];
    const out = reconcileOptimisticUserRow(messages, journaled('a', 5));
    expect(out?.map((m) => m.content)).toEqual(['a', 'mid', 'b']);
    // The SECOND echo is untouched — one journaled row reconciles one echo.
    expect(out?.[2]).toMatchObject({ optimistic: true });
  });

  it('returns null when there is no echo (a peer\'s message appends normally)', () => {
    const messages: Row[] = [logRow('x')];
    expect(reconcileOptimisticUserRow(messages, journaled('from another browser', 7))).toBeNull();
  });

  it('a seq-less duplicate of an already-rendered row is folded into it (no local echo on this page)', () => {
    // A second tab, or a page that reloaded mid-submission, has no optimistic
    // echo. A seq-less 'user' row repeating text already on screen is the same
    // utterance arriving twice — the content fallback keeps one bubble.
    const messages: Row[] = [{ type: 'user', content: 'same query', seq: 3 }, logRow('mid')];
    const out = reconcileOptimisticUserRow(messages, { type: 'user', content: 'same query' });
    expect(out).not.toBeNull();
    expect(out).toHaveLength(2);
    expect(out?.filter((m) => m.type === 'user')).toHaveLength(1);
  });

  it('a seq-carrying row is never folded by content (its seq identity is the caller gate)', () => {
    // A user may legitimately repeat themselves: a durable row must always
    // reach the log, even when the text matches an earlier submission.
    const messages: Row[] = [{ type: 'user', content: 'again', seq: 3 }];
    expect(reconcileOptimisticUserRow(messages, journaled('again', 9))).toBeNull();
  });

  it('never reconciles on a non-user row (an assistant reply is not an echo)', () => {
    expect(reconcileOptimisticUserRow([echo('q')], { type: 'result', content: 'answer', seq: 4 })).toBeNull();
  });

  it('an echo cannot reconcile another echo', () => {
    expect(reconcileOptimisticUserRow([echo('a')], echo('b'))).toBeNull();
  });
});

describe('mergeSnapshot — a 200 must not splice away a just-rendered frame', () => {
  const snap = (seq: number, content: string) => ({ type: 'log' as const, content, seq });
  const loose = (content: string) => ({ type: 'user' as const, content });

  it('keeps live rows that outran the snapshot, after the snapshot rows', () => {
    // /history was read while the socket was open: rows 1-2 are in the body,
    // row 3 arrived during the round-trip and only exists in the store.
    const snapshot = [snap(1, 'a'), snap(2, 'b')];
    const live = [snap(1, 'a'), snap(2, 'b'), snap(3, 'c')];
    expect(mergeSnapshot(snapshot, live).map((m) => m.content)).toEqual(['a', 'b', 'c']);
  });

  it('does not duplicate a row present in BOTH (the old bug, inverted)', () => {
    const snapshot = [snap(1, 'a'), snap(2, 'b')];
    const live = [snap(2, 'b')];
    expect(mergeSnapshot(snapshot, live)).toHaveLength(2);
    expect(mergeSnapshot(snapshot, live).map((m) => m.content)).toEqual(['a', 'b']);
  });

  it('does not resurrect a row the snapshot DROPPED (a reconciled optimistic bubble)', () => {
    // The optimistic bubble has no seq — "no seq ⇒ not mine to keep". Adopting it
    // back would show a user bubble the server never accepted.
    type Row = { type: string; content: string; seq?: number };
    const snapshot: Row[] = [snap(1, 'a')];
    const live: Row[] = [loose('typed locally')];
    expect(mergeSnapshot(snapshot, live).map((m) => m.content)).toEqual(['a']);
  });

  it('a pure append NEVER removes or reorders an earlier row (merge soundness pin)', () => {
    // This is the precondition merge-by-seq rests on: projectDisplayRecord is a
    // pure function of each record over an append-only stream, with no cap and no
    // collapse rule. If a future change adds one, merge silently becomes a
    // resurrection bug — so the property, not the implementation, is pinned.
    const snapshot = [snap(10, 'x'), snap(11, 'y'), snap(12, 'z')];
    const live = [snap(10, 'x'), snap(11, 'y'), snap(12, 'z'), snap(13, 'w')];
    const merged = mergeSnapshot(snapshot, live);
    expect(merged.slice(0, snapshot.length)).toEqual(snapshot);
    expect(merged.map((m) => m.seq)).toEqual([10, 11, 12, 13]);
  });

  it('never renders the same seq twice, even when the live tail REPEATS it', () => {
    // The reported defect: the SAME row — identical seq, id and timestamp —
    // drawn at two adjacent positions. It happens when a live frame is applied
    // while the /history 200 is still in flight, for a record the snapshot also
    // carries: the seq is then on both sides of the merge.
    const snapshot = [snap(1, 'a'), snap(2, 'b')];
    const live = [snap(1, 'a'), snap(2, 'b'), snap(2, 'b')];
    const merged = mergeSnapshot(snapshot, live);
    expect(merged.map((m) => m.seq)).toEqual([1, 2]);
  });

  it('keeps ONE copy of a live-only row that the tail repeated', () => {
    // The same guard applies inside the tail: a frame re-delivered after a
    // reconnect must not be appended twice.
    const snapshot = [snap(1, 'a')];
    const live = [snap(1, 'a'), snap(5, 'e'), snap(5, 'e'), snap(6, 'f')];
    expect(mergeSnapshot(snapshot, live).map((m) => m.seq)).toEqual([1, 5, 6]);
  });
});

describe('wasRenderedBefore — "already on screen" needs the row set, not the cursor', () => {
  const already = new Set([1, 2, 3]);

  it('is true for a snapshot row this page already rendered', () => {
    expect(wasRenderedBefore({ seq: 2 }, 3, already)).toBe(true);
  });

  it('is FALSE for an older snapshot row the page never rendered', () => {
    // The cursor is a high-water mark: `2 <= 3` says nothing about whether row
    // 2 was ever applied. Only the row set does.
    expect(wasRenderedBefore({ seq: 2 }, 3, new Set([1, 3]))).toBe(false);
  });

  it('never calls a row above the cursor or a seq-less row "new"', () => {
    expect(wasRenderedBefore({ seq: 9 }, 3, new Set([9]))).toBe(false);
    expect(wasRenderedBefore({}, 3, already)).toBe(true);
  });
});

/**
 * The `/clear` boundary as a property of the ROW, not of the page.
 *
 * `isClearedByBoundary` / `withoutClearedRows` replaced the old page-local
 * `snapshotPredatesClear(snapshotMax, clearedAtSeq)` guard. That guard needed the
 * page to have OBSERVED the clear, so a second tab / sleeping tab / reload had
 * `clearedAtSeq === null` and re-adopted (and re-persisted) the cleared
 * conversation. The boundary now arrives with every /history payload, so these
 * functions take it as an argument and no page state can be out of step.
 */
describe('isClearedByBoundary — "did the last /clear remove this row?"', () => {
  it('clears a row at or below the boundary (INCLUSIVE of the marker)', () => {
    // The marker consumed a seq, so everything up to and including it was cut.
    expect(isClearedByBoundary(5, 5)).toBe(true);
    expect(isClearedByBoundary(4, 5)).toBe(true);
    expect(isClearedByBoundary(1, 5)).toBe(true);
  });

  it('keeps a row strictly above the boundary (post-clear rows are higher)', () => {
    expect(isClearedByBoundary(6, 5)).toBe(false);
    expect(isClearedByBoundary(99, 5)).toBe(false);
  });

  it('states nothing when the boundary is 0 (no clear / older server) — nothing is cut', () => {
    expect(isClearedByBoundary(1, 0)).toBe(false);
    expect(isClearedByBoundary(0, 0)).toBe(false);
    expect(isClearedByBoundary(1000, 0)).toBe(false);
  });

  it('never cuts a row with no journal position (a state frame is not a chat row)', () => {
    expect(isClearedByBoundary(undefined, 5)).toBe(false);
    expect(isClearedByBoundary(NaN, 5)).toBe(false);
  });
});

describe('withoutClearedRows — the boundary filter applied to a row set', () => {
  it('drops exactly the rows at or below the boundary', () => {
    const rows = [2, 3, 5, 6, 8].map((s) => row(s));
    expect(withoutClearedRows(rows, 5).map((r) => r.seq)).toEqual([6, 8]);
  });

  it('keeps every row when the boundary is 0 (the pre-clear behaviour, unchanged)', () => {
    const rows = [2, 3, 5].map((s) => row(s));
    expect(withoutClearedRows(rows, 0)).toHaveLength(3);
  });

  it('keeps seq-less rows — the boundary says nothing about a row with no position', () => {
    const rows = [row(2), row(undefined), row(9)];
    expect(withoutClearedRows(rows, 5).map((r) => r.seq)).toEqual([undefined, 9]);
  });

  it('returns a NEW array (never mutates the caller\u2019s store array)', () => {
    const rows = [row(2), row(9)];
    const out = withoutClearedRows(rows, 5);
    expect(out).not.toBe(rows);
    expect(rows).toHaveLength(2);
  });
});

/**
 * The hydration BLOCKER's own cases live in
 * src/tests/serve/serve-clear-boundary-seq.test.ts, which drives
 * `adoptSnapshot` — the function main.ts actually calls — so a "lookalike" test
 * cannot keep passing while production drifts.
 */

/**
 * OWNERSHIP BY IDENTITY — the rule the /history adoption obeys.
 *
 * A `seq`-carrying row is SERVER-OWNED: a snapshot transfers it by identity
 * only, and `mergeSnapshot` keeps the live tail the snapshot did not contain.
 * A seq-less row is PAGE-OWNED: the server cannot position it, so the merge
 * drops it from the live side — but the SNAPSHOT must never erase it. Only the
 * page may drop it, and only for one of two reasons: its own durable row has
 * arrived (matched by content, the reconcileOptimisticUserRow rule), or the
 * clear boundary cut it.
 *
 * That is why echo re-attachment is a CALLER decision and not a merge rule: the
 * merge answers "which server rows are mine to render", the caller answers
 * "which of my own pending rows is still unsent".
 */
describe('dedupeBySeq — one row per journal seq, including inside one body', () => {
  type Row = { type: string; content: string; seq?: number };
  const at = (content: string, seq?: number): Row => ({ type: 'log', content, ...(seq === undefined ? {} : { seq }) });

  it('collapses a duplicate seq INSIDE the body to its first occurrence', () => {
    // mergeSnapshot dedupes body-vs-live overlap; it cannot help when the body
    // itself repeats a record (a corrupt read), which would render twice.
    expect(dedupeBySeq([at('a', 1), at('a', 1), at('b', 2)]).map((r) => r.content)).toEqual(['a', 'b']);
  });

  it('keeps every seq-less row, in order (they have no identity to collapse)', () => {
    expect(dedupeBySeq([at('x'), at('y'), at('z')]).map((r) => r.content)).toEqual(['x', 'y', 'z']);
  });

  it('returns a NEW array and does not touch the input', () => {
    const input = [at('a', 1), at('a', 1)];
    const out = dedupeBySeq(input);
    expect(out).not.toBe(input);
    expect(input).toHaveLength(2);
  });
});

describe('reattachPendingEchoes — a snapshot never erases a page-owned row', () => {
  type Row = { type: string; content: string; seq?: number; optimistic?: boolean };
  const echo = (content: string): Row => ({ type: 'user', content, optimistic: true });
  const durable = (content: string, seq: number): Row => ({ type: 'user', content, seq });

  it('re-appends a pending echo the snapshot could not represent, at the tail', () => {
    // THE BUG THIS PINS: main.ts used to splice every optimistic row out of the
    // store after adoption and append nothing, so a send accepted by the server
    // but not yet journaled vanished at the next reconnect.
    const adopted = [durable('earlier', 1)];
    const out = reattachPendingEchoes(adopted, [echo('just sent')]);
    expect(out.map((r) => r.content)).toEqual(['earlier', 'just sent']);
    expect(out[1]).toMatchObject({ optimistic: true });
  });

  it('drops an echo whose durable row is already in the adopted rows', () => {
    const out = reattachPendingEchoes([durable('just sent', 4)], [echo('just sent')]);
    expect(out).toHaveLength(1);
    expect(out.some((r) => r.optimistic)).toBe(false);
  });

  it('keeps several pending echoes in send order, after the durable rows', () => {
    const out = reattachPendingEchoes([durable('a', 1)], [echo('b'), echo('c')]);
    expect(out.map((r) => r.content)).toEqual(['a', 'b', 'c']);
  });

  it('is a no-op when nothing is pending', () => {
    const adopted = [durable('a', 1)];
    expect(reattachPendingEchoes(adopted, [])).toEqual(adopted);
  });
});

describe('adoptHistorySnapshot — one decision for BOTH surfaces', () => {
  type Row = { type: string; content: string; seq?: number; optimistic?: boolean; label?: string };
  const main = (content: string, seq?: number): Row => ({ type: 'log', content, ...(seq === undefined ? {} : { seq }) });
  const team = (content: string, seq?: number): Row => ({
    type: 'log',
    content,
    label: '@ada/brief',
    ...(seq === undefined ? {} : { seq })
  });
  const echo = (content: string): Row => ({ type: 'user', content, optimistic: true });

  it('preserves the live teammate tail the snapshot outran (the accordion bug)', () => {
    // ws.onopen re-fetches /history while frames are flowing: a teammate row
    // with a seq above the body's maximum exists only in the live store, and
    // the old wholesale replacement spliced it away.
    const out = adoptHistorySnapshot({
      bodyMain: [main('q', 1)],
      bodyTeam: [team('first', 2)],
      liveMain: [],
      liveTeam: [team('first', 2), team('arrived during the fetch', 5)],
      boundarySeq: 0
    });
    expect(out.teammateMessages.map((r) => r.content)).toEqual(['first', 'arrived during the fetch']);
    expect(out.messages.map((r) => r.content)).toEqual(['q']);
  });

  it('applies the clear boundary to BOTH surfaces and to their live tails', () => {
    const out = adoptHistorySnapshot({
      bodyMain: [main('kept', 7)],
      bodyTeam: [team('kept team', 8)],
      liveMain: [main('cleared', 3)],
      liveTeam: [team('cleared team', 4), team('kept team', 8)],
      boundarySeq: 5
    });
    expect(out.messages.map((r) => r.content)).toEqual(['kept']);
    expect(out.teammateMessages.map((r) => r.content)).toEqual(['kept team']);
  });

  it('keeps a pending echo across the adoption and reports it as pending', () => {
    const out = adoptHistorySnapshot({
      bodyMain: [main('earlier', 1)],
      bodyTeam: [],
      liveMain: [main('earlier', 1), echo('just sent')],
      liveTeam: [],
      boundarySeq: 0
    });
    expect(out.messages.map((r) => r.content)).toEqual(['earlier', 'just sent']);
    expect(out.pendingEchoes.map((r) => r.content)).toEqual(['just sent']);
  });

  it('collapses a body-internal duplicate seq on both surfaces', () => {
    const out = adoptHistorySnapshot({
      bodyMain: [main('a', 1), main('a', 1)],
      bodyTeam: [team('t', 2), team('t', 2)],
      liveMain: [],
      liveTeam: [],
      boundarySeq: 0
    });
    expect(out.messages).toHaveLength(1);
    expect(out.teammateMessages).toHaveLength(1);
  });
});




describe('submitted-text — the echo must match the PROJECTED row', () => {
  it('treats a closing tailslug as the same submission (the duplicate-bubble P1)', () => {
    // The page echoes the RAW text; the projected row keeps it verbatim (the
    // tailslug is marked, not deleted), so the comparison key drops the closing
    // token from BOTH sides.
    expect(sameSubmittedText('fix the flaky test', 'fix the flaky test #requestContinuation')).toBe(true);
    // An UNREGISTERED #token is user text and must stay in the comparison.
    expect(sameSubmittedText('see #123', 'see #123')).toBe(true);
    expect(sameSubmittedText('see', 'see #123')).toBe(false);
  });

  it('ignores ANSI escapes and trailing whitespace the projection normalises', () => {
    expect(sameSubmittedText('hello', '\x1b[31mhello\x1b[0m  ')).toBe(true);
    expect(normalizeSubmittedText('\x1b[1mbold\x1b[0m  ')).toBe('bold');
  });

  it('a pending echo whose durable row carries the SAME closing tailslug is NOT re-appended', () => {
    // The REACHABLE shape: the projection keeps the user's text verbatim (a user
    // row is never marked, so nothing is deleted from `content`), which means the
    // durable row and the raw echo both carry the closing token. The comparison
    // key drops that ONE occurrence from BOTH sides — that is what makes the two
    // collide instead of the echo re-appearing at the tail.
    const withToken = 'fix the flaky test #requestContinuation';
    const durable = { type: 'user' as const, content: withToken, seq: 3 };
    const echo = { type: 'user' as const, content: withToken, optimistic: true, seq: 9 };

    // Both projections agree, and the key is the text with the declaration gone.
    expect(normalizeSubmittedText(durable.content)).toBe('fix the flaky test');
    expect(normalizeSubmittedText(echo.content)).toBe('fix the flaky test');
    expect(sameSubmittedText(durable.content, echo.content)).toBe(true);

    const out = reattachPendingEchoes([durable], [echo]);
    expect(out).toHaveLength(1);
    expect(out[0].content).toBe(withToken); // verbatim, tailslug included
  });

  it('treats every trailing-whitespace shape as the same submission', () => {
    // The client's CLOSING_TAIL_SLUG must accept the SAME tails as the server's
    // CLOSING_RE, or one side strips the declaration and the other does not and
    // the echo misses its durable row. A narrow tail class (`[ \t]*\n*[ \t]*`)
    // silently failed on all six of these.
    const TAILS = ['\r\n', '\r', ' \n \n', '\u00a0', '\u3000', '\f'];
    for (const tail of TAILS) {
      expect(sameSubmittedText('fix the test', `fix the test #requestContinuation${tail}`)).toBe(true);
    }
    // A tail carrying real content must still keep the texts apart.
    expect(sameSubmittedText('fix the test', 'fix the test #requestContinuation.')).toBe(false);
  });

  it('drops a pending echo when the /clear came AFTER it was typed', () => {
    // boundarySeq 40 was issued after the page had rendered up to seq 39, so the
    // echo belonged to the conversation the user cleared.
    const echo = { type: 'user' as const, content: 'unsent', optimistic: true, seq: 38 };
    expect(reattachPendingEchoes([], [echo], 40, horizonOfEchoes([echo]))).toHaveLength(0);
  });

  it('keeps a pending echo typed AFTER the clear (the next turn must not vanish)', () => {
    const echo = { type: 'user' as const, content: 'new send', optimistic: true, seq: 41 };
    // The page had already rendered up to seq 41 when the echo was pushed, i.e.
    // after the clear at 40 — the new send belongs to the new conversation.
    expect(reattachPendingEchoes([], [echo], 40, 41)).toHaveLength(1);
    // A clear exactly at the watermark the echo was pushed at still covers it.
    expect(reattachPendingEchoes([], [echo], 40, 40)).toHaveLength(0);
  });

  it('a REPEATED submission keeps its own echo (one echo per durable row, counted)', () => {
    // S1 = "do the thing" journaled at seq 5 (its frame was lost, so the page
    // still holds S1's echo); S2 is the same text sent again and is still pending.
    // Text-equality alone would consume S2's echo with S1's durable row and the
    // second send would never appear (stop-integration-reviewer's P1).
    const s1Echo = { type: 'user' as const, content: 'do the thing', optimistic: true, id: 1, seq: 4 };
    const s2Echo = { type: 'user' as const, content: 'do the thing', optimistic: true, id: 2, seq: 6 };
    const out = reattachPendingEchoes(
      [{ type: 'user' as const, content: 'do the thing', seq: 5, optimistic: false, id: 0 }],
      [s1Echo, s2Echo]
    );
    expect(out).toHaveLength(2);
    expect(out[1]).toBe(s2Echo);
  });
});
