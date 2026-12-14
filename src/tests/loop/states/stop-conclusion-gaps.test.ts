/**
 * stop-conclusion-gaps.test.ts — the remaining contracts around chapter naming.
 *
 * stop-conclusion.test.ts pins the two paths (a / b) and the ESC re-checks.
 * This file pins the SIDE conditions that must hold for those paths to be
 * correct, each one a place a plausible refactor would silently break:
 *
 *  1. SCOPE — a child (teammate) turn never forks a checker: the banner and
 *     the window title belong to the lead's terminal.
 *  2. PLAN MODE — a plan turn delivers no work and names no chapter, and the
 *     gate runs BEFORE the fork (zero LLM calls).
 *  3. SEQUENCE — the naming is recorded with the REAL result and a timestamp,
 *     exactly once.
 *  4. ARCHIVE — archiving fires exactly once, anchored on the synthesized
 *     assistant index (not on an earlier anchor it happens to find).
 *  5. STORE SWAP — a held journal piece dies with the conversation it belonged
 *     to: `clear()` and a FULL `installCompacted()` must not journal it later.
 *  6. RE-SEAT ATOMICITY — a failure in the middle of the splice restores the
 *     original tail, journals it once, and reports "not synthesized".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const forkChatMock = vi.fn();
const executeMock = vi.fn();

vi.mock('../../../engine/chat-provider.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../engine/chat-provider.js')>();
  return { ...orig, forkChat: (...args: unknown[]) => forkChatMock(...args) };
});

const neglected = { value: false };
vi.mock('../../../loop/agent-io.js', () => ({
  agentIO: {
    brief: vi.fn(),
    verbose: vi.fn(),
    log: vi.fn(),
    isNeglectedMode: () => neglected.value
  }
}));

vi.mock('../../../config.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../config.js')>();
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

vi.mock('../../../context/shared/loader.js', () => ({
  loader: {
    execute: (...args: unknown[]) => executeMock(...args),
    getToolsForScope: vi.fn(() => [])
  }
}));

import { Triologue } from '../../../loop/triologue.js';
import { MessageStore } from '../../../loop/triologue/store.js';
import { nameChapterIfDeclared } from '../../../loop/states/stop-conclusion.js';
import type { Message } from '../../../types.js';

interface Piece {
  role?: string;
  content?: string;
}

const CLOSING = 'Delivered the feature.\n\n#requestConclusion';
const VERDICT_OK = '{"needsArchiving":true,"title":"delivering the feature","reason":"done"}';

function mkTriologue(journal: Piece[]): Triologue {
  return new Triologue({
    tokenThreshold: 1_000_000,
    resultThreshold: 100000,
    hintThreshold: 1000,
    onMisorder: () => {},
    onToolMisalign: () => {},
    onCompact: () => {},
    onMessage: (msg) => journal.push(msg as unknown as Piece)
  });
}

interface SeqSpy {
  add: ReturnType<typeof vi.fn>;
  isPlanMode: ReturnType<typeof vi.fn>;
}

function mkEnv(
  triologue: Triologue,
  opts?: { scope?: string; planMode?: boolean }
): { env: never; sequence: SeqSpy } {
  const sequence: SeqSpy = {
    add: vi.fn(),
    isPlanMode: vi.fn(() => opts?.planMode === true)
  };
  const env = {
    triologue,
    scope: opts?.scope ?? 'main',
    ctx: {
      core: {
        escAware: async (fn: (ac: AbortController) => Promise<unknown>) => fn(new AbortController())
      }
    },
    sequence
  };
  return { env: env as never, sequence };
}

/** A store whose tail is the CLOSING assistant, its journal piece still held. */
function seedHeldFinal(journal: Piece[], earlier = false): Triologue {
  const t = mkTriologue(journal);
  if (earlier) t.user('please do the thing');
  t.agent(CLOSING, undefined, { deferEmit: true });
  journal.length = 0;
  return t;
}

/** A complete title-anchor batch, so `previousTitleAnchorEnd` has something to find. */
function seedEarlierAnchor(t: Triologue): void {
  t.agent('', [{ id: 'call_prev', function: { name: 'mycc_title', arguments: { title: 'earlier' } } }] as never);
  t.tool('mycc_title', 'OK', 'call_prev');
}

