/**
 * triologue-lite.test.ts
 *
 * Unit tests for TriologueLite (src/loop/triologue-lite.ts) — the
 * teammate-only simplified Triologue facade used by
 * src/context/teammate-worker.ts createPersistentTriologue().
 *
 * Coverage targets:
 *  1. The 12-method public surface teammates actually use (system prompt,
 *     populators, user/note/agent/tool, getLastRole, getMessages(Raw),
 *     needsCompact, compact).
 *  2. JSONL persistence contract via onMessage — restoration.ts reads
 *     teammate transcripts with readTriologue() (whitelisted fields) +
 *     fixOrphanedToolCalls(), so the written format must stay compatible.
 *  3. TP auto-fix: tool() after a non-assistant role must inject a synthetic
 *     assistant bridge and resolve pending ids (same wiring as full facade).
 *  4. compact() swaps the store, recomputes tokens, and rebuilds project
 *     context at the boundary.
 *  5. Lead-only features are ABSENT: no wrap-up rollback / hint-round /
 *     loadRestoration / clear methods on the lite class.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { Message, ToolCall } from '../../types.js';

// agentIO is imported eagerly by sibling triologue modules (e.g. compact deps);
// stub it so no real IO singletons initialize in tests. Also stub config so
// compact()'s saveTranscript can resolve a session dir without a live session.
vi.mock('../../loop/agent-io.js', () => ({
  agentIO: {
    brief: vi.fn(),
    verbose: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}));

vi.mock('../../config.js', async () => {
  const os = await import('os');
  const path = await import('path');
  const tmpBase = path.join(os.tmpdir(), 'mycc-lite-test');
  return {
    getTokenThreshold: () => 50000,
    isVerbose: () => false,
    getOllamaModel: () => 'test-model',
    getChatModel: () => 'test-model',
    getOllamaHost: () => 'http://localhost:11434',
    getOllamaApiKey: () => undefined,
    getDeepSeekHost: () => 'https://api.deepseek.com',
    getDeepSeekApiKey: () => undefined,
    getDeepSeekModel: () => 'deepseek-chat',
    isVisionEnabled: () => false,
    getVisionModel: () => '',
    getSessionArg: () => null,
    shouldSkipHealthCheck: () => true,
    shouldRunSetup: () => false,
    isDebuggingEval: () => false,
    isDebuggingTp: () => false,
    // hoisted: the mock factory runs before module-level `let`s initialize.
    getApiProvider: () => (globalThis as { __mockProvider?: 'ollama' | 'deepseek' }).__mockProvider ?? 'ollama',
    getMyccDir: () => tmpBase,
    getLongtextDir: () => path.join(tmpBase, 'longtext'),
    ensureDirs: () => {},
    getSkillMatchThreshold: () => 0.5,
    validateEnv: () => ({ ok: true }),
    MYCC_DIR: '.mycc',
    setSessionContext: () => {},
    getSessionContext: () => 'test-session',
    getSessionDir: (id: string) => path.join(tmpBase, 'sessions', id),
    getSessionsDir: () => path.join(tmpBase, 'sessions'),
    getToolsDir: () => path.join(tmpBase, 'tools'),
    getSkillsDir: () => path.join(tmpBase, 'skills'),
    getUserToolsDir: () => path.join(tmpBase, 'user-tools'),
    getUserSkillsDir: () => path.join(tmpBase, 'user-skills'),
    getWikiDir: () => path.join(tmpBase, 'wiki'),
    getWikiLogsDir: () => path.join(tmpBase, 'wiki/logs'),
    getWikiDbDir: () => path.join(tmpBase, 'wiki/db'),
    getWikiDomainsFile: () => path.join(tmpBase, 'wiki/domains.json'),
    getRagProvider: () => 'nomic'
  };
});

// ollama.ts is selected at module load by chat-provider; compact()'s
// forkChat path resolves to it. Stub so compact's optional forkChat makes
// no real HTTP call (we pass no tools, so summary-only path is used, but
// stub defensively anyway).
vi.mock('../../engine/ollama.js', () => ({
  retryChat: vi.fn().mockResolvedValue({ message: { content: 'summary' } }),
  retryMultipleChoice: vi.fn(),
  webSearch: vi.fn(),
  webFetch: vi.fn(),
  imgDescribe: vi.fn(),
  readPictureCached: vi.fn(),
  structuredChat: vi.fn(),
  healthCheck: vi.fn(),
  getEmbedding: vi.fn(),
  MODEL: 'test-model'
}));

import { TriologueLite } from '../../loop/triologue-lite.js';

/** Live api-provider switch for `getApiProvider()` (both are TP-tool→user-permissive). */
function setProvider(p: 'ollama' | 'deepseek'): void {
  (globalThis as { __mockProvider?: 'ollama' | 'deepseek' }).__mockProvider = p;
}

