/**
 * collect.ts - COLLECT state handler
 *
 * Pre-LLM pipeline: child questions, mail collection,
 * hint round, todo nudging, brief nudging.
 */

import { AgentState } from '../state-machine.js';
import type { MachineEnv, TurnVars, ChatData, HandlerResult } from '../state-machine.js';
import { agentIO } from '../agent-io.js';
import { autoState } from '../auto-state.js';
import { isVerbose } from '../../config.js';
import { isTransientError } from '../../engine/chat-helpers.js';
import { skillSuggester } from './collect-skill.js';
import { listWorktrees } from '../../context/worktree-store.js';
import { buildOutputBehaviorDigest } from '../prompts/common.js';
import { tryGetServeHub } from '../../serve/serve-registry.js';
import { isWebUiUp } from '../loop-events.js';
import { shouldDaemon } from '../../config.js';
import { resolveHeadlessFirstQuery } from '../../session/index.js';
import * as fs from 'fs';
import * as path from 'path';
import { loopEvents } from '../loop-events.js';
import { formatMailNote } from '../../peer/mail-identity.js';
import type { NoteCategory } from '../../types.js';
import { getFilesyncManager } from '../../peer/filesync/manager.js';

/**
 * Max cadence N for any reminder: a reminder may not fire less often than
 * every 5 COLLECT rounds. Clamped here, in ONE place, so every counter reads
 * the same number and no caller can exceed it.
 */
export const MAX_NUDGE_EVERY = 5;

/** How many copies of a reminder survive the sweep. */
export type Retention = 'zero' | 'once' | 'keep';

/**
 * One row of the reminder policy table (docs/loop/reminder-retention.md §3).
 *
 * `topic` is the IDENTITY: it is what `triologue.note()` stamps on the message
 * (`meta.topic`) and what the sweep matches on. `category` is DERIVED — it
 * only supplies the `[CATEGORY] ` prefix, so a producer can never invent a
 * category/topic mismatch. `every` applies to the imperative producers only
 * (event producers have no cadence); `retention` applies to all.
 */
export interface ReminderPolicy {
  category: NoteCategory;
  /** Fire every N COLLECT rounds, clamped to MAX_NUDGE_EVERY. */
  every?: number;
  retention: Retention;
}

/**
 * THE registry. This is the only place `every` or `retention` is written.
 *
 * Producers call `noteTopic(env, 'todo', …)` and supply text only. Two
 * constraints are load-bearing:
 *
 *   - `hook` MUST stay `keep`: hook/sequence.ts hasSkillInConversation() scans
 *     message CONTENT for `[Hook: <name>]`/`[Skill: <name>]` to prevent a
 *     duplicate injection, so blanking one defeats the duplicate check. No
 *     content-probed topic may ever be downgraded.
 *   - `todo` and `peer` are separate topics on purpose: they share the NUDGE
 *     category but the peer routing block must not be blanked when the todo
 *     list is superseded (and vice versa).
 *
 * A topic absent here is not swept at all — that is the compatibility rule for
 * notes produced by loops this registry does not own (teammate worker, lite
 * triologue), which call `note()` with no topic.
 */
export const REMINDER_POLICY: Readonly<Record<string, ReminderPolicy>> = {
  // --- imperatives: a later COLLECT re-emits an equivalent note ------------
  todo: { category: 'NUDGE', every: 5, retention: 'once' },
  peer: { category: 'NUDGE', every: 5, retention: 'once' },
  brief: { category: 'NUDGE', every: 5, retention: 'zero' },
  worktree: { category: 'NUDGE', every: 5, retention: 'zero' },
  team: { category: 'NUDGE', every: 5, retention: 'zero' },
  // The per-turn restatement of the Output Behavior head (see
  // buildOutputBehaviorDigest in prompts/common.ts): the LAST row the provider
  // sees every round, so the rules are re-armed right before the model speaks
  // instead of relying on the start-of-context head alone. 'zero' — exactly one
  // LLM call of life; the previous copy is evicted, so a per-turn reminder
  // never accumulates one tombstone row per turn.
  behavior: { category: 'NUDGE', every: 1, retention: 'zero' },
  // --- events: no later COLLECT reproduces the content ---------------------
  steering: { category: 'REMINDER', retention: 'keep' },
  upload: { category: 'REMINDER', retention: 'keep' },
  handover: { category: 'REMINDER', retention: 'keep' },
  hook: { category: 'REMINDER', retention: 'keep' },
  mail: { category: 'MAIL', retention: 'keep' },
  urgent: { category: 'URGENT', retention: 'keep' },
  system: { category: 'SYSTEM', retention: 'keep' },
  hint: { category: 'HINT', retention: 'keep' },
  // STOP-gate hold notes ([STOP BLOCKED] / [STALL PREVENTED] / [PARTIAL
  // RESULT]). 'once' — the newest hold note must stay visible to the next stop
  // evaluation while stale ones go, so a long uncapped hold grind cannot
  // accumulate unbounded note rows. 'every' is 1 (the gate fires at most once
  // per STOP, and every hold IS new information).
  //
  // PRODUCER-SIDE RETIREMENT: STOP is not a COLLECT producer, so this row's
  // `once` sweep above (which only blanks a topic the SAME COLLECT round
  // replaced) would never fire for it. stop.ts therefore retires its own
  // predecessor with `blankNotesByTopic('preventstop', 0)` before noting — the
  // same producer-owns-its-retirement rule the empty-todo path uses below.
  //
  // This is also the STOP gate's ALLOW note ("[CONTINUATION ALLOWED]"): a hold
  // and an allow are the same kind of row — one SYSTEM statement about this
  // STOP — and they supersede each other, so they share ONE topic rather than
  // each keeping a stale copy of the other's state.
  preventstop: { category: 'SYSTEM', every: 1, retention: 'once' }
};

