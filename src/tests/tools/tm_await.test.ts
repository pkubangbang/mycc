/**
 * tm_await.test.ts — the tool's WAIT BOUND policy.
 *
 * The tool is a thin wrapper around `awaitTeammates`, so what is worth pinning
 * is the bound it hands over: an explicit `timeout` is a hard bound, an omitted
 * one follows the budget the teammate declared with `mail_to(eta=…)`, and the
 * wait is polled in slices so a LATER declaration is honoured mid-wait.
 *
 * `Date.now` is stubbed rather than the timers: the tool measures wall-clock
 * against an absolute deadline, so advancing the clock between slices is what
 * makes "the budget ran out" observable without sleeping.
 *
 * No coverage of `reasonToMessage`'s strings — those are prompt text.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { tmAwaitTool } from '../../tools/tm_await.js';
import { createMockContext, createMockTeam } from '../test-utils/mock-context.js';
import type { AgentContext } from '../../types.js';

interface Harness {
  ctx: AgentContext;
  awaitSpy: ReturnType<typeof vi.fn>;
}

/**
 * Build a context whose team reports `teammates` and declares `eta` deadlines
 * (epoch ms). `reasons` is consumed in order; once it runs dry the wait keeps
 * timing out. `etaUpdates` models a `mail_to(eta=…)` landing mid-wait: one
 * entry per awaitTeammates call.
 */
function makeCtx(opts: {
  teammates?: { name: string; status: string }[];
  eta?: Record<string, number>;
  reasons: string[];
  etaUpdates?: number[];
}): Harness {
  const teammates = opts.teammates ?? [{ name: 'dev1', status: 'working' }];
  const queue = [...opts.reasons];
  const updates = [...(opts.etaUpdates ?? [])];
  let eta: Record<string, number> = opts.eta ?? {};

  const awaitSpy = vi.fn(async () => {
    const nextDeadline = updates.shift();
    if (nextDeadline !== undefined) eta = { ...eta, dev1: nextDeadline };
    return queue.shift() ?? 'timeout';
  });

  const team = createMockTeam({
    listTeammates: vi.fn(() => teammates.map((t) => ({ ...t, role: 'coder' }))) as never,
    getTeammate: vi.fn((n: string) => (teammates.some((t) => t.name === n) ? ({ name: n } as never) : undefined)),
    getTeammateEtaDeadline: vi.fn((n: string) => eta[n]),
    awaitTeammates: awaitSpy as never
  });

  return { ctx: createMockContext({ team }), awaitSpy };
}

const run = (ctx: AgentContext, args: Record<string, unknown>) =>
  (tmAwaitTool.handler as (c: AgentContext, a: Record<string, unknown>) => Promise<string>)(ctx, args);

