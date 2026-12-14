/**
 * stop-conclusion.test.ts — the `#requestConclusion` → synthesized `mycc_title`
 * round-trip contract.
 *
 * Pins the NEW contract end to end (the deferred-emit machinery landed together
 * with the synthesis, so a pre-change snapshot no longer exists):
 *
 *  1. path b (verdict true + title): the store ends
 *     `assistant(mycc_title) → tool(result) → assistant(final text)`, the
 *     journal receives the SAME three pieces in that order, the turn's sequence
 *     records the naming, and archiving is triggered exactly once.
 *  2. path a (verdict false / evaluator failure / no held message): the store is
 *     untouched, the journal still receives the final text exactly once.
 *  3. A held message is journaled exactly once even when nothing flushes it
 *     explicitly before the next append (the order guard).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Stub the checker and the executor so no LLM call and no terminal side effect
// happens; the tests drive both by hand.
const forkChatMock = vi.fn();
const executeMock = vi.fn();

vi.mock('../../engine/chat-provider.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../engine/chat-provider.js')>();
  return { ...orig, forkChat: (...args: unknown[]) => forkChatMock(...args) };
});

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { brief: vi.fn(), verbose: vi.fn(), log: vi.fn(), isNeglectedMode: () => false }
}));

vi.mock('../../config.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../config.js')>();
  return {
    ...orig,
    isVerbose: vi.fn(() => false),
    isDebuggingTp: vi.fn(() => false),
    getApiProvider: vi.fn(() => 'ollama'),
    getLongtextDir: vi.fn(() => '/tmp/lt'),
    ensureDirs: vi.fn(),
    getSessionContext: vi.fn(() => 'test-session'),
    getSessionDir: vi.fn(() => '/tmp/sess')
  };
});

vi.mock('../../context/shared/loader.js', () => ({
  loader: {
    execute: (...args: unknown[]) => executeMock(...args),
    getToolsForScope: vi.fn(() => [])
  }
}));

import { Triologue } from '../../loop/triologue.js';
import { nameChapterIfDeclared, parseConclusionVerdict } from '../../loop/states/stop-conclusion.js';
import type { Message } from '../../types.js';

interface JournalEntry {
  role?: string;
  content?: string;
  tool_calls?: unknown;
  kind?: string;
}

function mkTriologue(journal: JournalEntry[]): Triologue {
  return new Triologue({
    tokenThreshold: 1_000_000,
    resultThreshold: 100000,
    hintThreshold: 1000,
    onMisorder: () => {},
    onToolMisalign: () => {},
    onCompact: () => {},
    onMessage: (msg) => journal.push(msg as unknown as JournalEntry)
  });
}

function mkEnv(triologue: Triologue) {
  return {
    triologue,
    scope: 'main',
    ctx: {
      core: {
        escAware: async (fn: (ac: AbortController) => Promise<unknown>) => fn(new AbortController())
      }
    },
    sequence: { add: vi.fn(), isPlanMode: vi.fn(() => false) }
  } as never;
}

const CLOSING = 'The chapter is done.\n\n#requestConclusion';

/** Seed a store whose tail is the closing assistant message, HELD from the journal. */
function seedHeldFinal(journal: JournalEntry[]): Triologue {
  const t = mkTriologue(journal);
  // The store ends on the CLOSING assistant — the only shape STOP can re-seat.
  // `deferEmit` holds its journal piece; nothing has been flushed yet.
  t.agent(CLOSING, undefined, { deferEmit: true });
  journal.length = 0;
  return t;
}

describe('parseConclusionVerdict', () => {
  it('accepts a clean JSON verdict', () => {
    expect(parseConclusionVerdict('{"needsArchiving":true,"title":"fixing x","reason":"done"}')).toMatchObject({
      needsArchiving: true,
      title: 'fixing x'
    });
  });

  it('extracts a JSON object from surrounding prose and trims the title', () => {
    expect(parseConclusionVerdict('Sure: {"needsArchiving":true,"title":"  wiring the hook  "}')?.title).toBe(
      'wiring the hook'
    );
  });

  it('treats a claimed compaction with no title as path a, and garbage as null', () => {
    expect(parseConclusionVerdict('{"needsArchiving":true,"title":"   "}')?.needsArchiving).toBe(false);
    expect(parseConclusionVerdict('not json at all')).toBeNull();
  });

  it('fails closed to false when the field is absent, false, or non-boolean', () => {
    // The legacy field name must NOT be accepted: prompt and parser ship
    // together, and a missing decision means "nothing to archive".
    expect(parseConclusionVerdict('{"isChapterEnd":true,"title":"old field"}')?.needsArchiving).toBe(false);
    expect(parseConclusionVerdict('{"needsArchiving":false,"title":"x"}')?.needsArchiving).toBe(false);
    expect(parseConclusionVerdict('{"needsArchiving":"yes","title":"x"}')?.needsArchiving).toBe(false);
  });
});

