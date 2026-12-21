/**
 * tm_await.ts - Wait for teammate(s) to finish
 *
 * Scope: ['main'] - Only lead agent can await teammates
 */

import type { ToolDefinition, AgentContext, TeammateTerminalReason, TeammateDelivery } from '../types.js';

/**
 * Longest single slice handed to awaitTeammates when a budget is in play.
 * Small enough that a fresh `mail_to(eta=…)` lands within a minute (so an
 * extension is honoured), large enough that a long budget costs one poll a
 * minute instead of a busy loop.
 */
const ETA_SLICE_MS = 60_000;

/** Wait bound used when neither an explicit `timeout` nor a declared ETA exists. */
const DEFAULT_TIMEOUT_MS = 300_000;

export const tmAwaitTool: ToolDefinition = {
  name: 'tm_await',
  description:
    'Block until teammate(s) finish their task. Prefer NOT to use — let teammates work asynchronously. When no `timeout` is given, the bound is the budget the teammate declared with mail_to(eta=…), or 5 minutes if it never declared one.',
  input_schema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Teammate name to wait for; if omitted, waits for all.'
      },
      timeout: {
        type: 'number',
        description: `Hard bound in milliseconds. Omit it to follow the declared ETA instead (falling back to ${DEFAULT_TIMEOUT_MS} = 5 min when none was declared).`
      }
    },
    required: []
  },
  scope: ['main'],
  handler: async (ctx: AgentContext, args: Record<string, unknown>): Promise<string> => {
    const name = args.name as string | undefined;
    // "defaults to the teammate's ETA" means exactly that: an EXPLICIT timeout
    // wins, and only an omitted one defers to the declared budget.
    const explicitTimeout = typeof args.timeout === 'number' ? args.timeout : undefined;

    try {
      if (name) {
        // Check if teammate exists
        const teammate = ctx.team.getTeammate(name);
        if (!teammate) {
          return `Error: Teammate '${name}' not found`;
        }
      } else if (ctx.team.listTeammates().length === 0) {
        return 'No teammates to wait for. Create teammates with tm_create first.';
      }

      // The participant set is captured BEFORE the wait, as a snapshot of the
      // whole roster — NOT a filter on `working`. Two shapes make that filter
      // wrong, and both were observed:
      //   * after the wait, `all done` fires exactly when nobody is working, so
      //     every participant is already idle and the set is EMPTY;
      //   * before the wait, a `tm_create` immediately followed by `tm_await`
      //     can catch the teammate before its first `working` status arrives.
      //
      // CONTRACT: a teammate is a participant of this wait when, at the moment
      // the wait returns, it is still working OR its record changed during the
      // wait (status flip, or a terminal reason that was not there before). A
      // teammate that had ALREADY ended a phase — with the same reason — before
      // the call was never part of this wait and is not reported, whatever its
      // status column says. A NAMED wait reports just that one.
      const before = new Map(
        (name ? ctx.team.listTeammates().filter((t) => t.name === name) : ctx.team.listTeammates()).map((t) => [
          t.name,
          t
        ])
      );

      const reason = await waitInSlices(ctx, name, explicitTimeout);
      // INV-5: a timeout must be diagnosable. "Timeout waiting for teammates"
      // alone leaves the lead unable to tell a slow teammate from a silent one
      // — and the silent one is exactly the case where the phase-complete mail
      // never arrived. Attach each waited-for teammate's status and declared
      // deadline so the lead can decide between waiting, mailing, and removing.
      //
      // 'all done' is the other receipt that has to be diagnosable: it is
      // raised by `enterIdleState` for EVERY terminal branch (parent/team.ts),
      // so a teammate that gave up after N empty turns reports exactly like one
      // that finished its work. Attach the recorded terminal reason so the lead
      // can tell "completed" from "blocked" from "gave up".
      const participants = [...before.keys()].filter((n) => {
        const now = ctx.team.getTeammate(n);
        if (!now) return false;
        const was = before.get(n);
        // Still working: the wait is about it even if nothing moved yet.
        if (now.status === 'working') return true;
        // Changed state during the wait (working -> idle, crash, ...).
        if (now.status !== was?.status) return true;
        // Ended a NEW phase during the wait: the reason differs from the one it
        // carried when the call was made.
        return !!now.terminalReason && now.terminalReason !== was?.terminalReason;
      });
      const receipt =
        reason === 'timeout'
          ? teammateEvidence(ctx, name)
          : reason === 'all done'
            ? terminalReceipt(ctx, participants)
            : '';
      return reasonToMessage(reason) + receipt;
    } catch (error: unknown) {
      const err = error as Error;
      ctx.core.brief('error', 'tm_await', err.message);
      return `Error: ${err.message}`;
    }
  }
};

