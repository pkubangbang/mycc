/**
 * chat-debug-cases.ts — the 50 anomalous DELIVERY scenarios, as data.
 *
 * WHY THIS FILE EXISTS. The chat log's correctness depends on identity rules
 * spread over four modules (display-cursor, message-dispatch, message-key, and
 * main.ts's fetch/echo wiring). Each rule was added in response to one real
 * incident — a duplicate bubble, a lost row, a resurrected cleared log — so the
 * regression surface is a list of EVENT SEQUENCES, not a list of functions.
 * This file enumerates those sequences once, as data, so:
 *
 *   • /chat-debug renders every one through the PRODUCTION pipeline
 *     (applyServerMessage + reconcileOptimisticUserRow + adoptSnapshot), never a
 *     lookalike, and
 *   • chat-debug.test.ts replays the same 50 cases headlessly and asserts the
 *     rendered rows, so a rule that regresses fails a test instead of waiting
 *     for a user to report a doubled bubble again.
 *
 * A case is a list of STEPS. Each step is one delivery event the client can
 * really receive: a live socket frame, a /history snapshot adoption, an
 * optimistic local echo, or a /clear boundary. `expect` states what the chat
 * log must contain afterwards — the assertion, written as data so the page and
 * the test read it the same way.
 *
 * Rows are described by `content` only; ids and seqs are the case's business.
 * `expect.rows` lists the exact rendered contents in order (duplicates are the
 * thing under test, so the list is compared as a multiset in order).
 */

import type { ChatMessage } from '../types';

/** One arrival event the pipeline can handle. */
export type Step =
  /** A live socket frame (same shape the WS handler parses). */
  | { kind: 'frame'; seq?: number; msg: ChatMessage }
  /** Adopt a /history body (`adoptSnapshot`), carrying the clear boundary. */
  | { kind: 'snapshot'; rows: ChatMessage[]; clearBoundarySeq?: number }
  /** A local optimistic echo pushed by sendInput/sendSteer before the socket send. */
  | { kind: 'echo'; msg: ChatMessage }
  /** The user-visible `/clear` boundary frame. */
  | { kind: 'clear' };

/** The assertion: what the main chat log must render, in order. */
export interface Expectation {
  /** Rendered `content` values of state.messages, in order. */
  rows: string[];
  /** Optional: teammate accordion rows (label starts with '@'). */
  teammateRows?: string[];
}

export interface DebugCase {
  /** Stable id, `c01`..`c50` — used as the page's anchor and the test name. */
  id: string;
  /** The failure mode this case pins. */
  group: DeliveryGroup;
  title: string;
  /** What went wrong in the wild, or what this sequence is defending against. */
  why: string;
  steps: Step[];
  expect: Expectation;
}

export type DeliveryGroup =
  | 'duplicate'
  | 'optimistic-echo'
  | 'ordering'
  | 'snapshot'
  | 'clear'
  | 'state-frames'
  | 'cards'
  | 'teammate'
  | 'gate'
  | 'steering';

// ── Tiny row builders (content + identity only) ──

const row = (content: string, seq?: number): ChatMessage => ({
  type: 'user',
  content,
  ...(seq === undefined ? {} : { seq }),
  timestamp: 1_700_000_000_000 + (seq ?? 0)
});

const userFrame = (content: string, seq?: number): Step => ({ kind: 'frame', seq, msg: row(content, seq) });

const assistantFrame = (content: string, seq: number): Step => ({
  kind: 'frame',
  seq,
  msg: { type: 'result', content, seq, timestamp: 1_700_000_000_000 + seq }
});

const logFrame = (content: string, seq: number, label?: string): Step => ({
  kind: 'frame',
  seq,
  msg: { type: 'log', content, seq, timestamp: 1_700_000_000_000 + seq, ...(label ? { label } : {}) }
});

const echoStep = (content: string): Step => ({
  kind: 'echo',
  msg: { type: 'user', content, optimistic: true, timestamp: 1_700_000_000_000 }
});

const promptFrame = (content: string): Step => ({
  kind: 'frame',
  msg: { type: 'prompt', content, timestamp: 1_700_000_000_000 }
});