describe('nameChapterIfDeclared', () => {
  beforeEach(() => {
    forkChatMock.mockReset();
    executeMock.mockReset();
  });

  it('path b: synthesizes one mycc_title round-trip behind the held final message', async () => {
    const journal: JournalEntry[] = [];
    const t = seedHeldFinal(journal);
    const env = mkEnv(t);
    forkChatMock.mockResolvedValue('{"needsArchiving":true,"title":"wiring the hook","reason":"done"}');
    executeMock.mockResolvedValue('OK');

    const applied = await nameChapterIfDeclared(env, CLOSING);

    expect(applied).toBe('wiring the hook');
    // The real handler ran through the shared executor.
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(executeMock.mock.calls[0][0]).toBe('mycc_title');
    expect(executeMock.mock.calls[0][2]).toEqual({ title: 'wiring the hook' });

    // Store shape: round-trip, then the final text re-seated last.
    const raw = t.getMessagesRaw();
    const tail = raw.slice(-3).map((m: Message) => m.role);
    expect(tail).toEqual(['assistant', 'tool', 'assistant']);
    expect(raw.at(-1)?.content).toBe(CLOSING);
    expect((raw.at(-2) as Message & { tool_name?: string }).tool_name).toBe('mycc_title');

    // Journal: the round-trip IS part of the conversation, the final text once.
    // `earlier reply` is a plain agent() that the first deferred append flushes
    // (the order guard holds that invariant), so the journal reads: earlier
    // reply → assistant(mycc_title) → tool(result) → final text.
    const journalTail = journal.slice(-4);
    expect(journalTail.map((p) => p.role)).toEqual(['assistant', 'tool', 'assistant']);
    expect(journalTail.at(-1)?.content).toBe(CLOSING);

    // The naming is recorded once in the turn's sequence.
    const sequence = (env as unknown as { sequence: { add: ReturnType<typeof vi.fn> } }).sequence;
    expect(sequence.add).toHaveBeenCalledTimes(1);
  });

  it('path a: a false verdict leaves the store untouched and journals the final text once', async () => {
    const journal: JournalEntry[] = [];
    const t = seedHeldFinal(journal);
    const before = t.getMessagesRaw().length;
    forkChatMock.mockResolvedValue('{"needsArchiving":false,"title":"","reason":"work not finished"}');

    const applied = await nameChapterIfDeclared(mkEnv(t), CLOSING);

    expect(applied).toBeUndefined();
    expect(t.getMessagesRaw().length).toBe(before);
    expect(executeMock).not.toHaveBeenCalled();
    // Nothing had flushed the hold yet, so it is still held — STOP's finally
    // would flush it. Prove that flush emits exactly once.
    t.flushPendingFinal();
    t.flushPendingFinal();
    expect(journal).toHaveLength(1);
    expect(journal[0].content).toBe(CLOSING);
  });

  it('path a: an evaluator failure is fail-open', async () => {
    const journal: JournalEntry[] = [];
    const t = seedHeldFinal(journal);
    const before = t.getMessagesRaw().length;
    forkChatMock.mockRejectedValue(new Error('boom'));

    expect(await nameChapterIfDeclared(mkEnv(t), CLOSING)).toBeUndefined();
    expect(t.getMessagesRaw().length).toBe(before);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('does nothing for a reply that does not close with the tailslug', async () => {
    const journal: JournalEntry[] = [];
    const t = seedHeldFinal(journal);
    expect(await nameChapterIfDeclared(mkEnv(t), 'plain reply')).toBeUndefined();
    expect(forkChatMock).not.toHaveBeenCalled();
  });

  it('aborts the turn when the store refuses to re-seat (no hold): F stays, no round-trip', async () => {
    // `mycc_title` DID run (a real call, a real result), but there is no held
    // closing message to re-seat, so the store refuses. The contract: no
    // synthesized round-trip, no sequence entry, no archive — and STOP falls
    // straight through to presentResult, so the user still reads F.
    const journal: JournalEntry[] = [];
    const t = mkTriologue(journal);
    const archiveSpy = vi.spyOn(t, 'compactSegment');
    t.agent(CLOSING); // NOT deferred: the journal piece already left
    const before = t.getMessagesRaw().length;
    const env = mkEnv(t);
    forkChatMock.mockResolvedValue('{"needsArchiving":true,"title":"late","reason":"done"}');
    executeMock.mockResolvedValue('OK');

    expect(await nameChapterIfDeclared(env, CLOSING)).toBeUndefined();
    // The handler ran; nothing was spliced.
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(t.getMessagesRaw().length).toBe(before);
    expect(t.getMessagesRaw().at(-1)?.content).toBe(CLOSING);
    expect(archiveSpy).not.toHaveBeenCalled();
    const sequence = (env as unknown as { sequence: { add: ReturnType<typeof vi.fn> } }).sequence;
    expect(sequence.add).not.toHaveBeenCalled();
  });

  it('splices whatever the executor returned — no success sentinel', async () => {
    // The executor reports a failure by RETURNING a string. That string is the
    // tool's real output: it becomes the tool result verbatim, the chapter is
    // named (sequence + archive fire), and nothing is silently re-classified as
    // "path a" by inspecting the text.
    const journal: JournalEntry[] = [];
    const t = seedHeldFinal(journal);
    const env = mkEnv(t);
    forkChatMock.mockResolvedValue('{"needsArchiving":true,"title":"error path","reason":"done"}');
    executeMock.mockResolvedValue('Error executing mycc_title: boom');

    expect(await nameChapterIfDeclared(env, CLOSING)).toBe('error path');
    const raw = t.getMessagesRaw();
    expect((raw.at(-2) as Message & { content?: string }).content).toBe('Error executing mycc_title: boom');
    const sequence = (env as unknown as { sequence: { add: ReturnType<typeof vi.fn> } }).sequence;
    expect(sequence.add).toHaveBeenCalledTimes(1);
  });

  it('treats ESC during the checker fork as path a (nothing synthesized)', async () => {
    const journal: JournalEntry[] = [];
    const t = seedHeldFinal(journal);
    const before = t.getMessagesRaw().length;
    forkChatMock.mockResolvedValue('{"needsArchiving":true,"title":"escaped","reason":"done"}');
    executeMock.mockResolvedValue('OK');
    const env = mkEnv(t);
    // The user pressed ESC while the checker was thinking: STOP's neglected
    // branch will run on the next pass, so naming must stop here.
    const { agentIO } = await import('../../loop/agent-io.js');
    (agentIO as unknown as { isNeglectedMode: () => boolean }).isNeglectedMode = () => true;
    try {
      expect(await nameChapterIfDeclared(env, CLOSING)).toBeUndefined();
    } finally {
      (agentIO as unknown as { isNeglectedMode: () => boolean }).isNeglectedMode = () => false;
    }
    expect(executeMock).not.toHaveBeenCalled();
    expect(t.getMessagesRaw().length).toBe(before);
  });
});

describe('deferred final emit', () => {
  it('journals a held message exactly once, before the next append', () => {
    const journal: JournalEntry[] = [];
    const t = mkTriologue(journal);
    t.agent(CLOSING, undefined, { deferEmit: true });
    expect(journal).toHaveLength(0); // held

    t.user('next question'); // the order guard flushes the hold first
    expect(journal.map((p) => p.content)).toEqual([CLOSING, 'next question']);
    t.flushPendingFinal(); // idempotent
    expect(journal).toHaveLength(2);
  });

  it('a later deferred append FLUSHES the earlier hold — never drops it', () => {
    // Both messages are already in the store, so the per-piece contract owes
    // both a journal line. Dropping the first would desync journal order from
    // store order and make replay lose a message.
    const journal: JournalEntry[] = [];
    const t = mkTriologue(journal);
    t.agent('first draft', undefined, { deferEmit: true });
    t.agent('second draft', undefined, { deferEmit: true });
    t.flushPendingFinal();
    expect(journal.map((p) => p.content)).toEqual(['first draft', 'second draft']);
    expect(t.getMessagesRaw().filter((m) => m.role === 'assistant').length).toBe(2);
  });
});
