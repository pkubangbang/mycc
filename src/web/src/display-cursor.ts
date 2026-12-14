/**
 * display-cursor.ts - the client's journal watermark
 *
 * One number answers the only question the WebUI needs to ask about order:
 * "what have I definitely already rendered?"
 *
 * Every chat row carries the `seq` the transcript writer stamped, on BOTH
 * paths — the /history snapshot and each live socket frame (see
 * JsonlTranscriptWriter and ServeHub.broadcastDisplayRecord, which project the
 * same record). So a page can hold a watermark instead of inventing its own
 * ids, and the overlap between "the snapshot I loaded" and "the frames arriving
 * now" is recognised by identity, not by comparing content or timestamps.
 *
 * Kept pure and DOM-free so the arithmetic is testable in node (see
 * src/tests/web/display-cursor.test.ts); main.ts owns the module-level state and
 * the fetch/socket wiring.
 */

import type { ChatMessage } from './types';
import { normalizeSubmittedText } from './submitted-text';

/**
 * THE CLIENT'S HISTORY REDUCER — the whole of it.
 *
 * The journal is append-only and every record carries a monotonic `seq`, so the
 * page holds exactly ONE number: `watermark` ("everything up to N is folded in").
 * A `/history` response answers "what follows N" plus the journal's high-water
 * `lastSeq`, and this function folds that answer into the two render arrays.
 *
 * THE RULES, and nothing beyond them:
 *
 *   lastSeq === 0            → the body is the whole truth (the messageLog
 *                              fallback, or a legacy transcript with no seqs):
 *                              replace the positional rows, keep the seq-less
 *                              ones the page owns (its optimistic echoes).
 *   lastSeq <  watermark     → the server restarted or the session changed and
 *                              `seq` restarted: the page's watermark describes a
 *                              DIFFERENT stream, so the body is replaced too.
 *   otherwise                → fold row by row, in stream order:
 *                                `clear-history`     → empty both arrays, then
 *                                                      watermark = row.seq
 *                                `seq > watermark`   → append, watermark = seq
 *                                anything else       → drop (already rendered)
 *                              and then watermark = lastSeq.
 *
 * A row with NO seq carries no position, so it is admitted unconditionally: an
 * optimistic echo, or a serve-lifetime line the server re-sends every time. The
 * caller (main.ts) owns the one ambiguity the server cannot settle for it — a
 * seq-less row repeated across two responses — with
 * {@link reconcileOptimisticUserRow}.
 *
 * A `clear-history` row already ON SCREEN is not re-folded: the arrays this
 * function returns are the ones it emptied. Only a row ABOVE the watermark is.
 */
export function applyHistoryRows<
  T extends { type?: string; seq?: number; label?: string; optimistic?: boolean; content?: string }
