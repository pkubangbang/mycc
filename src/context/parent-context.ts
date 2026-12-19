/**
 * parent-context.ts - ParentContext for main/lead process
 */

import type { AgentContext, IpcHandlerRegistration, WikiModule, PeerModule, TodoItem } from '../types.js';
import { Core } from './parent/core.js';
import { Todo } from './shared/todo.js';
import { MailBox } from './shared/mail.js';
import { IssueManager } from './parent/issue.js';
import { BackgroundTasks } from './shared/bg.js';
import { TeamManager } from './parent/team.js';
import { WikiManager } from './parent/wiki.js';
import { PeerManager } from '../peer/peer.js';
import { setWireHooks, type WireHooks } from '../peer/wire-registry.js';
import { getFilesyncManager, FilesyncManager, setFilesyncManager } from '../peer/filesync/manager.js';
import { wirePort } from '../peer/filesync/wire-codec.js';
import { getFilesyncShareIds, isDebugFilesync } from '../config.js';
import { tryGetServeHub } from '../serve/serve-registry.js';
import { detectLanIpv4 } from '../serve/serve-utils.js';
import { agentIO } from '../loop/agent-io.js';
import { loader } from './shared/loader.js';
import { evaluateGrant } from './grant/index.js';
import { getSessionDir, getDaemonSkill, shouldDaemon } from '../config.js';
import { getSessionId } from '../session/index.js';
import * as path from 'path';
import type { CoreModule, TodoModule, MailModule, SkillModule, IssueModule, BgModule, TeamModule } from '../types.js';

// Re-export loader for convenience
export { loader };

/**
 * ParentContext - AgentContext for main/lead process
 * Implements AgentContext with getters for each module
 */
export class ParentContext implements AgentContext {
  private coreModule: Core;
  private todoModule: Todo;
  private mailModule: MailBox;
  private skillModule: SkillModule;
  private issueModule: IssueManager;
  private bgModule: BackgroundTasks;
  private teamModule: TeamManager;
  private wikiModule: WikiManager;
  private peerModule: PeerManager;
  /** Info-symmetry reminder todo refs, deduped by wire endpoint key
   *  (docs/peers/remote-peer-protocol.md §2 step 3): endpoint → {id, hash}. */
  private wireRemoteTodoIds: Map<string, { id: number; hash: string }>;
  /** share id → pinned share todo (filesync populator). */
  private filesyncTodoIds: Map<string, { id: number; hash: string }>;

