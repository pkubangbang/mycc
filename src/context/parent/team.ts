/**
 * team.ts - Team module: child process teammates with IPC
 */

import { ChildProcess } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import type {
  TeamModule,
  Teammate,
  TeammateStatus,
  TeammateTerminalReason,
  TeammateDelivery,
  TeammateRow,
  TeammateWaitReason,
  AgentContext,
  IpcHandlerRegistration,
  SendResponseCallback,
  AskResult,
  Mail,
  MailModule
} from '../../types.js';
import chalk from 'chalk';
import { getSessionDir } from '../../config.js';
import { getProjectRoot, spawnTsx } from '../../utils/tsx-run.js';
import * as MemoryStore from '../memory-store.js';
import { RingStateLog, isStateWalRecord, type StateWalRecord } from '../shared/state-wal.js';
import { MailBox } from '../shared/mail.js';
import { terminalReportSenders } from './terminal-mail.js';
import { IpcRegistry } from '../ipc-registry.js';
import { readSession, writeSession, getSessionId } from '../../session/index.js';
import { agentIO } from '../../loop/agent-io.js';
import { stopSpinner } from '../../engine/chat-helpers.js';
import { getSteeringManager } from '../../loop/steering-manager.js';
import { getQuestionCenter } from '../../loop/question-center.js';
import { autoState } from '../../loop/auto-state.js';
import type { PendingQuestion } from '../../loop/question-center.js';

// Project root for resolving paths
const PROJECT_ROOT = getProjectRoot();

/**
 * Poll interval of the teammate wait loop. The same tick is the bound on a
 * deferred mail wake: one tick is long enough for a terminal `terminal_idle`
 * already sent over IPC to be processed, and short enough to be invisible.
 */
const TICK_MS = 1000;

/**
 * How many ticks a wait may spend reconciling a terminal mailbox wake before it
 * answers anyway.
 *
 * A terminal notice travels two channels (mailbox append, then `terminal_idle`
 * over IPC) that are not a transaction, so a mailbox wake can be observed
 * before the announcement is even handled. The tick IS the bound: enough for a
 * message already on the wire to be processed, short enough to stay invisible.
 * Exceeding it means the outcome is not coming — a worker killed mid-sequence —
 * and the receipt must then speak, missing outcome and all, rather than hang.
 */
const TERMINAL_RECONCILE_TICKS = 2;

/** Resolve after one wait tick. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * IPC message types (parent to child)
 */
type ParentMessage =
  | { type: 'spawn'; name: string; role: string; prompt: string; sessionId: string }
  | { type: 'message'; from: string; title: string; content: string }
  | { type: 'shutdown' }
  | { type: 'mode_change'; mode: 'plan' | 'normal' }
  | { type: 'db_result'; reqId: number; success: boolean; data?: unknown; error?: string };

/**
 * IPC message from child with optional request ID for response
 */
type IpcMessage = {
  type: string;
  reqId?: number;
  [key: string]: unknown;
};

/**
 * Team module implementation using in-memory storage + child processes
 */
export class TeamManager implements TeamModule {
  private context: AgentContext;
  private processes: Map<string, ChildProcess> = new Map();
  private statuses: Map<string, TeammateStatus> = new Map();
  /**
   * Names on the roster as of the moment the CURRENT wait began.
   *
   * The ledger's scope check uses THIS, not `statuses`: a teammate spawned or
   * reset just before `tm_await` may have no status entry yet, and its phase
   * end would then be dropped — the same `tm_create → tm_await` race that broke
   * the previous implementations.
   */
  private waitRoster: Set<string> | undefined;
  /**
   * Teammates whose phase ENDED since the current wait began, with the outcome
   * and delivery AS OBSERVED at that moment.
   *
   * A returned row cannot reconstruct the wait's interval: `idle` + `completed`
   * coming out of a wait is indistinguishable from the same pair going into it,
   * and a later phase overwrites the store row (the reason is cleared on
   * `working`, then possibly rewritten identically). The parent receives every
   * completion as it arrives, so it records the event here and
   * `getWaitPhaseEnds` hands that record to the receipt.
   */
  private waitPhaseEnds: Map<string, { reason: TeammateTerminalReason; delivery: TeammateDelivery }> = new Map();
  /** `name` a NAMED wait is scoped to; undefined = whole team. */
  private namedWaitTarget: string | undefined;
  /**
   * Identity of the wait currently owning the ledger, and whether it still
   * observes phase ends.
   *
   * An ABORTED wait does not stop running: `escAware` races the tool against
   * ESC without cancelling it, so a wait that already returned keeps polling in
   * the background until its own timeout. Without a token that zombie's
   * `endWaitInterval()` would close the interval a LATER wait had opened, and
   * every outcome the new wait should have captured would be dropped. Each
   * begin mints a token; `end` accepts only its own.
   */
  private waitIntervalOwner: number | undefined;
  /**
   * Non-zero for the FIRST interval this process opened; 0 means "no wait has
   * ever begun here" (the roster's initial empty state).
   */
  private waitTokenSeq = 0;
  /**
   * TRUE only while the owning wait is OBSERVING phase ends.
   *
   * The ledger answers "how did the phases this wait watched end", so an event
   * that arrives after the receipt was built belongs to no wait and must not be
   * recorded — otherwise `listTeammates` keeps overlaying it onto live rows and
   * an outcome from outside the interval masquerades as one inside it.
   * Closing the interval does NOT drop what it already recorded: those entries
   * stay readable until the next `beginWaitLedger`.
   */
  private waitRecording = false;
  /**
   * One ring per teammate, mirroring the child's own ring.
   *
   * This is where the WAL of `adhoc/tm-liveness/REPORT-wal-sync.md` lives: the
   * log is in memory on BOTH sides (a ring of the last N changes, not a file —
   * the teammate's state is internal to it and needs to survive only as long as
   * the sync does), while the ordering guarantees the proof establishes are
   * unchanged. The parent applies what it receives BY SEQ, which is what lets a
   * duplicated or reordered arrival be harmless and a lost notification be a
   * latency problem rather than a lost state.
   */
  private stateLogs: Map<string, RingStateLog> = new Map();
  /**
   * Teammates whose ring said the parent's cursor fell BELOW its floor.
   *
   * A ring that overwrote records the parent never saw cannot answer "what
   * happened in between" — the history is gone. Recording the fact here is what
   * keeps the wait receipt from saying "nothing" about a suffix that was never
   * delivered (RingSync `lost`, contract C5).
   */
  private stateLostHistory: Set<string> = new Set();
  /**
   * Monotone id for outbound replay requests.
   *
   * A request/response carries its own id so an answer that arrives after the
   * wait returned can be DROPPED instead of being applied to a later interval.
   */
  private replayReqSeq = 0;
  /** In-flight replay requests, by id, with the teammate they were about. */
  private pendingReplays: Map<number, string> = new Map();
  /**
   * Replay id of the LAST request issued for a teammate, and what it has since
   * answered.
   *
   * A replay request is a QUESTION ("what do you hold after my cursor?"), so
   * its answer is only meaningful for the interval that asked. The wait loop
   * needs the answer for ONE purpose the notifications cannot serve: to learn
   * that a teammate's ring still has records for it, which arrives as an
   * ordered batch rather than as a message the parent happened to receive.
   */
  private lastReplayId: Map<string, number> = new Map();

  /**
   * Ask one teammate to replay its state ring from THIS side's cursor.
   *
   * This is the replay channel the proof requires (RingSync `Poll`): the parent
   * does not wait for a notification to learn that records exist, it asks. A
   * lost wake therefore costs at most one poll interval of latency and never
   * the state itself.
   *
   * A teammate that has exited, or whose IPC is gone, is skipped without
   * throwing: there is nothing to replay from, and `tm_await` must not wait on
   * a process that will never answer.
   */
  private requestStateReplay(name: string): void {
    const child = this.processes.get(name);
    if (!child || !child.connected || typeof child.send !== 'function') return;
    // A new request SUPERSEDES the previous one for this teammate: only the
    // freshest question has an answer worth applying, and dropping the old id
    // here keeps a late answer from being attributed to this poll.
    const previous = this.lastReplayId.get(name);
    if (previous !== undefined) this.pendingReplays.delete(previous);
    const cursor = this.stateLogFor(name).lastSeq;
    const reqId = ++this.replayReqSeq;
    this.lastReplayId.set(name, reqId);
    try {
      child.send({ type: 'state_replay_request', reqId, cursor });
      this.pendingReplays.set(reqId, name);
    } catch {
      // A send failure is the same as a lost wake: the next poll retries.
      this.pendingReplays.delete(reqId);
    }
  }

