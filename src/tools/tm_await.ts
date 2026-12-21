/**
 * tm_await.ts - Wait for teammate(s) to finish
 *
 * Scope: ['main'] - Only lead agent can await teammates
 */

import type { ToolDefinition, AgentContext, TeammateTerminalReason, TeammateDelivery, WaitPhaseEnd } from '../types.js';
import { MAX_ALLOWED_NO_TOOL_TURNS_CAP } from '../context/teammate-no-tool-decision.js';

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
    // Identity of THIS wait's ledger interval. Hoisted above the `try` so the
    // `finally` can close exactly the interval this call opened: `escAware`
    // races the tool against ESC without cancelling it, so an aborted wait
    // keeps running in the background — its late finalisation must not close a
    // newer wait's interval, and the token is what makes that impossible.
    let waitToken: number | undefined;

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

      // Participation is REPORTED BY THE PARENT, never reconstructed here.
      //
      // Three reconstructions were tried and each one failed on a real shape:
      // filtering `working` after the wait (empty — `all done` fires exactly
      // when nobody works), filtering before it (empty right after
      // `tm_create`), and comparing terminal reasons (blind to a phase whose
      // outcome equals the previous phase's — `idle(completed) → working →
      // idle(completed)` leaves an identical row). A returned row cannot carry
      // the history of the interval; only the parent, which receives every
      // completion as it arrives, can. So the parent keeps a ledger and this
      // scope projects it.
      waitToken = ctx.team.beginWaitLedger(name);
      const reason = await waitInSlices(ctx, name, explicitTimeout, waitToken);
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
      // The receipt is projected from the ledger the parent filled while this
      // wait ran — never from a comparison of roster rows, and never read
      // BEFORE the parent has had a chance to record. The ledger keeps its
      // entries until the NEXT wait resets it, so nothing here clears it.
      //
      // It is attached to `all done` AND to a `mail` wake: a teammate that ends
      // its phase WHILE mailing the lead produces both, and the mail edge is
      // the one that wins the race. Dropping the outcome there would lose the
      // very receipt the caller waited for.
      // A timeout and the record of what ALREADY ended are independent facts:
      // teammate A can finish (`blocked`) while B keeps working, and if A's
      // report never reached the mailbox there is no mail wake at all — the
      // wait runs to timeout holding A's outcome in the ledger. Reporting only
      // status and ETA there would tell the lead A is `idle` and leave it
      // unable to say whether A completed, blocked, or gave up.
      const phaseEnds = ctx.team.getWaitPhaseEnds();
      // A teammate whose ring overwrote records this side never admitted
      // cannot be summarised by the ledger: the phase that actually happened is
      // gone. The receipt must say "unobserved" for it, because silence from a
      // teammate with lost history is NOT evidence that nothing happened
      // (`RingSync` `lossIsRecorded`) — and only the reader knows its cursor
      // fell below the floor.
      const lost = ctx.team.getLostHistory();
      // The interval closes HERE — on every path, including an exception from
      // the wait itself (the `finally` below is the backstop): it stops
      // accepting new events (a phase that ends after this call belongs to no
      // wait) while keeping what it already recorded.
      ctx.team.endWaitInterval(waitToken);
      const terminal = terminalReceipt(
        new Map(ctx.team.listTeammates().map((t) => [t.name, t])),
        phaseEnds,
        lost,
        name
      );
      if (reason === 'timeout') return reasonToMessage(reason) + teammateEvidence(ctx, name) + terminal;
      return reasonToMessage(reason) + terminal;
    } catch (error: unknown) {
      const err = error as Error;
      ctx.core.brief('error', 'tm_await', err.message);
      return `Error: ${err.message}`;
    } finally {
      // The success path already closed the interval; this covers a THROW,
      // which would otherwise leave it OPEN and let later terminal events be
      // recorded into a wait that has already returned. The token makes a
      // re-close harmless and, more importantly, keeps an ABORTED wait (ESC
      // races the tool without cancelling it) from closing the interval a
      // later wait has since opened.
      ctx.team.endWaitInterval(waitToken);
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
  explicitTimeout: number | undefined,
  waitToken: number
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
    return ctx.team.awaitTeammates({ name, timeoutMs: explicitTimeout, waitToken });
  }

  // No explicit bound: follow the declared budget. One absolute deadline that
  // every slice is measured against, so the loop always makes progress — a
  // slice is `min(deadline - now, ETA_SLICE_MS)`, which strictly shrinks as
  // the clock advances.
  let deadline = declaredDeadline() || Date.now() + DEFAULT_TIMEOUT_MS;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return 'timeout';

    const reason = await ctx.team.awaitTeammates({
      name,
      timeoutMs: Math.min(remaining, ETA_SLICE_MS),
      waitToken
    });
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
 * TWO sources, in a fixed priority order:
 *
 *   1. The INTERVAL ledger (`waitPhaseEnds`) — what this wait watched end. It
 *      wins because the live row may already describe a LATER phase.
 *   2. The teammate ROW's own `terminalReason` — an outcome that ENDED before
 *      this wait began. `beginWaitLedger` clears the ledger, so a teammate
 *      that hit its cap and went `idle(blocked)` just before `tm_await` is
 *      otherwise invisible to the receipt, which then answers "All teammates
 *      finished their work." for a phase that was BLOCKED. The row's reason is
 *      a finished phase that has not restarted (a new phase clears it), so it
 *      is the authority for "this teammate is not simply done".
 *
 * A teammate in NEITHER source has no outcome this receipt can speak to, and
 * is spelled out rather than silently omitted (an old worker row, or a
 * terminal branch that skipped the write) — silence would read as "completed".
 */
