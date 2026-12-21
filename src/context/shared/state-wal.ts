/**
 * state-wal.ts - Append-only state log shared between a child process and the
 * parent that owns its record.
 *
 * The parent's picture of a teammate (status, terminal reason, delivery) used to
 * be assembled from notifications on TWO channels — a mailbox file the parent
 * could only observe through the wake it caused, and IPC it handled directly.
 * Nothing orders those two channels, so "the parent has not recorded the outcome
 * yet" and "the outcome never existed" were indistinguishable, and every attempt
 * to tell them apart was an attempt to guess message timing.
 *
 * This module removes the choice instead of guessing it. State changes are
 * APPENDED, each with a monotone sequence number, to ONE file that both sides
 * can read:
 *
 *   - the child appends a record and is done; it never waits for the parent,
 *     because a teammate can be killed at any moment and a change that needed
 *     agreement would be lost with it;
 *   - the parent replays from its cursor and applies records in order.
 *
 * Replay is idempotent by construction (records with `seq <= cursor` are
 * skipped, so applying a batch twice changes nothing), which is what makes a
 * duplicated or overlapping read harmless. The IPC notification that used to
 * CARRY the state now only says "there are new records"; dropping it costs
 * latency, never correctness.
 *
 * File layout (per session, per teammate):
 *   .mycc/sessions/{session-id}/state-{name}.wal.jsonl
 */

import * as fs from 'fs';
import * as path from 'path';
import type { TeammateStatus, TeammateTerminalReason, TeammateDelivery } from '../../types.js';
import { getSessionDir, getSessionContext } from '../../config.js';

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

/** A record that survived parsing, kept with its parsed shape. */
export type ParsedStateWalRecord = StateWalRecord;

function walPath(name: string): string {
  return path.join(getSessionDir(getSessionContext()), `state-${name}.wal.jsonl`);
}

/**
 * Append one record. Synchronous on purpose: the caller is a worker that may be
 * killed at the next tick, and "returned normally" has to mean the bytes are on
 * disk. A torn line is tolerated by the reader (it is skipped), because a
 * partial append is exactly what a kill between writes leaves behind.
 */
export function appendStateRecord(name: string, record: StateWalRecord): void {
  const file = walPath(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

/**
 * Read every record with `seq` greater than `cursor`, in file order.
 *
 * A malformed line is SKIPPED rather than thrown: the writer may have been
 * killed mid-append, and one torn line must not make the rest of a teammate's
 * history unreadable. The caller advances its cursor from the records it
 * accepted, so a skipped line is retried on the next read and eventually
 * overwritten by nothing — there is no repair, only tolerance.
 */
export function readStateRecords(name: string, cursor: number): ParsedStateWalRecord[] {
  const file = walPath(name);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: ParsedStateWalRecord[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (parsed.seq <= cursor) continue;
    out.push(parsed);
  }
  return out;
}

function isRecord(value: unknown): value is StateWalRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  if (typeof r.seq !== 'number' || !Number.isFinite(r.seq)) return false;
  if (r.kind !== 'status' && r.kind !== 'terminal') return false;
  if (typeof r.at !== 'number') return false;
  if (r.kind === 'status') {
    return typeof r.status === 'string';
  }
  return typeof r.reason === 'string' && typeof r.delivery === 'string';
}

/** Highest `seq` present on disk, or 0 when the log is empty/unreadable. */
export function lastStateSeqOnDisk(name: string): number {
  const records = readStateRecords(name, 0);
  return records.reduce((max, r) => (r.seq > max ? r.seq : max), 0);
}
