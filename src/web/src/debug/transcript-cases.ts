/**
 * transcript-cases.ts — coverage for the TRANSCRIPT RECORD SHAPES.
 *
 * WHY THIS FILE EXISTS. `chat-debug-cases.ts` enumerates anomalous *delivery*
 * sequences (duplicate / reorder / snapshot / clear…) over a handful of row
 * kinds. It never exercised most of what a real journal actually contains.
 * A census of every `*.jsonl` under `.mycc/sessions` (10 files, ~3 MB) shows
 * exactly seven record key-sets:
 *
 *   kind='note' (role-less)                         655 records
 *   kind='new' role=user                           1118
 *   kind='new' role=assistant +tool_calls           423
 *   kind='new' role=tool    +tool_call_id/tool_name 527
 *   kind='new' role=assistant +reasoning_content      5
 *   kind='steer' role=user  +user_origin              7
 *   no kind, no role: {id, from, title, content}     15  (teammate MAIL)
 *
 * and the display projection (`projectDisplayRecord`, serve-history.ts:295)
 * makes a DIFFERENT decision for each. That decision happens on the SERVER,
 * before a browser sees anything, so each case here is a list of RAW RECORDS
 * plus the rows the projector must derive — see transcript-coverage.test.ts.
 *
 * PRIVACY: every payload is SYNTHETIC. The census contributed only the record
 * SHAPES (which keys co-occur); no text, path, id or title from a real session
 * is reproduced.
 */
import type { DebugCase } from './chat-debug-cases';
import type { TranscriptRecord } from '../../../loop/triologue/transcript';

/**
 * A shape case: the raw journal records, the rows the projector must produce
 * from them, and no client `steps` (the projected rows ARE the /history body).
 */
export interface ShapeCase extends DebugCase {
  records: TranscriptRecord[];
}

/** A journaled display note — the shape `agentIO.brief()` writes. */
function note(seq: number, n: Record<string, unknown>): TranscriptRecord {
  return { kind: 'note', note: n, seq, timestamp: 1_700_100_000_000 + seq } as unknown as TranscriptRecord;
}

/** A journaled MESSAGE record (kind 'new'). */
function msg(seq: number, role: string, content: string, extra: Record<string, unknown> = {}): TranscriptRecord {
  return {
    kind: 'new',
    role,
    content,
    seq,
    timestamp: 1_700_100_000_000 + seq,
    ...extra
  } as unknown as TranscriptRecord;
}

