/**
 * serve-history.ts - chat-history reconstruction for the /history endpoint
 *
 * Pure functions that take their data sources (the parsed journal records and
 * the in-memory messageLog) as parameters, so the projection can be reasoned
 * about and tested without importing the heavy serve-hub.ts module graph
 * (Express + Vite + agent-io).
 *
 * THE JOURNAL IS THE PROTOCOL. The transcript is an append-only JSONL file and
 * JsonlTranscriptWriter stamps a monotonic `seq` on every record, so a client
 * never needs the server to describe a row set: it holds "everything up to seq
 * N" and asks for what follows. /history answers exactly that question.
 *
 * History is reconstructed from TWO sources:
 *
 * 1. The triologue JSONL transcript — assistant/tool/system turns AND the
 *    genuine user bubbles. The transcript is the SINGLE SOURCE OF TRUTH for
 *    what the user typed: every real submission is journaled there as a
 *    user-input record (kind 'user'|'steer', or a marker-bearing 'new' piece).
 *    Injected system notes ([REMINDER]/[HINT]/[WRAP_UP] etc.) are 'merge'
 *    fragments or unmarked 'new' user pieces and are SKIPPED, so they never
 *    render as user input. Because the transcript is written on every turn
 *    (terminal mode included), a query survives a page refresh, a serve
 *    restart, and a page close — no serve-only side file is involved.
 *
 * 2. The in-memory messageLog (serve-lifetime lines: banner, uploads,
 *    serve-only notes) — used ONLY while the transcript holds no records, as the
 *    first-paint fallback before the first journal write. Its rows carry no
 *    `seq`, which is why /history reports lastSeq 0 for that case: the client
 *    then treats the body as the whole truth.
 */
import { stripAnsi } from './serve-utils.js';
import type { CardMessage, LogEntry } from './serve-types.js';
import { isAskKind } from '../loop/question-center.js';
import { readTranscript, type DisplayNote, type TranscriptRecord } from '../loop/triologue/transcript.js';

/** Map a journal role onto the chat row's `type`. */
function roleToType(role: string): LogEntry['type'] {
  if (role === 'user') return 'user';
  if (role === 'assistant') return 'result';
  return 'log';
}

/**
 * The row LABEL a role carries on /history.
 *
 * An assistant turn projects to type 'result', and the client hides unlabelled
 * non-user rows when the verbose-log toggle is off — so an unlabelled assistant
 * turn would erase every agent reply from a reload. The live broadcast labels
 * it too. `user` rows are right-aligned and need no label.
 */
function roleToLabel(role: string): string | undefined {
  if (role === 'assistant') return 'assistant';
  return undefined;
}

/**
 * Project a journal record onto a chat row, or null when the record is not a
 * display event.
 *
 * THE RULE: this decision is a pure function of the record ALONE. A record may
 * be "not a display event" (a merge fragment, a compact marker, a role-less
 * injected note). It may never be "a display event we retracted because a later
 * record said so" — retraction is stated by the `clear` event itself, which IS a
 * display event and projects to its own row so the client can fold it in stream
 * order.
 *
 * `knownTimestamp` carries the emission-order timestamp inheritance: an
 * untimestamped legacy line inherits the last POSITIVE timestamp seen before it,
 * so it can never claim "epoch 0". A leading untimestamped run stays at 0.
 */
/** Upper bound for one path-scope text field on the wire. */
const MAX_PATH_SCOPE_TEXT = 1024;

/**
 * Rebuild a card's `pathscope` ask from UNTRUSTED journal/broadcast input.
 *
 * The journal is a file on disk and the card travels to every client, so the
 * payload is re-projected member by member (control characters stripped, text
 * length-capped) instead of spread wholesale — the same rule every other card
 * field follows. A payload with no usable segments projects to undefined, and
 * the card renders as a plain text question.
 */
function projectPathScope(raw: unknown): NonNullable<LogEntry['card']>['pathscope'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const ask = raw as { requestedPath?: unknown; tool?: unknown; segments?: unknown };
  if (typeof ask.requestedPath !== 'string' || !Array.isArray(ask.segments)) return undefined;
  const text = (value: unknown, cap = MAX_PATH_SCOPE_TEXT): string =>
    stripAnsi(typeof value === 'string' ? value : '').slice(0, cap);
  const segments = ask.segments
    .filter((seg): seg is Record<string, unknown> => !!seg && typeof seg === 'object')
    .map((seg) => ({
      label: text(seg.label),
      prefix: text(seg.prefix),
      terminal: seg.terminal === true
    }))
    .filter((seg) => seg.label !== '');
  if (segments.length === 0) return undefined;
  return {
    requestedPath: text(ask.requestedPath),
    tool: text(ask.tool, 64),
    segments
  };
}

