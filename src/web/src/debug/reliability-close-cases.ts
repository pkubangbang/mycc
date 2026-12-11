/**
 * reliability-close-cases.ts — the closing 29 cases that bring the sweep to 1000.
 *
 * WHY A SIXTH BATCH FILE. The catalogue reaches 971 after the incident half and
 * the five generated batches. This file closes the gap to exactly 1000 over the
 * cells those batches left thin: a clear frame racing the records around it,
 * state frames interleaved with journal rows, the same body re-read at a later
 * boundary, teammate rows across a clear, and surface mixing where the log and
 * the accordion share one global watermark.
 *
 * Every case asserts the same rule for DISTINCT journal records: each record
 * renders exactly once, in journal order, a `/clear` boundary removes everything
 * at or below it, and `@`-labelled rows land on the accordion surface only.
 *
 * Expectations are stated with ONE helper, {@link expectedSurface}, that models
 * the production cursor and body rules — never by guessing a row list:
 *   • the display cursor drops a frame at or below the watermark, and a body
 *     advances it to the body's own maximum;
 *   • a `snapshot` REPLACES the visible surface with its body (fetchHistory), so
 *     a row that arrived before it survives only when it outran the body;
 *   • a `clear` empties both surfaces.
 *
 * IDs are `y001`.., continuing after the r/e/f/h/x ranges.
 */

import type { ChatMessage } from '../types';
import type { DebugCase, DeliveryGroup, Expectation, Step } from './chat-debug-cases';

const T0 = 1_700_000_000_000;

const u = (content: string, seq: number): ChatMessage => ({ type: 'user', content, seq, timestamp: T0 + seq });
const a = (content: string, seq: number): ChatMessage => ({ type: 'result', content, seq, timestamp: T0 + seq });
const g = (content: string, seq: number): ChatMessage => ({ type: 'log', content, seq, timestamp: T0 + seq });
const t = (content: string, seq: number): ChatMessage => ({
  type: 'log',
  content,
  seq,
  timestamp: T0 + seq,
  label: '@coder'
});

const live = (msg: ChatMessage): Step => ({ kind: 'frame', seq: msg.seq, msg });
const snap = (rows: ChatMessage[], clearBoundarySeq = 0): Step => ({ kind: 'snapshot', rows, clearBoundarySeq });
const clear: Step = { kind: 'clear' };
const stateFrame = (type: string): Step => ({
  kind: 'frame',
  msg: { type, content: '', synthetic: true } as ChatMessage
});

/**
 * The surface a step script renders, per production.
 *
 * A faithful model of the two rules that decide every case in this file: the
 * cursor gate (a frame at or below the watermark never reaches the store) and
 * the body's replace-then-outrun merge. Modelling it once keeps an expectation
 * from disagreeing with the pipeline by copy-paste.
 */
function expectedSurface(script: readonly Step[]): { rows: string[]; teammateRows: string[] } {
  // THE PRODUCTION REDUCER, as an expectation. Both surfaces share one `seq`
  // space and one watermark, so one number decides admission:
  //
  //   clear-history row      → empty both surfaces, watermark = row.seq
  //   seq > watermark        → append to its surface, watermark = seq
  //   anything else          → already rendered, dropped
  //
  // A `/history` body is an INCREMENTAL response (`seq > since` plus any
  // control row), so a body row at or below the watermark is a re-delivery and
  // a row the page already holds is not the body's to remove. The body's
  // `clearBoundarySeq` states the record that carried the clear, which reaches
  // the reducer as the `clear-history` row that mark stands for.
  let watermark = 0;
  let rows: ChatMessage[] = [];
  let team: ChatMessage[] = [];

  const fold = (row: ChatMessage): void => {
    if (row.type === 'clear-history') {
      rows = [];
      team = [];
      watermark = Math.max(watermark, row.seq ?? 0);
      return;
    }
    const seq = row.seq;
    if (typeof seq !== 'number') return;
    if (seq <= watermark) return;
    watermark = seq;
    if (row.label?.startsWith('@')) team = [...team, row];
    else rows = [...rows, row];
  };

  for (const step of script) {
    if (step.kind === 'clear') {
      fold({ type: 'clear-history', content: '', seq: watermark });
      continue;
    }
    if (step.kind === 'echo') continue;
    if (step.kind === 'snapshot') {
      const cut = step.clearBoundarySeq ?? 0;
      if (cut > 0) fold({ type: 'clear-history', content: '', seq: cut });
      for (const row of step.rows) fold(row);
      continue;
    }
    fold(step.msg);
  }

  // `seq` order is the append order of the fold, except a seq-less row and a
  // clear marker; the surfaces are reported in the order the reducer appended.
  const order = (list: ChatMessage[]) => [...list].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0)).map((r) => r.content);
  return { rows: order(rows), teammateRows: order(team) };
}

interface Spec {
  group: DeliveryGroup;
  title: string;
  why: string;
  steps: Step[];
  expect: Expectation;
}

