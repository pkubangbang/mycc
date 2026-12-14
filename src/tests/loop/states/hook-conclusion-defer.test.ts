/**
 * hook-conclusion-defer.test.ts — handleHook's side of chapter naming.
 *
 * HOOK is the only producer of the deferred journal hold: a reply that closes
 * with `#requestConclusion` AND carries no tool calls is appended with
 * `deferEmit`, so STOP can splice a synthesized `mycc_title` round-trip in
 * front of it. A reply with tool calls never defers — the round-trip path
 * journals it normally and the next pass is a new message.
 *
 * Driven through the REAL Triologue (one onMessage sink collecting pieces), so
 * these assertions describe the journal, not a mock's argument shape.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../loop/agent-io.js', () => ({
  agentIO: {
    isNeglectedMode: vi.fn(() => false),
    setNeglectedMode: vi.fn(),
    log: vi.fn(),
    verbose: vi.fn(),
    brief: vi.fn()
  }
}));

vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => []) }
}));

vi.mock('../../../hook/hook-preprocessor.js', () => ({
  augmentToolCalls: vi.fn((calls: unknown[]) => calls)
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

// --- Imports after mocks -----------------------------------------------------
import { handleHook } from '../../../loop/states/hook.js';
import { AgentState } from '../../../loop/state-machine.js';
import { Triologue } from '../../../loop/triologue.js';
import {
  createTurnVars,
  createChatData,
  createMockMachineEnv,
  createMockAugmentedToolCall,
  createMockHookResult
} from '../esc-test-helpers.js';
import type { Message } from '../../../types.js';

const CLOSING = 'Chapter done.\n\n#requestConclusion';

interface Piece {
  role?: string;
  content?: string;
}

function mkEnv(journal: Piece[]) {
  const triologue = new Triologue({ onMessage: (m) => journal.push(m as unknown as Piece) });
  const env = createMockMachineEnv({ triologue });
  env.hookExecutor.processToolCalls = vi.fn(async () => createMockHookResult({ calls: [] })) as never;
  return { env, triologue };
}

describe('handleHook — deferred journal piece for a chapter close', () => {
  let journal: Piece[];

  beforeEach(() => {
    journal = [];
  });

  it('holds the piece of a text-only #requestConclusion close (nothing journaled yet)', async () => {
    const { env, triologue } = mkEnv(journal);
    const chat = createChatData({ assistantContent: CLOSING, rawToolCalls: [] as never });

    const result = await handleHook(env, createTurnVars(), chat);

    expect(result).toBe(AgentState.STOP);
    // In the store, but NOT yet in the journal: STOP owns the decision.
    expect(triologue.getMessagesRaw().at(-1)?.content).toBe(CLOSING);
    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(0);

    // The flush (STOP's finally) journals it exactly once.
    triologue.flushPendingFinal();
    triologue.flushPendingFinal();
    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(1);
  });

  it('journals immediately when the reply carries tool calls (never deferred)', async () => {
    const bashCall = createMockAugmentedToolCall('bash', { command: 'ls' }, 'call_bash');
    const triologue = new Triologue({ onMessage: (m) => journal.push(m as unknown as Piece) });
    const env = createMockMachineEnv({ triologue });
    env.hookExecutor.processToolCalls = vi.fn(async () =>
      createMockHookResult({ calls: [bashCall] })
    ) as never;
    const chat = createChatData({ assistantContent: CLOSING, rawToolCalls: [bashCall] as never });

    const result = await handleHook(env, createTurnVars(), chat);

    expect(result).toBe(AgentState.TOOL);
    // No hold: the piece is in the journal already, and STOP has nothing to flush.
    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(1);
    triologue.flushPendingFinal();
    expect(journal.filter((p) => p.content === CLOSING)).toHaveLength(1);
  });

  it('journals immediately for a plain reply without the tailslug', async () => {
    const { env, triologue } = mkEnv(journal);
    const chat = createChatData({ assistantContent: 'no chapter here', rawToolCalls: [] as never });

    await handleHook(env, createTurnVars(), chat);

    expect(journal.filter((p) => p.content === 'no chapter here')).toHaveLength(1);
    expect(triologue.getMessagesRaw().at(-1)?.role).toBe('assistant');
    void (undefined as unknown as Message);
  });
});
