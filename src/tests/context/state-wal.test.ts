/**
 * state-wal — the ring-buffer state log, checked against the TLA+ proof.
 *
 * `adhoc/tm-liveness/REPORT-wal-sync.md` and `REPORT-tm-wal-sync-MASTER.md`
 * establish what an append-only log synced from child to parent has to be.
 * Each describe block below names the assertion it encodes; a test that cannot
 * be traced to one of them does not belong here.
 *
 * The proof's own discipline applies to these tests too: a configuration in
 * which an assertion HOLDS proves nothing unless some OTHER configuration
 * refutes it. So every "preserves" block is paired with the degenerate input
 * that breaks a naive implementation — duplicate delivery, reordering, a cursor
 * left below the ring's floor.
 */

import { describe, it, expect } from 'vite-plus/test';
import {
  RingStateLog,
  isStateWalRecord,
  DEFAULT_RING_CAPACITY,
  type StateWalRecord
} from '../../context/shared/state-wal.js';

function status(value: StateWalRecord['status'] = 'working', at = 1000): StateWalRecord {
  return { seq: 1, at, kind: 'status', status: value };
}

function terminal(seq: number, reason: StateWalRecord['reason'] = 'completed'): StateWalRecord {
  return { seq, at: 1000, kind: 'terminal', reason, delivery: 'delivered' };
}

// ============================================================================
// ReplayIsMonotone — the position only ever moves forward
// ============================================================================

