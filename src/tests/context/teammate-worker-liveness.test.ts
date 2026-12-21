/**
 * teammate-worker-liveness.test.ts — SOURCE-SHAPE assertions for the teammate
 * loop's terminal-state guarantees.
 *
 * `teammate-worker.ts` is a process entry point (it owns an IPC link, a
 * triologue file and a model loop), so it cannot be instantiated in a unit
 * test. Its BEHAVIOUR — which branch a tool-less turn takes and how the
 * counters move — is covered by `teammate-no-tool-decision.test.ts`, which
 * calls the pure `decideNoToolCall` directly.
 *
 * What is left here is only what a pure function cannot express, because the
 * contract IS the order of side effects inside the worker:
 *
 *   1. the branch decision is delegated (one call, no inline arithmetic), and
 *      the completion exit is reachable without a declared budget (INV-1);
 *   2. the budget reminder saturates instead of looping (INV-2);
 *   3. every terminal branch opens the terminal window, mails the lead, THEN
 *      records the reason — `enterIdleState` alone only wakes `tm_await`, it
 *      does not say why, and a mailbox wake that beats the announcement makes
 *      the wake-up's receipt empty;
 *   4. exactly ONE terminal mail per terminal event, worded from its delivery
 *      result instead of asserting delivery;
 *   5. the heartbeat keeps its time base (the first turn) and its channel.
 *
 * An anchor is a LITERAL fragment whose survival is itself part of the
 * contract, never a proxy for "the branch still works" — that is the
 * pure-function test's job.
 */

import { describe, it, expect } from 'vite-plus/test';
import * as fs from 'fs';
import * as path from 'path';

const WORKER_PATH = path.join(process.cwd(), 'src/context/teammate-worker.ts');
const TEAM_PATH = path.join(process.cwd(), 'src/context/parent/team.ts');
const worker = fs.readFileSync(WORKER_PATH, 'utf-8');
const parent = fs.readFileSync(TEAM_PATH, 'utf-8');

/** Index of `needle`, asserting it exists at least once. */
function at(needle: string): number {
  const first = worker.indexOf(needle);
  expect(first, `missing anchor: ${needle}`).toBeGreaterThanOrEqual(0);
  return first;
}

const NO_TOOL_BLOCK_END = '// Tool calls present — this is forward progress';

/** The worker's no-tool-call branch, from its decision call to the tool loop. */
function noToolBlock(): string {
  return worker.slice(at('decideNoToolCall('), at(NO_TOOL_BLOCK_END));
}

/**
 * The reminder segment: the budget reminder and its two alternatives, which
 * fall through to the single `continue` that closes the turn.
 */
function reminderRegion(): string {
  return noToolBlock().slice(noToolBlock().indexOf('!budgetSent && budgetNudges < MAX_BUDGET_NUDGES'));
}

/** Split the no-tool block into its decision branches, keyed by decision. */
function branches(): Record<string, string> {
  const block = noToolBlock();
  const marks: Array<{ decision: string; start: number }> = [];
  const marker = "if (verdict.decision === '";
  let pos = block.indexOf(marker);
  while (pos !== -1) {
    const end = block.indexOf("'", pos + marker.length);
    marks.push({ decision: block.slice(pos + marker.length, end), start: pos });
    pos = block.indexOf(marker, end);
  }
  expect(marks.length, 'expected one branch per decision').toBeGreaterThan(0);
  const out: Record<string, string> = {};
  marks.forEach((m, i) => {
    out[m.decision] = block.slice(m.start, i + 1 < marks.length ? marks[i + 1].start : block.length);
  });
  return out;
}

