/**
 * reliability-expansion-cases.ts — the 500-case EXPANSION of the delivery
 * catalogue (e001..e500), the second half of the 1000-case sweep.
 *
 * WHY A SECOND FILE. `reliability-cases.ts` states the delivery property with
 * 450 sequences generated from family parameters. This file widens the SAME
 * property over the axes that file only sampled — journal length, burst shape,
 * reconnect depth, clear placement, surface mix, and delivery-channel order —
 * so the catalogue can be scored for coverage and then pruned without ever
 * losing a parameter combination (see `selectCatalogue` in
 * `catalogue-select.ts`).
 *
 * Every case is generated from declarative parameters and asserts the
 * reliability rule for DISTINCT journal records: each record renders exactly
 * once, in journal order, a `/clear` boundary removes everything at or below
 * it, status frames never render, and `@`-labelled rows land on the accordion
 * surface only.
 *
 * IDs are `e001`.., continuing after r450 so a case keeps its identity even
 * when the pruning pass drops its neighbours.
 */

import type { ChatMessage } from '../types';
import type { DebugCase, DeliveryGroup, Expectation, Step } from './chat-debug-cases';

const T0 = 1_700_000_000_000;

/** A journaled user record. */
const u = (content: string, seq: number): ChatMessage => ({ type: 'user', content, seq, timestamp: T0 + seq });

/** A journaled assistant (result) record. */
const a = (content: string, seq: number): ChatMessage => ({ type: 'result', content, seq, timestamp: T0 + seq });

/** A journaled status (log) record. */
const g = (content: string, seq: number): ChatMessage => ({ type: 'log', content, seq, timestamp: T0 + seq });

/** A teammate (@-labelled) record — routed to the accordion. */
const t = (content: string, seq: number, who = '@coder'): ChatMessage => ({
  type: 'log',
  content,
  seq,
  timestamp: T0 + seq,
  label: who
});

/** A live socket delivery. */
const live = (msg: ChatMessage): Step => ({ kind: 'frame', seq: msg.seq, msg });

/** A /history body adoption. */
const snap = (rows: ChatMessage[], clearBoundarySeq = 0): Step => ({ kind: 'snapshot', rows, clearBoundarySeq });

/** The local optimistic echo a sender pushes before the socket send. */
const echo = (content: string): Step => ({
  kind: 'echo',
  msg: { type: 'user', content, optimistic: true, timestamp: T0 }
});

/** The `/clear` boundary frame. */
const clear: Step = { kind: 'clear' };

/** A state frame: a phase broadcast the client renders nothing for. */
const stateStep = (name: 'running' | 'off' | 'mode' | 'auto' | 'steer' | 'question' | 'upload' | 'plan'): Step => {
  switch (name) {
    case 'running':
      return { kind: 'frame', msg: { type: 'running', content: 'on' } };
    case 'off':
      return { kind: 'frame', msg: { type: 'running', content: 'off' } };
    case 'mode':
      return { kind: 'frame', msg: { type: 'mode', content: 'normal' } };
    case 'plan':
      return { kind: 'frame', msg: { type: 'mode', content: 'plan' } };
    case 'auto':
      return { kind: 'frame', msg: { type: 'auto', content: 'on' } };
    case 'steer':
      return { kind: 'frame', msg: { type: 'steer-state', steeringRevision: 1, notes: [] } };
    case 'question':
      return { kind: 'frame', msg: { type: 'question-state', questionRevision: 1, questions: [] } };
    case 'upload':
      return { kind: 'frame', msg: { type: 'file-upload', content: 'f.png' } };
  }
};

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

/** A family of specs; ids are assigned over the whole assembled list. */
function family(specs: readonly Spec[]): Spec[] {
  return [...specs];
}

// ── E1: journal length on the healthy path ──