/** The registry's cadence for a topic, clamped. Undefined ⇒ not a cadenced producer. */
export function nudgeEvery(topic: string): number | undefined {
  const every = REMINDER_POLICY[topic]?.every;
  return every === undefined ? undefined : Math.min(every, MAX_NUDGE_EVERY);
}

/**
 * Whether the todo reminder should fire.
 *
 * True when the list holds anything the agent should act on: an UNDONE item
 * (outstanding work) or a PINNED item in ANY state. A pinned item is a
 * long-term reminder that only an explicit unpin retires, so the reminder must
 * keep rendering it — a completed pinned row would otherwise silence the very
 * nudge that surfaces it. All-done-and-unpinned is the only silent case (those
 * items are ruled out by the retention rule anyway).
 *
 * Deliberately NOT `hasOpenTodo()`: that answers "is work remaining" and also
 * gates the teammate worker's state reports, which pinned rows must not hold
 * open.
 */
export function shouldNudgeTodos(items: readonly { done: boolean; pinned?: boolean }[]): boolean {
  return items.some((i) => !i.done || i.pinned === true);
}

/**
 * Emit a note whose category and retention come from the registry.
 *
 * Producers pass the TOPIC, never the category: one registry row yields both,
 * so the prefix and the lifetime can never drift apart. An unregistered topic
 * is a programming error (a typo would otherwise silently mean "keep forever").
 */
export function noteTopic(env: MachineEnv, topic: string, message: string, hookName?: string): void {
  const policy = REMINDER_POLICY[topic];
  if (!policy) throw new Error(`noteTopic: unregistered reminder topic "${topic}"`);
  env.triologue.note(policy.category, message, hookName, topic);
}

/**
 * The retention sweep (docs/loop/reminder-retention.md §4).
 *
 * Runs ONCE per COLLECT, before the LLM call, over `store.messages` only —
 * never over `getFullMessages()`, whose provider view aliases the
 * cache-stable project-context rows.
 *
 * The three retention values are handled SEPARATELY, each on its own terms —
 * there is deliberately no shared "how many survive" scalar, because the
 * values differ in KIND, not degree:
 *
 *   - `keep`   never swept at all.
 *   - `once`   a state-triggered producer: the newest copy is current, so
 *              older copies are BLANKED only in a round that REPLACED the note
 *              (`replaceTopic`). A round that did not replace it is silent —
 *              EXCEPT the empty-list retirement in runTodoNudge, where the
 *              producer blanks its own last copy because the state it
 *              described no longer exists.
 *   - `zero`   visible to exactly ONE LLM call: the previous copy is EVICTED
 *              (removed from the carried context) on every round, INCLUDING
 *              the round that replaced it — the row written now is the newest
 *              copy and is kept, the older one goes. Evicting, not blanking,
 *              is what keeps a per-turn reminder from leaving a tombstone row
 *              every turn.
 */
export function sweepReminders(env: MachineEnv, replaced: ReadonlySet<string>): void {
  let blanked = 0;
  let evicted = 0;
  for (const [topic, policy] of Object.entries(REMINDER_POLICY)) {
    switch (policy.retention) {
      case 'keep':
        break;
      case 'once':
        if (replaced.has(topic)) blanked += env.triologue.blankNotesByTopic(topic, 1);
        break;
      case 'zero': {
        // keepNewest = 1 in the replacing round (the fresh copy is current),
        // 0 otherwise (the stale copy is all that remains).
        const result = env.triologue.evictNotesByTopic(topic, replaced.has(topic) ? 1 : 0);
        evicted += result.evicted;
        blanked += result.blanked;
      }
    }
  }
  if (evicted > 0 || blanked > 0) {
    // Reclaimed budget must show up in tokenCount, or compaction keeps
    // tripping on text the provider no longer sees. consumers all read LATER
    // (llm.ts needsCompact), so this genuinely defers this round's compact.
    env.triologue.recomputeTokenCount();
    const detail = [evicted > 0 ? `evicted ${evicted}` : '', blanked > 0 ? `blanked ${blanked}` : '']
      .filter(Boolean)
      .join(', ');
    agentIO.verbose('collect', `Retention sweep ${detail} stale reminder row(s)`);
  }
}