describe('tm_await — wait bound', () => {
  const realNow = Date.now;
  let clock: number;

  beforeEach(() => {
    clock = realNow();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses an explicit timeout as a single hard bound', async () => {
    const { ctx, awaitSpy } = makeCtx({ reasons: ['timeout'] });
    const out = await run(ctx, { name: 'dev1', timeout: 1234 });

    expect(awaitSpy).toHaveBeenCalledTimes(1);
    expect(awaitSpy).toHaveBeenCalledWith({ name: 'dev1', timeoutMs: 1234 });
    expect(out).toContain('Timeout');
  });

  it('a real event ends the wait immediately', async () => {
    const { ctx, awaitSpy } = makeCtx({ reasons: ['mail'] });
    const out = await run(ctx, { name: 'dev1' });

    expect(awaitSpy).toHaveBeenCalledTimes(1);
    expect(out).toContain('New mail');
  });

  it('caps a slice at the declared budget and re-slices until it runs out', async () => {
    const { ctx, awaitSpy } = makeCtx({
      eta: { dev1: clock + 90_000 },
      reasons: ['timeout', 'timeout', 'timeout']
    });

    // Each slice spends wall-clock time, so the deadline is reached after two.
    awaitSpy.mockImplementation(async () => {
      clock += 50_000;
      return 'timeout';
    });

    const out = await run(ctx, { name: 'dev1' });

    expect(out).toContain('Timeout');
    // Every slice is capped by the 60s heartbeat even with a long budget; the
    // last one only has to cover what is left of the declared 90s. The call
    // COUNT is the load-bearing assertion: one call would mean no re-slicing.
    expect(awaitSpy.mock.calls.length).toBeGreaterThan(1);
    for (const call of awaitSpy.mock.calls) {
      expect((call as unknown[])[0]).toMatchObject({ name: 'dev1' });
      expect(((call as unknown[])[0] as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(60_000);
    }
  });

  it('honours a budget declared while the wait is already running', async () => {
    // The extension has to be LOAD-BEARING: the clock runs past the default
    // bound before the event arrives, so only a deadline pushed out mid-wait
    // can keep the tool waiting. Delete `if (declared > deadline)` and this
    // returns 'timeout' instead of the event.
    let declared: number | undefined;
    let calls = 0;
    const awaitSpy = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        // First slice spends the whole default bound and the teammate declares
        // ten more minutes while the tool is blocked.
        clock += 400_000;
        declared = clock + 600_000;
        return 'timeout';
      }
      return 'all done';
    });
    const team = createMockTeam({
      listTeammates: vi.fn(() => [{ name: 'dev1', role: 'coder', status: 'working' }]) as never,
      getTeammate: vi.fn(() => ({ name: 'dev1' }) as never),
      getTeammateEtaDeadline: vi.fn(() => declared),
      awaitTeammates: awaitSpy as never
    });

    const out = await run(createMockContext({ team }), { name: 'dev1' });

    // 400s elapsed > the 300s default, so only the extension kept it alive.
    expect(awaitSpy).toHaveBeenCalledTimes(2);
    expect(out).toContain('finished');
  });

  it('an already-elapsed budget carries no information', async () => {
    const { ctx, awaitSpy } = makeCtx({ eta: { dev1: clock - 60_000 }, reasons: ['mail'] });

    await run(ctx, { name: 'dev1' });

    // The stale deadline is not treated as "expired immediately": the default
    // bound applies, so the first slice is still the 60s heartbeat.
    expect((awaitSpy.mock.calls[0] as unknown[])[0]).toMatchObject({ timeoutMs: 60_000 });
  });

  it('ignores the budget of a teammate that is not working', async () => {
    // A 20s declared budget on an IDLE teammate: counting it would make the
    // first slice 20s. The 60s heartbeat proves it was ignored — delete the
    // `status !== 'working'` filter and this assertion fails.
    const { ctx, awaitSpy } = makeCtx({
      teammates: [{ name: 'dev1', status: 'idle' }],
      eta: { dev1: clock + 20_000 },
      reasons: ['all done']
    });

    await run(ctx, { name: 'dev1' });

    expect((awaitSpy.mock.calls[0] as unknown[])[0]).toMatchObject({ timeoutMs: 60_000 });
  });

  it('reports a missing named teammate without waiting', async () => {
    const { ctx, awaitSpy } = makeCtx({ reasons: [] });
    const out = await run(ctx, { name: 'ghost' });

    expect(awaitSpy).not.toHaveBeenCalled();
    expect(out).toContain("Teammate 'ghost' not found");
  });

  it('reports an empty roster without waiting', async () => {
    const { ctx, awaitSpy } = makeCtx({ teammates: [], reasons: [] });
    const out = await run(ctx, {});

    expect(awaitSpy).not.toHaveBeenCalled();
    expect(out).toContain('No teammates to wait for');
  });

  it('a timeout receipt names each teammate status and declared deadline', async () => {
    // INV-5: the lead must be able to tell "slow" from "silent" without another
    // round trip. Delete `teammateEvidence` from the handler and these two
    // assertions fail.
    const { ctx } = makeCtx({
      teammates: [
        { name: 'dev1', status: 'working' },
        { name: 'dev2', status: 'idle' }
      ],
      eta: { dev2: clock + 60_000 },
      reasons: ['timeout']
    });

    const out = await run(ctx, { timeout: 1000 });

    expect(out).toContain('dev1: status=working, no ETA declared');
    expect(out).toContain('dev2: status=idle, ETA at');
  });

  it('a non-timeout reason carries no teammate evidence', async () => {
    const { ctx } = makeCtx({ reasons: ['mail'] });

    const out = await run(ctx, { name: 'dev1' });

    expect(out).not.toContain('status=');
  });
});
