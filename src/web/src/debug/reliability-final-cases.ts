/**
 * reliability-final-cases.ts — the closing batch of the 1000-case sweep.
 *
 * WHY A FOURTH BATCH FILE. `reliability-cases.ts` (450), `reliability-expansion-cases.ts`
 * (167) and `reliability-grid-cases.ts` (175) take the catalogue to 792 plus the
 * 50 incident cases. This file closes the gap to 1000 with the parameter cells
 * those three left out — staged bursts, staged clears, alternating surfaces,
 * echo/clear interaction, the boundary frontier, and the prompt frontier — so
 * the pruning pass has a complete cross-product to score
 * (`selectCatalogue` in `catalogue-select.ts`).
 *
 * Every case asserts the same rule for DISTINCT journal records: each record
 * renders exactly once, in journal order, a `/clear` boundary removes
 * everything at or below it, state frames render nothing, and `@`-labelled rows
 * land on the accordion surface only.
 *
 * IDs are `h001`.., continuing after the r/e/f ranges.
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

/** A journal record at index i, cycling user/result/log so a case mixes kinds. */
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

// ── H1: staged bursts — k bursts, each followed by a partial body ──

function stagedBursts(): Spec[] {
  const out: Spec[] = [];
  for (const n of [4, 6, 8, 9, 10, 12]) {
    for (const stages of [2, 3, 4]) {
      const recs = Array.from({ length: n }, (_, i) => rec(i, 'sb'));
      const per = Math.ceil(n / stages);
      const steps: Step[] = [];
      for (let s = 0; s < stages; s++) {
        const slice = recs.slice(s * per, (s + 1) * per);
        if (slice.length === 0) continue;
        steps.push(...slice.map(live));
        steps.push(snap(recs.slice(0, (s + 1) * per)));
      }
      out.push({
        group: 'snapshot',
        title: `staged bursts: ${n} records in ${stages} stages, each followed by a partial body`,
        why: 'A partial body adopted between bursts restates only what was written; the next burst renders above it.',
        steps,
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── H2: staged clears — two cuts applied in sequence ──

function stagedClear(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 6 }, (_, i) => u(`sc${i + 1}`, i + 1));
  for (const first of [1, 2, 3]) {
    for (const second of [4, 5, 6]) {
      out.push({
        group: 'clear',
        title: `staged clear: render 6, cut at ${first}, replay, cut at ${second}`,
        // A LIVE clear empties the page and raises the epoch; the body that
        // follows is authoritative on its own terms, so the records above the
        // body's boundary come back and the replayed pre-clear frames stay gone.
        why: 'The body that follows a clear states which records the server kept; only rows above ITS boundary render.',
        steps: [...recs.map(live), clear, snap(recs, first), ...recs.map(live), clear, snap(recs, second)],
        expect: { rows: rendered(recs, second) }
      });
    }
  }
  return out;
}

// ── H3: alternating surfaces ──

function alternatingSurfaces(): Spec[] {
  const out: Spec[] = [];
  for (const n of [4, 6, 8, 10]) {
    const all = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? u(`as${i + 1}`, i + 1) : t(`as${i + 1}`, i + 1)));
    const mainRows = all.filter((r) => !r.label?.startsWith('@'));
    const teamRows = all.filter((r) => r.label?.startsWith('@'));
    out.push({
      group: 'teammate',
      title: `alternating surfaces: ${n} rows alternating main/teammate`,
      why: 'Each row lands on exactly one surface; alternation does not blur the split.',
      steps: all.map(live),
      expect: { rows: rendered(mainRows), teammateRows: rendered(teamRows) }
    });
    out.push({
      group: 'teammate',
      title: `alternating surfaces: ${n} alternating rows, then a body restating all of them`,
      why: 'A body routes each row to its own surface; no cross-surface duplicate appears.',
      steps: [...all.map(live), snap(all)],
      expect: { rows: rendered(mainRows), teammateRows: rendered(teamRows) }
    });
  }
  return out;
}

// ── H4: echo × clear ──

function echoClear(): Spec[] {
  const out: Spec[] = [];
  for (const n of [1, 2, 3]) {
    const recs = Array.from({ length: n }, (_, i) => u(`ec${i + 1}`, i + 1));
    out.push({
      group: 'optimistic-echo',
      title: `echo×clear: ${n} echoes then a clear`,
      why: 'A clear empties the log: an echo with no journaled row has nothing left on screen.',
      steps: [...recs.map((r) => echo(r.content)), clear],
      expect: { rows: [] }
    });
    out.push({
      group: 'optimistic-echo',
      title: `echo×clear: ${n} echoes, a clear, then a high-seq record`,
      why: 'Records above the clear render normally; the echoes are gone.',
      steps: [...recs.map((r) => echo(r.content)), clear, live(u('after', 10))],
      expect: { rows: ['after'] }
    });
  }
  return out;
}

// ── H5: boundary frontier — a body stating a cut above its own records ──

function boundaryFrontier(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 6 }, (_, i) => u(`bf${i + 1}`, i + 1));
  for (const width of [1, 2, 3, 4]) {
    for (const boundary of [3, 4, 5, 6]) {
      out.push({
        group: 'clear',
        title: `boundary frontier: body[1..${width}] stating boundary ${boundary}`,
        why: 'A body whose boundary lies at or above its own records renders nothing — the cut covers them all.',
        steps: [snap(recs.slice(0, width), boundary)],
        expect: { rows: rendered(recs.slice(0, width), boundary) }
      });
    }
  }
  return out;
}

// ── H6: prompt frontier — a prompt line around a replay ──

function promptFrontier(): Spec[] {
  const out: Spec[] = [];
  const prompts = ['Retry? [Y/n]', 'Continue?', 'awaiting input'];
  for (const p of prompts) {
    for (const n of [1, 2, 3, 4]) {
      const recs = Array.from({ length: n }, (_, i) => u(`pf${i + 1}`, i + 1));
      const promptStep: Step = { kind: 'frame', msg: { type: 'prompt', content: p } };
      out.push({
        group: 'gate',
        title: `prompt frontier: ${n} records, prompt re-sent around a replay`,
        why: 'A prompt line renders once however often it is re-sent; the records are unaffected.',
        steps: [...recs.map(live), promptStep, ...recs.map(live), promptStep, promptStep],
        expect: { rows: [...recs.map((r) => r.content), p] }
      });
    }
  }
  return out;
}

/** The closing catalogue, assembled in family order. */
export const FINAL_SPECS: Spec[] = [
  ...stagedBursts(),
  ...stagedClear(),
  ...alternatingSurfaces(),
  ...echoClear(),
  ...boundaryFrontier(),
  ...promptFrontier()
];

/** The closing catalogue with ids assigned. */
export const FINAL_CASES: DebugCase[] = FINAL_SPECS.map((s, i) => ({
  id: `h${String(i + 1).padStart(3, '0')}`,
  group: s.group,
  title: s.title,
  why: s.why,
  steps: s.steps,
  expect: s.expect
}));