function terminalReceipt(
  rows: ReadonlyMap<
    string,
    { status: string; terminalReason?: TeammateTerminalReason; terminalDelivery?: TeammateDelivery }
  >,
  waitPhaseEnds: WaitPhaseEnd[],
  lostHistory: readonly string[] = [],
  askedFor?: string
): string {
  // SCOPE applies to the lost set exactly as it applies to the row fallback
  // below: asking after ONE teammate must not report a bystander whose ring
  // dropped records, or the receipt answers a question the caller never asked
  // (the same leak the row fallback had).
  const scopedLost = askedFor === undefined ? lostHistory : lostHistory.filter((name) => name === askedFor);
  // A teammate whose ring overwrote records this side never admitted has a
  // phase the ledger CANNOT describe. Reported before (and independently of)
  // the outcomes, because "no phase end recorded" for such a teammate is not
  // "nothing happened" — it is "unobserved".
  const lost =
    scopedLost.length === 0
      ? ''
      : `\nUnobserved outcomes (state history overwritten before it reached you — the ring dropped ${scopedLost.length} teammate(s)' records):\n${scopedLost
          .map((name) => `- ${name}: UNOBSERVED — a phase may have ended without its outcome reaching you`)
          .join('\n')}\nDo not read their silence as "nothing happened"; re-run tm_await or ask them directly.`;

  // Per teammate: the interval ledger's entry wins; otherwise the row's own
  // recorded outcome stands in for a phase that ended BEFORE this wait.
  //
  // The ledger applies the wait's SCOPE (a NAMED wait only records its target);
  // the row fallback must apply the SAME scope, or asking after one teammate
  // would report every bystander that happens to be sitting on a finished
  // phase.
  const byName = new Map<string, { reason?: TeammateTerminalReason; delivery?: TeammateDelivery }>();
  for (const end of waitPhaseEnds) byName.set(end.name, { reason: end.reason, delivery: end.delivery });
  for (const [name, row] of rows) {
    if (askedFor !== undefined && name !== askedFor) continue;
    const observed = byName.get(name);
    // A ledger entry is a phase THIS wait watched — a row cannot improve on it.
    if (observed) continue;
    // No row reason = the teammate is resting between phases with nothing
    // finished, so it is not part of the outcome block at all.
    if (row.terminalReason === undefined) continue;
    byName.set(name, { reason: row.terminalReason, delivery: row.terminalDelivery });
  }
  if (byName.size === 0) return lost;

  const scoped = Array.from(byName, ([name, outcome]) => ({
    name,
    reason: outcome.reason,
    delivery: outcome.delivery,
    status: rows.get(name)?.status ?? 'idle'
  }));
  const lines = scoped.map(
    (t) => `- ${t.name}: ${terminalReasonText(t.reason)}${deliveryText(t.delivery)} (status=${t.status})`
  );
  const completed = scoped.filter((t) => t.reason === 'completed').length;
  const delivered = scoped.filter((t) => t.reason === 'completed' && t.delivery === 'delivered').length;
  const undelivered = scoped.filter((t) => t.reason === 'completed' && t.delivery === 'failed').length;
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
  return `\nTerminal outcomes:\n${lines.join('\n')}\n${verdict}${lost}`;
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
      return `blocked (no tool call in ${MAX_ALLOWED_NO_TOOL_TURNS_CAP + 1} consecutive turns)`;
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
