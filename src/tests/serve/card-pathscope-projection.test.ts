/**
 * card-pathscope-projection.test.ts - a pathscope card's payload survives the journal
 *
 * THE DEFECT THIS FILE EXISTS FOR:
 *   The external-path permission ask travels as a `pathscope` card: the requested
 *   path is split into clickable chips (`D:\`, `dev\`, …, `.env`, DENY), and the
 *   client renders them straight from `card.pathscope`. Both server→/history
 *   projections (`projectDisplayRecord` for notes, and the record branch) rebuild
 *   a card FIELD BY FIELD, each with its own whitelist. `pathscope` was absent
 *   from both lists, so a reloaded / journaled /history row carried a
 *   `kind:'pathscope'` card with NO payload: the browser then rendered an empty
 *   chip row and a blank preview, leaving the ask unanswerable by chip.
 *
 * The projections are asserted DIRECTLY (no hub, no socket): the whitelist is
 * pure, and this file pins the contract that every card member the renderer
 * reads must be on it. The `kind` assertion is the trap detector — a projection
 * that keeps `pathscope` while dropping `kind` still renders nothing useful.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JsonlTranscriptWriter, readTranscript } from '../../loop/triologue/transcript.js';
import { projectDisplayRecords } from '../../serve/serve-history.js';
import type { CardMessage } from '../../serve/serve-types.js';

/** The real ask for `D:\dev\mycc-test\.mycc\.env`, built the way the server builds it. */
const PATHSCOPE: NonNullable<CardMessage['pathscope']> = {
  requestedPath: 'D:\\dev\\mycc-test\\.mycc\\.env',
  tool: 'read_file',
  segments: [
    { label: 'D:\\', prefix: 'D:\\', terminal: false },
    { label: 'dev\\', prefix: 'D:\\dev', terminal: false },
    { label: 'mycc-test\\', prefix: 'D:\\dev\\mycc-test', terminal: false },
    { label: '.mycc\\', prefix: 'D:\\dev\\mycc-test\\.mycc', terminal: false },
    { label: '.env', prefix: 'D:\\dev\\mycc-test\\.mycc\\.env', terminal: true }
  ]
};

const CARD: CardMessage = {
  type: 'card',
  cardId: 'ask-pathscope-1',
  query: 'mycc wants to read the file at "D:\\dev\\mycc-test\\.mycc\\.env".',
  kind: 'pathscope',
  options: [{ label: 'Deny', value: 'n', isDefault: true }],
  placeholder: '或直接输入要授权的路径…',
  pathscope: PATHSCOPE
};

describe('pathscope card survives the /history projection', () => {
  it('projects a journaled NOTE card with kind AND pathscope intact', () => {
    const projected = projectDisplayRecords([
      {
        kind: 'note',
        seq: 1,
        note: {
          level: 'info',
          tool: 'card',
          text: CARD.query,
          at: new Date().toISOString(),
          card: CARD
        }
      } as never
    ]);

    expect(projected).toHaveLength(1);
    const row = projected[0];
    expect(row.type).toBe('card');
    expect(row.card).toBeDefined();
    // kind is what selects the picker renderer; pathscope is what fills it.
    expect(row.card!.kind).toBe('pathscope');
    expect(row.card!.pathscope).toEqual(PATHSCOPE);
    // The chips are the user's only click target, so their ORDER matters too.
    expect(row.card!.pathscope!.segments.map((s) => s.label)).toEqual([
      'D:\\',
      'dev\\',
      'mycc-test\\',
      '.mycc\\',
      '.env'
    ]);
  });

  it('projects a MESSAGE-record card with pathscope intact', () => {
    // The record branch sits UNDER the message guards: a record needs a role,
    // non-empty content and (for a user row) user_origin — a card record is an
    // assistant turn whose payload is the widget, so it must satisfy them.
    const projected = projectDisplayRecords([
      {
        kind: 'new',
        role: 'assistant',
        content: 'Permission required',
        type: 'card',
        card: CARD
      } as never
    ]);

    expect(projected).toHaveLength(1);
    expect(projected[0].card!.kind).toBe('pathscope');
    expect(projected[0].card!.pathscope).toEqual(PATHSCOPE);
  });

  it('keeps the terminal flag on the last chip so a file click grants ONE file', () => {
    const projected = projectDisplayRecords([
      {
        kind: 'note',
        seq: 1,
        note: {
          level: 'info',
          tool: 'card',
          text: CARD.query,
          at: new Date().toISOString(),
          card: CARD
        }
      } as never
    ]);

    const segments = projected[0].card!.pathscope!.segments;
    expect(segments.filter((s) => s.terminal)).toHaveLength(1);
    expect(segments[segments.length - 1].terminal).toBe(true);
  });
});

describe('pathscope card round-trips through the real journal file', () => {
  let tmpDir: string;
  let transcriptPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-pathscope-'));
    transcriptPath = path.join(tmpDir, 'transcript.jsonl');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('survives writer.note() -> file -> records -> projection', () => {
    const writer = new JsonlTranscriptWriter(transcriptPath);
    writer.note({
      level: 'info',
      tool: 'card',
      text: CARD.query,
      at: new Date().toISOString(),
      card: CARD
    });

    const { records } = readTranscript(transcriptPath);
    expect(records).toHaveLength(1);

    const projected = projectDisplayRecords(records);
    expect(projected).toHaveLength(1);
    expect(projected[0].card!.kind).toBe('pathscope');
    expect(projected[0].card!.pathscope).toEqual(PATHSCOPE);
  });
});