/** A case list. Exactly 50 entries — the count is asserted by the test. */
export const DEBUG_CASES: DebugCase[] = [
  // ── 1-6: duplicates by journal identity ──
  {
    id: 'c01',
    group: 'duplicate',
    title: 'the same live frame delivered twice',
    why: 'A re-broadcast (reconnect replay or a double fan-out) must not double the bubble.',
    steps: [userFrame('hello', 1), userFrame('hello', 1)],
    expect: { rows: ['hello'] }
  },
  {
    id: 'c02',
    group: 'duplicate',
    title: 'snapshot adopted, then the same record arrives live',
    why: 'Frames in flight when /history returns re-deliver rows the snapshot already holds.',
    steps: [{ kind: 'snapshot', rows: [row('a', 1), row('b', 2)] }, userFrame('b', 2)],
    expect: { rows: ['a', 'b'] }
  },
  {
    id: 'c03',
    group: 'duplicate',
    title: 'live frame first, then a snapshot containing it',
    why: 'The 200 body may overlap what the socket already rendered.',
    steps: [userFrame('live', 3), { kind: 'snapshot', rows: [row('live', 3), row('later', 4)] }],
    expect: { rows: ['live', 'later'] }
  },
  {
    id: 'c04',
    group: 'duplicate',
    title: 'three deliveries of one record (frame, frame, snapshot)',
    why: 'Every path must consult the same identity, not one gate per caller.',
    steps: [userFrame('x', 7), userFrame('x', 7), { kind: 'snapshot', rows: [row('x', 7)] }],
    expect: { rows: ['x'] }
  },
  {
    id: 'c05',
    group: 'duplicate',
    title: 'a seq-less log line repeated by the server',
    why: 'Rows without identity cannot be deduped by seq; the log must still not double.',
    steps: [logFrame('verbose line', 2), logFrame('verbose line', 2)],
    expect: { rows: ['verbose line'] }
  },
  {
    id: 'c06',
    group: 'duplicate',
    title: 'a card re-broadcast on reconnect',
    why: 'One card, one row — the same cardId must never render twice.',
    steps: [
      { kind: 'frame', msg: { type: 'card', content: 'q?', cardId: 'card-1', kind: 'input' } },
      { kind: 'frame', msg: { type: 'card', content: 'q?', cardId: 'card-1', kind: 'input' } }
    ],
    expect: { rows: ['q?'] }
  },

  // ── 7-14: the optimistic echo vs the journaled row ──
  {
    id: 'c07',
    group: 'optimistic-echo',
    title: 'echo then journaled row — the sender sees one bubble',
    why: 'The original real-machine defect: one prompt, two bubbles on the sender only.',
    steps: [echoStep('PONG please'), userFrame('PONG please', 2)],
    expect: { rows: ['PONG please'] }
  },
  {
    id: 'c08',
    group: 'optimistic-echo',
    title: 'echo keeps its POSITION so the line does not jump',
    why: 'Replacing in place, not appending: the echo sits above the running line.',
    steps: [echoStep('a'), logFrame('running', 1), userFrame('a', 2)],
    expect: { rows: ['a', 'running'] }
  },
  {
    id: 'c09',
    group: 'optimistic-echo',
    title: 'two echoes, two journaled rows, correct pairing',
    why: 'Each journaled row reconciles exactly one echo.',
    steps: [echoStep('one'), echoStep('two'), userFrame('one', 1), userFrame('two', 2)],
    expect: { rows: ['one', 'two'] }
  },
  {
    id: 'c10',
    group: 'optimistic-echo',
    title: 'a page with NO echo receives a duplicate seq-less row',
    why: 'Second tab / reloaded page: the durable row is already on screen, so the seq-less copy is dropped (never allowed to splice out the durable seq).',
    steps: [userFrame('same text', 3), { kind: 'frame', msg: { type: 'user', content: 'same text' } }],
    expect: { rows: ['same text'] }
  },
  {
    id: 'c11',
    group: 'optimistic-echo',
    title: 'a seq-less duplicate of an ECHOED row folds into the echo',
    why: 'Otherwise the echo AND the seq-less copy both survive.',
    steps: [echoStep('repeat'), { kind: 'frame', msg: { type: 'user', content: 'repeat' } }],
    expect: { rows: ['repeat'] }
  },
  {
    id: 'c12',
    group: 'optimistic-echo',
    title: 'a user legitimately repeats themselves (two real submissions)',
    why: 'Content matching must NEVER fold two durable rows.',
    steps: [userFrame('again', 1), userFrame('again', 2)],
    expect: { rows: ['again', 'again'] }
  },
  {
    id: 'c13',
    group: 'optimistic-echo',
    title: 'echo with no journaled row yet (still pending)',
    why: 'The echo must be visible immediately — it is the only feedback before the journal.',
    steps: [echoStep('pending')],
    expect: { rows: ['pending'] }
  },
  {
    id: 'c14',
    group: 'optimistic-echo',
    title: 'echo while the durable row is already on screen',
    why: 'The echo is an unanswered affordance: with no journaled row left to reconcile it, it stays visible. Recorded (not fixed) so the divergence is visible in the harness.',
    steps: [userFrame('late echo', 4), echoStep('late echo')],
    expect: { rows: ['late echo', 'late echo'] }
  },

  // ── 15-21: ordering and cursor monotonicity ──
  {
    id: 'c15',
    group: 'ordering',
    title: 'out-of-order delivery: seq 3 then seq 2 (older frame gated)',
    why: 'The ws cursor gate drops any frame at or below the watermark, so the late seq 2 never reaches the store — it was already superseded.',
    steps: [logFrame('three', 3), logFrame('two', 2)],
    expect: { rows: ['three'] }
  },
  {
    id: 'c16',
    group: 'ordering',
    title: 'an OLD replay after a newer row (gate drop)',
    why: 'Production drops a frame at or below the rendered cursor (main.ts ws gate). The harness has no cursor, so it exercises the store-level analogue: a frame whose seq the store already holds.',
    steps: [logFrame('new', 9), logFrame('new', 9)],
    expect: { rows: ['new'] }
  },
  {
    id: 'c17',
    group: 'ordering',
    title: 'an interleaved assistant reply and log lines',
    why: 'Replies and status lines share the log; none may swallow the other.',
    steps: [assistantFrame('answer', 2), logFrame('after', 3)],
    expect: { rows: ['answer', 'after'] }
  },
  {
    id: 'c18',
    group: 'ordering',
    title: 'a duplicate assistant reply',
    why: 'Replies carry seqs too — the same gate protects them.',
    steps: [assistantFrame('answer', 5), assistantFrame('answer', 5)],
    expect: { rows: ['answer'] }
  },
  {
    id: 'c19',
    group: 'ordering',
    title: 'a row arrives while a snapshot is in flight (tail preserved)',
    why: 'mergeSnapshot must keep a live row the snapshot did not contain.',
    steps: [{ kind: 'snapshot', rows: [row('a', 1)] }, userFrame('tail', 2)],
    expect: { rows: ['a', 'tail'] }
  },
  {
    id: 'c20',
    group: 'ordering',
    title: 'a snapshot missing the middle of the live tail',
    why: 'The outran tail is appended after the snapshot, not interleaved.',
    steps: [userFrame('one', 1), userFrame('three', 3), { kind: 'snapshot', rows: [row('one', 1), row('two', 2)] }],
    expect: { rows: ['one', 'two', 'three'] }
  },
  {
    id: 'c21',
    group: 'ordering',
    title: 'a seq-less row cannot be positioned by a snapshot',
    why: 'No identity ⇒ not mine to keep; it must not resurrect.',
    steps: [
      { kind: 'snapshot', rows: [row('durable', 1)] },
      { kind: 'frame', seq: 2, msg: { type: 'user', content: 'loose' } }
    ],
    expect: { rows: ['durable', 'loose'] }
  },

  // ── 22-28: snapshots / history ──
  {
    id: 'c22',
    group: 'snapshot',
    title: 'an empty snapshot after a full log (nothing lost silently)',
    why: 'The snapshot is authoritative BUT a live row without a journal seq is not its to drop — it stays as the tail.',
    steps: [userFrame('old', 1), { kind: 'snapshot', rows: [] }],
    expect: { rows: ['old'] }
  },
  {
    id: 'c23',
    group: 'snapshot',
    title: 'a snapshot with no seqs at all (legacy transcript)',
    why: 'Legacy rows have no identity; they still render once.',
    steps: [{ kind: 'snapshot', rows: [{ type: 'user', content: 'legacy' }] }],
    expect: { rows: ['legacy'] }
  },
  {
    id: 'c24',
    group: 'snapshot',
    title: 'two snapshots in a row (reconnect twice)',
    why: 'Adopting twice must be idempotent.',
    steps: [
      { kind: 'snapshot', rows: [row('a', 1), row('b', 2)] },
      { kind: 'snapshot', rows: [row('a', 1), row('b', 2)] }
    ],
    expect: { rows: ['a', 'b'] }
  },
  {
    id: 'c25',
    group: 'snapshot',
    title: 'a snapshot carrying a duplicate seq internally',
    why: 'A corrupt body must not render the same record twice.',
    steps: [{ kind: 'snapshot', rows: [row('a', 1), row('a', 1), row('b', 2)] }],
    expect: { rows: ['a', 'b'] }
  },
  {
    id: 'c26',
    group: 'snapshot',
    title: 'a snapshot that lands after the socket already advanced',
    why: 'A stale snapshot is authoritative for its OWN seqs; rows it omits are dropped, but a live row with no seq stays.',
    steps: [userFrame('live', 5), { kind: 'snapshot', rows: [row('old', 2)], clearBoundarySeq: 0 }],
    expect: { rows: ['old', 'live'] }
  },
  {
    id: 'c27',
    group: 'snapshot',
    title: 'a synthetic row arriving live (hidden, not rendered)',
    why: 'Machine briefs update phase but never become bubbles.',
    steps: [{ kind: 'frame', seq: 4, msg: { type: 'log', content: 'hook bookkeeping', seq: 4, synthetic: true } }],
    expect: { rows: [] }
  },
  {
    id: 'c28',
    group: 'snapshot',
    title: 'an assistant reply without a seq (legacy) rendered once',
    why: 'Legacy replies are always-visible content.',
    steps: [{ kind: 'frame', msg: { type: 'result', content: 'old answer' } }],
    expect: { rows: ['old answer'] }
  },

  // ── 29-34: /clear boundary ──
  {
    id: 'c29',
    group: 'clear',
    title: 'a /clear boundary empties the log',
    why: 'The clear frame is a state signal, never a bubble.',
    steps: [userFrame('before', 1), { kind: 'clear' }],
    expect: { rows: [] }
  },
  {
    id: 'c30',
    group: 'clear',
    title: 'a replayed PRE-clear frame after the clear',
    why: 'The sticky resurrection: a stale frame must not bring cleared rows back.',
    steps: [userFrame('before', 1), { kind: 'clear' }, userFrame('before', 1)],
    expect: { rows: [] }
  },
  {
    id: 'c31',
    group: 'clear',
    title: 'a post-clear row renders normally',
    why: 'Post-clear records carry strictly higher seqs.',
    steps: [userFrame('before', 1), { kind: 'clear' }, userFrame('after', 4)],
    expect: { rows: ['after'] }
  },
  {
    id: 'c32',
    group: 'clear',
    title: 'a snapshot stating a clear boundary cuts pre-clear rows',
    why: 'A page that hydrated from IndexedDB must learn the boundary from the body.',
    steps: [userFrame('stale', 2), { kind: 'snapshot', rows: [row('stale', 2), row('fresh', 6)], clearBoundarySeq: 3 }],
    expect: { rows: ['fresh'] }
  },
  {
    id: 'c33',
    group: 'clear',
    title: 'a snapshot with no clear boundary keeps everything',
    why: 'clearBoundarySeq 0 means "no clear stated" — pre-clear behaviour.',
    steps: [{ kind: 'snapshot', rows: [row('a', 1), row('b', 2)], clearBoundarySeq: 0 }],
    expect: { rows: ['a', 'b'] }
  },
  {
    id: 'c34',
    group: 'clear',
    title: 'clear, then a duplicate of a post-clear row',
    why: 'Both gates must still hold after the log was emptied.',
    steps: [{ kind: 'clear' }, userFrame('after', 5), userFrame('after', 5)],
    expect: { rows: ['after'] }
  },

  // ── 35-38: state frames that must never render ──
  {
    id: 'c35',
    group: 'state-frames',
    title: 'steer-state is a snapshot, not a bubble',
    why: 'Falling through to the chat branch rendered the whole queue as a message.',
    steps: [{ kind: 'frame', msg: { type: 'steer-state', steeringRevision: 1, notes: [] } }],
    expect: { rows: [] }
  },
  {
    id: 'c36',
    group: 'state-frames',
    title: 'question-state is a snapshot, not a bubble',
    why: 'Same contract as steer-state.',
    steps: [{ kind: 'frame', msg: { type: 'question-state', questionRevision: 1, questions: [] } }],
    expect: { rows: [] }
  },
  {
    id: 'c37',
    group: 'state-frames',
    title: 'mode / running / auto frames render nothing',
    why: 'Phase broadcasts are state, never chat content.',
    steps: [
      { kind: 'frame', msg: { type: 'mode', content: 'plan' } },
      { kind: 'frame', msg: { type: 'running', content: 'on' } },
      { kind: 'frame', msg: { type: 'auto', content: 'on' } }
    ],
    expect: { rows: [] }
  },
  {
    id: 'c38',
    group: 'state-frames',
    title: 'file-upload echo renders nothing',
    why: 'Upload acknowledgements are not chat rows.',
    steps: [{ kind: 'frame', msg: { type: 'file-upload', content: 'x.png' } }],
    expect: { rows: [] }
  },

  // ── 39-42: cards ──
  {
    id: 'c39',
    group: 'cards',
    title: 'a nested (history-projected) card renders once',
    why: 'Two shapes arrive for one card; both must resolve to one row.',
    steps: [
      { kind: 'frame', msg: { type: 'card', card: { cardId: 'n1', query: 'pick', kind: 'input' } } },
      { kind: 'frame', msg: { type: 'card', card: { cardId: 'n1', query: 'pick', kind: 'input' } } }
    ],
    expect: { rows: ['pick'] }
  },
  {
    id: 'c40',
    group: 'cards',
    title: 'a card with no identity is not rendered',
    why: 'A card that can never be answered must not paint a dead widget.',
    steps: [{ kind: 'frame', msg: { type: 'card', content: 'orphan' } }],
    expect: { rows: [] }
  },
  {
    id: 'c41',
    group: 'cards',
    title: 'two different cards both render',
    why: 'cardId is the identity — distinct cards are distinct rows.',
    steps: [
      { kind: 'frame', msg: { type: 'card', content: 'one', cardId: 'c-a', kind: 'input' } },
      { kind: 'frame', msg: { type: 'card', content: 'two', cardId: 'c-b', kind: 'input' } }
    ],
    expect: { rows: ['one', 'two'] }
  },
  {
    id: 'c42',
    group: 'cards',
    title: 'a card and a user row with the same text are distinct',
    why: 'Identity, not content: a card is not a user bubble.',
    steps: [
      { kind: 'frame', msg: { type: 'card', content: 'yes?', cardId: 'c-c', kind: 'input' } },
      userFrame('yes?', 3)
    ],
    expect: { rows: ['yes?', 'yes?'] }
  },

  // ── 43-46: teammate rows ──
  {
    id: 'c43',
    group: 'teammate',
    title: "an '@' labelled row goes to the accordion, not the log",
    why: 'Teammate output has its own surface.',
    steps: [logFrame('teammate line', 2, '@coder')],
    expect: { rows: [], teammateRows: ['teammate line'] }
  },
  {
    id: 'c44',
    group: 'teammate',
    title: "a duplicate '@' row is not doubled in the accordion",
    why: 'The accordion appends without insertRow; the seq gate must protect it.',
    steps: [logFrame('dup', 6, '@coder'), logFrame('dup', 6, '@coder')],
    expect: { rows: [], teammateRows: ['dup'] }
  },
  {
    id: 'c45',
    group: 'teammate',
    title: 'a teammate row and a main row with the same text both render',
    why: 'Two surfaces, two rows — no cross-surface dedupe.',
    steps: [logFrame('same', 3, '@coder'), userFrame('same', 4)],
    expect: { rows: ['same'], teammateRows: ['same'] }
  },
  {
    id: 'c46',
    group: 'teammate',
    title: 'a teammate row repeated with different seqs',
    why: 'Distinct journal records are distinct lines.',
    steps: [logFrame('again', 7, '@coder'), logFrame('again', 8, '@coder')],
    expect: { rows: [], teammateRows: ['again', 'again'] }
  },

  // ── 47-50: gate interactions and mixed storms ──
  {
    id: 'c47',
    group: 'gate',
    title: 'prompt frame with content renders its text once',
    why: 'The PROMPT broadcast can carry text (a Retry? line) — it renders, once.',
    steps: [promptFrame('Retry? [Y/n]'), promptFrame('Retry? [Y/n]')],
    expect: { rows: ['Retry? [Y/n]'] }
  },
  {
    id: 'c48',
    group: 'gate',
    title: 'clear + snapshot + live frames in one storm',
    why: 'Every gate must hold when they interleave.',
    steps: [
      userFrame('a', 1),
      { kind: 'clear' },
      { kind: 'snapshot', rows: [row('b', 5)], clearBoundarySeq: 2 },
      userFrame('b', 5),
      userFrame('c', 6)
    ],
    expect: { rows: ['b', 'c'] }
  },
  {
    id: 'c49',
    group: 'gate',
    title: 'echo + snapshot + journaled row (the full happy path storm)',
    why: 'The sender path with a snapshot landing in the middle.',
    steps: [echoStep('mine'), { kind: 'snapshot', rows: [] }, userFrame('mine', 2)],
    expect: { rows: ['mine'] }
  },
  {
    id: 'c50',
    group: 'gate',
    title: 'every duplicate channel at once (frame, frame, snapshot, frame)',
    why: 'The composite storm: four deliveries of one record yield one row.',
    steps: [
      userFrame('storm', 8),
      userFrame('storm', 8),
      { kind: 'snapshot', rows: [row('storm', 8)] },
      userFrame('storm', 8)
    ],
    expect: { rows: ['storm'] }
  }
];