>(input: {
  /** Rows from the /history response, in stream order. */
  rows: readonly T[];
  /** The journal's high-water seq; 0 = "this body has no seqs". */
  lastSeq: number;
  /** The highest seq the page has folded in so far. */
  watermark: number;
  /** The chat log as it stands. */
  messages: readonly T[];
  /** The teammate accordion as it stands. */
  teammateMessages: readonly T[];
}): { messages: T[]; teammateMessages: T[]; watermark: number } {
  const { rows, lastSeq, watermark, messages, teammateMessages } = input;
  const isTeam = (r: T): boolean => r.label?.startsWith('@') === true;
  const isPositional = (r: T): boolean => typeof r.seq === 'number' && Number.isFinite(r.seq);
  // SEQ-LESS PAGE-OWNED ROWS: an optimistic echo the server has not journaled
  // yet. No response can position it, so only a replacement can carry it.
  const pendingEchoes = messages.filter((m) => m.optimistic === true);

  // THE BODY DESCRIBES A DIFFERENT STREAM than the watermark does: no positions
  // at all (messageLog fallback / legacy transcript), or `seq` restarted under a
  // server restart or a session change. Replace instead of folding.
  if (lastSeq === 0 || lastSeq < watermark) {
    const body = rows.filter(isPositional);
    return {
      messages: [...body.filter((r) => !isTeam(r)), ...pendingEchoes],
      teammateMessages: [...body.filter(isTeam)],
      watermark: lastSeq
    };
  }

  // FOLD, in stream order.
  const next = [...messages];
  const nextTeam = [...teammateMessages];
  let cursor = watermark;
  for (const r of rows) {
    const seq = isPositional(r) ? (r.seq as number) : undefined;
    // A CLEAR MARKER IS NEVER RENDERED. The page renders the ROWS a clear
    // removed, not the event: `type:'clear-history'` means "everything before
    // this seq is gone", so it empties both arrays and advances the watermark
    // past every record it cut. It is tested BEFORE the already-rendered check
    // on purpose — a clear whose own seq the page happens to hold still has to
    // empty what the page drew before it.
    if (r.type === 'clear-history') {
      if (seq !== undefined && seq > cursor) cursor = seq;
      next.length = 0;
      nextTeam.length = 0;
      continue;
    }
    if (seq !== undefined) {
      if (seq <= cursor) continue; // already rendered
      if (isTeam(r)) nextTeam.push(r);
      else next.push(r);
      cursor = seq;
      continue;
    }
    // NO POSITION. A serve-lifetime line repeats on every response — keep one.
    // An optimistic echo is the page's own; it is left to the caller's
    // reconcileOptimisticUserRow, which is the only place with the send context.
    const repeatedLiveRow = r.optimistic !== true && next.some((m) => !isPositional(m) && m.content === r.content);
    if (!repeatedLiveRow) next.push(r);
  }
  return { messages: next, teammateMessages: nextTeam, watermark: lastSeq };
}

/**
 * Highest journal `seq` in a row set, or 0 when none carry one.
 *
 * Used to adopt a /history snapshot: a 200 replaces the whole visible log, so
 * its maximum IS "everything this page has now rendered". Legacy rows predating
 * the field contribute nothing — they have no identity to compare, and claiming
 * a position for them would let the page believe it had seen records it had not.
 */
export function maxSeqOf(messages: readonly ChatMessage[]): number {
  let max = 0;
  for (const m of messages) {
    if (typeof m.seq === 'number' && Number.isFinite(m.seq) && m.seq > max) max = m.seq;
  }
  return max;
}

/**
 * Replace the OLDEST optimistic user echo with the journaled user row.
 *
 * WHY THIS EXISTS: the client pushes a local echo on send (see sendInput), and
 * the server separately journals that submission and broadcasts the row back
 * carrying a `seq`. Those are the same submission, but the cursor gate cannot
 * dedupe them — the local echo has no journal identity to compare. So the sender
 * rendered their own prompt twice. Found by a real-machine run, not by any unit
 * test: every unit test drives one side or the other, never both.
 *
 * Rule: the journaled row WINS (it is the durable copy, and the one /history
 * replays) and it takes the oldest echo's POSITION, so the line does not jump
 * down the log. Only user rows are eligible — an assistant reply can never be the
 * echo of a user submission.
 *
 * @param messages - the current chat rows, in render order
 * @param incoming - a row just received from the socket
 * @returns the new array, or null when there is nothing to reconcile (the caller
 *          then appends normally)
 */