  /**
   * Ask every live teammate that still holds records this side never admitted.
   *
   * This is the wait loop's POLL, and it is what keeps a lost wake from being
   * waited out: the parent does not learn "there is nothing more" from silence
   * on a channel it does not control. A teammate whose ring answers with an
   * empty, non-lost suffix is genuinely caught up, so its silence about an
   * outcome is evidence rather than an assumption — and the next tick asks
   * again, because the answer is a sample, not a subscription.
   *
   * A `lost` answer is honoured for the same reason from the other side: the
   * history it names is gone, so the receipt must carry "unobserved" instead of
   * "nothing".
   */
  private pollStateReplays(names: readonly string[]): void {
    for (const name of names) {
      // One outstanding question per teammate per tick: the previous answer is
      // stale the moment the ring advances, and re-asking every tick would let
      // a slow child accumulate requests that are all superseded on arrival.
      const outstanding = this.lastReplayId.get(name);
      if (outstanding !== undefined && this.pendingReplays.has(outstanding)) continue;
      this.requestStateReplay(name);
    }
  }

  /**
   * Apply a replay answer.
   *
   * `lost` is honoured BEFORE the records: an answer whose cursor fell below
   * the child's floor means the parent has permanently missed entries, and that
   * fact must survive into the receipt instead of being inferred from an empty
   * suffix (`RingSync` `lossIsRecorded`).
   */
  private applyReplayAnswer(name: string, data: unknown): void {
    if (typeof data !== 'object' || data === null) return;
    const payload = data as { records?: unknown; lost?: unknown };
    if (Array.isArray(payload.records)) {
      const records = payload.records.filter(isStateWalRecord).sort((a, b) => a.seq - b.seq);
      // The replay is also a NOTIFICATION that records exist: a suffix the
      // parent had never heard about ends the terminal-report window the same
      // way the live message would have — which is why the admission itself is
      // shared instead of re-implemented here.
      for (const record of records) {
        if (this.admitRecord(name, record).length === 0) break;
      }
    }
    if (payload.lost === true) this.stateLostHistory.add(name);
  }

  /**
   * Fold newly admitted records into the parent's picture of a teammate.
   *
   * A replay is the same evidence as a live notification — the records came out
   * of the child's own ring — so a terminal outcome that arrived only through
   * replay must end the "report still in flight" window exactly as the live
   * `terminal_idle` would. Otherwise a mailbox wake that beat the IPC would keep
   * deferring on a report the replay has already delivered.
   *
   * A `working` record reopens a phase, so it invalidates the outcome (the
   * projection in `applyIncomingState` already did that) and nothing of the old
   * phase may stay pending.
   */
  private noteStateAdvance(name: string, accepted: readonly StateWalRecord[]): void {
    const reopened = accepted.some((record) => record.kind === 'status' && record.status === 'working');
    if (reopened) {
      this.terminalReportsInFlight.delete(name);
      return;
    }
    if (accepted.some((record) => record.kind === 'terminal')) this.terminalReportsInFlight.delete(name);
  }
  /**
   * How many mailbox wakes were held back during the CURRENT wait because a
   * terminal report had not been recorded yet. The bound is
   * {@link TERMINAL_RECONCILE_TICKS}: a bounded number of ticks per wait,
   * reset when a wait begins, so a killed worker whose outcome never lands
   * cannot spin the wait forever while a later wait still gets the
   * protection.
   */
  private mailWakeDeferred = 0;
  /**
   * Teammates that have STARTED their terminal sequence — the mailbox report
   * and/or the `terminal_idle` IPC may be on the wire — but whose outcome the
   * parent has not recorded yet.
   *
   * The worker writes the report to the mailbox before the parent can learn of
   * it, so a mailbox wake can arrive with the ledger still empty. No status
   * field can stand in for this: the worker's `idle` status is announced LAST,
   * after the very IPC this has to wait for. Only the parent, which receives
   * that IPC, can tell the two apart.
   */
  private terminalReportsInFlight = new Set<string>();

  /**
   * The lead's unread mail, PEEKED without consuming it.
   *
   * The wait loop must be able to recognize a terminal report sitting in the
   * mailbox (see `terminalInFlight`), and it must survive a mailbox stub that
   * implements only the cheap size check — the wait itself never consumes mail,
   * COLLECT owns that. Any failure therefore reads as "no mail", which is the
   * behaviour the wake path had before reconciliation existed.
   */
  private peekMails(): Mail[] {
    const mail = this.context.mail as Partial<MailModule>;
    if (typeof mail.listMails !== 'function') return [];
    try {
      return mail.listMails();
    } catch {
      return [];
    }
  }
  /**
   * Children whose termination THIS side asked for (tm_remove / dismissTeam /
   * the spawn rollback). The `exit` handler reads it to tell an intentional
   * stop from a crash: without it, a kill the lead itself issued would be
   * reported as "Teammate crashed", because the handle this manager holds is
   * the tsx WRAPPER — which may report a non-zero code when the worker dies
   * under it, and reports `code === null` when killed before its handlers are
   * installed.
   */
  private deliberateKill: WeakSet<ChildProcess> = new WeakSet();
  private ipcRegistry: IpcRegistry;
  private sessionFilePath: string;
  /**
   * The pending-question queue is owned by the loop-homed QuestionCenter
   * (the QuestionDock design invariant: the queue is the single source of
   * truth for questions AWAITING A HUMAN, every surface is a projection).
   * This manager keeps only a reference to the singleton; intake (IPC
   * 'question'), removal-driven drops, and the COLLECT drain all mutate
   * through it. Auto mode is the exception at intake: such questions are
   * settled there with the source:'auto' default and never enqueued.
   */
  private questionCenter = getQuestionCenter();

  // ETA/deadline tracking per teammate (from eta_update IPC)
  private teammateEta: Map<
    string,
    {
      deadlineMs: number; // Absolute deadline in ms (eta * 1000)
      updatedAt: number; // When this ETA was last set
    }
  > = new Map();

  constructor(context: AgentContext, sessionFilePath: string) {
    this.context = context;
    this.sessionFilePath = sessionFilePath;
    this.ipcRegistry = new IpcRegistry();
    this.ipcRegistry.setContext(context);
    // QuestionDock: route early answers (terminal footer / webui dialog) to
    // the asking child the same way the COLLECT drain does — IPC response
    // plus a mailbox FYI. TeamManager is the sole owner of child IPC, so the
    // center's answer surfaces delegate through this responder.
    this.questionCenter.setResponder((id, sender, reqId, answer) => {
      this.sendResponse(sender, reqId, 'question_result', true, { question: '', answer });
      this.context.mail.appendMail(
        'lead',
        `Q&A from ${sender}`,
        `<system-reminder>
${sender} asked a question (id ${id})
Answer: ${answer}
(Answer already sent to ${sender} - no forwarding needed)
</system-reminder>`
      );
    });
  }

  /**
   * Register an IPC handler for a message type
   */
  registerHandler(registration: IpcHandlerRegistration): void {
    this.ipcRegistry.register(registration);
  }

  /**
   * Unregister an IPC handler
   */
  unregisterHandler(messageType: string): void {
    this.ipcRegistry.unregister(messageType);
  }

