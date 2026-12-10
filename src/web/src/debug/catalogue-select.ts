/**
 * catalogue-select.ts — the catalogue's SCORING and PRUNING pass.
 *
 * WHY THIS EXISTS. The delivery catalogue is generated, so it is cheap to make
 * a thousand cases and easy to make a thousand REDUNDANT ones. A case earns its
 * place only if it tests something no cheaper case already covers: after the
 * first case for (length 2, whole stream), the tenth one adds no failure mode —
 * it only adds runtime and dilutes the signal.
 *
 * So the catalogue is scored and pruned, not trimmed by hand:
 *
 *   1. every case is reduced to its COVERAGE KEY — the delivery parameters that
 *      can actually change the outcome (how many records, which delivery shapes
 *      appear, whether a clear boundary is present, whether teammate rows
 *      appear, whether a clear frame is present, whether journal rows are
 *      duplicated), followed by the SHAPE of the expectation (how many rows the
 *      case demands, whether the expectation is a cut, whether the rendered
 *      order can differ from journal order). The key is what a case PROVES, so
 *      same-key cases really are interchangeable;
 *   2. cases are grouped by key. The first case seen for a key is the coverage
 *      case and is always kept — it is the cheapest witness of that combination;
 *   3. the remaining cases are dropped round-robin across the keys (newest
 *      first), so no single high-count key loses all of its duplicates while a
 *      rare key keeps none. Dropping stops at the requested share, so the kept
 *      set always retains at least `1 - dropShare` of the generated half.
 *
 * Round-robin rather than "drop duplicates of the biggest key until done"
 * because the generated half is deliberately lopsided: a handful of shape keys
 * hold dozens of cases each while most keys hold two. Removing 40 % by draining
 * the biggest keys first would keep one witness for a hundred combinations and
 * sixty witnesses for a single one.
 *
 * The INCIDENT half (c01–c50) is never pruned: each of those pins a distinct
 * real bug, and dropping one would lose a regression net rather than a
 * duplicate.
 *
 * The result is deterministic: the same catalogue always prunes to the same
 * set, so a case cannot come and go between runs.
 */

import type { DebugCase, Step } from './chat-debug-cases';

/** The delivery parameters a case exercises, as a comparable key. */
export interface Coverage {
  /** Number of DISTINCT journal records the case delivers. */
  records: number;
  /** Which delivery shapes appear: live frames, snapshot bodies, echoes. */
  shapes: string;
  /** A /clear boundary is present (a body boundary or a clear frame). */
  cleared: boolean;
  /** Teammate (`@`-labelled) rows appear. */
  teammate: boolean;
  /** Journal rows are delivered more than once (duplicate stress). */
  duplicated: boolean;
  /** The case contains a journal row the client must fold, vs state only. */
  hasRows: boolean;
}

/** Reduce a case to the parameters that can change the outcome. */
export function coverageOf(c: DebugCase): Coverage {
  const seqs = new Set<number>();
  const shapes = new Set<string>();
  let teammate = false;
  let cleared = false;
  let delivered = 0;

  const visitRow = (row: { seq?: number; label?: string }) => {
    if (typeof row.seq === 'number') {
      seqs.add(row.seq);
      delivered += 1;
    }
    if (row.label?.startsWith('@')) teammate = true;
  };

  for (const step of c.steps as Step[]) {
    switch (step.kind) {
      case 'frame':
        shapes.add('live');
        if (step.msg.type === 'clear-history') cleared = true;
        if (step.msg.type !== 'prompt' && typeof step.msg.seq === 'number') visitRow(step.msg);
        break;
      case 'snapshot':
        shapes.add('body');
        if ((step.clearBoundarySeq ?? 0) > 0) cleared = true;
        for (const row of step.rows) visitRow(row);
        break;
      case 'echo':
        shapes.add('echo');
        break;
      case 'clear':
        shapes.add('clear');
        cleared = true;
        break;
    }
  }

  return {
    records: seqs.size,
    shapes: [...shapes].sort().join('+'),
    cleared,
    teammate,
    duplicated: delivered > seqs.size,
    hasRows: seqs.size > 0 || c.steps.some((s) => s.kind === 'echo')
  };
}