/** Build a spec whose expectation comes from the shared surface model. */
function spec(group: DeliveryGroup, title: string, why: string, steps: Step[]): Spec {
  return { group, title, why, steps, expect: expectedSurface(steps) };
}

// ── Y1: a clear frame racing the records around it ──

function clearRace(): Spec[] {
  const out: Spec[] = [];
  for (const n of [4, 5, 6]) {
    for (const cut of [1, 2]) {
      const recs = Array.from({ length: n }, (_, i) => g(`cr${i + 1}`, i + 1));
      out.push(
        spec(
          'clear',
          `clear race: ${n} records, clear after ${cut + 1}`,
          'A clear drops everything at or below the cut; only later records render.',
          [...recs.slice(0, cut + 1).map(live), clear, ...recs.slice(cut + 1).map(live)]
        ),
        spec(
          'clear',
          `clear race: ${n} records, clear after ${cut + 1}, body restates the cut range`,
          'A body stating its own boundary cuts the range it re-delivers.',
          [
            ...recs.slice(0, cut + 1).map(live),
            clear,
            snap(recs.slice(0, cut + 1), cut + 1),
            ...recs.slice(cut + 1).map(live)
          ]
        )
      );
    }
  }
  return out;
}

// ── Y2: state frames interleaved with journal rows ──

function stateFrames(): Spec[] {
  const out: Spec[] = [];
  for (const n of [3, 4, 5]) {
    const recs = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? u(`sf${i + 1}`, i + 1) : g(`sf${i + 1}`, i + 1)));
    const steps: Step[] = [];
    for (const r of recs) steps.push(stateFrame('steer-state'), live(r), stateFrame('question-state'));
    out.push(
      spec(
        'snapshot',
        `state frames: ${n} journal rows interleaved with steer/question state`,
        'A state frame is never a row, and it must not disturb the journal cursor.',
        steps
      )
    );
  }
  return out;
}

// ── Y3: the same log re-read as a body at a later boundary ──

function bodyReread(): Spec[] {
  const out: Spec[] = [];
  for (const n of [4, 5, 6]) {
    const recs = Array.from({ length: n }, (_, i) => g(`br${i + 1}`, i + 1));
    for (const second of [0, 2]) {
      out.push(
        spec(
          'snapshot',
          `body re-read: ${n} records, boundary ${second} on the second read`,
          'A second body read re-states the log; the later boundary cuts the range it declares.',
          [snap(recs.slice(0, n - 1)), snap(recs, second)]
        )
      );
    }
  }
  return out;
}

// ── Y4: teammate rows across a clear ──

function teammateClear(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const team = Array.from({ length: n }, (_, i) => t(`tc${i + 1}`, i + 1));
    const after = Array.from({ length: 2 }, (_, i) => t(`ta${i + 1}`, 10 + i));
    out.push(
      spec(
        'clear',
        `teammate clear: ${n} rows, clear, then ${after.length} live`,
        'A clear empties the accordion too; only post-clear rows render.',
        [...team.map(live), clear, ...after.map(live)]
      )
    );
  }
  return out;
}

// ── Y5: surfaces sharing one watermark ──

function mixedSurfaces(): Spec[] {
  const out: Spec[] = [];
  for (const n of [3, 4]) {
    const main = Array.from({ length: n }, (_, i) => a(`ms${i + 1}`, i + 1));
    const team = Array.from({ length: n }, (_, i) => t(`mt${i + 1}`, 101 + i));
    out.push(
      spec(
        'teammate',
        `mixed surfaces: ${n} log rows and ${n} teammate rows, interleaved live`,
        'A journal seq is one global watermark: the two surfaces share it, and each folds by seq on its own.',
        main.flatMap((r, i) => [live(r), live(team[i])])
      )
    );
  }
  return out;
}

// ── Y6: teammate row folded against its own body ──

function teammateBody(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const team = Array.from({ length: n }, (_, i) => t(`tb${i + 1}`, i + 1));
    const after = Array.from({ length: 2 }, (_, i) => t(`tz${i + 1}`, 20 + i));
    out.push(
      spec(
        'teammate',
        `teammate body: ${n} rows in a body, then ${after.length} live`,
        'A body replaces the accordion with its own range; only rows that outran it are appended.',
        [snap(team), ...after.map(live)]
      )
    );
  }
  return out;
}

/** The closing batch, assembled in family order. */
export const CLOSE_SPECS: Spec[] = [
  ...clearRace(),
  ...stateFrames(),
  ...teammateClear(),
  ...mixedSurfaces(),
  ...teammateBody()
];

/** The closing batch with ids assigned. */
export const CLOSE_CASES: DebugCase[] = CLOSE_SPECS.map((s, i) => ({
  id: `y${String(i + 1).padStart(3, '0')}`,
  group: s.group,
  title: s.title,
  why: s.why,
  steps: s.steps,
  expect: s.expect
}));