export function projectDisplayRecord(record: TranscriptRecord, knownTimestamp?: number): LogEntry | null {
  const seq = typeof record.seq === 'number' ? record.seq : undefined;
  const stamp = (row: LogEntry): LogEntry => {
    if (typeof record.timestamp === 'number' && record.timestamp > 0) {
      row.timestamp = record.timestamp;
    } else if (knownTimestamp !== undefined) {
      row.timestamp = knownTimestamp;
    } else {
      row.timestamp = 0;
    }
    if (seq !== undefined) row.seq = seq;
    return row;
  };

  const note = record.kind === 'note' ? (record.note as DisplayNote | undefined) : undefined;
  if (note) {
    // Synthetic notes are operational-only: both surfaces hide them, and the
    // client cannot (a labelled row always shows), so drop it HERE.
    if (note.synthetic) return null;
    // TERMINAL ECHO of a journaled message: the same paragraph is already a
    // message record (kind 'new') that projects to its own row, so drawing this
    // one too would render every agent reply twice after a reload.
    if (note.echoOf === 'message') return null;
    // A CARD is a note carrying a `card` payload: an interactive widget that
    // must survive a reload exactly like chat text does. It is journaled as a
    // note (one record, one row) rather than replayed from the serve-lifetime
    // log, so a pending card cannot silently vanish and leave the agent blocked
    // on a question the browser can no longer show.
    const card = note.card as Partial<CardMessage> | undefined;
    if (card) {
      // Rebuilt field-by-field, not spread: the file is untrusted input, so the
      // row can carry ONLY the members of the card contract — a stray extra key
      // in the journal must not reach the client's renderer.
      //
      // Card rows carry only `content`: CardItem renders `card.query`, so this
      // row's text is never drawn. The card's own text is a QUESTION the user
      // answers, never a model declaration about the turn.
      return stamp({
        type: 'card',
        content: stripAnsi(note.text),
        card: {
          type: 'card',
          cardId: card.cardId,
          ...(card.questionId !== undefined ? { questionId: card.questionId } : {}),
          query: card.query,
          kind: card.kind,
          ...(card.options !== undefined ? { options: card.options } : {}),
          ...(card.initialContent !== undefined ? { initialContent: card.initialContent } : {}),
          ...(card.placeholder !== undefined ? { placeholder: card.placeholder } : {}),
          ...(projectPathScope(card.pathscope) !== undefined ? { pathscope: projectPathScope(card.pathscope) } : {})
        } as LogEntry['card']
      });
    }
    const type = note.level === 'error' ? 'error' : note.level === 'warn' ? 'warn' : 'log';
    const row: LogEntry = { type, content: stripAnsi(note.text), label: note.tool };
    if (note.detail) row.detail = note.detail;
    if (note.crossroad) row.crossroad = note.crossroad as LogEntry['crossroad'];
    return stamp(row);
  }
  // THE /clear EVENT. It is a record in the append-only journal, stamped with
  // its own `seq` by JsonlTranscriptWriter, so it projects like any other
  // display event: one row carrying the identity a client needs to truncate its
  // own log. This is the WHOLE representation of a clear on the wire — no
  // boundary field accompanies the body.
  if (record.kind === 'clear') return stamp({ type: 'clear-history', content: '' });
  // compact / rollback / segment-archive are observable marks that do not
  // retract anything, so they are not display events. Neither are merge
  // fragments (they mutate an already-journaled message).
  if (record.kind === 'compact' || record.kind === 'rollback' || record.kind === 'segment-archive') {
    return null;
  }
  if (record.kind === 'merge') return null;
  const role = typeof record.role === 'string' ? record.role : undefined;
  if (role === undefined) return null; // injected/role-less record — not a bubble
  if (role === 'user' && record.user_origin !== true) return null; // injected note
  // Steering DELIVERY: the query PROMPT journaled when a parked wait was
  // resolved with steering notes. Those notes were journaled at submission time
  // as their own `'steer'` rows — that row IS this utterance's user bubble — so
  // rendering this second row would draw the same message twice. Gated on an
  // explicit flag, never on content equality (a user may legitimately repeat
  // themselves). The record still reaches every model-side projection.
  if (record.steer_delivery === true) return null;
  if (role === 'tool') return null; // tool activity is shown as brief notes, not raw results
  if (typeof record.content !== 'string' || record.content === '') return null;
  // Verbatim content: the journal record and the chat row both carry the
  // model's text as written. A CLOSING end keyword is drawn as a capsule tag by
  // the client at RENDER time — the wire carries no display fields, so the row
  // is a plain content string on every surface (live, /history, replay).
  const row: LogEntry = { type: roleToType(role), content: stripAnsi(record.content) };
  const label = roleToLabel(role);
  if (label !== undefined) row.label = label;
  if (typeof record.label === 'string') row.label = record.label;
  if (typeof record.detail === 'string') row.detail = record.detail;
  // A journaled CARD is a widget the user can still answer, so the row must carry
  // the card contract and survive a reload. Rebuilt field-by-field, never spread:
  // the file is untrusted input, so a stray extra key must not reach the client.
  if (record.type === 'card' && record.card) {
    const card = record.card as Partial<CardMessage>;
    row.type = 'card';
    row.card = {
      type: 'card',
      cardId: card.cardId ?? '',
      ...(card.questionId !== undefined ? { questionId: card.questionId } : {}),
      query: card.query ?? '',
      // An unknown kind from a hand-edited journal degrades to a plain input
      // card: the client renders `query` as text and offers the free-text box,
      // which is the only control that needs no declared choices.
      kind: isAskKind(card.kind) ? card.kind : 'input',
      ...(card.options !== undefined ? { options: card.options } : {}),
      ...(card.initialContent !== undefined ? { initialContent: card.initialContent } : {}),
      ...(card.placeholder !== undefined ? { placeholder: card.placeholder } : {}),
      ...(projectPathScope(card.pathscope) !== undefined ? { pathscope: projectPathScope(card.pathscope) } : {})
    };
  }
  return stamp(row);
}

