/**
 * state-sync — the child→parent state ring, exercised end to end.
 *
 * `state-wal.test.ts` checks the ring in isolation. This file checks the WIRE:
 * a child that appends a change and sends THAT record, and a parent that admits
 * what arrives by `seq` instead of by arrival order. The assertions come from
 * `adhoc/tm-liveness/REPORT-wal-sync.md`; the harness below replays the two
 * sides' actual code paths (child ring → serialized message → parent ring) so a
 * mismatch between them is a failing test rather than a claim.
 */

import { describe, it, expect } from 'vite-plus/test';
import { RingStateLog, type StateWalRecord, type StateWalDraft } from '../../context/shared/state-wal.js';

/**
 * The child half of the protocol: append locally, return the record that goes
 * on the wire.
 *
 * It mirrors `nextStateRecord` in `ipc-helpers.ts` exactly — storage and
 * transmission are one act, so the `seq` the parent admits is the `seq` the
 * child assigned.
 */
function childSide(send: (record: StateWalRecord) => void): {
  status: (status: StateWalDraft['status']) => StateWalRecord;
  terminal: (reason: StateWalDraft['reason'], delivery: StateWalDraft['delivery']) => StateWalRecord;
} {
  const log = new RingStateLog();
  const emit = (draft: StateWalDraft): StateWalRecord => {
    const record = log.append(draft);
    send(record);
    return record;
  };
  return {
    status: (status) => emit({ kind: 'status', status }),
    terminal: (reason, delivery) => emit({ kind: 'terminal', reason, delivery })
  };
}

/**
 * The parent half: admit a batch to its own ring and apply whatever the ring
 * accepted. A batch the ring rejects changes nothing.
 */
function parentSide(): {
  receive: (batch: StateWalRecord[]) => StateWalRecord[];
  applied: () => string[];
  log: RingStateLog;
} {
  const log = new RingStateLog(4);
  const projection: string[] = [];
  return {
    log,
    receive: (batch) => {
      const accepted = log.acceptBatch(batch);
      for (const record of accepted) {
        projection.push(record.kind === 'terminal' ? `${record.reason}` : `${record.status}`);
      }
      return accepted;
    },
    applied: () => projection.slice()
  };
}

/** Round-trip through JSON, as `process.send` does. */
function wire(record: StateWalRecord): StateWalRecord {
  return JSON.parse(JSON.stringify(record)) as StateWalRecord;
}