  constructor(sessionFilePath: string) {
    this.coreModule = new Core(); // Uses process.cwd() by default
    this.skillModule = loader;
    this.todoModule = new Todo();
    this.mailModule = new MailBox('lead');
    this.issueModule = new IssueManager();
    this.bgModule = new BackgroundTasks(this.coreModule);
    // Pass 'this' to TeamManager - context is used lazily so this is safe
    this.teamModule = new TeamManager(this, sessionFilePath);
    this.wikiModule = new WikiManager(this.coreModule);
    // Peer discovery: wire sessionId, workDir, and absolute mailbox path.
    // The mailbox path is the absolute form of unread-lead.jsonl so remote
    // instances can append cross-instance mail directly (see D5 in the plan).
    const peerSessionId = getSessionId(sessionFilePath);
    const peerWorkDir = process.cwd();
    const peerMailboxPath = path.resolve(getSessionDir(peerSessionId), 'unread-lead.jsonl');
    this.peerModule = new PeerManager(peerSessionId, peerWorkDir, peerMailboxPath, getDaemonSkill(), shouldDaemon());
    // Failed mailbox sends must say why (dead peer / no mailbox / append error)
    // instead of returning a bare false — same channel the wire plane uses.
    this.peerModule.setVerboseLogger((tool, message) => {
      try {
        agentIO.verbose(tool, message);
      } catch {
        /* ignore */
      }
    });
    // Remote peer wire hooks (docs/peers/remote-peer-protocol.md §2 step 3, G3):
    // the wire plane (acceptor in src/serve/peer-wire.ts + dialer in
    // src/peer/wire-client.ts + registry in src/peer/wire-registry.ts)
    // reaches BACK into the agent context ONLY through this injected
    // interface — src/serve never imports ctx, and src/peer stays
    // module-level (no context imports), which keeps the import graph acyclic.
    this.wireRemoteTodoIds = new Map();
    this.filesyncTodoIds = new Map();
    const wireHooks: WireHooks = {
      getSessionId: () => peerSessionId,
      getWorkDir: () => peerWorkDir,
      getDaemon: () => shouldDaemon(),
      getRole: () => getDaemonSkill(),
      // Bound filesync shares for announce.shares membership gossip. The
      // manager is the source of truth (setFilesyncManager at boot); falls
      // back to the configured share ids when the manager is not yet up.
      getShares: () => {
        try {
          return getFilesyncManager()?.shares() ?? getFilesyncShareIds();
        } catch {
          return [];
        }
      },
      // filesync dispatch target (R5, architect review): the wire-codec
      // dispatch helpers (trySyncDispatch/trySyncDataDispatch/handlePeerShares)
      // call into the engine through this. Lazy closure — resolves the
      // manager at call time (the getShares precedent), so boot order never
      // matters and the wire site never names manager methods.
      getSyncDispatchTarget: () => {
        try {
          return getFilesyncManager();
        } catch {
          return null;
        }
      },
      // Our serving endpoint for the announce frame: the webui's bound
      // host (LAN IP when bound to all interfaces) + port; null when the
      // serve stack is down (a NAT'd/non-serving instance announces no
      // endpoint and gets keyed "sid:<sid>" on the remote side).
      getServingEndpoint: () => {
        const hub = tryGetServeHub();
        if (!hub?.isRunning()) return null;
        const host = hub.getHost();
        const displayHost = host && host !== '0.0.0.0' ? host : (detectLanIpv4() ?? 'localhost');
        return `${displayHost}:${hub.getPort()}`;
      },
      // Info-symmetry reminder (plan §2 step 3, steering round-3): a pinned
      // todo per remote PAIR, deduped by endpoint. recordAnnounce fires
      // done=false (establishment — refreshes instead of duplicating);
      // teardownPair fires done=true (annotated "re-run peer_connect", so
      // the hint stays visible in /todos without nagging). `reconnecting`
      // (row peer-004) is the state in between: the socket dropped and the
      // dialer is retrying, so the pinned banner must stop claiming the peer
      // is wired — it is the one piece of context that survives every
      // compaction, so a stale "connected" is the most misleading line the
      // agent can carry. Never throws — the reminder is best-effort and must
      // not break the wire.
      recordRemotePeerTodo: ({ sid, endpoint, done, reconnecting }) => {
        try {
          const openName = `remote peer ${sid} at ${endpoint} — wire, mail_to("${sid}/lead")`;
          const doneName = `remote peer ${sid} at ${endpoint} — wire disconnected (re-run peer_connect to reconnect)`;
          const reconnectingName = `remote peer ${sid} at ${endpoint} — wire DOWN, reconnecting (mail_to will fail until it returns)`;
          const existing = this.wireRemoteTodoIds.get(endpoint);
          if (reconnecting) {
            if (!existing) return;
            const updated = this.todoModule.updateTodo(
              existing.id,
              existing.hash,
              reconnectingName,
              false,
              'wire dropped — retrying'
            );
            if (updated) this.wireRemoteTodoIds.set(endpoint, { id: updated.id, hash: updated.hash });
            return;
          }
          if (done) {
            if (!existing) return;
            const updated = this.todoModule.updateTodo(existing.id, existing.hash, doneName, true, 'terminal close');
            if (updated) this.wireRemoteTodoIds.set(endpoint, { id: updated.id, hash: updated.hash });
            return;
          }
          if (existing) {
            const refreshed = this.todoModule.updateTodo(
              existing.id,
              existing.hash,
              openName,
              false,
              'cross-machine peer wire — pinned reminder'
            );
            if (refreshed) {
              this.wireRemoteTodoIds.set(endpoint, { id: refreshed.id, hash: refreshed.hash });
              return;
            }
            // Stale hash (todo was cleared externally) — fall through and
            // create a fresh one.
          }
          const created = this.todoModule.createTodo(openName, 'cross-machine peer wire — pinned reminder');
          const pinned = this.todoModule.pinTodo(created.id, created.hash, true);
          const item = pinned ?? created;
          this.wireRemoteTodoIds.set(endpoint, { id: item.id, hash: item.hash });
        } catch {
          /* best-effort — never break the wire */
        }
      },
      // Single mailbox writer (plan §5): inbound wire mail appends via
      // MailBox.appendMail — never a hand-rolled writer. The existing 1s
      // awaitTeammates poll rouses AWAIT → COLLECT; zero agent-loop changes.
      appendLocalMail: (from, title, content) => {
        try {
          this.mailModule.appendMail(from, title, content);
        } catch {
          /* never break the wire */
        }
      },
      // Verbose-only logging (agentIO is process-global, no ctx needed).
      verbose: (tool, message, data) => {
        try {
          agentIO.verbose(tool, message, data);
        } catch {
          /* ignore */
        }
      },
      // A refused upgrade caused by a WIRE-TOKEN mismatch is an operator
      // misconfiguration, so it must be visible from the ACCEPTING side too
      // (row peer-004: the acceptor reports its own refusal, not just the dialer).
      // acceptor's only trace was a verbose line). The dialer sees the 401;
      // this line tells the operator which end refused and why.
      briefPeerWireRefusal: (reason) => {
        try {
          agentIO.brief(
            'warn',
            'peer',
            `Refused a peer wire upgrade: ${reason}. ` +
              'MYCC_WIRE_TOKEN must be identical on both instances (or unset on both to run the wire open).'
          );
        } catch {
          /* ignore */
        }
      }
    };
    setWireHooks(wireHooks);

    // filesync boot registration (filesync.md §1): create the share manager
    // and bind every configured share (--share flags / MYCC_SHARES). The
    // PeerPort routes through the wire registry — pairwise, no relay. The
    // manager is a module singleton the wire-plane dispatch (wire-client /
    // peer-wire) reaches via getFilesyncManager().
    // The host's PeerPort (engine message → wire frame) lives in wire-codec.
    const filesyncMgr = new FilesyncManager(
      {
        appendLocalMail: (from, title, content) => {
          try {
            this.mailModule.appendMail(from, title, content);
          } catch {
            /* best-effort */
          }
        },
        verbose: (tool, message) => {
          try {
            agentIO.verbose(tool, message);
          } catch {
            /* ignore */
          }
        },
        getSelfSid: () => peerSessionId,
        getWorkDir: () => peerWorkDir,
        debugFilesync: () => isDebugFilesync(),
        // POPULATOR: a bound share must be VISIBLE to the LLM. Without this the
        // engine syncs a folder the model has never been told about, so a file
        // that lands there is never read. The pinned todo states the folder and
        // how files arrive; it is never auto-cleared (pinned) so it survives
        // auto-compact, and `--unbind` closes it.
        pinShareTodo: (share, rootDir) => {
          const name =
            `filesync share ${share} — syncs with wired peers. Root: ${rootDir}. ` +
            'Files from partners land here; check it when told of a change.';
          // IDENTITY LIVES IN THE NOTE, never in the name. The name is the text
          // the model reads, and `todo_update` may rewrite it (or mark the row
          // done) — both change the hash. Matching on the name alone lost the row
          // on a rename and rebuilt a duplicate pinned ghost that survived every
          // clear and kept `shouldNudgeTodos` true forever. So:
          //   1. the cached share → {id, hash} handle (this map IS the identity,
          //      refreshed on every successful touch, so a rename cannot lose it);
          //   2. otherwise the row is found by the mark embedded in its NOTE
          //      (a name-only edit preserves the note) or by the name prefix
          //      (a cold start where the map is empty);
          //   3. only a genuinely missing row is created.
          const mark = `filesync-share:${share}:`;
          const note = `filesync — pinned share reminder (${mark})`;
          const belongsHere = (item: { name: string; note?: string }): boolean =>
            item.name.includes(`filesync share ${share} —`) || (item.note ?? '').includes(mark);
          const remember = (item: { id: number; hash: string }): void => {
            this.filesyncTodoIds.set(share, { id: item.id, hash: item.hash });
          };
          // Re-assert a PIN on a row we merely found: an unpin leaves the hash
          // unchanged, so an update alone would return a row that stays un-pinned.
          const reassertPin = (item: TodoItem): TodoItem => {
            if (item.pinned) return item;
            return this.todoModule.pinTodo(item.id, item.hash, true) ?? item;
          };
          const existing = this.filesyncTodoIds.get(share);
          try {
            if (existing) {
              // TIER 1 — BY ID, NEVER BY HASH, BUT ONLY IF THE ID STILL BELONGS
              // TO THIS SHARE. The agent's own `todo_update` rewrites the row's
              // hash (a rename or a note edit changes `name|done|note`) and does
              // not tell this map, so the cached hash goes stale the moment the
              // model touches the reminder — the ROW, however, keeps its id, so
              // the id is what resolves it and the hash is re-read just to pass
              // the integrity gate. `clear()` keeps `nextId` monotonic
              // (shared/todo.ts), so an id is never reissued: adoption cannot hit
              // an unrelated row. A rename that also drops the note erases every
              // other mark, which is why the id — not the marks — must carry it.
              const byId = this.todoModule.getItems().find((i) => i.id === existing.id);
              if (byId && (byId.pinned || belongsHere(byId))) {
                const refreshed = this.todoModule.updateTodo(byId.id, byId.hash, name, false, note);
                if (refreshed) return remember(reassertPin(refreshed));
              }
            }
            // TIER 2 — the row survives a lost map entry but its note was
            // rewritten too; the name prefix or the note mark identifies it.
            const found = this.todoModule.getItems().find(belongsHere);
            if (found) {
              const refreshed = this.todoModule.updateTodo(found.id, found.hash, name, false, note);
              return remember(reassertPin(refreshed ?? found));
            }
            const created = this.todoModule.createTodo(name, note);
            const pinned = this.todoModule.pinTodo(created.id, created.hash, true);
            return remember(pinned ?? created);
          } catch {
            /* best-effort */
          }
        },
        unpinShareTodo: (share) => {
          const existing = this.filesyncTodoIds.get(share);
          if (!existing) return;
          try {
            // SAME IDENTITY RULE AS THE RE-ASSERT: the cached hash is a snapshot
            // that the agent's own `todo_update` invalidates, so it must not
            // decide WHICH row to close. Read the row's current hash at the
            // cached id — but only if that id still belongs to this share, since
            // `clear()` recycles ids. A row that no longer belongs here is left
            // untouched (closing the agent's unrelated todo would be worse than
            // a stale reminder). `i.pinned` counts as proof of ownership — the
            // SAME rule tier 1 uses — because a rename that omits the note erases
            // both marks, and a `/share --unbind` reaches this ladder without
            // waiting for the next COLLECT resync to rewrite them back.
            //
            // UNPIN FIRST, then close: a pinned row survives the "done" drop
            // rule, so marking it done while still pinned left `[x] [pinned] …
            // — unbound` in the list forever — and `shouldNudgeTodos` counts any
            // pinned row, so every COLLECT kept nudging the model toward a
            // folder that no longer syncs.
            const markOf = `filesync-share:${share}:`;
            const cur = this.todoModule
              .getItems()
              .find(
                (i) =>
                  i.id === existing.id &&
                  (i.pinned || i.name.includes(`filesync share ${share} —`) || (i.note ?? '').includes(markOf))
              );
            if (cur) {
              const unpinned = this.todoModule.pinTodo(cur.id, cur.hash, false);
              const handle = unpinned ?? cur;
              this.todoModule.updateTodo(handle.id, handle.hash, `filesync share ${share} — unbound`, true, 'unbind');
            }
          } catch {
            /* best-effort */
          }
          this.filesyncTodoIds.delete(share);
        },
        // The only sync traffic that reaches the chat: one note per burst, and
        // it NAMES the changed files (a bare "something changed" forces the
        // agent to list and diff the whole folder to find out what).
        notifyShareChange: (share, rootDir, changes) => {
          try {
            this.mailModule.appendMail(
              'filesync',
              `[Note] you have new file(s) in filesync share "${share}" — check ${rootDir}`,
              `${changes.length} change(s) synced in share "${share}":\n${changes.map((c) => `  ${c}`).join('\n')}` +
                `\n\nRead them under ${rootDir}. Files you add there sync to peers; ` +
                'deleting one deletes it for them too.'
            );
          } catch {
            /* best-effort */
          }
        }
      },
      wirePort
    );
    setFilesyncManager(filesyncMgr);

    // A share that fails to bind must SAY SO: the old code had no catch at all
    // here, so a throw escaped the boot sequence (or, once swallowed, left the
    // manager with no engines — `--share` looked accepted while nothing
    // synced). Per-share catch + an always-visible summary line.
    for (const share of getFilesyncShareIds()) {
      try {
        filesyncMgr.bind(share);
      } catch (err) {
        agentIO.verbose('filesync', `could not bind share ${share}: ${String(err)}`);
      }
    }
    const configured = getFilesyncShareIds();
    const unbound = configured.filter((s) => !filesyncMgr.shares().includes(s));
    if (unbound.length) {
      agentIO.verbose(
        'filesync',
        `shares configured but NOT bound: ${unbound.join(', ')} — check the root/state paths`
      );
    }
  }

