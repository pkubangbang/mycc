/**
 * teammate-worker.ts - Worker process for autonomous teammates
 *
 * Runs as a child process spawned by TeamManager.
 * Uses child-context for IPC-based operations.
 *
 * IPC is transient (request-response only).
 * Mail from teammates goes through ctx.mail (file-based).
 */

import * as fs from 'fs';
import * as path from 'path';
import { ChildContext, silentLoader } from './child-context.js';
import { retryChat, getChatModel, isTransientError } from '../engine/chat-provider.js';
import { StreamAbortedError } from '../engine/chat-provider.js';
import type { AgentContext } from '../types.js';
import type { ToolCall } from '../types.js';
import type { TeammateTerminalReason } from '../types.js';
import {
  decideNoToolCall,
  emptyResponsesNoticeCount,
  MAX_ALLOWED_NO_TOOL_TURNS_CAP,
  MAX_EMPTY_TURN_RETRIES_CAP
} from './teammate-no-tool-decision.js';
import { buildNormalModePrompt } from '../loop/prompts/lead.js';
import {
  buildPlatformCalendarMessages,
  buildNodeModulesReminderMessages,
  buildWikiDomainsMessages,
  buildSkillJargonMessages,
  buildToolAlternativesMessages,
  buildMindmapIndexMessages
} from '../loop/populators/index.js';
import { loadMindmapWithPatches } from '../loop/mindmap-loader.js';
import { get_default_mindmap_path } from '../mindmap/index.js';
import { loadDomains } from './parent/wiki-utils.js';
import { getTokenThreshold, getSessionContext, getSessionDir, setSessionContext, isVerbose } from '../config.js';
import { TriologueLite } from '../loop/triologue-lite.js';
import { cancelProcess, getProcessSignal } from '../loop/cancel-token.js';
import { isCancellation } from '../loop/cancellation.js';
import { composeTurnWatchdog, type TurnWatchdog } from './turn-watchdog.js';
import { JsonlTranscriptWriter, asAppendablePiece } from '../loop/triologue/transcript.js';
import { ipc, sendStatus, sendTerminalIdle } from './child/ipc-helpers.js';
import { parseIntent, isReadOnlyVerb } from '../context/grant/intent-parser.js';
import { formatMailNote } from '../peer/mail-identity.js';
import { TERMINAL_PHASE_TITLES, type TerminalPhaseTitle } from './parent/terminal-mail.js';

const POLL_INTERVAL = 5000; // 5 seconds
const CONFUSION_THRESHOLD = 10; // Same as main process
const MIN_MESSAGES_FOR_HINT = 6; // Same as main process

// State
let teammateName = '';
let teammateRole = '';
let ctx: AgentContext;
let shutdownRequested = false;
let triologuePath = '';
let pendingModeChange: 'plan' | 'normal' | null = null;

// Working directory — always the process cwd (the lead workdir)
const WORKDIR = process.cwd();

// Budget/deadline tracking
let budgetSent = false;
let startTime = 0;
let deadlineMs = 0; // Absolute deadline in ms (computed from eta)

// True once the first LLM turn has actually run — i.e. the worker is working,
// independent of whether it ever declared an ETA. Heartbeats are gated on this,
// not on `budgetSent`: a teammate forbidden to call mail_to still needs its
// liveness visible to the lead.
let workStarted = false;

// === Bounded no-tool-call reminders ===
// A REMINDER the model cannot satisfy (it is forbidden to call the tool being
// requested) re-enters the loop verbatim and becomes a pure text self-loop: no
// tool call, no idle, and no event that could wake the lead's tm_await. Every
// such reminder therefore saturates after a bounded number of injections, and
// the turn is then closed into a terminal state (completion mail + idle).
// MAX_BUDGET_NUDGES bounds the "request a time budget" nag;
// MAX_ALLOWED_NO_TOOL_TURNS bounds text-only turns that made no tool call at all.
const MAX_BUDGET_NUDGES = 3;
const MAX_ALLOWED_NO_TOOL_TURNS = MAX_ALLOWED_NO_TOOL_TURNS_CAP;

// Heartbeat interval (30s)
const HEARTBEAT_INTERVAL_MS = 30_000;

// Time nudge every N rounds
const TIME_NUDGE_INTERVAL = 3;

// === Per-turn watchdog ===
// Caps how long a single retryChat (main-loop turn OR compact summarization)
// may block. Without this, a hung/slow LLM call keeps status at 'working'
// forever and starves the cooperative mail poll at the top of the while-loop
// (see "stuck teammate" investigation: lead's mail sits unread in
// unread-{name}.jsonl until the ETA deadline). When the watchdog fires we
// abort the in-flight call, mail a WARNING to lead, inject a SYSTEM note, and
// let the loop continue so mail polling resumes.
//
// Budget-aware: when an ETA deadline is set we use a fraction of the REMAINING
// budget per turn so a single turn can never eat the whole budget. When no
// budget is set yet we fall back to a fixed cap.
const TURN_WATCHDOG_FALLBACK_MS = 180_000; // 3 min cap when no ETA budget
const TURN_WATCHDOG_MIN_MS = 60_000; // never shorter than 60s
const TURN_WATCHDOG_BUDGET_FRACTION = 0.5; // use up to half of remaining budget

/**
 * Per-turn watchdog for this worker: composes the turn deadline with the
 * process cancel token. See src/context/turn-watchdog.ts for the composition
 * and for why the two abort sources must stay distinguishable.
 * The caller MUST call clearTimeout() once the awaited call settles, or the
 * timer keeps a dangling reference.
 */
function createTurnWatchdog(): TurnWatchdog {
  const remaining = budgetSent && deadlineMs > 0 ? deadlineMs - Date.now() : Infinity;
  return composeTurnWatchdog(TURN_WATCHDOG_BUDGET_FRACTION, TURN_WATCHDOG_FALLBACK_MS, TURN_WATCHDOG_MIN_MS, remaining);
}

/**
 * Mail a WARNING to the lead that this teammate's LLM turn timed out and was
 * aborted. Also injects a SYSTEM note into the triologue so the next turn
 * knows the previous turn was interrupted (prevents the LLM from assuming its
 * last attempt succeeded).
 */
function reportStuckTurn(reason: string, elapsedMs: number): void {
  const secs = Math.round(elapsedMs / 1000);
  const text =
    `Teammate "${teammateName}" appears stuck (${reason}) — LLM turn aborted after ${secs}s. ` +
    `Mail polling has resumed; if you sent mail it will be picked up on the next loop iteration. ` +
    `If this repeats, consider tm_remove to terminate or extend the ETA via mail_to.`;
  try {
    ctx.team.mailTo('lead', `WARNING: ${teammateName} stuck`, text);
  } catch {
    // mailTo may fail if ctx not ready — best-effort
  }
  try {
    ctx.core.brief('warn', 'watchdog', text);
  } catch {
    // ignore
  }
}

/**
 * Try to mail the lead a WARNING. Best-effort by contract: this is a courtesy
 * notice fired while the worker is about to go idle, so a send failure must
 * never crash the loop or block the idle transition. Returns whether the mail
 * was actually handed off, so the caller can word its SYSTEM note from the
 * real outcome instead of asserting a delivery that may not have happened.
 */