/**
 * Wait for teammate(s), re-reading the declared budget between slices.
 *
 * `awaitTeammates` bounds a single call by `timeoutMs`; it has no notion of a
 * teammate extending its own budget mid-wait. Polling in slices closes that
 * gap: each slice is at most {@link ETA_SLICE_MS}, and the deadline is
 * re-derived from the teammate's LATEST `mail_to(eta=…)` before every slice,
 * so an extension lengthens the wait and a crash ends it on the next tick.
 *
 * The bound for one slice is the remaining time until the declared deadline.
 * A deadline already in the past carries no information (a teammate that
 * declared 2 minutes and ran 5 is still running), so it stops being a bound at
 * all — `printTeam` says the same thing when it annotates an elapsed budget as
 * "not about to terminate".
 */
async function waitInSlices(
  ctx: AgentContext,
  name: string | undefined,
  explicitTimeout: number | undefined
): Promise<string> {
  /**
   * Latest deadline a working teammate declared, or 0 when nobody declared one
   * (or every declared one has already elapsed — an expired budget says nothing
   * about whether the teammate is still running).
   */
  const declaredDeadline = (): number => {
    const scoped = name ? ctx.team.listTeammates().filter((t) => t.name === name) : ctx.team.listTeammates();
    let latest = 0;
    for (const t of scoped) {
      if (t.status !== 'working') continue;
      const deadline = ctx.team.getTeammateEtaDeadline(t.name);
      if (deadline !== undefined && deadline > latest) latest = deadline;
    }
    return latest > Date.now() ? latest : 0;
  };

  // An explicit timeout is a HARD bound: exactly one call, and the answer is
  // returned verbatim. Nothing a teammate declares can move it.
  if (explicitTimeout !== undefined) {
    return ctx.team.awaitTeammates({ name, timeoutMs: explicitTimeout });
  }

  // No explicit bound: follow the declared budget. One absolute deadline that
  // every slice is measured against, so the loop always makes progress — a
  // slice is `min(deadline - now, ETA_SLICE_MS)`, which strictly shrinks as
  // the clock advances.
  let deadline = declaredDeadline() || Date.now() + DEFAULT_TIMEOUT_MS;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return 'timeout';

    const reason = await ctx.team.awaitTeammates({ name, timeoutMs: Math.min(remaining, ETA_SLICE_MS) });
    // Any real event ends the wait; only 'timeout' means "nothing happened yet".
    if (reason !== 'timeout') return reason;
    const declared = declaredDeadline();
    if (declared > deadline) deadline = declared;
  }
}

/**
 * Liveness evidence for the waited-for teammates, appended to a timeout receipt.
 *
 * Reports `status` (working / idle / holding / failed) and the declared deadline
 * (`getTeammateEtaDeadline`, already formatted) — the two facts that separate
 * "still working but slow" from "never mailed completion". A teammate with no
 * declared deadline is spelled out, because "no eta" is the exact symptom of a
 * phase-complete mail that will never arrive.
 */
function teammateEvidence(ctx: AgentContext, name: string | undefined): string {
  const scoped = name ? ctx.team.listTeammates().filter((t) => t.name === name) : ctx.team.listTeammates();
  if (scoped.length === 0) return '';
  const lines = scoped.map((t) => {
    const deadline = ctx.team.getTeammateEtaDeadline(t.name);
    const budget =
      deadline === undefined
        ? 'no ETA declared (mail_to(eta=…) never accepted)'
        : `${deadline <= Date.now() ? 'ETA elapsed' : 'ETA'} at ${new Date(deadline).toISOString()}`;
    return `- ${t.name}: status=${t.status}, ${budget}`;
  });
  return (
    `\nWaited-for teammates at timeout:\n${lines.join('\n')}\n` +
    `A teammate still 'working' without a fresh ETA may be emitting text-only turns — mail it an explicit instruction, ` +
    `or tm_remove it to release the name.`
  );
}