/**
 * Max consecutive transient COLLECT errors retried within one turn before the
 * circuit breaker trips and the turn is abandoned to PROMPT (interactive) /
 * AWAIT (auto). Without this cap, a truly-down endpoint would spin
 * COLLECT→transient-error→COLLECT forever in auto mode (the recovery path
 * returns COLLECT to retry the turn). Each retryChat already does 4 internal
 * attempts with backoff, so one COLLECT transient failure ≈ 4 failed LLM
 * POSTs; 3 turns ≈ 12 attempts — enough to ride out a brief cloud hiccup
 * while still terminating a sustained outage. Mirrors llm.ts MAX_EMPTY_RETRIES
 * (3) in spirit: a bounded retry-then-bail backstop.
 */
const MAX_COLLECT_TRANSIENT_RETRIES = 3;

/**
 * COLLECT's transient memory of the last serve state it REPORTED to the LLM.
 * Paired with isWebUiUp() (the process-wide serve-state holder in
 * src/loop/loop-events.ts) to make the WebUI start/stop report edge-triggered:
 * a note is emitted only when the live flag differs from this, so steady state
 * is silent. Module-level on purpose — this is COLLECT-internal watch state,
 * not something other modules read.
 */
let lastServeReported = false;

/**
 * Reconcile the serve-state report after a destructive context boundary
 * (/clear, double-Ctrl+L in agent-repl.ts). Both clears empty the triologue
 * but do NOT flip the session-stable serve flag, so `lastServeReported` would
 * stay `true` while the note describing it is gone from the conversation — the
 * new conversation would then lack the very context this watch exists to
 * supply (PR #28 review P3 F4).
 *
 * Clearing the cursor forces the next COLLECT to re-report the CURRENT state
 * (edge re-arms): if serve is still up, the start note is re-injected; if it
 * stopped across the boundary, the stop note is. Steady state stays silent
 * in both cases — only a clear re-arms the edge.
 */
export function reconcileServeStateAfterClear(): void {
  lastServeReported = false;
}

/**
 * Steps 1–2: drain all external inputs into the triologue.
 *
 * Collects (in order): pending child questions, mails, team-status overview,
 * steering notes (webui-only), the headless first-query marker, and uploaded
 * files (webui-only). Each is injected as a triologue note (MAIL / URGENT /
 * SYSTEM / REMINDER) relying on auto-fix for TP-safe injection.
 *
 * @returns the freshest steering note drained this pass (`firstSteerNote`),
 *          or null if none. This is the query source for
 *          skillSuggester.suggestSkill (step 6) — steering notes take
 *          priority over lastUserQuery as the freshest mid-task direction.
 */
