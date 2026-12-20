/**
 * teammate-worker-liveness.test.ts — source-shape assertions for the teammate
 * loop's terminal-state guarantees.
 *
 * `teammate-worker.ts` is a process entry point (it owns an IPC link, a
 * triologue file and a model loop), so it cannot be instantiated in a unit
 * test. What CAN be pinned is the ORDER AND GATING of its no-tool-call branch,
 * which is exactly what the defect was about: a reminder that sat in front of
 * the completion exit and re-entered itself forever whenever the model could
 * not (or was told not to) call mail_to.
 *
 * Each assertion fails on the pre-fix source shape, so the file is a
 * regression gate, not documentation of the current text.
 */

import { describe, it, expect } from 'vite-plus/test';
import * as fs from 'fs';
import * as path from 'path';

const WORKER_PATH = path.join(process.cwd(), 'src/context/teammate-worker.ts');
const worker = fs.readFileSync(WORKER_PATH, 'utf-8');

/** Index of `needle`, asserting it exists exactly once so order is meaningful. */
function at(needle: string): number {
  const first = worker.indexOf(needle);
  expect(first, `missing anchor: ${needle}`).toBeGreaterThanOrEqual(0);
  expect(worker.indexOf(needle, first + 1), `duplicated anchor: ${needle}`).toBe(-1);
  return first;
}

describe('teammate-worker — liveness of the no-tool-call branch', () => {
  it('declares the bounded-reminder constants', () => {
    expect(worker).toContain('const MAX_BUDGET_NUDGES = 3;');
    expect(worker).toContain('const MAX_NO_TOOL_STREAK = 4;');
  });

  it('finishes BEFORE it nudges: the completion exit does not depend on budgetSent', () => {
    // The completion mail and the idle transition are the terminal state; the
    // budget reminder may only follow them, and must not gate them.
    const completion = at('if (!ctx.todo.hasOpenTodo()) {\n          // No open todos');
    const budgetNudge = at('budgetNudges < MAX_BUDGET_NUDGES');
    expect(completion).toBeLessThan(budgetNudge);

    // The old shape — "if (!budgetSent) { REMINDER } else if (!hasOpenTodo())"
    // — put the reminder first. The bare `if (!budgetSent) {` that opened it may
    // not survive; only the `!budgetSent && budgetNudges < MAX_…` cap may start
    // a line. (A trailing `} else if (!budgetSent)` is the saturating branch's
    // SYSTEM notice, which is intentional.)
    expect(worker).not.toMatch(/^\s{8}if \(!budgetSent\) \{/m);
    expect(worker).not.toMatch(/budgetSent\s*&&\s*!ctx\.todo\.hasOpenTodo\(\)/);
  });

  it('the budget reminder saturates and falls through instead of looping', () => {
    // `budgetNudges++` without a cap, or a `continue` straight after the note,
    // would restore the self-loop this test exists to prevent.
    const block = worker.slice(at('budgetNudges < MAX_BUDGET_NUDGES'), at('// Tool calls present — this is forward progress'));
    expect(block).toContain('budgetNudges++;');
    // The saturating branch injects at most one note; the terminal-state
    // decision was already taken above it.
    expect(block.match(/triologue\.note\(/g)?.length).toBe(3);
  });

  it('an open-todo text-only turn is bounded and ends in enterIdleState', () => {
    const streakCheck = at('if (noToolStreak > MAX_NO_TOOL_STREAK)');
    const idleInside = worker.indexOf('enterIdleState(triologue)', streakCheck);
    expect(idleInside).toBeGreaterThan(streakCheck);
    // Re-armed before the idle so a later phase woken by mail is not forced
    // idle on its first turn.
    expect(worker.slice(streakCheck, idleInside)).toContain('noToolStreak = 0;');
  });

  it('the open-todo cap mails the lead BEFORE it idles (the terminal state is observable)', () => {
    // `enterIdleState` only flips the status; a lead inside tm_await learns
    // nothing from it. The model's OpenTodoAtCap requires the cap to emit the
    // completion mail and then idle, so the order is pinned here.
    const streakCheck = at('if (noToolStreak > MAX_NO_TOOL_STREAK)');
    const mail = worker.indexOf("'Teammate phase blocked'", streakCheck);
    const idleInside = worker.indexOf('enterIdleState(triologue)', streakCheck);
    expect(mail).toBeGreaterThan(streakCheck);
    expect(idleInside).toBeGreaterThan(mail);
    // The title must distinguish "blocked" from the completion path's
    // "Teammate phase completed": the lead treats them differently.
    expect(worker).toContain("ctx.team.mailTo('lead', 'Teammate phase completed'");
    expect(worker).not.toMatch(/mailTo\('lead', 'Teammate phase completed',[\s\S]{0,400}blocked/);
  });

  it('the heartbeat is gated on workStarted, and says so when no budget was declared', () => {
    expect(worker).not.toContain('if (budgetSent && Date.now() - lastHeartbeatTime');
    expect(worker).toContain('if (workStarted && Date.now() - lastHeartbeatTime >= HEARTBEAT_INTERVAL_MS)');
    expect(worker).toContain("const budget = budgetSent ? '' : ', budget not declared';");
    // workStarted flips at the top of the main loop, before any mail_to can run.
    // (`while (!shutdownRequested)` also opens the idle poller, so the flag's
    // position is what distinguishes the two loops, not the anchor's count.)
    const loopTop = worker.indexOf('while (!shutdownRequested) {');
    const flag = worker.indexOf('workStarted = true;', loopTop);
    expect(flag).toBeGreaterThan(loopTop);
    expect(flag).toBeLessThan(at('if (ctx.todo.hasOpenTodo()) {\n        const currentTodoState'));
  });

  it('a rejected mail_to does not latch budgetSent', () => {
    // mail_to.ts returns without emitting eta_update for a missing,
    // non-integer or out-of-range eta; latching on it would hide the missing
    // budget from both the nudge and the heartbeat.
    expect(worker).toContain("if (toolName === 'mail_to' && !isErrorResult(output)) {");
    expect(worker).not.toContain("if (toolName === 'mail_to') {\n            const eta = args?.eta");
  });
});
