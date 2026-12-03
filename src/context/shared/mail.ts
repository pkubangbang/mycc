/**
 * mail.ts - Mail module: append-only mailbox files
 *
 * Session-based file structure (no timestamp — session directory provides isolation):
 *   .mycc/sessions/{session-id}/
 *     unread-{owner}.jsonl     ← inbox (moved to backlog on collect)
 *     readmail-{owner}.jsonl   ← backlog (append-only, capped; read by /mail)
 *     badmail-{owner}.jsonl    ← quarantine for unparseable fragments
 *
 * A name's mailbox is released with the name's estate (teammate removal via
 * clearUnread()); a spawn never truncates it, so mail written by a still-live
 * sender cannot be lost to a spawn-time truncate.
 *
 * Delivery discipline: a collected batch is a TRANSFER, never a delete. Once
 * the unread file is renamed away it is the only copy, so every failure below
 * the rename either writes it somewhere durable or puts it back.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { MailModule, Mail as MailType } from '../../types.js';
import { getSessionDir, getSessionContext, ensureDirs } from '../../config.js';

/**
 * Backlog cap: once readmail-<owner>.jsonl grows past MAX_LINES, the next
 * collect rewrites it to the newest KEEP_LINES. Only the owner's collector
 * writes that file, so the rewrite cannot race a live appender.
 */
const READMAIL_MAX_LINES = 2000;
const READMAIL_KEEP_LINES = 1000;

/** Prefix/suffix of an in-flight collect temp file (see collectMails). */
const COLLECT_INFLIGHT = '.collect.';

/**
 * Mail module implementation
 *
 * NOTE: Prefer using `context.mail` (the MailModule instance on AgentContext)
 * over creating a new `MailBox` directly. The context already has a shared
 * instance — creating a new one is wasteful and bypasses the module interface.
 * Only use `new MailBox(...)` when you don't have access to AgentContext
 * (e.g., in standalone utility code or test setup).
 */
export class MailBox implements MailModule {
  private owner: string;

  constructor(owner: string) {
    this.owner = owner;
  }

  /**
   * Get the session directory for this mailbox
   * Throws if session context is not initialized (fail-fast).
   */
  private sessionDir(): string {
    return getSessionDir(getSessionContext());
  }

  /**
   * Get the unread mailbox file path for this owner
   */
  private getUnreadPath(): string {
    return path.join(this.sessionDir(), `unread-${this.owner}.jsonl`);
  }

  /**
   * Get the readmail (backlog) file path for this owner
   */
  private getReadmailPath(): string {
    return path.join(this.sessionDir(), `readmail-${this.owner}.jsonl`);
  }

  /**
   * Get the quarantine file path for unparseable fragments of this owner
   */
  private getBadmailPath(): string {
    return path.join(this.sessionDir(), `badmail-${this.owner}.jsonl`);
  }

  /**
   * Clear all unread mail for this owner.
   *
   * Called at TEARDOWN, never at spawn: a truncate racing a concurrent
   * appendFileSync (a still-alive peer or teammate writing) drops that line,
   * and a spawn-time truncate also throws away what a crashed incarnation
   * left behind. A fresh owner simply has no file, so teardown is the only
   * place this is needed.
   *
   * Best-effort: an open handle on Windows makes truncate throw, and the
   * caller (teammate removal) has already killed the child and dropped the
   * memory row — a throw here would half-apply the removal.
   */
  clearUnread(): void {
    const p = this.getUnreadPath();
    try {
      if (fs.existsSync(p)) fs.truncateSync(p, 0);
    } catch {
      // Rename away instead: the name is being released, so leaving a file
      // behind that a future incarnation could inherit is worse than losing it.
      try {
        fs.renameSync(p, `${p}.released.${process.pid}.${Date.now()}`);
      } catch {
        /* best-effort */
      }
    }
  }

  /**
   * Append a mail to the mailbox (writes to unread file)
   */
  appendMail(from: string, title: string, content: string, issueId?: number): void {
    ensureDirs();
    // ensureDirs() creates .mycc/sessions but not the per-session directory;
    // after /clear or empty-session cleanup the mailbox parent can be gone, and
    // a bare append would throw ENOENT with no recovery.
    fs.mkdirSync(this.sessionDir(), { recursive: true });

    const mailPath = this.getUnreadPath();
    const mail: MailType = {
      id: generateId(),
      from,
      title,
      content,
      issueId,
      timestamp: new Date()
    };

    // Append to file (atomic append)
    const line = `${JSON.stringify(mail)}\n`;
    fs.appendFileSync(mailPath, line, 'utf-8');
  }