describe('state-sync — the child assigns seq, the parent honours it', () => {
  it('a change the child stored is the exact record the parent admits', () => {
    const parent = parentSide();
    const child = childSide((record) => parent.receive([wire(record)]));

    const sent = child.status('working');

    expect(sent.seq).toBe(1);
    expect(parent.log.readSince(0)).toEqual([sent]);
    expect(parent.applied()).toEqual(['working']);
  });

  it('the parent orders a batch by seq, not by arrival', () => {
    const parent = parentSide();
    const child = childSide(() => {});
    const first = child.status('working');
    const second = child.status('idle');

    parent.receive([wire(second), wire(first)]);

    expect(parent.applied()).toEqual(['working', 'idle']);
    expect(parent.log.lastSeq).toBe(2);
  });

  it('a duplicated notification is refused, so the projection does not repeat', () => {
    const parent = parentSide();
    const child = childSide(() => {});
    const record = child.status('working');

    expect(parent.receive([wire(record)])).toHaveLength(1);
    expect(parent.receive([wire(record)])).toHaveLength(0);
    expect(parent.applied()).toEqual(['working']);
  });

  it('a stale record cannot move the projection backwards', () => {
    const parent = parentSide();
    const child = childSide(() => {});
    const working = child.status('working');
    const idle = child.status('idle');
    const done = child.terminal('completed', 'delivered');

    parent.receive([wire(working)]);
    expect(parent.receive([wire(working)])).toHaveLength(0);
    expect(parent.applied()).toEqual(['working']);

    // The parent never saw seq 2. The successor (seq 3) arrives anyway: it is
    // KEPT for a later replay but must not advance the position, because doing
    // so would refuse the genuine seq 2 as "already applied" if it ever
    // arrives.
    // The parent never saw seq 2, so the successor is REFUSED and not stored:
    // the prefix a reader holds stays unbroken, which is the only thing a later
    // projection may be built from.
    expect(parent.receive([wire(done)])).toHaveLength(0);
    expect(parent.log.lastSeq).toBe(1);
    expect(parent.applied()).toEqual(['working']);

    // The writer still holds seq 3; a replay of its ring delivers the missing
    // base and the successor together, as one ordered batch.
    expect(parent.receive([wire(idle), wire(done)])).toHaveLength(2);
    expect(parent.log.lastSeq).toBe(3);
    expect(parent.log.readSince(0).map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(parent.applied()).toEqual(['working', 'idle', 'completed']);
  });
});

describe('state-sync — a lost notification costs latency, not state', () => {
  it('a batch that never arrived is recovered by replaying the child ring', () => {
    const parent = parentSide();
    // The transport drops every notification: the child still keeps its ring.
    const childLog = new RingStateLog();
    childLog.append({ kind: 'status', status: 'working' });
    childLog.append({ kind: 'terminal', reason: 'completed', delivery: 'delivered' });

    // A later sync replays everything the parent never saw.
    parent.receive(childLog.readSince(parent.log.lastSeq).map(wire));

    expect(parent.applied()).toEqual(['working', 'completed']);
  });

  it('an overlapping retransmission applies only the missing suffix', () => {
    const parent = parentSide();
    const child = childSide((record) => parent.receive([wire(record)]));

    child.status('working');
    child.status('idle');
    // The child resends its whole ring; the parent already applied both.
    const resent = parent.receive([
      wire({ seq: 1, at: 1, kind: 'status', status: 'working' }),
      wire({ seq: 2, at: 2, kind: 'status', status: 'idle' })
    ]);

    expect(resent).toHaveLength(0);
    expect(parent.applied()).toEqual(['working', 'idle']);
  });
});

describe('state-sync — the ring is a memory bound on both sides', () => {
  it('the parent keeps only its capacity while the projection sees every accepted change', () => {
    const parent = parentSide();
    const child = childSide(() => {});
    const sent: StateWalRecord[] = [];
    for (let i = 0; i < 6; i += 1) {
      sent.push(i % 2 === 0 ? child.status('working') : child.status('idle'));
    }

    parent.receive(sent.map(wire));

    // Capacity 4: the two oldest are overwritten.
    expect(parent.log.size).toBe(4);
    expect(parent.log.firstSeq).toBe(3);
    expect(parent.applied()).toEqual(['working', 'idle', 'working', 'idle', 'working', 'idle']);
  });

  it('a cursor left below the floor is reported as lost history', () => {
    const parent = parentSide();
    const child = childSide(() => {});
    const sent = Array.from({ length: 6 }, () => child.status('working'));

    const first = parent.receive([wire(sent[0])]);
    expect(first).toHaveLength(1);
    parent.receive(sent.slice(1).map(wire));

    // The parent's cursor was 1; the floor is now 3.
    expect(parent.log.hasLostHistory(1)).toBe(true);
    expect(parent.log.hasLostHistory(3)).toBe(false);
  });
});

describe('state-sync — a fresh incarnation starts from an empty ring', () => {
  it('a reused name does not inherit the previous incarnation outcome', () => {
    const parent = parentSide();
    const child = childSide(() => {});
    parent.receive([wire(child.terminal('completed', 'delivered'))]);

    // `removeTeammate` drops the ring with the name.
    parent.log.clear();

    expect(parent.log.lastSeq).toBe(0);
    expect(parent.log.readSince(0)).toEqual([]);
    parent.receive([wire({ seq: 1, at: 1, kind: 'status', status: 'working' })]);
    expect(parent.applied()).toEqual(['completed', 'working']);
  });
});