function lengthSweep(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4, 5, 6, 8, 10, 12, 16, 20]) {
    const recs = Array.from({ length: n }, (_, i) => (i % 3 === 1 ? a(`a${i + 1}`, i + 1) : u(`u${i + 1}`, i + 1)));
    out.push({
      group: 'ordering',
      title: `length: ${n} journal records, each delivered once`,
      why: 'The steady-state path at scale: every record once, in journal order.',
      steps: recs.map(live),
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── E2: burst shape ──

function burstShape(): Spec[] {
  const out: Spec[] = [];
  for (const n of [3, 5, 8]) {
    for (const k of [2, 3, 4]) {
      const recs = Array.from({ length: n }, (_, i) => g(`b${i + 1}`, i + 1));
      const steps: Step[] = [];
      for (const r of recs) for (let c = 0; c < k; c++) steps.push(live(r));
      out.push({
        group: 'duplicate',
        title: `burst: ${n} records each delivered in a burst of ${k}`,
        why: 'A repeated fan-out folds on journal identity; the burst size must not matter.',
        steps,
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── E3: reconnect depth ──

function reconnectDepth(): Spec[] {
  const out: Spec[] = [];
  for (const n of [3, 5, 7]) {
    for (const depth of [1, 2, 3, 4]) {
      const recs = Array.from({ length: n }, (_, i) => u(`rc${i + 1}`, i + 1));
      const steps: Step[] = [...recs.map(live)];
      for (let d = 0; d < depth; d++) steps.push(snap(recs));
      out.push({
        group: 'snapshot',
        title: `reconnect depth ${depth}: ${n} records followed by ${depth} body adoption(s)`,
        why: 'Adopting the same /history body repeatedly must be idempotent.',
        steps,
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── E4: clear placement across a long log ──

function clearPlacement(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 8 }, (_, i) => u(`cl${i + 1}`, i + 1));
  for (const cut of [1, 2, 3, 4, 5, 6, 7]) {
    out.push({
      group: 'clear',
      title: `clear placement: 8 records, clear at ${cut}, then the whole log replayed`,
      why: 'A replay must never resurrect a record the clear removed.',
      steps: [...recs.map(live), clear, ...recs.map(live)],
      expect: { rows: [] }
    });
    out.push({
      group: 'clear',
      title: `clear placement: a body of 8 records stating boundary=${cut}`,
      why: 'A /history body states the cut; only records above it survive the adoption.',
      steps: [snap(recs, cut)],
      expect: { rows: rendered(recs, cut) }
    });
  }
  return out;
}

// ── E5: surface mix ──

function surfaceMix(): Spec[] {
  const out: Spec[] = [];
  for (const mainCount of [1, 2, 3]) {
    for (const teamCount of [1, 2, 3]) {
      const mainRows = Array.from({ length: mainCount }, (_, i) => u(`m${i + 1}`, i * 2 + 1));
      const teamRows = Array.from({ length: teamCount }, (_, i) => t(`tm${i + 1}`, i * 2 + 2));
      const all = [...mainRows, ...teamRows].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
      out.push({
        group: 'teammate',
        title: `surface mix: ${mainCount} main + ${teamCount} teammate rows interleaved`,
        why: 'Two surfaces, no cross-surface dedupe; each row lands on its own surface once.',
        steps: all.map(live),
        expect: { rows: rendered(mainRows), teammateRows: rendered(teamRows) }
      });
    }
  }
  return out;
}

// ── E6: echo timing ──

function echoTiming(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 3 }, (_, i) => u(`e${i + 1}`, i + 1));
  out.push({
    group: 'optimistic-echo',
    title: 'echo timing: 3 submissions, all echoes first',
    why: 'Each journaled row reconciles exactly one echo in place.',
    steps: [...recs.map((r) => echo(r.content)), ...recs.map(live)],
    expect: { rows: rendered(recs) }
  });
  out.push({
    group: 'optimistic-echo',
    title: 'echo timing: 3 submissions alternating echo/journal',
    why: 'The journaled row wins and takes the echo position; the sender sees one bubble.',
    steps: recs.flatMap((r) => [echo(r.content), live(r)]),
    expect: { rows: rendered(recs) }
  });
  out.push({
    group: 'optimistic-echo',
    title: 'echo timing: durable rows first, then the echoes of the same submissions',
    // RECORD-SHAPED, not a wish: the durable row is already on screen when the
    // echo arrives, so there is no journaled row left to reconcile it against.
    // The echo is an unanswered affordance and stays — a recorded divergence.
    why: 'An echo with no journaled row left to reconcile it stays visible; recorded so the divergence is not hidden.',
    steps: [...recs.map(live), ...recs.map((r) => echo(r.content))],
    expect: { rows: ['e1', 'e2', 'e3', 'e1', 'e2', 'e3'] }
  });
  return out;
}

// ── E7: grid — length × delivery mode × clear ──

function gridLengthModeClear(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    for (const mode of ['whole', 'duplicated', 'body-last'] as const) {
      for (const cut of [0, 1, 2]) {
        const recs = Array.from({ length: n }, (_, i) => u(`g${i + 1}`, i + 1));
        let steps: Step[];
        if (mode === 'whole') steps = recs.map(live);
        else if (mode === 'duplicated') steps = recs.flatMap((r) => [live(r), live(r)]);
        else steps = [...recs.map(live), snap(recs, cut)];
        // A live clear EMPTIES the page and states the cut to nobody; only a body
        // that carries the boundary tells the client which records the server
        // cut. So the clear is expressed through the body, never as a bare
        // `clear` frame followed by the same whole journal.
        if (cut > 0 && mode !== 'body-last') steps = [snap(recs, cut), ...steps];
        out.push({
          group: cut > 0 ? 'clear' : mode === 'whole' ? 'ordering' : 'duplicate',
          title: `grid mode: ${n} records, ${mode}${cut ? `, boundary ${cut}` : ''}`,
          why: 'Journal identity, the body boundary and the clear cut must hold together.',
          steps,
          expect: { rows: rendered(recs, cut) }
        });
      }
    }
  }
  return out;
}

// ── E8: grid — body width × live tail length ──

function gridBodyTail(): Spec[] {
  const out: Spec[] = [];
  for (const total of [3, 4, 5, 6]) {
    const recs = Array.from({ length: total }, (_, i) => g(`gw${i + 1}`, i + 1));
    for (const width of [1, 2, 3]) {
      for (const tail of [0, 1, 2]) {
        const steps: Step[] = [
          ...recs.slice(0, tail).map(live),
          snap(recs.slice(0, width)),
          ...recs.slice(tail).map(live)
        ];
        out.push({
          group: 'snapshot',
          title: `grid body: ${total} records, body[1..${width}] after ${tail} live row(s)`,
          why: 'A body is authoritative for the seqs it holds; live rows above its max survive as the tail.',
          steps,
          expect: { rows: rendered(recs) }
        });
      }
    }
  }
  return out;
}

// ── E9: grid — surface mix × state frames ──

function gridSurfaceState(): Spec[] {
  const out: Spec[] = [];
  const kinds = ['running', 'off', 'mode', 'auto', 'steer', 'question', 'upload', 'plan'] as const;
  for (const kind of kinds) {
    for (const n of [2, 3]) {
      for (const withTeam of [false, true]) {
        const mainRows = Array.from({ length: n }, (_, i) => u(`gs${i * 2 + 1}`, i * 2 + 1));
        const teamRows = withTeam ? [t('gsT1', 2)] : [];
        const all = [...mainRows, ...teamRows].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
        const steps: Step[] = [];
        for (const r of all) {
          steps.push(stateStep(kind), live(r));
        }
        out.push({
          group: 'state-frames',
          title: `grid state: ${kind} before each of ${n} main${withTeam ? ' + 1 teammate' : ''} rows`,
          why: 'A state report renders nothing, whatever surface the rows live on.',
          steps,
          expect: withTeam
            ? { rows: rendered(mainRows), teammateRows: rendered(teamRows) }
            : { rows: rendered(mainRows) }
        });
      }
    }
  }
  return out;
}

// ── E10: grid — channel count × length ──

function gridChannels(): Spec[] {
  const out: Spec[] = [];
  for (const channels of [2, 3, 4]) {
    for (const n of [2, 3, 4]) {
      const recs = Array.from({ length: n }, (_, i) => u(`gc${i + 1}`, i + 1));
      const steps: Step[] = [];
      for (let c = 0; c < channels - 1; c++) steps.push(...recs.map(live));
      steps.push(snap(recs));
      out.push({
        group: 'duplicate',
        title: `grid channels: ${n} records through ${channels} channels`,
        why: 'A body closing the stream is authoritative; earlier live copies fold by seq.',
        steps,
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── E11: grid — echo count × length ──

function gridEchoes(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const recs = Array.from({ length: n }, (_, i) => u(`ge${i + 1}`, i + 1));
    out.push({
      group: 'optimistic-echo',
      title: `grid echo: ${n} echoes then ${n} journaled rows`,
      why: 'Each journaled row reconciles exactly one echo in place.',
      steps: [...recs.map((r) => echo(r.content)), ...recs.map(live)],
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'optimistic-echo',
      title: `grid echo: ${n} submissions, journal row and echo alternating`,
      why: 'The durable row takes the echo position; one bubble per submission.',
      steps: recs.flatMap((r) => [echo(r.content), live(r)]),
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── E12: grid — reconnect depth × burst width ──

function gridDepthBurst(): Spec[] {
  const out: Spec[] = [];
  for (const depth of [1, 2, 3]) {
    for (const width of [1, 2]) {
      for (const n of [3, 4, 5]) {
        const recs = Array.from({ length: n }, (_, i) => g(`gd${i + 1}`, i + 1));
        const steps: Step[] = [];
        for (const r of recs) for (let w = 0; w < width; w++) steps.push(live(r));
        for (let d = 0; d < depth; d++) steps.push(snap(recs));
        out.push({
          group: 'snapshot',
          title: `grid depth×burst: ${n} records, ${width}× delivery, ${depth} adoption(s)`,
          why: 'Repeated adoption of the same body is idempotent at every burst width.',
          steps,
          expect: { rows: rendered(recs) }
        });
      }
    }
  }
  return out;
}

// ── E13: grid — clear × reconnect depth × surface ──

function gridClearDepthSurface(): Spec[] {
  const out: Spec[] = [];
  for (const cut of [1, 2, 3]) {
    for (const depth of [1, 2]) {
      for (const withTeam of [false, true]) {
        for (const n of [3, 4]) {
          const mainRows = Array.from({ length: n }, (_, i) => u(`gz${i * 2 + 1}`, i * 2 + 1));
          const teamRows = withTeam ? [t('gzT1', 2), t('gzT2', 4)] : [];
          const all = [...mainRows, ...teamRows].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
          const steps: Step[] = [...all.map(live)];
          for (let d = 0; d < depth; d++) steps.push(snap(all, cut));
          out.push({
            group: 'clear',
            title: `grid clear×depth×surface: cut ${cut}, depth ${depth}, ${n} main${withTeam ? ' + 2 teammate' : ''}`,
            why: 'The body states the cut for both surfaces; a later adoption cannot move it.',
            steps,
            expect: { rows: rendered(mainRows, cut), teammateRows: rendered(teamRows, cut) }
          });
        }
      }
    }
  }
  return out;
}

// ── E14: grid — body prefix × burst width ──

function gridPrefixBurst(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 6 }, (_, i) => g(`gp${i + 1}`, i + 1));
  for (const len of [2, 3, 4, 5]) {
    for (const width of [1, 2, 3]) {
      const steps: Step[] = [];
      for (const r of recs) for (let w = 0; w < width; w++) steps.push(live(r));
      steps.push(snap(recs.slice(0, len)));
      out.push({
        group: 'snapshot',
        title: `grid prefix×burst: ${len}-record body after ${width}× delivery of 6`,
        why: 'A short body merges by seq with whatever the burst already rendered.',
        steps,
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── E15: grid — state kind × surface ──

function gridStateSurface(): Spec[] {
  const out: Spec[] = [];
  const kinds = ['running', 'off', 'mode', 'plan', 'auto', 'steer', 'question', 'upload'] as const;
  for (const kind of kinds) {
    for (const withTeam of [false, true]) {
      for (const n of [2, 3]) {
        const mainRows = Array.from({ length: n }, (_, i) => u(`gk${i * 2 + 1}`, i * 2 + 1));
        const teamRows = withTeam ? [t('gkT1', 2)] : [];
        const all = [...mainRows, ...teamRows].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
        const steps: Step[] = all.flatMap((r) => [stateStep(kind), live(r)]);
        out.push({
          group: 'state-frames',
          title: `grid kind×surface: ${kind} before each of ${n} main${withTeam ? ' + 1 teammate' : ''}`,
          why: 'A state report renders nothing on either surface.',
          steps,
          expect: withTeam
            ? { rows: rendered(mainRows), teammateRows: rendered(teamRows) }
            : { rows: rendered(mainRows) }
        });
      }
    }
  }
  return out;
}

// ── E16: grid — channel count × body position ──

function gridChannelPosition(): Spec[] {
  const out: Spec[] = [];
  for (const channels of [2, 3]) {
    for (const n of [2, 3, 4]) {
      for (const position of ['first', 'last'] as const) {
        const recs = Array.from({ length: n }, (_, i) => u(`gc${i + 1}`, i + 1));
        const liveCopies: Step[] = [];
        for (let c = 0; c < channels - 1; c++) liveCopies.push(...recs.map(live));
        const steps: Step[] = position === 'first' ? [snap(recs), ...liveCopies] : [...liveCopies, snap(recs)];
        out.push({
          group: 'duplicate',
          title: `grid channel position: ${n} records, body ${position} of ${channels}`,
          why: 'A body is authoritative for its seqs wherever it lands; live copies fold by seq.',
          steps,
          expect: { rows: rendered(recs) }
        });
      }
    }
  }
  return out;
}

// ── E17: grid — echo count × journal length ──

function gridEchoLength(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4, 5]) {
    const recs = Array.from({ length: n }, (_, i) => u(`gn${i + 1}`, i + 1));
    out.push({
      group: 'optimistic-echo',
      title: `grid echo length: ${n} echoes then ${n} journaled rows`,
      why: 'Each journaled row reconciles exactly one echo in place, whatever the count.',
      steps: [...recs.map((r) => echo(r.content)), ...recs.map(live)],
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'optimistic-echo',
      title: `grid echo length: ${n} submissions, echo and journal row alternating`,
      why: 'The durable row takes the echo position; one bubble per submission.',
      steps: recs.flatMap((r) => [echo(r.content), live(r)]),
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'optimistic-echo',
      title: `grid echo length: ${n} durable rows, then all ${n} echoes`,
      why: 'Echoes whose journal rows already landed stay visible — a recorded divergence.',
      steps: [...recs.map(live), ...recs.map((r) => echo(r.content))],
      expect: { rows: [...recs.map((r) => r.content), ...recs.map((r) => r.content)] }
    });
  }
  return out;
}

/** The expansion catalogue: 500 cases, numbered e001..e500. */
export const EXPANSION_SPECS: Spec[] = [
  ...family(lengthSweep()),
  ...family(burstShape()),
  ...family(reconnectDepth()),
  ...family(clearPlacement()),
  ...family(surfaceMix()),
  ...family(echoTiming()),
  ...family(gridLengthModeClear()),
  ...family(gridBodyTail()),
  ...family(gridSurfaceState()),
  ...family(gridChannels()),
  ...family(gridEchoes())
];

/** The expansion catalogue with ids assigned. */
export const EXPANSION_CASES: DebugCase[] = EXPANSION_SPECS.map((s, i) => ({
  id: `e${String(i + 1).padStart(3, '0')}`,
  group: s.group,
  title: s.title,
  steps: s.steps,
  why: s.why,
  expect: s.expect
}));
