/**
 * hook-plan-scope.test.ts — plan-mode scope reflection at the HOOK boundary.
 *
 * The reflection is produced in the HOOK stage (states/hook.ts
 * handlePlanScopeBrief) and registered as the brief's own tool result:
 *
 *   tool('brief', "OK. When thinking on the larger scope, …", callId)
 *
 * Why HOOK: this is the first point in the turn where the brief call exists in a
 * FORKABLE history — the assistant message carrying it is not registered yet, so
 * the prefix ends on a complete round-trip. (In the TOOL stage the assistant call
 * is already stored while its result is not, and a fork there would send
 * `assistant(tool_calls) → user`, which strict providers reject.)
 *
 * Contract pinned here:
 *   1. NORMAL mode → no fork, no registration: the turn proceeds to TOOL and the
 *      brief executes exactly as before;
 *   2. PLAN mode   → one fork; the turn is registered in HOOK (assistant + tool
 *      result) and COLLECT is returned, so the brief tool never runs;
 *   3. the result keeps the "OK." prefix, so it still reads as the brief's own
 *      success line and the reflection rides as that brief's note;
 *   4. failure / ESC / empty output → fall through to the normal turn (a
 *      reflection never fails a brief).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// vi.mock factories are hoisted, so shared mocks must come from vi.hoisted.
const { forkChat } = vi.hoisted(() => ({ forkChat: vi.fn(async () => '') }));

vi.mock('../../../engine/chat-provider.js', () => ({ forkChat }));

// The spinner is a REAL module-global animation (an 80ms interval writing
// "\r<frame>" plus cursor-hide/show escapes to stdout) and hook.ts now owns a
// start/stop pair around the reflection fork. Unmocked, every test below would
// paint raw ANSI into the vitest stdout AND leak a live interval when the fork
// rejects (the pair's `finally` still runs, but the assertion order matters
// only if we can observe the calls at all). Mocking it pins the ownership
// contract: the wait indicator belongs to the CALLER.
vi.mock('../../../engine/chat-helpers.js', () => ({
  startSpinner: vi.fn(),
  stopSpinner: vi.fn()
}));

vi.mock('../../../loop/agent-io.js', () => {
  let neglected = false;
  return {
    agentIO: {
      isNeglectedMode: vi.fn(() => neglected),
      setNeglectedMode: vi.fn((v: boolean) => {
        neglected = v;
      }),
      log: vi.fn(),
      brief: vi.fn(),
      verbose: vi.fn(),
      warn: vi.fn()
    }
  };
});

vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => [{ function: { name: 'read_file' } }]) }
}));

vi.mock('../../../hook/hook-preprocessor.js', () => ({
  augmentToolCalls: vi.fn((calls: unknown[]) => calls)
}));

vi.mock('../../../mindmap/patch.js', () => ({ applyPatchAction: vi.fn(() => true) }));
vi.mock('../../../mindmap/patch-jsonl.js', () => ({
  appendPatch: vi.fn(),
  getPatchPath: vi.fn(() => '/tmp/.mycc/mindmap-patch.jsonl')
}));

import { handleHook } from '../../../loop/states/hook.js';
import { AgentState } from '../../../loop/state-machine.js';
import { agentIO } from '../../../loop/agent-io.js';
import { startSpinner, stopSpinner } from '../../../engine/chat-helpers.js';
import { Triologue } from '../../../loop/triologue.js';
import { PLAN_SCOPE_HEADING } from '../../../loop/triologue/recap-note.js';
import {
  createTurnVars,
  createChatData,
  createMockMachineEnv,
  createMockAugmentedToolCall,
  createMockHookResult
} from '../esc-test-helpers.js';

const REFLECTION = 'The plan assumes parser.ts exposes a token stream; decide that interface before the CLI work.';

function makeEnv(mode: 'plan' | 'normal') {
  const triologue = new Triologue();
  const env = createMockMachineEnv({ triologue });
  env.ctx.core.getMode = vi.fn(() => mode) as never;
  env.ctx.core.escAware = (async (fn: (ac: AbortController) => Promise<unknown>) => fn(new AbortController())) as never;
  const briefCall = createMockAugmentedToolCall('brief', { message: 'recon done', confidence: 7 });
  env.hookExecutor.processToolCalls = vi.fn(async () => createMockHookResult({ calls: [briefCall] })) as never;
  const chat = createChatData({ rawToolCalls: [briefCall], assistantContent: 'briefing' });
  return { env, triologue, briefCall, chat };
}

describe('HOOK-stage plan-mode scope reflection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    forkChat.mockResolvedValue(REFLECTION);
    vi.mocked(agentIO.isNeglectedMode).mockReturnValue(false);
  });

  it('NORMAL mode: no fork, and the brief is left for the TOOL stage', async () => {
    const { env, triologue, chat } = makeEnv('normal');
    const result = await handleHook(env, createTurnVars(), chat);
    expect(result).toBe(AgentState.TOOL);
    expect(forkChat).not.toHaveBeenCalled();
    // The normal turn registration happens later (step 6) — nothing is answered
    // here, and no brief RESULT was written by us.
    expect(triologue.getMessages().some((m) => m.role === 'tool')).toBe(false);
  });

  it('PLAN mode: registers the brief round-trip with the reflection and returns COLLECT', async () => {
    const { env, triologue, briefCall, chat } = makeEnv('plan');
    const result = await handleHook(env, createTurnVars(), chat);

    expect(result).toBe(AgentState.COLLECT);
    expect(forkChat).toHaveBeenCalledTimes(1);
    const msgs = triologue.getMessages();
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('assistant');
    expect(msgs[1].role).toBe('tool');
    expect(msgs[1].tool_call_id).toBe(briefCall.id);
    expect(msgs[1].content).toContain(`OK. ${PLAN_SCOPE_HEADING}`);
    expect(msgs[1].content).toContain('parser.ts');
  });

  it('PLAN mode: the brief BODY still reaches the user, as its own [brief] line', async () => {
    const { env, chat } = makeEnv('plan');
    await handleHook(env, createTurnVars(), chat);

    // The `brief` tool never runs on this path, so the hook must print the
    // user's text itself — otherwise the agent's status update is invisible
    // exactly while it is planning. Same label and detail shape as brief.ts.
    const brief = vi.mocked(env.ctx.core.brief);
    const call = brief.mock.calls.find((c) => c[1] === 'brief');
    expect(call).toBeDefined();
    expect(call![2]).toBe('recon done');
    expect(call![3]).toBe('confidence: 70%');
  });

  it('PLAN mode: the reflection fork is PAINTED — the caller owns the spinner pair', async () => {
    const { env, chat } = makeEnv('plan');
    await handleHook(env, createTurnVars(), chat);

    // forkChat is permanently noSpinner and retryChat's own spinner died in the
    // provider's finally before HOOK, so without this pair the terminal shows
    // NOTHING for the whole reflection. Assert the order: start → fork → stop.
    expect(startSpinner).toHaveBeenCalledTimes(1);
    expect(stopSpinner).toHaveBeenCalledTimes(1);
    const startedAt = vi.mocked(startSpinner).mock.invocationCallOrder[0];
    const forkedAt = vi.mocked(forkChat).mock.invocationCallOrder[0];
    const stoppedAt = vi.mocked(stopSpinner).mock.invocationCallOrder[0];
    expect(startedAt).toBeLessThan(forkedAt);
    expect(forkedAt).toBeLessThan(stoppedAt);
  });

  it('PLAN mode: the spinner is stopped even when the fork fails (no leaked line)', async () => {
    forkChat.mockRejectedValue(new Error('provider down'));
    const { env, chat } = makeEnv('plan');
    await handleHook(env, createTurnVars(), chat);

    // `finally`, not a success-path stop: a leaked spinner leaves the cursor
    // hidden and the terminal spinning into the next state.
    expect(startSpinner).toHaveBeenCalledTimes(1);
    expect(stopSpinner).toHaveBeenCalledTimes(1);
  });

  it('PLAN mode: the assistant PROSE is printed too, before the brief line', async () => {
    const { env, chat } = makeEnv('plan');
    await handleHook(env, createTurnVars(), chat);

    // This path answers the turn itself, so the normal step-6 print never runs.
    // Without an explicit call the model's explanation of WHY it is briefing
    // was registered into the triologue and then never shown to the user.
    const brief = vi.mocked(env.ctx.core.brief);
    const prose = brief.mock.calls.find((c) => c[1] === 'assistant');
    expect(prose).toBeDefined();
    expect(prose![2]).toBe('briefing');

    // Ordering: prose → brief → plan-scope, the same order every other path uses.
    const labels = brief.mock.calls
      .map((c) => c[1])
      .filter((l) => l === 'assistant' || l === 'brief' || l === 'plan-scope');
    expect(labels).toEqual(['assistant', 'brief', 'plan-scope']);
  });

  it('PLAN mode: a failing fork still prints the prose — exactly once', async () => {
    forkChat.mockRejectedValue(new Error('provider down'));
    const { env, chat } = makeEnv('plan');
    await handleHook(env, createTurnVars(), chat);

    // Falls through to the normal turn, which prints the prose at step 6 — so
    // this path must NOT print it here as well. One print, not zero, not two:
    // zero was the pre-fix behaviour on the ANSWERED path, and duplicating it
    // here would be the mirror-image bug.
    const brief = vi.mocked(env.ctx.core.brief);
    expect(brief.mock.calls.filter((c) => c[1] === 'assistant')).toHaveLength(1);
  });

  it('PLAN mode: the fork runs on the tight retry budget, not the loop defaults', async () => {
    const { env, chat } = makeEnv('plan');
    await handleHook(env, createTurnVars(), chat);

    // The reflection is an enhancement attached to a brief; the brief's work
    // waits behind it. The loop defaults (20s first token escalating to a 120s
    // response cap, 3 retries) would blank the terminal for ~4 min on a hung
    // endpoint, against a note that is dropped on failure anyway.
    const cfg = (vi.mocked(forkChat).mock.calls[0] as unknown[])[5] as Record<string, number>;
    expect(cfg).toBeDefined();
    expect(cfg.firstTokenTimeoutMs).toBeLessThanOrEqual(10_000);
    expect(cfg.responseTimeoutMs).toBeLessThanOrEqual(30_000);
    expect(cfg.maxRetries).toBeLessThanOrEqual(1);
  });

  it('PLAN mode: the reflection is a SEPARATE plan-scope block, not a note on the brief', async () => {
    const { env, chat } = makeEnv('plan');
    await handleHook(env, createTurnVars(), chat);

    const brief = vi.mocked(env.ctx.core.brief);
    const scope = brief.mock.calls.find((c) => c[1] === 'plan-scope');
    expect(scope).toBeDefined();
    // The block carries the reflection text itself — never the old fixed
    // placeholder line, which told the user nothing.
    expect(scope![2]).toContain('parser.ts');
    expect(scope![2]).not.toBe('Plan-mode scope reflection attached to this brief.');
    expect(scope![2]).not.toContain(`OK. ${PLAN_SCOPE_HEADING}`);
  });

  it('PLAN mode: the fork sees a LEGAL prefix (no unanswered tool_calls)', async () => {
    const { env, triologue, chat } = makeEnv('plan');
    triologue.user('earlier work');
    await handleHook(env, createTurnVars(), chat);

    const passed = (vi.mocked(forkChat).mock.calls[0] as unknown[])[0] as Array<{ role: string; tool_calls?: unknown }>;
    const last = passed.at(-1)!;
    // The turn's own assistant(tool_calls) must NOT be in the prefix yet.
    expect(last.role).toBe('user');
    expect(passed.some((m) => m.tool_calls && m.role === 'assistant')).toBe(false);
  });

  it('PLAN mode: an empty fork falls through to the normal turn', async () => {
    forkChat.mockResolvedValue('   ');
    const { env, triologue, chat } = makeEnv('plan');
    expect(await handleHook(env, createTurnVars(), chat)).toBe(AgentState.TOOL);
    expect(triologue.getMessages().some((m) => m.role === 'tool')).toBe(false);
  });

  it('PLAN mode: a brief batched with real work leaves the WHOLE batch to the TOOL stage', async () => {
    // A plan-mode round of read_file + grep + brief must still read and grep.
    // HOOK-owned registration ends the round, so taking over a mixed batch
    // would answer the real calls with "Skipped" placeholders and throw the
    // work away; the reflection is skipped for this turn instead.
    const { env, triologue, chat } = makeEnv('plan');
    const briefCall = chat.rawToolCalls[0];
    const readCall = createMockAugmentedToolCall('read_file', { path: 'src/a.ts' }, 'call-read');
    const batch = [readCall, briefCall];
    env.hookExecutor.processToolCalls = vi.fn(async () => createMockHookResult({ calls: batch })) as never;
    chat.rawToolCalls = batch;

    expect(await handleHook(env, createTurnVars(), chat)).toBe(AgentState.TOOL);
    // No fork spent on a turn whose result would be discarded.
    expect(forkChat).not.toHaveBeenCalled();
    // Nothing is answered here — the TOOL stage executes the batch. HOOK only
    // registers the turn (assistant + its calls), exactly as the normal path.
    expect(triologue.getMessages().map((m) => m.role)).toEqual(['assistant']);
    expect(triologue.getMessages()[0].tool_calls?.map((c) => (c as unknown as { id?: string }).id)).toEqual([
      (readCall as unknown as { id?: string }).id,
      (briefCall as unknown as { id?: string }).id
    ]);
  });

  it('PLAN mode: a failing fork falls through — a reflection never fails a brief', async () => {
    forkChat.mockRejectedValue(new Error('provider down'));
    const { env, triologue, chat } = makeEnv('plan');
    expect(await handleHook(env, createTurnVars(), chat)).toBe(AgentState.TOOL);
    expect(triologue.getMessages().some((m) => m.role === 'tool')).toBe(false);
  });

  it('PLAN mode: ESC does not spend a fork', async () => {
    vi.mocked(agentIO.isNeglectedMode).mockReturnValue(true);
    const { env, chat } = makeEnv('plan');
    await handleHook(env, createTurnVars(), chat);
    expect(forkChat).not.toHaveBeenCalled();
  });
});
