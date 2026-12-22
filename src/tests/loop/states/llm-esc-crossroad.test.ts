/**
 * llm-esc-crossroad.test.ts — handleLlm: ESC during crossroad processing.
 *
 * Code path under test (llm.ts:118-150):
 *   const isBriefOnly = rawToolCalls.length > 0
 *     && rawToolCalls.every(tc => tc.function.name === 'brief');
 *   if (tools.length > 0 && !isBriefOnly) {
 *     // Cooldown gate: if crossroadOccurred, skip detection, reset flag
 *     if (env.crossroadOccurred) {
 *       env.crossroadOccurred = false;
 *     } else {
 *       const crossroadResult = await ctx.core.escAware(
 *         async (abortController) => { return await handleCrossroad(...); },
 *         () => null,             // ESC cleanup returns null → transparent skip
 *       );
 *       if (agentIO.isNeglectedMode()) { stopSpinner(); return PROMPT; }
 *       if (crossroadResult) {
 *         ...apply crossroad...   // rawToolCalls = [] (discard ALL tool calls)
 *         ctx.core.increaseConfusionIndex(2);  // unconditional +2 (every fire)
 *         env.crossroadOccurred = true;        // arm cooldown
 *       } else { env.crossroadOccurred = false; }
 *     }
 *   } else { env.crossroadOccurred = false; }
 *
 * Note: a `brief`-ONLY tool-call set is exempted (isBriefOnly) — `brief` is
 * mid-thought narration, not a committed direction reversal. A NON-brief tool
 * call (bash, read_file, ...) alongside turning words IS committed and fires
 * crossroad, discarding ALL tool calls. Tests here use a non-brief `bash` call
 * so crossroad fires (the brief-only exemption does NOT apply).
 *
 * Strategy:
 *  - To simulate ESC DURING crossroad: the 2nd escAware call (crossroad) calls
 *    cleanup (returns null). But isNeglectedMode() must ALSO be true for the
 *    early-return branch to fire. We make the first escAware (retryChat) run
 *    normally, then the second (crossroad) trigger the ESC path AND set
 *    neglected mode.
 *  - To test the "no crossroad" reset branch: handleCrossroad returns null.
 *  - To test the "crossroad applied" branch: handleCrossroad returns a
 *    CrossroadResult and neglected mode stays false.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// --- Mocks (paths relative to this test file: src/tests/loop/states/) --------

vi.mock('../../../engine/chat-provider.js', () => ({
  retryChat: vi.fn(),
  getChatModel: vi.fn(() => 'test-model')
}));

// agentIO: starts in normal mode; tests flip neglected as needed via the mock
vi.mock('../../../loop/agent-io.js', () => {
  let neglected = false;
  return {
    agentIO: {
      isNeglectedMode: vi.fn(() => neglected),
      setNeglectedMode: vi.fn((v: boolean) => {
        neglected = v;
      })
    }
  };
});

vi.mock('../../../loop/esc-wrap-up.js', () => ({
  startWrapUp: vi.fn(),
  evaluateWrapUp: vi.fn(),
  clearWrapUp: vi.fn()
}));

// handleCrossroad is the unit under test's collaborator — mock it per-test
vi.mock('../../../loop/crossroad.js', () => ({
  handleCrossroad: vi.fn(),
  initCrossroad: vi.fn()
}));

vi.mock('../../../engine/chat-helpers.js', () => ({ stopSpinner: vi.fn() }));

vi.mock('../../../loop/prompts/lead.js', () => ({
  buildPlanModePrompt: vi.fn(() => 'plan-prompt'),
  buildNormalModePrompt: vi.fn(() => 'normal-prompt'),
  isInPlanMode: vi.fn(() => false)
}));

vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => [{ function: { name: 'bash' } }]) }
}));

vi.mock('../../../loop/triologue.js', () => {
  class TriologueStub {
    setSystemPrompt = vi.fn();
    getMessagesRaw = vi.fn(() => []);
    getLastRole = vi.fn(() => null);
    agent = vi.fn();
    tool = vi.fn();
    getMessages = vi.fn(() => []);
    needsCompact = vi.fn(() => false);
  }
  return { Triologue: TriologueStub };
});

// --- Imports after mocks -----------------------------------------------------
import { handleLlm } from '../../../loop/states/llm.js';
import { AgentState } from '../../../loop/state-machine.js';
import { agentIO } from '../../../loop/agent-io.js';
import { stopSpinner } from '../../../engine/chat-helpers.js';
import { handleCrossroad } from '../../../loop/crossroad.js';
import { retryChat } from '../../../engine/chat-provider.js';
import { Triologue } from '../../../loop/triologue.js';
import { createTurnVars, createChatData, createMockMachineEnv, createMockChatResponse } from '../esc-test-helpers.js';

describe('handleLlm — ESC during crossroad processing', () => {
  let triologue: Triologue;

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset the neglected-mode closure state (vi.clearAllMocks only clears
    // call history, not the captured `neglected` boolean).
    agentIO.setNeglectedMode(false);
    triologue = new Triologue();
  });

  it('should return STOP immediately when ESC fires during crossroad (neglected mode true)', async () => {
    const env = createMockMachineEnv({ triologue });
    // 1st escAware (retryChat): run normally
    // 2nd escAware (crossroad): call cleanup (returns null) AND set neglected=true
    let callCount = 0;
    env.ctx.core.escAware = vi.fn(async (operation: any, cleanup: any) => {
      callCount++;
      if (callCount === 1) {
        return await operation(new AbortController());
      }
      // crossroad escAware: simulate ESC → set neglected, call cleanup
      agentIO.setNeglectedMode(true);
      return cleanup(new AbortController());
    }) as never;

    const turn = createTurnVars();
    const chat = createChatData();

    vi.mocked(retryChat).mockResolvedValueOnce(createMockChatResponse({ content: 'some response' }) as never);

    const result = await handleLlm(env, turn, chat);

    // Neglection paths now return STOP; stop.ts handles startWrapUp +
    // stopSpinner + setNeglectedMode.
    expect(result).toBe(AgentState.STOP);
    // stopSpinner NOT called by llm.ts on this path (stop.ts handles it)
    expect(stopSpinner).not.toHaveBeenCalled();
    // crossroadResult is null (from cleanup), so assistantContent is unchanged
    expect(chat.assistantContent).toBe('some response');
    // crossroadContinuation must NOT be set (crossroad was skipped)
    expect(chat.crossroadContinuation).toBeUndefined();
  });

  it('should apply crossroad result (truncate + continuation, discard tools) when crossroad succeeds', async () => {
    const env = createMockMachineEnv({ triologue });
    // Both escAware calls run the operation normally (no ESC)
    env.ctx.core.escAware = vi.fn(async (operation: any) => {
      return await operation(new AbortController());
    }) as never;

    const turn = createTurnVars();
    const chat = createChatData();

    vi.mocked(retryChat).mockResolvedValueOnce(
      createMockChatResponse({
        content: 'original text',
        toolCalls: [{ id: 'c1', function: { name: 'bash', arguments: {} } } as never]
      }) as never
    );
    // handleCrossroad returns a fired outcome
    vi.mocked(handleCrossroad).mockResolvedValueOnce({
      fired: true,
      result: {
        truncated: 'original',
        cutpoint: 'However, ',
        original: 'something else entirely.',
        cutStart: 9,
        cutEnd: 18,
        continuation: 'Let me continue differently.',
        candidates: ['Let me continue differently.'],
        selectedIndex: 0
      }
    } as never);

    const result = await handleLlm(env, turn, chat);

    // No ESC → proceeds to HOOK
    expect(result).toBe(AgentState.HOOK);
    // assistantContent replaced with truncated prefix
    expect(chat.assistantContent).toBe('original');
    // continuation stored on pass
    expect(chat.crossroadContinuation).toBe('Let me continue differently.');
    // original tool calls discarded — LLM will regenerate them after crossroad
    expect(chat.rawToolCalls).toEqual([]);
    // crossroadOccurred flag set
    expect(env.crossroadOccurred).toBe(true);
  });

  it('arms the cooldown and charges confusion only when generation failed after paying the fork bill', async () => {
    const env = createMockMachineEnv({ triologue });
    env.ctx.core.escAware = vi.fn(async (operation: any) => {
      return await operation(new AbortController());
    }) as never;

    const turn = createTurnVars();
    const chat = createChatData();
    env.crossroadOccurred = false;

    vi.mocked(retryChat).mockResolvedValueOnce(createMockChatResponse({ content: 'plain response' }) as never);
    // Continuations were generated (up to ~7 forkChats + retry + selector) but
    // nothing usable came out — the bill was paid, so the pass is charged and
    // the cooldown armed: the next pass must not repeat the whole bill.
    vi.mocked(handleCrossroad).mockResolvedValueOnce({ fired: false, cause: 'generation_failed' } as never);

    const result = await handleLlm(env, turn, chat);

    expect(result).toBe(AgentState.HOOK);
    expect(env.crossroadOccurred).toBe(true);
    expect(env.ctx.core.increaseConfusionIndex).toHaveBeenCalledWith(2);
    // The reply itself is untouched — nothing was cut.
    expect(chat.assistantContent).toBe('plain response');
  });

  it('resets the cooldown and does not charge when the detector found no turn', async () => {
    const env = createMockMachineEnv({ triologue });
    env.ctx.core.escAware = vi.fn(async (operation: any) => {
      return await operation(new AbortController());
    }) as never;

    const turn = createTurnVars();
    const chat = createChatData();
    env.crossroadOccurred = false;

    vi.mocked(retryChat).mockResolvedValueOnce(createMockChatResponse({ content: 'plain response' }) as never);
    // The detector answered "no turn" — the healthy common case, zero forks.
    // Charging or arming here would suppress the NEXT pass's genuine
    // detection (the db5af9f9 overreach this fix removes).
    vi.mocked(handleCrossroad).mockResolvedValueOnce({ fired: false, cause: 'no_turn' } as never);

    const result = await handleLlm(env, turn, chat);

    expect(result).toBe(AgentState.HOOK);
    expect(env.crossroadOccurred).toBe(false);
    expect(env.ctx.core.increaseConfusionIndex).not.toHaveBeenCalled();
    expect(chat.assistantContent).toBe('plain response');
  });

  it('resets the cooldown, does not charge, and reports a refused cut', async () => {
    const env = createMockMachineEnv({ triologue });
    env.ctx.core.escAware = vi.fn(async (operation: any) => {
      return await operation(new AbortController());
    }) as never;

    const turn = createTurnVars();
    const chat = createChatData();
    env.crossroadOccurred = false;

    vi.mocked(retryChat).mockResolvedValueOnce(createMockChatResponse({ content: 'plain response' }) as never);
    // The detector DID flag a turn but the cut guards refused it — zero forks
    // (guards run before any fork). Reported (not silent), but not charged.
    vi.mocked(handleCrossroad).mockResolvedValueOnce({ fired: false, cause: 'cut_refused' } as never);

    const result = await handleLlm(env, turn, chat);

    expect(result).toBe(AgentState.HOOK);
    expect(env.crossroadOccurred).toBe(false);
    expect(env.ctx.core.increaseConfusionIndex).not.toHaveBeenCalled();
    expect(chat.assistantContent).toBe('plain response');
  });
});
