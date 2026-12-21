/**
 * terminal-mail.ts — the correlation that lets a mailbox wake be RECONCILED
 * against the authoritative terminal state.
 *
 * A teammate's terminal notice travels TWO channels: a synchronous mailbox
 * write (`ctx.team.mailTo('lead', …)`) and the `terminal_begin` /
 * `terminal_idle` IPC pair. Nothing makes the two a transaction — the IPC is a
 * queued message, the mailbox is a file append — so the lead can observe the
 * mail BEFORE the announcement is handled, and a receipt built at that moment
 * is missing the outcome.
 *
 * Rather than turning the two channels into one transaction with an
 * acknowledgement round trip, the parent treats mailbox arrival as a WAKE-UP
 * HINT and reconciles the authoritative terminal state (the in-flight set and
 * the wait ledger) before answering `tm_await`. That needs one fact, which is
 * what this module provides: WHICH mails are a terminal report, so ordinary
 * mail still returns immediately.
 *
 * Correlating by content is sound because every one of those fields is owned by
 * the worker (`closePhase` in teammate-worker.ts): the sender is its own
 * teammate name and the subject is one of {@link TERMINAL_PHASE_TITLES}. No
 * other writer produces that pair — peer-wire mail carries its own identity and
 * lead-authored mail carries a non-teammate sender.
 */

import type { Mail } from '../../types.js';

/**
 * The exact subjects a teammate's terminal report can carry, indexed by
 * {@link TerminalPhaseOutcome} so a caller reads a title without hard-coding
 * the English wording.
 */
export const TERMINAL_PHASE_TITLES = {
  completed: 'Teammate phase completed',
  /** The phase ended without a deliverable: `blocked` (no tool call) and
   *  `gave_up` (empty output) share the subject, because the body says which. */
  notComplete: 'Teammate phase blocked'
} as const;

export type TerminalPhaseOutcome = keyof typeof TERMINAL_PHASE_TITLES;

/** One of the terminal subjects — the only title `sendTerminalMail` accepts. */
export type TerminalPhaseTitle = (typeof TERMINAL_PHASE_TITLES)[TerminalPhaseOutcome];

/** Every terminal subject, as a list (for scans and assertions). */
export const ALL_TERMINAL_PHASE_TITLES: readonly string[] = Object.values(TERMINAL_PHASE_TITLES);

/** Is `title` one of the terminal subjects? */
export function isTerminalPhaseTitle(title: string): boolean {
  return ALL_TERMINAL_PHASE_TITLES.includes(title);
}

/**
 * Teammates whose terminal report may be sitting in `mails`, restricted to the
 * names in `roster`.
 *
 * The roster check is what keeps a PEER or the user from impersonating a
 * terminal report: `from` alone is a claim, and only the roster settles whether
 * that name is one of OURS. A name outside it is ignored rather than trusted —
 * a false negative costs one missed reconciliation, a false positive would park
 * the wait on mail that is never followed by an outcome.
 */
export function terminalReportSenders(mails: readonly Mail[], roster: Iterable<string>): string[] {
  const known = new Set(roster);
  const senders = new Set<string>();
  for (const mail of mails) {
    if (!known.has(mail.from)) continue;
    if (!isTerminalPhaseTitle(mail.title)) continue;
    senders.add(mail.from);
  }
  return Array.from(senders);
}
