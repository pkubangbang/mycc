/**
 * state-wal.ts - In-memory state log synced from a child process to the parent
 * that owns its record.
 *
 * The parent's picture of a teammate (status, terminal reason, delivery) used to
 * be assembled from notifications on TWO channels — a mailbox file the parent
 * could observe only through the wake it caused, and IPC it handled directly.
 * Nothing orders those two channels, so "the parent has not recorded the outcome
 * yet" and "the outcome never existed" were indistinguishable, and every attempt
 * to tell them apart was a guess about message timing.
 *
 * This module replaces the guess with a total order. Each side keeps a RING
 * buffer of the most recent state changes, every change carrying a monotone
 * `seq`. The child pushes a change and sends it; the parent pushes what it
 * receives and applies it. Because each element carries its own `seq`, the
 * parent can order, de-duplicate and back-fill a batch without trusting arrival
 * order — which is what makes the IPC notification "there are new records"
 * rather than "this is what happened". Dropping the notification costs latency,
 * never correctness; losing an entry from below the ring's floor costs the
 * parent the exact history it never saw.
 *
 * The admission rule is the one `adhoc/tm-liveness/RingSync.tla` states for a
 * reader: admit only the SMALLEST `seq` not already held, so what a reader
 * holds is always one unbroken prefix. A record that arrives above a hole is
 * NOT stored — storing it would leave a run whose order no reader can trust,
 * and the writer still holds it for the next replay.
 *
 * Nothing here touches disk. The state is the teammate's own internal state,
 * which lives exactly as long as the sync between the two processes does; a
 * ring buffer bounded to N entries is the whole retention policy, on both
 * sides, so memory cannot grow with a long-lived teammate.
 */

import type { TeammateStatus, TeammateTerminalReason, TeammateDelivery } from '../../types.js';

/**
 * Default ring capacity.
 *
 * Sized for the worst case of one wait: a status flip per phase plus its
 * terminal record, for a dozen teammates, with room for a stale cursor to
 * still find what it missed. It is a MEMORY bound, not a correctness one — the
 * reader degrades to "records below the floor are no longer visible", never to
 * a wrong answer.
 */
export const DEFAULT_RING_CAPACITY = 64;

/** One state change. `seq` is the total order; everything else is the payload. */
export type StateWalRecord = {
  /** Monotone per teammate, starting at 1. */
  seq: number;
  /** Wall clock, for diagnostics only — never used for ordering. */
  at: number;
  /** `status` is the phase transition, `terminal` closes the phase for good. */
  kind: 'status' | 'terminal';
  status?: TeammateStatus;
  reason?: TeammateTerminalReason;
  delivery?: TeammateDelivery;
};

/** A record that survived validation, kept with its parsed shape. */
export type ParsedStateWalRecord = StateWalRecord;

/** What a caller may append; `seq` and `at` are assigned by the ring. */
export type StateWalDraft = Omit<StateWalRecord, 'seq' | 'at'>;

/**
 * The closed vocabulary a record may carry.
 *
 * Written out rather than imported so the log's own contract is pinned by the
 * module that reads it: a record naming a status this module has never heard of
 * is not a state change, it is a corrupt or foreign entry. Widening
 * `TeammateStatus` without widening this list fails `state-wal.test.ts` on
 * purpose.
 */
const STATUSES: readonly TeammateStatus[] = ['working', 'idle', 'holding', 'shutdown', 'failed'];
const REASONS: readonly TeammateTerminalReason[] = ['completed', 'blocked', 'gave_up'];
const DELIVERIES: readonly TeammateDelivery[] = ['delivered', 'failed'];

/**
 * TRUE when `value` is a well-formed record.
 *
 * `seq` must be a positive integer: a fractional or non-finite value would let
 * two records tie or slip past a cursor comparison, and the ring's ordering is
 * the only thing standing in for message order.
 */
export function isStateWalRecord(value: unknown): value is StateWalRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  if (typeof r.seq !== 'number' || !Number.isInteger(r.seq) || r.seq < 1) return false;
  if (r.kind !== 'status' && r.kind !== 'terminal') return false;
  if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return false;
  if (r.kind === 'status') {
    return STATUSES.includes(r.status as TeammateStatus);
  }
  return REASONS.includes(r.reason as TeammateTerminalReason) && DELIVERIES.includes(r.delivery as TeammateDelivery);
}

/**
 * A bounded, ordered log of state changes for ONE teammate.
 *
 * Both sides hold one: the child appends its own changes, the parent admits
 * what it receives. Admission is total-order-safe under duplication (a `seq`
 * already present is refused) so a retransmitted batch cannot double-apply a
 * transition.
 */
export class RingStateLog {
  /** Newest last, in strictly ascending `seq`. A plain array: capacity is a few dozen. */
  private entries: StateWalRecord[] = [];
  /** The position: `seq` of the last admitted record, 0 when empty. */
  private position = 0;

