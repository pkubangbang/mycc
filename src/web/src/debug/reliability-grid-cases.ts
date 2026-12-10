/**
 * reliability-grid-cases.ts — the GRID half of the 1000-case sweep.
 *
 * WHY A THIRD FILE. `reliability-cases.ts` (450) enumerates the delivery
 * property family by family; `reliability-expansion-cases.ts` (167) widens it
 * over length, burst, reconnect depth and surface. This file is the dense
 * CROSS-PRODUCT of those axes: it exists so the catalogue can be SCORED by
 * parameter-combination coverage and then pruned without ever losing a
 * combination (`selectCatalogue` in `catalogue-select.ts`).
 *
 * Every case asserts the same rule for DISTINCT journal records: each record
 * renders exactly once, in journal order, a `/clear` boundary removes
 * everything at or below it, state frames render nothing, and `@`-labelled rows
 * land on the accordion surface only.
 *
 * IDs are `f001`.., continuing after the r/e ranges.
 */

import type { ChatMessage } from '../types';
import type { DebugCase, DeliveryGroup, Expectation, Step } from './chat-debug-cases';

const T0 = 1_700_000_000_000;

const u = (content: string, seq: number): ChatMessage => ({ type: 'user', content, seq, timestamp: T0 + seq });
const a = (content: string, seq: number): ChatMessage => ({ type: 'result', content, seq, timestamp: T0 + seq });
const g = (content: string, seq: number): ChatMessage => ({ type: 'log', content, seq, timestamp: T0 + seq });
const t = (content: string, seq: number, who = '@coder'): ChatMessage => ({
  type: 'log',
  content,
  seq,
  timestamp: T0 + seq,
  label: who
});

const live = (msg: ChatMessage): Step => ({ kind: 'frame', seq: msg.seq, msg });
const snap = (rows: ChatMessage[], clearBoundarySeq = 0): Step => ({ kind: 'snapshot', rows, clearBoundarySeq });
const echo = (content: string): Step => ({
  kind: 'echo',
  msg: { type: 'user', content, optimistic: true, timestamp: T0 }
});

/** Journal order, deduped by seq, with everything at or below the boundary cut. */
function rendered(records: readonly ChatMessage[], clearBoundary = 0): string[] {
  const seen = new Set<number>();
  const kept: ChatMessage[] = [];
  for (const r of [...records].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0))) {
    if (typeof r.seq !== 'number') continue;
    if (seen.has(r.seq)) continue;
    seen.add(r.seq);
    if (clearBoundary > 0 && r.seq <= clearBoundary) continue;
    kept.push(r);
  }
  return kept.map((r) => r.content);
}

interface Spec {
  group: DeliveryGroup;
  title: string;
  why: string;
  steps: Step[];
  expect: Expectation;
}

/** A record of the journal at index i, cycling the three content kinds. */
function rec(i: number, prefix: string): ChatMessage {
  const seq = i + 1;
  switch (i % 3) {
    case 0:
      return u(`${prefix}${seq}`, seq);
    case 1:
      return a(`${prefix}${seq}`, seq);
    default:
      return g(`${prefix}${seq}`, seq);
  }
}

/** The four delivery shapes the wire can produce for one journal. */
const SHAPES = ['whole', 'duplicated', 'body-last', 'body-first'] as const;
type Shape = (typeof SHAPES)[number];

/** Build the steps for one (journal, shape, boundary) cell. */
function stepsFor(recs: readonly ChatMessage[], shape: Shape, boundary: number): Step[] {
  switch (shape) {
    case 'whole':
      return boundary > 0 ? [snap(recs, boundary), ...recs.map(live)] : recs.map(live);
    case 'duplicated':
      return boundary > 0
        ? [snap(recs, boundary), ...recs.flatMap((r) => [live(r), live(r)])]
        : recs.flatMap((r) => [live(r), live(r)]);
    case 'body-last':
      return [...recs.map(live), snap(recs, boundary)];
    case 'body-first':
      return [snap(recs, boundary), ...recs.map(live)];
  }
}

// ── F1: journal length × delivery shape × boundary ──

function shapeGrid(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4, 5, 6]) {
    for (const shape of SHAPES) {
      for (const boundary of [0, 1, 2]) {
        const recs = Array.from({ length: n }, (_, i) => rec(i, 's'));
        out.push({
          group: boundary > 0 ? 'clear' : shape === 'whole' ? 'ordering' : 'duplicate',
          title: `shape grid: ${n} records, ${shape}${boundary ? `, boundary ${boundary}` : ''}`,
          why: 'Journal identity, the body boundary and the clear cut must hold in the same pattern.',
          steps: stepsFor(recs, shape, boundary),
          expect: { rows: rendered(recs, boundary) }
        });
      }
    }
  }
  return out;
}

// ── F2: state frame × delivery shape ──