async function collectMailsAndInput(
  env: MachineEnv,
  replaceTopic: (topic: string, text: string) => void
): Promise<{ firstSteerNote: string | null }> {
  const { triologue, ctx } = env;

  // 0. Serve-state watch — report a WebUI start/stop to the LLM, edge-triggered.
  //    The truth is the process-wide holder isWebUiUp(); the transient
  //    "what did we last report" memory is COLLECT's own (module-level, below).
  //    The very first pass simply reconciles whatever the flag is then — no
  //    silent seeding step, so a session that starts already-serving reports
  //    once, and steady state is silent (no per-turn note).
  const serveNow = isWebUiUp();
  if (serveNow !== lastServeReported) {
    lastServeReported = serveNow;
    // A daemon has NO terminal (its init note says so), so claiming terminal
    // input is "disabled"/"restored" would contradict that — in a headless
    // daemon only the browser channel actually changes (PR #28 review P2 F3).
    // Interactive sessions get the full terminal transition.
    const headless = shouldDaemon();
    const startDetail = headless
      ? 'Browser input is now available.'
      : 'Terminal input is disabled until the Web UI stops.';
    const stopDetail = headless
      ? 'This daemon has no terminal, so external mail (and cron ticks, if configured) remain the wake sources.'
      : 'Terminal input is restored, so direction will again arrive at the prompt.';
    triologue.note(
      'SYSTEM',
      serveNow
        ? `Web UI started — this session is now reachable from a browser. A ` +
            `user may submit prompts and mid-task steering notes from the WebUI, ` +
            `so expect direction to arrive asynchronously while you work. ${startDetail}`
        : `Web UI stopped — browser input is no longer available. ${stopDetail}`,
      undefined,
      'system'
    );
  }

  // 1. Handle pending questions from children
  await ctx.team.handlePendingQuestions();

  // 2. Collect mails — relies on auto-fix for TP-safe injection
  //    Each MAIL entry is self-contained: sender + title + body + an explicit
  //    reply line. The sender's identity is `mail.from` (a teammate name, or a
  //    peer identity "<session-id>/lead"); that same value IS the `name`
  //    argument of mail_to, so the reply line spells out the exact call —
  //    otherwise the agent has to already know that a peer's session-id is its
  //    reply address. Peers are annotated so local-vs-cross-instance is clear.
  //    EXTERNAL senders ("<app>/<group>/<id>", e.g. myview/REDBOX/56232) get
  //    an explicit NO-REPLY line instead of a reply recipe — they have no
  //    mailbox mycc can write to, so a reply instruction would send the agent
  //    down a dead end (mail_to refuses such addresses). See
  //    src/peer/mail-identity.ts for the classification.
  //
  //    In neglected mode (ESC) the turn will NOT answer mail, so PEEK instead
  //    of consuming: a consumed batch moves to the backlog, hasNewMails() goes
  //    false, and nothing re-rouses for it — the mail would be surfaced once,
  //    on a turn that was already told to stop.
  const neglected = agentIO.isNeglectedMode();
  const mails = neglected ? ctx.mail.peekMails() : ctx.mail.collectMails();
  if (mails.length > 0) {
    if (neglected) {
      // The ESC directive and the mail payload are UNRELATED concerns: keep
      // them as two attributed notes. Welding them made the mail wear the
      // [URGENT] category and buried its sender/reply routing under an
      // interrupt notice about the user's own ESC.
      triologue.note(
        'URGENT',
        'User interrupted (ESC). Finish the current step and stop; do NOT start new work.',
        'esc',
        'urgent'
      );
      // Say that it is still queued: the note below is a preview, and the batch
      // stays unread so the next turn sees it as new mail.
      triologue.note(
        'MAIL',
        `${mails.length} mail message(s) arrived and are STILL UNREAD (this turn is stopping):\n\n${mails
          .map((m, i) => formatMailNote(m, i + 1, mails.length))
          .join('\n\n')}`,
        undefined,
        'mail'
      );
    } else {
      // One note PER MAIL: a merged note makes a single triologue message stand
      // for several facts, so compaction can drop half of them and the TP repair
      // cannot tell which half. The numbering keeps each reply recipe bound to
      // its own header.
      mails.forEach((mail, i) => {
        triologue.note('MAIL', formatMailNote(mail, i + 1, mails.length), undefined, 'mail');
      });
    }
  }

  // 2b. Inject team status overview so lead sees deadlines without calling tm_print.
  //     Deliberately NOT deduped: printTeam() is one-write-many-read (stop.ts,
  //     tm_print, /team, the child IPC, and the llm.ts hasTeam probe all call it),
  //     so a consume-style one-shot token would be burned by any sibling reader
  //     (e.g. a user-issued /team) and the next COLLECT would report nothing.
  //     The header/footer carry the attribution + action framing instead; a live
  //     re-emit is cheap and keeps the lead oriented even after a compaction
  //     summarizes an earlier instance away. See "#18 A-only".
  const teamStatus = await ctx.team.printTeam();
  if (teamStatus !== 'No teammates.') {
    // `replaceTopic`, not `noteTopic`: `team` is a `zero` topic, so the sweep
    // keeps a row only when this pass registered it. A bare `noteTopic` here
    // would let the sweep blank the snapshot in the very pass that wrote it.
    replaceTopic(
      'team',
      `[team status — snapshot, informational]\n${teamStatus}\n\ntm_print for a fresh read; elapsed ETAs are not actionable.`
    );
  }

  // 2c. Drain steering queue (webui-originated): consume any steering notes
  //     the user queued during this run and inject them as a REMINDER note.
  //     Unlike the PROMPT synthesis path (which merges stale notes with a
  //     fresh query after an interrupt), this is the in-flight path: the LLM
  //     reached COLLECT mid-run with notes still queued, so they are current
  //     direction for the ongoing work and injected as-is.
  //     REMINDER, not NUDGE: steering is user direction and is NOT
  //     recomputable — folding it away would silently discard an instruction.
  //     See docs/loop/note-taxonomy.md §3.
  //     Reads go through the loop-homed manager (plan §6 — hub steering
  //     methods would side-effect-instantiate a hub in non-serve runs, Δ3),
  //     and the old getServeHub().isRunning() guard is DROPPED: the empty
  //     manager is a natural no-op since only the hub writes, so a non-serve
  //     drain is free. The WebUI learns about the drain from the manager's
  //     onChange observer (registered by ServeHub.start) — this state no
  //     longer calls the hub for steering at all, so a terminal session emits
  //     nothing by construction rather than by a guard.
  let firstSteerNote: string | null = null;
  {
    const drainedNotes = env.steering.drainNotes();
    if (drainedNotes.length > 0) {
      const steerNotes = drainedNotes.map((n) => n.text);
      const steerContent = steerNotes.map((n, i) => `(${i + 1}) ${n}`).join('\n');
      triologue.note(
        'REMINDER',
        `Steering notes from the user (mid-task direction):\n${steerContent}`,
        undefined,
        'steering'
      );
      agentIO.verbose('steer', `Drained ${steerNotes.length} steering note(s) at COLLECT`);
      // Mid-task user direction is a user intervention — reset the autofly
      // streak so the LLM stages that follow aren't counted as "consecutive
      // successful since last user input". An empty drain (no notes) is NOT
      // user input, so the reset stays inside this guard.
      autoState.resetStreak();
      firstSteerNote = steerNotes[0];
    }
  }

  // 2d. Headless first_query marker reset: a session that bootstrapped into
  //     auto mode (--auto / --daemon) carries the HEADLESS_FIRST_QUERY_MARKER
  //     in first_query (see markHeadlessSession). The first real wake event
  //     processed HERE is that session's actual first query — mail covers a
  //     channel first-query (delivered to the local mailbox), peer mail, and
  //     cron nudges; a steering note covers a webui/user hint; a teammate
  //     question lands as the Q&A mail appended by handlePendingQuestions()
  //     in step 1, so it is collected by the same collectMails() above.
  //     resolveHeadlessFirstQuery no-ops unless the value is still exactly
  //     the marker, so later events never overwrite a real first query.
  //     (A marker left by a user who ESC-ed out of a fresh --auto session
  //     and typed interactively is resolved by the PROMPT bookmark capture
  //     in prompt.ts — see the HEADLESS_FIRST_QUERY_MARKER branch there.)
  // The headless first-query marker is claimed from the WHOLE batch, not just
  // the first mail: several mails can arrive on the first wake of an --auto /
  // --daemon session, and the claim is one-shot — anything left out is lost.
  const firstEvent =
    mails.length > 0 ? mails.map((m, i) => formatMailNote(m, i + 1, mails.length)).join('\n\n') : firstSteerNote;
  if (firstEvent) {
    resolveHeadlessFirstQuery(env.sessionFilePath, firstEvent);
  }

  // 2e. Drain file upload queue (webui-only): if serve is running, save any
  //     uploaded files to ./.mycc/uploaded/ and mention them via a REMINDER
  //     note so the LLM can reference them (e.g. via read_picture).
  //     The guard is the serve-STATE holder (isWebUiUp), not a hub call: only
  //     the drain itself needs the hub, so a non-serving session never
  //     resolves one (see the holder in src/loop/loop-events.ts). The queue is
  //     empty in a non-serving process anyway — the guard mainly avoids the
  //     hub lookup.
  if (isWebUiUp()) {
    const files = tryGetServeHub()?.drainFileUploads() ?? [];
    if (files.length > 0) {
      const uploadDir = path.join(process.cwd(), '.mycc', 'uploaded');
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      const fileInfos: string[] = [];
      for (const file of files) {
        const safeName = `${Date.now()}_${file.filename}`;
        const filePath = path.join(uploadDir, safeName);
        fs.writeFileSync(filePath, Buffer.from(file.data, 'base64'));
        const relPath = path.relative(process.cwd(), filePath);
        fileInfos.push(
          `- ${file.filename} → ${relPath} (${file.mimeType})${file.text ? `\n  Text: "${file.text.slice(0, 200)}${file.text.length > 200 ? '...' : ''}"` : ''}`
        );
      }
      triologue.note('REMINDER', `User uploaded file(s):\n${fileInfos.join('\n')}`, undefined, 'upload');
      agentIO.verbose('serve', `Saved ${files.length} uploaded file(s) to ${uploadDir}`);
    }
  }

  return { firstSteerNote };
}