/**
 * The SHAPE of what a case asserts, bucketed.
 *
 * The delivery parameters alone do not separate two cases that deliver the same
 * way but demand different results — "six records, all live" expected whole and
 * the same six expected empty are different proofs. Bucketing keeps the key
 * small enough to still group duplicates: the number of rows, the cut state,
 * and whether the expectation is journal order at all.
 */
export function expectationShapeOf(c: DebugCase): string {
  const rows = c.expect.rows ?? [];
  const team = c.expect.teammateRows ?? [];
  const expected = new Set([...rows, ...team]);
  const stepRows: string[] = [];
  for (const step of c.steps as Step[]) {
    if (step.kind === 'frame' && typeof step.msg.content === 'string') stepRows.push(step.msg.content);
    if (step.kind === 'snapshot') for (const row of step.rows) stepRows.push(row.content);
  }
  // Journal order preserved? A case whose expectation is a strict subsequence
  // of the delivered content in delivery order is an ORDER proof; one that is
  // empty, reordered, or shorter than a cut is a DROP/OFFSET proof.
  let cursor = 0;
  let ordered = true;
  for (const content of stepRows) {
    if (cursor < rows.length && rows[cursor] === content) cursor += 1;
  }
  if (cursor !== rows.length) ordered = false;
  const size = rows.length + team.length;
  return `${size}|${ordered ? 'ordered' : 'reshaped'}|${expected.size !== size ? 'dupes' : 'unique'}`;
}

/** The stable key two cases with the same coverage share. */
export function coverageKey(c: DebugCase): string {
  const cov = coverageOf(c);
  return [cov.records, cov.shapes, cov.cleared, cov.teammate, cov.duplicated, cov.hasRows].join('|');
}

/** The full scoring key: what the case delivers AND what it demands. */
export function scoringKey(c: DebugCase): string {
  return `${coverageKey(c)}||${expectationShapeOf(c)}`;
}

export interface SelectionResult<T extends { id: string; title: string }> {
  /** The cases to keep, in their original order. */
  kept: T[];
  /** The cases dropped as redundant, with the reason. */
  dropped: { case: T; reason: string }[];
}

/**
 * Score and prune a generated catalogue.
 *
 * @param generated  the generated half (r/e/f/h/x ranges) — prunable
 * @param protected_ the incident half (c01–c50) — always kept
 * @param dropShare  the share of the GENERATED half to drop (0.4 = 40%)
 */
export function selectCatalogue<T extends { id: string; title: string }>(
  generated: readonly T[],
  protected_: readonly T[],
  dropShare = 0.4,
  keyOf: (c: T) => string = (c) => scoringKey(c as unknown as DebugCase)
): SelectionResult<T> {
  // Group by key, preserving generation order inside each group.
  const groups = new Map<string, T[]>();
  for (const c of generated) {
    const key = keyOf(c);
    const bucket = groups.get(key);
    if (bucket) bucket.push(c);
    else groups.set(key, [c]);
  }

  // The first case per key is the witness of that combination: never dropped.
  const redundant: T[][] = [...groups.values()].map((bucket) => bucket.slice(1));

  const dropCount = Math.max(
    0,
    Math.min(
      redundant.reduce((n, bucket) => n + bucket.length, 0),
      Math.round(generated.length * dropShare)
    )
  );

  // Round-robin across keys, NEWEST first inside a key: a later case is the one
  // most likely to be a pure re-run of an earlier sibling.
  const cursor = redundant.map(() => 0);
  const droppedIds = new Set<string>();
  let remaining = dropCount;
  while (remaining > 0) {
    let progressed = false;
    for (let i = 0; i < redundant.length && remaining > 0; i++) {
      const bucket = redundant[i];
      const at = bucket.length - 1 - cursor[i];
      if (at < 0) continue;
      droppedIds.add(bucket[at].id);
      cursor[i] += 1;
      remaining -= 1;
      progressed = true;
    }
    if (!progressed) break;
  }

  const droppedOrdered = generated.filter((c) => droppedIds.has(c.id));
  const kept = [...protected_, ...generated].filter((c) => !droppedIds.has(c.id));

  return {
    kept,
    dropped: droppedOrdered.map((c) => ({
      case: c,
      reason: 'same scoring key (delivery shape + expectation shape) as a kept case'
    }))
  };
}