export function reconcileOptimisticUserRow<T extends { type: string; optimistic?: boolean; content?: string }>(
  messages: readonly T[],
  incoming: T
): T[] | null {
  if (incoming.type !== 'user') return null;
  if (incoming.optimistic === true) return null; // an echo cannot reconcile an echo
  // MATCH BY CONTENT FIRST, THEN BY AGE. Journal order is NOT typing order: a
  // steering note is journaled the moment it is submitted while the query that
  // preceded it is journaled only at PROMPT, so the steer row arrives first. An
  // oldest-first match therefore pairs it with the QUERY's echo, and the two
  // bubbles swap their text until the second frame lands (the user sees their
  // query replaced by the note). The echo whose text equals the incoming row is
  // the one this row belongs to; oldest-first stays as the fallback for an echo
  // whose text the projection rewrote.
  const byContent = messages.findIndex((m) => m.optimistic === true && m.content === incoming.content);
  const echoIndex = byContent >= 0 ? byContent : messages.findIndex((m) => m.optimistic === true);
  if (echoIndex < 0) {
    // NO OPTIMISTIC ECHO ON THIS PAGE (a second tab, or a page reloaded while
    // the submission was in flight). The DURABLE copy is already on screen, so
    // an incoming seq-less row repeating that text is a stale duplicate of a
    // row whose identity the page already holds — DROP it. It must never
    // replace the durable row: splicing a seq-carrying row out for a seq-less
    // copy destroys the journal identity the snapshot merge, the in-store seq
    // gate and the chatlog cache all depend on.
    const seq = (incoming as unknown as { seq?: number }).seq;
    if (typeof seq === 'number' || incoming.content === undefined) return null;
    const dupOnScreen = messages.some(
      (m) => m.type === 'user' && m.content === incoming.content && m.optimistic !== true
    );
    // DROP THE INCOMING ROW, KEEP THE ONE ON SCREEN. Returning a filtered list
    // here deleted the DURABLE row along with the duplicate (one prompt, two
    // bubbles became no bubbles). `null` is the module's "append normally"
    // answer, so the caller must learn about a suppression differently: the
    // caller is `reconcileOptimisticUserRow`'s only consumer, and it treats a
    // non-null result as "the log is now this". Suppression therefore returns
    // the CURRENT list unchanged, which is the same thing but keeps the
    // identity: no row is added, nothing is removed.
    if (!dupOnScreen) return null;
    return [...messages];
  }
  const next = [...messages];
  next.splice(echoIndex, 1, incoming);
  return next;
}

/**
 * Advance the watermark with a live frame's `seq` — MONOTONIC.
 *
 * Never rewinds, because delivery order is not guaranteed relative to the
 * snapshot: a frame for a record the snapshot already contained arrives after
 * the snapshot adopted its seq. Rewinding would make the next comparison see a
 * "gap" that does not exist and re-fetch on every socket open. A frame with no
 * usable `seq` (a prompt/steering/mode/running state frame, or a malformed one)
 * is not a journal position and leaves the cursor alone.
 */
export function advanceCursor(cursor: number, seq: number | undefined): number {
  if (typeof seq !== 'number' || !Number.isFinite(seq) || seq <= cursor) return cursor;
  return seq;
}

/**
 * Does a live frame still need applying, or is it already rendered?
 *
 * Returns TRUE when the frame carries a journal position at or below the
 * watermark — i.e. the page has that row (it came from the snapshot, or from a
 * frame already applied) and applying it again would duplicate it. A frame with
 * NO seq (prompt / steering / mode / running state) is not a journal position
 * and is always allowed: those frames carry state the watermark says nothing
 * about.
 */
export function isAlreadyRendered(cursor: number, seq: number | undefined): boolean {
  return typeof seq === 'number' && Number.isFinite(seq) && seq <= cursor;
}

/**
 * Was a snapshot row already on screen before this snapshot was adopted?
 *
 * The watermark alone cannot answer this: it is a HIGH-WATER mark, so
 * `seq <= cursor` is true for every row of a log the page has been following —
 * the overlap between a snapshot and what the page already rendered is not "at
 * or below the cursor", it is "the page already holds this exact seq". A second
 * reader of the same cursor therefore needs the row set: `already` is the seqs
 * present in the live log before the snapshot was merged.
 *
 * The distinction matters in one concrete place: a row this page rendered from
 * a LIVE frame is in `already`, and if that frame arrived while the snapshot was
 * still in flight, `mergeSnapshot` re-appends it only when it outran the
 * snapshot's maximum. Counting it as "new" makes a caller re-append what the
 * merge already carried — the duplicated bubble.
 */
export function wasRenderedBefore(
  snapshotRow: { seq?: number },
  cursor: number,
  already: ReadonlySet<number>
): boolean {
  const seq = snapshotRow.seq;
  if (typeof seq !== 'number' || !Number.isFinite(seq)) return true; // no identity — never a "new" row
  return seq <= cursor && already.has(seq);
}