  // Getters for each module
  get core(): CoreModule {
    return this.coreModule;
  }
  get todo(): TodoModule {
    return this.todoModule;
  }
  get mail(): MailModule {
    return this.mailModule;
  }
  get skill(): SkillModule {
    return this.skillModule;
  }
  get issue(): IssueModule {
    return this.issueModule;
  }
  get bg(): BgModule {
    return this.bgModule;
  }
  get team(): TeamModule {
    return this.teamModule;
  }
  get wiki(): WikiModule {
    return this.wikiModule;
  }
  get peer(): PeerModule {
    return this.peerModule;
  }

  /**
   * Initialize IPC handlers for child process communication
   * Must be called after context is created
   */
  initializeIpcHandlers(): void {
    // Register all IPC handlers
    const handlers: IpcHandlerRegistration[] = buildIpcHandlers();

    for (const handler of handlers) {
      this.teamModule.registerHandler(handler);
    }

    // Listen for skill-reindex signals from the loader's file watcher
    // (relayed back by the Coordinator). The loader emits this generic IPC
    // signal when project-level skill files change — it carries NO wiki
    // reference, keeping the loader decoupled from the wiki module.
    // ParentContext (which owns the WikiManager) re-indexes skills to wiki
    // with orphan cleanup, so merges/deletes that the per-skill skill_load
    // re-index path can't sweep are caught. Multiple process.on('message')
    // listeners are fine — Node.js fans out to all; this listener only acts
    // on 'skill_reindex', agentIO's listener handles its own message types.
    process.on('message', (msg: { type: string }) => {
      if (msg.type === 'skill_reindex') {
        // The loader builds PURE-DATA SkillIndexEntry[] (no wiki reference);
        // we hand it to the WikiManager we own, which performs the wiki-DB
        // re-index with orphan cleanup under the reindex lock. This keeps the
        // loader decoupled from the wiki module — the loader emits a generic
        // IPC signal, and the wiki layer (ParentContext) owns the re-index.
        const entries = loader.buildAllSkillEntries();
        void this.wikiModule.indexSkills(entries).catch((err) => {
          this.coreModule.brief('warn', 'wiki', `Skill re-index failed: ${(err as Error).message}`);
        });
      }
    });
  }
}
/**
 * buildIpcHandlers - every IPC handler the LEAD process serves to its
 * teammates, as pure registrations over the `AgentContext` they are handed.
 *
 * It lives OUTSIDE `ParentContext` so the cross-process payload contracts
 * (e.g. `core_img_describe` replying `{ vision }`) can be exercised without
 * booting peer/filesync/wire state: a test takes the registration list and
 * binds its own fake context. `initializeIpcHandlers` registers this exact
 * list — there is no second copy to drift.
 */