function notifyLeadInBestEffort(title: string, text: string): boolean {
  try {
    ctx.team.mailTo('lead', title, text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mail the lead a TERMINAL notice, and tell the caller whether it landed.
 *
 * `ctx.team.mailTo` (child/team.ts) is a SYNCHRONOUS file append with no
 * internal try/catch, so "no throw" means the bytes are on disk. What it cannot
 * promise is that the LEAD is still alive to read them — that is out of scope
 * here and is what the status flip covers.
 *
 * The TITLE is constrained to {@link TERMINAL_PHASE_TITLES}: it is the
 * correlation the parent uses to reconcile a mailbox wake
 * (`src/context/parent/terminal-mail.ts`), so a free-form subject would write a
 * report no receipt can account for.
 */
function sendTerminalMail(title: TerminalPhaseTitle, text: string): boolean {
  try {
    ctx.team.mailTo('lead', title, text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Record WHY this phase ended AND whether the report reached the lead, before
 * the status flip to idle.
 *
 * Order matters: `awaitTeammates` stops the lead's wait the moment no teammate
 * is `working`, so a reason reported after `enterIdleState()` would race the
 * wake-up it is supposed to explain. Reporting it first means a woken lead can
 * always read a reason; reporting it never means the lead reads a bare `idle`,
 * which is indistinguishable from completion.
 *
 * The two fields answer different questions and are reported together:
 * `reason` is what the worker decided about its WORK, `delivered` is whether
 * the report carrying it reached the lead's mailbox. A completed phase whose
 * report was lost must not read as a delivered result, so the transport outcome
 * travels as its own field instead of being folded into the reason.
 *
 * The record lives in the PARENT process: `MemoryStore` is a module-level Map
 * and this worker is a separate `spawnTsx` process whose copy holds no
 * teammate row, so a local write is a silent no-op (`updateTeammateTerminalReason`
 * returns false, it does not throw). The IPC notification is the only channel
 * that reaches the authoritative record, which is why the outcome leaves
 * through `closePhase` rather than a store write.
 */
/**
 * Open the terminal window on the PARENT side.
 *
 * The parent can only learn "a report is on its way" from the process that is
 * writing it. The mailbox write and the `terminal_idle` IPC travel different
 * channels, so a wake on the mailbox is visible strictly before the parent can
 * record the outcome — and a parent that had to infer it would either defer on
 * ordinary mail or return a receipt that is still empty. This message is the
 * fact itself.
 *
 * It carries no record: nothing has changed yet (the ring is appended at the
 * terminal write), so it must not consume a `seq`.
 *
 * NOT called directly by the terminal paths — `closePhase` is the only caller,
 * because the ordering below is the guarantee, not a convention.
 */
function announceTerminalWindow(reason: TeammateTerminalReason, delivered: boolean): void {
  ipc.sendNotification('terminal_begin', { reason, delivered: delivered ? 'delivered' : 'failed' });
}

/**
 * Close a phase. The one place a terminal sequence starts.
 *
 * ORDER IS THE CONTRACT, and it is fixed here so no call site can get it wrong:
 *
 *   1. `terminal_begin` — the terminal window opens on the PARENT side. It must
 *      precede the mailbox write, because the mailbox wake is what can race the
 *      receipt: a parent that has not yet been told a report is coming returns a
 *      receipt without the outcome, which is exactly the race the announcement
 *      exists to eliminate. The one-tick deferral the parent applies cannot help
 *      before this message arrives — nothing establishes the deferral condition
 *      yet.
 *   2. `deliver` — the mailbox write. The terminal wording may need the decision
 *      that precedes it, but never the outcome of the write itself, so it is
 *      passed as a `delivery` callback evaluated AFTER the window is open.
 *   3. `terminal_idle` — the outcome AND the idle status in one acknowledged IPC
 *      write. Both facts belong on the same message: the worker is normally
 *      killed soon after (`setImmediate` in the lifecycle handlers), so a reason
 *      sent separately can lose the race against the exit while the status
 *      arrives, and the parent then records `idle` with no outcome.
 *
 * Awaiting the returned promise means the bytes are on the wire before the
 * caller enters the wait loop.
 *
 * @param reason    why the phase ended
 * @param deliver   writes the report to the lead's mailbox; returns whether the
 *                  bytes landed (`ctx.team.mailTo` is a synchronous file append,
 *                  so "did not throw" means they did)
 */
async function closePhase(reason: TeammateTerminalReason, deliver: () => boolean): Promise<boolean> {
  // The window opens BEFORE the write, so `delivery` is filled in afterwards;
  // the announcement's payload is informational (the authoritative delivery
  // fact travels with `terminal_idle` below), so it never has to be predicted.
  announceTerminalWindow(reason, true);
  const delivered = deliver();
  await sendTerminalIdle(reason, delivered ? 'delivered' : 'failed');
  return delivered;
}

/**
 * Create a triologue that persists messages to disk.
 * Uses TriologueLite — the teammate-only simplified facade over the shared
 * triologue submodules (store/compact/pending-tools/tp-fix). Teammates don't
 * need the lead-only features (wrap-up, hint round, longtext dump).
 *
 * @param name - Teammate name (for fallback path generation)
 * @param assignedPath - Pre-assigned path from parent (optional)
 */
function createPersistentTriologue(name: string, assignedPath?: string): TriologueLite {
  // Use assigned path if provided, otherwise generate in session dir
  if (assignedPath) {
    triologuePath = assignedPath;
  } else {
    // Fallback: use session directory
    const sessionId = getSessionContext();
    const sessionDir = getSessionDir(sessionId);
    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true });
    }
    const timestamp = Math.floor(Date.now() / 1000);
    triologuePath = path.join(sessionDir, `triologue-${name}-${timestamp}.jsonl`);
  }

  // Clear existing file on start
  fs.writeFileSync(triologuePath, '', 'utf-8');

  // The JSONL transcript writer (shared with the lead facade triologue.ts):
  // ONE fs.appendFileSync per appended message, never throws — errors
  // surface via the onError callback. The child has no agentIO/loopEvents,
  // so route through ctx.core.verbose (the IPC verbose notification the
  // parent prints under -v). Without this, a disk-full / permission /
  // invalid-path failure drops EVERY subsequent message from the durable
  // transcript with zero diagnostic.
  const transcriptWriter = new JsonlTranscriptWriter(triologuePath, (writeErr) => {
    ctx.core.verbose(
      'triologue',
      `Transcript write failed: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`
    );
  });

  const triologue = new TriologueLite({
    tokenThreshold: getTokenThreshold(),
    onMessage: (msg) => {
      // Per-piece contract (the {A, AB} fix): append EXACTLY ONE flat line
      // per appended message — the piece arrives pre-stamped with
      // kind/user_origin from the facade dispatcher; the writer
      // adds the timestamp. A merely-mutating call (user()/note() combine)
      // emits a 'merge' piece instead of a full resent snapshot.
      transcriptWriter.append(asAppendablePiece(msg));
    }
  });

  // Register the platform + calendar project-context populator so the child
  // delivers (## Platform, ## Calendar) the same way the lead does — via the
  // populator registry (commit ab73acc) rather than buildCommonSections().
  // This keeps the child's system prompt byte-stable between compact/clear
  // boundaries (preserving the prompt-cache prefix) while still refreshing
  // the environment info at the boundary where the prefix changes anyway.
  triologue.registerProjectContextPopulator(() => buildPlatformCalendarMessages());
  // node_modules reminder — detects node_modules/ in cwd and reminds the
  // teammate to exclude it from ls/search (the bash tool does not auto-exclude
  // like `rg` does). Same stable-prefix pattern as above: re-checked
  // only at rebuild boundaries, zero messages when no node_modules/ exists.
  triologue.registerProjectContextPopulator(() => buildNodeModulesReminderMessages());
  // tool alternatives — the toolset has NO grep tool, so every teammate needs
  // the bash replacements (rg first) spelled out. Static content, stable across
  // rebuilds.
  triologue.registerProjectContextPopulator(() => buildToolAlternativesMessages());
  // mindmap index — the top-level node titles of the project's compiled
  // mindmap, so a teammate reaches the same knowledge tree the lead does
  // instead of being told to call recall("/") blind. The teammate never loads
  // a mindmap onto its own core, so the tree is read from disk at each
  // rebuild boundary (compact/clear) — where the conversation prefix already
  // changes, so re-reading costs no prompt cache. The read goes through
  // loadMindmapWithPatches so the maintainer's [P] nodes are included: reading
  // mindmap.json alone would show a teammate a memory the lead no longer has.
  // Presence-gated: loadMindmapWithPatches THROWS when mindmap.json is absent,
  // and a populator failure surfaces as a red error on every rebuild.
  triologue.registerProjectContextPopulator(() => {
    const workDir = ctx.core.getWorkDir();
    const mindmapPath = get_default_mindmap_path(workDir);
    if (!fs.existsSync(mindmapPath)) return [];
    // The loader's diagnostics go to ctx.core.verbose, NOT console.log: the
    // child's stdout is a pipe its parent never drains, so a console write here
    // would reach nobody — and once the pipe fills it would block this very
    // rebuild inside its own populator.
    return buildMindmapIndexMessages(
      loadMindmapWithPatches(mindmapPath, workDir, (m) => ctx.core.verbose('mindmap', m))
    );
  });
  // wiki domains — surfaces the live registered domain names so the teammate
  // passes a real domain to wiki_get instead of inventing one. Read through
  // loadDomains() at each rebuild boundary, keeping the prompt-cache prefix
  // stable between rebuilds; a zero-message no-op when no domain is registered.
  triologue.registerProjectContextPopulator(() => buildWikiDomainsMessages(loadDomains()));
  // skill jargons — the words skills declare with a trailing `*` (`backlog*`),
  // which carry a project-specific meaning. Published as a plain word list so
  // the teammate searches the skills instead of guessing the word's sense.
  // Read through silentLoader.getSkillJargons() at each rebuild boundary
  // (loadAll() runs before the triologue is built), keeping the prompt-cache
  // prefix stable; a zero-message no-op when no skill declares a jargon.
  triologue.registerProjectContextPopulator(() => buildSkillJargonMessages(silentLoader.getSkillJargons()));
  // Skill keywords are NO LONGER injected here as a project-context
  // populator. The available skill-keyword list is now passed into the
  // extractKeywords() LLM call (suggestSkill in collect.ts step 6) as
  // a system-message input, so the LLM selects relevant keywords from the
  // actual available list based on the X+Y+Z composite. Teammates don't run
  // the COLLECT state, so they don't do skill discovery via extractKeywords;
  // task-focused teammates receive skill needs from the lead's HINT-driven
  // discovery.
  // Initial build so the child's very first getMessages() carries the content.
  triologue.rebuildProjectContext();

  return triologue;
}

// === Main Teammate Loop ===
async function teammateLoop(prompt: string, triologuePathArg?: string): Promise<void> {
  const triologue = createPersistentTriologue(teammateName, triologuePathArg);
  triologue.user(prompt);

  const tools = silentLoader.getToolsForScope('child');
  // Send ready notification (path already registered by parent)
  ipc.sendNotification('teammate_ready', { name: teammateName });

  // Record the triologue file path in the lead's transcript so /load can
  // recover it directly from the lead JSONL. This decouples session
  // restoration from tm_create positional alignment: the path is
  // self-reported by the teammate that actually created the file, and
  // lands in the lead's triologue as a [MAIL] note at the next COLLECT.
  // Format chosen to be greppable: "[READY] triologue file: <path>".
  ctx.team.mailTo('lead', 'Teammate ready', `[READY] triologue file: ${triologuePath}\nname: ${teammateName}`);

  // Todo nudging state (counter-based, same as lead agent)
  let nextTodoNudge = 3;
  let lastTodoState = '';

  // Confusion tracking
  let nextBriefNudge = 5;

  // Tools that are purely exploratory (information gathering)
  const EXPLORATION_TOOLS = new Set([
    'read_file',
    'web_search',
    'web_fetch',
    'brief',
    'issue_list',
    'bg_print',
    'tm_print',
    'question',
    'recall'
  ]);

  // Loop-scope tracking for time management
  let lastHeartbeatTime = Date.now();
  let nextTimeNudge = TIME_NUDGE_INTERVAL;

  // Tools that modify state (progress indicators).
  // NOTE: `broadcast` is deliberately absent — it is main-only, so a child can
  // never call it and the entry could never fire. Listing it here would only
  // suggest the child has a broadcast path it does not have (ChildTeam had a
  // request-forwarding stub, now deleted: no `team_broadcast` IPC exists).
  const ACTION_TOOLS = new Set([
    'write_file',
    'edit_file',
    'todo_create',
    'todo_update',
    'issue_create',
    'issue_close',
    'issue_claim',
    'issue_comment',
    'blockage_create',
    'blockage_remove',
    'tm_create',
    'tm_remove',
    'bg_create',
    'bg_remove',
    'mail_to',
    'git_commit'
  ]);

  // Read-only bash classification is derived from the command's INTENT verb
  // (READ/FIND/TEST), not from a regex over the command string. The old regex
  // was anchored to Unix/Git-Bash verbs, so on Windows every PowerShell read
  // (`Select-String`, `Get-Content`, `Get-ChildItem`, `npx …`) failed it, was
  // counted as a mutating bash, and charged confusion every turn — pure
  // exploration was penalized. The intent parser (already required by the
  // bash tool and already validated on the grant path) is platform-agnostic.
  // NOTE: an absent/unparseable intent falls back to "mutating" below — the
  // same conservative behaviour as the regex it replaces.

  // Track recent tool calls for repetition detection
  const recentToolCalls: string[] = [];

  // === Loop-level failure backoff + circuit breaker ===
  // When retryChat exhausts its 4× retries on a hung endpoint (e.g. Ollama
  // cloud wsarecv timeout), the error propagates here. Without this counter
  // the loop would wait a flat 1s and immediately retry the SAME iteration
  // against the same hung endpoint — another ~87s stuck cycle, repeating
  // until the network recovers. Instead: exponential backoff between loop
  // retries, and after MAX_CONSECUTIVE_FAILURES transition to idle (resumes
  // mail polling so the lead can intervene / the worker isn't "working" but
  // unreachable). Reset to 0 on any successful LLM turn.
  let consecutiveFailures = 0;
  const MAX_CONSECUTIVE_FAILURES = 3;
  const MAX_LOOP_BACKOFF_MS = 10_000;
  // Transient (network) errors get their own streak: they self-heal when the
  // endpoint/network recovers, so they retry FOREVER with capped backoff and
  // never trip the idle circuit breaker. Only fatal errors (auth/model/config)
  // count toward MAX_CONSECUTIVE_FAILURES.
  let networkStreak = 0;

  // === Empty-turn guard ===
  // An assistant turn with NEITHER content NOR tool calls is not "task done" —
  // it is the LLM having emitted nothing (typically right after a failed tool
  // call, e.g. a malformed mail_to). An empty turn must still produce the
  // phase-complete mail: auto-idling here silently drops the
  // undelivered deliverable (observed: sim-b's 7 empty turns and its lost ROOT C
  // report). Now an empty turn re-prompts via the existing REMINDER, bounded by
  // emptyTurnRetries so it can never spin forever; only a CONTENTFUL text-only
  // turn can declare the phase complete. CLEARED to 0 whenever the LLM produces
  // tool calls (forward progress). The count is consecutive, so a phase is not
  // given up on because of empties scattered across an otherwise productive run.
  let emptyTurnRetries = 0;
  const MAX_EMPTY_TURN_RETRIES = MAX_EMPTY_TURN_RETRIES_CAP;

  // Bounded reminder counters (see MAX_BUDGET_NUDGES / MAX_ALLOWED_NO_TOOL_TURNS).
  // `budgetNudges` counts injections of the "request a time budget" reminder.
  // `noToolStreak` counts CONSECUTIVE contentful text-only turns that made no
  // tool call; a tool call is forward progress and ends the run, so it is
  // cleared there (the tool-call branch below), not only in the two terminal
  // branches. `decideNoToolCall` owns the increment and the saturation reset;
  // this block only persists what it returns.
  // All three counters are re-armed after a bounded-exhaustion idle or a
  // completed phase, so a teammate that is later woken by fresh mail gets a
  // fresh allowance instead of being forced idle on its first turn.
  let budgetNudges = 0;
  let noToolStreak = 0;

  // Check if tool result indicates error
  function isErrorResult(result: string): boolean {
    if (!result) return false;
    const lower = result.toLowerCase();
    if (lower.startsWith('error:') || lower.startsWith('error ') || lower.startsWith('fatal:')) return true;
    if (/command failed with exit code \d+/.test(lower)) return true;
    if (lower.includes('eacces') || lower.includes('enoent') || lower.includes('eperm')) return true;
    if (lower.includes('permission denied')) return true;
    return false;
  }

  // "Probe miss" heuristic for the three path-probe substrings. These are NOT
  // errors on their own: a read_file on an optional path, a grep with no
  // match, or a bash that exits non-zero can all legitimately report one.
  // They charged +2 unconditionally, so ordinary "probe → miss → probe
  // elsewhere" exploration drove the confusion index to the guidance gate.
  // Charged only for non-exploration tools AND only when the phrase is at the
  // HEAD of the output (a real missing-file error), never when it merely
  // appears inside a large successful result.
  function probeMiss(toolName: string, result: string): boolean {
    if (EXPLORATION_TOOLS.has(toolName)) return false;
    if (!result) return false;
    return /^\s*(not found|does not exist|no such file)/i.test(result.slice(0, 200));
  }

  while (!shutdownRequested) {
    sendStatus('working');
    // The worker is running from its first turn on — heartbeat liveness must
    // not wait for a mail_to(eta) that may never be permitted (see P3).
    workStarted = true;
    // The heartbeat's time base: elapsed work must be measured from the FIRST
    // turn, not from the first budget. `startTime` used to be initialised only
    // when an eta>0 mail_to succeeded, so a teammate that never declared a
    // budget reported `Date.now() - 0` — about 1.79e9 seconds, a figure that
    // discredits itself while claiming "still working".
    if (startTime === 0) startTime = Date.now();

    const lastRole = triologue.getLastRole();

    try {
      // 1. Collect mails from file-based mailbox
      //    Self-contained MAIL entries: sender + title + body + an explicit
      //    reply line. `mail.from` IS the mail_to `name` argument (for a peer
      //    it is the "<session-id>/lead" identity), so spell out the reply call.
      const mails = ctx.mail.collectMails();
      if (mails.length > 0) {
        // One note PER MAIL, numbered — the formatter is shared with the lead's
        // COLLECT so a child and the lead render a mail identically.
        mails.forEach((mail, i) => {
          triologue.note('MAIL', formatMailNote(mail, i + 1, mails.length));
        });
      }

      // 2. Check for pending mode change notifications
      //    The LEAD's mode changed, not ours (the child always runs 'normal').
      //    Mutating tools still route their grant to the parent, which evaluates
      //    it against the LEAD's mode — so the parent gate denies writes in plan
      //    mode. Our tool list never changes, so this note is the only signal.
      if (pendingModeChange) {
        if (pendingModeChange === 'normal') {
          triologue.note(
            'SYSTEM',
            "FYI: the LEAD's mode is now 'normal'. Write_file/edit_file and bash mutation verbs are permitted again by the parent grant gate. Re-orient on your open todos before acting."
          );
        } else {
          triologue.note(
            'SYSTEM',
            "FYI: the LEAD's mode is now 'plan'. Your own run-mode is unchanged (teammates always run in normal mode), but while the lead is in plan mode the parent grant gate will DENY write_file/edit_file and bash mutation verbs — stay on READ/TEST verbs, or expect a grant rejection until the lead returns to normal mode. Re-orient on your open todos before acting."
          );
        }
        pendingModeChange = null;
      }

      // 3. Todo nudging with counter and state tracking
      if (ctx.todo.hasOpenTodo()) {
        const currentTodoState = ctx.todo.printTodoList();
        if (currentTodoState !== lastTodoState) {
          nextTodoNudge = 3; // Reset for new todo state
          lastTodoState = currentTodoState;
        }
        nextTodoNudge--;
        if (nextTodoNudge === 0) {
          triologue.note('REMINDER', `Update your todos. ${ctx.todo.printTodoList()}`);
          nextTodoNudge = 3;
        }
      }

      // 4. Time reminder if budget is set (every N rounds)
      if (budgetSent) {
        nextTimeNudge--;
        if (nextTimeNudge <= 0) {
          nextTimeNudge = TIME_NUDGE_INTERVAL;
          const remaining = Math.max(0, Math.round((deadlineMs - Date.now()) / 1000));
          triologue.note(
            'REMINDER',
            `~${remaining}s left.${remaining < 30 ? ' Send mail_to with a new eta to extend.' : ''}`
          );
        }
      }

      // 5. Build system prompt and call LLM
      // Ensure we have a valid message sequence before calling LLM
      if (lastRole === 'assistant') {
        // Last message was assistant with no tool calls - need user message before next LLM call
        // This can happen after resuming from idle without new input.
        //
        // Do NOT blanket-inject "Continue with your task." — that is a
        // synthetic "continue" directive the teammate reads as sanction to
        // auto-progress without review. Only bridge when there is genuinely
        // in-flight work to resume (an open todo), and frame it as
        // re-orienting on that specific task rather than drifting forward.
        // When there is no open todo, there is nothing to resume — injecting
        // "continue" would push the teammate to fabricate work instead of
        // idling or reporting completion.
        if (ctx.todo.hasOpenTodo()) {
          triologue.note('REMINDER', 'Re-orient on your open todos and decide the next step.');
        }
      }

      triologue.setSystemPrompt(buildNormalModePrompt(WORKDIR, { name: teammateName, role: teammateRole }));

      // === Auto-compact at the top of the LLM stage (before retryChat) ===
      // Relocated from inside the tool execution loop. Running it here means
      // `tools` (computed once at line 177) is in scope and triologue.getMessages()
      // is the EXACT cache prefix the retryChat below will use — so the forkChat
      // inside compact() is a guaranteed cache hit. When a prior tool result
      // pushed us over the threshold, this catches it before the next LLM call.
      // Guarded by the same turn watchdog as retryChat so a hung summarization
      // cannot block mail polling.
      if (triologue.needsCompact()) {
        const compactWatchdog = createTurnWatchdog();
        const compactStart = Date.now();
        try {
          await triologue.compact(undefined, compactWatchdog.signal, tools, await ctx.wiki.listDomains());
        } catch (err) {
          if (err instanceof StreamAbortedError && compactWatchdog.signal.aborted) {
            if (compactWatchdog.cause() === 'shutdown') {
              // Cooperative unwind: the lead is removing this teammate. No
              // "stuck" report, no context note, no fall-through to retryChat.
              compactWatchdog.clearTimeout();
              ctx.core.verbose('worker', 'compact aborted by teammate shutdown');
              return;
            }
            const elapsed = Date.now() - compactStart;
            reportStuckTurn('compact summarization watchdog', elapsed);
            triologue.note(
              'SYSTEM',
              `Auto-compact summarization was aborted by the stuck-teammate watchdog after ${Math.round(elapsed / 1000)}s. ` +
                `Context remains over the threshold; compaction retries next turn — keep this turn small ` +
                `(finish the current step, avoid large reads) so the retry succeeds.`
            );
          } else {
            // Non-watchdog compact error: surface but don't crash the worker.
            ctx.core.brief('error', 'compact', `Compact failed: ${(err as Error).message}`);
            triologue.note(
              'SYSTEM',
              `Auto-compact failed: ${(err as Error).message}. Continuing without compaction — ` +
                `context stays over the threshold; if the next call fails, reduce what you emit this turn and retry.`
            );
          }
        } finally {
          compactWatchdog.clearTimeout();
        }
        ctx.core.resetConfusionIndex();
        recentToolCalls.length = 0;
        // Fall through to retryChat with the fresh (compacted) context.
      }

      // Per-turn watchdog: abort the LLM call if it blocks past the turn
      // deadline so mail polling at the top of the loop can resume. Without
      // this a hung retryChat keeps status 'working' and starves the mail
      // poll indefinitely (the "stuck teammate" symptom).
      const watchdog = createTurnWatchdog();
      const turnStart = Date.now();
      let response;
      try {
        response = await retryChat(
          {
            model: getChatModel(),
            messages: triologue.getMessages(),
            tools
          },
          { signal: watchdog.signal, noSpinner: true }
        );
      } catch (err) {
        watchdog.clearTimeout();
        if (err instanceof StreamAbortedError && watchdog.signal.aborted) {
          if (watchdog.cause() === 'shutdown') {
            // The lead is removing this teammate: unwind quietly. Reporting a
            // "stuck turn" here would mail a misleading WARNING and the loop
            // would continue into another turn the shutdown just cancelled.
            ctx.core.verbose('worker', 'LLM turn aborted by teammate shutdown');
            return;
          }
          // Watchdog fired: report and let the loop continue (mail poll resumes).
          const elapsed = Date.now() - turnStart;
          reportStuckTurn('LLM turn watchdog', elapsed);
          triologue.note(
            'SYSTEM',
            `Previous LLM turn was aborted by the stuck-teammate watchdog after ${Math.round(elapsed / 1000)}s ` +
              `(likely the LLM endpoint hung). No response was received. ` +
              `Check mailbox for any new instructions from lead and re-orient on your open todos before proceeding.`
          );
          continue;
        }
        // Non-watchdog error: rethrow into the outer try/catch (briefs + 1s pause + retry).
        throw err;
      }
      watchdog.clearTimeout();

      // LLM turn succeeded — reset the loop-level failure counters.
      consecutiveFailures = 0;
      networkStreak = 0;

      const assistantMessage = response.message;
      const reasoningContent = (assistantMessage as unknown as Record<string, unknown>).reasoning_content as
        | string
        | undefined;
      const toolCalls = assistantMessage.tool_calls as ToolCall[] | undefined;

      // No per-turn confusion increment: the main process scores confusion
      // only on tool execution (repetition/errors), not per LLM turn. A
      // blanket +1 per turn made normal multi-step work (read→grep→edit…)
      // accumulate to the threshold (~10 turns) and fire spurious guidance
      // requests. Scoring now happens per-tool below, aligned with tool.ts.

      // Every tool-less turn consumes ONE retry or ONE streak slot; the
      // exact value is decided by `decideNoToolCall`, so nothing here may
      // pre-increment. `MAX_*` are caps the decision compares against, not
      // "retries allowed" counts.
      if (!toolCalls || toolCalls.length === 0) {
        const hasContent = !!(assistantMessage.content && assistantMessage.content.trim());

        // Register the assistant message (no tool calls to track)
        triologue.agent(assistantMessage.content || '', undefined, { reasoningContent });

        nextBriefNudge = 5;

        // WHAT this turn means is decided by a pure function, so the branch
        // order itself is unit-testable — see teammate-no-tool-decision.ts.
        // Every side effect below is still owned here.
        const verdict = decideNoToolCall(
          {
            hasContent,
            hasOpenTodo: ctx.todo.hasOpenTodo(),
            maxNoToolTurns: MAX_ALLOWED_NO_TOOL_TURNS,
            emptyTurnRetries,
            maxEmptyTurnRetries: MAX_EMPTY_TURN_RETRIES
          },
          noToolStreak
        );
        emptyTurnRetries = verdict.emptyTurnRetries;
        noToolStreak = verdict.noToolStreak;

        if (verdict.decision === 'emptyGiveUp') {
          // The LLM keeps returning empty even after re-prompts. Surface it
          // to the lead rather than silently going idle with no report.
          // The count is the number of RESPONSES it took, which is one more
          // than the retry cap (see emptyResponsesNoticeCount) — reporting the
          // cap overstated how quickly the worker gave up on itself.
          const emptyResponses = emptyResponsesNoticeCount(MAX_EMPTY_TURN_RETRIES);
          const delivered = await closePhase('gave_up', () =>
            sendTerminalMail(
              TERMINAL_PHASE_TITLES.notComplete,
              `Teammate "${teammateName}" returned ${emptyResponses} consecutive EMPTY responses ` +
                `(no content, no tool calls) and is entering idle. The phase is NOT complete — no deliverable ` +
                `was sent, and this is an EMPTY OUTPUT stall rather than a no-tool-call stall. ` +
                `Consider sending mail with explicit instructions, or tm_remove.`
            )
          );
          triologue.note(
            'SYSTEM',
            delivered
              ? `Produced ${emptyResponses} consecutive empty responses (no content, no tool calls). ` +
                  `The lead has been notified that the phase is NOT complete. Entering idle to resume mail polling.`
              : `Produced ${emptyResponses} consecutive empty responses. The notice could NOT be delivered — ` +
                  `the lead will see this teammate go idle without an explanation. Entering idle.`
          );
          const result = await enterIdleState(triologue);
          if (result === 'shutdown') {
            process.exit(0);
          }
          // Re-arm the phase-local counters: the phase can be woken by fresh
          // mail, and a new phase must not inherit the exhausted one's streak.
          budgetNudges = 0;
          noToolStreak = 0;
          emptyTurnRetries = 0;
          continue;
        }

        if (verdict.decision === 'finish') {
          // A contentful text-only turn with no open todo is the teammate saying
          // it has finished. The mail names the OUTCOME rather than being the
          // outcome itself: the authoritative record is the teammate row, and
          // the mail is what the lead reads when it wakes. Neither needs a
          // budget to have been declared (INV-1).
          //
          // Delivery is recorded SEPARATELY from the decision: a completed
          // phase whose report never left this process is not a delivered
          // result, and the lead must be able to tell the two apart.
          const delivered = await closePhase('completed', () =>
            sendTerminalMail(TERMINAL_PHASE_TITLES.completed, assistantMessage.content || '')
          );
          if (!delivered) {
            triologue.note(
              'SYSTEM',
              'This phase completed but the completion mail could NOT be delivered — the lead will see this ' +
                'teammate go idle without the report. Entering idle; recover by mailing again on the next phase.'
            );
          }
          const result = await enterIdleState(triologue);
          if (result === 'shutdown') {
            process.exit(0);
          }
          // Resume work phase — the reminders re-arm for the next phase; the
          // PARENT clears the finished phase's reason when it sees `working`.
          budgetNudges = 0;
          noToolStreak = 0;
          continue;
        }

        if (verdict.decision === 'blocked') {
          // The turn never converts into a tool call, so close it into a
          // terminal state instead of re-prompting once more.
          //
          // ONE mail, not two: this branch used to send a best-effort WARNING
          // and then a 'Teammate phase blocked' notice. Both landed in the same
          // `unread-lead.jsonl`, and COLLECT drains that mailbox in one pass —
          // so the pair was not redundancy, it was the same event delivered
          // twice, with one write failure able to kill both. The single notice
          // below carries everything the lead needs to act.
          const streakNote = `${MAX_ALLOWED_NO_TOOL_TURNS + 1} turns with no tool call`;
          const delivered = await closePhase('blocked', () =>
            sendTerminalMail(
              'Teammate phase blocked',
              `${assistantMessage.content || '(no content)'}

[BLOCKED: ${streakNote} while todos were still open — this phase is NOT complete. ` +
                `Send explicit instructions, or tm_remove to release the name.]`
            )
          );
          triologue.note(
            'SYSTEM',
            delivered
              ? `Made no tool call for ${streakNote}. The lead has been notified this phase is BLOCKED; ` +
                  `entering idle to resume mail polling.`
              : `Made no tool call for ${streakNote}. The BLOCKED notice could NOT be delivered — the lead will ` +
                  `see this teammate go idle without an explanation. Entering idle; recover with a fresh mail.`
          );
          budgetNudges = 0;
          const result = await enterIdleState(triologue);
          if (result === 'shutdown') {
            process.exit(0);
          }
          continue;
        }

        // Budget reminder, saturating at MAX_BUDGET_NUDGES. It no longer
        // `continue`s into a self-loop: the nudge is injected and the turn then
        // falls through to the same terminal-state decision, so a teammate that
        // genuinely cannot mail still reaches idle in bounded turns.
        if (!budgetSent && budgetNudges < MAX_BUDGET_NUDGES) {
          budgetNudges++;
          triologue.note(
            'REMINDER',
            'Request a time budget from lead via mail_to(name="lead", eta=<seconds>, title="<subject>", content="<details>").'
          );
        } else if (!budgetSent) {
          triologue.note(
            'SYSTEM',
            `The time-budget reminder was suppressed after ${MAX_BUDGET_NUDGES} attempts — mail_to is evidently ` +
              `unavailable to this teammate. Deliver in your reply instead: your ending words are mailed to the lead ` +
              `automatically on a text-only turn with no open todos.`
          );
        } else {
          triologue.note(
            'REMINDER',
            'No tool calls were made. Re-read the task and your open todos, then call the tool that advances the next step.'
          );
        }
        continue;
      }

      // Tool calls present — this is forward progress. BOTH stall counters are
      // per-CONSECUTIVE-run measures, so a turn that produced a tool call ends
      // the run: a productive teammate must never be blocked by text-only turns
      // scattered between successful tool calls.
      emptyTurnRetries = 0;
      noToolStreak = 0;

      // There are tool calls — register assistant message with pending tool calls
      triologue.agent(assistantMessage.content || '', toolCalls, { reasoningContent });

      // 5. Execute tools
      for (const tc of toolCalls) {
        const toolName = tc.function.name;
        const args = tc.function.arguments as Record<string, unknown>;

        try {
          // The child's process cancel token, NOT a throwaway controller: when
          // the lead tears this teammate down, in-flight tools (web_fetch,
          // bash) observe the abort instead of running to their own timeout.
          const output = await silentLoader.execute(toolName, ctx, args, getProcessSignal());
          triologue.tool(toolName, output, tc.id);

          // NOTE: Auto-compact no longer runs inside the tool loop. It has
          // been relocated to the top of the LLM stage (before retryChat),
          // where `tools` is in scope and triologue.getMessages() is the
          // exact cache prefix the next LLM call will use — so the forkChat
          // inside compact() is a guaranteed cache hit. If a tool result
          // pushes us over the threshold here, the next loop iteration's
          // LLM-stage check catches it (at most one extra tool result over
          // threshold, harmless: the model context window > TOKEN_THRESHOLD).

          // Track budget from mail_to call.
          //
          // A REJECTED call must not latch `budgetSent`: mail_to.ts returns
          // without emitting `eta_update` when eta is missing, non-integer or
          // above 86400s, so a latched flag would hide the missing budget from
          // the nudge and the heartbeat (and the lead would never get a
          // deadline). Only a successful call with eta>0 counts as declared.
          //
          // The deadline must be refreshed on EVERY eta>0 mail — not only the
          // first — otherwise a teammate's own view of its budget freezes at
          // the initial eta while the LEAD's view keeps extending (mail_to.ts
          // passes eta to ChildTeam.mailTo, which emits eta_update for every
          // extension). That divergence is a real bug, not a cosmetic one:
          // once Date.now() passes the frozen deadlineMs, createTurnWatchdog()
          // computes remaining=0 → cap = max(min(0*0.5, 180s), 60s) = 60s
          // PERMANENTLY. Since the provider's retry escalation is 20→40→80→120s
          // (escalateFirstTokenTimeout), a 60s turn watchdog aborts the whole
          // retryChat before the 80s/120s attempts can run — so the extended
          // budget is ignored, every long turn emits a false "stuck" WARNING,
          // and the "Send mail_to with a new eta to extend" nudge (:327) gives
          // advice that cannot take effect. Refreshing deadlineMs here restores
          // the turn cap after an extension and makes the nudge followable.
          //
          // `budgetSent` remains a one-way latch (it gates the "request a
          // budget" nudge); the heartbeat's time base is `startTime`, set once
          // at the top of the loop and never re-anchored here — elapsed must
          // not restart on every extension.
          if (toolName === 'mail_to' && !isErrorResult(output)) {
            const eta = args?.eta as number | undefined;
            if (typeof eta === 'number' && eta > 0) {
              budgetSent = true;
              deadlineMs = Date.now() + eta * 1000;
            }
          }

          // Heartbeat every 30s to lead.
          //
          // Gated on `workStarted`, not `budgetSent`: the beat is the lead's
          // only liveness evidence for a teammate that never declared (or was
          // not allowed to declare) a budget, and withholding it is exactly what
          // makes such a teammate indistinguishable from a dead one.
          //
          // Observation, not wake-up: this goes over `brief` (the `type:'log'`
          // IPC path the parent renders as an `@<name>/progress` line), NOT the
          // mailbox. A mailbox write is a WAKE signal — `hasNewMails()` is a
          // size check, so every beat would rouse the lead's STOP into
          // COLLECT->LLM->STOP (a 30s beat beats the 60s wait valve, so the
          // cycle never ends). `mail` = "there is something to act on";
          // `brief` = "here is something to watch".
          if (workStarted && Date.now() - lastHeartbeatTime >= HEARTBEAT_INTERVAL_MS) {
            const elapsed = Math.round((Date.now() - startTime) / 1000);
            const budget = budgetSent ? '' : ', budget not declared';
            ctx.core.brief('info', 'progress', `${elapsed}s elapsed, still working${budget}.`);
            lastHeartbeatTime = Date.now();
          }
          // Confusion scoring based on tool classification
          // Check for repetition (same tool in last 5 calls)
          const isRepetition = recentToolCalls.includes(toolName);

          if (!EXPLORATION_TOOLS.has(toolName)) {
            if (toolName === 'bash') {
              const rawIntent = args?.intent;
              const parsedIntent = parseIntent(typeof rawIntent === 'string' ? rawIntent : '');
              const readOnlyBash = parsedIntent ? isReadOnlyVerb(parsedIntent.verb) : false;
              if (!readOnlyBash) {
                if (isRepetition) {
                  ctx.core.increaseConfusionIndex(1);
                } else {
                  ctx.core.increaseConfusionIndex(-1);
                }
              }
            } else if (ACTION_TOOLS.has(toolName)) {
              if (isRepetition) {
                // mail_to is highly confusing when repeated
                if (toolName === 'mail_to') {
                  ctx.core.increaseConfusionIndex(2);
                } else {
                  ctx.core.increaseConfusionIndex(1);
                }
              } else {
                ctx.core.increaseConfusionIndex(-1);
              }
            }
          }

          // Track recent tool calls (keep last 5)
          recentToolCalls.push(toolName);
          if (recentToolCalls.length > 5) {
            recentToolCalls.shift();
          }

          // Error results increase confusion
          if (isErrorResult(output) || probeMiss(toolName, output)) {
            ctx.core.increaseConfusionIndex(2);
          }

          // Reset brief nudge only when brief tool is used
          if (toolName === 'brief') {
            nextBriefNudge = 5;
          }
        } catch (err) {
          // Cancellation is the LEAD's shutdown, not a teammate failure: do not
          // brief it as an error, do not push a confusion point, and do not hand
          // the model a retryable tool result. Mirror the lead's TOOL state —
          // close out the outstanding calls so triologue parity holds (the
          // assistant message above registered them as pending), then unwind.
          if (isCancellation(err, getProcessSignal())) {
            ctx.core.verbose('worker', `${toolName} cancelled: ${(err as Error).message}`);
            // Close EVERY call still outstanding (this one plus any later in the
            // list) so triologue parity holds: the assistant message above
            // registered them as pending, and a tool message must answer each.
            const pendingIds = toolCalls.slice(toolCalls.indexOf(tc));
            for (const pendingCall of pendingIds) {
              // Each result must carry ITS OWN function name: triologue pairs a
              // tool message with its pending call, and stamping every result
              // with the first cancelled tool's name mislabels the rest.
              triologue.tool(
                pendingCall.function.name,
                'Tool execution cancelled (teammate is shutting down).',
                pendingCall.id
              );
            }
            return;
          }
          const errorMsg = (err as Error).message;
          ctx.core.brief('error', toolName, errorMsg);
          triologue.tool(toolName, `error: ${errorMsg}`, tc.id);
          // Errors increase confusion
          ctx.core.increaseConfusionIndex(2);
        }
      }

      // 6. Check confusion threshold - send help request to lead if stuck
      const confusionIndex = ctx.core.getConfusionIndex();
      const messageCount = triologue.getMessagesRaw().length;
      if (confusionIndex >= CONFUSION_THRESHOLD && messageCount >= MIN_MESSAGES_FOR_HINT) {
        const lastRole = triologue.getLastRole();
        if (lastRole === 'assistant' || lastRole === 'tool') {
          // Send guidance request to lead. NOTE: reaching the confusion
          // threshold means the teammate has done enough turns without a
          // strong progress signal that a check-in would help — it is NOT
          // necessarily blocked. The wording reflects that the teammate is
          // still working and is asking for direction/feedback, so the lead
          // doesn't mistake this for a hard blocker (which caused false
          // "stuck" alarms and premature teammate removals in the past).
          ctx.team.mailTo(
            'lead',
            'Guidance request',
            `Guidance request (confusion index: ${confusionIndex}). ` +
              `I'm working but could benefit from direction or feedback. ` +
              `Current state: ${ctx.todo.hasOpenTodo() ? ctx.todo.printTodoList() : 'No active todos'}`,
            ctx.core.getName()
          );

          // Reset confusion after requesting help
          ctx.core.resetConfusionIndex();
        }
      }

      // 7. Brief nudging - remind agent to use brief tool
      nextBriefNudge--;
      if (nextBriefNudge <= 0) {
        triologue.note(
          'REMINDER',
          'Provide a brief status update using the brief tool: brief("<what you are doing now>", <confidence 0-10>).'
        );
        nextBriefNudge = 5;
      }
    } catch (err) {
      // Log error but continue the loop - don't crash
      const errorMsg = (err as Error).message;
      ctx.core.brief('error', 'loop', `Error in main loop: ${errorMsg}. Recovering...`);

      // Add error to triologue so LLM knows what happened. Report the error
      // fact only — do NOT append a "Please continue with your task." trailer,
      // which the teammate reads as sanction to auto-progress past the error
      // instead of re-orienting on its open todos. The orientation clause is
      // conditional: when there is no open todo, saying "re-orient on your
      // todos" would point at nothing, so name that honestly instead.
      // The ordinal is computed BEFORE the counter is incremented so the note
      // reports the ordinal of the failure it is describing ("1 of N" on the
      // first failure, never "0 of N"). On the threshold turn, the circuit
      // breaker below transitions the worker to idle instead of scheduling a
      // retry, so the note must say that rather than promise an automatic
      // retry it cannot perform — a claim the idle-transition note later
      // contradicts but never retracts.
      // Transient network errors (ECONNRESET, wsarecv, fetch failed, 5xx,
      // timeouts, ...) self-heal when the endpoint or NIC recovers, so they
      // must NEVER idle the worker — an idle teammate only wakes on new mail,
      // which killed the heartbeat during a 2:30 AM network-card reset. Retry
      // forever with the same capped exponential backoff, tracked on a
      // separate streak that does not count toward the fatal-error breaker.
      if (isTransientError(err)) {
        networkStreak++;
        const backoffMs = Math.min(1000 * Math.pow(2, networkStreak - 1), MAX_LOOP_BACKOFF_MS);
        triologue.note(
          'SYSTEM',
          `Transient network error (${networkStreak} in a row): ${errorMsg}. ` +
            `Retrying in ${Math.round(backoffMs / 1000)}s — network errors never idle this worker; ` +
            `re-orient on your open todos when the endpoint recovers.`
        );
        // Throttled best-effort notice so a long outage is visible to the lead
        // without spamming the mailbox every turn.
        if (networkStreak === 1 || networkStreak % 10 === 0) {
          notifyLeadInBestEffort(
            `NOTICE: ${teammateName} network outage`,
            `Teammate "${teammateName}" has hit ${networkStreak} consecutive transient network errors ` +
              `and keeps retrying with backoff (network errors never idle). Last error: ${errorMsg}`
          );
        }
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }

      const orientation = ctx.todo.hasOpenTodo()
        ? 'Re-orient on your open todos to decide the next step.'
        : 'There are no open todos, so there is nothing to re-orient on.';
      const failureNumber = consecutiveFailures + 1;
      const ordinal = `This failure (${failureNumber} of ${MAX_CONSECUTIVE_FAILURES})`;
      const outlook =
        failureNumber >= MAX_CONSECUTIVE_FAILURES
          ? `No more automatic retries — you are entering idle to resume ` + `mail polling.`
          : `This failure looks transient — you will be retried automatically; ` +
            `no action needed. ` +
            `If it keeps failing, you will be moved to idle to resume mail polling.`;
      triologue.note('SYSTEM', `An error occurred: ${errorMsg}. ${orientation} ` + `${ordinal} ${outlook}`);

      consecutiveFailures++;

      // Circuit breaker: after MAX_CONSECUTIVE_FAILURES, enter idle to resume
      // mail polling. This prevents an endless stuck-cycling loop when the
      // LLM endpoint is down (each retryChat completes in ~87s < the 180s
      // watchdog cap, so the watchdog never fires and the loop just keeps
      // hammering the hung endpoint). Idling lets the lead's mail get
      // picked up and surfaces the problem instead of silent spinning.
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        ctx.core.brief(
          'warn',
          'loop',
          `${consecutiveFailures} consecutive failures. Entering idle to resume mail polling.`
        );
        // Send the lead notice BEFORE the SYSTEM note so the note can report
        // the actual outcome (D2). The old version asserted "Lead will be
        // notified." above a catch{}-swallowed send — a claim that could be
        // false. Now the note's wording is derived from the real result.
        const leadNotified = notifyLeadInBestEffort(
          `WARNING: ${teammateName} network failures`,
          `Teammate "${teammateName}" hit ${consecutiveFailures} consecutive LLM/network failures ` +
            `and is entering idle to resume mail polling. The endpoint may be down. ` +
            `Consider tm_remove or send mail with instructions.`
        );
        triologue.note(
          'SYSTEM',
          `Experienced ${consecutiveFailures} consecutive network failures. ` +
            `Entering idle state to resume mail polling. ${
              leadNotified
                ? 'Lead has been notified of this failure.'
                : 'The attempted notice to lead could not be sent.'
            }`
        );
        // No reset here: this branch always `continue`s, so the next iteration
        // re-reads the counter before any write — assigning 0 would be dead.
        // The success path above already resets it (LLM turn succeeded).
        const result = await enterIdleState(triologue);
        if (result === 'shutdown') {
          process.exit(0);
        }
        // resumed from idle (new mail arrived) — continue the work loop
        continue;
      }

      // Exponential backoff: 1s, 2s, 4s, ... capped at MAX_LOOP_BACKOFF_MS.
      const backoffMs = Math.min(1000 * Math.pow(2, consecutiveFailures - 1), MAX_LOOP_BACKOFF_MS);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }

  // Graceful exit after shutdown requested
  sendStatus('shutdown');
  process.exit(0);
}

// === Idle State: Poll for new work ===
async function enterIdleState(triologue: TriologueLite): Promise<'shutdown' | 'resume'> {
  sendStatus('idle');

  while (!shutdownRequested) {
    try {
      // 1. Check for shutdown
      if (shutdownRequested) {
        sendStatus('shutdown');
        return 'shutdown';
      }

      // 2. Check mailbox for new mail (file-based)
      if (ctx.mail.hasNewMails()) {
        return 'resume';
      }

      // 3. Auto-claim unclaimed issues that are not blocked
      const issues = await ctx.issue.listIssues();
      const unclaimed = issues.filter((issue) => {
        // Must be pending and unclaimed
        if (issue.status !== 'pending' || issue.owner) {
          return false;
        }
        // Must not be blocked by any incomplete issues
        if (issue.blockedBy.length > 0) {
          // Check if all blockers are completed
          const allBlockersComplete = issue.blockedBy.every((blockerId) => {
            const blocker = issues.find((i) => i.id === blockerId);
            return blocker && blocker.status === 'completed';
          });
          return allBlockersComplete;
        }
        return true;
      });

      if (unclaimed.length > 0) {
        const issue = unclaimed[0];
        try {
          const claimed = await ctx.issue.claimIssue(issue.id, teammateName);
          if (claimed) {
            ctx.core.brief('info', 'auto_claim', `Issue #${issue.id}: ${issue.title}`);
            // The note is the worker's OWN view of the claim. Spell out the
            // actor (this teammate) and the ownership contract: the issue is
            // now yours, so CLOSE it when the work ends — otherwise a claimed
            // issue is left stranded open after the work finishes (the lead's
            // 'auto_claim' brief above is lead-facing and never seen here).
            // Category stays SYSTEM: this is a state report, not a nudge.
            triologue.note(
              'SYSTEM',
              `Auto-claimed issue #${issue.id} as "${teammateName}" (unowned pending issue, no open blockers).\n` +
                `Close it with issue_close(${issue.id}, status="completed"|"failed", comment=...) when the work is done.\n` +
                `${issue.title}\n${issue.content || ''}`
            );
            return 'resume';
          }
        } catch (err) {
          // Claim failed, another worker might have claimed it
          ctx.core.brief('info', 'auto_claim', `Failed to claim issue #${issue.id}: ${(err as Error).message}`);
        }
      }

      // 4. Wait before next poll
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
    } catch (err) {
      // Log error but continue polling - don't crash
      ctx.core.brief('error', 'idle', `Error in idle state: ${(err as Error).message}. Continuing...`);
      // Brief pause before continuing
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
    }
  }

  // Shutdown requested
  sendStatus('shutdown');
  return 'shutdown';
}

// === Handle Spawn Message ===
async function handleSpawn(msg: {
  name: string;
  role: string;
  prompt: string;
  triologuePath?: string;
  sessionId?: string;
}): Promise<void> {
  teammateName = msg.name;
  teammateRole = msg.role;

  // WORKDIR stays process.cwd() (the lead's workdir): the teammate works in
  // the same project tree as the lead.

  // Set session context before creating any mailboxes (fail-fast)
  if (msg.sessionId) {
    setSessionContext(msg.sessionId);
  }

  // Create child context
  ctx = new ChildContext(teammateName, WORKDIR);

  // Startup lifecycle logs are verbose-only (see note above).
  ctx.core.verbose('worker', `${teammateName} initializing...`);

  // Load tools and skills (silent mode - suppress loading logs)
  await silentLoader.loadAll();

  // Startup lifecycle logs are verbose-only: they fire on every teammate
  // spawn and would otherwise clutter the lead's terminal in normal mode.
  // (ChildCore.verbose() forwards an IPC 'verbose' notification that the
  // parent only prints when -v is set.)
  ctx.core.verbose('worker', `${teammateName} started successfully`);

  // Run the teammate loop with the prompt (and pre-assigned triologue path)
  await teammateLoop(msg.prompt, msg.triologuePath);
}

// === IPC Message Listener ===
process.on('message', (msg: { type: string; [key: string]: unknown }) => {
  if (msg.type === 'spawn') {
    handleSpawn(msg as unknown as { name: string; role: string; prompt: string; triologuePath?: string }).catch(
      (err) => {
        // ctx may not be available yet, use sendNotification directly
        ipc.sendNotification('error', { error: `Spawn failed: ${(err as Error).message}` });
        process.exit(1);
      }
    );
  } else if (msg.type === 'shutdown') {
    shutdownRequested = true;
    // Cancel BEFORE the loop notices the flag: the loop only checks it between
    // turns, so a teammate blocked in a 30s web_fetch or a 3-minute LLM turn
    // would otherwise run to completion before exiting. This is the lead's
    // cooperative path (removeTeammate / dismissTeam send this message) and is
    // the ONLY graceful one — see gracefulExit() for why.
    cancelProcess('shutdown requested by lead');
  } else if (msg.type === 'mode_change') {
    // Handle mode change notification from parent
    // Note: Child processes (teammates) are always in normal mode
    // This notification is just for informational purposes
    const mode = msg.mode as 'plan' | 'normal';
    if (ctx?.core) {
      ctx.core.brief('info', 'mode_change', `Parent mode changed to: ${mode}`);
    }
    // Store for injection into triologue in the main loop
    pendingModeChange = mode;
  } else {
    // Handle request-response messages (db_result, etc.)
    ipc.handleMessage(msg);
  }
});

// === Process Lifecycle ===
//
// All four handlers exit immediately. That is deliberate and must stay:
// `tm_remove(force)` and `dismissTeam(force)` send SIGTERM expecting the
// process to die now, and `tm_await`/status tracking rely on the exit event
// arriving promptly. So the honest contract is:
//
//   graceful (IPC 'shutdown')  -> cancelProcess() -> the loop unwinds between
//                                 turns; in-flight tools/LLM aborted at once
//   immediate (signal/disconnect) -> cancelProcess() then exit on the NEXT
//                                 tick, so any I/O holding a handle is
//                                 released instead of abandoned mid-flight.
//
// Calling cancelProcess() before exit is not a graceful delay: it is what makes
// the cancellation observable to in-flight work at all. Without it, the exit
// itself was the only "cancellation", and no tool could react to it.
function exitLifecycle(trigger: string): void {
  sendStatus('shutdown');
  cancelProcess(trigger);
  // One tick lets abort listeners run and lets a finished tool's result reach
  // the parent when its promise settles synchronously on abort.
  setImmediate(() => process.exit(0));
}

process.on('disconnect', () => exitLifecycle('parent disconnected'));

process.on('SIGTERM', () => exitLifecycle('SIGTERM'));

process.on('SIGINT', () => exitLifecycle('SIGINT'));

// Handle SIGHUP (sent when parent process exits)
process.on('SIGHUP', () => exitLifecycle('SIGHUP'));

// Log that worker is ready (before ctx is available, use sendNotification).
// Verbose-only: this fires on every teammate spawn and would otherwise clutter
// the lead's terminal in normal mode. We send an IPC 'verbose' notification
// (which the parent only prints under -v) gated by isVerbose() to avoid
// unnecessary IPC traffic in normal mode.
if (isVerbose()) {
  ipc.sendNotification('verbose', { tool: 'worker', message: 'Worker process started, waiting for spawn message' });
}

// === Global Error Handlers - Keep Worker Alive ===
process.on('uncaughtException', (err) => {
  // Log but don't exit - keep worker running
  ipc.sendNotification('error', { error: `Uncaught exception: ${err.message}` });
  // If ctx is available, also log via brief
  if (ctx?.core) {
    ctx.core.brief('error', 'worker', `Uncaught exception: ${err.message}. Worker continuing...`);
  }
});

process.on('unhandledRejection', (reason) => {
  // Log but don't exit - keep worker running
  const msg = reason instanceof Error ? reason.message : String(reason);
  ipc.sendNotification('error', { error: `Unhandled rejection: ${msg}` });
  // If ctx is available, also log via brief
  if (ctx?.core) {
    ctx.core.brief('error', 'worker', `Unhandled rejection: ${msg}. Worker continuing...`);
  }
});