/**
 * Step 4: todo + peer-channel nudging with state tracking.
 *
 * The guard fires when the list holds anything worth acting on — an UNDONE
 * item or a PINNED item in ANY state (see shouldNudgeTodos) — OR an active
 * peer channel (a joined channel with a fresh peer). Channel state is appended to the same
 * nudge so the LLM sees peer context without a separate mechanism (keeps
 * todo.ts pure — channel info comes from ctx.peer).
 *
 * Side effects on `turn`: `nextTodoNudge` (decremented / reset) and
 * `lastTodoState` (dedup cursor for the nudge).
 */
/** Exported for tests: verifies steering suppresses the todo nudge. */
export async function runTodoNudge(
  env: MachineEnv,
  turn: TurnVars,
  replaceTopic: (topic: string, text: string) => void,
  steered: boolean
): Promise<void> {
  const { ctx } = env;
  const every = nudgeEvery('todo')!;
  const activeChannels = ctx.peer
    .listChannels()
    .filter((ch) => ch.joined && ch.peerSessionId && ctx.peer.isFresh(ch.peerSessionId));
  // Look up each peer's workDir from the identity registry (ChannelFile does
  // not carry workDir; it lives on IdentityEntry). Falls back to '?' if the
  // peer unregistered between listChannels() and now (shouldn't happen for a
  // fresh peer, but be defensive). Malformed identity entries never reach here:
  // readIdentityMap() drops them at the parse boundary.
  const peerWorkDirs = new Map<string, string>();
  for (const id of ctx.peer.listIdentities()) {
    peerWorkDirs.set(id.sessionId, id.workDir ?? '?');
  }
  const channelLine = (ch: (typeof activeChannels)[number]): string => {
    const peerSid = ch.peerSessionId ?? '(unknown)';
    const workDir = peerWorkDirs.get(peerSid) ?? '?';
    // `topic` is the channel's static `title` theme; mail_to routes a peer
    // reply by name="<peerSessionId>/lead". The `title=` value convention is
    // "<topic>:<subject>" so the recipient sees which channel the reply is on.
    return (
      `- peer=${peerSid}\n` +
      `  workdir=${workDir}\n` +
      `  channel=${ch.channelId}, topic=${ch.title ?? '(none)'}\n` +
      `  use mail_to(name="${peerSid}/lead", title="${ch.title ?? ''}:<subject>") to communicate`
    );
  };
  const todoList = shouldNudgeTodos(ctx.todo.getItems()) ? ctx.todo.printTodoList() : '';
  // A filesync share's pinned reminder can be wiped by a todo clear (a /clear,
  // the todo editor) WITHOUT closing the share
  // engine, so no bind() follows to re-pin it. This is the producer-side
  // re-assert: every COLLECT re-binds each live share, whose populator reuses a
  // live reminder and rebuilds a cleared one. Idempotent and best-effort, so it
  // costs nothing when no share is bound. The manager is read lazily (not
  // captured) so this stays a no-op before boot and after teardown.
  try {
    getFilesyncManager()?.resyncTodos();
  } catch {
    /* best-effort — never break COLLECT */
  }
  const peerBlock =
    activeChannels.length > 0
      ? `Active channels:\n${activeChannels.map(channelLine).join('\n\n')}\npeer_list for a fresh read; mail a peer with mail_to(name="<session-id>/lead").`
      : '';
  // Counters, reset and emit are deliberately OUTSIDE the "is there anything to
  // say" guard. Completing the last open todo keeps the rendered list non-empty
  // only while a pinned row remains, and that is exactly the moment the
  // countdown must keep running and the `once` todo row must be replaced by a
  // list showing it done — so the counters and the sweep run outside the
  // availability check, and only the emit is skipped when there is nothing to
  // say.
  //
  // The list going EMPTY is the opposite edge and needs its own write: with no
  // `todoList` there is no replacement, and `sweepReminders`' `once` branch
  // only blanks a topic in a round that replaced it. So the last emitted row
  // would outlive the todos it names — unreachable by any later write. Retire
  // it here instead (`keepNewest: 0` blanks every copy).
  const state = `${todoList}\n${peerBlock}`;
  if (state !== turn.lastTodoState) {
    turn.lastTodoState = state;
    // Any rendered change re-arms the countdown, so a write on round 3 of a
    // 5-round window defers the next nudge to round 8 (docs/loop/reminder-
    // retention.md §5). A write that renders identically changes nothing that
    // needs saying, so it must not postpone the reminder.
    turn.nextTodoNudge = every;
    // Non-empty → empty: nothing left to remind about. The ordinary route here
    // is the last item being completed (a non-pinned item is ruled out on that
    // same write) or removed by `/todos clear`; releasing a satisfied STOP
    // guard with an explicit unpin is the other route STOP itself names.
    if (!todoList) {
      try {
        // `keepNewest: 0` blanks every copy. The reclaimed text must show up in
        // tokenCount for the same reason the sweep does it: compaction reads a
        // stale, too-large estimate and compacts a session that is smaller than
        // it believes.
        if (env.triologue.blankNotesByTopic('todo', 0) > 0) env.triologue.recomputeTokenCount();
      } catch (e) {
        // No triologue reached through env (mocks/child paths): the only cost
        // is a stale reminder row, which must never break a COLLECT pass — but
        // it must be VISIBLE, or a systematically broken store degrades into a
        // stale nudge row nobody ever sees.
        agentIO.verbose('collect', `todo reminder retirement skipped: ${String(e)}`);
      }
    }
  }
  // USER STEERING WINS: when a steering note was drained this round (step 2c),
  // the todo NUDGE is suppressed so the steering REMINDER stays the last
  // imperative the model sees — an "Update your todos" row landing after the
  // user's direction would read as outranking it. A suppressed round is not a
  // served reminder, so the countdown is left untouched and the nudge fires
  // on the next unsteered round at its original cadence.
  if (steered) return;
  if (todoList) replaceTopic('todo', `Update your todos. ${todoList}`);
  if (peerBlock) replaceTopic('peer', peerBlock);
  turn.nextTodoNudge--;
  if (turn.nextTodoNudge <= 0) {
    if (todoList) replaceTopic('todo', `Update your todos. ${todoList}`);
    if (peerBlock) replaceTopic('peer', peerBlock);
    turn.nextTodoNudge = every;
  }
}

