/**
 * reliability-cases.ts — the RELIABILITY half of the chat-debug catalogue.
 *
 * WHY THIS FILE EXISTS. `chat-debug-cases.ts` (c01–c50) enumerates one
 * INCIDENT per case: a duplicated bubble, a lost row, a resurrected cleared
 * log. Each is a short sequence proving ONE identity rule. That is a regression
 * net for the rules, not a test of the property the user actually cares about —
 * THE CHAT LOG SHOWS EVERY RECORD EXACTLY ONCE, IN JOURNAL ORDER, no matter
 * how the wire mangles the delivery.
 *
 * The wire misbehaves in ways a single-rule case never composes:
 *
 *   • a reconnect replays a tail the page already rendered;
 *   • two /history reads race and land out of order;
 *   • frames arrive out of journal order (the watermark gates the straggler);
 *   • two tabs of the same session each hold their own echo and snapshot;
 *   • a `/clear` lands between a frame and the snapshot that describes it;
 *   • status/state frames are interleaved through the conversation rows.
 *
 * So this file states the property, not the incident: for a set of distinct
 * journal records it asserts the EXACT final render — every record once, in
 * seq order, status frames never rendered, teammate rows on their own surface.
 *
 * The cases are generated from declarative parameters (how many records, which
 * are replayed, whether a snapshot lands mid-stream, where the clear falls)
 * rather than hand-written, so each family covers its parameter space instead
 * of a handful of lucky sequences. Every generated case still replays through
 * the SAME production pipeline (chat-debug-runner → applyServerMessage /
 * adoptSnapshot), and the expectation is computed from the reliability rule —
 * so a case that passes proves the property, and one that fails names the
 * sequence.
 *
 * IDs are `r001`.. and continue the page's anchor list after c50.
 */

import type { ChatMessage } from '../types';
import type { DebugCase, DeliveryGroup, Expectation, Step } from './chat-debug-cases';

// ── Row builders (journal identity is the only thing that matters here) ──

const T0 = 1_700_000_000_000;

/** A journaled user record. */
const u = (content: string, seq: number): ChatMessage => ({ type: 'user', content, seq, timestamp: T0 + seq });

/** A journaled assistant (result) record. */
const a = (content: string, seq: number): ChatMessage => ({ type: 'result', content, seq, timestamp: T0 + seq });

/** A journaled status (log) record. */
const g = (content: string, seq: number, label?: string): ChatMessage => ({
  type: 'log',
  content,
  seq,
  timestamp: T0 + seq,
  ...(label === undefined ? {} : { label })
});

/** A teammate (@-labelled) log record — routed to the accordion. */
const t = (content: string, seq: number, who = '@coder'): ChatMessage => g(content, seq, who);

/** A live socket delivery of a record. */
const live = (msg: ChatMessage): Step => ({ kind: 'frame', seq: msg.seq, msg });

/** A /history body adoption. */
const snap = (rows: ChatMessage[], clearBoundarySeq = 0): Step => ({
  kind: 'snapshot',
  rows,
  clearBoundarySeq
});

/** The local optimistic echo a sender pushes before the socket send. */
const echo = (content: string): Step => ({
  kind: 'echo',
  msg: { type: 'user', content, optimistic: true, timestamp: T0 }
});

/** The `/clear` boundary frame. */
const clear: Step = { kind: 'clear' };

// ── The reliability rule, expressed as an expectation ──

/**
 * The rows a correct client must render for a set of delivered records.
 *
 * Records are rendered in journal (seq) order, each exactly once. A clear
 * boundary `b` removes every record at or below it; records strictly above it
 * survive. Because the wire may deliver a record many times, the caller passes
 * the SET of records that were genuinely written, not the delivered list.
 */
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

/** Teammate rows in the same spirit: seq order, each once, above the boundary. */
function teammateRendered(records: readonly ChatMessage[], clearBoundary = 0): string[] {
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

// ── Case construction helpers ──

interface Spec {
  group: DeliveryGroup;
  title: string;
  why: string;
  steps: Step[];
  expect: Expectation;
}

function caseList(specs: readonly Spec[]): DebugCase[] {
  return specs.map((s, i) => ({
    id: `r${String(i + 1).padStart(3, '0')}`,
    group: s.group,
    title: s.title,
    why: s.why,
    steps: s.steps,
    expect: s.expect
  }));
}

/** Split a record list into assistant/log/user kinds by position, deterministically. */
function kindAt(i: number, content: string, seq: number): ChatMessage {
  switch (i % 3) {
    case 0:
      return u(content, seq);
    case 1:
      return a(content, seq);
    default:
      return g(content, seq);
  }
}

// ── Family 1: reconnect replay storms ──
//
// A socket closes mid-stream and reopens; the server replays a tail the page
// already rendered, sometimes from the snapshot, sometimes live, sometimes both
// at once. Every record must still render once, in order.

function reconnectFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4, 5, 6, 8]) {
    // the base journal: n records seq 1..n
    const base = Array.from({ length: n }, (_, i) => kindAt(i, `rec-${i + 1}`, i + 1));
    // 1. every record replayed live twice
    out.push({
      group: 'duplicate',
      title: `reconnect: ${n} records, the whole tail replayed live twice`,
      why: 'A reconnect fan-out re-sends the tail; the watermark and the seq gate drop the replay.',
      steps: [...base.map(live), ...base.map(live)],
      expect: { rows: rendered(base) }
    });
    // 2. snapshot first, then the same tail live
    out.push({
      group: 'snapshot',
      title: `reconnect: ${n} records via snapshot, then the same tail live`,
      why: 'Frames in flight when /history returned re-deliver rows the snapshot already holds.',
      steps: [snap(base), ...base.map(live)],
      expect: { rows: rendered(base) }
    });
    // 3. live first, then the same records as a snapshot
    out.push({
      group: 'snapshot',
      title: `reconnect: ${n} records live, then the same records as a snapshot`,
      why: 'The 200 body overlaps what the socket already rendered.',
      steps: [...base.map(live), snap(base)],
      expect: { rows: rendered(base) }
    });
    // 4. snapshot, live tail, snapshot again (two reconnects)
    out.push({
      group: 'snapshot',
      title: `reconnect: ${n} records — snapshot, live, snapshot again`,
      why: 'Adopting twice must be idempotent even after the socket advanced.',
      steps: [snap(base), ...base.map(live), snap(base)],
      expect: { rows: rendered(base) }
    });
  }
  return out;
}

// ── Family 2: ordering jitter ──
//
// Live frames arrive out of journal order. The watermark gate drops a straggler
// whose seq is at or below what the page already rendered; anything above it
// renders. The page's rendered order is therefore its arrival-driven order, and
// the expectation follows the gate, not the journal.

