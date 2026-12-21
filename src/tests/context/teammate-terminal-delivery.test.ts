/**
 * Behavioural cover for the terminal record: execution outcome and delivery
 * outcome are two facts about the SAME phase, and the lead's receipt must never
 * read one as the other.
 *
 * These tests drive the real `MemoryStore` and the real `TeamManager` message
 * handler instead of matching source text: the failure they guard against is a
 * SILENT one (a store write that returns false, a stale reason inherited by the
 * next phase), which a textual assertion cannot observe.
 */

import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';

// The store is a module-level Map shared with the parent implementation; the
// tests drive exactly that instance.
import * as MemoryStore from '../../context/memory-store.js';
import { TeamManager } from '../../context/parent/team.js';
import type { AgentContext } from '../../types.js';

/**
 * A parent context with just enough surface for `handleChildMessage`: the
 * notification branches only reach `core.brief`.
 */
function fakeContext(): AgentContext {
  const brief = vi.fn();
  return {
    core: { brief, verbose: vi.fn(), getWorkDir: () => process.cwd() } as unknown as AgentContext['core'],
    team: {} as AgentContext['team']
  } as unknown as AgentContext;
}

/** Each case gets its OWN manager, so no status cache leaks between them. */
function newManager(): (sender: string, msg: unknown) => Promise<void> {
  const manager = new TeamManager(fakeContext(), '');
  return (sender, msg) =>
    (manager as unknown as { handleChildMessage: (s: string, m: unknown) => Promise<void> }).handleChildMessage(
      sender,
      msg
    );
}

describe('teammate terminal record — parent owns both dimensions', () => {
  beforeEach(() => {
    MemoryStore.clearAll();
  });

  it('records the reason AND the delivery that the worker reported', async () => {
    MemoryStore.createTeammate('t1', 'coder', 'do the thing');

    await newManager()('t1', { type: 'terminal_reason', reason: 'completed', delivery: 'failed' });

    const teammate = MemoryStore.getTeammate('t1');
    // The phase DID complete — the worker decided so — while its report never
    // reached the lead. Flattening these into one field would lose one of them.
    expect(teammate?.terminalReason).toBe('completed');
    expect(teammate?.terminalDelivery).toBe('failed');
  });

  it('a new working phase clears BOTH, so a crash cannot inherit a completed phase', async () => {
    MemoryStore.createTeammate('t1', 'coder', 'phase A');
    const handle = newManager();

    await handle('t1', { type: 'terminal_reason', reason: 'completed', delivery: 'delivered' });
    await handle('t1', { type: 'status', status: 'idle' });
    expect(MemoryStore.getTeammate('t1')?.terminalReason).toBe('completed');

    // Phase B begins — the previous phase's outcome is no longer about anything.
    await handle('t1', { type: 'status', status: 'working' });
    expect(MemoryStore.getTeammate('t1')?.terminalReason).toBeUndefined();
    expect(MemoryStore.getTeammate('t1')?.terminalDelivery).toBeUndefined();

    // Phase B crashes. Nothing is recorded, and nothing STALE is left behind.
    await handle('t1', { type: 'status', status: 'failed' });
    expect(MemoryStore.getTeammate('t1')?.terminalReason).toBeUndefined();
  });

  it('rejects an unknown reason or delivery instead of storing a half-truth', async () => {
    MemoryStore.createTeammate('t1', 'coder', 'x');
    const handle = newManager();

    await handle('t1', { type: 'terminal_reason', reason: 'completed', delivery: 'maybe' });
    expect(MemoryStore.getTeammate('t1')?.terminalReason).toBeUndefined();
    expect(MemoryStore.getTeammate('t1')?.terminalDelivery).toBeUndefined();

    await handle('t1', { type: 'terminal_reason', reason: 'finished', delivery: 'delivered' });
    expect(MemoryStore.getTeammate('t1')?.terminalReason).toBeUndefined();
  });
});
