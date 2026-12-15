/**
 * collect-esc-hint.test.ts — handleCollect: ESC during hint generation.
 *
 * Code path under test (loop/hint-round.ts HintRound.run, invoked from collect.ts):
 *   const hint = await hintRound.run(env, turn);
 *     → if (confusion >= 10 && messageCount >= 6) {
 *         ctx.core.brief('info', 'loop', 'Generating hint...');
 *         const result = await ctx.core.escAware(
 *           async (abortController) => this.generate(abortController, ...),
 *           () => 'aborted',
 *         );
 *         ...
 *       }
 *
 * The hint round no longer routes through the Triologue facade
 * (Triologue.generateHintRound() is deleted). The feature is now the
 * HintRound enhancer in loop/hint-round.ts. This test therefore
 * mocks `loop/hint-round.js` so `hintRound.run` is the seam
 * that decides 'stop' / 'inject' / 'continue'. The hint round NEVER signals
 * compaction — there is no 'compact' outcome (compaction is owned by
 * token-based auto-compact and the hook-driven deferredCompact path).
 *
 * Strategy: Mock escAware to call cleanup (returns 'aborted') to simulate ESC,
 * and stub triologue.getMessagesRaw() to return enough messages (>= 6) plus
 * ctx.core.getConfusionIndex() to return >= 10 to enter the hint block.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// --- Mocks (paths relative to this test file: src/tests/loop/states/) --------

vi.mock('../../../loop/agent-io.js', () => {
  let neglected = false;
  return {
    agentIO: {
      isNeglectedMode: vi.fn(() => neglected),
      setNeglectedMode: vi.fn((v: boolean) => {
        neglected = v;
      }),
      log: vi.fn()
    }
  };
});

vi.mock('../../../loop/esc-wrap-up.js', () => ({
  evaluateWrapUp: vi.fn(),
  clearWrapUp: vi.fn()
}));

vi.mock('../../../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../config.js')>();
  return {
    ...actual,
    isVerbose: vi.fn(() => false)
  };
});

vi.mock('../../../context/shared/loader.js', async (importOriginal) => {
  // Spread the REAL loader so every member step 6 touches (getSkillKeywords,
  // getJargonKeywords, skills) stays defined; only the tool list is stubbed.
  // A partial mock here throws inside COLLECT, and the state silently falls
  // back to PROMPT instead of the LLM — which is what an inject-only hint stub
  // used to hide.
  const actual = await importOriginal<typeof import('../../../context/shared/loader.js')>();
  return {
    ...actual,
    loader: {
      ...actual.loader,
      getToolsForScope: vi.fn(() => [{ function: { name: 'bash' } }])
    }
  };
});

vi.mock('../../../context/worktree-store.js', () => ({
  listWorktrees: vi.fn(async () => [])
}));

// HintRound seam: hint-round.ts owns the WHOLE feature (gate + mechanism) as a
// stateless enhancer, so we mock `run` — it is the seam that decides
// 'stop' / 'inject' / 'continue'. The enhancer is installed on the env by the
// composition root, so the fake arrives by INJECTING a run mock into the
// env builder (`createMockMachineEnv({ hintRound })`) — no module mock needed.
const { hintRun } = vi.hoisted(() => ({ hintRun: vi.fn() }));
const hintRoundFake = { run: hintRun } as never;

// Triologue stub: configurable message count + the methods collect.ts touches.
vi.mock('../../../loop/triologue.js', () => {
  class TriologueStub {
    note = vi.fn();
    agent = vi.fn();
    tool = vi.fn();
    getMessagesRaw = vi.fn(() => []);
    getMessages = vi.fn(() => []);
    setSystemPrompt = vi.fn();
    compact = vi.fn(async () => {});
    getTokenCount = vi.fn(() => 100);
    getTokenThreshold = vi.fn(() => 50000);
    blankNotesByTopic = vi.fn(() => 0);
    evictNotesByTopic = vi.fn(() => ({ evicted: 0, blanked: 0 }));
    recomputeTokenCount = vi.fn();
    getLastRole = vi.fn(() => null);
  }
  return { Triologue: TriologueStub };
});

// --- Imports after mocks -----------------------------------------------------
import { handleCollect } from '../../../loop/states/collect.js';
import { AgentState } from '../../../loop/state-machine.js';
import { agentIO } from '../../../loop/agent-io.js';
import { Triologue } from '../../../loop/triologue.js';
import { createTurnVars, createChatData, createMockMachineEnv } from '../esc-test-helpers.js';
import { createMockContext } from '../../test-utils/mock-context.js';

describe('handleCollect — ESC during hint generation', () => {
  let triologue: Triologue;

  beforeEach(() => {
    vi.clearAllMocks();
    agentIO.setNeglectedMode(false);
    // Default: the hint round is a no-op that reports 'continue'. The
    // enhancer owns the gate AND the confusion reset, so this test only
    // asserts how handleCollect reacts to the returned HintOutcome.
    hintRun.mockReset();
    hintRun.mockResolvedValue({ kind: 'continue' } as never);
    triologue = new Triologue();
  });

  // Helper: enough messages (>= MIN_MESSAGES_FOR_HINT=6) + high confusion (>= 10)
  function makeMessages(n: number) {
    return Array.from({ length: n }, () => ({ role: 'user', content: 'x' }));
  }

  it('should return STOP for centralized wrap-up when ESC fires during hint gen', async () => {
    // Configure triologue to have enough messages to enter the hint block
    vi.mocked(triologue.getMessagesRaw).mockReturnValue(makeMessages(8));
    const ctx = createMockContext({
      core: { getConfusionIndex: vi.fn(() => 15) } as never
    });
    const env = createMockMachineEnv({ triologue, hintRound: hintRoundFake });
    env.ctx = ctx;
    // ESC during hint generation surfaces from the enhancer as 'stop'; the
    // handler's only contract is to translate that into AgentState.STOP.
    hintRun.mockResolvedValue({ kind: 'stop' } as never);

    const turn = createTurnVars();
    const chat = createChatData();

    const result = await handleCollect(env, turn, chat);

    // Neglection paths now return STOP; stop.ts handles startWrapUp +
    // setNeglectedMode. collect.ts no longer clears neglected mode itself.
    expect(result).toBe(AgentState.STOP);
  });

  it('should NOT reset confusion index when ESC aborts hint generation', async () => {
    vi.mocked(triologue.getMessagesRaw).mockReturnValue(makeMessages(8));
    const ctx = createMockContext({
      core: {
        getConfusionIndex: vi.fn(() => 15),
        resetConfusionIndex: vi.fn()
      } as never
    });
    const env = createMockMachineEnv({ triologue, hintRound: hintRoundFake });
    env.ctx = ctx;
    env.ctx.core.escAware = vi.fn(async (_operation: any, cleanup: any) => {
      return cleanup(new AbortController());
    }) as never;

    const turn = createTurnVars();
    const chat = createChatData();

    await handleCollect(env, turn, chat);

    // The 'aborted' branch returns BEFORE resetConfusionIndex — so it must
    // NOT be called (confusion preserved so hint regenerates next round).
    expect(ctx.core.resetConfusionIndex).not.toHaveBeenCalled();
  });

  it('should reset confusion index and return LLM when hint generation completes normally', async () => {
    vi.mocked(triologue.getMessagesRaw).mockReturnValue(makeMessages(8));
    const resetFn = vi.fn();
    const ctx = createMockContext({
      core: {
        getConfusionIndex: vi.fn(() => 12),
        resetConfusionIndex: resetFn,
        brief: vi.fn()
      } as never
    });
    const env = createMockMachineEnv({ triologue, hintRound: hintRoundFake });
    env.ctx = ctx;
    // escAware runs the operation normally (no ESC)
    env.ctx.core.escAware = vi.fn(async (operation: any) => {
      return await operation(new AbortController());
    }) as never;

    const turn = createTurnVars();
    const chat = createChatData();

    const result = await handleCollect(env, turn, chat);

    expect(result).toBe(AgentState.LLM);
    // The gate + the confusion reset now live INSIDE the enhancer, so this
    // handler test asserts only the wiring: the round ran once with the live
    // env + turn, and a 'continue' outcome lets the pass proceed to LLM.
    expect(hintRun).toHaveBeenCalledTimes(1);
    expect(hintRun).toHaveBeenCalledWith(env);
    expect(resetFn).not.toHaveBeenCalled();
  });

  it('should still run the enhancer (which owns the gate) when confusion is low', async () => {
    // OWNERSHIP: the confusion gate now lives INSIDE hintRound.run, so the
    // handler no longer short-circuits. What it must do is CALL the enhancer
    // exactly once and let its 'continue' verdict proceed to LLM.
    vi.mocked(triologue.getMessagesRaw).mockReturnValue(makeMessages(8));
    const ctx = createMockContext({
      core: { getConfusionIndex: vi.fn(() => 5) } as never // < 10
    });
    const env = createMockMachineEnv({ triologue, hintRound: hintRoundFake });
    env.ctx = ctx;

    const turn = createTurnVars();
    const chat = createChatData();

    const result = await handleCollect(env, turn, chat);

    expect(result).toBe(AgentState.LLM);
    // The gate is the singleton's job: it ran, and only the singleton decides
    // whether confusion is high enough to spend an LLM round.
    expect(hintRun).toHaveBeenCalledTimes(1);
    // The empty-list retirement rides this same pass: no todos, so the nudge
    // state changes and the last emitted reminder row is tombstoned with
    // keepNewest 0 — the only value that removes EVERY copy. With no
    // replacement written on the empty edge, a wrong argument would leave the
    // model reading a checklist naming deleted todos.
    expect(triologue.blankNotesByTopic).toHaveBeenCalledWith('todo', 0);
  });

  describe('hint-round failure (kind === "continue" after a failed analysis)', () => {
    // Helper to build an env wired for the failed branch: enough messages,
    // high confusion, and an enhancer that reports 'continue' WITHOUT an
    // injected note (exactly what a bounded malformed-output failure yields).
    function makeFailedEnv() {
      vi.mocked(triologue.getMessagesRaw).mockReturnValue(makeMessages(8));
      hintRun.mockResolvedValue({ kind: 'continue' } as never);
      const ctx = createMockContext({
        core: {
          getConfusionIndex: vi.fn(() => 12),
          resetConfusionIndex: vi.fn(),
          brief: vi.fn()
        } as never
      });
      const env = createMockMachineEnv({ triologue, hintRound: hintRoundFake });
      env.ctx = ctx;
      // escAware runs the operation normally (no ESC) → returns 'failed'
      env.ctx.core.escAware = vi.fn(async (operation: any) => {
        return await operation(new AbortController());
      }) as never;
      return env;
    }

    it('should NOT reset the confusion index when the hint round failed', async () => {
      const env = makeFailedEnv();
      const turn = createTurnVars();
      const chat = createChatData();

      await handleCollect(env, turn, chat);

      // BEFORE: 'failed' fell through to the success-path reset, clearing the
      // confusion signal and hiding that no hint was injected (a failed hint
      // was treated as a successful intervention).
      // AFTER: 'failed' returns WITHOUT resetting — the signal is preserved so
      // a later COLLECT retries the hint once output is well-formed.
      expect(env.ctx.core.resetConfusionIndex).not.toHaveBeenCalled();
    });

    it('should still continue the loop (return LLM) after a failed hint round', async () => {
      const env = makeFailedEnv();
      const turn = createTurnVars();
      const chat = createChatData();

      const result = await handleCollect(env, turn, chat);

      // A failed hint is not a stop/compact — the loop proceeds to LLM as usual.
      expect(result).toBe(AgentState.LLM);
    });
  });

  it('should inject URGENT note (not MAIL) when collecting mail in neglected mode', async () => {
    // Enter neglected mode + a pending mail.
    // Neglected mode PEEKS: the batch must stay unread so the next turn sees it
    // as new mail, and the note is a preview that says so.
    agentIO.setNeglectedMode(true);
    const peekMails = vi.fn(() => [{ from: 'dev1', title: 'hi', content: 'working on it' }]) as never;
    const collectMails = vi.fn(() => [{ from: 'dev1', title: 'hi', content: 'working on it' }]) as never;
    const ctx = createMockContext({ mail: { peekMails, collectMails } });
    const env = createMockMachineEnv({ triologue, hintRound: hintRoundFake });
    env.ctx = ctx;

    const turn = createTurnVars();
    const chat = createChatData();

    await handleCollect(env, turn, chat);

    // A note was injected with the 'URGENT' tag (neglected-mode ESC directive),
    // and the mail keeps its own separate 'MAIL' note (the concern split of #16
    // — welding them made mail wear [URGENT] and lose its sender/reply routing).
    const urgentCalls = vi.mocked(triologue.note).mock.calls.filter((c) => c[0] === 'URGENT');
    expect(urgentCalls.length).toBeGreaterThanOrEqual(1);
    const mailCalls = vi.mocked(triologue.note).mock.calls.filter((c) => c[0] === 'MAIL');
    expect(mailCalls).toHaveLength(1);
    // The preview names the mail as still unread, and nothing was consumed.
    expect(String(mailCalls[0][1])).toContain('STILL UNREAD');
    expect(collectMails).not.toHaveBeenCalled();
    expect(peekMails).toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // the landing contract: COLLECT is the only place that posts the [HINT] note
  // ---------------------------------------------------------------------------

  it('posts an injected hint as a HINT note and proceeds to LLM', async () => {
    // The landing contract under test is the note itself. The focus write is
    // covered on its own in collect-hint-focus.test.ts: carrying a `focusOn`
    // here makes step 6 run for the first time, and its throttle state belongs
    // to that singleton rather than to this contract.
    hintRun.mockResolvedValue({
      kind: 'inject',
      note: '**Blocker:** stuck on the parser'
    } as never);
    const env = createMockMachineEnv({ triologue, hintRound: hintRoundFake });
    const turn = createTurnVars();
    const chat = createChatData();

    const result = await handleCollect(env, turn, chat);

    // The enhancer reports the text; the STATE MACHINE writes it. Both the
    // category and the body matter: collect-skill matches prior hints by the
    // '[hint]' prefix, so a renamed category would silently kill that dedup.
    expect(vi.mocked(triologue.note)).toHaveBeenCalledWith('HINT', '**Blocker:** stuck on the parser');
    // COLLECT is the only writer of `turn.lastHintFocus`, and it is the sole
    // input the skill suggester's composite text takes from the hint. That
    // write is pinned in collect-hint-focus.test.ts, which owns step 6's
    // throttle state; asserting it twice would couple this note-landing
    // contract to a singleton it does not drive.
    // Exactly once: a duplicate post would double the hint in the transcript.
    const hintPosts = vi
      .mocked(triologue.note)
      .mock.calls.filter((c) => c[0] === 'HINT');
    expect(hintPosts).toHaveLength(1);
    expect(result).toBe(AgentState.LLM);
  });

  it('does not touch the triologue when the round reports no hint', async () => {
    const env = createMockMachineEnv({ triologue, hintRound: hintRoundFake });
    const turn = createTurnVars();
    const chat = createChatData();

    await handleCollect(env, turn, chat);

    const hintCalls = vi.mocked(triologue.note).mock.calls.filter((c) => c[0] === 'HINT');
    expect(hintCalls).toHaveLength(0);
  });

  it('never runs the hint round in a child process (children mail the lead)', async () => {
    const env = createMockMachineEnv({ triologue, scope: 'child', hintRound: hintRoundFake });
    env.ctx = createMockContext({
      core: { getConfusionIndex: vi.fn(() => 30), brief: vi.fn() } as never
    });
    const turn = createTurnVars();
    const chat = createChatData();

    await handleCollect(env, turn, chat);

    // The scope gate lives at the call site since the enhancer became
    // stateless — this assertion is what keeps it there.
    expect(hintRun).not.toHaveBeenCalled();
  });
});
