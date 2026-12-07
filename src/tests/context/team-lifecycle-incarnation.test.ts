/**
 * team-lifecycle-incarnation.test.ts - the lifecycle defects that share one
 * root cause: a teammate's mailbox, memory row and process handle are keyed by
 * NAME, not by incarnation. Each case drives the REAL TeamManager with a fake
 * ChildProcess, so the assertions see what a caller sees (`listTeammates()`,
 * the mailbox files) rather than an internal predicate.
 *
 * Covered:
 *   1. a crashed child is reported as 'failed' by the default tm_await reasons,
 *      and its queued question is dropped;
 *   2. a replaced child cannot speak for the name (router identity guard);
 *   3. teammate→teammate mail is validated against the roster, bouncing to a
 *      live sender instead of stranding in a ghost mailbox;
 *   4. a failed spawn handshake leaves no record behind;
 *   5. a crashed name is reusable only after tm_remove, and the mailbox is
 *      released only at teardown, never at spawn.
 *
 * The mailbox lives at `unread-<name>.jsonl` in the session directory, which
 * outlives the process — so this file uses its OWN session id and dash-free
 * names that no other suite writes, and every mailbox assertion is checked
 * within the case that wrote it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { EventEmitter } from 'events';

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), brief: vi.fn(), isNeglectedMode: () => false }
}));
vi.mock('../../engine/chat-helpers.js', () => ({ stopSpinner: vi.fn() }));

const spawned: FakeChild[] = [];

vi.mock('../../utils/tsx-run.js', () => ({
  getProjectRoot: () => process.cwd(),
  spawnTsx: () => {
    const fake = new FakeChild();
    spawned.push(fake);
    return fake;
  }
}));

import { TeamManager } from '../../context/parent/team.js';
import * as MemoryStore from '../../context/memory-store.js';
import { setSessionContext, getSessionDir } from '../../config.js';
import { MailBox } from '../../context/shared/mail.js';
import { getQuestionCenter } from '../../loop/question-center.js';
import type { AgentContext } from '../../types.js';

/** Unique to this suite: no other test writes mailboxes under this id. */
const SESSION_ID = 'lifecycle-incarnation-suite';

/** Minimal ChildProcess stand-in: what TeamManager actually touches. */
class FakeChild extends EventEmitter {
  pid = 4242;
  connected = true;
  killed: string[] = [];
  sent: unknown[] = [];

  send(msg: unknown): boolean {
    this.sent.push(msg);
    // Answer the spawn handshake so createTeammate resolves, unless this fake
    // is built to stay silent (the timeout case).
    const spawnMsg = msg as { type?: string; name?: string };
    if (spawnMsg.type === 'spawn' && spawnMsg.name !== 'slowpoke') {
      const name = spawnMsg.name as string;
      setImmediate(() => this.emit('message', { type: 'teammate_ready', name }));
    }
    return true;
  }

  kill(signal?: string): boolean {
    this.killed.push(signal ?? 'SIGTERM');
    return true;
  }

  emitMessage(msg: Record<string, unknown>): void {
    this.emit('message', msg);
  }

  exit(code: number | null, signal: string | null = null): void {
    this.emit('exit', code, signal);
  }
}

let tempDir: string;
let sessionFile: string;
let brief: ReturnType<typeof vi.fn>;

/** Remove this suite's mailbox files so each case starts from empty. */
function clearMailboxes(): void {
  const dir = getSessionDir(SESSION_ID);
  for (const entry of fs.readdirSync(dir)) {
    if (entry.startsWith('unread-') || entry.startsWith('readmail-')) {
      fs.rmSync(path.join(dir, entry), { force: true });
    }
  }
}

/** Write the session file in the shape TeamManager/readSession expects. */
function writeSessionFile(): void {
  const startedAt = new Date().toISOString();
  fs.writeFileSync(
    sessionFile,
    JSON.stringify({
      id: SESSION_ID,
      started_at: startedAt,
      created_at: startedAt,
      work_dir: tempDir,
      teammates: [],
      child_triologues: []
    })
  );
}

function makeTeam(): TeamManager {
  const ctx = {
    core: { brief, getWorkDir: () => tempDir },
    mail: new MailBox('lead'),
    issue: {
      releaseIssuesOwnedBy: vi.fn(async () => undefined),
      createBlockage: vi.fn(),
      removeBlockage: vi.fn()
    }
  } as unknown as AgentContext;
  return new TeamManager(ctx, sessionFile);
}