/**
 * Did the LAST `/clear` remove this row?
 *
 * `clearBoundarySeq` comes from the `/history` payload (`computeClearBoundarySeq`
 * in serve-history.ts), computed from the SAME `lastClearIndex` cut the body
 * already reflects: every record at or below it was cleared away, and every
 * post-clear row carries a strictly higher `seq` (the marker consumed one).
 *
 * WHY A SERVER-STATED BOUNDARY AND NOT A PAGE-LOCAL EPOCH: the old gate compared
 * against `lastRenderedSeq` captured when the live `clear-history` frame
 * arrived. A page that never saw that frame — a SECOND TAB, a sleeping tab, a
 * page reloaded after the clear, anything that HYDRATED from IndexedDB — had no
 * epoch at all, so it re-adopted the whole cleared conversation from its own
 * stale snapshot and wrote it back to the cache: the resurrection was sticky.
 * A boundary that arrives WITH every snapshot survives hydration by
 * construction.
 *
 * `<= 0` means "no clear stated" (or a transcript with no seqs) — nothing is
 * ever cleared, which keeps the pre-clear behaviour for older servers.
 */
export function isClearedByBoundary(seq: number | undefined, clearBoundarySeq: number): boolean {
  // Still load-bearing: message-dispatch's live frame gate compares a late
  // frame against the epoch the page recorded for the last clear it saw.

  if (!(clearBoundarySeq > 0)) return false;
  return typeof seq === 'number' && Number.isFinite(seq) && seq <= clearBoundarySeq;
}

/**
 * Drop every row the last `/clear` removed.
 *
 * Applied to BOTH sides of the snapshot merge — the incoming body and the live
 * tail already in the store — because either side can carry pre-boundary rows: a
 * stale hydrated snapshot (the BLOCKER) on the live side, and a body read before
 * the boundary on the other. Filtering both makes "cleared" a property of the
 * row rather than of which path it arrived on, so there is no epoch left to get
 * out of step with the server.
 *
 * Rows without a `seq` are KEPT: they carry no journal position, so the boundary
 * says nothing about them, and dropping them would silently delete content the
 * server never cut (a legacy row, a serve-lifetime fallback row).
 */
export function withoutClearedRows<T extends { seq?: number }>(rows: readonly T[], clearBoundarySeq: number): T[] {
  if (!(clearBoundarySeq > 0)) return [...rows];
  return rows.filter((m) => !isClearedByBoundary(m.seq, clearBoundarySeq));
}

/**
 * ADOPT a `/history` snapshot: filter the last `/clear` out of BOTH sides, then
 * merge the live tail.
 *
 * This is the ONE decision `fetchHistory` makes, extracted so the test suite can
 * drive the production code path instead of re-implementing it (a lookalike test
 * keeps passing while production drifts).
 *
 * WHY BOTH SIDES: `live` is the store's CURRENT rows. A page that hydrated from
 * IndexedDB — a second tab, a sleeping tab, a page reopened after the clear —
 * holds the PRE-clear conversation there, and it never received the
 * `clear-history` frame, so nothing else tells it those rows are gone. Filtering
 * only the incoming body leaves the stale rows to be re-appended as "the live
 * tail" by {@link mergeSnapshot}, and the next persist writes them back to the
 * cache: the resurrection is sticky. This function is where the BLOCKER dies.
 *
 * @param snapshot     the /history body rows, already stripped of non-chat types
 * @param live         the rows currently in the store
 * @param boundarySeq  `clearBoundarySeq` from the payload (0 = no clear stated)
 * @returns the rows to install, in render order
 */
export function adoptSnapshot<T extends { seq?: number }>(
  snapshot: readonly T[],
  live: readonly T[],
  boundarySeq: number
): T[] {
  const snapshotRows = withoutClearedRows(snapshot, boundarySeq);
  const liveRows = withoutClearedRows(live, boundarySeq);
  return mergeSnapshot(snapshotRows, liveRows);
}

