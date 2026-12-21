/**
 * team.ts - ChildTeam implementation for child process
 *
 * Child team module with restricted capabilities:
 * - mailTo: lead mail writes the mailbox directly; mail to another teammate is
 *   forwarded to the parent, which validates the recipient against its roster
 * - createTeammate: sends mail to lead requesting creation
 * - printTeam: IPC request to get team status
 * - All other operations: FORBIDDEN
 */

import type { TeamModule } from '../../types.js';
import { MailBox } from '../shared/mail.js';
import { ipc } from './ipc-helpers.js';

/**
 * Team module for child process
 * Restricted capabilities - most operations delegate to lead via mail
 */
export class ChildTeam implements TeamModule {
  private owner: string;

  constructor(owner: string) {
    this.owner = owner;
  }

  /**
   * Request lead to create a teammate (via mail)
   * Lead decides whether to act on this suggestion
   */
  async createTeammate(name: string, role: string, prompt: string): Promise<string> {
    const mail = new MailBox('lead');
    mail.appendMail(
      this.owner,
      'Teammate Creation Request',
      [
        `I suggest creating a teammate:`,
        `- Name: ${name}`,
        `- Role: ${role}`,
        ``,
        `Reason/Prompt:`,
        prompt,
        ``,
        `Please decide if this is appropriate.`
      ].join('\n')
    );
    return `Suggestion sent to lead via mail. Lead will evaluate and decide.`;
  }

  /**
   * FORBIDDEN: Get teammate info not available to child
   */
  getTeammate(): never {
    throw new Error('FORBIDDEN: getTeammate not available to child');
  }

  /**
   * FORBIDDEN: List teammates not available to child
   */
  listTeammates(): never {
    throw new Error('FORBIDDEN: listTeammates not available to child');
  }

  /**
   * FORBIDDEN: the wait ledger belongs to the parent process — a child has no
   * roster to record phase ends against.
   */
  beginWaitLedger(): never {
    throw new Error('FORBIDDEN: beginWaitLedger not available to child');
  }

  /**
   * FORBIDDEN: the wait interval is closed by the parent that opened it.
   */
  endWaitInterval(_token?: number): never {
    throw new Error('FORBIDDEN: endWaitInterval not available to child');
  }

  /**
   * FORBIDDEN: a child cannot observe another teammate's phase end.
   */
  getWaitPhaseEnds(): never {
    throw new Error('FORBIDDEN: getWaitPhaseEnds not available to child');
  }

  /**
   * FORBIDDEN: no child drives a wait, so none of them owns an interval.
   */
  continueWaitInterval(): never {
    throw new Error('FORBIDDEN: continueWaitInterval not available to child');
  }

  /**
   * FORBIDDEN: interval ownership is the parent's, along with the wait itself.
   */
  ownsWaitInterval(_token: number): never {
    throw new Error('FORBIDDEN: ownsWaitInterval not available to child');
  }

  /**
   * FORBIDDEN: lost ring history is the reader's finding, recorded by the parent.
   */
  getLostHistory(): never {
    throw new Error('FORBIDDEN: getLostHistory not available to child');
  }

  /**
   * FORBIDDEN: a child has no roster, so it cannot know any teammate's budget
   */
  getTeammateEtaDeadline(): never {
    throw new Error('FORBIDDEN: getTeammateEtaDeadline not available to child');
  }

  /**
   * FORBIDDEN: Await teammates not available to child
   */
  async awaitTeammates(): Promise<never> {
    throw new Error('FORBIDDEN: awaitTeammates not available to child');
  }

  /**
   * FORBIDDEN: Remove teammate not available to child
   */
  removeTeammate(): never {
    throw new Error('FORBIDDEN: removeTeammate not available to child');
  }

  /**
   * FORBIDDEN: Dismiss team not available to child
   */
  dismissTeam(): never {
    throw new Error('FORBIDDEN: dismissTeam not available to child');
  }

  /**
   * Get team status via IPC
   */
  async printTeam(): Promise<string> {
    const result = await ipc.sendRequest<{ message: string }>('team_print', {});
    return result.message;
  }

  /**
   * Send mail to a teammate or lead
   * If sending to lead with eta>0 (seconds from now), sends IPC 'eta_update'
   * so the parent's TeamManager can track the deadline.
   */
  mailTo(name: string, title: string, content: string, from?: string, eta?: number): void {
    const sender = from ?? this.owner;
    // A child has no roster (listTeammates throws FORBIDDEN), so it cannot tell
    // a live teammate name from a ghost. Route the mail through the parent,
    // which owns the authoritative roster: it writes the mailbox itself and
    // bounces the mail back to the sender when the recipient is not routable.
    // Writing the file here would strand mail in a ghost's mailbox forever.
    if (name !== 'lead') {
      ipc.sendNotification('mail_forward', { to: name, from: sender, title, content });
      return;
    }

    const mail = new MailBox(name);
    mail.appendMail(sender, title, content);

    // If this is child→lead with a positive eta, send IPC for budget tracking
    if (name === 'lead' && eta !== undefined && Number.isInteger(eta) && eta > 0) {
      const absoluteEta = Math.floor(Date.now() / 1000) + eta;
      ipc.sendNotification('eta_update', { eta: absoluteEta, sender });
    }
  }

  /**
   * Interface satisfier only — `TeamModule.broadcast` is shared with the parent
   * implementation, but `broadcast` itself is a MAIN-ONLY tool, so no child code
   * path can ever reach this method (`broadcast.ts` is not in the child's
   * schema, and there is no `team_broadcast` IPC to forward through). It throws
   * rather than silently forwarding a request the lead cannot fulfil, so an
   * accidental future call fails loudly instead of quietly doing nothing.
   */
  broadcast(_title: string, _content: string): void {
    throw new Error('broadcast is lead-only; a teammate cannot broadcast');
  }

  /**
   * Handle pending questions (no-op for child)
   */
  async handlePendingQuestions(): Promise<void> {
    // No-op in child - only lead handles questions
  }
}
