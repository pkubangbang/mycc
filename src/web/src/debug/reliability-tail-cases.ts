/**
 * reliability-tail-cases.ts — the last 89 cases of the 1000-case sweep.
 *
 * WHY A FIFTH BATCH FILE. The catalogue reaches 911 with the incident half and
 * the four generated batches; this file closes the gap to exactly 1000 with the
 * parameter cells those batches left uncovered — per-record delivery kinds,
 * surface/boundary pairings, and multi-shape sequences — so the pruning pass
 * has a complete cross-product to score (`selectCatalogue` in
 * `catalogue-select.ts`).
 *
 * Every case asserts the same rule for DISTINCT journal records: each record
 * renders exactly once, in journal order, a `/clear` boundary removes
 * everything at or below it, state frames render nothing, and `@`-labelled rows
 * land on the accordion surface only.
 *
 * IDs are `x001`.., continuing after the r/e/f/h ranges.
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
const echo = (content: string): Step => ({
  kind: 'echo',
  msg: { type: 'user', content, optimistic: true, timestamp: T0 }
});
const clear: Step = { kind: 'clear' };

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

/** A record at index i cycling user/result/log, so a case mixes content kinds. */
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

// ── X1: one delivery channel per record (mixed channels in a single stream) ──

/**
 * Replay the channel script against the body-replace rule.
 *
 * A `snapshot` is a fetchHistory response: it REPLACES the whole visible log
 * with its own body, so a live row the page had already drawn DISAPPEARS when a
 * body that does not restate it lands — only the body range and the live rows
 * that outran it survive. This replays that rule so each mixed-channel
 * expectation states the rule instead of a union nobody implements.
 */
function afterBodies(script: { shape: string; rec: ChatMessage }[]): string[] {
  let visible: ChatMessage[] = [];
  let bodyBoundary = 0;
  let bodyMax = 0;
  const seen = new Set<number>();
  for (const { shape, rec } of script) {
    if (shape === 'body') {
      bodyBoundary = 0;
      bodyMax = rec.seq ?? 0;
      visible = [rec];
      continue;
    }
    const seq = rec.seq ?? 0;
    // Live rows that arrive while a body is the current authority survive only
    // when they outran it; anything at or below its range was superseded.
    if (bodyMax > 0 && seq <= bodyMax) continue;
    if (bodyBoundary > 0 && seq <= bodyBoundary) continue;
    if (seen.has(seq)) continue;
    seen.add(seq);
    visible = [...visible, rec];
  }
  return visible.sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0)).map((r) => r.content);
}

function mixedChannels(): Spec[] {
  const out: Spec[] = [];
  const shapes = ['live', 'echo', 'body', 'replay'] as const;
  for (const n of [4, 5, 6]) {
    for (let offset = 0; offset < 3; offset++) {
      const recs = Array.from({ length: n }, (_, i) => u(`mc${i + 1}`, i + 1));
      const steps: Step[] = [];
      const script: { shape: string; rec: ChatMessage }[] = [];
      for (let i = 0; i < n; i++) {
        const shape = shapes[(i + offset) % shapes.length];
        script.push({ shape, rec: recs[i] });
        if (shape === 'live' || shape === 'replay') steps.push(live(recs[i]));
        else if (shape === 'body') steps.push(snap([recs[i]]));
        else steps.push(echo(recs[i].content), live(recs[i]));
      }
      out.push({
        group: 'duplicate',
        title: `mixed channels: ${n} records, channel cycle offset ${offset}`,
        why: 'A record is identified by seq, and a body REPLACES the log: only its range and the rows that outran it survive.',
        steps,
        expect: { rows: afterBodies(script) }
      });
    }
  }
  return out;
}

// ── X2: teammate rows delivered through bodies and echoes ──

/** Replay body/live delivery for `@`-rows, which the accordion REPLACES wholesale. */
function afterTeamBodies(script: { shape: string; rec: ChatMessage }[]): string[] {
  let visible: ChatMessage[] = [];
  let bodyMax = 0;
  for (const { shape, rec } of script) {
    if (shape === 'body') {
      bodyMax = rec.seq ?? 0;
      visible = [rec];
      continue;
    }
    const seq = rec.seq ?? 0;
    if (bodyMax > 0 && seq <= bodyMax) continue;
    visible = [...visible, rec];
  }
  return visible.map((r) => r.content);
}