  /**
   * Check if there are new mails without consuming them.
   *
   * Size-only on purpose: the answer is a boolean and this is polled every
   * second by AWAIT and an idle teammate, so it must not re-read (or even
   * parse) a backlog-sized file per tick. A zero-length file is the only
   * "no mail" state, and every writer appends at least one byte.
   */
  hasNewMails(): boolean {
    const mailPath = this.getUnreadPath();
    try {
      return fs.statSync(mailPath).size > 0;
    } catch {
      return false;
    }
  }

  /**
   * List all mails without consuming them (read-only peek)
   */
  listMails(): MailType[] {
    const mailPath = this.getUnreadPath();

    if (!fs.existsSync(mailPath)) {
      return [];
    }

    const content = fs.readFileSync(mailPath, 'utf-8');
    if (!content.trim()) {
      return [];
    }

    const lines = content.trim().split('\n');
    const mails: MailType[] = [];

    for (const line of lines) {
      try {
        const mail = JSON.parse(line) as MailType;
        mail.timestamp = new Date(mail.timestamp);
        mails.push(mail);
      } catch {
        // Skip malformed lines
      }
    }

    return mails;
  }

  /**
   * Read-only peek used while the turn will NOT answer mail (neglected/ESC).
   *
   * Same content as listMails(); the difference is at the CALL SITE: a caller
   * that peeks never moves the batch to the backlog, so the next collect still
   * sees it as unread and can surface it on a turn that will answer.
   */
  peekMails(): MailType[] {
    return this.listMails();
  }

  /**
   * Read the delivered-mail backlog (newest last), for /mail. Read-only.
   */
  listReadMails(limit = 20): MailType[] {
    const backlogPath = this.getReadmailPath();
    let content: string;
    try {
      content = fs.readFileSync(backlogPath, 'utf-8');
    } catch {
      return [];
    }
    if (!content.trim()) return [];

    const lines = content.trim().split('\n');
    const mails: MailType[] = [];
    for (const line of lines) {
      try {
        const mail = JSON.parse(line) as MailType;
        mail.timestamp = new Date(mail.timestamp);
        mails.push(mail);
      } catch {
        // malformed backlog lines are counted in badmail at collect time
      }
    }
    return limit > 0 ? mails.slice(-limit) : mails;
  }