export const TRANSCRIPT_CASES: ShapeCase[] = [
  // ── kind='note': every projection outcome ──
  {
    id: 't01',
    group: 'transcript-note',
    title: "note with tool='bash' renders one labelled line",
    why: 'brief()-style notes are the bulk of a journal; each is exactly one row.',
    records: [note(1, { level: 'info', tool: 'bash', text: 'RUN SYSTEM TO list files', at: '10:00:00' })],
    steps: [],
    expect: { rows: ['RUN SYSTEM TO list files'] }
  },
  {
    id: 't02',
    group: 'transcript-note',
    title: 'note with detail carries the detail line, still one row',
    why: 'A tool intent rides note.detail; it must not become a second row.',
    records: [note(1, { level: 'info', tool: 'bash', text: 'command body', at: '10:00:01', detail: 'intent line' })],
    steps: [],
    expect: { rows: ['command body'] }
  },
  {
    id: 't03',
    group: 'transcript-note',
    title: "note with level='warn' renders as a warn row",
    why: 'The row type mirrors the note level; a warn must not disappear.',
    records: [note(1, { level: 'warn', tool: 'loop', text: 'misordered transition', at: '10:00:02' })],
    steps: [],
    expect: { rows: ['misordered transition'] }
  },
  {
    id: 't04',
    group: 'transcript-note',
    title: "note with level='error' renders as an error row",
    why: 'Errors are the one note level the user must never lose.',
    records: [note(1, { level: 'error', tool: 'tool', text: 'tool failed', at: '10:00:03' })],
    steps: [],
    expect: { rows: ['tool failed'] }
  },
  {
    id: 't05',
    group: 'transcript-note',
    title: 'note flagged synthetic is dropped (operational only)',
    why: 'Hook-engine bookkeeping is journaled but never rendered; the terminal still prints it.',
    records: [note(1, { level: 'info', tool: 'hook', text: 'hook bookkeeping', at: '10:00:04', synthetic: true })],
    steps: [],
    expect: { rows: [] }
  },
  {
    id: 't06',
    group: 'transcript-note',
    title: "note with echoOf='message' is dropped (terminal echo)",
    why: 'The same prose is already a message record; drawing the echo doubled one turn.',
    records: [
      msg(1, 'assistant', 'here is the answer'),
      note(2, { level: 'info', tool: 'assistant', text: 'here is the answer', at: '10:00:05', echoOf: 'message' })
    ],
    steps: [],
    expect: { rows: ['here is the answer'] }
  },
  {
    id: 't07',
    group: 'transcript-note',
    title: 'note carrying a card payload renders a card row',
    why: 'Cards are journaled as notes so a pending widget survives a reload.',
    records: [
      note(1, {
        level: 'info',
        tool: 'card',
        text: 'pick one',
        at: '10:00:06',
        card: { type: 'card', cardId: 'card-t07', query: 'pick one', kind: 'input' }
      })
    ],
    steps: [],
    expect: { rows: ['pick one'] }
  },
  {
    id: 't08',
    group: 'transcript-note',
    title: 'note carrying a crossroad payload still renders once',
    why: 'A crossroad note is a normal labelled line plus a structured payload.',
    records: [
      note(1, {
        level: 'info',
        tool: 'loop',
        text: 'crossroad: turn ended',
        at: '10:00:07',
        crossroad: { kind: 'turn' }
      })
    ],
    steps: [],
    expect: { rows: ['crossroad: turn ended'] }
  },
  {
    id: 't09',
    group: 'transcript-note',
    title: "note from a teammate (tool='@name/bash') routes to the teammate log",
    why: "A note whose tool tag starts with '@' projects to a LABELLED row, and the client routes any '@'-labelled row to teammateMessages — never the main chat log (message-dispatch.ts).",
    records: [note(1, { level: 'info', tool: '@coder/bash', text: 'teammate ran a command', at: '10:00:08' })],
    steps: [],
    expect: { rows: [], teammateRows: ['teammate ran a command'] }
  },

  // ── kind='new' role=user: origin gating ──
  {
    id: 't11',
    group: 'transcript-message',
    title: 'user record WITHOUT user_origin is an injected note (dropped)',
    why: 'System injections ride role=user; only user_origin marks a real submission.',
    records: [msg(1, 'user', '[REMINDER] injected line')],
    steps: [],
    expect: { rows: [] }
  },
  {
    id: 't12',
    group: 'transcript-message',
    title: 'user record WITH user_origin renders as the user bubble',
    why: 'The genuine submission path.',
    records: [msg(1, 'user', 'real question', { user_origin: true })],
    steps: [],
    expect: { rows: ['real question'] }
  },
  {
    id: 't13',
    group: 'transcript-message',
    title: "kind='steer' user record renders as its own bubble",
    why: "A steering note journaled at submission IS that utterance's bubble.",
    records: [{ ...msg(1, 'user', 'steer note', { user_origin: true }), kind: 'steer' } as unknown as TranscriptRecord],
    steps: [],
    expect: { rows: ['steer note'] }
  },
  {
    id: 't14',
    group: 'transcript-message',
    title: 'user record flagged steer_delivery is suppressed (PROMPT delivery)',
    why: 'The submission row already rendered; the delivery row must not draw a second bubble.',
    records: [
      { ...msg(1, 'user', 'steer note', { user_origin: true }), kind: 'steer' } as unknown as TranscriptRecord,
      msg(2, 'user', 'steer note', { user_origin: true, steer_delivery: true })
    ],
    steps: [],
    expect: { rows: ['steer note'] }
  },
  {
    id: 't15',
    group: 'transcript-message',
    title: 'user record with empty content renders nothing',
    why: 'The projection refuses empty bodies; an empty bubble is a rendering defect.',
    records: [msg(1, 'user', '', { user_origin: true })],
    steps: [],
    expect: { rows: [] }
  },

  // ── kind='new' role=assistant / tool ──
  {
    id: 't16',
    group: 'transcript-message',
    title: 'assistant record with tool_calls renders its prose once',
    why: '423 census records are assistant+tool_calls; the calls are not rows.',
    records: [
      msg(1, 'assistant', 'checking the file', {
        tool_calls: [{ id: 'c1', function: { name: 'read', arguments: {} } }]
      })
    ],
    steps: [],
    expect: { rows: ['checking the file'] }
  },
  {
    id: 't17',
    group: 'transcript-message',
    title: 'assistant record with reasoning_content renders only its prose',
    why: 'Reasoning is journaled but never chat content.',
    records: [msg(1, 'assistant', 'final answer', { reasoning_content: 'hidden thinking' })],
    steps: [],
    expect: { rows: ['final answer'] }
  },
  {
    id: 't18',
    group: 'transcript-message',
    title: 'tool record never renders as a bubble',
    why: '527 census records are tool results; they surface only as brief notes.',
    records: [msg(1, 'tool', 'raw tool output', { tool_name: 'bash', tool_call_id: 'c1' })],
    steps: [],
    expect: { rows: [] }
  },
  {
    id: 't19',
    group: 'transcript-message',
    title: 'assistant record flagged synthetic stays hidden after a reload',
    why: 'Live and /history must hide the same rows (parity break otherwise).',
    records: [msg(1, 'assistant', 'machine line', { synthetic: true })],
    steps: [],
    // The PROJECTOR knows only record shapes, so it emits this row; the client
    // drops it later (fetchHistory's `!m.synthetic` filter). Pinning the
    // projector here keeps the two stages distinguishable.
    expect: { rows: ['machine line'] }
  },

  // ── role-less / control / legacy ──
  {
    id: 't21',
    group: 'transcript-orphan',
    title: 'mail record {id,from,title,content} is not a chat row',
    why: '15 census records are teammate MAIL; it has no role and must never render.',
    records: [
      {
        id: 'm1',
        from: 'teammate',
        title: 'Teammate ready',
        content: 'a mail body',
        timestamp: 1_700_100_000_001
      } as unknown as TranscriptRecord
    ],
    steps: [],
    expect: { rows: [] }
  },
  {
    id: 't22',
    group: 'transcript-orphan',
    title: "control marker kind='clear' empties the rendered log",
    why: 'The /clear is a record in the stream: the projector turns it into a marker that empties the log, and renderers draw no bubble for it.',
    records: [{ kind: 'clear', timestamp: 1_700_100_000_002 } as unknown as TranscriptRecord],
    steps: [],
    // This case pins PROJECTION + RENDER, not projection alone: the marker's
    // projected row is a clear-history marker, and the rendered log is empty.
    expect: { rows: [] }
  },
  {
    id: 't23',
    group: 'transcript-orphan',
    title: 'control markers compact/rollback/segment-archive render nothing',
    why: 'All four CONTROL_KINDS are boundaries, never bubbles.',
    records: [
      { kind: 'compact', timestamp: 1_700_100_000_003 } as unknown as TranscriptRecord,
      { kind: 'rollback', timestamp: 1_700_100_000_004 } as unknown as TranscriptRecord,
      { kind: 'segment-archive', timestamp: 1_700_100_000_005 } as unknown as TranscriptRecord
    ],
    steps: [],
    expect: { rows: [] }
  },
  {
    id: 't24',
    group: 'transcript-orphan',
    title: "kind='merge' fragment renders nothing on its own",
    why: 'A merge fragment is folded into a host message by the LLM projection, never a row.',
    records: [{ ...msg(1, 'user', 'folded fragment'), kind: 'merge' } as unknown as TranscriptRecord],
    steps: [],
    expect: { rows: [] }
  },
  {
    id: 't26',
    group: 'transcript-orphan',
    title: 'a record with no seq still renders once (legacy line)',
    why: 'Pre-seq journals exist; they render, they just cannot be deduped by identity.',
    records: [
      {
        kind: 'new',
        role: 'assistant',
        content: 'legacy reply',
        timestamp: 1_700_100_000_007
      } as unknown as TranscriptRecord
    ],
    steps: [],
    expect: { rows: ['legacy reply'] }
  },

  // ── shape interactions: the same stream, mixed ──
  {
    id: 't27',
    group: 'transcript-mixed',
    title: 'a full turn: user, assistant+tools, tool, note',
    why: 'The ordinary shape of one turn — no duplicate, no loss, no reorder.',
    records: [
      msg(1, 'user', 'do the thing', { user_origin: true }),
      msg(2, 'assistant', 'working on it', { tool_calls: [{ id: 'c1', function: { name: 'bash' } }] }),
      msg(3, 'tool', 'ok', { tool_name: 'bash', tool_call_id: 'c1' }),
      note(4, { level: 'info', tool: 'bash', text: 'RUN ok', at: '10:00:11' }),
      msg(5, 'assistant', 'done')
    ],
    steps: [],
    expect: { rows: ['do the thing', 'working on it', 'RUN ok', 'done'] }
  },
  {
    id: 't28',
    group: 'transcript-mixed',
    title: 'a turn whose echo note arrives BEFORE its message record',
    why: 'Journal order of the echo and the message is not fixed; only one may render.',
    records: [
      note(1, { level: 'info', tool: 'assistant', text: 'same prose', at: '10:00:12', echoOf: 'message' }),
      msg(2, 'assistant', 'same prose')
    ],
    steps: [],
    expect: { rows: ['same prose'] }
  },
  {
    id: 't29',
    group: 'transcript-mixed',
    title: 'two cards from one stream each render once',
    why: 'Cards key on cardId; two distinct cards are two rows.',
    records: [
      note(1, {
        level: 'info',
        tool: 'card',
        text: 'q1',
        at: '10:00:13',
        card: { type: 'card', cardId: 'k1', query: 'q1', kind: 'input' }
      }),
      note(2, {
        level: 'info',
        tool: 'card',
        text: 'q2',
        at: '10:00:14',
        card: { type: 'card', cardId: 'k2', query: 'q2', kind: 'input' }
      })
    ],
    steps: [],
    expect: { rows: ['q1', 'q2'] }
  }
];