export function buildIpcHandlers(): IpcHandlerRegistration[] {
  return [
    {
      messageType: 'db_issue_get',
      // Issue handlers
      module: 'issue',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { id } = payload as { id: number };
        const issue = await ctx.issue.getIssue(id);
        sendResponse('db_result', true, issue);
      }
    },
    {
      messageType: 'db_issue_list',
      module: 'issue',
      handler: async (_sender, _payload, ctx, sendResponse) => {
        const issues = await ctx.issue.listIssues();
        sendResponse('db_result', true, issues);
      }
    },
    {
      messageType: 'db_issue_create',
      module: 'issue',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const {
          title,
          content,
          blockedBy = []
        } = payload as {
          title: string;
          content: string;
          blockedBy?: number[];
        };
        const id = await ctx.issue.createIssue(title, content, blockedBy);
        sendResponse('db_result', true, { id });
      }
    },
    {
      messageType: 'db_issue_claim',
      module: 'issue',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { id, owner } = payload as { id: number; owner: string };
        const claimed = await ctx.issue.claimIssue(id, owner);
        sendResponse('db_result', true, { claimed });
      }
    },
    {
      messageType: 'db_issue_publish',
      module: 'issue',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { id } = payload as { id: number };
        const published = await ctx.issue.publishIssue(id);
        sendResponse('db_result', true, { published });
      }
    },
    {
      messageType: 'db_issue_close',
      module: 'issue',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { id, status, comment, poster } = payload as {
          id: number;
          status: 'completed' | 'failed' | 'abandoned';
          comment?: string;
          poster?: string;
        };
        await ctx.issue.closeIssue(id, status, comment, poster);
        sendResponse('db_result', true);
      }
    },
    {
      messageType: 'db_issue_comment',
      module: 'issue',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { id, comment, poster } = payload as { id: number; comment: string; poster?: string };
        await ctx.issue.addComment(id, comment, poster);
        sendResponse('db_result', true);
      }
    },
    {
      messageType: 'db_block_add',
      module: 'issue',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { blocker, blocked } = payload as { blocker: number; blocked: number };
        await ctx.issue.createBlockage(blocker, blocked);
        sendResponse('db_result', true);
      }
    },
    {
      messageType: 'db_block_remove',
      module: 'issue',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { blocker, blocked } = payload as { blocker: number; blocked: number };
        await ctx.issue.removeBlockage(blocker, blocked);
        sendResponse('db_result', true);
      }
    },
    {
      messageType: 'db_issue_clear_all',
      module: 'issue',
      handler: async (_sender, _payload, ctx, sendResponse) => {
        ctx.issue.clearAll();
        sendResponse('db_result', true);
      }
    },
    // Team handlers
    {
      messageType: 'team_print',
      module: 'team',
      handler: async (_sender, _payload, ctx, sendResponse) => {
        try {
          const result = ctx.team.printTeam();
          sendResponse('team_result', true, { message: result });
        } catch (err) {
          sendResponse('team_result', false, undefined, (err as Error).message);
        }
      }
    },
    // Wiki handlers
    {
      messageType: 'wiki_prepare',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { document } = payload as { document: Parameters<WikiModule['prepare']>[0] };
        const result = await ctx.wiki.prepare(document);
        sendResponse('wiki_result', true, result);
      }
    },
    {
      messageType: 'wiki_put',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { hash, document } = payload as { hash: string; document: Parameters<WikiModule['put']>[1] };
        const result = await ctx.wiki.put(hash, document);
        sendResponse('wiki_result', true, result);
      }
    },
    {
      messageType: 'wiki_get',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { query, options } = payload as { query: string; options?: Parameters<WikiModule['get']>[1] };
        const results = await ctx.wiki.get(query, options);
        sendResponse('wiki_result', true, results);
      }
    },
    {
      messageType: 'wiki_delete',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { hash } = payload as { hash: string };
        const result = await ctx.wiki.delete(hash);
        sendResponse('wiki_result', true, result);
      }
    },
    {
      messageType: 'wiki_get_by_domain',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { domain } = payload as { domain: string };
        const results = await ctx.wiki.getByDomain(domain);
        sendResponse('wiki_result', true, results);
      }
    },
    {
      messageType: 'wiki_batch_put',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { entries } = payload as {
          entries: Parameters<WikiModule['batchPut']>[0];
        };
        const results = await ctx.wiki.batchPut(entries);
        sendResponse('wiki_result', true, results);
      }
    },
    {
      messageType: 'wiki_wal_get',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { date } = payload as { date?: string };
        const entries = await ctx.wiki.getWAL(date);
        sendResponse('wiki_result', true, entries);
      }
    },
    {
      messageType: 'wiki_wal_append',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { entry } = payload as { entry: Parameters<WikiModule['appendWAL']>[0] };
        await ctx.wiki.appendWAL(entry);
        sendResponse('wiki_result', true);
      }
    },
    {
      messageType: 'wiki_rebuild',
      module: 'wiki',
      handler: async (_sender, _payload, ctx, sendResponse) => {
        const result = await ctx.wiki.rebuild();
        sendResponse('wiki_result', true, result);
      }
    },
    // Domain handlers
    {
      messageType: 'wiki_domains_list',
      module: 'wiki',
      handler: async (_sender, _payload, ctx, sendResponse) => {
        const domains = await ctx.wiki.listDomains();
        sendResponse('wiki_result', true, domains);
      }
    },
    {
      messageType: 'wiki_domain_get',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { name } = payload as { name: string };
        const domain = await ctx.wiki.getDomain(name);
        sendResponse('wiki_result', true, domain);
      }
    },
    {
      messageType: 'wiki_domain_register',
      module: 'wiki',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { name, description } = payload as { name: string; description?: string };
        await ctx.wiki.registerDomain(name, description);
        sendResponse('wiki_result', true);
      }
    },
    // Core handlers
    {
      messageType: 'core_img_describe',
      module: 'core',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { image, prompt, secondImage, aborted } = payload as {
          image: string;
          prompt?: string;
          secondImage?: string;
          aborted?: boolean;
        };
        try {
          // A child can request an abort by passing aborted:true (from its
          // imgDescribe signal). When set, create a pre-aborted signal so
          // the engine's retryChat rejects immediately via StreamAbortedError
          // rather than issuing a vision call that will be thrown away.
          const signal: AbortSignal | undefined = aborted ? AbortSignal.abort() : undefined;
          const result = await ctx.core.imgDescribe(image, prompt, signal, secondImage);
          // The vision result is an object (description, confidence,
          // disclaimer, annotations); it rides the IPC payload whole so the
          // child gets the same trust metadata the lead does.
          sendResponse('core_result', true, { vision: result });
        } catch (err) {
          sendResponse('core_result', false, undefined, (err as Error).message);
        }
      }
    },
    {
      messageType: 'core_read_picture_cached',
      module: 'core',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { imagePath, prompt, cacheToken, aborted } = payload as {
          imagePath: string;
          prompt?: string;
          cacheToken?: string;
          aborted?: boolean;
        };
        try {
          // A child can request an abort by passing aborted:true (from its
          // readPictureCached signal). Pre-abort the signal so the engine's
          // retryChat rejects via StreamAbortedError instead of issuing a
          // vision call that will be thrown away.
          const signal: AbortSignal | undefined = aborted ? AbortSignal.abort() : undefined;
          const result = await ctx.core.readPictureCached(imagePath, prompt, cacheToken, signal);
          sendResponse('core_result', true, result);
        } catch (err) {
          sendResponse('core_result', false, undefined, (err as Error).message);
        }
      }
    },
    // Grant handler
    {
      messageType: 'grant_request',
      module: 'grant',
      handler: async (sender, payload, ctx, sendResponse) => {
        const { tool, path, command, intent } = payload as {
          tool: 'write_file' | 'edit_file' | 'bash';
          path?: string;
          command?: string;
          intent?: string;
        };
        // Cast to Core to access getMode() (implementation-only method)
        const core = ctx.core as Core;
        const result = await evaluateGrant(sender, { tool, path, command, intent }, core);
        // A child's refusal must reach the SAME denial ring the lead's path
        // uses (Core.requestGrant), or a teammate's block never appears in
        // the hint round's "Recent Permission Blocks".
        if (!result.approved) {
          core.recordChildDenial(sender, tool, { path, command, intent }, result.reason);
        }
        sendResponse('grant_result', true, result);
      }
    },
    // External path access handler (for read/write/edit outside workspace)
    {
      messageType: 'external_path_access',
      module: 'grant',
      handler: async (_sender, payload, ctx, sendResponse) => {
        const { tool, requestedPath } = payload as {
          tool: 'read_file' | 'write_file' | 'edit_file';
          requestedPath: string;
        };
        // Cast to Core to access requestExternalPathAccess
        const core = ctx.core as Core;
        const result = await core.requestExternalPathAccess(tool, requestedPath);
        sendResponse('grant_result', true, result);
      }
    }
  ];
}