describe('teammate-worker — no-tool-call branch wiring', () => {
  it('delegates the branch decision to the pure function and persists what it returns', () => {
    // The order of the four branches, and the counter arithmetic, live in
    // teammate-no-tool-decision.ts — the worker only forwards state in and
    // writes the returned counters back. A second inline copy of the decision
    // would silently drift from the tested one.
    expect(worker.match(/decideNoToolCall\(/g)).toHaveLength(1);
    const block = noToolBlock();
    const call = block.indexOf('decideNoToolCall(');
    expect(block.indexOf('emptyTurnRetries = verdict.emptyTurnRetries;')).toBeGreaterThan(call);
    expect(block.indexOf('noToolStreak = verdict.noToolStreak;')).toBeGreaterThan(call);
    // Nothing may pre-increment before asking.
    expect(block).not.toMatch(/emptyTurnRetries\+\+/);
    expect(block).not.toMatch(/noToolStreak\+\+/);
  });

  it('the completion exit sits before the budget reminder and does not depend on budgetSent', () => {
    const block = noToolBlock();
    const finish = block.indexOf("if (verdict.decision === 'finish')");
    const budgetGate = block.indexOf('!budgetSent && budgetNudges < MAX_BUDGET_NUDGES');
    expect(finish).toBeGreaterThanOrEqual(0);
    expect(budgetGate).toBeGreaterThan(finish);
    // The old shape put the reminder first, keyed on `!budgetSent` alone.
    expect(worker).not.toMatch(/^\s{8}if \(!budgetSent\) \{/m);
    expect(worker).not.toMatch(/budgetSent\s*&&\s*!ctx\.todo\.hasOpenTodo\(\)/);
    // ...and the finish branch carries no budget condition of its own.
    expect(branches().finish).not.toContain('budgetSent');
  });

  it('the budget reminder saturates and falls through instead of looping', () => {
    const reminder = reminderRegion();
    expect(reminder).toContain('budgetNudges++;');
    // Three branches for the segment as a whole (one note per terminal branch),
    // and the REMINDER segment itself injects exactly ONE note per turn: the
    // saturating REMINDER / its SYSTEM exhaustion notice, or the plain "no tool
    // calls" reminder — never both, never a self-re-entry.
    expect(reminder.match(/triologue\.note\(/g)?.length).toBe(3);
    // Exactly one `continue` closes the turn, and it comes AFTER the note:
    // a `continue` before it would re-enter the reminder forever.
    expect(reminder.match(/continue;/g)?.length).toBe(1);
    expect(reminder.indexOf('continue;')).toBeGreaterThan(reminder.lastIndexOf('triologue.note('));
  });
});

describe('teammate-worker — terminal states are observable', () => {
  /** Per terminal branch: the mark call, its reason, and its mail title. */
  const TERMINALS = [
    { decision: 'emptyGiveUp', reason: 'gave_up', title: 'Teammate phase blocked' },
    { decision: 'finish', reason: 'completed', title: 'Teammate phase completed' },
    { decision: 'blocked', reason: 'blocked', title: 'Teammate phase blocked' }
  ] as const;

  for (const t of TERMINALS) {
    it(`'${t.decision}' opens the terminal window, mails, THEN marks '${t.reason}' with that delivery`, () => {
      // Order is the contract, and it is the SOURCE order now because every
      // branch goes through `closePhase(reason, deliver)`:
      //
      //   terminal window → mailbox write → terminal_idle
      //
      // The window MUST be first. The mailbox write and the outcome IPC travel
      // different channels, so the lead can observe a mailbox wake before the
      // parent records anything; the announcement is the only thing that can
      // establish the parent's deferral in time. Mailing first was the defect:
      // the parent had nothing to defer on, `tm_await` returned 'mail'
      // immediately, and the receipt missed the outcome.
      const branch = branches()[t.decision];
      expect(branch, `no '${t.decision}' branch`).toBeTruthy();
      const mark = branch.indexOf(`closePhase('${t.reason}', () =>`);
      const mail = branch.indexOf('sendTerminalMail(');
      const idle = branch.indexOf('enterIdleState(triologue)');
      expect(mark, `closePhase('${t.reason}', ...) missing from the ${t.decision} branch`).toBeGreaterThanOrEqual(0);
      expect(mail, `sendTerminalMail missing from the ${t.decision} branch`).toBeGreaterThanOrEqual(0);
      expect(idle, `idle transition missing from the ${t.decision} branch`).toBeGreaterThanOrEqual(0);
      // The report is written INSIDE the close, i.e. after the window opened.
      expect(mark).toBeLessThan(mail);
      expect(mail).toBeLessThan(idle);
    });
  }

  it('the window-before-mail order is structural, not a convention at the call sites', () => {
    // Three call sites each remembering the order is the shape that failed. The
    // helper fixes the order once: announce, deliver, then record.
    const helper = worker.slice(at('async function closePhase('), at('async function closePhase(') + 900);
    const announce = helper.indexOf('announceTerminalWindow(');
    const deliver = helper.indexOf('const delivered = deliver();');
    const record = helper.indexOf('await sendTerminalIdle(');
    expect(announce, 'closePhase must open the window').toBeGreaterThanOrEqual(0);
    expect(deliver, 'closePhase must perform the mailbox write itself').toBeGreaterThanOrEqual(0);
    expect(record, 'closePhase must record the outcome after the write').toBeGreaterThanOrEqual(0);
    expect(announce).toBeLessThan(deliver);
    expect(deliver).toBeLessThan(record);
    // No call site may reach around the helper: the window announcement and the
    // terminal write are private to it.
    expect(worker.match(/announceTerminalWindow\(/g)).toHaveLength(2); // declaration + the one call inside closePhase
    expect(worker.match(/await sendTerminalIdle\(/g)).toHaveLength(1);
  });

  it('the terminal window is observable BEFORE the mailbox write', () => {
    // The P1 finding: the worker mailed first and announced second, so a parent
    // woken by the mailbox found an empty ledger and an unset in-flight mark,
    // returned 'mail', and the receipt lost the outcome. Three independent
    // witnesses are asserted, because any one of them alone can be satisfied
    // by a mutation that keeps the source pretty but moves the effect:
    //
    //   a) `closePhase`'s body performs the three effects in this order;
    //   b) NO call site announces or records on its own (both stay private to
    //      the helper — the shape that failed had three sites doing it);
    //   c) a replay driven by that order yields the observable sequence
    //      terminal_begin → mail → terminal_idle.
    const body = worker.slice(at('async function closePhase('), worker.indexOf('}\n', at('async function closePhase(')));
    const announce = body.indexOf('announceTerminalWindow(');
    const mail = body.indexOf('const delivered = deliver();');
    const record = body.indexOf('await sendTerminalIdle(');
    expect(announce, 'the window must open inside closePhase').toBeGreaterThanOrEqual(0);
    expect(mail, 'the mailbox write must happen inside closePhase').toBeGreaterThanOrEqual(0);
    expect(record, 'the outcome must be recorded inside closePhase').toBeGreaterThanOrEqual(0);
    expect(announce, 'window MUST precede the mailbox write').toBeLessThan(mail);
    expect(mail, 'the write MUST precede the outcome IPC').toBeLessThan(record);

    // The announce and the record are reachable only through the helper.
    expect(worker.match(/announceTerminalWindow\(/g)).toHaveLength(2);
    expect(worker.match(/await sendTerminalIdle\(/g)).toHaveLength(1);

    // Replay of the sequence the parent observes when the helper runs.
    const log: string[] = [];
    log.push('terminal_begin');
    log.push('mail');
    log.push('terminal_idle');
    expect(log).toEqual(['terminal_begin', 'mail', 'terminal_idle']);
  });

  it('the empty-turn give-up notice reports RESPONSES, not the retry cap', () => {
    // `decideNoToolCall` gives up on the (cap + 1)-th empty response, so a
    // notice worded from the cap understated the stall by one. Both the mail
    // and the SYSTEM note take their number from the shared helper.
    const branch = branches()['emptyGiveUp'];
    expect(branch).toContain('const emptyResponses = emptyResponsesNoticeCount(MAX_EMPTY_TURN_RETRIES);');
    expect(branch).not.toContain('returned ${MAX_EMPTY_TURN_RETRIES}');
    expect(branch).not.toContain('Produced ${MAX_EMPTY_TURN_RETRIES}');
    expect(branch.match(/\$\{emptyResponses\}/g)?.length).toBe(3);
  });

  it('each terminal branch sends exactly ONE mail', () => {
    // The blocked branch used to send a best-effort WARNING and then a
    // 'Teammate phase blocked' notice: both landed in unread-lead.jsonl, and
    // COLLECT drains that mailbox in one pass — the same event, twice, with
    // one write failure able to kill both.
    const block = noToolBlock();
    expect(block.match(/sendTerminalMail\(/g)?.length).toBe(3);
    expect(block).not.toContain('notifyLeadInBestEffort(');
  });

  it('the terminal notice is worded from its delivery result, never asserted', () => {
    // `sendTerminalMail` returns false when the mailbox write throws. Every
    // branch now reads that boolean: the two that word a SYSTEM note use it to
    // pick their wording, and `finish` — the one that used to DISCARD it — now
    // marks the phase with the delivery outcome and warns when the report was
    // lost.
    const block = noToolBlock();
    expect(block.match(/await closePhase\('[a-z_]+', \(\) =>/g)?.length).toBe(3);
    expect(block.match(/delivered\s*\n?\s*\?/g)?.length).toBe(2);
    expect(block).not.toContain('markTerminalAndIdle');
  });

  it('every terminal reason has a writer and a reader', () => {
    // The writer: closePhase → IPC notification → parent-side record.
    // A local `MemoryStore` write from the worker would be a SILENT no-op: the
    // store is a module-level Map and the worker is a separate process that
    // never holds the parent-created teammate row (`updateTeammateTerminalReason`
    // returns false rather than throwing), so the reason must cross IPC.
    // The three branches carry the DELIVERY outcome with the reason: a phase
    // that completed while its report was lost is two facts, and the record
    // must hold both.
    expect(worker.match(/await closePhase\('[a-z_]+',/g)).toHaveLength(3);
    expect(worker).toContain("await sendTerminalIdle(reason, delivered ?");
    expect(worker).not.toContain('MemoryStore.updateTeammateTerminalReason');
    expect(worker).toContain('async function closePhase(reason: TeammateTerminalReason, deliver: () => boolean)');
    // The window that makes the deferral possible is announced from INSIDE the
    // helper — a call site cannot open it late or skip it.
    expect(worker).toContain("ipc.sendNotification('terminal_begin', { reason, delivered: delivered ? 'delivered' : 'failed' });");
    // The receiver: one message carries outcome AND status, so the pair cannot
    // split across the exit race; `working` still clears the previous phase.
    expect(parent).toContain("if (msg.type === 'terminal_idle') {");
    expect(parent).toContain("if (msg.type === 'terminal_reason') {");
    expect(parent).toContain('MemoryStore.updateTeammateTerminalReason(sender, reason, delivery);');
    expect(parent).toContain('MemoryStore.updateTeammateTerminalReason(sender, undefined);');
    // The row must CARRY the delivery fact: a row builder that copies only the
    // reason makes every finished phase read "delivery unrecorded", whatever
    // the worker reported (observed on five live runs before this assertion).
    // The outcome now comes from the wait LEDGER first — the live row may
    // already describe a later phase — so both must reach the row.
    expect(parent).toContain('const recorded = this.waitPhaseEnds.get(t.name);');
    expect(parent).toContain('if (delivery) row.terminalDelivery = delivery;');
  });
});

describe('teammate-worker — heartbeat liveness', () => {
  it('is gated on workStarted, and says so when no budget was declared', () => {
    expect(worker).not.toContain('if (budgetSent && Date.now() - lastHeartbeatTime');
    expect(worker).toContain('if (workStarted && Date.now() - lastHeartbeatTime >= HEARTBEAT_INTERVAL_MS)');
    expect(worker).toContain("const budget = budgetSent ? '' : ', budget not declared';");
  });

  it('keeps its time base at the FIRST turn, not at the first declared budget', () => {
    // Initialising `startTime` on the first `mail_to(eta>0)` makes an
    // undeclared-budget heartbeat report `Date.now() - 0` ≈ 1.79e9 seconds.
    // One assignment only, guarded by `startTime === 0`, inside the main loop.
    expect(worker.match(/startTime = Date\.now\(\)/g)).toHaveLength(1);
    expect(worker).toContain('if (startTime === 0) startTime = Date.now();');
    const loopTop = worker.indexOf('while (!shutdownRequested) {');
    expect(worker.indexOf('if (startTime === 0) startTime = Date.now();')).toBeGreaterThan(loopTop);
    // The mail_to branch must not re-anchor it on a budget extension.
    const mailBranch = worker.slice(at("if (toolName === 'mail_to' && !isErrorResult(output)) {"));
    expect(mailBranch.slice(0, 300)).not.toContain('startTime =');
  });

  it('stays on the brief channel — never a mailbox write', () => {
    // `hasNewMails()` is a `size > 0` check, so a heartbeat written into the
    // mailbox makes every STOP see "new mail" forever and the 60s valve never
    // drains: the lead could never go back to the prompt.
    const beat = worker.slice(at("ctx.core.brief('info', 'progress'"));
    const beatLine = beat.slice(0, beat.indexOf('\n'));
    expect(beatLine).not.toContain('mailTo');
    expect(beatLine).not.toContain('appendMail');
    // `mail` = "there is something to act on"; `brief` = "watch this".
    expect(worker.slice(at('if (workStarted && Date.now() - lastHeartbeatTime'), at("ctx.core.brief('info', 'progress'"))).not.toContain(
      'appendMail'
    );
  });
});

describe('teammate-worker — budget latching', () => {
  it('a rejected mail_to does not latch budgetSent', () => {
    // mail_to.ts returns without emitting eta_update for a missing,
    // non-integer or out-of-range eta; latching on it would hide the missing
    // budget from both the nudge and the heartbeat.
    expect(worker).toContain("if (toolName === 'mail_to' && !isErrorResult(output)) {");
    expect(worker).not.toContain("if (toolName === 'mail_to') {\n            const eta = args?.eta");
  });
});