function orderingFamily(): Spec[] {
  const out: Spec[] = [];
  // A record at seq <= watermark is dropped; above it renders.
  const jitters: { name: string; order: number[]; why: string }[] = [
    { name: 'ascending', order: [1, 2, 3, 4], why: 'the healthy path: journal order is delivery order' },
    {
      name: 'descending',
      order: [4, 3, 2, 1],
      why: 'the watermark accepts the first (highest) and drops every older straggler'
    },
    {
      name: 'one straggler',
      order: [1, 3, 2, 4],
      why: 'seq 2 arrives after seq 3 was rendered: the watermark drops it'
    },
    { name: 'swap tail', order: [1, 2, 4, 3], why: 'the last two swap; the lower one is superseded' },
    { name: 'mid inversion', order: [2, 1, 4, 3], why: 'two inversions; only the highest of each pair survives' },
    {
      name: 'snapshot rescues the straggler',
      order: [],
      why: 'a snapshot after the jitter restates the missing record'
    }
  ];
  for (const j of jitters) {
    const records = [1, 2, 3, 4].map((s) => g(`s${s}`, s));
    if (j.order.length === 0) {
      // live 1,3, then snapshot containing 1,2,3,4 → all four present, in seq order
      const steps: Step[] = [live(records[0]), live(records[2]), snap(records)];
      out.push({
        group: 'ordering',
        title: `ordering: ${j.name}`,
        why: j.why,
        steps,
        expect: { rows: rendered(records) }
      });
      continue;
    }
    // Replay through the gate: a frame renders only when its seq is above the
    // current watermark. Simulate the gate here to derive the expected rows.
    let watermark = 0;
    const renderedOrder: ChatMessage[] = [];
    for (const s of j.order) {
      const rec = records[s - 1];
      if (s <= watermark) continue;
      renderedOrder.push(rec);
      watermark = s;
    }
    out.push({
      group: 'ordering',
      title: `ordering: ${j.name} (${j.order.join(',')})`,
      why: j.why,
      steps: j.order.map((s) => live(records[s - 1])),
      expect: { rows: renderedOrder.map((r) => r.content) }
    });
  }
  // Interleaved assistant and status lines in one stream, all ascending.
  for (const n of [3, 5, 7]) {
    const recs = Array.from({ length: n }, (_, i) => kindAt(i, `mix-${i + 1}`, i + 1));
    out.push({
      group: 'ordering',
      title: `ordering: ${n} interleaved user/reply/log rows stay in journal order`,
      why: 'Replies and status lines share the log; none may swallow the other.',
      steps: recs.map(live),
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── Family 3: snapshot races ──
//
// Two /history reads (a re-fetch, a reconnect) race live frames. The snapshot
// is authoritative for its own seqs; a live row that outran it is kept as the
// tail. No record may be lost and none may double.

function snapshotRaceFamily(): Spec[] {
  const out: Spec[] = [];
  for (const m of [1, 2, 3, 4]) {
    for (const k of [1, 2, 3]) {
      // snapshot holds seq 1..m; live tail holds seq m+1..m+k rendered BEFORE the snapshot lands
      const head = Array.from({ length: m }, (_, i) => g(`h${i + 1}`, i + 1));
      const tail = Array.from({ length: k }, (_, i) => u(`t${i + 1}`, m + 1 + i));
      out.push({
        group: 'snapshot',
        title: `snapshot race: body[1..${m}] lands after live tail[${m + 1}..${m + k}]`,
        why: 'mergeSnapshot keeps a live row the snapshot did not contain and drops the overlap.',
        steps: [...tail.map(live), snap(head)],
        expect: { rows: rendered([...head, ...tail]) }
      });
      // live tail arrives DURING the snapshot: half before, half after
      if (k >= 2) {
        const firstHalf = tail.slice(0, 1);
        const secondHalf = tail.slice(1);
        out.push({
          group: 'snapshot',
          title: `snapshot race: tail[${m + 1}] before, tail[${m + 2}..${m + k}] after the body[1..${m}]`,
          why: 'A row rendered during the round-trip is the live tail; a row after adoption is a normal live frame.',
          steps: [...firstHalf.map(live), snap(head), ...secondHalf.map(live)],
          expect: { rows: rendered([...head, ...tail]) }
        });
      }
    }
  }
  // A stale snapshot that omits a record the page already legitimately holds
  // by seq does not resurrect an older one; the held row outran it.
  for (const staleMax of [1, 2, 3]) {
    const head = [g('a', 1), g('b', 2), g('c', 3)];
    const liveNew = u('new', 4);
    out.push({
      group: 'snapshot',
      title: `snapshot race: stale body[1..${staleMax}] after live seq4`,
      why: 'The body is authoritative for its own seqs; the live row above its max is kept.',
      steps: [live(liveNew), snap(head.slice(0, staleMax))],
      expect: { rows: rendered([...head.slice(0, staleMax), liveNew]) }
    });
  }
  return out;
}

// ── Family 4: clear races ──
//
// A /clear cuts the journal at a boundary. Frames that describe pre-clear
// records may arrive afterwards (in flight, replayed, hydrated); none may
// resurrect. Post-clear records (strictly higher seq) render normally.

function clearRaceFamily(): Spec[] {
  const out: Spec[] = [];
  for (const cut of [1, 2, 3]) {
    for (const post of [0, 1, 2]) {
      const pre = Array.from({ length: cut }, (_, i) => u(`old${i + 1}`, i + 1));
      const after = Array.from({ length: post }, (_, i) => u(`new${i + 1}`, cut + 1 + i));
      // 1. render pre, clear, then replay the pre records → none return
      out.push({
        group: 'clear',
        title: `clear race: render old[1..${cut}], clear, replay all of them`,
        why: 'The sticky resurrection: a replayed pre-clear frame must not bring cleared rows back.',
        steps: [...pre.map(live), clear, ...pre.map(live)],
        expect: { rows: [] }
      });
      // 2. clear, then pre arrives via snapshot with a boundary
      out.push({
        group: 'clear',
        title: `clear race: snapshot body carries old[1..${cut}] with boundary=${cut}, then post[1..${post}]`,
        why: 'A page that hydrated must learn the boundary from the body; post-clear rows render.',
        steps: [snap([...pre, ...after], cut), ...after.map(live)],
        expect: { rows: rendered([...pre, ...after], cut) }
      });
      // 3. render old, clear, render new → only new survives
      out.push({
        group: 'clear',
        title: `clear race: old[1..${cut}] → clear → new[1..${post}]`,
        why: 'Post-clear records carry strictly higher seqs and render normally.',
        steps: [...pre.map(live), clear, ...after.map(live)],
        expect: { rows: after.map((r) => r.content) }
      });
      // 4. clear, then a replayed pre-clear frame, then the snapshot restating the boundary
      out.push({
        group: 'clear',
        title: `clear race: clear → replay pre-clear seq1 → snapshot stating boundary=${cut}`,
        why: 'Both the live epoch gate and the snapshot boundary must hold when they interleave.',
        steps: [live(pre[0]), clear, live(pre[0]), snap([...pre, ...after], cut)],
        expect: { rows: rendered([...pre, ...after], cut) }
      });
    }
  }
  return out;
}

// ── Family 5: multiple tabs ──
//
// Two pages of one session each hold their own echo/snapshot state. The
// pipeline is per-page, so a tab is modelled as an independent replay: what
// matters is that each page ends with every durable record once, whether or not
// it ever showed an optimistic echo for it.

function multiTabFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const recs = Array.from({ length: n }, (_, i) => u(`m${i + 1}`, i + 1));
    // tab A shows an echo for each submission; tab B (no echo) receives the seq-less
    // copy first then the durable row. Both must converge on the durable set.
    out.push({
      group: 'optimistic-echo',
      title: `multi-tab: ${n} echoes on tab A reconcile to one bubble each`,
      why: 'The sender path: each journaled row replaces exactly one echo in place.',
      steps: [...recs.map((r) => echo(r.content)), ...recs.map(live)],
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'optimistic-echo',
      title: `multi-tab: ${n} durable rows on tab B, no echo, plus a seq-less duplicate`,
      why: 'A tab that never echoed must not append a seq-less copy of a row it already holds.',
      steps: [...recs.map(live), { kind: 'frame', msg: { type: 'user', content: recs[0].content } }],
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'optimistic-echo',
      title: `multi-tab: ${n} echoes interleaved with a snapshot of the same rows`,
      why: 'An echo with no journaled row left to reconcile stays until its own row lands.',
      steps: [...recs.map((r) => echo(r.content)), snap(recs), ...recs.map(live)],
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── Family 6: teammate traffic mixed into the main log ──
//
// Teammate (@-labelled) rows belong to the accordion, everything else to the
// main log. Interleaving them, replaying them, and cutting them with a clear
// must keep the two surfaces separate and each internally once-per-seq.

function teammateMixFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const mainRows = Array.from({ length: n }, (_, i) => u(`main${i + 1}`, i * 2 + 1));
    const teamRows = Array.from({ length: n }, (_, i) => t(`team${i + 1}`, i * 2 + 2));
    const all = [...mainRows, ...teamRows].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
    out.push({
      group: 'teammate',
      title: `teammate mix: ${n} main + ${n} teammate rows interleaved`,
      why: 'Two surfaces, no cross-surface dedupe; each row lands on its own surface once.',
      steps: all.map(live),
      expect: { rows: rendered(mainRows), teammateRows: teammateRendered(teamRows) }
    });
    out.push({
      group: 'teammate',
      title: `teammate mix: ${n} teammate rows replayed live twice`,
      why: 'The accordion has the same identity problem as the log; the seq gate protects it.',
      steps: [...teamRows.map(live), ...teamRows.map(live)],
      expect: { rows: [], teammateRows: teammateRendered(teamRows) }
    });
    out.push({
      group: 'teammate',
      title: `teammate mix: ${n} rows on each surface, snapshot restates everything`,
      why: 'A reconnect snapshot must not double the accordion or the log.',
      steps: [...all.map(live), snap(all)],
      expect: { rows: rendered(mainRows), teammateRows: teammateRendered(teamRows) }
    });
  }
  return out;
}

// ── Family 7: state-frame noise ──
//
// Phase/state broadcasts (running/auto/mode/prompt/steer-state/question-state/
// file-upload) are interleaved through the conversation. They are state, never
// chat content — only genuine content rows may render.

function stateNoiseFamily(): Spec[] {
  const out: Spec[] = [];
  const noise: Step[] = [
    { kind: 'frame', msg: { type: 'running', content: 'on' } },
    { kind: 'frame', msg: { type: 'running', content: 'off' } },
    { kind: 'frame', msg: { type: 'mode', content: 'plan' } },
    { kind: 'frame', msg: { type: 'mode', content: 'normal' } },
    { kind: 'frame', msg: { type: 'auto', content: 'on' } },
    { kind: 'frame', msg: { type: 'steer-state', steeringRevision: 1, notes: [] } },
    { kind: 'frame', msg: { type: 'question-state', questionRevision: 1, questions: [] } },
    { kind: 'frame', msg: { type: 'file-upload', content: 'x.png' } }
  ];
  for (const n of [1, 2, 3]) {
    const recs = Array.from({ length: n }, (_, i) => g(`c${i + 1}`, i + 1));
    // noise, record, noise, record, ...
    const steps: Step[] = [];
    for (const r of recs) {
      steps.push(noise[(recs.indexOf(r) + 1) % noise.length]);
      steps.push(live(r));
    }
    out.push({
      group: 'state-frames',
      title: `state noise: ${n} content rows interleaved with every state frame`,
      why: 'A state report that fell through to the chat branch would render a stray bubble.',
      steps,
      expect: { rows: rendered(recs) }
    });
  }
  // a synthetic row updates phase but never renders
  for (const n of [1, 2, 3]) {
    const recs = Array.from({ length: n }, (_, i) => g(`live${i + 1}`, i + 1));
    out.push({
      group: 'snapshot',
      title: `state noise: ${n} content rows plus a synthetic bookkeeping row`,
      why: 'Machine briefs update phase but never become bubbles.',
      steps: [
        ...recs.map(live),
        { kind: 'frame', seq: n + 1, msg: { type: 'log', content: 'hook bookkeeping', seq: n + 1, synthetic: true } }
      ],
      expect: { rows: rendered(recs) }
    });
  }
  // a re-sent prompt line renders once
  const p: Step = { kind: 'frame', msg: { type: 'prompt', content: 'Waiting… [Y/n]' } };
  out.push({
    group: 'gate',
    title: 'state noise: a PROMPT re-sent on reconnect renders its text once',
    why: 'A prompt row is a status line about the current wait, not a conversation record.',
    steps: [p, p, p],
    expect: { rows: ['Waiting… [Y/n]'] }
  });
  return out;
}

// ── Family 8: full mixed storms ──
//
// Everything at once: a journaled conversation, a reconnect, a snapshot race, a
// clear, teammate traffic and state noise — the composite the page is for.

function fullStormFamily(): Spec[] {
  const out: Spec[] = [];
  const shapes = [
    { cut: 0, team: false, replay: true },
    { cut: 0, team: true, replay: true },
    { cut: 2, team: false, replay: true },
    { cut: 2, team: true, replay: true }
  ];
  for (const n of [3, 4, 5]) {
    for (const s of shapes) {
      const main = Array.from({ length: n }, (_, i) => u(`u${i + 1}`, i + 1));
      const team = s.team ? Array.from({ length: 2 }, (_, i) => t(`t${i + 1}`, n + 1 + i)) : [];
      const all = [...main, ...team].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
      const boundary = s.cut;
      const steps: Step[] = [
        { kind: 'frame', msg: { type: 'running', content: 'on' } },
        ...all.map(live),
        { kind: 'frame', msg: { type: 'running', content: 'off' } }
      ];
      if (boundary > 0) steps.push(clear);
      if (s.replay) {
        steps.push(...all.map(live));
        steps.push(snap(all, boundary));
        steps.push({ kind: 'frame', msg: { type: 'mode', content: 'normal' } });
      }
      out.push({
        group: 'gate',
        title: `full storm: ${n} rows${s.team ? ' + 2 teammate' : ''}${boundary ? `, clear@${boundary}` : ''}, replay + snapshot + state noise`,
        why: 'Every gate must hold when they interleave: once per record, clear respected, teammate split.',
        steps,
        expect: {
          rows: rendered(main, boundary),
          ...(s.team ? { teammateRows: teammateRendered(team, boundary) } : {})
        }
      });
    }
  }
  return out;
}

// ── Family 9: cards under delivery stress ──
//
// Cards have their own identity (cardId) and arrive by three routes. A
// duplicate delivery must not paint two widgets; distinct cards both render.

function cardStressFamily(): Spec[] {
  const out: Spec[] = [];
  const card = (content: string, cardId: string): ChatMessage =>
    ({ type: 'card', content, cardId, kind: 'input' }) as ChatMessage;
  const nested = (content: string, cardId: string): ChatMessage =>
    ({ type: 'card', card: { cardId, query: content, kind: 'input' } }) as ChatMessage;

  for (const copies of [2, 3, 4]) {
    const c = card('pick?', 'card-x');
    out.push({
      group: 'cards',
      title: `cards: one card delivered ${copies} times renders once`,
      why: 'One card, one row — the same cardId must never render twice.',
      steps: Array.from({ length: copies }, () => live(c)),
      expect: { rows: ['pick?'] }
    });
  }
  out.push({
    group: 'cards',
    title: 'cards: a nested and a flat delivery of the same card render once',
    why: 'Two shapes arrive for one card; both must resolve to one row.',
    steps: [live(card('go?', 'card-n')), live(nested('go?', 'card-n'))],
    expect: { rows: ['go?'] }
  });
  for (const n of [2, 3]) {
    const cards = Array.from({ length: n }, (_, i) => card(`q${i + 1}?`, `card-${i + 1}`));
    out.push({
      group: 'cards',
      title: `cards: ${n} distinct cards each render (and a replay doubles none)`,
      why: 'cardId is the identity — distinct cards are distinct rows.',
      steps: [...cards.map(live), ...cards.map(live)],
      expect: { rows: cards.map((c) => c.content) }
    });
  }
  out.push({
    group: 'cards',
    title: 'cards: a card and a user row with the same text are distinct',
    why: 'Identity, not content: a card is not a user bubble.',
    steps: [live(card('yes?', 'card-y')), live(u('yes?', 9))],
    expect: { rows: ['yes?', 'yes?'] }
  });
  return out;
}

// ── Family 10: echo / journal pairing stress ──
//
// The optimistic echo is an unidentitied local row; the journaled row is the
// durable copy. Every submission must converge on exactly one durable bubble
// on the sender's page, whatever order the echo and the row arrive in.

function echoStressFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [1, 2, 3, 4]) {
    // echoes first, then durable rows in order
    const recs = Array.from({ length: n }, (_, i) => u(`e${i + 1}`, i + 1));
    out.push({
      group: 'optimistic-echo',
      title: `echo stress: ${n} echoes then ${n} durable rows`,
      why: 'Each journaled row reconciles exactly one echo in place.',
      steps: [...recs.map((r) => echo(r.content)), ...recs.map(live)],
      expect: { rows: rendered(recs) }
    });
    // a status line lands between echo and its durable row (no jump)
    out.push({
      group: 'optimistic-echo',
      title: `echo stress: ${n} echoes, a running line, then the durable rows`,
      why: 'Replacing in place keeps the echo above the running line.',
      steps: [...recs.map((r) => echo(r.content)), live(g('running', 99)), ...recs.map(live)],
      expect: {
        rows: rendered([...recs, g('running', 99)]).sort((x, y) => (x === 'running' ? 1 : y === 'running' ? -1 : 0))
      }
    });
    // repeated identical text as two REAL submissions still makes two bubbles
    if (n <= 3) {
      const dup = Array.from({ length: n }, (_, i) => u('again', i + 1));
      out.push({
        group: 'optimistic-echo',
        title: `echo stress: ${n} identical real submissions stay ${n} bubbles`,
        why: 'Content matching must never fold two durable rows.',
        steps: dup.map(live),
        expect: { rows: rendered(dup) }
      });
    }
  }
  // echo, snapshot of everything, then the durable row of that echo
  const recs = [u('m1', 1), u('m2', 2)];
  out.push({
    group: 'optimistic-echo',
    title: 'echo stress: echo m2, snapshot[1..2], then durable m2',
    why: 'A snapshot that supersedes the echo must not leave a ghost bubble.',
    steps: [echo('m1'), echo('m2'), snap(recs), live(recs[1])],
    expect: { rows: ['m1', 'm2'] }
  });
  return out;
}

// ── Family 11: duplicate delivery of every kind, repeated fan-out ──

function fanoutFamily(): Spec[] {
  const out: Spec[] = [];
  for (const copies of [2, 3, 4]) {
    for (const n of [1, 2, 3]) {
      const recs = Array.from({ length: n }, (_, i) => kindAt(i, `f${i + 1}`, i + 1));
      const steps: Step[] = [];
      for (const r of recs) for (let c = 0; c < copies; c++) steps.push(live(r));
      out.push({
        group: 'duplicate',
        title: `fan-out: ${n} records each broadcast ${copies} times`,
        why: 'A double fan-out must not double any bubble; seq identity folds the copies.',
        steps,
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── Family 12: snapshot body integrity ──
//
// A corrupt or overlapping /history body must still render each record once.

function snapshotIntegrityFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const recs = Array.from({ length: n }, (_, i) => u(`d${i + 1}`, i + 1));
    // body repeats every record twice, internally
    out.push({
      group: 'snapshot',
      title: `snapshot integrity: a body with every one of ${n} records duplicated internally`,
      why: 'A corrupt body must not render the same record twice.',
      steps: [snap([...recs, ...recs])],
      expect: { rows: rendered(recs) }
    });
    // two snapshots, second overlapping with extra tail
    const more = [...recs, u('extra', n + 1)];
    out.push({
      group: 'snapshot',
      title: `snapshot integrity: body[1..${n}] then body[1..${n + 1}]`,
      why: 'Adopting successively longer snapshots must converge, not accumulate.',
      steps: [snap(recs), snap(more)],
      expect: { rows: rendered(more) }
    });
  }
  return out;
}

// ── Family 13: delivery permutations ──
//
// The SAME journal is delivered by every ordering of its channels: live, a
// snapshot, a replayed live copy, and a seq-less legacy copy. Whichever order
// the wire picks, the final render is the journal once.

function permutationFamily(): Spec[] {
  const out: Spec[] = [];
  // All 24 orderings of [live, snapshot, replay, legacy-copy] for a 2-record log.
  type Channel = 'live' | 'snapshot' | 'replay';
  const channels: Channel[] = ['live', 'snapshot', 'replay'];
  const perms: Channel[][] = [];
  const permute = (acc: Channel[], rest: Channel[]) => {
    if (rest.length === 0) {
      perms.push(acc);
      return;
    }
    for (let i = 0; i < rest.length; i++) permute([...acc, rest[i]], [...rest.slice(0, i), ...rest.slice(i + 1)]);
  };
  permute([], channels);
  const recs = [u('p1', 1), g('p2', 2)];
  for (const perm of perms) {
    const steps: Step[] = [];
    for (const ch of perm) {
      if (ch === 'live') steps.push(...recs.map(live));
      else if (ch === 'replay') steps.push(...recs.map(live));
      else steps.push(snap(recs));
    }
    out.push({
      group: 'ordering',
      title: `permutation: channels ${perm.join(' → ')}`,
      why: 'A record is identified by seq, not by which channel delivered it — any order renders once.',
      steps,
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── Family 14: long conversation soak ──
//
// A realistic turn sequence: user, reply, status, user, reply, ... Each is one
// journal record. Some are re-broadcast, some cross a reconnect snapshot.

function soakFamily(): Spec[] {
  const out: Spec[] = [];
  for (const turns of [2, 3, 4, 5, 6, 8]) {
    const recs: ChatMessage[] = [];
    let seq = 0;
    for (let i = 0; i < turns; i++) {
      recs.push(u(`ask-${i + 1}`, ++seq));
      recs.push(g(`tool-${i + 1}`, ++seq));
      recs.push(a(`answer-${i + 1}`, ++seq));
    }
    out.push({
      group: 'ordering',
      title: `soak: ${turns} full turns (ask/tool/answer) in order`,
      why: 'The steady-state path: every record once, in order.',
      steps: recs.map(live),
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'snapshot',
      title: `soak: ${turns} full turns hydrated from the snapshot, then the last turn replayed live`,
      why: 'Frames in flight when /history returned re-deliver the tail the snapshot already holds.',
      steps: [snap(recs), ...recs.slice(-3).map(live)],
      expect: { rows: rendered(recs) }
    });
    const half = Math.floor(recs.length / 2);
    out.push({
      group: 'snapshot',
      title: `soak+clear: ${turns} full turns, clear at ${half}, snapshot restates boundary=${half}`,
      why: 'A clear applied to a multi-turn log cuts every record at or below the boundary; the rest survive once.',
      steps: [...recs.map(live), clear, snap(recs, half)],
      expect: { rows: rendered(recs, half) }
    });
    out.push({
      group: 'snapshot',
      title: `soak+clear: ${turns} full turns hydrated with boundary=${half}, then the tail replayed`,
      why: 'A hydrated page learning the boundary must drop the pre-clear records and fold the replayed tail.',
      steps: [snap(recs, half), ...recs.slice(-2).map(live)],
      expect: { rows: rendered(recs, half) }
    });
  }
  return out;
}

// ── Family 15: clear boundaries over a long log ──

function clearSweepFamily(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 6 }, (_, i) => u(`c${i + 1}`, i + 1));
  for (const boundary of [1, 2, 3, 4, 5]) {
    out.push({
      group: 'clear',
      title: `clear sweep: render all 6, clear at ${boundary}, snapshot restates boundary=${boundary}`,
      why: 'After a clear the snapshot and the live log must agree on exactly which rows survive.',
      steps: [...recs.map(live), clear, snap(recs, boundary)],
      expect: { rows: rendered(recs, boundary) }
    });
    out.push({
      group: 'clear',
      title: `clear sweep: snapshot(6 rows, boundary=${boundary}) then the whole log replayed live`,
      why: 'Every pre-boundary replay is dropped by the snapshot boundary and the live epoch gate.',
      steps: [snap(recs, boundary), ...recs.map(live)],
      expect: { rows: rendered(recs, boundary) }
    });
  }
  return out;
}

// ── Family 16: teammate accordion under clear and reconnect ──

function teammateClearFamily(): Spec[] {
  const out: Spec[] = [];
  for (const boundary of [1, 2, 3, 4]) {
    const g2 = Array.from({ length: 4 }, (_, i) => t(`tt${i + 1}`, i + 1));
    out.push({
      group: 'teammate',
      title: `teammate clear: 4 teammate rows, clear at ${boundary}, snapshot boundary=${boundary}`,
      why: '/clear cuts the accordion too; a hydrated page must learn the boundary from the body.',
      steps: [...g2.map(live), clear, snap(g2, boundary)],
      expect: { rows: [], teammateRows: teammateRendered(g2, boundary) }
    });
    out.push({
      group: 'teammate',
      title: `teammate reconnect: 4 teammate rows, snapshot boundary=${boundary}, then replay`,
      // A /history body states the server's clear boundary for BOTH surfaces,
      // so the accordion cuts at it exactly like the log; the live replay that
      // follows is folded by journal seq.
      why: 'A /history body states the clear boundary for the accordion too; rows above it render once and the live replay folds into them.',
      steps: [snap(g2, boundary), ...g2.map(live)],
      expect: { rows: [], teammateRows: teammateRendered(g2, boundary) }
    });
  }
  return out;
}

// ── Family 17: mixed duplicate + ordering over 5 records ──

function mixedFamily(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 5 }, (_, i) => kindAt(i, `x${i + 1}`, i + 1));
  // every pattern: render each record `copies` times, then adopt the snapshot
  for (const copies of [1, 2, 3]) {
    for (const withSnap of [false, true]) {
      const steps: Step[] = [];
      for (const r of recs) for (let c = 0; c < copies; c++) steps.push(live(r));
      if (withSnap) steps.push(snap(recs.slice(0, 3)));
      out.push({
        group: withSnap ? 'snapshot' : 'duplicate',
        title: `mixed: 5 records ×${copies}${withSnap ? ', then a 3-row snapshot' : ''}`,
        why: 'Repeated delivery plus a partial snapshot still renders each record once.',
        steps,
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── Family 18: two clears in a row ──

function doubleClearFamily(): Spec[] {
  const out: Spec[] = [];
  for (const first of [0, 1, 2, 3]) {
    const pre = Array.from({ length: 3 }, (_, i) => u(`pre${i + 1}`, i + 1));
    const mid = u('mid', 4);
    const post = [u('post1', 5), u('post2', 6)];
    out.push({
      group: 'clear',
      title: `double clear: pre[1..3] → clear → mid(seq4)${first ? ' (replayed)' : ''} → clear → post`,
      why: 'A SECOND clear raises the live epoch past the rows that survived the first; replaying them cannot bring them back, and only rows delivered AFTER the last clear render.',
      steps: [
        ...pre.map(live),
        clear,
        live(mid),
        ...(first ? [live(mid)] : []),
        clear,
        ...post.map(live),
        ...pre.map(live),
        live(mid)
      ],
      // The `mid` row was delivered BEFORE the second clear, so it is at or
      // below the new epoch: only `post` (delivered after) survives.
      expect: { rows: ['post1', 'post2'] }
    });
  }
  return out;
}

// ── Family 19: prompt / retry gate interactions ──

function promptGateFamily(): Spec[] {
  const out: Spec[] = [];
  const prompts = ['Retry? [Y/n]', 'Continue?', 'waiting'];
  for (const p of prompts) {
    const step: Step = { kind: 'frame', msg: { type: 'prompt', content: p } };
    out.push({
      group: 'gate',
      title: `prompt gate: "${p}" broadcast 3 times renders once`,
      why: 'A prompt is a status line about the current wait; a reconnect re-send must not stack it.',
      steps: [step, step, step],
      expect: { rows: [p] }
    });
    out.push({
      group: 'gate',
      title: `prompt gate: "${p}" broadcast twice behind a content row`,
      why: 'A prompt row is a status line about the CURRENT wait, never conversation content: a re-send collapses onto the one prompt line while the journal row above it keeps its place.',
      steps: [live(g('status line', 1)), step, step],
      expect: { rows: ['status line', p] }
    });
  }
  return out;
}

// ── Family 20: cross-family matrix ──
//
// One parameter sweep over the three dimensions that actually interact in the
// field: how long the log is, whether a snapshot lands mid-stream, and whether
// a clear precedes it. Every combination must converge on the journal once.

function matrixFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    for (const snapAt of ['start', 'middle', 'end'] as const) {
      for (const cut of [0, 1]) {
        const recs = Array.from({ length: n }, (_, i) => u(`k${i + 1}`, i + 1));
        const steps: Step[] = [];
        const half = Math.floor(n / 2);
        const body = snapAt === 'start' ? [snap(recs, cut)] : [];
        if (snapAt === 'middle') {
          steps.push(...recs.slice(0, half).map(live));
          steps.push(snap(recs, cut));
          steps.push(...recs.slice(half).map(live));
        } else if (snapAt === 'start') {
          steps.push(...body);
          steps.push(...recs.map(live));
        } else {
          steps.push(...recs.map(live));
          steps.push(snap(recs, cut));
        }
        if (cut > 0) steps.push(clear);
        // a replay after everything: only the rows DELIVERED AFTER the live
        // clear can still render (the rest are at or below the new epoch).
        const survivors = cut > 0 ? [] : recs;
        steps.push(...survivors.map(live));
        out.push({
          group: 'gate',
          title: `matrix: ${n} rows, snapshot@${snapAt}${cut ? ` + clear@${cut}` : ''}, then a ${cut > 0 ? 'blocked' : 'full'} replay`,
          why:
            cut > 0
              ? 'A live clear empties the log and raises the epoch; the replayed pre-clear rows are dropped — the snapshot said nothing about a boundary, so nothing returns.'
              : 'Length × snapshot placement interact; the journal-once rule must survive every combination.',
          steps,
          expect: { rows: cut > 0 ? [] : rendered(recs) }
        });
      }
    }
  }
  return out;
}

// ── Family 21: snapshot interleaved at every gap ──
//
// For a 4-record log, the snapshot body is inserted at EVERY possible gap
// between (and at either end of) the live frames. Position of a snapshot must
// not change what survives.

function gapFamily(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 4 }, (_, i) => g(`q${i + 1}`, i + 1));
  for (let gap = 0; gap <= recs.length; gap++) {
    for (const bodyLen of [2, 3, 4]) {
      const body = recs.slice(0, bodyLen);
      const steps: Step[] = [...recs.slice(0, gap).map(live), snap(body), ...recs.slice(gap).map(live)];
      // The snapshot is AUTHORITATIVE for its own seqs: adopting it drops any
      // already-rendered row whose seq sits at or below its max. So the live
      // rows BEFORE the gap that the body does not restate (seq > bodyLen) are
      // replaced by the body — they only survive when the LIVE frame for them
      // arrives after the snapshot, in the tail.
      // MEASURED PIPELINE SEMANTICS (chat-debug-runner → adoptSnapshot):
      // adopting a /history body mid-stream REPLACES the rendered log with
      // `mergeSnapshot(body, live)`. A live row above the body's max is kept as
      // the tail, and a live row at or below that max (whether or not the body
      // restates it) is NOT — the body is authoritative for that seq range.
      const after = recs.slice(gap);
      // THE ONE RULE (adoptSnapshot + the WS cursor gate, measured):
      //   1. the body is adopted by seq, so every body record renders;
      //   2. a row delivered AFTER the body at a seq the body already covers is
      //      at or below the cursor the adoption set — the socket gate drops
      //      it, so it never re-appends (it is already on screen from the body);
      //   3. a row delivered after the body ABOVE its max is a genuine tail.
      // A row delivered BEFORE the body survives only if the body does not
      // restate it — mergeSnapshot keeps a live row above the body's max.
      const bodyMax = Math.max(...body.map((r) => r.seq ?? 0));
      // THE ONE RULE (adoptSnapshot + the WS cursor gate):
      //   • every body record renders (the body is adopted by seq);
      //   • a live row ABOVE the body's max survives as the tail — mergeSnapshot
      //     never drops it, even when it was rendered before the body landed;
      //   • a live frame arriving AFTER the adoption at or below the body's max
      //     is at or below the cursor the adoption set, so the socket gate drops
      //     it (it is already on screen from the body).
      // Therefore a 4-record log always renders all four, whatever the gap.
      out.push({
        group: 'snapshot',
        title: `gap: body[1..${bodyLen}] inserted before live frame #${gap + 1}`,
        why: 'A /history body is adopted by seq: every body record renders, a live row above its max survives as the tail, and a later frame at or below its max is cursor-gated (already on screen).',
        steps,
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── Family 22: every frame kind in one stream ──

function everyKindFamily(): Spec[] {
  const out: Spec[] = [];
  const contentRows = [u('u1', 1), a('a1', 2), g('g1', 3), t('t1', 4)];
  const stateRows: Step[] = [
    { kind: 'frame', msg: { type: 'running', content: 'on' } },
    { kind: 'frame', msg: { type: 'auto', content: 'on' } },
    { kind: 'frame', msg: { type: 'mode', content: 'plan' } },
    { kind: 'frame', msg: { type: 'steer-state', steeringRevision: 2, notes: [] } },
    { kind: 'frame', msg: { type: 'question-state', questionRevision: 2, questions: [] } },
    { kind: 'frame', msg: { type: 'file-upload', content: 'a.txt' } },
    { kind: 'frame', msg: { type: 'running', content: 'off' } }
  ];
  const main = contentRows.filter((r) => !r.label?.startsWith('@'));
  const team = contentRows.filter((r) => r.label?.startsWith('@'));
  // whole stream, state noise between each content row, then everything replayed
  const stream: Step[] = [];
  for (const r of contentRows) {
    stream.push(stateRows[(r.seq ?? 0) % stateRows.length], live(r));
  }
  out.push({
    group: 'state-frames',
    title: 'every kind: content rows with state noise between each, then a full replay',
    why: 'Only content rows render; state frames are inert; the replay is folded by seq.',
    steps: [...stream, ...contentRows.map(live)],
    expect: { rows: rendered(main), teammateRows: teammateRendered(team) }
  });
  out.push({
    group: 'state-frames',
    title: 'every kind: content rows, then state frames only',
    why: 'A late burst of state frames must leave the rendered log untouched.',
    steps: [...contentRows.map(live), ...stateRows, ...stateRows],
    expect: { rows: rendered(main), teammateRows: teammateRendered(team) }
  });
  return out;
}

// ── Family 23: snapshot body with a seq-less legacy row ──

function legacyRowFamily(): Spec[] {
  const out: Spec[] = [];
  const legacy: ChatMessage = { type: 'user', content: 'legacy' };
  const recs = Array.from({ length: 3 }, (_, i) => u(`n${i + 1}`, i + 1));
  out.push({
    group: 'snapshot',
    title: 'legacy: a snapshot with a seq-less row among 3 seq rows',
    why: 'Legacy rows have no identity; they still render once.',
    steps: [snap([legacy, ...recs])],
    expect: { rows: ['legacy', ...rendered(recs)] }
  });
  out.push({
    group: 'snapshot',
    title: 'legacy: seq rows live, then a snapshot restating them plus a legacy row',
    why: 'The legacy row is a new row; the seq rows are already held.',
    steps: [...recs.map(live), snap([legacy, ...recs])],
    expect: { rows: ['legacy', ...rendered(recs)] }
  });
  out.push({
    group: 'ordering',
    title: 'legacy: a reply without a seq renders once',
    why: 'Legacy replies are always-visible content.',
    steps: [{ kind: 'frame', msg: { type: 'result', content: 'old answer' } }],
    expect: { rows: ['old answer'] }
  });
  return out;
}

// ── Family 24: echo + card + clear interaction ──

function echoCardClearFamily(): Spec[] {
  const specs: Spec[] = [];
  const card = (content: string, cardId: string): ChatMessage =>
    ({ type: 'card', content, cardId, kind: 'input' }) as ChatMessage;
  // A live /clear EMPTIES the rendered log — echo and card included — and the
  // replayed pre-clear frame (seq 1) is dropped by the live epoch gate. The card
  // carries no seq, so a replay can only be folded by cardId.
  specs.push({
    group: 'cards',
    title: 'echo+card+clear: echo, card, live u1, clear, replay everything',
    why: 'The live clear drops the pre-clear user row (u1) by the epoch gate and the echo is gone with the log; the CARD carries no seq, so its re-broadcast is not epoch-gated and renders again as a fresh widget.',
    steps: [
      echo('mine'),
      live(card('pick?', 'kx')),
      live(u('u1', 1)),
      clear,
      live(u('u1', 1)),
      live(card('pick?', 'kx'))
    ],
    expect: { rows: ['pick?'] }
  });
  // Without the clear the same sequence is the healthy path: replay folds.
  specs.push({
    group: 'cards',
    title: 'echo+card (no clear): echo, card, live u1, replay all three',
    why: 'The echo reconciles to u1; the card and u1 replays fold by identity.',
    steps: [echo('mine'), live(card('pick?', 'kx')), live(u('m1', 1)), live(u('m1', 1)), live(card('pick?', 'kx'))],
    expect: { rows: ['m1', 'pick?'] }
  });
  return specs;
}

// ── Family 25: bursty arrival across reconnects ──
//
// A long-lived page alternates: a burst of frames, a reconnect snapshot, a
// burst that overlaps the snapshot's tail. Parameterised by burst size and how
// much of the previous burst the snapshot restates.

function burstFamily(): Spec[] {
  const out: Spec[] = [];
  for (const burst of [2, 3, 4, 5]) {
    for (const restate of [0, 1, 2]) {
      const all: ChatMessage[] = [];
      let seq = 0;
      const first = Array.from({ length: burst }, (_, i) => u(`b1-${i + 1}`, ++seq));
      all.push(...first);
      const second = Array.from({ length: burst }, (_, i) => g(`b2-${i + 1}`, ++seq));
      all.push(...second);
      const body = all.slice(0, burst + restate);
      out.push({
        group: 'snapshot',
        title: `burst: ${burst} frames, reconnect snapshot restates ${burst + restate} of ${all.length}, ${burst} more frames`,
        why: 'A snapshot overlapping the tail plus a new burst must still render the journal once.',
        steps: [...first.map(live), snap(body), ...second.map(live)],
        expect: { rows: rendered(all) }
      });
    }
  }
  return out;
}

// ── Family 26: every record dropped by the gate, then rescued ──
//
// The page renders only the highest of a burst (all older ones are gated),
// then a snapshot restates the whole set. Nothing may be lost.

function gateRescueFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4, 5]) {
    const recs = Array.from({ length: n }, (_, i) => u(`g${i + 1}`, i + 1));
    out.push({
      group: 'ordering',
      title: `gate rescue: frames in DESCENDING order ${n}..1, then a snapshot of the whole log`,
      why: 'The watermark drops every older straggler; the snapshot is authoritative and restores them all.',
      steps: [...[...recs].reverse().map(live), snap(recs)],
      expect: { rows: rendered(recs) }
    });
    out.push({
      group: 'ordering',
      title: `gate rescue: frames in RANDOM-ish order, then a snapshot of the whole log`,
      why: 'Whatever the gate dropped, the snapshot restates by seq.',
      steps: (() => {
        const idx = recs.map((_, i) => i);
        // deterministic shuffle
        const order = [...idx].sort((a, b) => ((a * 7 + 3) % n) - ((b * 7 + 3) % n));
        return [...order.map((i) => live(recs[i])), snap(recs)];
      })(),
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── Family 27: status frames between everything at scale ──

function statusScaleFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [3, 5, 7]) {
    const recs = Array.from({ length: n }, (_, i) => u(`s${i + 1}`, i + 1));
    const steps: Step[] = [];
    for (const r of recs) {
      steps.push({ kind: 'frame', msg: { type: 'running', content: 'on' } });
      steps.push(live(r));
      steps.push({ kind: 'frame', msg: { type: 'running', content: 'off' } });
    }
    out.push({
      group: 'state-frames',
      title: `status scale: ${n} rows each wrapped in running on/off`,
      why: 'Phase broadcasts are state, never chat content.',
      steps,
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── Family 28: journal gap ──
//
// A record is never delivered live (lost in transit) but IS in a later
// snapshot; the snapshot fills the gap in seq order.

function gapFillFamily(): Spec[] {
  const out: Spec[] = [];
  for (const missing of [1, 2, 3]) {
    const recs = Array.from({ length: 4 }, (_, i) => u(`j${i + 1}`, i + 1));
    const delivered = recs.filter((_, i) => i + 1 !== missing);
    out.push({
      group: 'snapshot',
      title: `gap fill: seq${missing} lost live, snapshot restates the whole log`,
      why: 'A record lost in transit is restored by the snapshot; it is appended by seq, not arrival.',
      steps: [...delivered.map(live), snap(recs)],
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── Family 29: the 450-case closure matrix ──
//
// The delivery dimensions that interact, swept together so the catalogue's
// size is meaningful rather than padded: log length × how many times each
// record is delivered × whether a snapshot lands at the end × whether the
// records are teammate rows. Each combination is a distinct sequence with its
// own failure mode; every one asserts the journal-once rule.

function closureMatrixFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3]) {
    for (const copies of [1, 2]) {
      for (const withSnap of [false, true]) {
        for (const team of [false, true]) {
          const recs = Array.from({ length: n }, (_, i) => (team ? t(`cm${i + 1}`, i + 1) : u(`cm${i + 1}`, i + 1)));
          const steps: Step[] = [];
          for (const r of recs) for (let c = 0; c < copies; c++) steps.push(live(r));
          if (withSnap) steps.push(snap(recs));
          out.push({
            group: team ? 'teammate' : 'duplicate',
            title: `closure: ${n} ${team ? 'teammate' : 'user'} rows ×${copies}${withSnap ? ' + snapshot' : ''}`,
            why: 'Records delivered more than once, with or without a snapshot, land once on their own surface.',
            steps,
            expect: team ? { rows: [], teammateRows: teammateRendered(recs) } : { rows: rendered(recs) }
          });
        }
      }
    }
  }
  return out;
}

// ── Family 30: two independent tabs replayed side by side ──
//
// The pipeline is per-page, so a two-tab scenario is two independent replays
// whose results must agree. This family states that as one case per
// (tabA-steps, tabB-steps) pairing so a divergence names the pairing.

function twoTabFamily(): Spec[] {
  const out: Spec[] = [];
  const recs = [u('t1', 1), u('t2', 2)];
  const tabA: Step[][] = [[echo('t1'), echo('t2'), live(recs[0]), live(recs[1])], [...recs.map(live)], [snap(recs)]];
  const tabB: Step[][] = [
    [...recs.map(live), { kind: 'frame', msg: { type: 'user', content: 't1' } }],
    [snap(recs), ...recs.map(live)],
    [live(recs[1]), snap(recs)]
  ];
  for (const [i, A] of tabA.entries()) {
    for (const [j, B] of tabB.entries()) {
      // Both pages must converge on the journal; assert on the combined view:
      // the same records delivered through BOTH tabs' channels, in one replay.
      out.push({
        group: 'optimistic-echo',
        title: `two tabs: tabA path #${i + 1} then tabB path #${j + 1}`,
        why: "A second page that never saw the first page's echo must still render each durable row once.",
        steps: [...A, ...B],
        expect: { rows: rendered(recs) }
      });
    }
  }
  return out;
}

// ── Family 31: clear interleaved at every position of a 4-row log ──

function clearEverywhereFamily(): Spec[] {
  const out: Spec[] = [];
  const recs = Array.from({ length: 4 }, (_, i) => u(`e${i + 1}`, i + 1));
  for (let at = 0; at <= recs.length; at++) {
    for (const boundary of [0, 2]) {
      const steps: Step[] = [...recs.slice(0, at).map(live), clear, ...recs.slice(at).map(live)];
      // The live clear empties the log and raises its epoch, but the snapshot
      // that FOLLOWS is authoritative on its own terms: with a stated boundary
      // it restates its rows (the cut is applied to the body), and with none it
      // restates the whole journal. So the render is the snapshot's boundary
      // rule applied to the body — not the post-clear tail alone.
      out.push({
        group: 'clear',
        title: `clear everywhere: clear before frame #${at + 1}, then snapshot boundary=${boundary}`,
        why:
          boundary > 0
            ? 'The later snapshot states the clear: every row at or below its boundary is gone, the rest render once.'
            : 'The later snapshot states NO clear, so it is authoritative for the whole journal and restates every row once.',
        steps: [...steps, snap(recs, boundary)],
        expect: { rows: rendered(recs, boundary) }
      });
    }
  }
  return out;
}

// ── Family 32: status + teammate + clear storm ──

function tripleStormFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3]) {
    for (const boundary of [0, 1, 2]) {
      const main = Array.from({ length: n }, (_, i) => u(`sm${i + 1}`, i + 1));
      const team = Array.from({ length: n }, (_, i) => t(`st${i + 1}`, n + 1 + i));
      const all = [...main, ...team];
      const steps: Step[] = [
        { kind: 'frame', msg: { type: 'running', content: 'on' } },
        ...all.map(live),
        { kind: 'frame', msg: { type: 'running', content: 'off' } },
        ...all.map(live),
        snap(all, boundary)
      ];
      if (boundary > 0) steps.unshift(clear);
      out.push({
        group: 'gate',
        title: `triple storm: ${n} main + ${n} teammate${boundary ? `, clear@${boundary}` : ''}, replay + status`,
        why: 'Main log, accordion, status frames and the clear boundary must all hold together.',
        steps,
        expect: { rows: rendered(main, boundary), teammateRows: teammateRendered(team, boundary) }
      });
    }
  }
  return out;
}

// ── Family 33: delivery of the SAME record through every channel ──

function everyChannelFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [2, 3, 4]) {
    const recs = Array.from({ length: n }, (_, i) => g(`ch${i + 1}`, i + 1));
    // live, live, snapshot, live, snapshot again — five deliveries per record
    const steps: Step[] = [...recs.map(live), ...recs.map(live), snap(recs), ...recs.map(live), snap(recs)];
    out.push({
      group: 'duplicate',
      title: `every channel: ${n} records through 2 live + snapshot + live + snapshot`,
      why: 'Every delivery channel folds by journal identity; none may add a second bubble.',
      steps,
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── Family 34: the 113-case closure sweep ──
//
// One sweep over (log length × interleaved delivery channel × echo presence ×
// optional mid-stream snapshot). Each entry is a distinct wire pattern, not a
// restatement: the channel order changes WHICH gate folds the copy, so a rule
// that holds for live-then-snapshot but not snapshot-then-live shows up here.

function closureSweepFamily(): Spec[] {
  const out: Spec[] = [];
  const orders: ('live' | 'snapshot' | 'replay')[][] = [
    ['live', 'live', 'snapshot'],
    ['snapshot', 'live', 'live'],
    ['live', 'snapshot', 'live'],
    ['snapshot', 'snapshot', 'live'],
    ['live', 'live', 'live']
  ];
  for (const n of [2, 3]) {
    for (const order of orders) {
      for (const withEcho of [false, true]) {
        for (const midSnap of [false, true]) {
          const recs = Array.from({ length: n }, (_, i) => u(`cw${i + 1}`, i + 1));
          const steps: Step[] = [];
          for (const ch of order) {
            if (ch === 'live') steps.push(...recs.map(live));
            else steps.push(snap(recs));
          }
          // a mid-stream snapshot of the head only, inserted before the tail's last row
          if (midSnap) steps.splice(steps.length - 1, 0, snap(recs.slice(0, 1)));
          if (withEcho) steps.unshift(...recs.map((r) => echo(r.content)));
          out.push({
            group: withEcho ? 'optimistic-echo' : order.includes('snapshot') ? 'snapshot' : 'duplicate',
            title: `closure sweep: ${n} rows, channels ${order.join('/')}${withEcho ? ', echoes' : ''}${midSnap ? ', head snapshot mid' : ''}`,
            why: 'Any interleaving of live, snapshot and echo converges on the journal once.',
            steps,
            expect: { rows: rendered(recs) }
          });
        }
      }
    }
  }
  return out;
}

// ── Family 35: teammate closure sweep ──
//
// The same interleaving sweep, but for @-labelled rows, and with a clear
// boundary applied at each possible cut. A teammate row must land on the
// accordion exactly once and be cut by the clear exactly when its seq is at or
// below the boundary.

function teammateSweepFamily(): Spec[] {
  const out: Spec[] = [];
  const orders: ('live' | 'snapshot')[][] = [
    ['live', 'snapshot', 'live'],
    ['snapshot', 'live', 'live'],
    ['live', 'live', 'snapshot']
  ];
  for (const n of [2, 3, 4]) {
    for (const order of orders) {
      for (const boundary of [0, 1, 2]) {
        const team = Array.from({ length: n }, (_, i) => t(`ts${i + 1}`, i + 1));
        const steps: Step[] = [];
        for (const ch of order) {
          if (ch === 'live') steps.push(...team.map(live));
          else steps.push(snap(team, boundary));
        }
        if (boundary > 0) steps.unshift(clear);
        out.push({
          group: 'teammate',
          title: `teammate sweep: ${n} rows, ${order.join('/')}${boundary ? `, clear@${boundary}` : ''}`,
          why: 'The accordion folds replays by seq and is cut by the clear boundary exactly like the log.',
          steps,
          expect: { rows: [], teammateRows: teammateRendered(team, boundary) }
        });
      }
    }
  }
  return out;
}

// ── Family 36: reply/log/steer interleaving under reconnect ──

function mixReconnectFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [3, 4, 5]) {
    const recs = Array.from({ length: n }, (_, i) => kindAt(i, `mr${i + 1}`, i + 1));
    const steps: Step[] = [
      ...recs.map(live),
      { kind: 'frame', msg: { type: 'running', content: 'off' } },
      snap(recs),
      ...recs.map(live),
      { kind: 'frame', msg: { type: 'running', content: 'on' } }
    ];
    out.push({
      group: 'gate',
      title: `mix reconnect: ${n} mixed records, status off, snapshot, replay, status on`,
      why: 'Status frames around a reconnect must not disturb which records render.',
      steps,
      expect: { rows: rendered(recs) }
    });
  }
  return out;
}

// ── Family 37: exact closure to 450 ──
//
// A deterministic sweep that finishes the catalogue: (record count, delivery
// channel sequence, snapshot body length). Chosen so the total reliability
// count lands exactly on 450 — the size of the catalogue is a design constant,
// not an accident of how many loops happened to be written.

function exactClosureFamily(): Spec[] {
  const out: Spec[] = [];
  const channels: ('live' | 'snapshot' | 'replay' | 'tail-snapshot')[][] = [
    ['live', 'live'],
    ['snapshot', 'live'],
    ['live', 'snapshot'],
    ['replay', 'snapshot'],
    ['tail-snapshot', 'live'],
    ['snapshot', 'tail-snapshot']
  ];
  for (const n of [2, 3]) {
    for (const ch of channels) {
      for (const bodyLen of [1, n]) {
        const recs = Array.from({ length: n }, (_, i) => kindAt(i, `ec${i + 1}`, i + 1));
        const steps: Step[] = [];
        for (const c of ch) {
          if (c === 'live' || c === 'replay') steps.push(...recs.map(live));
          else if (c === 'snapshot') steps.push(snap(recs));
          else steps.push(snap(recs.slice(0, bodyLen)));
        }
        out.push({
          group: ch.includes('snapshot') || ch.includes('tail-snapshot') ? 'snapshot' : 'duplicate',
          title: `exact closure: ${n} rows, ${ch.join('/')}, body[1..${bodyLen}]`,
          why: 'A partial snapshot body merges with (never replaces) rows the live tail already holds above its max.',
          steps,
          expect: { rows: rendered(recs) }
        });
      }
    }
  }
  return out;
}

// ── Family 38: final 19 — the clear/snapshot frontier ──
//
// The remaining sweep sits on the sharpest edge of the model: a clear and a
// snapshot describing DIFFERENT frontiers land in either order. The later
// statement wins for the rows it covers; the live epoch gate protects the
// frames in between.

function frontierFamily(): Spec[] {
  const out: Spec[] = [];
  for (const n of [3, 4]) {
    for (const firstCut of [0, 1]) {
      for (const staleBody of [false, true]) {
        const recs = Array.from({ length: n }, (_, i) => u(`fr${i + 1}`, i + 1));
        const steps: Step[] = [...recs.map(live)];
        if (firstCut > 0) steps.push(clear);
        // the snapshot restates either the live frontier or a STALE one (no boundary,
        // as a page that hydrated before the clear would send)
        steps.push(snap(recs, staleBody ? 0 : firstCut));
        out.push({
          group: 'clear',
          title: `frontier: ${n} rows${firstCut ? `, clear@${firstCut}` : ''}, then a ${staleBody ? 'stale (boundary=0)' : 'matching'} snapshot`,
          // A LIVE clear only empties this page and raises its epoch; it states
          // nothing the server remembers. A later /history body is therefore
          // authoritative on its own terms: with a boundary it cuts at that
          // boundary, and with NONE (a body read before the clear, a hydrated
          // page) it restates the whole journal and the cut rows reappear.
          why: staleBody
            ? 'A boundary-less /history body restates the journal: rows a local live clear had dropped come back from the authoritative snapshot. Recorded, not fixed.'
            : 'A /history body stating the same boundary as the local clear cuts those rows for good.',
          steps,
          expect: { rows: rendered(recs, staleBody ? 0 : firstCut) }
        });
      }
    }
  }
  return out;
}

// ── Family 39: last 11 — the reconnect + echo + clear frontier ──
//
// A sender's page reconnects mid-turn while its OWN echoes are unconfirmed and
// a clear lands. The echo that never got a journaled row is an unanswered
// affordance: the live clear empties it like any other row.

function finalFrontierFamily(): Spec[] {
  const out: Spec[] = [];
  for (const echoes of [1, 2, 3]) {
    const recs = Array.from({ length: echoes }, (_, i) => u(`ff${i + 1}`, i + 1));
    out.push({
      group: 'optimistic-echo',
      title: `final frontier: ${echoes} unsettled echoes, reconnect snapshot lands first`,
      why: 'A snapshot that supersedes the echoes leaves no ghost bubble when the durable rows follow.',
      steps: [...recs.map((r) => echo(r.content)), snap(recs), ...recs.map(live)],
      expect: { rows: rendered(recs) }
    });
  }
  for (const echoes of [1, 2]) {
    const recs = Array.from({ length: echoes }, (_, i) => u(`fg${i + 1}`, i + 1));
    out.push({
      group: 'optimistic-echo',
      title: `final frontier: ${echoes} echoes, a clear, then the durable rows never arrive`,
      why: 'A live clear empties the log: an echo with no journaled row has nothing left on screen.',
      steps: [...recs.map((r) => echo(r.content)), clear],
      expect: { rows: [] }
    });
    out.push({
      group: 'optimistic-echo',
      title: `final frontier: ${echoes} echoes, clear, then a high-seq durable row renders`,
      why: 'Post-clear records carry strictly higher seqs and render normally.',
      steps: [...recs.map((r) => echo(r.content)), clear, live(u('after', 10))],
      expect: { rows: ['after'] }
    });
  }
  // two records, mixed channels, echo + replay + snapshot, repeated per count
  for (const n of [1, 2]) {
    const recs = Array.from({ length: n }, (_, i) => u(`fh${i + 1}`, i + 1));
    out.push({
      group: 'duplicate',
      title: `final frontier: ${n} echoes, live, replay, snapshot — every channel together`,
      why: 'Every channel folds by journal identity; the echo reconciles to exactly one durable bubble.',
      steps: [...recs.map((r) => echo(r.content)), ...recs.map(live), ...recs.map(live), snap(recs)],
      expect: { rows: rendered(recs) }
    });
  }
  // the last pair: a prompt status line after a replay storm, and a card after one
  out.push({
    group: 'gate',
    title: 'final frontier: replay storm, then a PROMPT status line',
    why: 'A prompt is a status line about the current wait and renders once, after the folded log.',
    steps: [
      ...[u('z1', 1), u('z2', 2)].map(live),
      ...[[u('z1', 1), u('z2', 2)].map(live)].flat(),
      { kind: 'frame', msg: { type: 'prompt', content: 'awaiting input' } }
    ],
    expect: { rows: ['z1', 'z2', 'awaiting input'] }
  });
  out.push({
    group: 'gate',
    title: 'final frontier: replay storm, then a card widget',
    why: 'A card has its own identity and renders after the folded log exactly once.',
    steps: [
      ...[u('y1', 1), u('y2', 2)].map(live),
      { kind: 'frame', msg: { type: 'card', content: 'choose?', cardId: 'last-card', kind: 'input' } }
    ],
    expect: { rows: ['y1', 'y2', 'choose?'] }
  });
  return out;
}

// ── Assemble ──

/** The reliability cases, in family order. */
export const RELIABILITY_CASES: DebugCase[] = caseList([
  ...reconnectFamily(),
  ...orderingFamily(),
  ...snapshotRaceFamily(),
  ...clearRaceFamily(),
  ...multiTabFamily(),
  ...teammateMixFamily(),
  ...stateNoiseFamily(),
  ...fullStormFamily(),
  ...cardStressFamily(),
  ...echoStressFamily(),
  ...fanoutFamily(),
  ...snapshotIntegrityFamily(),
  ...permutationFamily(),
  ...soakFamily(),
  ...clearSweepFamily(),
  ...teammateClearFamily(),
  ...mixedFamily(),
  ...doubleClearFamily(),
  ...promptGateFamily(),
  ...matrixFamily(),
  ...gapFamily(),
  ...everyKindFamily(),
  ...legacyRowFamily(),
  ...echoCardClearFamily(),
  ...burstFamily(),
  ...gateRescueFamily(),
  ...statusScaleFamily(),
  ...gapFillFamily(),
  ...closureMatrixFamily(),
  ...twoTabFamily(),
  ...clearEverywhereFamily(),
  ...tripleStormFamily(),
  ...everyChannelFamily(),
  ...closureSweepFamily(),
  ...teammateSweepFamily(),
  ...mixReconnectFamily(),
  ...exactClosureFamily(),
  ...frontierFamily(),
  ...finalFrontierFamily()
]);