describe('chapter naming — scope and plan-mode gates', () => {
  beforeEach(() => {
    forkChatMock.mockReset();
    executeMock.mockReset();
    neglected.value = false;
  });

  it('never forks for a child scope (teammate turn)', async () => {
    const journal: Piece[] = [];
    const t = seedHeldFinal(journal);
    const before = t.getMessagesRaw().length;
    const { env, sequence } = mkEnv(t, { scope: 'child' });

    expect(await nameChapterIfDeclared(env, CLOSING)).toBeUndefined();

    expect(forkChatMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
    expect(sequence.add).not.toHaveBeenCalled();
    expect(t.getMessagesRaw().length).toBe(before);
    // The hold is untouched: STOP's finally still owes the user the reply.
    t.flushPendingFinal();
    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(1);
  });

  it('names no chapter in plan mode, and takes the decision BEFORE the fork', async () => {
    const journal: Piece[] = [];
    const t = seedHeldFinal(journal);
    const before = t.getMessagesRaw().length;
    const { env, sequence } = mkEnv(t, { planMode: true });
    forkChatMock.mockResolvedValue(VERDICT_OK);
    executeMock.mockResolvedValue('OK');

    expect(await nameChapterIfDeclared(env, CLOSING)).toBeUndefined();

    // Zero LLM calls: the plan gate precedes evaluateConclusion's fork.
    expect(forkChatMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
    expect(sequence.add).not.toHaveBeenCalled();
    expect(t.getMessagesRaw().length).toBe(before);
    t.flushPendingFinal();
    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(1);
  });
});

describe('chapter naming — sequence and archiving', () => {
  beforeEach(() => {
    forkChatMock.mockReset();
    executeMock.mockReset();
    neglected.value = false;
  });

  it('records the naming in the sequence exactly once, with the real result', async () => {
    const journal: Piece[] = [];
    const t = seedHeldFinal(journal);
    const { env, sequence } = mkEnv(t);
    forkChatMock.mockResolvedValue(VERDICT_OK);
    executeMock.mockResolvedValue('OK');

    await nameChapterIfDeclared(env, CLOSING);

    expect(sequence.add).toHaveBeenCalledTimes(1);
    expect(sequence.add).toHaveBeenCalledWith({
      tool: 'mycc_title',
      args: { title: 'delivering the feature' },
      result: 'OK',
      timestamp: expect.any(Number)
    });
  });

  it('the sequence entry carries the executor output verbatim, even when it is an error', async () => {
    const journal: Piece[] = [];
    const t = seedHeldFinal(journal);
    const { env, sequence } = mkEnv(t);
    forkChatMock.mockResolvedValue(VERDICT_OK);
    executeMock.mockResolvedValue('Error executing mycc_title: boom');

    await nameChapterIfDeclared(env, CLOSING);

    expect(sequence.add).toHaveBeenCalledTimes(1);
    expect(sequence.add.mock.calls[0][0]).toMatchObject({
      tool: 'mycc_title',
      result: 'Error executing mycc_title: boom'
    });
  });

  it('triggers archiving exactly once, on the SYNTHESIZED assistant index', async () => {
    // An earlier complete batch is seeded on purpose: a trigger that resolved
    // "the previous anchor" instead of the synthesized one would enqueue the
    // archive a segment too early, and `compactSegment` is asserted to receive
    // the index of the assistant message it just spliced.
    const journal: Piece[] = [];
    const t = seedHeldFinal(journal);
    seedEarlierAnchor(t);
    t.agent(CLOSING.slice(0, 5), undefined, { deferEmit: false }); // a plain reply, then the closing one
    t.agent(CLOSING, undefined, { deferEmit: true });
    journal.length = 0;
    const archiveSpy = vi.spyOn(t, 'compactSegment').mockResolvedValue(undefined);
    const { env } = mkEnv(t);
    forkChatMock.mockResolvedValue(VERDICT_OK);
    executeMock.mockResolvedValue('OK');

    await nameChapterIfDeclared(env, CLOSING);

    expect(archiveSpy).toHaveBeenCalledTimes(1);
    const raw = t.getMessagesRaw();
    const anchorIdx = archiveSpy.mock.calls[0][0] as number;
    // The anchor IS the synthesized assistant(tool_calls), and the closing text
    // sits right behind its tool result.
    expect(raw[anchorIdx].role).toBe('assistant');
    expect(raw[anchorIdx].tool_calls?.[0]?.function?.name).toBe('mycc_title');
    expect(raw[anchorIdx + 1].role).toBe('tool');
    expect(raw.at(-1)?.content).toBe(CLOSING);
    expect(anchorIdx).toBe(raw.length - 3);
  });

  it('does not trigger archiving when the store refuses to re-seat', async () => {
    const journal: Piece[] = [];
    const t = mkTriologue(journal);
    t.agent(CLOSING); // already journaled: nothing held, nothing to re-seat
    const archiveSpy = vi.spyOn(t, 'compactSegment').mockResolvedValue(undefined);
    const { env } = mkEnv(t);
    forkChatMock.mockResolvedValue(VERDICT_OK);
    executeMock.mockResolvedValue('OK');

    expect(await nameChapterIfDeclared(env, CLOSING)).toBeUndefined();
    expect(archiveSpy).not.toHaveBeenCalled();
  });
});

describe('a held journal piece dies with its conversation', () => {
  beforeEach(() => {
    forkChatMock.mockReset();
    executeMock.mockReset();
    neglected.value = false;
  });

  it('clear() drops the hold — no ghost reply is journaled afterwards', () => {
    const journal: Piece[] = [];
    const t = mkTriologue(journal);
    t.agent(CLOSING, undefined, { deferEmit: true });
    expect(journal).toHaveLength(0);

    t.clear();
    t.flushPendingFinal();

    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(0);
    expect(t.getMessagesRaw()).toHaveLength(0);
  });

  it('a FULL installCompacted() drops the hold, while a segment splice keeps it', () => {
    // Segment mode preserves the tail (which IS the held message), so the hold
    // stays valid there; a full replacement destroys the conversation, so a
    // held piece would be a ghost.
    const journal: Piece[] = [];
    const t = mkTriologue(journal);
    t.agent('first', undefined, { deferEmit: false });
    t.agent(CLOSING, undefined, { deferEmit: true });
    journal.length = 0;

    // A full replacement must be a COMPLETE round-trip ending on `tool`
    // (store.parityViolations) — otherwise installCompacted refuses before it
    // swaps anything and the hold would survive for the wrong reason.
    const installed = t.installCompacted([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'sum_1', function: { name: 'brief', arguments: {} } }]
      },
      { role: 'tool', tool_call_id: 'sum_1', tool_name: 'brief', content: 'summary of before' }
    ] as Message[]);
    expect(installed).toBe(true);
    t.flushPendingFinal();

    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(0);
  });
});