/**
 * Merge a /history snapshot with the live frames that outran it.
 *
 * `snapshot` is the body of a 200 read while the socket was already open; frames
 * applied during that round-trip are in `live` but cannot be in `snapshot`.
 * Replacing the log with the snapshot alone would splice the newest rows away.
 *
 * Sound because the projection is pure per record over an append-only stream
 * (see serve-history.ts): every snapshot row is also in `live`, and `live` may
 * hold a tail the snapshot lacks. A row without a seq cannot be positioned
 * against the snapshot — "no seq ⇒ not mine to keep", which keeps this from
 * resurrecting a stale optimistic bubble the server has already reconciled.
 *
 * THE ONE EXCEPTION IS A CLEAR: the projection DOES cut there now, so this merge
 * is only sound once the cleared rows are gone from BOTH sides. Callers must
 * filter with {@link withoutClearedRows} FIRST, using the snapshot's
 * `clearBoundarySeq` — a pre-clear row is not a "live tail the snapshot lacks",
 * and re-appending it is exactly the resurrection this merge used to cause.
 *
 * @returns the snapshot rows followed by the outran live rows, in live order
 */
export function mergeSnapshot<T extends { seq?: number }>(snapshot: readonly T[], live: readonly T[]): T[] {
  let snapshotMax = 0;
  for (const m of snapshot) {
    const seq = m.seq;
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > snapshotMax) snapshotMax = seq;
  }
  // Dedupe by seq: a row can legitimately appear in BOTH the snapshot and the
  // live tail — a live frame rendered while the 200 was in flight, for a record
  // the snapshot already contained, leaves the same seq on both sides. Keeping
  // both drew the same bubble twice (identical id, timestamp and seq). The
  // snapshot copy wins (it is the body the server just produced); a live row is
  // appended only when the snapshot does not already carry its seq.
  const seen = new Set<number>();
  for (const m of snapshot) {
    if (typeof m.seq === 'number' && Number.isFinite(m.seq)) seen.add(m.seq);
  }
  const outran = live.filter((m) => {
    const seq = m.seq;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) return false;
    if (seq <= snapshotMax || seen.has(seq)) return false;
    seen.add(seq); // guard against a live row repeated within the tail itself
    return true;
  });
  return [...snapshot, ...outran];
}

/**
 * Collapse rows that share a journal `seq` — including a duplicate INSIDE one
 * body. {@link mergeSnapshot} removes the body-versus-live overlap; it cannot
 * help when the body itself repeats a record (a corrupt read), which would
 * render the same bubble twice. The FIRST occurrence wins: the projection is a
 * pure function of each record, so both copies are the same row.
 *
 * Rows without a `seq` carry no identity and are all kept, in order.
 */
export function dedupeBySeq<T extends { seq?: number }>(rows: readonly T[]): T[] {
  const seen = new Set<number>();
  const out: T[] = [];
  for (const r of rows) {
    const seq = r.seq;
    if (typeof seq === 'number' && Number.isFinite(seq)) {
      if (seen.has(seq)) continue;
      seen.add(seq);
    }
    out.push(r);
  }
  return out;
}

/**
 * Re-attach the PAGE-OWNED rows a snapshot cannot represent.
 *
 * `mergeSnapshot` drops every seq-less live row ("no seq ⇒ not mine to keep"),
 * which is right for the merge but wrong for the caller that owns one: the
 * sender's optimistic echo has no journal identity until the server broadcasts
 * the journaled row, so a /history 200 landing in that window would erase the
 * line the user just sent.
 *
 * DROP RULE — ONE ECHO PER DURABLE ROW, counted. An echo is represented when the
 * adopted rows already carry a non-optimistic `user` row with the same submitted
 * text AND fewer echoes of that text than those rows: a repeated submission
 * ("did it work?") must keep its own echo, otherwise the pending second send is
 * consumed by the first send's durable row and vanishes. The text comparison is
 * {@link normalizeSubmittedText} on BOTH sides: the server keeps an agent row's
 * text verbatim (a closing tailslug included — it is marked, not deleted) and
 * strips only ANSI, so the echo's own closing tailslug has to be removed from the
 * comparison key on the page side too.
 *
 * CLEAR RULE: a `/clear` that came AFTER the echo was typed takes the echo with
 * the conversation it belonged to; a clear issued before typing must not swallow
 * the new send (see {@link horizonOfEchoes}).
 *
 * Everything still pending is appended at the tail, in send order, which is where
 * a not-yet-journaled submission belongs.
 */
export function reattachPendingEchoes<
  T extends { type?: string; content?: string; optimistic?: boolean; seq?: number }
