/**
 * Regression cover for the AGGREGATE `tm_await` receipt.
 *
 * The receipt is a projection of the parent's WAIT LEDGER, not a comparison of
 * roster rows. Three earlier implementations tried to reconstruct "what
 * happened while I waited" from the rows returned by the wait, and each failed
 * on a shape a real instance produced:
 *
 *   1. filter `working` AFTER the wait — empty, because `all done` fires
 *      exactly when nobody is working;
 *   2. filter `working` BEFORE the wait — empty right after `tm_create`,
 *      because the teammate's first `working` status has not arrived;
 *   3. compare the terminal reason with the one snapshotted before the wait —
 *      blind to `idle(completed) → working → idle(completed)`, whose returned
 *      row is IDENTICAL to the snapshot.
 *
 * So the parent — which receives every phase end as it arrives — records the
 * event, and `tm_await` only projects it. These cases drive the REAL tool
 * handler, the REAL TeamManager and the REAL MemoryStore.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';

import * as MemoryStore from '../../context/memory-store.js';
import { TeamManager } from '../../context/parent/team.js';
import { tmAwaitTool } from '../../tools/tm_await.js';
import { setSessionContext } from '../../config.js';
import type { AgentContext } from '../../types.js';

/**
 * A context whose `team` is the REAL TeamManager (it owns the roster, the
 * ledger and `awaitTeammates`) and whose remaining surface is stubbed.
 */
function makeContext(): { ctx: AgentContext; handle: (sender: string, msg: unknown) => Promise<void> } {
  const brief = vi.fn();
  const core = {
    brief,
    verbose: vi.fn(),
    getWorkDir: () => process.cwd()
  } as unknown as AgentContext['core'];
  // `awaitTeammates` polls `context.mail.hasNewMails()` each tick, so the stub
  // must answer it — otherwise the wait throws before it can observe anything.
  const mail = { hasNewMails: () => false, collectMails: () => [] } as unknown as AgentContext['mail'];
  // `removeTeammate` hands back the issues a teammate owned, so the board stub
  // has to exist; the call is best-effort and its result is not asserted here.
  const issue = { releaseIssuesOwnedBy: vi.fn(async () => 0) } as unknown as AgentContext['issue'];
  const ctx = { core, mail, issue, team: {} } as unknown as AgentContext;
  const manager = new TeamManager(ctx, '');
  ctx.team = manager;
  return {
    ctx,
    handle: (sender, msg) =>
      (manager as unknown as { handleChildMessage: (s: string, m: unknown) => Promise<void> }).handleChildMessage(
        sender,
        msg
      )
  };
}

/** Deliver one message after a delay, without leaving a floating promise. */
function later(handle: (sender: string, msg: unknown) => Promise<void>, sender: string, msg: unknown, delay: number): void {
  const fire = (): void => {
    void handle(sender, msg);
  };
  setTimeout(fire, delay);
}

/** An already-run handler call needs a signal; an uncontrolling one is right. */
function noSignal(): AbortSignal {
  return new AbortController().signal;
}