describe('teammate lifecycle: incarnation-keyed identity', () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycc-lifecycle-'));
    sessionFile = path.join(tempDir, 'session.json');
    writeSessionFile();
    // MailBox resolves its directory from the global session context, and
    // never creates that directory itself (ensureDirs only runs on startup).
    setSessionContext(SESSION_ID);
    fs.mkdirSync(getSessionDir(SESSION_ID), { recursive: true });
    clearMailboxes();
    brief = vi.fn();
    spawned.length = 0;
    MemoryStore.clearAll();
    getQuestionCenter().clear();
  });

  afterEach(() => {
    MemoryStore.clearAll();
    getQuestionCenter().clear();
    clearMailboxes();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('reports a SIGKILLed child as failed (code null, signal present)', async () => {
    const team = makeTeam();
    await team.createTeammate('oomv', 'coder', 'run out of memory');
    const child = spawned[0];

    // The OS killed it: Node reports code=null and the cause in `signal`.
    child.exit(null, 'SIGKILL');

    expect(team.listTeammates()).toMatchObject([{ name: 'oomv', status: 'failed' }]);
    expect(await team.awaitTeammates({ timeoutMs: 50 })).toBe('failed');
  });

  it('reports a deliberate force-remove as shutdown, not a crash', async () => {
    const team = makeTeam();
    await team.createTeammate('retired', 'coder', 'be told to stop');
    const child = spawned[0];

    team.removeTeammate('retired', true);
    // The handle this manager holds is the tsx wrapper: a killed worker can
    // surface here as a null code or a signal. Neither is a crash when THIS
    // side asked for the kill. The memory row is already gone (removeTeammate
    // releases the name), so the status is observed through getTeammate, which
    // keeps reporting the entry's status while it remains in the status map.
    child.exit(null, 'SIGTERM');

    expect(team.getTeammate('retired')?.status ?? 'shutdown').toBe('shutdown');
  });

  it('tracks the deadline a teammate declares, in milliseconds', async () => {
    const team = makeTeam();
    await team.createTeammate('crasher', 'coder', 'do the work');

    // Nothing declared yet.
    expect(team.getTeammateEtaDeadline('crasher')).toBeUndefined();

    // The child sends ABSOLUTE seconds (`floor(now/1000) + eta`) while the
    // parent stores milliseconds. A 1000x slip between the two halves is
    // invisible to any test that mocks the accessor, so pin the conversion
    // against a literal absolute value.
    spawned[0].emitMessage({ type: 'eta_update', eta: 1_700_000_000, sender: 'crasher' });
    expect(team.getTeammateEtaDeadline('crasher')).toBe(1_700_000_000_000);

    // A later declaration replaces it — an extension is the normal case.
    spawned[0].emitMessage({ type: 'eta_update', eta: 1_700_000_600, sender: 'crasher' });
    expect(team.getTeammateEtaDeadline('crasher')).toBe(1_700_000_600_000);
  });

  it('releases declared deadlines when the team is dismissed', async () => {
    const team = makeTeam();
    await team.createTeammate('budgeter', 'coder', 'declare a budget');
    spawned[0].emitMessage({ type: 'eta_update', eta: 1_700_000_000, sender: 'budgeter' });
    expect(team.getTeammateEtaDeadline('budgeter')).toBe(1_700_000_000_000);

    team.dismissTeam(true);

    // The budget is an input to `tm_await`'s default bound, so a name that
    // comes back must not inherit its predecessor's declaration.
    expect(team.getTeammateEtaDeadline('budgeter')).toBeUndefined();
  });

  it('reports a crashed child as failed (not all done) and drops its queued question', async () => {
    const team = makeTeam();
    await team.createTeammate('crasher', 'coder', 'do the work');
    const child = spawned[0];

    child.emitMessage({ type: 'question', reqId: 11, query: 'proceed?', options: { onEsc: 'n' } });
    expect(getQuestionCenter().peekQuestions().map((q) => q.sender)).toContain('crasher');

    child.exit(1);

    // The crash is visible to callers as status 'failed'...
    expect(team.listTeammates()).toMatchObject([{ name: 'crasher', status: 'failed' }]);
    // ...and the default wait reasons surface it instead of 'all done'.
    expect(await team.awaitTeammates({ timeoutMs: 50 })).toBe('failed');
    // The dead child's question never reaches the user.
    expect(getQuestionCenter().peekQuestions()).toHaveLength(0);
  });

  it('ignores a replaced child so it cannot overwrite the live status', async () => {
    const team = makeTeam();
    await team.createTeammate('reborn', 'coder', 'first');
    const first = spawned[0];
    first.exit(0);
    team.removeTeammate('reborn', true);

    await team.createTeammate('reborn', 'coder', 'second');
    const second = spawned[1];

    // The old process speaks after its name was given to a new incarnation.
    first.emitMessage({ type: 'status', status: 'failed' });
    expect(team.listTeammates()).toMatchObject([{ name: 'reborn', status: 'working' }]);

    // A late exit from the old child must not retire the live one either.
    first.exit(1);
    expect(team.listTeammates()).toMatchObject([{ name: 'reborn', status: 'working' }]);
    expect(second.killed).toHaveLength(0);
  });

  it('bounces teammate mail to a ghost recipient back to the live sender', async () => {
    const team = makeTeam();
    await team.createTeammate('talker', 'coder', 'sender');
    const child = spawned[0];

    child.emitMessage({
      type: 'mail_forward',
      to: 'ghostname',
      from: 'talker',
      title: 'handoff',
      content: 'the plan'
    });

    // Nothing stranded in the ghost's mailbox...
    expect(new MailBox('ghostname').listMails()).toHaveLength(0);
    // ...and the sender learns about it.
    const bounce = new MailBox('talker').listMails();
    expect(bounce).toHaveLength(1);
    expect(bounce[0].title).toContain('ghostname');
  });

  it('delivers teammate mail to a live teammate', async () => {
    const team = makeTeam();
    await team.createTeammate('senderone', 'coder', 'sender');
    await team.createTeammate('receivertwo', 'coder', 'receiver');
    const sender = spawned[0];

    sender.emitMessage({
      type: 'mail_forward',
      to: 'receivertwo',
      from: 'senderone',
      title: 'handoff',
      content: 'the plan'
    });

    const delivered = new MailBox('receivertwo').listMails();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ from: 'senderone', title: 'handoff', content: 'the plan' });
  });

  it('rejects mail to a teammate that already crashed', async () => {
    const team = makeTeam();
    await team.createTeammate('aliveone', 'coder', 'sender');
    await team.createTeammate('crashone', 'coder', 'receiver');
    const alive = spawned[0];
    spawned[1].exit(1);

    alive.emitMessage({
      type: 'mail_forward',
      to: 'crashone',
      from: 'aliveone',
      title: 'handoff',
      content: 'the plan'
    });

    expect(new MailBox('crashone').listMails()).toHaveLength(0);
    expect(new MailBox('aliveone').listMails()).toHaveLength(1);
  });

  it('gives a crashed teammate name back only through tm_remove', async () => {
    const team = makeTeam();
    await team.createTeammate('reuser', 'coder', 'first');
    spawned[0].exit(1);

    // Still allocated: the crash does not free the name, but the error says how.
    const rejected = await team.createTeammate('reuser', 'coder', 'second');
    expect(rejected).toContain('failed');
    expect(rejected).toContain('tm_remove');

    team.removeTeammate('reuser', true);
    const accepted = await team.createTeammate('reuser', 'coder', 'second');
    expect(accepted).toContain("Spawned teammate 'reuser'");
  });

  it('releases the mailbox with the name, never with the new spawn', async () => {
    const team = makeTeam();
    await team.createTeammate('mailowner', 'coder', 'first');
    spawned[0].exit(1);

    // Mail that arrived after the crash belongs to that incarnation only.
    new MailBox('mailowner').appendMail('lead', 'stale', 'for the dead one');
    team.removeTeammate('mailowner', true);
    expect(new MailBox('mailowner').listMails()).toHaveLength(0);

    // Mail written between teardown and the next spawn survives: no spawn-time
    // truncate exists, so a fresh incarnation cannot swallow a live sender's mail.
    new MailBox('mailowner').appendMail('lead', 'after teardown', 'kept');
    await team.createTeammate('mailowner', 'coder', 'second');
    expect(new MailBox('mailowner').listMails()).toHaveLength(1);
  });

  it('leaves no record behind when the spawn handshake times out', async () => {
    vi.useFakeTimers();
    try {
      const team = makeTeam();
      const pending = team.createTeammate('slowpoke', 'coder', 'never ready');
      await vi.advanceTimersByTimeAsync(31000);
      const result = await pending;

      expect(result).toContain('failed to initialize');
      expect(team.listTeammates()).toHaveLength(0);
      expect(MemoryStore.getTeammate('slowpoke')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