>(adopted: readonly T[], pending: readonly T[], boundarySeq = 0, echoHorizonSeq = 0): T[] {
  if (boundarySeq > 0 && boundarySeq >= echoHorizonSeq) return [...adopted];
  const durableByText = new Map<string, number>();
  for (const row of adopted) {
    if (row.type !== 'user' || row.optimistic === true || row.content === undefined) continue;
    const key = normalizeSubmittedText(row.content);
    durableByText.set(key, (durableByText.get(key) ?? 0) + 1);
  }
  const out = [...adopted];
  for (const echo of pending) {
    if (echo.content === undefined) {
      out.push(echo);
      continue;
    }
    const key = normalizeSubmittedText(echo.content);
    const remaining = durableByText.get(key) ?? 0;
    if (remaining > 0) {
      durableByText.set(key, remaining - 1);
      continue;
    }
    out.push(echo);
  }
  return out;
}

/**
 * The journal `seq` the page had rendered when its OLDEST pending echo was
 * pushed.
 *
 * An echo has no seq of its own, so this is the only datum a later adoption can
 * use to decide whether a `/clear` came AFTER the submission (and must take the
 * echo with the conversation) or BEFORE it (and must leave the new send alone).
 * A clear that came before typing must not swallow the new send, so the horizon
 * is the OLDEST echo's: `boundarySeq >= horizon` means the clear covered it.
 */
export function horizonOfEchoes<T extends { seq?: number }>(echoes: readonly T[]): number {
  if (echoes.length === 0) return 0;
  let horizon = Number.POSITIVE_INFINITY;
  for (const echo of echoes) {
    const seq = typeof echo.seq === 'number' && Number.isFinite(echo.seq) ? echo.seq : 0;
    if (seq < horizon) horizon = seq;
  }
  return Number.isFinite(horizon) ? horizon : 0;
}

/**
 * THE ONE DECISION a `/history` 200 makes — for BOTH rendered surfaces.
 *
 * `fetchHistory` used to take this decision inline for the main log and replace
 * the teammate accordion wholesale. The accordion therefore had no live-tail
 * merge (a teammate frame arriving during the `ws.onopen` re-fetch was spliced
 * away) and no clear-boundary filter on its live side. The debug harness, which
 * had to replay "production", grew its OWN version.
 *
 * Main log: dedupe the body by seq, merge it against the live tail by identity
 * (the server's copy wins for a shared seq), then re-attach the page-owned
 * optimistic echoes the merge cannot represent. The clear boundary is applied
 * by {@link adoptSnapshot} to the body AND the live side, and again to the
 * echoes via their horizon (see {@link reattachPendingEchoes}).
 *
 * Teammate accordion: the same two steps plus its own live tail. A teammate
 * frame that arrived DURING the ws.onopen re-fetch is a legitimate tail row, not
 * something a snapshot may splice away.
 */
export function adoptHistorySnapshot<
  T extends { type?: string; content?: string; seq?: number; optimistic?: boolean }
>(input: {
  bodyMain: readonly T[];
  bodyTeam: readonly T[];
  liveMain: readonly T[];
  liveTeam: readonly T[];
  boundarySeq: number;
}): { messages: T[]; teammateMessages: T[]; pendingEchoes: T[] } {
  const { bodyMain, bodyTeam, liveMain, liveTeam, boundarySeq } = input;
  // Captured BEFORE the merge: after it, the merge has already dropped these
  // rows from the live side ("no seq ⇒ not mine to keep").
  const pendingEchoes = liveMain.filter((r) => r.optimistic === true);
  const messages = reattachPendingEchoes(
    adoptSnapshot(dedupeBySeq(bodyMain), liveMain, boundarySeq),
    pendingEchoes,
    boundarySeq,
    // The watermark the page had rendered when the OLDEST pending echo was
    // pushed: a clear at or above it came after the submission was typed.
    horizonOfEchoes(pendingEchoes)
  );
  const teammateMessages = adoptSnapshot(dedupeBySeq(bodyTeam), liveTeam, boundarySeq);
  return { messages, teammateMessages, pendingEchoes };
}