/**
 * Terminal-reason receipt appended to the `'all done'` result.
 *
 * `'all done'` is a liveness verdict, not an outcome: it fires for every
 * terminal branch, including a teammate that gave up after exhausting its
 * empty-turn retries or one that was blocked after too many text-only turns.
 * Only `terminalReason` separates those from a genuine completion, so the lead
 * gets the recorded reason per teammate instead of inferring it from `status`.
 *
 * A teammate reported here without a reason is spelled out rather than
 * silently omitted (an old worker row, or a terminal branch that skipped the
 * write) — silence would read as "completed".
 */
function terminalReceipt(ctx: AgentContext, scope: string[] | undefined): string {
  const all = ctx.team.listTeammates();
  const scoped = scope ? all.filter((t) => scope.includes(t.name)) : all;
  if (scoped.length === 0) return '';
  const lines = scoped.map(
    (t) =>
      `- ${t.name}: ${terminalReasonText(t.terminalReason)}${deliveryText(t.terminalDelivery)} (status=${t.status})`
  );
  const completed = scoped.filter((t) => t.terminalReason === 'completed').length;
  const delivered = scoped.filter((t) => t.terminalReason === 'completed' && t.terminalDelivery === 'delivered').length;
  const undelivered = scoped.filter((t) => t.terminalReason === 'completed' && t.terminalDelivery === 'failed').length;
  const unfinished = scoped.length - completed;
  // "No delivery recorded" is NOT delivery: it is the absence of the fact. A
  // verdict that reads it as success would contradict its own per-teammate
  // lines, claiming the report reached the lead while the detail says nothing
  // is known — the exact false success this record exists to prevent.
  const verdict =
    unfinished > 0
      ? `${completed} of ${scoped.length} teammates completed; ${unfinished} ended WITHOUT completing — ` +
        'inspect the reason above before treating the phase as delivered.'
      : undelivered > 0
        ? `${completed} teammate(s) completed, but only ${delivered} report(s) were DELIVERED and ` +
          `${undelivered} FAILED to reach you — the work is reported as done yet its result never arrived. ` +
          'Ask for the report again.'
        : delivered < completed
          ? `${completed} teammate(s) completed; delivery is UNRECORDED for ${completed - delivered} of them, ` +
            'so whether the result reached you is unknown. Read the report before relying on it.'
          : 'Every waited-for teammate completed its phase and its report reached you.';
  return `\nTerminal outcomes:\n${lines.join('\n')}\n${verdict}`;
}

/**
 * Whether the report for a recorded outcome reached the lead's mailbox.
 *
 * A separate sentence from the outcome on purpose: a completed phase whose
 * mail failed is still completed work, but its deliverable never arrived — the
 * lead must be able to act on the second fact without doubting the first.
 */
function deliveryText(delivery: TeammateDelivery | undefined): string {
  switch (delivery) {
    case 'delivered':
      return '';
    case 'failed':
      return ' — its report was NOT DELIVERED to your mailbox';
    default:
      return ' (no delivery recorded)';
  }
}

/** Human wording for a recorded terminal reason (and for its absence). */
function terminalReasonText(reason: TeammateTerminalReason | undefined): string {
  switch (reason) {
    case 'completed':
      return 'completed';
    case 'blocked':
      return 'blocked (stopped after N turns with no tool call)';
    case 'gave_up':
      return 'gave up (empty-turn retries exhausted)';
    default:
      return 'no terminal reason recorded — treat as unfinished';
  }
}

/** Map a TeammateWaitReason to a user-facing message. */
function reasonToMessage(reason: string): string {
  switch (reason) {
    case 'all done':
      return 'All teammates finished their work.';
    case 'failed':
      return 'A teammate crashed (status: failed). Run tm_remove on it to release the name, then decide whether to respawn.';
    case 'holding':
      return 'A teammate has a question waiting for response.';
    case 'mail':
      return 'New mail arrived.';
    case 'steering':
      return 'A WebUI steering note is waiting.';
    case 'esc':
      return 'Wait interrupted by ESC.';
    case 'timeout':
      return 'Timeout waiting for teammates to finish.';
    default:
      return `Unknown result: ${reason}`;
  }
}