  constructor(private readonly capacity: number = DEFAULT_RING_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`RingStateLog capacity must be a positive integer, got ${capacity}`);
    }
  }

  /** Number of entries currently retained. */
  get size(): number {
    return this.entries.length;
  }

  /** Highest `seq` admitted — the position a reader is at. */
  get lastSeq(): number {
    return this.position;
  }

  /**
   * `seq` of the oldest retained entry, or 0 when the log is empty.
   *
   * This is the floor a cursor can fall below: once it does, the records between
   * the cursor and the floor are gone, and a reader must be told so rather than
   * being handed a silently truncated history.
   */
  get firstSeq(): number {
    return this.entries.length > 0 ? this.entries[0].seq : 0;
  }

  /**
   * Assign the next `seq` and store a locally produced change.
   *
   * Returns the record so the caller can put exactly what it stored on the
   * wire. Storage and transmission are one act: a change that reached the
   * receiver but not the sender's own ring would make the two sides disagree
   * about what the sender has done.
   */
  append(draft: StateWalDraft): StateWalRecord {
    const record: StateWalRecord = { ...draft, seq: this.position + 1, at: Date.now() };
    this.position = record.seq;
    this.admit(record);
    return record;
  }

  /**
   * Admit a change that arrived from the other side.
   *
   * Only `lastSeq + 1` is accepted. Anything already held (`<= lastSeq`) is a
   * retransmission and changes nothing; anything ABOVE `lastSeq + 1` is a
   * successor whose predecessor this reader never saw, and storing it would put
   * a hole in the run every later read has to step around. It is refused, NOT
   * remembered: the record is still in the writer's ring, and the next replay
   * of the full batch hands it over together with the predecessors it is missing.
   *
   * A batch is therefore admitted in `seq` order — out-of-order arrival within
   * one batch costs nothing, out-of-order arrival ACROSS batches costs one
   * replay, and neither costs correctness.
   */
  accept(record: StateWalRecord): boolean {
    if (!isStateWalRecord(record)) return false;
    if (record.seq !== this.lastSeq + 1) return false;
    this.position = record.seq;
    this.admit(record);
    return true;
  }

  /**
   * Admit a whole batch that arrived from the other side.
   *
   * The batch is ordered by `seq` before admission, not taken in arrival order:
   * a reordered batch must still be applied, and admitting it in arrival order
   * would refuse the genuine predecessor of a record that happened to arrive
   * first.
   */
  acceptBatch(records: readonly StateWalRecord[]): StateWalRecord[] {
    const accepted: StateWalRecord[] = [];
    const pending = records.filter((record) => isStateWalRecord(record));
    pending.sort((a, b) => a.seq - b.seq);
    for (const record of pending) {
      if (this.accept(record)) accepted.push(record);
    }
    return accepted;
  }

  private admit(record: StateWalRecord): void {
    this.entries.push(record);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
  }

  /**
   * Every retained record with `seq` greater than `cursor`, oldest first.
   *
   * The result is what the log can still account for, never a claim about what
   * happened: when `cursor` is below {@link firstSeq}, the entries in between
   * have been overwritten and no reader can recover them from this log.
   */
  readSince(cursor: number): StateWalRecord[] {
    return this.entries.filter((entry) => entry.seq > cursor);
  }

  /**
   * TRUE when `cursor` is older than anything this log still holds — the caller
   * has missed entries it will never see and must not treat silence as "nothing
   * happened".
   */
  hasLostHistory(cursor: number): boolean {
    return this.entries.length > 0 && cursor < this.firstSeq - 1;
  }

  /**
   * The suffix a replayer must hand to the parent that sits at `cursor`.
   *
   * This is the REPLAY channel's answer, and it is deliberately explicit about
   * the one state a bare suffix cannot express. An empty suffix means one of
   * exactly two things:
   *
   *   - `lost: false` — nothing happened after `cursor`; the parent is caught
   *     up and may conclude "nothing" (C5: `wseq - 1 == cursor`).
   *   - `lost: true` — records between `cursor` and the ring's floor were
   *     overwritten. The empty suffix is then NOT evidence of silence, and a
   *     parent that read it as "nothing" would state a fact it cannot have.
   *
   * The flag is returned instead of being folded into the records because no
   * record can carry it: the history that would prove it is the history that
   * is gone.
   */
  replaySince(cursor: number): { records: StateWalRecord[]; lost: boolean; nextSeq: number } {
    return {
      records: this.readSince(cursor),
      lost: this.hasLostHistory(cursor),
      nextSeq: this.lastSeq + 1
    };
  }

  /** Drop everything. Used when a name is reused by a new incarnation. */
  clear(): void {
    this.entries = [];
    this.position = 0;
  }
}