  /**
   * Collect all mails and move them to the readmail backlog.
   *
   * Race-safe via rename-then-read: atomically rename the unread file to a
   * unique temp name, then read from that temp name. A concurrent appendMail
   * (appendFileSync to the ORIGINAL path) that lands between our read and a
   * truncateSync(0) would be silently lost; with rename-then-read the rename is
   * atomic — the original path ceases to exist (or is recreated by a concurrent
   * append) the instant we rename, so a concurrent append goes to a fresh file
   * that the NEXT collectMails picks up.
   *
   * Once renamed, the temp file is the ONLY copy, so this method never deletes
   * it on an error path:
   *   - the read fails   → rename it back to unreadPath (retry next collect)
   *   - the write fails  → same restore, the batch stays unread
   *   - only ENOENT on the initial rename means "another collector won".
   * Parsing happens BEFORE the backlog append, so a malformed fragment is
   * quarantined to badmail-<owner>.jsonl instead of being glued to the next
   * well-formed line, and a missing trailing newline is repaired so a torn tail
   * cannot corrupt the following batch.
   */
  collectMails(): MailType[] {
    const unreadPath = this.getUnreadPath();

    if (!fs.existsSync(unreadPath)) {
      return [];
    }

    const tempPath = `${unreadPath}${COLLECT_INFLIGHT}${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    try {
      fs.renameSync(unreadPath, tempPath);
    } catch (err) {
      // ENOENT: the file was removed between existsSync and rename (another
      // concurrent collectMails). Nothing to collect. Any other code means the
      // mail is still sitting unread — rethrow so the caller sees it instead of
      // spinning on a silently empty mailbox.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    let content: string;
    try {
      content = fs.readFileSync(tempPath, 'utf-8');
    } catch (err) {
      // The rename already removed unreadPath, so the temp file is the only
      // copy. Put it back: the batch stays unread and the next collect retries.
      this.restoreUnread(tempPath, unreadPath);
      throw err;
    }

    if (!content.trim()) {
      this.discardTemp(tempPath);
      return [];
    }

    // Split first, then classify. A torn tail (a killed appendFileSync) is a
    // fragment with no closing brace — parse it BEFORE it can be glued to the
    // next batch's first line.
    const lines = content.split('\n');
    const mails: MailType[] = [];
    const good: string[] = [];
    const bad: string[] = [];

    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      if (!line.trim()) continue;
      try {
        const mail = JSON.parse(line) as MailType;
        mail.timestamp = new Date(mail.timestamp);
        mails.push(mail);
        good.push(line);
      } catch {
        bad.push(line);
      }
    }

    try {
      if (good.length > 0) {
        // Trailing newline is mandatory: without it the next collect's first
        // line would be appended onto this one and corrupt a good mail.
        fs.appendFileSync(this.getReadmailPath(), `${good.join('\n')}\n`, 'utf-8');
      }
      if (bad.length > 0) {
        fs.appendFileSync(this.getBadmailPath(), `${bad.join('\n')}\n`, 'utf-8');
      }
    } catch (err) {
      // The backlog write failed, so nothing was durably recorded: restore the
      // whole batch (good + bad) to unread and retry on the next collect.
      this.restoreUnread(tempPath, unreadPath);
      throw err;
    }

    this.discardTemp(tempPath);
    this.capReadmail();

    return mails;
  }

  /**
   * Put an in-flight batch back into the unread file (append, so a concurrent
   * write that recreated unreadPath keeps its line and ORDER stays: restored
   * batch first, newer appends after).
   */
  private restoreUnread(tempPath: string, unreadPath: string): void {
    try {
      const body = fs.readFileSync(tempPath, 'utf-8');
      const normalised = body.endsWith('\n') || body === '' ? body : `${body}\n`;
      if (fs.existsSync(unreadPath)) {
        // Prepend is impossible with append-only files: move the newer unread
        // content aside, write the restored batch, then append the newer lines.
        const newer = fs.readFileSync(unreadPath, 'utf-8');
        fs.writeFileSync(unreadPath, `${normalised}${newer}`, 'utf-8');
      } else {
        fs.writeFileSync(unreadPath, normalised, 'utf-8');
      }
      fs.unlinkSync(tempPath);
    } catch {
      // Absolute last resort: keep the temp file on disk (an orphan
      // sweepOrphans() run at session start will recover it).
    }
  }

  private discardTemp(tempPath: string): void {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      /* best-effort */
    }
  }

  /**
   * Keep the backlog bounded: rewrite it to the newest READMAIL_KEEP_LINES once
   * it passes READMAIL_MAX_LINES. Only this owner's collector writes the file.
   */
  private capReadmail(): void {
    const p = this.getReadmailPath();
    try {
      if (!fs.existsSync(p)) return;
      const content = fs.readFileSync(p, 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim());
      if (lines.length <= READMAIL_MAX_LINES) return;
      const kept = lines.slice(-READMAIL_KEEP_LINES);
      const tmp = `${p}.cap.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, `${kept.join('\n')}\n`, 'utf-8');
      fs.renameSync(tmp, p);
    } catch {
      /* best-effort: a failed cap must never fail a collect */
    }
  }

  /**
   * Recover batches orphaned by a process killed between the rename and the
   * backlog write. Called at session start, before any collect runs.
   *
   * @returns how many orphaned batches were restored
   */
  static sweepOrphans(owner: string): number {
    let dir: string;
    try {
      dir = getSessionDir(getSessionContext());
    } catch {
      return 0;
    }
    const prefix = `unread-${owner}.jsonl${COLLECT_INFLIGHT}`;
    let restored = 0;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return 0;
    }
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const full = path.join(dir, name);
      // Restore by appending to the live unread file, then drop the orphan.
      try {
        const body = fs.readFileSync(full, 'utf-8');
        if (!body.trim()) {
          fs.unlinkSync(full);
          continue;
        }
        const normalised = body.endsWith('\n') ? body : `${body}\n`;
        fs.appendFileSync(path.join(dir, `unread-${owner}.jsonl`), normalised, 'utf-8');
        fs.unlinkSync(full);
        restored++;
      } catch {
        /* leave it for the next start */
      }
    }
    return restored;
  }
}

/**
 * Generate a unique ID
 *
 * NOT a dedupe key: nothing in the mail path keys on Mail.id (no ack, no
 * dedupe, no issue-link — the peer wire uses its own longer generateWireMailId).
 * Collisions are therefore cosmetic today; add a wider id before relying on it.
 */
function generateId(): string {
  return Math.random().toString(36).substring(2, 10);
}
