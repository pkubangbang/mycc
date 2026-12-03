/**
 * mail_to.ts - Send async message to a specific teammate
 *
 * Scope: ['main', 'child'] - Both lead and teammates can send mail
 *
 * When a child process sends mail to 'lead' with eta>0 (seconds from now),
 * the handler passes eta to ctx.team.mailTo(), which is handled by ChildTeam
 * to send IPC 'eta_update' to the parent so TeamManager tracks the deadline.
 */

import chalk from 'chalk';
import type { ToolDefinition, AgentContext } from '../types.js';
import { explainNonRoutable, parsePeerAddress } from '../peer/mail-identity.js';

/** Upper bound for a lead budget: one day. A larger eta parks the turn far too long. */
const MAX_ETA_SECONDS = 86_400;

export const mailToTool: ToolDefinition = {
  name: 'mail_to',
  description:
    'Send an async message to a teammate or "lead". Non-blocking. Use for task assignment and inter-agent communication; include meaningful content.',
  input_schema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description:
          'Target recipient: a teammate name, "lead" for local IPC, or a cross-instance peer identity "<session-id>/lead" to route to a remote mycc instance. ' +
          'External three-part senders ("<app>/<group>/<id>", e.g. "myview/REDBOX/56232") are one-way and NOT routable — never a valid recipient.'
      },
      title: {
        type: 'string',
        description: 'Message title/subject'
      },
      content: {
        type: 'string',
        description: 'Message body content'
      },
      eta: {
        type: 'number',
        description:
          'MANDATORY when a teammate first mails "lead" (or extends). Duration in seconds (eta=120 = about 2 minutes); converted to an absolute deadline. ' +
          'Set to 0 or omit for non-budget messages (progress updates, lead responses).'
      }
    },
    required: ['name', 'title', 'content']
  },
  scope: ['main', 'child'],
  handler: async (ctx: AgentContext, args: Record<string, unknown>): Promise<string> => {
    let name = args.name as string;
    const title = args.title as string;
    const content = args.content as string;
    const eta = args.eta as number | undefined;
    /** True when `name` was assumed (child sender omitted it) — see the eta block. */
    let nameDefaulted = false;

    const senderName = ctx.core.getName();
    const isChildSender = senderName !== 'lead';

    // Collect ALL missing/invalid required args in one shot, instead of
    // failing on the first one. A single prescriptive error that names every
    // missing field AND shows the exact corrected call lets the LLM repair
    // the call in one retry. The previous first-failure bare string ("name
    // parameter is required…") gave the model no repair guidance, so it
    // frequently re-emitted the same malformed shape and then produced an
    // EMPTY assistant turn — which on a child teammate ends the phase with the
    // deliverable undelivered (observed: sim-b dropped 5 mail_to reports).
    const missing: string[] = [];
    if (!title || typeof title !== 'string') missing.push('title');
    if (!content || typeof content !== 'string') missing.push('content');
    if (!name || typeof name !== 'string') {
      // Child→lead default: a child teammate's report is almost always a reply
      // to the lead, and dropping it for a missing recipient loses the whole
      // deliverable. Default `name="lead"` for a child sender and continue
      // (brief-noted), rather than rejecting the mail.
      if (isChildSender) {
        name = 'lead';
        nameDefaulted = true;
        ctx.core.brief('warn', 'mail_to', 'name parameter missing — defaulted to "lead" for child sender');
      } else {
        missing.push('name');
      }
    }

    if (missing.length > 0) {
      const list = missing.join(', ');
      ctx.core.brief('error', 'mail_to', `Missing or invalid ${list} parameter(s)`);
      const example = missing.includes('name')
        ? 'mail_to(name="lead", title="<subject>", content="<body>")'
        : `mail_to(name="${name}", title="<subject>", content="<body>")`;
      return (
        `Error: missing required argument(s): ${list}. A call to mail_to needs name, title, content. ` +
        `Corrected example: ${example}`
      );
    }

    const isTeammateToLead = name === 'lead' && isChildSender;

    // -------------------------------------------------------------------------
    // NON-ROUTABLE addresses (fail-fast, before any peer/teammate logic).
    //
    // External senders get a three-part address "<app>/<group>/<id>" (e.g.
    // "myview/REDBOX/56232") stamped into `Mail.from` when they push mail into
    // our mailbox. Such an app has NO mycc mailbox we can write to, so a reply
    // is impossible — refusing up front is the honest answer, and it stops the
    // agent from "replying" into the void or inventing a delivery step.
    // Classification lives in src/peer/mail-identity.ts (shared with COLLECT,
    // which renders these senders with an explicit NO-REPLY line).
    const nonRoutableReason = explainNonRoutable(name);
    if (nonRoutableReason) {
      ctx.core.brief('error', 'mail_to', nonRoutableReason);
      return (
        `Error: cannot send mail to '${name}'. ${nonRoutableReason} ` +
        `Valid recipient forms: "lead", a live teammate name (no "/"), or a peer "<session-id>/lead".`
      );
    }

    // -------------------------------------------------------------------------
    // Fail-fast recipient validation (replaces the former soft bare-session-id
    // warning). mail_to is fire-and-forget, so a recipient that doesn't resolve
    // to a KNOWN, live recipient must be rejected up front — otherwise the mail
    // is silently lost and the sender gets a misleading "OK". This turned the
    // silent-failure trap (a bare session-id, a stale/offline peer, or a
    // non-existent teammate name) into an immediate, correctable error.
    //
    // The recipient SHAPES, and which of them mycc can actually address, are
    // decided in ONE place: src/peer/mail-identity.ts (classifySender /
    // explainNonRoutable). In short:
    //   - "lead"            — local IPC sentinel (lead↔teammate). Always OK.
    //   - "<uuid>/lead"     — cross-instance peer. Must be ONLINE; a
    //                         stale/offline peer's mail is dropped anyway, so
    //                         failing fast here is informative and correct.
    //   - "<teammate-name>" — a live teammate in the current roster. Verified
    //                         ONLY in the lead/parent context (a child's
    //                         listTeammates() throws FORBIDDEN and it writes
    //                         mailbox files directly, so there is no roster).
    //   - "<app>/<group>/<id>" — an EXTERNAL sender format: refused above.
    //   - anything else     — refused by the non-routable guard above.
    // -------------------------------------------------------------------------
    const peer = parsePeerAddress(name);
    // The 'lead' sentinel is compared case-INSENSITIVELY: "Lead" is the same
    // recipient, and letting it fall through to the roster check reported it as
    // "teammate 'Lead' does not exist".
    const isLeadRecipient = name.toLowerCase() === 'lead';

    if (!isLeadRecipient) {
      if (peer) {
        if (isChildSender) {
          // A child wires NoopPeerModule (child-context.ts): it has no peers
          // tool and no wire, so "verify the peer is running" is advice it
          // cannot act on. Name the real remedy instead.
          ctx.core.brief('error', 'mail_to', `Peer mail is lead-only; ${senderName} cannot reach ${peer.sessionId}.`);
          return (
            `Error: peer mail is lead-only. "${senderName}" runs in a child process with no peer wire, so it cannot ` +
            `reach ${peer.sessionId}/lead. Ask the lead to forward this message with mail_to.`
          );
        } else if (!ctx.peer.isFresh(peer.sessionId)) {
          ctx.core.brief('error', 'mail_to', `Peer ${peer.sessionId} is offline/stale — mail rejected (fail-fast).`);
          return (
            `Error: peer ${peer.sessionId} is offline/stale or not registered. ` +
            `The remote mycc instance may have exited, or its heartbeat is older than the freshness window. ` +
            `Verify the peer is running, then resend. Valid recipient forms: ` +
            `"lead", "<session-id>/lead" (online peer), or a live teammate name.`
          );
        }
      } else {
        if (name.includes('/')) {
          ctx.core.brief('error', 'mail_to', `Unrecognized recipient '${name}': not a "<session-id>/lead" peer route.`);
          return (
            `Error: unrecognized recipient '${name}'. A slash-bearing name must be a valid peer route ` +
            `"<session-id>/lead" with the session-id as a UUID and an ONLINE peer. ` +
            `For local mail use "lead" or a live teammate name (no "/").`
          );
        }
        // Bare teammate name — validated against the live roster, and only by
        // the lead: a child has no roster (listTeammates throws) and this tool
        // must not turn that into a silent skip for a lead-side failure.
        if (!isChildSender) {
          // Only a teammate that is still addressable may receive mail: a
          // removed or crashed name keeps a mailbox file nothing will read,
          // and a future incarnation would inherit it.
          const reason = ctx.team
            .listTeammates()
            .some((t) => t.name === name && t.status !== 'shutdown' && t.status !== 'failed')
            ? null
            : `teammate '${name}' is not a live recipient (unknown name, or its status is shutdown/failed). ` +
              `Use tm_create to spawn a teammate or check the name with tm_print. ` +
              `Valid recipient forms: "lead", "<session-id>/lead" (online peer), or a live teammate name.`;
          if (reason) {
            ctx.core.brief('error', 'mail_to', `Teammate '${name}' is not a live recipient — mail rejected.`);
            return `Error: ${reason}`;
          }
        }
      }
    }

    // Cross-instance peer routing: a name matching "<session-id>/lead" goes
    // through ctx.peer to the remote mailbox. parsePeerAddress owns the grammar
    // (see mail-identity.ts), so the validator above and this send cannot
    // disagree about what a peer address is. The validation block already
    // confirmed freshness and refused peer mail from a child sender.
    if (peer) {
      const peerSid = peer.sessionId;
      const ok = ctx.peer.sendPeerMail(peerSid, title, content);
      if (!ok) {
        // isFresh passed at validation but the write was rejected (the peer
        // may have exited in between). Say so instead of reporting OK.
        ctx.core.brief('error', 'mail_to', `Peer ${peerSid} delivery failed — mail not delivered.`);
        return (
          `Error: peer ${peerSid} delivery failed. The peer was fresh at validation but the mailbox write was ` +
          `rejected (the remote instance may have just exited). Verify the peer is running and resend.`
        );
      }
      ctx.core.brief('info', 'mail_to', `(peer→${name}) ${title}\n${chalk.gray(content)}`);
      // A peer with NO channel back to this sender has no channel-driven path
      // to deliver its REPLY: replies arrive via the peer's channel poll /
      // firstQuery machinery, which only runs for a channel file pair. The mail
      // IS sent — this is a non-blocking advisory carried by the OK result.
      if (!ctx.peer.hasChannelWith(peerSid)) {
        ctx.core.brief(
          'info',
          'mail_to',
          `No channel between this instance and ${peerSid} — replies may not be delivered.`
        );
        return (
          `OK (advisory). Peer mail sent to ${name}. ` +
          `WARNING: no channel exists between this instance and ${peerSid}, so the peer has no channel-driven ` +
          `path to deliver a REPLY back — consider establishing a channel with the mail receiver ` +
          `(see the mediator skill), otherwise the peer's response may never arrive.`
        );
      }
      return `OK. Peer mail sent to ${name}.`;
    }

    // Conditional enforcement: child→lead requires eta (seconds from now)
    if (isTeammateToLead) {
      // A child that omitted `name` had it assumed to be 'lead'. The assumption
      // carries through to the budget too: rejecting the mail here would drop
      // the very report the default was added to save.
      const effectiveEta = nameDefaulted ? (eta ?? 0) : eta;
      if (effectiveEta === undefined) {
        ctx.core.brief(
          'error',
          'mail_to',
          'eta is required when sending to lead. ' +
            'Estimate how long you need in seconds (e.g., eta=120 for ~2 minutes). ' +
            'Set to 0 for non-budget messages (progress updates, lead responses).'
        );
        return (
          'Error: eta is required when sending to lead. ' +
          'Set eta to the number of seconds you need (e.g., eta=120 for 2 minutes). ' +
          'Set to 0 for non-budget messages (progress updates, lead responses).'
        );
      }
      if (typeof effectiveEta !== 'number' || !Number.isInteger(effectiveEta) || effectiveEta < 0) {
        ctx.core.brief(
          'error',
          'mail_to',
          `eta must be a non-negative integer (seconds from now), got: ${effectiveEta}`
        );
        return (
          'Error: eta must be a non-negative integer (seconds from now). ' +
          'Example: eta=120 for about 2 minutes, eta=0 for non-budget messages.'
        );
      }
      if (effectiveEta > MAX_ETA_SECONDS) {
        ctx.core.brief('error', 'mail_to', `eta=${effectiveEta}s exceeds the ${MAX_ETA_SECONDS}s cap.`);
        return (
          `Error: eta must not exceed ${MAX_ETA_SECONDS} seconds (one day). ` +
          `A larger budget parks the lead's wait far past any useful horizon — send a shorter eta and extend later.`
        );
      }

      // ctx.team.mailTo handles IPC (eta_update) in ChildTeam implementation
      ctx.core.brief('info', 'mail_to', `(...to ${name}) ${title}\n${chalk.gray(content)}`);
      ctx.team.mailTo(name, title, content, undefined, effectiveEta);

      if (effectiveEta > 0) {
        return `OK. Budget sent to lead: ~${effectiveEta}s from now. The lead will wait until the deadline. Extend by sending mail_to with a new eta.`;
      }
      return 'OK';
    }

    // Lead→anyone or child→other: eta is optional, mail as usual
    ctx.core.brief('info', 'mail_to', `(...to ${name}) ${title}\n${chalk.gray(content)}\n`);
    ctx.team.mailTo(name, title, content);
    return 'OK';
  }
};