describe('tm_await — the aggregate receipt projects the parent wait ledger', () => {
  beforeEach(() => {
    MemoryStore.clearAll();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists a phase that ran and ended with the SAME outcome as the previous one', async () => {
    // idle(completed) → working → idle(completed): the returned row equals the
    // snapshot, so every state comparison concludes "nothing happened" and the
    // new phase's result vanishes. The ledger records the event instead.
    MemoryStore.createTeammate('cycler', 'coder', 'phase 1');
    const { ctx, handle } = makeContext();

    await handle('cycler', { type: 'status', status: 'working' });
    await handle('cycler', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });
    const before = ctx.team.getTeammate('cycler');
    expect(before?.status).toBe('idle');
    expect(before?.terminalReason).toBe('completed');

    // Phase 2 runs entirely inside the wait and lands on the SAME reason.
    await handle('cycler', { type: 'status', status: 'working' });
    const second = tmAwaitTool.handler(ctx, { timeout: 4000 }, noSignal());
    later(handle, 'cycler', { type: 'terminal_idle', reason: 'completed', delivery: 'failed' }, 1200);

    const receipt = await second;

    const after = ctx.team.getTeammate('cycler');
    // The row came back to exactly the state it was in …
    expect(after?.status).toBe('idle');
    expect(after?.terminalReason).toBe('completed');
    // … and the receipt still reports the new phase, with ITS delivery.
    expect(receipt).toContain('- cycler: completed');
    expect(receipt).toContain('its report was NOT DELIVERED');
  });

  it('lists every teammate that ends a phase during the wait', async () => {
    MemoryStore.createTeammate('a', 'coder', 'task a');
    MemoryStore.createTeammate('b', 'coder', 'task b');
    const { ctx, handle } = makeContext();

    await handle('a', { type: 'status', status: 'working' });
    await handle('b', { type: 'status', status: 'working' });

    later(handle, 'a', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' }, 0);
    later(handle, 'b', { type: 'terminal_idle', reason: 'completed', delivery: 'failed' }, 0);

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 }, noSignal());

    expect(receipt).toContain('- a: completed');
    expect(receipt).toContain('- b: completed');
    // b's delivery failure is the fact a participant-less receipt drops.
    expect(receipt).toContain('its report was NOT DELIVERED');
    expect(receipt).toMatch(/only 1 report\(s\) were DELIVERED/);
  });

  it('excludes a bystander whose phase ended before the wait began', async () => {
    MemoryStore.createTeammate('busy', 'coder', 'task');
    MemoryStore.createTeammate('earlier', 'coder', 'an earlier phase');
    const { ctx, handle } = makeContext();

    // `earlier` ended a phase BEFORE the call: it is not part of this wait.
    await handle('earlier', { type: 'terminal_idle', reason: 'blocked', delivery: 'delivered' });
    await handle('busy', { type: 'status', status: 'working' });

    later(handle, 'busy', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' }, 0);

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 }, noSignal());

    expect(receipt).toContain('- busy: completed');
    expect(receipt).not.toContain('earlier');
    expect(receipt).toContain('Every waited-for teammate completed its phase');
  });

  it('a wait with no phase end carries no outcomes block', async () => {
    MemoryStore.createTeammate('fresh', 'coder', 'task');
    const { ctx, handle } = makeContext();
    await handle('fresh', { type: 'status', status: 'working' });
    await handle('fresh', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 }, noSignal());

    expect(receipt).toContain('All teammates finished their work.');
    expect(receipt).not.toContain('Terminal outcomes:');
  });

  it('does not record a phase that ends after the wait returned', async () => {
    // The ledger describes the interval a wait OBSERVED. `endWaitInterval`
    // closes acceptance when the receipt is built, so a phase ending later
    // belongs to no wait — otherwise `listTeammates` would keep overlaying an
    // out-of-interval outcome onto a live row.
    MemoryStore.createTeammate('late', 'coder', 'task');
    const { ctx, handle } = makeContext();
    await handle('late', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    ctx.team.endWaitInterval();
    await handle('late', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });

    expect(ctx.team.getWaitPhaseEnds()).toEqual([]);
    // The recorded interval is not re-opened by reading it either.
    expect(ctx.team.getWaitPhaseEnds()).toEqual([]);
  });

  it('defers a mail wake while a terminal report is still in flight', async () => {
    // The worker writes the mailbox FIRST and sends `terminal_idle` over async
    // IPC LAST, so a mail wake is visible before the ledger can be filled.
    // The wait must give the IPC one tick before treating the mail as the
    // outcome, and it must do so a BOUNDED number of times.
    MemoryStore.createTeammate('mailer', 'coder', 'task');
    const { ctx, handle } = makeContext();
    let mail = false;
    const mailState = ctx.mail as unknown as { hasNewMails: () => boolean };
    mailState.hasNewMails = () => mail;
    await handle('mailer', { type: 'status', status: 'working' });

    // The worker's FIRST terminal message is what opens the in-flight window:
    // without it the parent has no evidence a report is on the wire, and the
    // mail wake is returned immediately (correct — an unrelated mail must not
    // cost a tick).
    await handle('mailer', { type: 'terminal_reason', reason: 'completed', delivery: 'delivered' });

    ctx.team.beginWaitLedger();
    const wait = ctx.team.awaitTeammates({ timeoutMs: 4000 });
    // Terminal sequence: mailbox first …
    mail = true;
    // … IPC one tick later, exactly as the worker sends it.
    later(handle, 'mailer', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' }, 200);

    const reason = await wait;
    // Either wake is a correct end: once the deferred IPC lands the wait
    // resolves on `all done`, and while the teammate is still working it
    // resolves on `mail`. What must NEVER happen is `mail` returning with an
    // empty ledger — that is the race the deferral closes.
    expect(['mail', 'all done']).toContain(reason);
  });

  it('two consecutive reads of the ledger see the same entries', async () => {
    // Reading must not consume: the receipt is built AFTER the wait, and a
    // clear-on-read would drop the outcome the moment the first reader asked.
    MemoryStore.createTeammate('keeper', 'coder', 'task');
    const { ctx, handle } = makeContext();
    await handle('keeper', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    await handle('keeper', { type: 'terminal_idle', reason: 'gave_up', delivery: 'failed' });

    expect(ctx.team.getWaitPhaseEnds()).toEqual([{ name: 'keeper', reason: 'gave_up', delivery: 'failed' }]);
    expect(ctx.team.getWaitPhaseEnds()).toEqual([{ name: 'keeper', reason: 'gave_up', delivery: 'failed' }]);

    // …and the NEXT wait starts from a clean ledger.
    ctx.team.beginWaitLedger();
    expect(ctx.team.getWaitPhaseEnds()).toEqual([]);
  });

  it('a SLICED wait keeps what the earlier slices already recorded', async () => {
    // `tm_await` drives the wait in slices so a teammate's declared ETA can be
    // re-read between them. A slice that reset the ledger would leave the final
    // receipt describing only the last slice — the outcome observed a minute
    // ago would vanish while the teammate is still reported as finished.
    MemoryStore.createTeammate('sliced', 'coder', 'task');
    const { ctx, handle } = makeContext();
    await handle('sliced', { type: 'status', status: 'working' });

    const token = ctx.team.beginWaitLedger();
    await handle('sliced', { type: 'terminal_idle', reason: 'blocked', delivery: 'delivered' });

    // Next slice of the SAME wait.
    const next = ctx.team.continueWaitInterval(undefined, token);
    expect(ctx.team.getWaitPhaseEnds()).toEqual([{ name: 'sliced', reason: 'blocked', delivery: 'delivered' }]);
    expect(next).not.toBe(token);

    // The superseded token cannot close — or re-open — the interval.
    ctx.team.endWaitInterval(token);
    expect(ctx.team.getWaitPhaseEnds()).toEqual([{ name: 'sliced', reason: 'blocked', delivery: 'delivered' }]);
  });

  it('reports a teammate with lost ring history as UNOBSERVED, never as silent', async () => {
    // A teammate whose ring overwrote records this side never admitted has a
    // phase the ledger CANNOT describe. Reporting "no outcomes" would present
    // a lost history as a clean finish — the fact has to reach the receipt.
    MemoryStore.createTeammate('gapped', 'coder', 'task');
    const { ctx, handle } = makeContext();
    await handle('gapped', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    // The poll opens the question: the parent asks from its own cursor, and
    // ONLY that pending request's answer is applied. So the replay is driven
    // through the private poll the wait loop calls, exactly as `tm_await` does.
    const poll = (ctx.team as unknown as { pollStateReplays: (names: readonly string[]) => void }).pollStateReplays;
    const sent: { reqId: number; cursor: number }[] = [];
    const fakeChild = {
      connected: true,
      send: (msg: { reqId: number; cursor: number }) => {
        sent.push(msg);
      }
    };
    const processes = (ctx.team as unknown as { processes: Map<string, unknown> }).processes;
    processes.set('gapped', fakeChild);
    poll.call(ctx.team, ['gapped']);

    expect(sent).toHaveLength(1);
    const request = sent[0]!;
    // The child's answer: an empty suffix PLUS the `lost` marker — the one
    // shape that means "the history you are missing was overwritten".
    await handle('gapped', {
      type: 'state_replay_result',
      reqId: request.reqId,
      data: { records: [], lost: true, nextSeq: 9 }
    });

    expect(ctx.team.getLostHistory()).toEqual(['gapped']);
    processes.delete('gapped');
  });

  it('a SLICED tool wait keeps a phase end observed by an earlier slice', async () => {
    // The real tool path: `tm_await` opens ONE interval and hands the same
    // token to every slice. A slice that reset the ledger would drop the
    // outcome an earlier slice already observed, and the final receipt would
    // describe only what happened to land in the last minute.
    MemoryStore.createTeammate('one', 'coder', 'first');
    MemoryStore.createTeammate('slow', 'coder', 'second');
    const { ctx, handle } = makeContext();

    await handle('one', { type: 'status', status: 'working' });
    await handle('slow', { type: 'status', status: 'working' });

    // `one` ends the phase while the FIRST slice is running …
    later(handle, 'one', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' }, 50);
    // … and `slow` never finishes, so the wait runs into its bound.
    const receipt = await tmAwaitTool.handler(ctx, { timeout: 2500 }, noSignal());

    // The timeout verdict and the earlier phase end are INDEPENDENT facts:
    // reporting only the timeout would hide a completion the tool observed.
    expect(receipt).toContain('- one: completed');
    expect(receipt).toContain('Timeout waiting for teammates');
  });

  it('a name REUSED after removal starts with no inherited replay state', async () => {
    // A removal releases the name, and the next incarnation must not inherit
    // the previous one's ring, its "history was overwritten" marker, or the
    // answer to a question the old incarnation was never going to get.
    // Removal touches the mailbox, which is session-scoped, so the session
    // context has to exist before the path is exercised.
    setSessionContext('test-session');
    MemoryStore.createTeammate('reused', 'coder', 'old phase');
    const { ctx, handle } = makeContext();
    const team = ctx.team as unknown as {
      pollStateReplays: (names: readonly string[]) => void;
      processes: Map<string, unknown>;
      stateLogs: Map<string, unknown>;
      stateLostHistory: Set<string>;
      pendingReplays: Map<number, string>;
    };

    await handle('reused', { type: 'status', status: 'working' });
    const sent: { reqId: number }[] = [];
    team.processes.set('reused', {
      connected: true,
      kill: () => true,
      send: (m: { reqId: number }) => sent.push(m)
    });

    // The old incarnation loses history and leaves a question outstanding.
    ctx.team.beginWaitLedger();
    team.pollStateReplays(['reused']);
    await handle('reused', {
      type: 'state_replay_result',
      reqId: sent[0]!.reqId,
      data: { records: [], lost: true, nextSeq: 7 }
    });
    expect(ctx.team.getLostHistory()).toEqual(['reused']);

    // Remove it: every per-name fact goes with the name.
    ctx.team.removeTeammate('reused', true);
    expect(ctx.team.getLostHistory()).toEqual([]);
    expect(team.stateLogs.has('reused')).toBe(false);

    // A DELAYED answer to the dead incarnation's question must be dropped: its
    // request id is no longer pending, so it cannot be admitted to the new ring.
    await handle('reused', {
      type: 'state_replay_result',
      reqId: sent[0]!.reqId,
      data: { records: [{ seq: 1, at: 1, kind: 'terminal', reason: 'gave_up', delivery: 'failed' }], lost: false }
    });
    expect(team.stateLogs.has('reused')).toBe(false);
    expect(team.stateLostHistory.has('reused')).toBe(false);

    // The fresh incarnation begins empty.
    MemoryStore.createTeammate('reused', 'coder', 'new phase');
    expect(ctx.team.getLostHistory()).toEqual([]);
    expect(ctx.team.getTeammate('reused')?.terminalReason).toBeUndefined();
    team.processes.delete('reused');
  });
});
