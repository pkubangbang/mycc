/**
 * Regression cover for the AGGREGATE `tm_await` receipt.
 *
 * The default (no `name`) path is the one the lead uses most, and it has a
 * temporal trap the named path cannot show: the participant set must be read
 * BEFORE the wait, because `all done` fires precisely when nobody is `working`
 * any more. Enumerating afterwards yields an EMPTY set, and the receipt then
 * collapses to "All teammates finished their work." — dropping both the
 * outcome and the delivery dimension the record exists to carry.
 *
 * The window lives inside one call, so a source-text assertion cannot observe
 * it: this test drives the real tool handler and the real `MemoryStore`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';

import * as MemoryStore from '../../context/memory-store.js';
import { TeamManager } from '../../context/parent/team.js';
import { tmAwaitTool } from '../../tools/tm_await.js';
import type { AgentContext } from '../../types.js';

/**
 * A context whose `team` is the REAL TeamManager (it owns the roster, the
 * status cache and `awaitTeammates`) and whose remaining surface is stubbed.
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
      (manager as unknown as { handleChildMessage: (s: string, m: unknown) => Promise<void> }).handleChildMessage(
        sender,
        msg
      )
  };
}

describe('tm_await — the aggregate receipt keeps the participants it waited for', () => {
  // CONTRACT: a teammate is a participant of a wait when its record CHANGED
  // during the wait (status flip, or a terminal reason it did not already
  // hold). A teammate that was already resting — or already held that terminal
  // record — before the call is not one, and the receipt says only "All
  // teammates finished their work."
  //
  // Not modelled here: a teammate that goes from idle straight to a terminal
  // record with NO prior `working`. `awaitTeammates` answers `all done` on its
  // FIRST tick when nobody is working, so such a record can only land after the
  // wait has already resolved — the scenario is unreachable through this
  // primitive, not unhandled by it.
  beforeEach(() => {
    MemoryStore.clearAll();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists every participant outcome when all of them go idle DURING the wait', async () => {
    MemoryStore.createTeammate('a', 'coder', 'task a');
    MemoryStore.createTeammate('b', 'coder', 'task b');
    const { ctx, handle } = makeContext();

    // Both are working when the lead starts waiting — this is the set the
    // receipt must describe.
    await handle('a', { type: 'status', status: 'working' });
    await handle('b', { type: 'status', status: 'working' });
    expect(ctx.team.listTeammates().filter((t) => t.status === 'working')).toHaveLength(2);

    // They finish one after the other WHILE the await is in flight, leaving
    // nobody `working` at the moment it resolves.
    setTimeout(() => {
      void handle('a', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });
      void handle('b', { type: 'terminal_idle', reason: 'completed', delivery: 'failed' });
    }, 0);

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 });

    expect(ctx.team.listTeammates().filter((t) => t.status === 'working')).toHaveLength(0);
    // The receipt must still name BOTH participants …
    expect(receipt).toContain('- a: completed');
    expect(receipt).toContain('- b: completed');
    // … and must still carry b's delivery failure, which is the fact a
    // participant-less receipt silently drops.
    expect(receipt).toContain('its report was NOT DELIVERED');
    expect(receipt).toMatch(/only 1 report\(s\) were DELIVERED/);
  });

  it('excludes a teammate that was already idle before the wait began', async () => {
    MemoryStore.createTeammate('busy', 'coder', 'task');
    MemoryStore.createTeammate('earlier', 'coder', 'an earlier phase');
    const { ctx, handle } = makeContext();

    // `earlier` finished BEFORE the call: it was never part of this wait.
    await handle('earlier', { type: 'terminal_idle', reason: 'blocked', delivery: 'delivered' });
    await handle('busy', { type: 'status', status: 'working' });

    setTimeout(() => {
      void handle('busy', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });
    }, 0);

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 });

    expect(receipt).toContain('- busy: completed');
    // An idle onlooker must not be reported as an unfinished participant: it
    // did not change state during this wait, so it is outside its scope.
    expect(receipt).not.toContain('earlier');
    expect(receipt).toContain('Every waited-for teammate completed its phase');
  });

  it('does NOT list a teammate whose terminal record predates the wait', async () => {
    // A teammate that already held its terminal record when the call was made
    // was never part of this wait, so the receipt must not claim it as one — it
    // carries no outcomes block at all.
    MemoryStore.createTeammate('fresh', 'coder', 'task');
    MemoryStore.updateTeammateStatus('fresh', 'idle');
    const { ctx, handle } = makeContext();

    await handle('fresh', { type: 'terminal_idle', reason: 'completed', delivery: 'delivered' });

    const receipt = await tmAwaitTool.handler(ctx, { timeout: 4000 });

    expect(receipt).toContain('All teammates finished their work.');
    expect(receipt).not.toContain('Terminal outcomes:');
  });
});