function stateShapeGrid(): Spec[] {
  const out: Spec[] = [];
  const frames: Step[] = [
    { kind: 'frame', msg: { type: 'running', content: 'on' } },
    { kind: 'frame', msg: { type: 'running', content: 'off' } },
    { kind: 'frame', msg: { type: 'mode', content: 'plan' } },
    { kind: 'frame', msg: { type: 'mode', content: 'normal' } },
    { kind: 'frame', msg: { type: 'auto', content: 'on' } },
    { kind: 'frame', msg: { type: 'steer-state', steeringRevision: 1, notes: [] } },
    { kind: 'frame', msg: { type: 'question-state', questionRevision: 1, questions: [] } },
    { kind: 'frame', msg: { type: 'file-upload', content: 'f.png' } }
  ];
  for (const frame of frames) {
    for (const shape of SHAPES) {
      for (const n of [2, 3]) {
        const recs = Array.from({ length: n }, (_, i) => rec(i, 'k'));
        const steps: Step[] = [];
        for (const step of stepsFor(recs, shape, 0)) steps.push(frame, step);
        out.push({
          group: 'state-frames',
          title: `state shape: ${frame.kind === 'frame' ? frame.msg.type : 'state'} interleaved with ${n} records delivered ${shape}`,
          why: 'A state frame renders nothing, whatever delivery shape surrounds it.',
          steps,
          expect: { rows: rendered(recs) }
        });
      }
    }
  }
  return out;
}

// ── F3: surface mix × delivery shape ──

function surfaceShapeGrid(): Spec[] {
  const out: Spec[] = [];
  for (const mainCount of [1, 2, 3]) {
    for (const teamCount of [1, 2]) {
      for (const shape of ['whole', 'duplicated', 'body-last'] as const) {
        const mainRows = Array.from({ length: mainCount }, (_, i) => u(`sm${i * 2 + 1}`, i * 2 + 1));
        const teamRows = Array.from({ length: teamCount }, (_, i) => t(`smt${i * 2 + 2}`, i * 2 + 2));
        const all = [...mainRows, ...teamRows].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
        const steps =
          shape === 'whole'
            ? all.map(live)
            : shape === 'duplicated'
              ? all.flatMap((r) => [live(r), live(r)])
              : [...all.map(live), snap(all)];
        out.push({
          group: 'teammate',
          title: `surface shape: ${mainCount} main + ${teamCount} teammate rows delivered ${shape}`,
          why: 'Two surfaces, no cross-surface dedupe; each row lands on its own surface once.',
          steps,
          expect: { rows: rendered(mainRows), teammateRows: rendered(teamRows) }
        });
      }
    }
  }
  return out;
}

// ── F4: boundary × body width ──

function boundaryWidthGrid(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 5 }, (_, i) => rec(i, 'b'));
  for (const width of [2, 3, 4, 5]) {
    for (const boundary of [0, 1, 2, 3]) {
      out.push({
        group: boundary > 0 ? 'clear' : 'snapshot',
        title: `boundary width: body[1..${width}]${boundary ? ` with boundary ${boundary}` : ''}`,
        why: 'A body cuts at its stated boundary and renders the rest of its own range once.',
        steps: [snap(recs.slice(0, width), boundary)],
        expect: { rows: rendered(recs.slice(0, width), boundary) }
      });
    }
  }
  return out;
}

// ── F5: echo × delivery shape ──

function echoShapeGrid(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const recs = Array.from({ length: n }, (_, i) => u(`es${i + 1}`, i + 1));
    out.push({
      group: 'optimistic-echo',
      title: `echo shape: ${n} echoes then the whole journal live`,
      why: 'Each journaled row reconciles exactly one echo in place.',
      steps: [...recs.map((r) => echo(r.content)), ...recs.map(live)],
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'optimistic-echo',
      title: `echo shape: ${n} echoes, then the journal restated by a body`,
      why: 'A body supersedes the echoes it covers; no ghost bubble remains.',
      steps: [...recs.map((r) => echo(r.content)), snap(recs)],
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'optimistic-echo',
      title: `echo shape: ${n} echoes, then the journal delivered twice`,
      why: 'A duplicated delivery still reconciles each echo exactly once.',
      steps: [...recs.map((r) => echo(r.content)), ...recs.flatMap((r) => [live(r), live(r)])],
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── F6: mixed surface × boundary × body width ──

function mixedGrid(): Spec[] {
  const out: Spec[] = [];
  for (const mainCount of [2, 3]) {
    for (const teamCount of [1, 2]) {
      for (const boundary of [0, 2]) {
        const mainRows = Array.from({ length: mainCount }, (_, i) => u(`mm${i * 2 + 1}`, i * 2 + 1));
        const teamRows = Array.from({ length: teamCount }, (_, i) => t(`mmt${i * 2 + 2}`, i * 2 + 2));
        const all = [...mainRows, ...teamRows].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
        out.push({
          group: 'teammate',
          title: `mixed grid: ${mainCount} main + ${teamCount} teammate${boundary ? `, boundary ${boundary}` : ''}, body then replay`,
          why: 'A body states the cut for both surfaces and the replay folds by seq.',
          steps: [snap(all, boundary), ...all.map(live)],
          expect: { rows: rendered(mainRows, boundary), teammateRows: rendered(teamRows, boundary) }
        });
      }
    }
  }
  return out;
}

/** The grid catalogue, assembled in family order. */
export const GRID_SPECS: Spec[] = [
  ...shapeGrid(),
  ...stateShapeGrid(),
  ...surfaceShapeGrid(),
  ...boundaryWidthGrid(),
  ...echoShapeGrid(),
  ...mixedGrid()
];

/** The grid catalogue with ids assigned. */
export const GRID_CASES: DebugCase[] = GRID_SPECS.map((s, i) => ({
  id: `f${String(i + 1).padStart(3, '0')}`,
  group: s.group,
  title: s.title,
  why: s.why,
  steps: s.steps,
  expect: s.expect
}));
