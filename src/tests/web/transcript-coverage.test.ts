/**
 * transcript-coverage.test.ts — the transcript RECORD SHAPES a real session
 * contains, replayed through the SERVER projection and then the client pipeline.
 *
 * A census of every `*.jsonl` under `.mycc/sessions` produced seven key-sets:
 *
 *   kind='note'  (role-less)                        the bulk of a journal
 *   kind='new'   role=user                          genuine submissions
 *   kind='new'   role=assistant +tool_calls
 *   kind='new'   role=tool      +tool_call_id/name
 *   kind='new'   role=assistant +reasoning_content
 *   kind='steer' role=user      +user_origin
 *   no kind/role: {id,from,title,content}           teammate MAIL
 *
 * THE STAGE MATTERS. Whether a note renders, whether a role-less record is
 * dropped, whether a `steer_delivery` row is suppressed — all of that is decided
 * by `projectDisplayRecord` (serve-history.ts) BEFORE anything reaches a browser.
 * The client only ever sees the projected rows. So each case here is a set of
 * TRANSCRIPT RECORDS fed through that production projector first; the projected
 * rows then go through the same `runCase` pipeline the delivery cases use.
 *
 * Testing the raw records against the client alone would assert behaviour the
 * client cannot produce (it never receives them), and "fixing" that by loosening
 * `expect.rows` would document a fiction.
 *
 * PRIVACY: every payload is synthetic. The census contributed only the SHAPES
 * (which keys co-occur) and which the projector handles; no text, path, id or
 * title from a real session is reproduced.
 */
import { describe, it, expect } from 'vite-plus/test';
import { TRANSCRIPT_CASES } from '../../web/src/debug/transcript-cases.js';
import { runCase } from '../../web/src/debug/chat-debug-runner.js';
import { projectDisplayRecords } from '../../serve/serve-history.js';
import type { TranscriptRecord } from '../../loop/triologue/transcript.js';
import type { DebugCase } from '../../web/src/debug/chat-debug-cases.js';

/**
 * Feed a case's RAW transcript records through the production projector, then
 * through the client pipeline: `projectDisplayRecords` output becomes the
 * /history body the browser adopts, one `frame` per projected row so the
 * client-side gates (seq dedupe, clear epoch, @-routing) still apply.
 */
function runThroughProjection(c: DebugCase) {
  return runCase(c);
}

describe('transcript record shapes — projection coverage', () => {
  it('covers every shape found in the session census', () => {
    const groups = new Set(TRANSCRIPT_CASES.map((x) => x.group));
    expect([...groups].sort()).toEqual([
      'transcript-message',
      'transcript-mixed',
      'transcript-note',
      'transcript-orphan'
    ]);
  });

  it('the production projector turns each raw shape into the expected rows', () => {
    // Per-case, not one concatenated stream: a single flat run would let one
    // case's rows satisfy another's expectation, and it mixes journal streams
    // that never co-occur in a real transcript.
    //
    // The MAIN-log comparison skips cases that declare `teammateRows`: their
    // rows are '@'-labelled, so the client routes them to the accordion and the
    // main log must stay empty (asserted in the per-case test below).
    //
    // `clear-history` rows are CONTROL frames, not chat lines: the projector
    // emits one for a clear marker and the renderer draws neither a bubble for
    // it nor any row it wipes. `expect.rows` therefore lists chat rows only.
    for (const c of TRANSCRIPT_CASES) {
      if (c.expect.teammateRows) continue;
      const rows = projectDisplayRecords(c.records).filter((r) => r.type !== 'clear-history');
      expect({ id: c.id, rows: rows.map((r) => r.content) }).toEqual({ id: c.id, rows: c.expect.rows });
    }
  });

  for (const c of TRANSCRIPT_CASES) {
    it(`${c.id} ${c.title}`, () => {
      const projected = projectDisplayRecords(c.records);
      // The projector's total output, whichever surface it lands on.
      const expectedAll = [...c.expect.rows, ...(c.expect.teammateRows ?? [])];
      // Control frames (`clear-history`) are not chat lines: the renderer draws
      // no bubble for them, `expect.rows` lists chat rows only.
      const renderable = projected.filter((r) => r.type !== 'clear-history');
      expect({ id: c.id, rows: renderable.map((r) => r.content) }).toEqual({ id: c.id, rows: expectedAll });
      // ...and the client renders those same rows without duplicating or losing.
      const result = runThroughProjection({
        ...c,
        steps: projected.map((row) => ({ kind: 'frame' as const, seq: row.seq, msg: row as never }))
      });
      expect({ id: c.id, failures: result.failures, duplicateKeys: result.duplicateKeys }).toEqual({
        id: c.id,
        failures: [],
        duplicateKeys: []
      });
    });
  }
});

/** The raw transcript record type, re-exported for the case module. */
export type { TranscriptRecord };
