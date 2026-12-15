/**
 * stop-team-event-poll.test.ts — handleStop normal-mode (non-neglected) branch.
 *
 * STOP delegates the teammate wait to the unified `ctx.team.awaitTeammates`
 * primitive, which polls teammate status + mailbox + steering + ESC + a
 * max-wait safety valve every 1s and returns a typed `TeammateWaitReason`.
 *
 * The wait is MODE-AWARE (see stop.ts):
 *   - INTERACTIVE (auto off): STOP runs a BOUNDED wait
 *     (`reasons: ['all done','failed','holding','mail','steering','esc','timeout']`,
 *      `timeoutMs: 60_000`) and routes:
 *        · 'mail' / 'steering'           → COLLECT (a teammate needs the lead
 *          to act; this is STOP's whole job)
 *        · 'failed'                      → PROMPT (a crashed teammate must not
 *          pin the loop in STOP→COLLECT; its status is sticky until dismissed)
 *        · 'holding'                      → PROMPT (the lead cannot answer a
 *          teammate's question — the question's answer surfaces are the
 *          terminal Stage-B card and the webui dock, both at PROMPT. Routing
 *          COLLECT here spun STOP→COLLECT→LLM→STOP forever because
 *          handlePendingQuestions() drains pre-answered entries only.)
 *          Exception: pending mail → COLLECT first (see the switch in stop.ts).
 *        · 'timeout'                       → PROMPT + report
 *        · 'esc' / 'all done'              → PROMPT
 *   - AUTO (auto on): STOP SKIPS the wait entirely and returns PROMPT. PROMPT
 *     then redirects to AWAIT, which owns the unbounded teammate-event wait.
 *     Skipping here is what prevents a still-working teammate's periodic mail
 *     (~30s heartbeats) from driving an infinite STOP→COLLECT→LLM→STOP cycle
 *     that never reaches PROMPT (the "停止 / WebUI frozen" bug).
 *
 * The user interrupt (ESC / 停止) IS in `reasons`: awaitTeammates reports it
 * through `accepts('esc') && isNeglectedMode()`, so an omitted entry silently
 * disables it. These tests assert STOP's routing table, the reasons argument it
 * passes in interactive mode, and that auto mode short-circuits the wait.
 *
 * The "shows letter-box BEFORE wait" and "idle at entry" cases verify STOP's
 * pre-wait behavior (presentResult + the working-teammate notice).
 *
 * Sibling: stop-esc.test.ts covers the neglection branch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// --- Mocks (paths relative to this test file: src/tests/loop/states/) --------

// agentIO: normal mode (NOT neglected) for all tests here.
vi.mock('../../../loop/agent-io.js', () => ({
  agentIO: {
    isNeglectedMode: vi.fn(() => false),
    setNeglectedMode: vi.fn(),
    log: vi.fn(),
    flushOutput: vi.fn()
  }
}));

vi.mock('../../../loop/state-machine.js', () => ({
  AgentState: {
    PROMPT: 'prompt',
    COLLECT: 'collect',
    LLM: 'llm',
    HOOK: 'hook',
    TOOL: 'tool',
    STOP: 'stop',
    AWAIT: 'await'
  },
  presentResult: vi.fn()
}));

vi.mock('../../../loop/esc-wrap-up.js', () => ({
  startWrapUp: vi.fn(),
  evaluateWrapUp: vi.fn(),
  clearWrapUp: vi.fn(),
  setWrapUpReporter: vi.fn()
}));

vi.mock('../../../context/shared/loader.js', () => ({
  loader: { getToolsForScope: vi.fn(() => [{ function: { name: 'bash' } }]) }
}));

vi.mock('../../../engine/chat-helpers.js', () => ({
  stopSpinner: vi.fn()
}));

vi.mock('../../../loop/triologue.js', async () => (await import('./stop-test-helpers.js')).triologueStubModule());

// serve-registry is no longer imported by stop.ts (the steering check moved
// into awaitTeammates). The mock remains harmless but is not exercised here;
// the hub keeps pushSteer/resolveSteering only, with no getSteeringNotes or
// drainSteering facade to stub.
vi.mock('../../../serve/serve-registry.js', () => ({
  getServeHub: vi.fn(() => ({
    isRunning: vi.fn(() => false)
  }))
}));

vi.mock('../../../loop/exit-auto.js', () => ({
  exitAutoMode: vi.fn(() => true)
}));

// --- Imports after mocks -----------------------------------------------------
import { handleStop } from '../../../loop/states/stop.js';
import { AgentState, presentResult } from '../../../loop/state-machine.js';
import { Triologue } from '../../../loop/triologue.js';
import { autoState } from '../../../loop/auto-state.js';
import { agentIO } from '../../../loop/agent-io.js';
import { createTurnVars, createChatData, createMockMachineEnv } from '../esc-test-helpers.js';
import { SteeringManager } from '../../../loop/steering-manager.js';
import { triologueStubModule } from './stop-test-helpers.js';
import { createMockContext } from '../../test-utils/mock-context.js';

describe('handleStop — normal-mode teammate wait via awaitTeammates', () => {
  let triologue: Triologue;

  beforeEach(() => {
    vi.clearAllMocks();
    triologue = new Triologue();
    // All tests here run in INTERACTIVE mode unless they opt into auto.
    autoState.setAuto(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    // autoState is the real singleton (auto-state.js is not mocked) — reset it
    // so a test that turns auto on cannot leak into the next.
    autoState.setAuto(false);
  });

  // ── letter-box ordering ──

  it('shows the letter-box (presentResult) BEFORE the wait begins', async () => {
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => []) as never,
        awaitTeammates: vi.fn(async () => 'all done' as const) as never
      }
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    expect(result).toBe(AgentState.PROMPT);
    expect(presentResult).toHaveBeenCalledTimes(1);
    expect(presentResult).toHaveBeenCalledWith(triologue);
  });

  // ── interactive-mode reasons contract ──

  it('passes the full teammate-event reasons and a short timeout (bounded interactive wait)', async () => {
    const awaitTeammates = vi.fn<(opts?: { reasons?: string[]; timeoutMs?: number }) => Promise<'all done'>>(
      async () => 'all done' as const
    );
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'working' }]) as never,
        awaitTeammates: awaitTeammates as never
      }
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    await handleStop(env, createTurnVars(), createChatData());

    expect(awaitTeammates).toHaveBeenCalledTimes(1);
    const opts = awaitTeammates.mock.calls[0][0]!;
    // The teammate-event set is accepted so the lead wakes promptly on mail
    // and on a CRASH ('failed' — a dead teammate is not "all done"). 'esc'
    // must be accepted too: team.ts only reports it under accepts('esc'), so
    // dropping it would make the interrupt wait out the whole 60s bound.
    expect(opts.reasons).toEqual(['all done', 'failed', 'holding', 'mail', 'steering', 'esc', 'timeout']);
    // The bound (not the reasons list) keeps the prompt from being deferred
    // indefinitely.
    expect(opts.timeoutMs).toBe(60_000);
  });

  // ── REGRESSION: teammate mail wakes STOP → COLLECT ──

  it('wakes on teammate mail and routes to COLLECT (lead must respond to teammates)', async () => {
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'working' }]) as never,
        awaitTeammates: vi.fn(async () => 'mail' as const) as never
      }
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    expect(result).toBe(AgentState.COLLECT);
  });

  it('wakes on a teammate question (holding) and hands the turn back to PROMPT', async () => {
    // The lead cannot answer a teammate's question, so continuing the turn is
    // pure spin (handlePendingQuestions only drains pre-answered entries).
    // PROMPT is where the question is projected (Stage-B card / webui dock).
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'holding' }]) as never,
        awaitTeammates: vi.fn(async () => 'holding' as const) as never
      },
      mail: { hasNewMails: vi.fn(() => false) } as never
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    expect(result).toBe(AgentState.PROMPT);
    // The turn ENDED, so the boundary helper ran.
    expect(env.sequence.markPromptBoundary).toHaveBeenCalledTimes(1);
  });

  it('routes holding → COLLECT only when mail is also pending', async () => {
    // awaitTeammates reports 'holding' before 'mail', so without this tie-break
    // a teammate's result would sit unread behind the prompt.
    const awaitTeammates = vi.fn(async () => 'holding' as const);
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'holding' }]) as never,
        awaitTeammates: awaitTeammates as never
      },
      mail: { hasNewMails: vi.fn(() => true) } as never
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    expect(result).toBe(AgentState.COLLECT);
    expect(env.sequence.markPromptBoundary).not.toHaveBeenCalled();
  });

  it('wakes on steering and routes to COLLECT', async () => {
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'working' }]) as never,
        awaitTeammates: vi.fn(async () => 'steering' as const) as never
      }
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());
    expect(result).toBe(AgentState.COLLECT);
  });

  it('routes holding → COLLECT when a steering note is queued behind the hold', async () => {
    // A steer arriving while a teammate holds must not sit behind the prompt:
    // COLLECT drains it, then the next STOP sees 'holding' alone and gives the
    // turn back, so the extra round is bounded at one.
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'holding' }]) as never,
        awaitTeammates: vi.fn(async () => 'holding' as const) as never
      },
      mail: { hasNewMails: vi.fn(() => false) } as never
    });
    const steering = new SteeringManager();
    steering.addNote('steer while holding');
    const env = createMockMachineEnv({ triologue, steering });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    expect(result).toBe(AgentState.COLLECT);
    expect(env.sequence.markPromptBoundary).not.toHaveBeenCalled();
  });

  // ── reason routing: all done → PROMPT ──

  it('returns PROMPT when awaitTeammates reports all done', async () => {
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [
          { name: 'dev1', status: 'idle' },
          { name: 'dev2', status: 'shutdown' }
        ]) as never,
        awaitTeammates: vi.fn(async () => 'all done' as const) as never
      }
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    expect(result).toBe(AgentState.PROMPT);
  });

  // ── REGRESSION: esc → PROMPT (interactive), neglected mode cleared ──

  it('returns PROMPT on esc and clears neglected mode (停止 reaches the prompt)', async () => {
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'working' }]) as never,
        awaitTeammates: vi.fn(async () => 'esc' as const) as never
      }
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    expect(result).toBe(AgentState.PROMPT);
    expect(agentIO.setNeglectedMode).toHaveBeenCalledWith(false);
  });

  // ── REGRESSION: auto mode skips the wait entirely (no STOP→COLLECT cycle) ──

  it('in AUTO mode skips the teammate wait and returns PROMPT (AWAIT owns the event wait)', async () => {
    autoState.setAuto(true);

    const awaitTeammates = vi.fn(async () => 'mail' as const);
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'working' }]) as never,
        awaitTeammates: awaitTeammates as never
      }
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    // PROMPT (which redirects to AWAIT in auto mode) — NOT COLLECT. The wait
    // was never entered, so a still-working teammate's periodic mail can never
    // drive a STOP→COLLECT tight cycle.
    expect(result).toBe(AgentState.PROMPT);
    expect(awaitTeammates).not.toHaveBeenCalled();
  });

  // ── reason routing: timeout → COLLECT + SYSTEM timeout note ──

  it('routes timeout → COLLECT and writes a SYSTEM timeout note', async () => {
    const ctx = createMockContext({
      team: {
        listTeammates: vi.fn(() => [{ name: 'dev1', status: 'working' }]) as never,
        printTeam: vi.fn(() => 'Team:\n  dev1 (coder): working') as never,
        awaitTeammates: vi.fn(async () => 'timeout' as const) as never
      }
    });
    const env = createMockMachineEnv({ triologue });
    env.ctx = ctx;

    const result = await handleStop(env, createTurnVars(), createChatData());

    expect(result).toBe(AgentState.PROMPT);
    // The timeout is reported once, as a warning, and the turn ENDS. Returning
    // COLLECT here re-ran STOP→await(60s)→COLLECT forever — the "prompt never
    // reached" bug the 60s bound exists to prevent.
    expect(ctx.core.brief).toHaveBeenCalledWith(
      'warn',
      'stop',
      expect.stringContaining('Still waiting on teammates after 60s')
    );
  });

  // ── turn-boundary wiring (STOP→PROMPT fires it, STOP→COLLECT does not) ──
  //
  // markTurnBoundary() = markPromptBoundary() + resetTurn() + incrementTotalTurns().
  // It must fire ONLY on STOP→PROMPT (a turn ended) and NEVER on STOP→COLLECT
  // (a teammate event / timeout is a turn CONTINUATION, not a new turn). The
  // AUTO-mode early return also ends the turn, so it fires there too.
  describe('turn boundary wiring (markTurnBoundary call sites)', () => {
    const reasonToState: Array<{
      reason: 'all done' | 'esc' | 'failed' | 'mail' | 'steering' | 'holding' | 'timeout';
      state: 'PROMPT' | 'COLLECT';
    }> = [
      { reason: 'all done', state: 'PROMPT' },
      { reason: 'esc', state: 'PROMPT' },
      // Teammate events continue the turn.
      { reason: 'mail', state: 'COLLECT' },
      { reason: 'steering', state: 'COLLECT' },
      // 'failed' ENDS the turn: the crashed teammate's status stays sticky
      // until it is dismissed, so COLLECT here would loop STOP→COLLECT→LLM.
      { reason: 'failed', state: 'PROMPT' },
      // 'holding' ENDS the turn like 'timeout': the lead has nothing to act
      // on, and the question's answer surface lives at PROMPT.
      { reason: 'holding', state: 'PROMPT' },
      // 'timeout' ENDS the turn: the 60s bound is what returns the prompt to
      // the user.
      { reason: 'timeout', state: 'PROMPT' }
    ];

    for (const { reason, state } of reasonToState) {
      const fires = state === 'PROMPT';
      it(`${fires ? 'fires' : 'does NOT fire'} the turn boundary on STOP→${state} (reason: ${reason})`, async () => {
        const ctx = createMockContext({
          team: {
            listTeammates: vi.fn(() => [{ name: 'dev1', status: 'working' }]) as never,
            printTeam: vi.fn(() => 'Team:\n  dev1 (coder): working') as never,
            awaitTeammates: vi.fn(async () => reason) as never
          }
        });
        const env = createMockMachineEnv({ triologue });
        env.ctx = ctx;

        const result = await handleStop(env, createTurnVars(), createChatData());

        expect(result).toBe(state === 'PROMPT' ? AgentState.PROMPT : AgentState.COLLECT);

        if (fires) {
          // STOP→PROMPT: the boundary helper ran all three of its steps.
          expect(env.sequence.markPromptBoundary).toHaveBeenCalledTimes(1);
          expect(env.sequence.incrementTotalTurns).toHaveBeenCalledTimes(1);
          expect(env.hookExecutor.resetTurn).toHaveBeenCalledTimes(1);
        } else {
          // STOP→COLLECT: a continuation — NONE of the boundary steps ran.
          expect(env.sequence.markPromptBoundary).not.toHaveBeenCalled();
          expect(env.sequence.incrementTotalTurns).not.toHaveBeenCalled();
          expect(env.hookExecutor.resetTurn).not.toHaveBeenCalled();
        }
      });
    }

    it('fires the turn boundary on the AUTO-mode early return', async () => {
      autoState.setAuto(true);
      const ctx = createMockContext({
        team: {
          listTeammates: vi.fn(() => [{ name: 'dev1', status: 'working' }]) as never,
          awaitTeammates: vi.fn(async () => 'mail' as const) as never
        }
      });
      const env = createMockMachineEnv({ triologue });
      env.ctx = ctx;

      const result = await handleStop(env, createTurnVars(), createChatData());

      expect(result).toBe(AgentState.PROMPT);
      expect(env.sequence.markPromptBoundary).toHaveBeenCalledTimes(1);
      expect(env.sequence.incrementTotalTurns).toHaveBeenCalledTimes(1);
      expect(env.hookExecutor.resetTurn).toHaveBeenCalledTimes(1);
    });
  });
});