/**
 * Project the WHOLE journal onto chat rows.
 *
 * One pass, no cut: the order of the output is file order, and every record that
 * is a display event becomes a row. A `/clear` becomes a `clear-history` row in
 * its stream position, which is what lets a client truncate its own log without
 * the server shipping a second description of the same fact.
 */
export function projectDisplayRecords(records: readonly TranscriptRecord[]): LogEntry[] {
  const rows: LogEntry[] = [];
  let knownTimestamp: number | undefined;
  for (const record of records) {
    const row = projectDisplayRecord(record, knownTimestamp);
    if (typeof record.timestamp === 'number' && record.timestamp > 0) {
      knownTimestamp = record.timestamp;
    }
    if (row) rows.push(row);
  }
  return rows;
}

/** Highest `seq` in a parsed record set (0 when none carry one). */
export function maxSeqOfRecords(records: readonly TranscriptRecord[]): number {
  let max = 0;
  for (const r of records) {
    if (typeof r.seq === 'number' && Number.isFinite(r.seq) && r.seq > max) max = r.seq;
  }
  return max;
}

/** One /history response: the rows after `since`, and the journal's high-water seq. */
export interface HistoryPayload {
  /** Rows after `since` (or the whole body when `lastSeq` is 0). */
  rows: LogEntry[];
  /**
   * The highest `seq` over ALL records — the client's next watermark. It is
   * deliberately taken from records, not from rows: control, merge and
   * synthetic records consume a `seq` while producing no row, so row space is
   * sparse.
   *
   * 0 is the "no positional journal" sentinel: the messageLog fallback has no
   * seqs, and legacy rows predate the field. A client that sees 0 treats `rows`
   * as the whole truth.
   */
  lastSeq: number;
}

/**
 * Decide one /history response from one read of the journal.
 *
 * The client holds "everything up to seq N" and asks for the rest; the only
 * question is whether this journal can answer that at all. It cannot when it
 * holds no records (the serve-lifetime fallback is then the only source) or when
 * any projected row lacks a `seq` (a legacy record would be invisible to a
 * `seq >` filter and could never be delivered again). Both cases answer with the
 * whole body and `lastSeq: 0`.
 *
 * Otherwise the rows a live client cannot already hold are the appended tail,
 * and the serve-lifetime lines (which carry no seq and therefore no position)
 * travel every time — the client keeps them aside from its watermark and
 * re-renders them at the head.
 */
export function selectHistoryPayload(
  records: readonly TranscriptRecord[],
  messageLog: readonly LogEntry[],
  since: number
): HistoryPayload {
  if (records.length === 0) return { rows: [...messageLog], lastSeq: 0 };
  const rows = projectDisplayRecords(records);
  if (rows.some((r) => typeof r.seq !== 'number')) return { rows, lastSeq: 0 };
  const lastSeq = maxSeqOfRecords(records);
  const live = [...messageLog];
  if (!(since > 0)) return { rows: [...live, ...rows], lastSeq };
  return { rows: [...live, ...rows.filter((r) => (r.seq as number) > since)], lastSeq };
}

/**
 * Parse the `since` query parameter: a non-negative integer, or 0 when absent,
 * malformed or negative.
 *
 * A missing parse is NOT "no rows after 0" — it is "the client stated no
 * watermark", and answering with an empty delta would let a client believe it is
 * up to date while holding nothing.
 */
export function parseSince(raw: unknown): number {
  if (typeof raw !== 'string' || raw.trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/**
 * Read the whole transcript once. Callers that need rows AND the high-water seq
 * must take both from this single read: a second read could observe a later file
 * state and describe a body it does not accompany.
 *
 * Unreadable file → empty record list, i.e. the fallback path in
 * {@link selectHistoryPayload}.
 */
export function readTranscriptRecords(transcriptPath: string): TranscriptRecord[] {
  try {
    return readTranscript(transcriptPath).records;
  } catch {
    return []; // unreadable file → treat as not-yet-journaled
  }
}