  /**
   * Spawn a teammate as a child process
   * Waits for the child to send 'teammate_ready' before returning
   */
  async createTeammate(name: string, role: string, prompt: string): Promise<string> {
    // Check if teammate already exists. A crashed ('failed') teammate keeps its
    // name until its estate is released — reuse goes through tm_remove, which
    // is the only path that releases issues, eta and the memory row.
    const existing = this.getTeammate(name);
    if (existing && existing.status !== 'shutdown') {
      const hint =
        existing.status === 'failed'
          ? ` It crashed; run tm_remove(name="${name}") to release it, then create it again.`
          : '';
      return `Error: Teammate '${name}' already exists with status ${existing.status}.${hint}`;
    }

    // The teammate's WORKDIR is always the lead's workdir, so the two share
    // one project tree and one `.mycc/` store.

    // Generate triologue path in session directory
    const sessionId = getSessionId(this.sessionFilePath);
    const sessionDir = getSessionDir(sessionId);
    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true });
    }
    const timestamp = Math.floor(Date.now() / 1000);
    const triologuePath = path.join(sessionDir, `triologue-${name}-${timestamp}.jsonl`);

    // Register in session file BEFORE spawning child
    const session = readSession(this.sessionFilePath);
    if (session) {
      if (!session.teammates.includes(name)) {
        session.teammates.push(name);
      }
      if (!session.child_triologues.includes(triologuePath)) {
        session.child_triologues.push(triologuePath);
      }
      writeSession(this.sessionFilePath, session);
    }

    // Store in memory
    MemoryStore.createTeammate(name, role, prompt);

    // Spawn child process using tsx.
    // Spawn with the LEAD's workdir as cwd so the teammate's relative `.mycc/`
    // store resolves to the same project store the lead uses (shared
    // session/mail/issues/mindmap). The teammate's WORKDIR (sent via IPC) is
    // the same path, so both agents work in one project tree.
    const child = spawnTsx({
      script: path.join(PROJECT_ROOT, 'src', 'context', 'teammate-worker.ts'),
      cwd: this.context.core.getWorkDir(),
      stdio: ['pipe', 'pipe', 'pipe', 'ipc']
    });

    // Track process
    this.processes.set(name, child);
    this.statuses.set(name, 'working');

    // Handle IPC messages from child
    // Identity guard: a child that has been replaced or rolled back must not
    // speak for the teammate name any more. `processes.set` runs before this
    // registration, and a soft removal keeps the entry until the child exits,
    // so the graceful path still passes. handleChildMessage receives only the
    // NAME, so this is the only place the handle is still in scope.
    child.on('message', (msg: IpcMessage) => {
      if (this.processes.get(name) !== child) return;
      void this.handleChildMessage(name, msg);
    });

    // Handle process exit
    child.on('exit', (code, signal) => {
      // Ignore a child that was replaced or rolled back: the name now belongs
      // to a different process, or to nobody.
      if (this.processes.get(name) !== child) return;
      // A CLEAN exit is `code === 0` and nothing else. Everything else stopped
      // the teammate without it finishing, so `tm_await` must never answer
      // "all done" for it:
      //   - non-zero code        — the worker crashed,
      //   - `code === null`      — the OS killed it (SIGKILL / OOM killer /
      //                            SIGSEGV); Node reports the code as null and
      //                            the cause in `signal`,
      //   - a non-zero code WITH a signal — the tsx wrapper propagating the
      //                            death of the worker it re-execs (the handle
      //                            this parent holds is the WRAPPER, not the
      //                            worker).
      // `deliberateKill` is the one exception: a kill THIS side asked for
      // (tm_remove / dismissTeam / the spawn rollback) is an intentional stop,
      // never a crash, whatever code the wrapper reports.
      const intentional = this.deliberateKill.has(child);
      this.deliberateKill.delete(child);
      const crashed = !intentional && (code !== 0 || signal !== null);
      const status: TeammateStatus = crashed ? 'failed' : 'shutdown';
      this.statuses.set(name, status);
      MemoryStore.updateTeammateStatus(name, status);
      // A crash is not a finished phase, so the reason the LAST phase left on
      // the row is no longer true: it says "completed" for a process that died
      // inside the next one. Clearing it here keeps the wait receipt's row
      // fallback from reviving a stale outcome — the crash itself is recorded
      // below as a phase end.
      if (crashed) MemoryStore.updateTeammateTerminalReason(name, undefined);
      // A crash is a PHASE END the wait must see. Without this the row says
      // `failed` while the ledger stays empty, so a wait woken by the failure
      // returns a receipt with NO terminal section at all — the lead reads
      // "a teammate crashed" and no outcome, which is the same blind spot as a
      // silently dropped end.
      if (crashed) this.recordPhaseEndDuringWait(name, 'gave_up', 'failed');
      this.processes.delete(name);
      // A queued question from a dead child can never be answered.
      this.dropPendingQuestionsFrom((s) => s === name, `teammate ${name} exited`);
      // The child's ring can no longer advance, so no replay answer can ever be
      // meaningful — and its incarnation is over. Releasing the per-name replay
      // state HERE (not only in `removeTeammate`) keeps a name that is removed
      // after its process died from starting the next incarnation on the old
      // one's history.
      this.forgetReplayState(name);
      // Route the exit notice into the teammate's own drawer (not the main
      // chat log) by using the @name/tool label convention. The `exit` tool
      // tag doubles as a sentinel: the WebUI treats a teammate whose LAST
      // message has toolTag==='exit' as "retired" (已完成). This lets the
      // TeammateCard collapse to a thin trigger once every teammate is done.
      // (Re-activation appends a newer non-exit message, clearing the state.)
      const how = signal ? `signal ${signal}` : `code ${code}`;
      if (crashed) {
        this.context.core.brief('error', `@${name}/exit`, `Teammate crashed (${how})`);
      } else {
        this.context.core.brief('info', `@${name}/exit`, `Process exited (${how})`);
      }
    });

    // Handle errors
    child.on('error', (err) => {
      if (this.processes.get(name) !== child) return;
      this.context.core.brief('error', name, `Process error: ${err.message}`);
      this.statuses.set(name, 'failed');
      MemoryStore.updateTeammateStatus(name, 'failed');
      this.processes.delete(name);
      this.dropPendingQuestionsFrom((s) => s === name, `teammate ${name} failed`);
    });

    // Send spawn config to child via IPC (with pre-assigned triologue path and session ID)
    child.send({
      type: 'spawn',
      name,
      role,
      prompt,
      triologuePath,
      sessionId
    });

    // Wait for 'teammate_ready' notification with 30s timeout
    const ready = await new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        // Remove ONLY our own handler. removeAllListeners('message') would
        // also sever the router installed above, leaving a live child that can
        // never answer us (a zombie: alive, unreachable, still in the maps).
        child.removeListener('message', handler);
        resolve(false);
      }, 30000);

      const handler = (msg: IpcMessage) => {
        if (msg.type === 'teammate_ready' && msg.name === name) {
          clearTimeout(timeout);
          child.removeListener('message', handler);
          resolve(true);
        }
      };
      child.on('message', handler);
    });

    if (!ready) {
      // Roll back every registration this spawn created BEFORE reporting
      // failure, so a failed spawn leaves no phantom teammate behind. The
      // record is REMOVED rather than given a status: this teammate never
      // existed, so it must not answer getTeammate/listTeammates. A missing
      // row also makes the exit handler's own status write a no-op, which is
      // what stops the killed child from re-registering itself.
      this.deliberateKill.add(child);
      child.kill('SIGTERM');
      this.processes.delete(name);
      this.statuses.delete(name);
      MemoryStore.removeTeammate(name);
      return `Error: Teammate '${name}' failed to initialize within 30s. The child process was killed.`;
    }

    return `Spawned teammate '${name}' (role: ${role}) as child process (pid: ${child.pid})`;
  }

  /**
   * Release EVERYTHING this side remembers about one name.
   *
   * A name can be reused (`tm_remove` then `tm_create`), and the per-name state
   * is the OLD incarnation's history: its ring, its "history was overwritten"
   * marker, its outstanding replay question and the pending answer that question
   * may never get. Keeping any of them lets the new incarnation start with the
   * old one's facts as its own — `FreshIncarnationHasNoInheritedOutcome` in
   * `adhoc/tm-liveness/REPORT-tm-wal-sync-MASTER.md`. A late answer to the dead
   * incarnation's question must find neither a pending id (so it is dropped by
   * the request-id check) nor a ring to be admitted into.
   */
  private forgetReplayState(name: string): void {
    this.stateLogs.delete(name);
    this.stateLostHistory.delete(name);
    const outstanding = this.lastReplayId.get(name);
    if (outstanding !== undefined) this.pendingReplays.delete(outstanding);
    this.lastReplayId.delete(name);
    // Any OTHER pending id still pointing at this name is stale too: it can no
    // longer be answered, and leaving it would keep the poll from re-asking.
    for (const [reqId, target] of this.pendingReplays) {
      if (target === name) this.pendingReplays.delete(reqId);
    }
    this.terminalReportsInFlight.delete(name);
  }

  /**
   * The ring this side keeps for one teammate.
   *
   * Created on first use and dropped when the name is removed, because the ring
   * is the child's OWN state history: a reused name starts a new incarnation
   * with an empty log, never inheriting the previous one's outcome.
   */
  private stateLogFor(name: string): RingStateLog {
    let log = this.stateLogs.get(name);
    if (!log) {
      log = new RingStateLog();
      this.stateLogs.set(name, log);
    }
    return log;
  }

  /**
   * Admit one record into this side's ring and project what was accepted —
   * the SINGLE admission path for both channels.
   *
   * A live message and a replay answer carry the same records; duplicating the
   * admit+project sequence between them let the two drift (a fix applied to one
   * silently missed the other). Everything that follows admission — the ring
   * advancing, the projection, closing the terminal window — hangs off this one
   * place, so "what the ring holds" and "what the parent believes" cannot
   * diverge no matter how the record arrived.
   *
   * @returns the accepted records (empty when the ring refused them).
   */
  private admitRecord(name: string, record: StateWalRecord): StateWalRecord[] {
    const log = this.stateLogFor(name);
    const accepted = log.acceptBatch([record]);
    if (accepted.length === 0) return [];
    for (const admitted of accepted) this.applyIncomingState(name, admitted);
    this.noteStateAdvance(name, accepted);
    return accepted;
  }

  /**
   * Project one just-accepted state record onto this side's picture.
   *
   * The record — not the message payload — is the source: both carry the same
   * fields, but the record is the one that got a `seq`, so projecting from it
   * means "what the ring holds" and "what the parent believes" cannot diverge.
   */
  private applyIncomingState(name: string, record: StateWalRecord): void {
    if (record.kind === 'terminal') {
      MemoryStore.updateTeammateTerminalReason(name, record.reason, record.delivery);
      this.recordPhaseEndDuringWait(name, record.reason!, record.delivery!);
      this.statuses.set(name, 'idle');
      MemoryStore.updateTeammateStatus(name, 'idle');
      return;
    }

    const status = record.status!;
    // `working` begins a fresh phase, so the PREVIOUS phase's outcome is no
    // longer this teammate's state. Clearing it here keeps the ring and the
    // projection in step: the record sequence says "a new phase started", and
    // the projection must not keep answering with the old phase's ending.
    if (status === 'working') {
      MemoryStore.updateTeammateTerminalReason(name, undefined);
      this.forgetPhaseEndOnNewPhase(name);
      this.terminalReportsInFlight.delete(name);
    }
    this.statuses.set(name, status);
    MemoryStore.updateTeammateStatus(name, status);
  }

  /**
   * Handle IPC message from child process
   */
  private async handleChildMessage(sender: string, msg: IpcMessage): Promise<void> {
    // A `state` record carried by a status/terminal message is admitted to this
    // side's ring first, and its presence decides whether the payload is new.
    // The ring is what makes the sync orderable: a duplicated or reordered
    // message is refused BY SEQ, so a projection can never be moved backwards
    // by a stale arrival.
    const incoming = msg.state;
    // The worker's terminal sequence OPENS here, before it writes the mailbox.
    // That announcement is the only evidence the parent can have before the
    // outcome arrives: the mailbox write and the `terminal_idle` IPC travel
    // different channels, so a mailbox wake is visible strictly before the
    // outcome can be recorded. Inferring it from an already-arrived terminal
    // would be too late by exactly the window this protects.
    if (msg.type === 'terminal_begin') {
      this.terminalReportsInFlight.add(sender);
      return;
    }
    if (isStateWalRecord(incoming)) {
      this.admitRecord(sender, incoming);
      // The record IS the state change: everything below would project the
      // same payload a second time. Idempotent today, but the projection is
      // the ring's job now, so the direct writes stop here.
      if (msg.type === 'status' || msg.type === 'terminal_reason' || msg.type === 'terminal_idle') return;
    }
    const reqId = typeof msg.reqId === 'number' ? msg.reqId : undefined;

    // A replay ANSWER closes the request the poll loop opened. An answer whose
    // request id is no longer pending belongs to an interval that has already
    // returned, so it is dropped rather than applied to a newer one.
    if (msg.type === 'state_replay_result' && reqId !== undefined) {
      const target = this.pendingReplays.get(reqId);
      this.pendingReplays.delete(reqId);
      if (target === undefined) return;
      this.applyReplayAnswer(target, msg.data);
      return;
    }

    // === Notifications (no response expected) ===
    if (msg.type === 'status') {
      const status = msg.status as TeammateStatus;
      this.statuses.set(sender, status);
      // A new working phase INVALIDATES the previous phase's outcome. The
      // reason describes how ONE phase ended, so carrying it into the next
      // phase would let a crash be reported as the earlier `completed`. The
      // clear lives here (and not in the worker) because this record is the
      // parent's: `working` is exactly the moment a fresh phase begins.
      if (status === 'working') {
        MemoryStore.updateTeammateTerminalReason(sender, undefined);
        // The ledger entry describes the phase that just ENDED, so a new phase
        // invalidates it too — otherwise the receipt keeps reporting an outcome
        // that is no longer the teammate's current one.
        this.forgetPhaseEndOnNewPhase(sender);
        // Nothing of the old phase's ending is pending any more.
        this.terminalReportsInFlight.delete(sender);
      }
      MemoryStore.updateTeammateStatus(sender, status);
      // awaitTeammates polls this.statuses on each 1s tick, so a status
      // change is picked up on the next poll — no subscriber plumbing.
      return;
    }

    if (msg.type === 'terminal_reason') {
      // The worker reports WHY its phase ended; the parent owns the record.
      // A child's local write cannot reach it (separate process, independent
      // module-level Map), so this message is the only channel. The status is
      // deliberately NOT touched here — the worker's own status flip follows,
      // and a reason without it (a crash mid-transition) must still leave the
      // row readable as "idle with a known outcome".
      //
      // `delivery` is stored ALONGSIDE the reason, never folded into it: the
      // lead must be able to tell "the phase completed" from "its report
      // reached me", and a phase whose report was lost is not a deliverable.
      const reason = msg.reason as TeammateTerminalReason;
      if (reason !== 'completed' && reason !== 'blocked' && reason !== 'gave_up') {
        this.context.core.brief(
          'warn',
          `@${sender}/terminal_reason`,
          `ignored unknown terminal reason '${String(reason)}'`
        );
        return;
      }
      const delivery = msg.delivery as TeammateDelivery;
      if (delivery !== 'delivered' && delivery !== 'failed') {
        this.context.core.brief(
          'warn',
          `@${sender}/terminal_reason`,
          `ignored unknown delivery outcome '${String(delivery)}'`
        );
        return;
      }
      MemoryStore.updateTeammateTerminalReason(sender, reason, delivery);
      this.recordPhaseEndDuringWait(sender, reason, delivery);
      this.statuses.set(sender, 'idle');
      MemoryStore.updateTeammateStatus(sender, 'idle');
      return;
    }

    if (msg.type === 'terminal_idle') {
      //
      // The worker awaits the acknowledgement this handler does not need to
      // send explicitly — `process.send`'s own callback confirms the write.
      // Recording both here (rather than waiting for a separate `status` flip)
      // is what makes the record survive: the worker is usually KILLED right
      // after entering idle, and a reason recorded only when some later status
      // message arrives would lose the race against the exit.
      const reason = msg.reason as TeammateTerminalReason;
      const delivery = msg.delivery as TeammateDelivery;
      const knownReason = reason === 'completed' || reason === 'blocked' || reason === 'gave_up';
      const knownDelivery = delivery === 'delivered' || delivery === 'failed';
      if (!knownReason || !knownDelivery) {
        this.context.core.brief(
          'warn',
          `@${sender}/terminal_idle`,
          `ignored unknown terminal outcome '${String(reason)}'/'${String(delivery)}'`
        );
        return;
      }
      // A well-formed terminal outcome is on the wire: from now until it is
      // recorded, a mailbox wake may be running ahead of it.
      this.terminalReportsInFlight.add(sender);
      MemoryStore.updateTeammateTerminalReason(sender, reason, delivery);
      this.recordPhaseEndDuringWait(sender, reason, delivery);
      this.statuses.set(sender, 'idle');
      MemoryStore.updateTeammateStatus(sender, 'idle');
      return;
    }

    if (msg.type === 'teammate_ready') {
      // Teammate is ready - path already registered in createTeammate()
      // Just verify sender matches and log
      const teammateName = msg.name as string;
      if (sender !== teammateName) {
        this.context.core.brief(
          'error',
          'session',
          `teammate ${teammateName} ready but the actual sender is ${sender}`
        );
        return;
      }
      this.context.core.brief('info', teammateName, 'Teammate ready');
      return;
    }

    if (msg.type === 'eta_update') {
      // Teammate sent a time budget (absolute ETA)
      const etaMsg = msg as unknown as { eta: number; sender: string };
      const deadlineMs = etaMsg.eta * 1000;
      this.teammateEta.set(etaMsg.sender, { deadlineMs, updatedAt: Date.now() });
      const deadlineStr = new Date(deadlineMs).toLocaleTimeString();
      const banner = chalk.bgCyan.black.bold(` ${etaMsg.sender} will be finishing the task by ${deadlineStr} `);
      this.context.core.brief('info', 'eta_update', banner);
      return;
    }

    if (msg.type === 'log') {
      const message = msg.message as string;
      const detail = msg.detail as string | undefined;
      const tool = msg.tool as string | undefined;
      const synthetic = msg.synthetic as boolean | undefined;
      // Build the @-prefix teammate label for the WebUI teammate timeline.
      // @sender/tool routes the message into state.teammateMessages instead
      // of the main chat log. Without a tool tag (rare), fall back to
      // @sender. See the "@-prefix teammate label convention" in MYCC.md.
      // `synthetic` (machine-originated brief from the child) is forwarded
      // so the WebUI keeps hiding it after the re-brief.
      // The child stamps its brief level on the wire; older/foreign children
      // omit it, so 'info' is the default. An 'error' child brief cannot reach
      // this branch (it travels as `type: 'error'`), hence the narrow type.
      const level = msg.level === 'warn' ? 'warn' : 'info';
      const label = tool ? `@${sender}/${tool}` : `@${sender}`;
      this.context.core.brief(level, label, message, detail, { synthetic });
      return;
    }

    if (msg.type === 'error') {
      const error = msg.error as string;
      const detail = msg.detail as string | undefined;
      const tool = msg.tool as string | undefined;
      const synthetic = msg.synthetic as boolean | undefined;
      // Same @-prefix routing as the log handler above — teammate errors go
      // to the teammate timeline, not the main chat log.
      const label = tool ? `@${sender}/${tool}` : `@${sender}`;
      this.context.core.brief('error', label, error, detail, { synthetic });
      return;
    }

    // Verbose logging from child (only shown in verbose mode)
    if (msg.type === 'verbose') {
      const { tool, message, data } = msg as unknown as { tool: string; message: string; data?: unknown };
      this.context.core.verbose(tool, `[${sender}] ${message}`, data);
      return;
    }

    // Teammate→teammate mail forwarded by a child. A child has no roster, so
    // the parent is the only place a ghost recipient can be caught: writing
    // the mailbox here (or in the child) strands the mail forever in a mailbox
    // no process will ever read. Fire-and-forget — the bounce, if any, is
    // itself a mailbox write the sender finds on its next COLLECT.
    if (msg.type === 'mail_forward') {
      const { to, from, title, content } = msg as unknown as {
        to: string;
        from: string;
        title: string;
        content: string;
      };
      this.forwardChildMail(sender, to, from, title, content);
      return;
    }

    // Condition replacement notification from a teammate's skill_compile call.
    // A teammate (child process) has no runtime ConditionRegistry, so its
    // loader.compileCondition() writes the compiled condition to disk and
    // sends this notification. We reload the Lead's in-memory registry from
    // disk so the hook system picks up the new condition without a restart.
    // Fire-and-forget (no reqId, no response).
    if (msg.type === 'condition_replace') {
      const { skillName } = msg as unknown as { skillName: string };
      const result = await this.context.skill.replaceCondition(skillName);
      if (!result.success) {
        this.context.core.brief('warn', sender, `condition_replace for '${skillName}' failed: ${result.error}`);
      } else {
        this.context.core.brief('info', sender, `Hook condition for '${skillName}' reloaded from disk`);
      }
      return;
    }

    // === Request/Response (requires response) ===
    if (reqId === undefined) {
      // No reqId means it's a notification we don't recognize
      return;
    }

    // Create sendResponse callback that sends to this specific child
    const sendResponse: SendResponseCallback = (responseType, success, data, error) => {
      this.sendResponse(sender, reqId, responseType, success, data, error);
    };

    try {
      // === Question (queue for later handling) ===
      if (msg.type === 'question') {
        // Auto mode: settle at intake (提问无效化). Mirrors the auto
        // contract in Core.question() (parent/core.ts): never block on the
        // human, answer with the onEsc default. The question never enters
        // the queue — no dock entry, no Stage-B card, and deliberately no
        // trace: teammate questions travel over IPC, outside agent
        // awareness, so the lead never sees them.
        if (autoState.getAuto()) {
          const onEscValue = (msg.options as { onEsc?: string } | undefined)?.onEsc ?? '';
          const result: AskResult = {
            question: msg.query as string,
            answer: onEscValue,
            reason:
              onEscValue === ''
                ? 'Auto mode: no onEsc default provided, answered with empty string'
                : `Auto mode: answered with onEsc default ('${onEscValue}')`,
            source: 'auto'
          };
          sendResponse('question_result', true, result);
          return;
        }
        this.questionCenter.enqueue({
          sender,
          reqId: reqId!,
          query: msg.query as string,
          options: msg.options as { onEsc?: string; onEnter?: string } | undefined
        });
        // Immediately notify the user that a question is queued. Without this,
        // the thinking spinner (if active during an LLM call) silently covers
        // the fact that a teammate is blocked and waiting for an answer. The
        // spinner is stopped here so the notification is visible; we do NOT
        // restart it — team.ts must not couple to the LLM provider's spinner
        // state. retryChat's finally-block stopSpinner() is idempotent (no-op
        // when the interval is already null), so there are no side effects.
        // The actual blocking Q&A still happens in handlePendingQuestions()
        // at the start of the next COLLECT state.
        stopSpinner();
        this.context.core.brief(
          'warn',
          'question',
          `${sender} has a question waiting (will be asked when current task finishes)`,
          msg.query as string
        );
        return;
      }

      // === Dispatch to registered handlers ===
      await this.ipcRegistry.dispatch(sender, msg, sendResponse);
    } catch (err) {
      sendResponse('error', false, undefined, (err as Error).message);
    }
  }

  /**
   * Send a response back to child process
   */
  private sendResponse(
    sender: string,
    reqId: number,
    responseType: string,
    success: boolean,
    data?: unknown,
    error?: string
  ): void {
    const child = this.processes.get(sender);
    if (child && child.connected) {
      child.send({
        type: responseType,
        reqId,
        success,
        data,
        error
      });
    }
  }

  /**
   * Deliver teammate→teammate mail forwarded by a child, validating the
   * recipient against the authoritative roster first.
   *
   * A name is routable only while it addresses a live incarnation: present in
   * the memory store and neither `shutdown` nor `failed`. Anything else (a
   * never-existed name, a crashed teammate, a spawned-then-shut-down one) gets
   * no mailbox write — the mail bounces back to the sender instead, naming the
   * recipient, so a typo or a dead target surfaces to the agent that can fix it.
   */
  private forwardChildMail(sender: string, to: string, from: string, title: string, content: string): void {
    const target = MemoryStore.getTeammate(to);
    if (target && target.status !== 'shutdown' && target.status !== 'failed') {
      new MailBox(to).appendMail(from, title, content);
      return;
    }

    const reason = target ? `its status is ${target.status}` : 'no such teammate';
    // Bounce to the sender when it is a live local teammate; otherwise the
    // message has no local destination and the lead is told instead. (A peer
    // sender's address is "<uuid>/lead", which is not a local mailbox.)
    const backSender = MemoryStore.getTeammate(sender);
    const senderIsLocal = !!backSender && backSender.status !== 'shutdown' && backSender.status !== 'failed';
    const bounceTitle = `Undeliverable mail to '${to}'`;
    const body =
      `Your mail to '${to}' was NOT delivered: ${reason}.\n\n` +
      `Title: ${title}\n\n${content}\n\n` +
      `Mail to a teammate exists only while that teammate does — check the name with tm_print, or resend later.`;

    if (senderIsLocal) {
      new MailBox(sender).appendMail('lead', bounceTitle, body);
    } else {
      new MailBox('lead').appendMail('lead', `${bounceTitle} (from ${sender})`, body);
    }
    this.context.core.brief('warn', 'mail_to', `${sender} → ${to} bounced: ${reason}`);
  }

  /**
   * Get teammate info
   */
  getTeammate(name: string): Teammate | undefined {
    const stored = MemoryStore.getTeammate(name);
    if (!stored) return undefined;

    return {
      name: stored.name,
      role: stored.role,
      status: (this.statuses.get(name) || stored.status) as TeammateStatus,
      terminalReason: stored.terminalReason,
      terminalDelivery: stored.terminalDelivery,
      process: this.processes.get(name),
      prompt: stored.prompt,
      createdAt: stored.createdAt
    };
  }

  /**
   * List all teammates
   */
  listTeammates(): TeammateRow[] {
    const stored = MemoryStore.listTeammates();
    return stored.map((t) => {
      const row: TeammateRow = {
        name: t.name,
        role: t.role,
        status: (this.statuses.get(t.name) || t.status) as TeammateStatus
      };
      // WHY the phase ended, when the worker said so. Absent while working and
      // on a crash/clean exit, where `status` is already the whole story.
      // A row that carries it is a FINISHED phase whose outcome is known;
      // `status: 'idle'` alone is a teammate resting between phases and must
      // not be read as completion.
      //
      // `terminalDelivery` MUST travel with it: the receipt answers "did the
      // report reach me", and a row that drops this field makes every finished
      // phase read as "delivery unrecorded" no matter what the worker reported.
      //
      // When THIS wait already recorded the phase that ended, the recorded
      // outcome wins: the store row has since been overwritten by a later
      // phase (cleared on `working`, or rewritten with an identical reason), so
      // the live row can no longer describe what the wait observed.
      const recorded = this.waitPhaseEnds.get(t.name);
      const reason = recorded?.reason ?? t.terminalReason;
      const delivery = recorded?.delivery ?? t.terminalDelivery;
      if (reason) row.terminalReason = reason;
      if (delivery) row.terminalDelivery = delivery;
      return row;
    });
  }

  /**
   * Begin a fresh wait: drop the previous wait's phase ends, narrow the ledger
   * to one teammate when the wait is NAMED, and OPEN the recording interval.
   *
   * Returns the token identifying THIS interval — pass it to
   * `endWaitInterval`. Called from BOTH the tool and `awaitTeammates`, so
   * either entry point starts from a clean ledger.
   */
  beginWaitLedger(name?: string): number {
    this.waitPhaseEnds.clear();
    this.namedWaitTarget = name;
    this.waitRoster = new Set(MemoryStore.listTeammates().map((t) => t.name));
    this.mailWakeDeferred = 0;
    this.waitTokenSeq += 1;
    this.waitIntervalOwner = this.waitTokenSeq;
    this.waitRecording = true;
    return this.waitIntervalOwner;
  }

  /**
   * Re-enter the running wait WITHOUT dropping what it already recorded.
   *
   * `tm_await` drives a wait in SLICES so a teammate's declared ETA can be
   * re-read between them; each slice must not erase the outcomes the previous
   * one observed, or the receipt would only describe the last slice. The
   * roster and the named scope are re-read (a teammate spawned mid-wait belongs
   * to the same wait).
   *
   * OWNERSHIP IS MINTED BY `beginWaitLedger` ALONE. A slice is not a new wait:
   * the token identifies the LOGICAL wait, so continuing must leave it (and
   * `waitIntervalOwner`) untouched. Rotating it here made every
   * `endWaitInterval(token)` stale — the tool holds the token its own `begin`
   * returned — and the interval then stayed open after `tm_await` returned,
   * attributing later terminal events to a wait that had already finished.
   *
   * A SUPERSEDED token is still rejected: an aborted wait keeps running in the
   * background after the tool returned, and its slices must not re-open the
   * interval a later wait has since owned. The RETURN VALUE carries no
   * ownership claim in that case: a superseded caller gets back the token it
   * passed, so it can never mistake the CURRENT owner's token for its own.
   */
  continueWaitInterval(name?: string, token?: number): number {
    if (token !== undefined && token !== this.waitIntervalOwner) return token;
    this.namedWaitTarget = name;
    this.waitRoster = new Set(MemoryStore.listTeammates().map((t) => t.name));
    this.waitRecording = true;
    return this.waitIntervalOwner ?? token ?? 0;
  }

  /**
   * Close the recording interval identified by `token` — that wait has returned
   * and its receipt is built.
   *
   * A token from a wait that no longer owns the ledger is IGNORED: an aborted
   * wait keeps running after the tool returned and would otherwise close the
   * interval a later wait had opened.
   *
   * Entries are PRESERVED: reading is non-consuming, and `beginWaitLedger` is
   * what clears them. What stops here is only the ACCEPTANCE of new events —
   * a phase that ends after the wait returned belongs to no wait, and letting
   * it in would make `listTeammates` overlay an out-of-interval outcome onto a
   * live row.
   */
  endWaitInterval(token?: number): void {
    if (token !== undefined && token !== this.waitIntervalOwner) return;
    this.waitRecording = false;
  }

  /**
   * TRUE while `token` is the interval this side currently owns AND that
   * interval is still accepting events.
   *
   * A wait driven in slices (`awaitTeammates({waitToken})`) uses this to notice
   * it has been superseded: a later `beginWaitLedger` stamps a new owner, and an
   * `endWaitInterval` of its own interval closes recording. Either way the
   * interval is no longer this call's to serve, so it must stop polling rather
   * than keep running to its own bound.
   */
  ownsWaitInterval(token: number): boolean {
    return this.waitRecording && this.waitIntervalOwner === token;
  }

  /**
   * Record that `sender` ENDED a phase during the running wait, together with
   * the outcome observed at that instant.
   *
   * The outcome is stored as observed because the store row is overwritten
   * afterwards: `working` clears the reason, and the next phase can end with an
   * identical one. Only phase ENDS are recorded — a teammate that keeps working
   * has nothing to report yet.
   */
  private recordPhaseEndDuringWait(sender: string, reason: TeammateTerminalReason, delivery: TeammateDelivery): void {
    if (this.namedWaitTarget !== undefined && this.namedWaitTarget !== sender) return;
    // SCOPE: was this teammate part of the wait? A teammate spawned at
    // `tm_create` may have no status entry yet, so the roster — not
    // `statuses` — answers. `waitRoster` is undefined until an interval is
    // OPENED (`beginWaitLedger` / `continueWaitInterval`); a phase end that
    // arrives before any wait has a scope belongs to no wait and is recorded
    // (the store check below still applies once a roster exists).
    //
    // The roster is re-read HERE rather than only at the interval's entry
    // points: one `awaitTeammates` call polls for up to a whole slice, and a
    // teammate spawned inside that window belongs to the same wait. A snapshot
    // taken at entry would silently drop its phase end for the rest of the
    // slice.
    if (
      this.waitRoster &&
      !this.waitRoster.has(sender) &&
      !MemoryStore.listTeammates().some((t) => t.name === sender)
    ) {
      return;
    }
    // Past the end of the interval the event belongs to no wait: `endWaitInterval`
    // closed acceptance when the receipt was built.
    if (!this.waitRecording) return;
    this.waitPhaseEnds.set(sender, { reason, delivery });
  }

  /**
   * TRUE when a teammate's terminal report may be in flight but not yet
   * recorded.
   *
   * The worker's terminal path writes the report to the mailbox FIRST and sends
   * `terminal_idle` over async IPC LAST, so a mailbox wake is visible strictly
   * before the ledger can be. That window is opened by the teammate going
   * `idle` — the status flip and the mailbox write both happen in the worker's
   * terminal sequence — while the outcome itself only lands when the parent
   * processes the IPC. A teammate still `working` that has no ledger entry is
   * ordinary work: an unrelated mail must NOT cost a tick, so it must not
   * defer. `holding` is the worker parked on a question — nothing to expect.
   */
  /**
   * TRUE when a teammate's terminal report may be in flight but not yet
   * recorded.
   *
   * The worker's terminal path opens the window (`terminal_begin`) BEFORE the
   * mailbox write and sends `terminal_idle` over async IPC after it, so a
   * mailbox wake is visible strictly before the ledger can be. Only the parent
   * can see that IPC land, which is why the mark is set when the terminal
   * sequence's FIRST message arrives — `closePhase` in the worker guarantees
   * that message precedes the write — and cleared when the outcome is recorded.
   * No status field can serve as a proxy for it (the worker announces `idle`
   * after the very IPC this waits for).
   *
   * The mark is DROPPED for a teammate that is no longer `working`. A worker
   * killed between the window and `terminal_idle` never clears it itself, and
   * leaving it set would defer every later mailbox wake of a live wait on a
   * report that can never arrive. The evidence that the sequence is over is the
   * process itself: a teammate that is idle/shutdown is not mid-terminal, so it
   * cannot still be about to record one. `enterIdleState` is entered AFTER
   * `closePhase` returns, so a teammate whose report did land is already
   * projected before this check runs.
   *
   * `unreconciled` names teammates whose terminal MAIL is already visible in the
   * lead's mailbox. That is the independent witness the mark alone cannot be: a
   * mailbox wake can be observed before `terminal_begin` has been handled at
   * all, and a teammate that is still `working` with no mark would otherwise
   * read as ordinary work. The mail is authored by the worker itself, so its
   * presence proves a terminal sequence is under way whatever the IPC has done.
   */
  private terminalInFlight(names: Iterable<string>, unreconciled: ReadonlySet<string> = new Set()): boolean {
    if (!this.waitRecording) return false;
    let any = false;
    for (const name of names) {
      const marked = this.terminalReportsInFlight.has(name);
      const mailed = unreconciled.has(name);
      if (!marked && !mailed) continue;
      if (this.statuses.get(name) !== 'working') {
        this.terminalReportsInFlight.delete(name);
        continue;
      }
      any = true;
    }
    return any;
  }

  /**
   * Drop a teammate's ledger entry when it BEGINS a new phase.
   *
   * Without this the entry outlives the phase it describes: `completes → starts
   * again` leaves the receipt reporting a `completed` phase that is no longer
   * the teammate's current one (TLC found this shape, C5 in
   * `adhoc/tm-liveness/REPORT-wait-ledger.md`). The receipt answers "how did
   * the phase this wait watched END", so a teammate that is working again has
   * nothing finished to report yet.
   */
  private forgetPhaseEndOnNewPhase(sender: string): void {
    this.waitPhaseEnds.delete(sender);
  }

  /**
   * The teammates that ended a phase since the wait began, each with the
   * outcome observed then. `tm_await` builds its receipt from THIS, never by
   * comparing roster rows: a row cannot distinguish "nothing happened" from "a
   * phase ran and landed on the same outcome".
   *
   * The ledger is left intact on purpose — `beginWaitLedger` clears it when the
   * NEXT wait begins, so the receipt can still read the observed outcomes after
   * this call.
   */
  getWaitPhaseEnds(): { name: string; reason: TeammateTerminalReason; delivery: TeammateDelivery }[] {
    return Array.from(this.waitPhaseEnds, ([name, outcome]) => ({ name, ...outcome }));
  }

  /**
   * Teammates the state ring could not replay in full.
   *
   * `lost` is a fact about the READER's position, not about the child: the ring
   * overwrote records this side never admitted. Only the receipt can turn that
   * into "unobserved" — the alternative is a clean-looking suffix that hides
   * the phase which actually happened.
   */
  getLostHistory(): string[] {
    return Array.from(this.stateLostHistory);
  }

  /**
   * Absolute deadline (epoch ms) the teammate declared with `mail_to(eta=…)`,
   * or undefined when it never declared one.
   *
   * The value is what the teammate LAST said, not a promise the lead enforces:
   * `printTeam` displays it, and the `tm_await` tool uses it as the default
   * wait bound. A teammate that runs past it does not stop — the row only
   * says "the declared budget elapsed".
   */
  getTeammateEtaDeadline(name: string): number | undefined {
    return this.teammateEta.get(name)?.deadlineMs;
  }

  /**
   * Wait for teammate(s) to stop, responding to steering so the WebUI chat
   * is not blocked.
   *
   * This is the SINGLE unified wait primitive. It polls every 1s and returns
   * a typed {@link TeammateWaitReason} as soon as one of the caller's
   * accepted `reasons` fires, so callers (STOP, AWAIT, the `tm_await` tool)
   * can pick the next state machine node deterministically:
   *   - 'all done'  — target teammate(s) reached idle/shutdown (finished)
   *   - 'holding'   — a teammate is blocked on a question for a human. Not an
   *                   action item: the answer surfaces (terminal Stage-B card,
   *                   webui dock) both live at PROMPT, so STOP hands the turn
   *                   back rather than continuing it.
   *   - 'mail'      — new mail arrived in the lead's mailbox (teammate OR peer)
   *   - 'steering'  — a WebUI steering note was queued by the user
   *   - 'esc'       — the user pressed ESC (neglected mode)
   *   - 'timeout'   — the max-wait safety valve fired
   *
   * Callers restrict which reasons break the wait via `opts.reasons`. That
   * list describes TEAMMATE EVENTS; it does NOT gate the user interrupt:
   * 'esc' is checked FIRST every tick (isNeglectedMode) and returned
   * whenever the user has pressed ESC / 停止, independent of the list — a
   * preemptive signal the caller cannot opt out of.
   *   - STOP passes the full teammate-event set with a short `timeoutMs` — a
   *     BOUNDED interactive wait. In AUTO mode STOP skips this wait entirely
   *     and returns PROMPT, letting AWAIT own the teammate-event wait (this is
   *     what prevents a still-working teammate's periodic mail from driving an
   *     unbounded STOP→COLLECT cycle).
   *   - AWAIT passes the event reasons (holding/mail/steering/esc) and
   *     excludes 'all done'/'timeout' (unbounded wait for new events); it
   *     re-calls with a short `timeoutMs` and handles 'timeout' by
   *     re-checking autoState, then re-awaiting.
   *
   * `opts.name` narrows the teammate-status checks to a single teammate
   * (used by the `tm_await` tool's `name` argument); omit it to wait for
   * all teammates.
   *
   * @param opts - { name?, timeoutMs? (default 10min), reasons? (default all) }
   * @returns the reason the wait stopped
   */
  async awaitTeammates(opts?: {
    name?: string;
    timeoutMs?: number;
    reasons?: TeammateWaitReason[];
    waitToken?: number;
  }): Promise<TeammateWaitReason> {
    const name = opts?.name;
    // A caller that owns the interval (STOP/AWAIT via `beginWaitLedger`, or
    // `tm_await` across slices) keeps ONE interval: this call CONTINUES it
    // rather than resetting the ledger, so an outcome an earlier slice already
    // observed survives into the receipt the caller eventually builds. The
    // rotation happens exactly once per call, at entry — a per-tick rotation
    // would keep minting tokens and make every `endWaitInterval` stale.
    if (opts?.waitToken !== undefined) this.continueWaitInterval(name, opts.waitToken);
    const maxWaitMs = opts?.timeoutMs ?? 10 * 60 * 1000;
    // 'failed' is part of the default set: a crash is a teammate event, and
    // omitting it would report a crashed teammate as 'all done'.
    const accepted: TeammateWaitReason[] = opts?.reasons ?? [
      'all done',
      'failed',
      'holding',
      'mail',
      'steering',
      'esc',
      'timeout'
    ];
    const accepts = (r: TeammateWaitReason): boolean => accepted.includes(r);

    const waitStart = Date.now();

    // Helper: filter teammates by the optional `name` (single-teammate wait).
    const scopedTeammates = () => {
      const all = this.listTeammates();
      return name ? all.filter((t) => t.name === name) : all;
    };

    // First tick is immediate (no sleep), so an event already pending is
    // caught without a 1s delay. Subsequent ticks sleep 1s.
    let firstTick = true;
    while (true) {
      // ESC pressed — break so the lead can return to PROMPT.
      if (accepts('esc') && agentIO.isNeglectedMode()) {
        return 'esc';
      }

      const live = scopedTeammates();
      // The replay POLL. Notifications are an uncontrolled channel: one can be
      // lost, and silence on it is not evidence that nothing happened. Asking
      // every live teammate what its ring holds after this side's cursor turns
      // a lost wake into one tick of latency instead of a wait that never ends.
      // It runs before the event checks so a record the poll admits this tick
      // is already projected when the checks run.
      this.pollStateReplays(live.filter((t) => t.status === 'working' || t.status === 'holding').map((t) => t.name));

      const afterPoll = scopedTeammates();

      // A teammate is holding (has a question for the lead).
      if (accepts('holding') && afterPoll.some((t) => t.status === 'holding')) {
        return 'holding';
      }

      // No working teammates → the turn ends. (Idle/shutdown are the resting
      // state.) A `failed` teammate is NOT "all done" — it stopped without
      // finishing — so 'failed' wins when the caller accepts it. Callers that
      // do not accept 'failed' still end the turn: the status is sticky until
      // tm_remove/dismissTeam, so a COLLECT-driven caller would otherwise loop
      // STOP→COLLECT→LLM→STOP until the user intervenes.
      if (accepts('failed') && live.some((t) => t.status === 'failed') && !live.some((t) => t.status === 'working')) {
        return 'failed';
      }

      if (accepts('all done') && !live.some((t) => t.status === 'working')) {
        return 'all done';
      }

      // New mail arrived in the lead's mailbox (teammate results, peer mail,
      // system reminders). Source-agnostic — callers route it the same way.
      //
      // A teammate's terminal notice takes TWO channels: a synchronous mailbox
      // write and the `terminal_begin` / `terminal_idle` IPC pair. Nothing makes
      // them a transaction — the IPC is queued, the mailbox is an append — so
      // this wake can be visible before the announcement has even been handled,
      // and returning on it would hand `tm_await` a ledger that is still empty.
      //
      // The wake is therefore treated as a HINT and reconciled: while a terminal
      // report is unaccounted for — marked in flight, or present in the mailbox
      // under a terminal subject — the wait holds the wake for one tick, bounded
      // by TERMINAL_RECONCILE_TICKS so a report that will never arrive (killed
      // mid-sequence) still produces an answer. With no terminal mail in the
      // mailbox and nothing in flight the wait returns immediately.
      if (accepts('mail') && this.context.mail.hasNewMails()) {
        const scope = scopedTeammates().map((t) => t.name);
        // Peek only: `hasNewMails` is a size check and must stay cheap, so the
        // subject scan happens exactly once per wake, never per tick.
        const terminalMail = terminalReportSenders(this.peekMails(), scope);
        if (this.terminalInFlight(scope, new Set(terminalMail))) {
          this.mailWakeDeferred = (this.mailWakeDeferred ?? 0) + 1;
          if (this.mailWakeDeferred <= TERMINAL_RECONCILE_TICKS) {
            await sleep(TICK_MS);
            continue;
          }
        }
        return 'mail';
      }
      this.mailWakeDeferred = 0;

      // WebUI steering note queued by the user (mid-task direction). PEEK
      // only (non-consuming) — the drain happens downstream in COLLECT's 2c
      // block, keeping a single consumption point. Peek reads the loop-homed
      // manager (plan §6 — hub steering methods would side-effect-instantiate
      // a hub in non-serve runs, Δ3); getSteeringManager() is always safe to
      // call and the empty queue is a natural no-flag, so the old
      // isRunning() guard is unnecessary. FLAG ONLY — this path must never
      // submit input or drain.
      if (accepts('steering') && getSteeringManager().isNonEmpty()) {
        return 'steering';
      }

      // Safety valve: max-wait exceeded while a teammate is still working.
      if (accepts('timeout') && Date.now() - waitStart >= maxWaitMs) {
        return 'timeout';
      }

      // A SUPERSEDED wait must stop here. `escAware` races the tool against ESC
      // without cancelling it, so an aborted wait keeps running in this loop
      // until its own bound; without this check it polls every live teammate's
      // ring once a tick for the whole remaining budget, and the poll is the
      // one thing here with an outbound IPC cost. The token makes the check
      // exact: a newer `beginWaitLedger` (which stamps a new owner) or an
      // `endWaitInterval` of this interval means no interval is this call's to
      // serve any more, and 'timeout' is the honest verdict for a bound it no
      // longer observes.
      if (opts?.waitToken !== undefined && !this.ownsWaitInterval(opts.waitToken)) {
        return 'timeout';
      }

      // Nothing fired — sleep briefly and re-check. The 1s poll keeps the
      // wait responsive to teammate transitions without busy-spinning.
      if (firstTick) {
        firstTick = false;
      }
      await new Promise((resolve) => setTimeout(resolve, TICK_MS));
    }
  }

  /**
   * Format team info for prompt
   */
  printTeam(): string {
    const teammates = this.listTeammates();
    if (teammates.length === 0) {
      return 'No teammates.';
    }

    const lines = ['Team:'];
    for (const t of teammates) {
      let info = `  ${t.name} (${t.role}): ${t.status}`;
      const eta = this.teammateEta.get(t.name);
      if (eta && t.status === 'working') {
        const remaining = Math.max(0, Math.round((eta.deadlineMs - Date.now()) / 1000));
        const deadlineStr = new Date(eta.deadlineMs).toLocaleTimeString();
        // The displayed deadline is an ADVISORY SNAPSHOT set once on the
        // child's eta_update IPC and never auto-refreshed. A re-activated
        // teammate (IDLE → WORK via mail or auto-claim) does NOT send a
        // fresh eta_update unless its first action is a mail_to(lead, eta>0).
        // So `remaining === 0` on a `working` teammate means "the declared budget
        // elapsed", NOT "about to terminate" — annotated explicitly so the lead
        // does not misread a stale 0s as a live
        // countdown. Only awaitTeammates's 'timeout' reason is an
        // actionable expiry signal; this row is not.
        if (remaining > 0) {
          info += `, deadline ${deadlineStr} (${remaining}s remaining)`;
        } else {
          info += `, deadline ${deadlineStr} elapsed (re-activated; no fresh eta)`;
        }
      }
      lines.push(info);
    }
    return lines.join('\n');
  }

  /**
   * Remove a teammate
   *
   * The issue board, the ETA, the memory row and the mailbox are released
   * here; the STATUS is released only when the child actually exits (its
   * 'exit' handler owns that), so an in-flight IPC response is never dropped
   * against a deleted entry. `releaseIssuesOwnedBy` keeps a claimed issue
   * from staying `in_progress` with a dead owner forever.
   *
   * This is also the only path that frees a name for reuse: a crashed
   * ('failed') teammate keeps its NAME and its unread mail until removed, so
   * mail addressed to the crashed incarnation is not silently inherited by
   * its successor.
   *
   * @param name - Teammate name
   * @param force - If true, kill the process immediately; otherwise send soft shutdown
   */
  removeTeammate(name: string, force: boolean = false): void {
    const child = this.processes.get(name);
    if (child) {
      if (force) {
        // Force kill the process
        this.deliberateKill.add(child);
        child.kill('SIGTERM');
      } else if (child.connected) {
        // Soft shutdown: send IPC message (do NOT disconnect - child exits cooperatively)
        this.deliberateKill.add(child);
        child.send({ type: 'shutdown' } as ParentMessage);
      }
    }

    // Hand back every issue this teammate held — otherwise the board keeps
    // showing "worker-3 is working on #7" for a teammate that no longer exists
    // and the issue can never be re-claimed (draft/pending only).
    void this.context.issue.releaseIssuesOwnedBy(name, 'teammate removed').catch(() => {
      /* best-effort: the board must never block removal */
    });

    this.teammateEta.delete(name);
    MemoryStore.removeTeammate(name);
    // Every per-name replay fact goes with the name — the ring, its lost
    // marker, the outstanding question and the in-flight terminal window. A
    // name can be reused (`tm_remove` then `tm_create`), and any survivor would
    // let the new incarnation inherit the old one's history as its own starting
    // state (`FreshIncarnationHasNoInheritedOutcome`).
    this.forgetReplayState(name);
    // Release the mailbox with the name: pending mail for a teammate that no
    // longer exists must not be inherited by a future incarnation, and a
    // truncate here cannot race a live sender (a removed teammate is no longer
    // writing).
    new MailBox(name).clearUnread();
    // A queued question from a teammate being removed must not reach the user:
    // the answer could never be delivered, and the user would be answering on
    // behalf of a process that is already gone (row context-013).
    this.dropPendingQuestionsFrom((sender) => sender === name, `teammate ${name} removed`);
    // Keep statuses[name] until the child's exit handler fires so `tm_await`
    // reports a crash as 'failed' rather than forgetting the teammate.
  }

  /**
   * Dismiss all teammates
   * @param force - If true, kill processes immediately; otherwise send soft shutdown
   */
  dismissTeam(force: boolean = false): void {
    for (const [, child] of this.processes) {
      if (force) {
        // Force kill the process
        this.deliberateKill.add(child);
        child.kill('SIGTERM');
      } else if (child.connected) {
        // Soft shutdown: send IPC message (do NOT disconnect - child exits cooperatively)
        this.deliberateKill.add(child);
        child.send({ type: 'shutdown' } as ParentMessage);
      }
    }

    this.processes.clear();
    this.statuses.clear();
    // The ETA map goes with them: a teammate that reappears under the same name
    // would otherwise inherit the dead incarnation's declared budget, and
    // `tm_await` uses that budget as its default wait bound.
    this.teammateEta.clear();
    // Dismissing everyone invalidates every queued question: asking the user on
    // behalf of a teammate that no longer exists is pure noise (row
    // context-013), and the answer could never be delivered.
    this.dropPendingQuestionsFrom(() => true, 'all teammates dismissed');

    // Remove all from memory store
    for (const name of MemoryStore.listTeammates().map((t) => t.name)) {
      MemoryStore.removeTeammate(name);
    }
  }

  /**
   * Drop queued questions sent by a teammate that is going away, and answer
   * each one on the child's behalf so a still-alive sender unblocks instead of
   * waiting forever (row context-013).
   *
   * Asking the USER a question whose asker has been removed is the misfire this
   * prevents: the user answers, and the reply is dropped because no child
   * remains.
   */
  private dropPendingQuestionsFrom(match: (sender: string) => boolean, reason: string): void {
    // The center owns the queue; drop by sender predicate, answer each
    // dropped one on the child's behalf so a still-alive sender unblocks.
    const dropped: PendingQuestion[] = [];
    for (const q of this.questionCenter.peekQuestions()) {
      if (match(q.sender)) {
        this.questionCenter.remove(q.id);
        dropped.push(q);
      }
    }
    for (const q of dropped) {
      this.sendResponse(q.sender, q.reqId, 'question_result', false, undefined, reason);
      this.context.core.brief('info', 'team', `dropped queued question from ${q.sender} (${reason})`);
    }
  }

  /**
   * Send mail to a teammate
   * @param name - Recipient name
   * @param title - Message title
   * @param content - Message content
   * @param from - Sender name (defaults to 'lead')
   * @param _eta - Optional time budget in seconds. Ignored by parent (only child sends IPC).
   */
  mailTo(name: string, title: string, content: string, from: string = 'lead', _eta?: number): void {
    const mail = new MailBox(name);
    mail.appendMail(from, title, content);
  }

  /**
   * Broadcast to all teammates
   */
  broadcast(title: string, content: string): void {
    const teammates = this.listTeammates();
    for (const t of teammates) {
      this.mailTo(t.name, title, content);
    }
  }

  /**
   * Broadcast mode change to all teammates via IPC
   * Sends immediate notification so teammates can reset tool aversion
   * @param mode - The new mode ('plan' or 'normal')
   */
  broadcastModeChange(mode: 'plan' | 'normal'): void {
    const teammates = this.listTeammates();
    for (const t of teammates) {
      const child = this.processes.get(t.name);
      if (child && child.connected) {
        child.send({ type: 'mode_change', mode });
      }
    }
    this.context.core.brief('info', 'mode_change', `Broadcasted to ${teammates.length} teammates`);
  }

  /**
   * Handle pending questions from children
   * Called at the start of each agent loop iteration
   */
  async handlePendingQuestions(): Promise<void> {
    // Auto mode: settle every question still queued NOW, at the COLLECT
    // checkpoint. The IPC intake (`:message`) settles a question that
    // ARRIVES while auto is on, but a question queued BEFORE auto was turned
    // on has no other re-check point: the dock and the Stage-B card are user
    // surfaces auto mode never presents, so the asking child would wait
    // forever. The answer is the same onEsc default the intake uses (see the
    // question branch above) — never a silent empty string when the asker
    // supplied a default. resolve() removes + responds through the
    // registered responder, which also appends the Q&A mail.
    if (autoState.getAuto()) {
      for (const q of this.questionCenter.peekQuestions()) {
        const onEscValue = q.options?.onEsc ?? '';
        this.questionCenter.resolve(q.id, onEscValue);
        this.context.core.brief(
          'info',
          'question',
          `auto mode: settled queued question from ${q.sender} with ${onEscValue === '' ? 'empty string' : `onEsc default ('${onEscValue}')`}`
        );
      }
    }
    // Non-auto mode: an unanswered question stays queued — it is projected by
    // the dock (webui) and the prompt Stage B card (terminal), and answered via
    // questionCenter.resolve from either surface. Blocking here would be the
    // BEFORE defect: the question renders as a COLLECT card and locks the
    // composer instead of riding the dock.
  }
}