/**
 * Steps 5 + 5b: brief nudging and worktree cleanup nudging.
 *
 * Side effects on `turn`: `nextBriefNudge` (decremented / reset to 5).
 * Side effects on `env`: `nextWtNudge` (the worktree check sentinel).
 */
async function runBriefAndWorktreeNudges(
  env: MachineEnv,
  turn: TurnVars,
  replaceTopic: (topic: string, text: string) => void,
  workDir: string
): Promise<void> {
  // 5. Brief nudging - remind agent to use brief tool.
  //    `nextBriefNudge` is re-armed to its registry cadence by the brief TOOL
  //    call (states/tool.ts); COLLECT only counts down and fires.
  turn.nextBriefNudge--;
  if (turn.nextBriefNudge <= 0) {
    replaceTopic(
      'brief',
      'Provide a brief status update using the brief tool: brief("<what you are doing now>", <confidence 0-10>).'
    );
    turn.nextBriefNudge = nudgeEvery('brief')!;
  }

  // 5b. Worktree cleanup nudge.
  //     nextWtNudge == 0 is the "check now" sentinel: cheaply call
  //     listWorktrees() (async git query) each chat. If worktrees exist, emit
  //     the reminder and arm the counter to the registry cadence so we don't
  //     nag every turn. If none, leave the counter at 0 (re-checked next pass).
  if (env.nextWtNudge === 0) {
    const worktrees = await listWorktrees(workDir);
    if (worktrees.length > 0) {
      const lines = worktrees.map((w) => `- ${w.name} at ${w.path} (branch: ${w.branch})`);
      replaceTopic(
        'worktree',
        `Worktrees present. Remove one with bash (git worktree remove <path>) only if you are sure its branch is merged and its directory is not in use:\n${lines.join('\n')}`
      );
      env.nextWtNudge = nudgeEvery('worktree')!;
    }
  } else {
    env.nextWtNudge--;
  }
}