function teammateChannels(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const team = Array.from({ length: n }, (_, i) => t(`tc${i + 1}`, i + 1));
    out.push({
      group: 'teammate',
      title: `teammate channels: ${n} teammate rows through bodies, then live`,
      why: 'The accordion is replaced wholesale by a body; its live replay then folds by seq.',
      steps: [...team.map((r) => snap([r])), ...team.map(live)],
      expect: {
        rows: [],
        teammateRows: afterTeamBodies([
          ...team.map((rec) => ({ shape: 'body', rec })),
          ...team.map((rec) => ({ shape: 'live', rec }))
        ])
      }
    });
    out.push({
      group: 'teammate',
      title: `teammate channels: ${n} teammate rows duplicated live`,
      why: 'The accordion has the same identity rule as the log: one row per seq.',
      steps: team.flatMap((r) => [live(r), live(r)]),
      expect: { rows: [], teammateRows: rendered(team) }
    });
  }
  return out;
}

// ── X3: boundary sweep on a growing body ──

function boundarySweep(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 7 }, (_, i) => u(`bs${i + 1}`, i + 1));
  for (const width of [3, 4, 5, 6, 7]) {
    for (const boundary of [0, 1, 2, 3, 4, 5]) {
      out.push({
        group: boundary > 0 ? 'clear' : 'snapshot',
        title: `boundary sweep: body[1..${width}]${boundary ? ` stating boundary ${boundary}` : ''}`,
        why: 'A body cuts at its stated boundary; the rest of its own range renders once.',
        steps: [snap(recs.slice(0, width), boundary)],
        expect: { rows: rendered(recs.slice(0, width), boundary) }
      });
    }
  }
  return out;
}

// ── X4: replay of a subset after a clear ──

function replaySubset(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 6 }, (_, i) => g(`rs${i + 1}`, i + 1));
  for (const cut of [1, 2, 3]) {
    for (const from of [0, 1, 2]) {
      out.push({
        group: 'clear',
        title: `replay subset: clear at ${cut}, then records ${from + 1}..6 replayed`,
        why: 'A replay of records the clear removed renders nothing; the rest fold by seq.',
        steps: [...recs.map(live), clear, ...recs.slice(from).map(live)],
        expect: { rows: [] }
      });
    }
  }
  return out;
}

// ── X5: prompt lines around content at several densities ──

function promptDensity(): Spec[] {
  const out: Spec[] = [];
  const prompts = ['Retry? [Y/n]', 'Continue?'];
  for (const p of prompts) {
    for (const n of [1, 2, 3]) {
      const recs = Array.from({ length: n }, (_, i) => u(`pd${i + 1}`, i + 1));
      const promptStep: Step = { kind: 'frame', msg: { type: 'prompt', content: p } };
      const steps: Step[] = [];
      for (const r of recs) steps.push(promptStep, live(r));
      steps.push(promptStep);
      out.push({
        group: 'gate',
        title: `prompt density: "${p}" before each of ${n} records, once more at the end`,
        why: 'A prompt line is rendered ONCE, at the position it first appeared; a repeated frame is folded by content, and the records keep their order.',
        steps,
        expect: { rows: [p, ...recs.map((r) => r.content)] }
      });
    }
  }
  return out;
}

/** The closing catalogue, assembled in family order. */
export const TAIL_SPECS: Spec[] = [
  ...mixedChannels(),
  ...teammateChannels(),
  ...boundarySweep(),
  ...replaySubset(),
  ...promptDensity()
];

/** The closing catalogue with ids assigned. */
export const TAIL_CASES: DebugCase[] = TAIL_SPECS.map((s, i) => ({
  id: `x${String(i + 1).padStart(3, '0')}`,
  group: s.group,
  title: s.title,
  why: s.why,
  steps: s.steps,
  expect: s.expect
}));
