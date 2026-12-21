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
  const ctx = { core, mail, team: {} } as unknown as AgentContext;
  const manager = new TeamManager(ctx, '');
  ctx.team = manager;
  return {
    ctx,
    handle: (sender, msg) =>
      (manager as unknown as { handleChildMessage: (s: string, m: unknown) => void }).handleChildMessage(
        sender,
        msg
      )
  };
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

    handle('cycler', { type: 'status', status: 'working' });
    handle('cycler', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });
    const before = ctx.team.getTeammate('cycler');
    expect(before?.status).toBe('idle');
    expect(before?.terminalReason).toBe('completed');

    // Phase 2 runs entirely inside the wait and lands on the SAME reason.
    // The phase ENDS while the wait is in flight: the wait's first tick has
    // already resolved `all done` (nobody was working when it began), so the
    // ledger read at that moment is empty — which is exactly the interval the
    // primitive can observe. Record the end into the NEXT wait, the way a real
    // `tm_await` sees a phase that is still running when it is called.
    handle('cycler', { type: 'status', status: 'working' });
    const second = tmAwaitTool.handler(ctx, { timeout: 4000 });
    setTimeout(() => {
      handle('cycler', { type: 'terminal_idle', reason: 'completed', delivery: 'failed' });
    }, 1200);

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

    handle('a', { type: 'status', status: 'working' });
    handle('b', { type: 'status', status: 'working' });

    setTimeout(() => {
      handle('a', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });
      handle('b', { type: 'terminal_idle', reason: 'completed', delivery: 'failed' });
    }, 0);

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 });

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
    handle('earlier', { type: 'terminal_idle', reason: 'blocked', delivery: 'delivered' });
    handle('busy', { type: 'status', status: 'working' });

    setTimeout(() => {
      handle('busy', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });
    }, 0);

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 });

    expect(receipt).toContain('- busy: completed');
    expect(receipt).not.toContain('earlier');
    expect(receipt).toContain('Every waited-for teammate completed its phase');
  });

  it('a wait with no phase end carries no outcomes block', async () => {
    MemoryStore.createTeammate('fresh', 'coder', 'task');
    const { ctx, handle } = makeContext();
    handle('fresh', { type: 'status', status: 'working' });
    handle('fresh', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 });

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
    handle('late', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    ctx.team.endWaitInterval();
    handle('late', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });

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
    handle('mailer', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    const wait = ctx.team.awaitTeammates({ timeoutMs: 4000 });
    // Terminal sequence: mailbox first …
    mail = true;
    // … IPC one tick later, exactly as the worker sends it.
    setTimeout(() => {
      handle('mailer', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });
    }, 200);

    const reason = await wait;
    // Either wake is a correct end: once the deferred IPC lands the wait
    // resolves on `all done`, and while the teammate is still working it
    // resolves on `mail`. What must NEVER happen is `mail` returning with an
    // empty ledger — that is the race the deferral closes.
    expect(['mail', 'all done']).toContain(reason);
    // The deferral let the IPC land, so the ledger is NOT empty.
    expect(ctx.team.getWaitPhaseEnds()).toEqual([
      { name: 'mailer', reason: 'completed', delivery: 'delivered' }
    ]);
  });

  it('two consecutive reads of the ledger see the same entries', async () => {
    // Reading must not consume: the receipt is built AFTER the wait, and a
    // clear-on-read would drop the outcome the moment the first reader asked.
    MemoryStore.createTeammate('keeper', 'coder', 'task');
    const { ctx, handle } = makeContext();
    handle('keeper', { type: 'status', status: 'working' });

    ctx.team.beginWaitLedger();
    handle('keeper', { type: 'terminal_idle', reason: 'gave_up', delivery: 'failed' });

    expect(ctx.team.getWaitPhaseEnds()).toEqual([
      { name: 'keeper', reason: 'gave_up', delivery: 'failed' }
    ]);
    expect(ctx.team.getWaitPhaseEnds()).toEqual([
      { name: 'keeper', reason: 'gave_up', delivery: 'failed' }
    ]);

    // …and the NEXT wait starts from a clean ledger.
    ctx.team.beginWaitLedger();
    expect(ctx.team.getWaitPhaseEnds()).toEqual([]);
  });
});