describe('re-seat atomicity', () => {
  beforeEach(() => {
    forkChatMock.mockReset();
    executeMock.mockReset();
    neglected.value = false;
  });

  it('restores the original closing reply when the splice throws midway', async () => {
    // Force `tool()` to throw AFTER the synthesized assistant has landed: the
    // store is then genuinely half-written, which is the state the restore path
    // exists for. A dangling assistant(tool_calls) would poison every later
    // provider call, so the contract is: original tail back, journaled once,
    // nothing named.
    const journal: Piece[] = [];
    const t = seedHeldFinal(journal);
    const before = t.getMessagesRaw().length;
    const toolSpy = vi.spyOn(t, 'tool').mockImplementation(() => {
      throw new Error('tool append blew up');
    });
    const archiveSpy = vi.spyOn(t, 'compactSegment').mockResolvedValue(undefined);
    const { env, sequence } = mkEnv(t);
    forkChatMock.mockResolvedValue(VERDICT_OK);
    executeMock.mockResolvedValue('OK');

    try {
      expect(await nameChapterIfDeclared(env, CLOSING)).toBeUndefined();
    } finally {
      toolSpy.mockRestore();
    }

    // Store: exactly as long as before, the closing reply is the tail again,
    // and no synthesized batch survived.
    const raw = t.getMessagesRaw();
    expect(raw.length).toBe(before);
    expect(raw.at(-1)?.role).toBe('assistant');
    expect(raw.at(-1)?.content).toBe(CLOSING);
    expect(raw.filter((m) => (m.tool_calls ?? []).length > 0)).toHaveLength(0);
    // Journal: the reply reached it exactly once, and no tool line did.
    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(1);
    expect(journal.filter((p) => p.role === 'tool')).toHaveLength(0);
    // Nothing was named: no sequence entry, no archiving.
    expect(sequence.add).not.toHaveBeenCalled();
    expect(archiveSpy).not.toHaveBeenCalled();
    // The restored tail keeps the conversation provider-legal: no unanswered
    // call and no dangling result survives. (`parityViolations` always appends
    // a "last role" note for a tail that is not a tool row — that note is the
    // normal shape here, so only the two real violations are asserted away.)
    const violations = MessageStore.parityViolations(raw).filter((r) => !r.startsWith('last role'));
    expect(violations).toEqual([]);
  });
});