/**
 * Step 7: log message count and token consumption in verbose mode.
 */
function logVerboseStats(env: MachineEnv, messageCount: number): void {
  if (!isVerbose()) return;
  const { triologue, ctx } = env;
  const tokenCount = triologue.getTokenCount();
  const tokenThreshold = triologue.getTokenThreshold();
  const utilization = ((tokenCount / tokenThreshold) * 100).toFixed(1);
  ctx.core.verbose('collect', `${messageCount} messages, ${tokenCount}/${tokenThreshold} tokens (${utilization}%)`);
}

export async function handleCollect(env: MachineEnv, turn: TurnVars, _chat: ChatData): Promise<HandlerResult> {
  const { triologue, ctx } = env;

  /**
   * Topics a producer REPLACED during this pass (see sweepReminders): a
   * fresh copy of a state-triggered note supersedes the older ones, so `once`
   * topics swept only on replacement keep exactly the newest.
   */
  const replaced = new Set<string>();
  const replaceTopic = (topic: string, text: string, hookName?: string): void => {
    noteTopic(env, topic, text, hookName);
    replaced.add(topic);
  };

  try {
    // Observability: emit confusion_score at COLLECT entry (silent when no listeners)
    const confusionScoreEntry = ctx.core.getConfusionIndex();
    if (confusionScoreEntry > 0) {
      loopEvents.emit('confusion_score', { score: confusionScoreEntry });
    }

    // 1–2. Drain all external inputs (child questions, mail, team status,
    //      steering notes, headless first-query marker, file uploads).
    //      Returns the freshest steering note (the query source for step 6).
    const { firstSteerNote } = await collectMailsAndInput(env, replaceTopic);

    // 3. Hint round. Main scope only (children mail the lead for guidance
    //    instead), and the ENHANCER never writes on its own: an 'inject'
    //    outcome is landed here, so every conversation mutation of this pass
    //    happens inside the state machine.
    if (env.scope === 'main') {
      const hint = await env.hintRound.run(env);
      if (hint.kind === 'stop') return AgentState.STOP;
      if (hint.kind === 'inject') {
        // Landing the note and committing its bookkeeping are ONE act owned by
        // this caller: the focus and the confusion reset are recorded only
        // after the note is in the conversation, so a failed write can neither
        // cite a hint the user never saw nor spend the signal that would
        // regenerate it. A failure here is surfaced with an explicit warn
        // brief before the generic COLLECT handler decides retry-vs-PROMPT.
        try {
          env.triologue.note('HINT', hint.note);
        } catch (err) {
          env.ctx.core.brief(
            'warn',
            'loop',
            `Hint note could not be posted: ${err instanceof Error ? err.message : String(err)}`
          );
          throw err;
        }
        // `focusOn` is typed non-empty, but an outcome that omits it must not
        // overwrite a focus a previous round already recorded: writing
        // `undefined` here made "no focus reported" indistinguishable from
        // "focus cleared", and it is indistinguishable again downstream.
        if (hint.focusOn) turn.lastHintFocus = hint.focusOn;
        env.ctx.core.resetConfusionIndex();
      } else if (hint.confusionSpend) {
        // The round SPENT part of the signal without producing guidance (a
        // malformed analysis). Debiting it here — not clearing it — is what
        // stops a free failure from re-entering this exact step on the next
        // COLLECT: the signal must now be re-earned by fresh confusion, so the
        // same failure twice falls below the gate. `increaseConfusionIndex`
        // clamps at 0, so an over-spend is safe.
        env.ctx.core.increaseConfusionIndex(-hint.confusionSpend);
        ctx.core.verbose(
          'hint',
          `hint round spent ${hint.confusionSpend} of the confusion signal without injecting guidance`
        );
      }
    }

    // 4. Todo + peer-channel nudging. A steering note drained in step 2c is
    //    user direction — it suppresses this round's todo nudge so the
    //    steering REMINDER remains the final imperative row.
    await runTodoNudge(env, turn, replaceTopic, firstSteerNote !== null);

    // 5. Brief + worktree cleanup nudges.
    await runBriefAndWorktreeNudges(env, turn, replaceTopic, env.ctx.core.getWorkDir());

    // 6. Composite keyword extraction for proactive skill discovery.
    await skillSuggester.suggestSkill(env, turn, firstSteerNote);

    // 6a. Output Behavior restatement — the TAIL half of the enforcement
    //     sandwich. Emitted LAST among producers, so it lands as the final
    //     conversation row the provider sees on this call: the rules are
    //     re-armed right before the model speaks instead of relying on the
    //     start-of-context head alone. `every: 1` + `zero` retention means the
    //     previous copy is evicted on the next pass and never accumulates.
    //     Emitted BEFORE the sweep, and via replaceTopic, so the sweep keeps
    //     the row written here and evicts only the stale one.
    replaceTopic('behavior', buildOutputBehaviorDigest());

    // 6b. Retention sweep — AFTER every producer of this pass has emitted, so
    //     a note written now is the newest copy and survives its own sweep.
    sweepReminders(env, replaced);

    // 7. Verbose token/message logging.
    const messageCount = triologue.getMessagesRaw().length;
    logVerboseStats(env, messageCount);

    // COLLECT passed cleanly — clear the transient-retry circuit breaker so
    // the next hiccup (possibly many turns later) starts a fresh count.
    turn.collectTransientRetries = 0;
    return AgentState.LLM;
  } catch (err) {
    // Defensive: log as much context as possible for this intermittent error.
    // The classic "Cannot read properties of undefined (reading 'role'/content')"
    // surfaced in COLLECT comes from holes in triologue.messages read by
    // unguarded raw consumers (hint-round, minifier). getMessagesRaw() now
    // filters holes, but if a new throw path emerges we want the stack and
    // the array shape to debug it instead of just the bare error message.
    const errorMessage = err instanceof Error ? err.message : String(err);
    const errorStack = err instanceof Error && err.stack ? err.stack : '';
    const rawLen = triologue.getMessagesRaw().length;
    const tokLen = triologue.getTokenCount();
    ctx.core.brief(
      'error',
      'collect',
      `COLLECT state error: ${errorMessage}`,
      `messages(raw)=${rawLen} tokens=${tokLen}\n${errorStack}`
    );

    // If the user interrupted (neglected mode), route to STOP for centralized
    // wrap-up instead of dropping into PROMPT (which would prompt mid-
    // interruption). Mirrors the HOOK catch's neglected-mode guard.
    if (agentIO.isNeglectedMode()) {
      return AgentState.STOP;
    }

    // ── Transient-error recovery (mirrors the LLM state's catch) ──
    // A transient network error (e.g. "net/http: TLS handshake timeout" from
    // the Ollama cloud endpoint during hint-round generation) is recoverable.
    // retryChat already retried 4× with backoff internally; if it STILL
    // failed, the endpoint is briefly unreachable. Previously this catch
    // unconditionally returned PROMPT — which in auto/daemon mode routes to
    // AWAIT, BLOCKING forever for an external event (mail/teammate/steering)
    // that may never arrive. A headless daemon would thus stall silently on a
    // transient cloud hiccup with no way to self-recover.
    //
    // Fix: for transient errors, ask inputProvider.promptRetry whether to
    // retry the turn. In auto mode promptRetry ALWAYS returns true (it has an
    // `if (agentIO.getAuto()) return true;` guard — autonomous operation must
    // never block on a user) → we return COLLECT to re-enter the turn, which
    // regenerates the hint round (confusionIndex is still ≥ threshold since
    // the failure was before resetConfusionIndex). The ONE exception is a
    // failure while LANDING the hint note in step 3: `resetConfusionIndex()`
    // is the LAST statement of that try block, so it has NOT run either — the
    // retry re-enters COLLECT with the signal intact and the hint round runs
    // again, which is what keeps "the note never landed" from silently
    // consuming the trigger. In interactive mode the user is asked
    // "Retry? [Y/n]" just like the LLM state does.
    //
    // Circuit breaker: a per-turn counter (turn.collectTransientRetries,
    // reset to 0 on any clean COLLECT pass) caps consecutive retries at
    // MAX_COLLECT_TRANSIENT_RETRIES so a truly-down endpoint cannot spin
    // COLLECT→error→COLLECT forever. When the cap is hit, or the user
    // declines the retry, fall back to PROMPT (the original behavior).
    if (isTransientError(err)) {
      if (turn.collectTransientRetries < MAX_COLLECT_TRANSIENT_RETRIES) {
        // Guard the retry prompt itself: like llm.ts's catch, a rejection from
        // promptRetry (e.g. WebInputProvider throwing ServeDetachedExitError, or
        // a terminal ask() rejecting on a closed readline) must NOT escape
        // handleCollect into run()'s generic catch and abort the turn. Fall back
        // to PROMPT — a transient error stays recoverable even when asking about
        // it fails.
        let shouldRetry: boolean;
        try {
          shouldRetry = await env.inputProvider.promptRetry(errorMessage);
        } catch (promptErr) {
          const retryPromptError = promptErr instanceof Error ? promptErr.message : String(promptErr);
          agentIO.verbose('collect', `Retry prompt failed (${retryPromptError}); returning to prompt`);
          return AgentState.PROMPT;
        }
        if (shouldRetry) {
          turn.collectTransientRetries++;
          agentIO.verbose(
            'collect',
            `Transient COLLECT error, retrying turn (${turn.collectTransientRetries}/${MAX_COLLECT_TRANSIENT_RETRIES}): ${errorMessage}`
          );
          return AgentState.COLLECT;
        }
      } else {
        agentIO.verbose(
          'collect',
          `Transient COLLECT error, circuit breaker tripped after ${MAX_COLLECT_TRANSIENT_RETRIES} retries: ${errorMessage}`
        );
      }
    }

    return AgentState.PROMPT;
  }
}