describe('state-wal — ReplayIsMonotone', () => {
  it('assigns strictly increasing seq from the first append', () => {
    const log = new RingStateLog();

    log.append({ kind: 'status', status: 'working' });
    log.append({ kind: 'status', status: 'idle' });
    log.append({ kind: 'terminal', reason: 'completed', delivery: 'delivered' });

    expect(log.readSince(0).map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(log.lastSeq).toBe(3);
  });

  it('drops a record at or below the position instead of moving backwards', () => {
    const log = new RingStateLog();
    log.append({ kind: 'status', status: 'working' });
    log.append({ kind: 'status', status: 'idle' });

    // A retransmission of an already-applied entry, and a genuinely stale one.
    expect(log.accept({ ...status('working'), seq: 1 })).toBe(false);
    expect(log.accept({ ...status('working'), seq: 2 })).toBe(false);
    expect(log.lastSeq).toBe(2);
  });

  it('a replayed batch cannot move the projection backwards, even applied twice', () => {
    const log = new RingStateLog();
    log.append({ kind: 'status', status: 'working' });
    log.append({ kind: 'terminal', reason: 'completed', delivery: 'delivered' });

    let cursor = 0;
    let projection: string[] = [];
    const apply = () => {
      for (const record of log.readSince(cursor)) {
        projection = projection.slice(0, record.seq - 1).concat(`${record.kind}:${record.seq}`);
        cursor = record.seq;
      }
    };

    apply();
    const once = projection;
    apply();

    expect(projection).toEqual(once);
    expect(cursor).toBe(2);
  });

  it('an out-of-order batch is ordered by seq, not by arrival', () => {
    const log = new RingStateLog();
    log.acceptBatch([terminal(3, 'gave_up'), { ...status('working'), seq: 1 }, { ...status('idle'), seq: 2 }]);

    expect(log.readSince(0).map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(log.lastSeq).toBe(3);
  });

  it('a reordered batch does not let a high seq reject its true predecessors', () => {
    const log = new RingStateLog();
    // Arrival order is 2, 1 — admitting them one by one would leave lastSeq at 2
    // and then silently DROP seq 1, losing the phase transition for good.
    const accepted = log.acceptBatch([{ ...status('idle'), seq: 2 }, { ...status('working'), seq: 1 }]);

    expect(accepted.map((r) => r.seq)).toEqual([1, 2]);
    expect(log.readSince(0).map((r) => r.seq)).toEqual([1, 2]);
  });
});

// ============================================================================
// LedgerIsPrefixOfLog — what is applied is always a prefix of what is retained
// ============================================================================

describe('state-wal — LedgerIsPrefixOfLog', () => {
  it('every applied record is still readable at its own seq', () => {
    const log = new RingStateLog();
    for (const value of ['working', 'idle', 'working', 'holding'] as const) {
      log.append({ kind: 'status', status: value });
    }

    const retained = log.readSince(0);
    const applied = log.readSince(1);

    expect(retained.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    for (const record of applied) {
      expect(retained.find((r) => r.seq === record.seq)).toEqual(record);
    }
  });

  it('reports the durable end independently of any cursor', () => {
    const log = new RingStateLog();
    log.append({ kind: 'status', status: 'working' });
    log.append({ kind: 'terminal', reason: 'completed', delivery: 'delivered' });

    expect(log.lastSeq).toBe(2);
    expect(log.readSince(1).map((r) => r.seq)).toEqual([2]);
  });

  it('an empty log has position 0 and nothing to read', () => {
    const log = new RingStateLog();

    expect(log.lastSeq).toBe(0);
    expect(log.firstSeq).toBe(0);
    expect(log.readSince(0)).toEqual([]);
  });
});

// ============================================================================
// RecordLossNeedsAReplay — a lost wake is latency, a lost record is loss
// ============================================================================

describe('state-wal — RecordLossNeedsAReplay', () => {
  it('a full read from cursor 0 recovers every record a lost wake would carry', () => {
    const log = new RingStateLog();
    log.append({ kind: 'status', status: 'working' });
    log.append({ kind: 'terminal', reason: 'completed', delivery: 'delivered' });

    const replay = log.readSince(0);

    expect(replay).toHaveLength(2);
    expect(replay[1]).toMatchObject({ kind: 'terminal', reason: 'completed' });
  });

  it('a later append is visible to a replay that already read everything before it', () => {
    const log = new RingStateLog();
    log.append({ kind: 'status', status: 'working' });

    const first = log.readSince(0);
    log.append({ kind: 'terminal', reason: 'blocked', delivery: 'failed' });
    const second = log.readSince(first[first.length - 1].seq);

    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ seq: 2, reason: 'blocked', delivery: 'failed' });
  });

  it('replay is idempotent — reading twice returns the same batch', () => {
    const log = new RingStateLog();
    log.append({ kind: 'status', status: 'working' });

    expect(log.readSince(0)).toEqual(log.readSince(0));
  });
});

// ============================================================================
// The ring bound — retention is capacity, never the whole history
// ============================================================================

describe('state-wal — the log is a ring, bounded to its capacity', () => {
  it(`defaults to ${DEFAULT_RING_CAPACITY} entries`, () => {
    const log = new RingStateLog();
    for (let i = 0; i < DEFAULT_RING_CAPACITY + 10; i += 1) {
      log.append({ kind: 'status', status: 'working' });
    }

    expect(log.size).toBe(DEFAULT_RING_CAPACITY);
  });

  it('overwrites the OLDEST entry when full, keeping the newest ones in order', () => {
    const log = new RingStateLog(3);
    for (let i = 1; i <= 5; i += 1) log.append({ kind: 'status', status: 'working' });

    expect(log.readSince(0).map((r) => r.seq)).toEqual([3, 4, 5]);
    expect(log.firstSeq).toBe(3);
    expect(log.lastSeq).toBe(5);
    expect(log.size).toBe(3);
  });

  it('a cursor below the floor is TOLD history is lost, not handed a short list', () => {
    const log = new RingStateLog(2);
    for (let i = 1; i <= 4; i += 1) log.append({ kind: 'status', status: 'working' });

    // A cursor that was at 1 when entries 1 and 2 were still there.
    expect(log.hasLostHistory(1)).toBe(true);
    expect(log.readSince(1).map((r) => r.seq)).toEqual([3, 4]);
  });

  it('a cursor at or above the floor is not reported as lossy', () => {
    const log = new RingStateLog(2);
    for (let i = 1; i <= 4; i += 1) log.append({ kind: 'status', status: 'working' });

    // firstSeq = 3, so cursor 2 has missed nothing the ring still owes it.
    expect(log.hasLostHistory(2)).toBe(false);
    expect(log.hasLostHistory(3)).toBe(false);
    expect(log.hasLostHistory(0)).toBe(true);
  });

  it('an empty log reports no loss even for cursor 0', () => {
    expect(new RingStateLog(2).hasLostHistory(0)).toBe(false);
  });

  it('accepts a remote entry that would overflow the ring, keeping the bound', () => {
    const log = new RingStateLog(2);
    log.accept({ ...status('working'), seq: 1 });
    log.accept({ ...status('idle'), seq: 2 });
    log.accept({ ...status('working'), seq: 3 });

    expect(log.readSince(0).map((r) => r.seq)).toEqual([2, 3]);
  });

  it('a seq above the position is refused, so the prefix a reader holds has no hole', () => {
    const log = new RingStateLog();
    expect(log.accept(terminal(7))).toBe(false);

    // Storing it would leave a run every later read has to step around, and the
    // successor would sit in the log without the state it was built on. The
    // writer still holds seq 7; the next replay of a full batch delivers it
    // together with its predecessors.
    expect(log.lastSeq).toBe(0);
    expect(log.readSince(0)).toEqual([]);

    // A replay in seq order admits the run up to 7 in one pass.
    const replay = [1, 2, 3, 4, 5, 6, 7].map((seq) => terminal(seq));
    expect(log.acceptBatch(replay)).toHaveLength(7);
    expect(log.lastSeq).toBe(7);
    expect(log.readSince(0).map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('a duplicate of an admitted record is refused and does not double-apply', () => {
    const log = new RingStateLog();
    log.acceptBatch([terminal(1), terminal(2)]);

    expect(log.accept(terminal(2))).toBe(false);
    expect(log.readSince(0).filter((r) => r.seq === 2)).toHaveLength(1);
    expect(log.lastSeq).toBe(2);
  });

  it('rejects a non-positive or non-integer capacity at construction', () => {
    expect(() => new RingStateLog(0)).toThrow();
    expect(() => new RingStateLog(-1)).toThrow();
    expect(() => new RingStateLog(2.5)).toThrow();
  });
});

// ============================================================================
// FreshIncarnationHasNoInheritedOutcome — a reused name starts empty
// ============================================================================

describe('state-wal — clear drops the previous incarnation entirely', () => {
  it('resets position and contents, so the next incarnation starts at seq 1', () => {
    const log = new RingStateLog();
    log.append({ kind: 'status', status: 'working' });
    log.append({ kind: 'terminal', reason: 'completed', delivery: 'delivered' });

    log.clear();

    expect(log.lastSeq).toBe(0);
    expect(log.readSince(0)).toEqual([]);
    expect(log.append({ kind: 'status', status: 'working' }).seq).toBe(1);
  });
});

// ============================================================================
// A corrupt entry is not a record
// ============================================================================

describe('state-wal — record validation', () => {
  it('requires a positive integer seq', () => {
    expect(isStateWalRecord({ ...status(), seq: 0 })).toBe(false);
    expect(isStateWalRecord({ ...status(), seq: -1 })).toBe(false);
    expect(isStateWalRecord({ ...status(), seq: 1.5 })).toBe(false);
    expect(isStateWalRecord({ ...status(), seq: Number.NaN })).toBe(false);
    expect(isStateWalRecord(status())).toBe(true);
  });

  it('requires the fields the kind demands, and only known literals', () => {
    expect(isStateWalRecord({ seq: 1, at: 1000, kind: 'status' })).toBe(false);
    expect(isStateWalRecord({ seq: 1, at: 1000, kind: 'status', status: 'retired' })).toBe(false);
    expect(isStateWalRecord({ seq: 1, at: 1000, kind: 'bogus', status: 'idle' })).toBe(false);
    expect(isStateWalRecord({ seq: 1, at: 1000, kind: 'terminal', reason: 'completed' })).toBe(false);
    expect(isStateWalRecord({ seq: 1, at: 1000, kind: 'terminal', reason: 'invented', delivery: 'delivered' })).toBe(false);
    expect(isStateWalRecord({ seq: 1, at: 1000, kind: 'terminal', reason: 'completed', delivery: 'maybe' })).toBe(false);
    expect(isStateWalRecord({ seq: 1, at: Number.NaN, kind: 'status', status: 'idle' })).toBe(false);
    expect(isStateWalRecord(null)).toBe(false);
    expect(isStateWalRecord('nope')).toBe(false);
  });

  it('refuses to accept a corrupt entry from the wire', () => {
    const log = new RingStateLog();

    expect(log.accept({ seq: 1, at: 1000, kind: 'status' } as unknown as StateWalRecord)).toBe(false);
    expect(log.size).toBe(0);
    expect(log.lastSeq).toBe(0);
  });
});