describe('TriologueLite', () => {
  let t: TriologueLite;
  let onMessage: ReturnType<typeof vi.fn<(msg: Message, getTriologue: () => Message[]) => void>>;

  beforeEach(() => {
    vi.clearAllMocks();
    onMessage = vi.fn<(msg: Message, getTriologue: () => Message[]) => void>();
    t = new TriologueLite({ tokenThreshold: 1000, onMessage });
  });

  describe('message producers', () => {
    it('user() appends a user message and fires onMessage', () => {
      t.user('hello');
      expect(t.getMessagesRaw()).toHaveLength(1);
      expect(t.getMessagesRaw()[0].role).toBe('user');
      expect(t.getMessagesRaw()[0].content).toBe('hello');
      expect(onMessage).toHaveBeenCalledTimes(1);
    });

    it('user() NEVER combines: a second query is its own message and its own piece', () => {
      // The double write this pins: the old combine branch grew the previous
      // user host in memory AND journaled the fragment, so one input landed
      // twice and lastUserQuery could go stale. One call = one message = one
      // piece (lead-facade parity).
      t.user('first');
      t.user('second');
      const raw = t.getMessagesRaw();
      expect(raw).toHaveLength(2);
      expect(raw[0].content).toBe('first');
      expect(raw[1].content).toBe('second');
      expect(t.getLastUserQuery()).toBe('second');
      // Exactly two appends — the first user message never re-emits.
      const kinds = onMessage.mock.calls.map((args: unknown[]) => (args[0] as Message & { kind?: string }).kind);
      expect(kinds).toEqual(['new', 'new']);
      const contents = onMessage.mock.calls.map((args: unknown[]) => (args[0] as Message).content);
      expect(contents).toEqual(['first', 'second']);
    });

    it('note() prepends the [CATEGORY] prefix', () => {
      t.note('SYSTEM', 'plan mode active');
      const raw = t.getMessagesRaw();
      expect(raw[0].role).toBe('user');
      expect(raw[0].content).toBe('[SYSTEM] plan mode active');
    });

    it('note() NEVER merges: it is its own message with its own [CATEGORY] prefix', () => {
      t.user('task');
      t.note('REMINDER', 'update todos');
      const raw = t.getMessagesRaw();
      expect(raw).toHaveLength(2);
      expect(raw[0].content).toBe('task');
      expect(raw[1].content).toBe('[REMINDER] update todos');
      // lastUserQuery stays the genuine query — the note never pollutes it.
      expect(t.getLastUserQuery()).toBe('task');
      // Two appends, zero 'merge' pieces.
      const kinds = onMessage.mock.calls.map((args: unknown[]) => (args[0] as Message & { kind?: string }).kind);
      expect(kinds).toEqual(['new', 'new']);
    });

    it('note() keeps hook-originated notes as separate messages', () => {
      t.user('task');
      t.note('REMINDER', 'hook fired', 'my-hook');
      const raw = t.getMessagesRaw();
      expect(raw).toHaveLength(2);
      expect(raw[1].hook_name).toBe('my-hook');
    });

    it('agent() appends assistant content and reasoning', () => {
      t.user('q');
      t.agent('thinking out loud', undefined, { reasoningContent: 'rationale' });
      const raw = t.getMessagesRaw();
      expect(raw[1].role).toBe('assistant');
      expect(raw[1].content).toBe('thinking out loud');
      expect(raw[1].reasoning_content).toBe('rationale');
    });

    it('agent() with toolCalls registers pending calls; tool() resolves them', () => {
      const tcs: ToolCall[] = [
        { id: 'c1', function: { name: 'bash', arguments: { command: 'ls' } } },
        { id: 'c2', function: { name: 'read_file', arguments: { path: 'a' } } }
      ] as unknown as ToolCall[];
      t.user('go');
      t.agent('', tcs);
      t.tool('bash', 'out1', 'c1');
      t.tool('read_file', 'out2', 'c2');
      const raw = t.getMessagesRaw();
      const toolMsgs = raw.filter((m) => m.role === 'tool');
      expect(toolMsgs).toHaveLength(2);
      expect(toolMsgs[0].tool_name).toBe('bash');
      expect(toolMsgs[0].tool_call_id).toBe('c1');
      expect(toolMsgs[1].tool_call_id).toBe('c2');
    });

    it('tool() resolves ids by function name when id omitted', () => {
      const tcs: ToolCall[] = [{ id: 'x1', function: { name: 'grep', arguments: {} } }] as unknown as ToolCall[];
      t.user('go');
      t.agent('', tcs);
      t.tool('grep', 'matches');
      const toolMsg = t.getMessagesRaw().find((m) => m.role === 'tool');
      expect(toolMsg?.tool_call_id).toBe('x1');
    });
  });

  describe('TP auto-fix (tool after non-assistant role)', () => {
    it('injects a synthetic assistant bridge when tool() follows user role', () => {
      // No agent() before tool() — tool_no_assistant gap. The tpFix layer
      // injects a synthetic assistant with tool_calls, then updateLastName
      // fixes the pending name so alignment resolves cleanly.
      t.user('go');
      t.tool('bash', 'out', 'sync-1');
      const raw = t.getMessagesRaw();
      const roles = raw.map((m) => m.role);
      // user, (bridge assistant), tool
      expect(roles).toEqual(['user', 'assistant', 'tool']);
      const bridge = raw[1];
      expect(bridge.tool_calls).toBeDefined();
      expect(bridge.tool_calls!.length).toBe(1);
    });
  });

  describe('double write / api-provider parity', () => {
    // The lite facade must emit the SAME journal as the lead facade for the
    // same producer sequence, on BOTH supported providers: every producer call
    // contributes exactly ONE piece, a computed on the live store equals the
    // count on the journal, and no fragment is journaled while also being
    // folded into a host.
    const parityScenarios: Array<[string, (x: TriologueLite) => void, string[]]> = [
      [
        'two consecutive queries + a note (the old combine hotspots)',
        (x) => {
          x.user('A');
          x.user('B');
          x.note('REMINDER', 'nudge');
        },
        ['new', 'new', 'new']
      ],
      [
        'tool call round-trip with a note between results',
        (x) => {
          const tcs: ToolCall[] = [
            { id: 'k1', function: { name: 'bash', arguments: {} } },
            { id: 'k2', function: { name: 'read_file', arguments: {} } }
          ] as unknown as ToolCall[];
          x.user('go');
          x.agent('', tcs);
          x.tool('bash', 'out1', 'k1');
          x.note('MAIL', 'from lead');
          x.tool('read_file', 'out2', 'k2');
        },
        // user, assistant, tool, tool, + the note REPLAYED after the ledger
        // drained (it was deferred, not merged and not lost)
        ['new', 'new', 'new', 'new', 'new']
      ]
    ];

    for (const provider of ['ollama', 'deepseek'] as const) {
      for (const [label, drive, expectedKinds] of parityScenarios) {
        it(`[${provider}] ${label}: one piece per producer call, journal == livelog`, () => {
          setProvider(provider);
          try {
            const probe = new TriologueLite({ tokenThreshold: 1000, onMessage });
            drive(probe);
            const kinds = onMessage.mock.calls.map((args: unknown[]) => (args[0] as Message & { kind?: string }).kind);
            expect(kinds).toEqual(expectedKinds);
            expect(kinds).not.toContain('merge');
            // Journal/livelog parity: the pieces are exactly the livelog.
            const pieces = onMessage.mock.calls.map((args: unknown[]) => (args[0] as Message).content);
            expect(pieces).toEqual(probe.getMessagesRaw().map((m) => m.content));
          } finally {
            setProvider('ollama');
          }
        });
      }
    }

    it('a note arriving while tool_calls are outstanding is deferred, not merged or lost', () => {
      const tcs: ToolCall[] = [{ id: 'z1', function: { name: 'bash', arguments: {} } }] as unknown as ToolCall[];
      t.user('go');
      t.agent('', tcs);
      t.note('MAIL', 'mid batch');
      // Nothing appended between the tool_calls and their answer.
      expect(t.getMessagesRaw().map((m) => m.role)).toEqual(['user', 'assistant']);
      t.tool('bash', 'out', 'z1');
      const raw = t.getMessagesRaw();
      expect(raw.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
      expect(raw[3].content).toBe('[MAIL] mid batch');
    });

    it('compact() drops a still-deferred submission (no orphan note in the new context)', async () => {
      const tcs: ToolCall[] = [{ id: 'd1', function: { name: 'bash', arguments: {} } }] as unknown as ToolCall[];
      t.user('go');
      t.agent('', tcs);
      t.note('MAIL', 'stale');
      await t.compact();
      t.agent('after compact');
      const contents = t.getMessagesRaw().map((m) => m.content);
      expect(contents.some((c) => c.includes('[MAIL] stale'))).toBe(false);
    });
  });

  describe('system prompt and populators', () => {
    it('getMessages() prepends system prompt then project context', () => {
      t.registerProjectContextPopulator(() => [
        { role: 'user', content: '## Platform' },
        { role: 'assistant', content: 'OK' }
      ]);
      t.rebuildProjectContext();
      t.setSystemPrompt('SYS');
      t.user('q');
      const all = t.getMessages();
      expect(all[0]).toEqual({ role: 'system', content: 'SYS' });
      expect(all[1].content).toBe('## Platform');
      expect(all[2].content).toBe('OK');
      expect(all[3].content).toBe('q');
      // The user query is the LAST message.
      expect(all[all.length - 1].content).toBe('q');
    });

    it('rebuildProjectContext() refreshes populator output', () => {
      let version = 1;
      t.registerProjectContextPopulator(() => [
        { role: 'user', content: `ctx-v${version}` },
        { role: 'assistant', content: 'OK' }
      ]);
      t.rebuildProjectContext();
      version = 2;
      t.rebuildProjectContext();
      const all = t.getMessages();
      expect(all.filter((m) => m.content === 'ctx-v2')).toHaveLength(1);
      expect(all.filter((m) => m.content === 'ctx-v1')).toHaveLength(0);
    });

    it('registerProjectContextPopulator() disposer removes the populator', () => {
      const dispose = t.registerProjectContextPopulator(() => [
        { role: 'user', content: 'ctx' },
        { role: 'assistant', content: 'OK' }
      ]);
      dispose();
      t.rebuildProjectContext();
      t.user('q');
      const all = t.getMessages();
      expect(all.filter((m) => m.content === 'ctx')).toHaveLength(0);
    });
  });

  describe('accessors', () => {
    it('getLastRole() returns the last valid role and null when empty', () => {
      expect(t.getLastRole()).toBeNull();
      t.user('a');
      expect(t.getLastRole()).toBe('user');
      t.agent('b');
      expect(t.getLastRole()).toBe('assistant');
    });

    it('getLastUserQuery() tracks the last real user query (not notes)', () => {
      t.user('real query');
      t.note('REMINDER', 'nudge');
      expect(t.getLastUserQuery()).toBe('real query');
    });

    it('getTokenCount/TokenThreshold reflect constructor options', () => {
      expect(t.getTokenThreshold()).toBe(1000);
      t.user('some content');
      expect(t.getTokenCount()).toBeGreaterThan(0);
      // A longer message yields a strictly larger token count than a short one.
      const shortCount = t.getTokenCount();
      t.user('x'.repeat(500));
      expect(t.getTokenCount()).toBeGreaterThan(shortCount);
    });
  });

  describe('needsCompact / compact', () => {
    it('needsCompact() is false under threshold and true over it', () => {
      expect(t.needsCompact()).toBe(false);
      // 1000-char content ≈ >1000 tokens by the estimator — over threshold.
      t.user('x'.repeat(5000));
      expect(t.needsCompact()).toBe(true);
    });

    it('compact() replaces the conversation with a summary + brief tool-call resume', async () => {
      t.user('fix the login bug');
      t.agent('done');
      // Force over threshold via a TOOL result (a tool result does NOT update
      // lastUserQuery — the summary embeds '**Previous user instruction:**',
      // and a huge user() query would be re-embedded into the post-compact
      // summary, legitimately keeping tokenCount above threshold).
      t.tool('bash', 'y'.repeat(5000), 'over-threshold-id');
      expect(t.needsCompact()).toBe(true);
      await t.compact();
      // Post-compact sequence is tiny (mocked summary + small lastUserQuery).
      expect(t.needsCompact()).toBe(false);
      const raw = t.getMessagesRaw();
      // 3-message resume shape: user(summary) + assistant(brief tool_call) + tool(brief result).
      expect(raw.length).toBe(3);
      expect(raw[0].role).toBe('user');
      expect(raw[1].role).toBe('assistant');
      expect(raw[1].tool_calls).toBeDefined();
      expect(raw[1].tool_calls!.length).toBe(1);
      expect((raw[1].tool_calls![0] as ToolCall).function.name).toBe('brief');
      expect(raw[2].role).toBe('tool');
      expect(raw[2].tool_name).toBe('brief');
      expect(raw[2].tool_call_id).toBe((raw[1].tool_calls![0] as ToolCall).id);
      // Transcript parity: the compact boundary is journaled as a bare
      // 'compact' boundary piece (the event name IS the kind — conflated,
      // no 'control' pseudo-kind, no event field), then the 3 summary
      // messages are emitted as 'new' pieces (the livelog and the
      // transcript change together — collation-parity).
      const kinds = onMessage.mock.calls.map((args: unknown[]) => (args[0] as Message & { kind?: string }).kind);
      expect(kinds.filter((k) => k === 'compact')).toHaveLength(1);
      // The boundary piece's kind is a journaled ControlEvent and it
      // carries NO role (it is not a message).
      const controlPiece = onMessage.mock.calls
        .map((args: unknown[]) => args[0] as Message & { kind?: string; event?: string })
        .find((m) => m.kind === 'compact');
      expect(controlPiece?.event).toBeUndefined();
      expect((controlPiece as unknown as { role?: string }).role).toBeUndefined();
      // The boundary piece is followed by exactly 3 'new' summary pieces.
      const controlIdx = kinds.indexOf('compact');
      expect(kinds.slice(controlIdx + 1)).toEqual(['new', 'new', 'new']);
    });

    it('compact() leaves lastRole === "tool" so the next agent() is a TP-valid tool→assistant transition (no duplicate_assistant fix)', async () => {
      // Regression guard for the compact→LLM TP parity boundary.
      // Root cause this locks in: a synthetic assistant after compact left
      // lastRole === 'assistant', so the next real agent() tripped the
      // duplicate_assistant TP auto-fixer — normal control flow depended on
      // structural-violation recovery. The fix returns a 3-message brief
      // tool-call round-trip ending in 'tool', so the next agent() is a
      // natural tool→assistant transition with no TP violation.
      t.user('fix the login bug');
      t.agent('done');
      t.tool('bash', 'y'.repeat(5000), 'over-threshold-id');
      expect(t.needsCompact()).toBe(true);
      await t.compact();

      // Post-compact last role is 'tool' (the brief tool result), NOT 'assistant'.
      expect(t.getLastRole()).toBe('tool');

      // The next agent() (the real LLM response) is a clean tool→assistant
      // transition: no duplicate_assistant TP recovery message is injected.
      const beforeLen = t.getMessagesRaw().length;
      t.agent('the real LLM response after compact');
      const afterLen = t.getMessagesRaw().length;
      // Exactly one message appended (the assistant) — no TP bridge injected.
      expect(afterLen - beforeLen).toBe(1);
      // Final shape is the 3-message resume + 1 real assistant = 4 messages.
      expect(t.getMessagesRaw().length).toBe(4);
      // No synthetic TP-recovery tool message (role:'tool' with tool_name
      // '__tp_recovery_unknown_tool__' or content starting '[TP_RECOVERY]')
      // was injected between the compact and the real assistant.
      const tpRecovery = t
        .getMessagesRaw()
        .find(
          (m) =>
            m.role === 'tool' &&
            (m.tool_name === '__tp_recovery_unknown_tool__' || (m.content ?? '').startsWith('[TP_RECOVERY]'))
        );
      expect(tpRecovery).toBeUndefined();
    });

    it('compact() rebuilds project context at the boundary', async () => {
      let version = 1;
      t.registerProjectContextPopulator(() => [
        { role: 'user', content: `env-v${version}` },
        { role: 'assistant', content: 'OK' }
      ]);
      t.rebuildProjectContext();
      version = 2;
      t.user('task');
      await t.compact();
      const all = t.getMessages();
      expect(all.filter((m) => m.content === 'env-v2').length).toBe(1);
      expect(all.filter((m) => m.content === 'env-v1').length).toBe(0);
    });
  });

  describe('JSONL persistence contract (restoration.ts compatibility)', () => {
    it('onMessage delivers per-piece records carrying exactly one appended message', () => {
      const tcs: ToolCall[] = [
        { id: 'p1', function: { name: 'bash', arguments: { command: 'ls' } } }
      ] as unknown as ToolCall[];
      t.user('go');
      t.agent('', tcs, { reasoningContent: 'why' });
      t.tool('bash', 'out', 'p1');
      t.note('MAIL', 'hello');

      // Per-piece contract: each onMessage call receives exactly ONE stamped
      // piece (msgs[0] of args). Simulate the worker's JSONL append of it.
      const pieces = onMessage.mock.calls.map((args: unknown[]) => args[0] as Message);
      for (const m of pieces) {
        const json = JSON.stringify(m);
        const parsed = JSON.parse(json) as Record<string, unknown>;
        // restoration.ts readTriologue whitelists these fields:
        expect(['user', 'assistant', 'tool']).toContain(parsed.role);
        expect(typeof parsed.content).toBe('string');
        if (parsed.tool_name !== undefined) expect(typeof parsed.tool_name).toBe('string');
        if (parsed.tool_call_id !== undefined) expect(typeof parsed.tool_call_id).toBe('string');
        if (parsed.reasoning_content !== undefined) expect(typeof parsed.reasoning_content).toBe('string');
        // Per-piece envelope keys are present on the piece copy only.
        expect(['new', 'merge', 'user']).toContain(parsed.kind);
      }
      // The tool message must carry tool_name + tool_call_id for orphan fixing.
      const toolMsg = pieces.find((m) => m.role === 'tool');
      expect(toolMsg?.tool_name).toBe('bash');
      expect(toolMsg?.tool_call_id).toBe('p1');
      // Genuine user inputs carry user_origin; notes and tool results do not.
      const userPieces = pieces.filter((m) => m.role === 'user' && (m as { user_origin?: true }).user_origin === true);
      expect(userPieces.length).toBeGreaterThanOrEqual(1);
      const notePiece = pieces.find(
        (m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[MAIL]')
      );
      expect((notePiece as unknown as { user_origin?: true }).user_origin).toBeUndefined();
      // Every piece in this normal flow is a message piece: role present,
      // and NO stray control pseudo-kind leaks into message records
      // (boundary pieces are only journaled at truncation sites — none here).
      for (const m of pieces) {
        expect((m as unknown as { event?: string }).event).toBeUndefined();
        expect(['new', 'merge', 'user', 'steer', 'clear', 'compact', 'rollback']).toContain(
          (m as unknown as { kind?: string }).kind
        );
      }
      // getTriologue reflects the live store at call time.
      const lastCall = onMessage.mock.calls[onMessage.mock.calls.length - 1] as unknown[];
      const getTriologue = lastCall[1] as () => Message[];
      expect(getTriologue().length).toBe(t.getMessagesRaw().length);
    });

    it('assistant tool_calls survive a JSONL round-trip shape check', () => {
      const tcs: ToolCall[] = [
        { id: 'q9', function: { name: 'edit_file', arguments: { path: 'x' } } }
      ] as unknown as ToolCall[];
      t.user('go');
      t.agent('doing', tcs);
      const assistantMsg = onMessage.mock.calls
        .map((args: unknown[]) => args[0] as Message)
        .find((m) => m.role === 'assistant');
      const roundTrip = JSON.parse(JSON.stringify(assistantMsg)) as Message;
      expect(roundTrip.tool_calls).toHaveLength(1);
      // Message.tool_calls is typed via Ollama's ToolCall (no `id`); the
      // runtime data does carry the id, so widen through unknown to read it.
      const tc = roundTrip.tool_calls![0] as unknown as ToolCall;
      expect(tc.id).toBe('q9');
      expect(tc.function.name).toBe('edit_file');
    });
  });

  describe('lead-only features are absent', () => {
    it('does not expose wrap-up rollback / hint-round / restoration / clear', () => {
      const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(t));
      for (const absent of [
        'beginWrapUp',
        'finishWrapUp',
        'commitWrapUp',
        'rollbackWrapUp',
        'hasActiveWrapUp',
        'getLastBrief',
        'rewindToLastBrief',
        'generateHintRound',
        'loadRestoration',
        'clear',
        'skipPendingTools'
      ]) {
        expect(proto).not.toContain(absent);
      }
    });
  });
});
