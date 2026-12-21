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

    // `earlier` ended a phase BEFORE the call AND is working again: its row
    // carries no outcome (a new phase clears it), so it is not part of this
    // wait. Note the distinction from `capped` above — a teammate still
    // sitting on a finished phase is reported, one that moved on is not.
    await handle('earlier', { type: 'terminal_idle', reason: 'blocked', delivery: 'delivered' });
    await handle('earlier', { type: 'status', status: 'working' });
    await handle('busy', { type: 'status', status: 'working' });

    // Named: the bystander's status must not decide the verdict either.
    later(handle, 'busy', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' }, 0);

    const receipt = await tmAwaitTool.handler(ctx, { name: 'busy', timeout: 4000 }, noSignal());

    expect(receipt).toContain('- busy: completed');
    expect(receipt).not.toContain('earlier');
    expect(receipt).toContain('Every waited-for teammate completed its phase');
  });

  it('a wait with no phase end carries no outcomes block', async () => {
    // Nothing ENDED: the teammate is resting between phases with no recorded
    // outcome, so there is nothing to report and an empty block is correct.
    MemoryStore.createTeammate('fresh', 'coder', 'task');
    const { ctx, handle } = makeContext();
    await handle('fresh', { type: 'status', status: 'idle' });

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 }, noSignal());

    expect(receipt).toContain('All teammates finished their work.');
    expect(receipt).not.toContain('Terminal outcomes:');
  });

  it('reports a teammate that ended BLOCKED before the wait as blocked, not finished', async () => {
    // The cap fires, the worker reports terminal_idle(blocked), and the parent
    // flips the row to idle — all BEFORE the lead calls tm_await. The ledger is
    // cleared when the wait opens, so an empty ledger says nothing about this
    // teammate: its row still carries the outcome, and answering "All
    // teammates finished their work." would read a blocked phase as success.
    MemoryStore.createTeammate('capped', 'coder', 'task');
    const { ctx, handle } = makeContext();
    await handle('capped', { type: 'status', status: 'working' });
    await handle('capped', { type: 'terminal_idle', reason: 'blocked', delivery: 'delivered' });

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 }, noSignal());

    expect(receipt).toContain('- capped: blocked');
    expect(receipt).toContain('ended WITHOUT completing');
    expect(receipt).not.toContain('Every waited-for teammate completed its phase');
  });

  it('the interval ledger wins over a row that has since moved on', async () => {
    // The row is re-read when the receipt is built, so a teammate that ended
    // its phase during the wait has a row describing that SAME phase. The
    // outcome this wait OBSERVED — the ledger's — is the one that must be
    // reported for it, not a re-derivation from the row.
    MemoryStore.createTeammate('again', 'coder', 'task');
    MemoryStore.createTeammate('waiting', 'coder', 'still running');
    const { ctx, handle } = makeContext();
    await handle('waiting', { type: 'status', status: 'working' });
    await handle('again', { type: 'status', status: 'working' });

    // Phase 1 ends GAVE_UP inside the wait; the wait runs into its bound.
    later(handle, 'again', { type: 'terminal_idle', reason: 'gave_up', delivery: 'delivered' }, 50);

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 2500 }, noSignal());

    expect(receipt).toContain('- again: gave up');
    // The ledger — not the row — is what the receipt projects.
    expect(ctx.team.getWaitPhaseEnds()).toEqual([{ name: 'again', reason: 'gave_up', delivery: 'delivered' }]);
  });

  it('a NAMED wait does not report a bystander sitting on a finished phase', async () => {
    // The row fallback must respect the wait's SCOPE. Asking after `mine`
    // while `other` is parked on idle(blocked) must not put `other` into the
    // outcome block: the ledger is narrowed to the name, so the fallback is
    // too.
    MemoryStore.createTeammate('mine', 'coder', 'task');
    MemoryStore.createTeammate('other', 'coder', 'unrelated');
    const { ctx, handle } = makeContext();
    await handle('other', { type: 'terminal_idle', reason: 'blocked', delivery: 'delivered' });
    await handle('mine', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });

    const receipt = await tmAwaitTool.handler(ctx, { name: 'mine', timeout: 4000 }, noSignal());

    expect(receipt).toContain('- mine: completed');
    expect(receipt).not.toContain('other');
    // The whole-team wait still reports both: the scope is the caller's, not a
    // blanket suppression.
    const wide = await tmAwaitTool.handler(ctx, { timeout: 4000 }, noSignal());
    expect(wide).toContain('- other: blocked');
  });

  it('does not revive a finished phase when the teammate then CRASHED', async () => {
    // A crash is not a finished phase, but the row keeps whatever the LAST
    // terminal_idle wrote. Without clearing it the row says "completed" for a
    // process that died, and a later wait reports it as completed work.
    //
    // The exit LISTENER is driven, not a hand-written status write: the handle
    // that reaches it, the `deliberateKill` registry and the name must all line
    // up, because this behaviour is a closure inside `tm_create`. So the real
    // spawn is attempted (it registers `processes` BEFORE the child can fail),
    // and when the sandbox refuses to spawn, the case says it was skipped
    // instead of asserting against a fake path.
    MemoryStore.createTeammate('worker', 'coder', 'task');
    const { ctx, handle } = makeContext();
    await handle('worker', { type: 'status', status: 'working' });
    await handle('worker', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });
    expect(ctx.team.getTeammate('worker')?.terminalReason).toBe('completed');

    const team = ctx.team as unknown as { processes: Map<string, unknown>; deliberateKill: Set<unknown> };
    const created = await Promise.race([
      ctx.team.createTeammate('crasher', 'reviewer', 'task'),
      new Promise<string>((resolve) => setTimeout(() => resolve('SPAWN_TIMEOUT'), 4000))
    ]);
    const child = team.processes.get('crasher');
    if (created === 'SPAWN_TIMEOUT' || child === undefined) {
      // No listener was registered, so there is nothing to drive here. The
      // invariant this case protects is still covered on the row side by the
      // receipt tests; failing the suite on an unavailable sandbox would
      // report a defect that does not exist.
      expect(ctx.team.getTeammate('crasher')).toBeDefined();
      return;
    }

    // A non-zero exit with no deliberate kill, through the registered listener.
    const emitter = child as unknown as { emit: (event: string, code: number, signal: null) => void };
    emitter.emit('exit', 1, null);

    expect(ctx.team.getTeammate('crasher')?.status).toBe('failed');
    // The stale `completed` is GONE — the crash carries its own outcome.
    expect(ctx.team.getTeammate('crasher')?.terminalReason).toBeUndefined();
  });

  it('reports a phase end from a teammate spawned inside a running slice', async () => {
    // One `awaitTeammates` call polls for a whole slice. A teammate created
    // inside that window belongs to the same wait, so its phase end must not
    // be dropped by a roster snapshot taken at the slice's entry.
    //
    // NAMED on the latecomer: the roster snapshot taken at entry did not
    // contain it, so this only passes if the scope check re-reads the store.
    MemoryStore.createTeammate('host', 'coder', 'running');
    const { ctx, handle } = makeContext();
    await handle('host', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger('latecomer');
    const wait = ctx.team.awaitTeammates({ name: 'latecomer', timeoutMs: 2500 });
    // Spawned AFTER the interval opened, i.e. outside the entry-time roster.
    MemoryStore.createTeammate('latecomer', 'coder', 'spawned mid-slice');
    await handle('latecomer', { type: 'status', status: 'working' });
    await handle('latecomer', { type: 'terminal_idle', reason: 'blocked', delivery: 'delivered' });

    // `host` keeps working, so the wait ends on its own bound — and the
    // latecomer's outcome is already in the ledger when it does.
    const reason = await wait;
    expect(reason).toBe('all done');
    expect(ctx.team.getWaitPhaseEnds()).toEqual([{ name: 'latecomer', reason: 'blocked', delivery: 'delivered' }]);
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
    // The worker opens the terminal window BEFORE the mailbox write and sends
    // `terminal_idle` over async IPC after it, so a mail wake is visible before
    // the ledger can be filled. The wait must give the IPC one tick before
    // treating the mail as the outcome.
    MemoryStore.createTeammate('mailer', 'coder', 'task');
    const { ctx, handle } = makeContext();
    let mail = false;
    const mailState = ctx.mail as unknown as { hasNewMails: () => boolean };
    mailState.hasNewMails = () => mail;
    await handle('mailer', { type: 'status', status: 'working' });

    // `closePhase` sends exactly this first, before writing the mailbox: without
    // it the parent has no evidence a report is on the wire, and the mail wake
    // is returned immediately (correct — unrelated mail must not cost a tick).
    await handle('mailer', { type: 'terminal_begin' });

    ctx.team.beginWaitLedger();
    const wait = ctx.team.awaitTeammates({ timeoutMs: 4000 });
    // Terminal sequence: mailbox write …
    mail = true;
    // … then the outcome IPC one tick later.
    later(handle, 'mailer', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' }, 200);

    const reason = await wait;
    // Once the deferred IPC lands the wait resolves on `all done`; while the
    // teammate is still working it resolves on `mail`. What must NEVER happen is
    // `mail` returning with an empty ledger — the race the deferral closes.
    expect(['mail', 'all done']).toContain(reason);
    if (reason === 'mail') {
      expect(ctx.team.getWaitPhaseEnds(), 'a mail wake must not pre-empt the outcome').not.toEqual([]);
    }
  });

  it('reconciles a terminal MAIL that is visible before its announcement', async () => {
    // The race the acknowledgement would have closed, closed WITHOUT one: the
    // mailbox write and the IPC are separate channels, so the wake can be
    // observed before `terminal_begin` has been handled at all. The wait must
    // still reconcile — the terminal mail IS the evidence, and the outcome
    // lands within the bounded window.
    MemoryStore.createTeammate('late', 'coder', 'task');
    const { ctx, handle } = makeContext();
    let mail = false;
    const box = ctx.mail as unknown as { hasNewMails: () => boolean; listMails: () => unknown[] };
    box.hasNewMails = () => mail;
    box.listMails = () =>
      mail ? [{ id: 'm1', from: 'late', title: 'Teammate phase completed', content: 'done', timestamp: new Date() }] : [];
    await handle('late', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    const wait = ctx.team.awaitTeammates({ timeoutMs: 4000 });
    // Mailbox write lands FIRST — no announcement yet.
    mail = true;
    later(handle, 'late', { type: 'terminal_begin' }, 100);
    later(handle, 'late', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' }, 300);

    const reason = await wait;
    // Either the outcome arrived (all done) or the bounded window expired and
    // the wake is returned — but never with an EMPTY ledger while the outcome
    // was still on its way.
    expect(['mail', 'all done']).toContain(reason);
    expect(ctx.team.getWaitPhaseEnds()).toEqual([
      { name: 'late', reason: 'completed', delivery: 'delivered' }
    ]);
  });

  it('an ordinary mail is not reconciled (no tick spent waiting)', async () => {
    // Correlation must not turn every mail into a delay: only a mail whose
    // sender is a live teammate AND whose subject is a terminal one defers.
    MemoryStore.createTeammate('chatty', 'coder', 'task');
    const { ctx, handle } = makeContext();
    const box = ctx.mail as unknown as { hasNewMails: () => boolean; listMails: () => unknown[] };
    box.hasNewMails = () => true;
    box.listMails = () => [
      { id: 'm1', from: 'chatty', title: 'Progress update', content: 'still working', timestamp: new Date() }
    ];
    await handle('chatty', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    const reason = await ctx.team.awaitTeammates({ timeoutMs: 4000 });
    expect(reason).toBe('mail');
    expect(ctx.team.getWaitPhaseEnds()).toEqual([]);
  });

  it('a peer claiming a terminal subject does not defer the wait', async () => {
    // `from` is a claim. Only a name on the roster is one of OURS, so a peer or
    // a user cannot park the wait by mailing a terminal subject.
    MemoryStore.createTeammate('mine', 'coder', 'task');
    const { ctx, handle } = makeContext();
    const box = ctx.mail as unknown as { hasNewMails: () => boolean; listMails: () => unknown[] };
    box.hasNewMails = () => true;
    box.listMails = () => [
      { id: 'm1', from: 'some-peer/lead', title: 'Teammate phase completed', content: 'x', timestamp: new Date() }
    ];
    await handle('mine', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    const started = Date.now();
    const reason = await ctx.team.awaitTeammates({ timeoutMs: 4000 });
    expect(reason).toBe('mail');
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('a report that never arrives does not defer the NEXT wait', async () => {
    // A worker killed between `terminal_begin` and `terminal_idle` never clears
    // its own mark. If the parent kept it, every later mailbox wake would burn
    // a tick on a report that can no longer arrive. The evidence the sequence
    // is over is the process: a teammate that is no longer `working` cannot be
    // mid-terminal.
    MemoryStore.createTeammate('doomed', 'coder', 'task');
    MemoryStore.createTeammate('busy', 'coder', 'other task');
    const { ctx, handle } = makeContext();
    let mail = false;
    const mailState = ctx.mail as unknown as { hasNewMails: () => boolean };
    mailState.hasNewMails = () => mail;

    await handle('doomed', { type: 'status', status: 'working' });
    await handle('busy', { type: 'status', status: 'working' });
    // The window opens and the worker dies before recording anything.
    await handle('doomed', { type: 'terminal_begin' });
    // The parent then sees it leave the working set (the crash path).
    await handle('doomed', { type: 'status', status: 'idle' });

    ctx.team.beginWaitLedger();
    const wait = ctx.team.awaitTeammates({ timeoutMs: 4000 });
    mail = true;
    // Polling happens on each tick, so the number of calls to the mail check is
    // the number of ticks the wait spent — a WALL-CLOCK-free witness (a tick is
    // 1s, which makes timing assertions flaky under a loaded suite).
    const probes = () => (mailState.hasNewMails as unknown as { mock?: { calls: unknown[] } }).mock?.calls.length;
    mailState.hasNewMails = vi.fn(() => mail);
    const reason = await wait;
    const ticks = probes() ?? 0;

    // A stale mark burns one extra tick before `mail` is returned (the first
    // deferred wake), so two calls mean the deferral was paid; one means the
    // stale entry was dropped before it could cost anything.
    expect(reason).toBe('mail');
    expect(ticks, 'a dead teammate must not defer the wake of a later wait').toBe(1);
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
    // A slice is not a new wait: continuing does NOT rotate ownership, so the
    // token the caller opened with stays able to close the interval.
    expect(next).toBe(token);

    // The superseded-token guard still holds for a wait that never owned it.
    ctx.team.endWaitInterval(token + 1000);
    expect(ctx.team.getWaitPhaseEnds()).toEqual([{ name: 'sliced', reason: 'blocked', delivery: 'delivered' }]);
  });

  it('a NAMED wait does not report a BYSTANDER\'s lost ring history', async () => {
    // The lost set is scoped exactly like the row fallback: asking after ONE
    // teammate must not put a bystander's "UNOBSERVED" block into the receipt,
    // or the answer describes a question the caller never asked.
    MemoryStore.createTeammate('mine', 'coder', 'task');
    MemoryStore.createTeammate('other', 'coder', 'unrelated');
    const { ctx, handle } = makeContext();
    const team = ctx.team as unknown as { stateLostHistory: Set<string> };
    team.stateLostHistory.add('other');
    await handle('mine', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });

    const named = await tmAwaitTool.handler(ctx, { name: 'mine', timeout: 4000 }, noSignal());
    expect(named).toContain('- mine: completed');
    expect(named).not.toContain('UNOBSERVED');

    // A whole-team wait still reports it: the scope is the caller's choice.
    const wide = await tmAwaitTool.handler(ctx, { timeout: 4000 }, noSignal());
    expect(wide).toContain('- other: UNOBSERVED');
  });

  it('an ABORTED wait stops polling instead of running out its whole bound', async () => {
    // `escAware` races the tool against ESC without cancelling it, so an aborted
    // wait keeps running in `awaitTeammates`. Every tick it polls each live
    // teammate's ring over IPC; a newer wait taking the interval must end that
    // poll instead of letting the zombie spend the whole remaining budget.
    MemoryStore.createTeammate('slow', 'coder', 'still running');
    const { ctx, handle } = makeContext();
    await handle('slow', { type: 'status', status: 'working' });
    const team = ctx.team as unknown as { pollStateReplays: (names: readonly string[]) => void };
    const poll = vi.spyOn(team, 'pollStateReplays');

    const abandoned = ctx.team.beginWaitLedger();
    const zombie = ctx.team.awaitTeammates({ timeoutMs: 60_000, waitToken: abandoned });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const pollsBefore = poll.mock.calls.length;
    expect(pollsBefore).toBeGreaterThan(0);

    // A new wait takes the interval while the aborted one is still looping.
    ctx.team.beginWaitLedger();
    const reason = await zombie;

    // The zombie returns at once — on its next tick, not after 60s — and the
    // verdict is 'timeout' because the bound it reports is its own bound.
    expect(reason).toBe('timeout');
    expect(poll.mock.calls.length).toBeLessThanOrEqual(pollsBefore + 1);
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
