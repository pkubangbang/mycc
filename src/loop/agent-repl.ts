/**
 * agent-repl.ts - Main entry point for the coding agent
 */

import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import { getChatModel } from '../engine/chat-provider.js';
import { classifyError } from '../engine/chat-helpers.js';
import { ParentContext } from '../context/parent-context.js';
import { getSessionId, markHeadlessSession } from '../session/index.js';
import { slashRegistry, bindClearDisplayedHistory } from '../slashes/index.js';
import {
  getTokenThreshold,
  shouldServe,
  getServePort,
  getServeHost,
  shouldAuto,
  shouldDaemon,
  getAutoflyThresholdArg,
  getDiscoveryDir,
  isPlainOutput,
  getAllowAutoCommitBranches,
  shouldSkipHealthCheck
} from '../config.js';
import { Triologue } from './triologue.js';
import { JsonlTranscriptWriter, asAppendablePiece, lastSeqInFile } from './triologue/transcript.js';
import { agentIO } from './agent-io.js';
import type { HintRoundPayload } from './loop-events.js';
import { formatHintVerdict } from './hint-round.js';
import { autoState } from './auto-state.js';
import { runHealthCheck, displayStartupBanner } from './startup.js';
import { loader } from '../context/shared/loader.js';
import { getLayerBaseDir } from '../utils/skill-path-resolver.js';
import { initializeSession } from '../session/index.js';
import { Sequence } from '../hook/sequence.js';
import { HookExecutor } from '../hook/hook-executor.js';
import { Core } from '../context/parent/core.js';
import { AgentStateMachine } from './state-machine.js';
import { RequestEmbeddingTracker } from './request-embedding.js';
import type { StateHandler } from './state-machine.js';
import { UserInputProvider } from './input-provider.js';
import { WebInputProvider } from '../serve/web-input-provider.js';
import { tryGetServeHub, onServeHubReady } from '../serve/serve-registry.js';
import { loopEvents } from './loop-events.js';
import type { StateTransitionPayload } from './loop-events.js';
import { LEAD_SCOPE } from '../types.js';
import { activateServe } from '../serve/activate.js';
import { handlePrompt } from './states/prompt.js';
import { setInitialQuery } from './await-park.js';
import { handleSlash } from './states/slash.js';
import { handleCollect, reconcileServeStateAfterClear } from './states/collect.js';
import { handleLlm } from './states/llm.js';
import { handleHook } from './states/hook.js';
import { handleTool } from './states/tool.js';
import { handleStop } from './states/stop.js';
import { handleWait } from './states/await.js';
import { clearWrapUp } from './wrap-up-state.js';
import { beginFreshSession } from './states/collect-skill.js';
import pkg from '../../package.json';
import { loadProjectMindmap } from './mindmap-loader.js';
import { registerSignalHandlers } from './signal-handlers.js';
import { initDaemonMode } from './daemon-init.js';
import { ServeDetachedExitError } from '../serve/serve-errors.js';
import { initHookSystem, buildHookInfoMessages } from './hook-bootstrap.js';
import {
  buildPlatformCalendarMessages,
  buildNodeModulesReminderMessages,
  buildWikiDomainsMessages,
  buildCollaborationMessages,
  buildToolAlternativesMessages,
  buildSkillJargonMessages,
  buildProjectDocMessages,
  buildMindmapIndexMessages
} from './populators/index.js';
import { loadDomains } from '../context/parent/wiki-utils.js';
import { wireServeCallbacks } from './serve-wiring.js';

const version = pkg.version;

export async function main(): Promise<void> {
  // Guard: Must run under Coordinator (normal mode requires IPC channel).
  // Daemon mode is an exception: on Windows the Lead is spawned by a native
  // Go wrapper (mycc-daemon.exe) that uses CreateProcessW without an IPC
  // channel, so process.send is undefined. On Unix the daemon Lead still
  // gets an IPC channel via spawnTsx, but we relax the guard uniformly for
  // daemon mode so the same code path works on both platforms.
  if (!process.send && !shouldDaemon()) {
    console.error(chalk.red('Error: Lead process must be started via Coordinator (mycc command)'));
    console.error(chalk.gray('Run: mycc'));
    process.exit(1);
  }

  // Force colors when output is decorated. The Lead's stdout is a pipe (the
  // Coordinator mirrors it), so chalk's own TTY detection would otherwise
  // report level 0 and strip colour even on a real terminal. But when the
  // Coordinator has determined the output is plain — stdout piped/redirected
  // at the top level, or --debug-ansi — leave chalk at 0 so no escape codes
  // reach the captured stream.
  chalk.level = isPlainOutput() ? 0 : 1;

  // Get token threshold once (env value, doesn't change during execution)
  const tokenThreshold = getTokenThreshold();

  // Initialize AgentIO early (needed for ask() during health check and session restoration)
  agentIO.initMain();

  // Health check: validate provider connectivity and model availability.
  // Returns model info for the banner (null when skipped). Exits the process
  // if the user declines to retry a failed check.
  const modelInfo = await runHealthCheck();

  // Display startup info banner (version, model, host, provider, threshold).
  displayStartupBanner(version, modelInfo);

  // Initialize session (restore or create new)
  const sessionInit = await initializeSession();
  const { sessionFilePath, triologuePath, restoredPair, initialQuery, sourceSessionId } = sessionInit;

  // Wire the durable transcript path into ServeHub so the /history endpoint
  // can read the on-disk triologue JSONL (survives serve stop/restart and
  // page closes) instead of the ephemeral in-memory messageLog.
  //
  // LAZY: register through onServeHubReady(), NOT tryGetServeHub()?.…. At this
  // point in boot the serve layer has NOT been loaded: in a plain terminal run
  // it may never load, and in --serve mode it is loaded only later (activateServe
  // runs near the end of main()). A `tryGetServeHub()?.(...)` here resolves to
  // null and SILENTLY DROPS the registration — so /history would fall back to the
  // ephemeral messageLog and lose durable history on every refresh. onServeHubReady
  // runs the callback immediately when the hub already exists and otherwise queues
  // it until registerServeHubFactory() drains the queue, so the path is wired no
  // matter when (or whether) serve activates.
  onServeHubReady((hub) => {
    hub.setTranscriptPath(triologuePath);
    // Bind the RECORD STREAM: the hub renders live chat rows from this
    // writer's display observer, so the socket and /history are two
    // projections of the same records. Registered alongside the path for the
    // same lazy-loading reason (see the comment above).
    hub.setDisplayWriter(transcriptWriter);
    // Cards are CREATED by the hub (not observed from the writer), so it needs
    // its own door into the same journal: a pending card must survive a reload
    // or the agent blocks on a question the browser can no longer show.
    hub.setCardJournal((card) =>
      transcriptWriter.note({
        level: 'info',
        tool: 'card',
        // `text` is the row's plain body — also what a reader that does not
        // understand `card` still sees, so it must be the human question, not a
        // JSON dump. A pathscope card's `query` is already the request sentence
        // (agent-io narrows it before the broadcast, so a row reader and the
        // browser agree); the terminal-only y/yy/n legend never lived here.
        text: card.query,
        at: new Date().toISOString(),
        card
      })
    );
  });

  // Pass initial query to prompt handler
  setInitialQuery(initialQuery);

  // Display session info (Session/WorkDir/Commands lines, aligned with the
  // startup banner's label width — see startup.displayStartupBanner).
  const labelWidth = 12;
  const alignLabel = (label: string) => label.padEnd(labelWidth);

  const sessionId = getSessionId(sessionFilePath);
  // When this session was branched from a sealed source (--from / /fork), show
  // the lineage so the user understands "Session: <new> (forked from <old>)"
  // — the source's files are read-only; this instance writes only to its own
  // new files. For a genuinely fresh session, sourceSessionId is null and we
  // show just the id.
  const sessionLabel = sourceSessionId
    ? `${sessionId.slice(0, 7)} (forked from ${sourceSessionId.slice(0, 7)})`
    : sessionId.slice(0, 7);
  console.log(chalk.gray(`${alignLabel('Session:')}${sessionLabel}`));

  console.log(chalk.redBright(`${alignLabel('WorkDir:')}${process.cwd()}`));

  const commands = slashRegistry
    .list()
    .map((c) => `/${c}`)
    .join(', ');
  console.log(chalk.gray(`${alignLabel('Commands:')}${commands}, /exit`));
  console.log();

  // Load tools/skills
  await loader.loadAll();
  loader.watchDirectories();

  // Create context
  const ctx = new ParentContext(sessionFilePath);
  ctx.initializeIpcHandlers();

  // Seed the LIVE auto-commit allow-list from the launch flag
  // (`--allow-auto-commit` / MYCC_ALLOW_AUTO_COMMIT). One-shot: /auto-commit
  // edits the seeded copy for the rest of the session, and /reload respawns
  // this process with the original argv so a fresh seed restores the original
  // value rather than the edited one.
  autoState.seedAutoCommitBranches(getAllowAutoCommitBranches());

  // Auto-grant read access to skill directories so the LLM can read
  // skill asset files (cheat sheets, scripts, etc.) without permission prompts.
  // Project skills (.mycc/skills/) are already inside the workspace — no grant needed.
  ctx.core.addExternalAutoGrant(getLayerBaseDir('built-in'));
  ctx.core.addExternalAutoGrant(getLayerBaseDir('user'));

  // Auto-grant read+write access to the peer-discovery directory
  // (~/.mycc-store/discovery) so every mycc instance can freely read and
  // write identity.json, heartbeats, and channel files to coordinate
  // cross-instance discovery and messaging — no per-access user prompts.
  // Teammates (child processes) inherit this via the IPC external_path_access
  // handler, which checks the parent's session-scoped grants.
  ctx.core.addExternalAutoGrant(getDiscoveryDir(), true);

  // Start peer discovery protocol: register identity + begin heartbeat + channel poll
  ctx.peer.start();

  // Index all skills into wiki at startup. The loader builds PURE-DATA
  // SkillIndexEntry[] (no wiki reference); we hand it to ctx.wiki.indexSkills,
  // which owns the wiki-DB re-index + reindex lock. This keeps the loader
  // (skill-loading layer) decoupled from the wiki module (RAG layer).
  await ctx.wiki.indexSkills(loader.buildAllSkillEntries());

  // Load mindmap (mindmap.json + replay patches from mindmap-patch.jsonl).
  // loadProjectMindmap installs the mindmap on ctx.core; every consumer
  // (`recall`, the injected index, `/mindmap`) reads it back from the core, so
  // the return value has no reader here.
  const workDir = process.cwd();
  loadProjectMindmap(workDir, ctx.core);

  const requestEmbeddingTracker = new RequestEmbeddingTracker();

  // The JSONL transcript writer (shared with TriologueLite / teammate
  // workers): ONE fs.appendFileSync per appended message, never throws
  // (errors surface via the onError callback below so disk-full /
  // permission / invalid-path issues are observable, not silent).
  // Declared BEFORE the Triologue ctor so the onMessage closure below
  // references an initialized binding (declaration-order safety, and
  // mirrors teammate-worker.ts where the writer precedes the ctor too).
  const transcriptWriter = new JsonlTranscriptWriter(
    triologuePath,
    (writeErr) => {
      // Don't crash on transcript write failure, but make it observable
      // so disk-full / permission / invalid-path issues are not silently
      // lost — without this, every subsequent message is dropped from the
      // durable transcript with zero diagnostic.
      agentIO.verbose(
        'triologue',
        `Transcript write failed: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`
      );
      loopEvents.emit('triologue_event', {
        kind: 'transcript_write_error',
        detail: writeErr instanceof Error ? writeErr.message : String(writeErr)
      });
    },
    // Continue the sequence after whatever a RESTORED session already
    // journaled. Starting again at 1 would reuse identities the client already
    // rendered: `advanceCursor` could never move past them, so the cursor
    // would stop advancing and a live frame could be mistaken for one already
    // on screen. (A fresh session's file is empty → lastSeqInFile returns 0.)
    lastSeqInFile(triologuePath) + 1
  );

  const triologue = new Triologue({
    tokenThreshold,
    // The subconscious mindmap maintainer (mindmap-maintainer.ts) reads these
    // three only when a title-anchor archive installs: the loaded tree it
    // maintains, the SAME tool schema the main loop sends (so its fork is a
    // prompt-cache hit), and the project dir holding .mycc/mindmap-patch.jsonl.
    getMindmap: () => ctx.core.getMindmap(),
    getTools: () => (agentIO.isNeglectedMode() ? [] : loader.getToolsForScope(LEAD_SCOPE)),
    // Read the LIVE project dir, not the boot-time const: recall, the `/mindmap`
    // slash commands and the teammate worker all ask ctx.core, and a patch
    // appended to the old directory would never be replayed by the reader.
    getWorkDir: () => ctx.core.getWorkDir(),
    onMessage: (msg, _getTriologue) => {
      // Per-piece contract (the {A, AB} fix): append EXACTLY ONE flat line
      // per appended message via the shared JsonlTranscriptWriter — the
      // piece arrives pre-stamped with kind/user_origin; the writer
      // adds the timestamp at write time. No seek, no truncate, no read,
      // no snapshot of the grown prefix (a merely-mutating call emits a
      // 'merge' piece instead — one line, not a full resend).
      // This lead-side writer never needs history (one piece at a time),
      // so getTriologue stays unused here; the parameter is kept to match
      // the contract (prefix-underscored).
      transcriptWriter.append(asAppendablePiece(msg));
    }
  });

  // Wire the DISPLAY-NOTE journal: every line agentIO.brief prints is recorded
  // as a role-less `kind:'note'` record in this same transcript, so /history can
  // replay what the terminal showed.
  //
  // Registered HERE (not in the serve layer) because a note must be journaled
  // even when the WebUI never runs — a terminal-only session that later starts
  // /serve must not lose everything printed before it. The writer stays the
  // single append door; agent-io only sees a sink callback.
  agentIO.setDisplayNoteSink((note) => transcriptWriter.note(note));

  // Wire the user-input journal provider: the transcript is the single source
  // of truth for WebUI user bubbles, so a genuine user submission (a prompt
  // query, or a steering note typed while the agent runs) is journaled by the
  // triologue itself as a 'user'|'steer' record. The hub reaches the writer
  // ONLY through this callback — JsonlTranscriptWriter stays the single
  // writer of the transcript file.
  //
  // LAZY: registered through onServeHubReady() AFTER `triologue` is constructed
  // (the closure captures it), and still before any serve activation (activateServe
  // runs later in main()). Like the transcript path above, a bare
  // tryGetServeHub()?.setUserJournalProvider(...) here would resolve to null on
  // every boot path and silently drop the provider — leaving WebUI user bubbles
  // un-journaled and vanishing on refresh. onServeHubReady registers immediately
  // if the hub exists and otherwise queues until it materializes.
  onServeHubReady((hub) => hub.setUserJournalProvider((text, source) => triologue.submitUser(text, source)));

  // Restore session if available
  // ── THE /clear BOUNDARY, live side ──
  //
  // `Triologue.clear()` journals a `{kind:'clear'}` marker, but the writer
  // deliberately does NOT forward boundary records to its display observer
  // (they are journal marks, not chat rows — pinned by
  // display-record-seam.test.ts). So ServeHub can never LEARN about a clear
  // by sniffing the record stream: the clear is signalled DIRECTLY, from the
  // one place the user asks for it.
  //
  // A LET (not a const) assigned through onServeHubReady: this runs during boot,
  // before the serve layer is loaded, so the real hub method can only be bound
  // once the hub exists. Until then it is a no-op — a terminal-only session has
  // no browser log to clear.
  let clearDisplayedHistory: () => void = () => {};
  onServeHubReady((hub) => {
    clearDisplayedHistory = () => hub.clearDisplayedHistory();
  });

  if (restoredPair !== null) {
    triologue.loadRestoration(restoredPair);
  }

  // ── THE /clear DISPLAY STEP: bound once, called by every clear ──
  //
  // Two entry points run a clear and BOTH must agree with an OPEN page:
  // the terminal's double-Ctrl+L (the routine below) and the WebUI's
  // 魔法查询 `/clear`, which is a synthesized `/clear` prompt that PROMPT routes
  // to SLASH → `src/slashes/clear.ts`. The slash handler cannot reach the serve
  // layer, so the loop binds this hook and hands it over through the slash
  // context; the handler calls it right after `triologue.clear()`, which keeps
  // ORDER LOAD-BEARING in one place: the `{kind:'clear'}` marker (what a RELOAD
  // honors) lands first, then the live `clear-history` broadcast (what the open
  // page honors).
  function clearConversation(): void {
    triologue.clear();
    // THE /clear BOUNDARY, browser side. The transcript marker above is what a
    // RELOAD honors (projectDisplayRecords cuts at the last one); this call is
    // what makes the OPEN page agree. It must run here — the display stream
    // cannot carry the news (the writer filters control kinds), so an unhooked
    // clear leaves the cleared conversation on screen until a manual refresh.
    clearDisplayedHistory();
    // fullClear() resets EVERYTHING including turn.events[] and totalTurns —
    // both entry points start a completely fresh session.
    sequence.fullClear();
    clearWrapUp();
    ctx.todo.clear();
    ctx.issue.clearAll();
    // Fresh-session primitive: reset the skill-discovery throttle AND
    // invalidate the stale TurnVars composite sources. double-Ctrl+L is an
    // in-process "start fresh" (no state transition), so the state-machine
    // turn-boundary guard never runs — resetting the suggester alone would
    // leave a stale `turn.lastUserQuery` that re-fires extraction on the very
    // next COLLECT against a conversation that was just cleared. `machine` is
    // a `const` declared later in this scope and assigned before any Ctrl+L
    // key event can reach this callback (the REPL loop is not running yet
    // during setup), so reading it here is safe. A no-op when no turn has
    // started (getTurn returns null).
    const turn = machine.getTurn();
    if (turn) beginFreshSession(turn);
    // Re-arm the serve-state watch: like /clear, this empties the triologue,
    // so the note describing the current WebUI state is gone. Without this the
    // transient `lastServeReported` cursor in COLLECT would stay `true` and the
    // fresh conversation would never re-learn whether a WebUI is running
    // (PR #28 review P3 F4 — this is the SECOND triologue-clearing path).
    reconcileServeStateAfterClear();
  }

  // ENTRY POINT 1 — the terminal. Double Ctrl+L. Behaviour is unchanged: it now
  // just calls the shared routine instead of inlining the body.
  agentIO.setDoubleCtrlLCallback(() => clearConversation());
  // … and the SLASH entry point (`/clear` typed at the prompt, or synthesized by
  // the WebUI's 魔法查询) receives the SAME display step through its context.
  onServeHubReady((hub) => bindClearDisplayedHistory(() => hub.clearDisplayedHistory()));

  // ── Register project-context populators ──
  // Each populator is a () => Message[] closure registered ONCE here. The
  // triologue calls rebuildProjectContext() (clear + re-invoke all populators)
  // at compact()/clear() boundaries, so dynamic context (README, mindmap
  // instruction, hook info) stays fresh without external rebuild calls and
  // without extra cache penalty (the conversation prefix already changes at
  // those boundaries). Registration order = projectContext order.

  // (1) Mindmap index — the top-level node titles of the compiled mindmap,
  //     injected as data instead of a "please call recall("/")" instruction.
  //     The builder is pure and presence-gated: an unloaded mindmap yields no
  //     message. The closure re-reads the mindmap at every compact/clear
  //     rebuild, so a mindmap recompiled mid-session surfaces at the boundary.
  triologue.registerProjectContextPopulator(() => buildMindmapIndexMessages(ctx.core.getMindmap()));
  // (2) NO-MINDMAP STEERING — self-disabling. It must consult the LIVE tree,
  //     not the startup flag: `/mindmap compile` installs a mindmap mid-session
  //     and the index populator above then starts listing nodes, so a
  //     start-flag gate would leave "search this memory first" and "do NOT use
  //     recall" standing side by side, rebuilt at every boundary.
  triologue.registerProjectContextPopulator(() => {
    if (ctx.core.getMindmap()) return [];
    // Only instruct a read_file(MYCC.md) when MYCC.md actually exists — a
    // productivity MYCC started in a dir with no MYCC.md would otherwise be
    // sent into a doomed read_file on every context rebuild.
    const myccPath = path.join(process.cwd(), 'MYCC.md');
    if (fs.existsSync(myccPath)) {
      return [
        {
          role: 'user',
          content:
            '[System] This session has no mindmap loaded. Please read MYCC.md to understand the project context and structure. Do not call recall unless the project context lists a mindmap index — without one it has nothing to offer. Use read_file tool to explore MYCC.md instead.'
        },
        {
          role: 'assistant',
          content:
            'Understood. I will read MYCC.md using read_file to understand the project. I will not use the recall tool while no mindmap index is in context.'
        }
      ];
    }
    return [
      {
        role: 'user',
        content:
          '[System] This session has no mindmap loaded. Do not call recall unless the project context lists a mindmap index. Rely on the README.md project context (if provided) and normal exploration (read_file, bash with rg, web_search, web_fetch) to understand the project.'
      },
      {
        role: 'assistant',
        content:
          'Understood. No mindmap index is in context, so I will not use the recall tool. I will rely on the README.md project context and normal exploration to understand the project.'
      }
    ];
  });

  // (2) README.md / AGENTS.md / AGENT.md — re-reads from disk on every rebuild
  //     so edits surface after the next compact/clear. Skips when too large or
  //     absent. All go through the same populator, in that order.
  //
  //     Why these files and not MYCC.md: MYCC.md and AGENTS.md look like
  //     they serve the same purpose, but they are loaded by completely
  //     different mechanisms with opposite size economics.
  //
  //       MYCC.md  → COMPILED. It is the source for the mindmap: summarised
  //                  into a navigable knowledge tree and retrieved on demand
  //                  via the recall tool. Only the fragment the agent asks for
  //                  enters context, so the file can be arbitrarily large —
  //                  size is not the constraint, retrievability is.
  //
  //       AGENTS.md → INJECTED VERBATIM. It goes into the prompt word for word
  //                  on every rebuild, so every line costs tokens in every
  //                  turn. It must stay short and hold only always-true house
  //                  rules. Oversize is SKIPPED, never truncated (see
  //                  buildProjectDocMessages), because half a rulebook is
  //                  worse than none. It is the SINGLE agent rulebook: the
  //                  toolchain invariants plus the output-behavior rules
  //                  ("how to speak") injected here instead of from a
  //                  hard-coded system-prompt section. Project-owned so a project can
  //                  retune the wording without editing src/, and so the
  //                  leading prompt-cache prefix stays byte-stable.
  //
  //     Rule of thumb: reference material that grows → MYCC.md. A one-page
  //     set of invariants the agent must never violate → AGENTS.md.
  triologue.registerProjectContextPopulator(() => buildProjectDocMessages({ fileName: 'README.md', log: agentIO }));
  triologue.registerProjectContextPopulator(() => buildProjectDocMessages({ fileName: 'AGENTS.md', log: agentIO }));

  // Initialize hook system (machine lifetime): load the ConditionRegistry,
  // report errors/warnings, wire IPC reload, sync pending skills, wire the
  // registry into the loader. Returns the registry for Sequence/HookExecutor.
  // (Legacy/pending hook info is no longer injected here — it is produced by
  // the buildHookInfoMessages populator registered below.)
  const conditions = await initHookSystem(ctx, loader, triologue);

  // (3) Platform + Calendar (live environment) — delivered as project-context
  //     messages so the system prompt stays byte-stable between compact/clear
  //     boundary (keeping the prompt-cache prefix hot) while still refreshing
  //     when the prefix changes anyway. Registered after README, before hooks.
  triologue.registerProjectContextPopulator(() => buildPlatformCalendarMessages());

  // (3b) node_modules reminder — detects node_modules/ in cwd and reminds the
  //      agent to exclude it from ls/search. Searching is a bash job (there is
  //      no grep tool), so the exclusion has to be spelled out per command.
  //      Re-checked at every rebuild boundary (compact/clear) so the
  //      prompt-cache prefix stays stable between rebuilds; a zero-message
  //      no-op when no node_modules/ exists (non-Node.js projects).
  triologue.registerProjectContextPopulator(() => buildNodeModulesReminderMessages());

  // (3b2) Tool alternatives — the toolset has NO grep tool, so this map names
  //       the replacement per need (rg via bash first, rg --files for paths,
  //       Select-String/grep bounded and node_modules-excluded, read_file for
  //       outside-workspace grants). Static content, so the prompt-cache
  //       prefix stays byte-stable between rebuilds.
  triologue.registerProjectContextPopulator(() => buildToolAlternativesMessages());

  // (3d) Live wiki domains — surfaces the actual registered domain names so the
  //      agent calls wiki_get with a real domain instead of inventing one. The
  //      list is read through loadDomains() at every rebuild (compact/clear)
  //      boundary, not on every LLM call, so the prompt-cache prefix stays
  //      stable between rebuilds; a zero-message no-op when no domain exists.
  triologue.registerProjectContextPopulator(() => buildWikiDomainsMessages(loadDomains()));

  // (3d2) Skill jargons — the words skills declare with a trailing `*`
  //       (`backlog*`), which carry a project-specific meaning. Published as
  //       a plain word list (no owning skill name, uncapped) so the agent
  //       searches the skills instead of guessing the word's sense. Read
  //       through loader.getSkillJargons() at each rebuild boundary, keeping
  //       the prompt-cache prefix stable; a zero-message no-op when no skill
  //       declares a jargon.
  triologue.registerProjectContextPopulator(() => buildSkillJargonMessages(loader.getSkillJargons()));

  // (3e) Collaboration mechanisms — LEAD-ONLY. Explains the four ways agents
  //      collaborate (teammate / peer / remote / compose) and names the
  //      governing skill for each, so the lead wires agents with the right
  //      mechanism instead of improvising. Static content (no disk/env read),
  //      so the prompt-cache prefix stays byte-stable between rebuilds.
  //      NOT registered in teammate-worker.ts: teammates cannot spawn or wire
  //      others (tm_create/broadcast/peer_connect/mycc-compose up are
  //      lead-only), so the map would be misleading noise in a teammate.
  triologue.registerProjectContextPopulator(() => buildCollaborationMessages());

  // (3c) Skill keywords are NO LONGER injected here as a project-context
  //      populator. The available skill-keyword list is now passed into the
  //      extractKeywords() LLM call (suggestSkill in collect.ts step 6)
  //      as a system-message input, so the LLM selects relevant keywords from
  //      the actual available list based on the X+Y+Z composite. This removed
  //      a dynamic-content injection that broke the prompt-cache prefix on
  //      every skill reload and consolidated skill discovery into one path.

  // (4) Hook info (pending + legacy) — registered AFTER initHookSystem so the
  //     closure can capture `conditions` and `loader`. Each rebuild re-queries
  //     the registry, so newly-compiled hooks drop out and newly-loaded legacy
  //     ones appear without a restart.
  triologue.registerProjectContextPopulator(() => buildHookInfoMessages(conditions, loader));

  // Initial build: populate projectContext from all registered populators.
  // (compact()/clear() will call rebuildProjectContext() internally thereafter.)
  triologue.rebuildProjectContext();

  const core = ctx.core as Core;
  const sequence = new Sequence(triologue, () => core.getMode());
  const hookExecutor = new HookExecutor(conditions, sequence);

  // ── --auto CLI flag: enter autonomous mode at startup ──
  // Auto mode is orthogonal to plan/normal. Setting the flag here means the
  // state machine's initial PROMPT hits the auto safety-net guard and jumps
  // straight to AWAIT (block for mail/teammate/steering events, no user
  // prompt). The user can exit by pressing ESC, same as /auto mid-session.
  if (shouldAuto()) {
    autoState.resetStreak();
    autoState.setAuto(true);
    console.log(chalk.cyan('auto mode is on (--auto). Mails will be auto-replied. Press esc to exit.'));
  }

  // ── --daemon CLI arg: headless daemon mode ──
  // Daemon mode = auto mode + no terminal. initDaemonMode forces auto on,
  // dedups against an existing daemon with the same role+workDir, auto-loads
  // the named skill, and starts the croner timer from the skill's
  // service_cron. Returns the cron job (null when not in daemon mode or the
  // skill has no service_cron) so the signal handlers + final cleanup can
  // stop it. Only daemon mode activates the cron timer — a non-daemon lead
  // loading a skill with service_cron does NOT start cron.
  const daemonCronJob = initDaemonMode(ctx, loader, triologue);

  // ── Headless first_query marker ──
  // Every session that BOOTSTRAPS into auto mode (--auto, --daemon) skips
  // the interactive PROMPT state (the auto gate in prompt.ts returns AWAIT
  // before the bookmark capture runs), so its first_query would stay ''
  // forever and cleanupEmptySessions would garbage-collect the live
  // session dir once it is >1 min old. Seed HEADLESS_FIRST_QUERY_MARKER so
  // the session is categorically excluded from cleanup. The COLLECT
  // handler later replaces the marker with the first real query (mail /
  // teammate question / steering note). One condition covers all
  // bootstrap-auto entry points; interactive and autofly-engaged sessions
  // are untouched (autofly requires a prior interactive query, which
  // already wrote first_query).
  if (autoState.getAuto()) {
    markHeadlessSession(sessionFilePath);
  }

  // ── --autofly=N CLI arg: seed the autofly threshold into the singleton ──
  // When --autofly=N is provided (a positive integer), override the singleton's
  // default threshold so the PROMPT autofly trigger (gated by --debug-autofly)
  // compares streak > N. When the arg is absent, the singleton keeps its
  // built-in default (currently 3). Seeded once at startup; the threshold is
  // not meant to change mid-session.
  const autoflyThresholdArg = getAutoflyThresholdArg();
  if (autoflyThresholdArg !== null) {
    autoState.setAutoflyThreshold(autoflyThresholdArg);
  }

  // ── Wire the serve/webui integration ──
  // Groups the three serve callbacks: autoState.onAutoChange (mirror to
  // webui), the channel-join callback (engage auto + abort a blocked PROMPT
  // when a peer channel joins mid-flight), and the webui "enter auto"
  // provider. Registered here to keep AutoState/ChannelManager free of any
  // serve-hub import (avoids the module-load cycle).
  wireServeCallbacks(ctx);

  // ── Build state handlers ──
  // Every state is a uniform `StateHandler` and is injected the same way. Some
  // handlers do not need all three inputs (AWAIT reads only the env) and name
  // the unused parameters with a leading underscore.
  const handlers: Record<string, StateHandler> = {
    prompt: handlePrompt,
    slash: handleSlash,
    collect: handleCollect,
    llm: handleLlm,
    hook: handleHook,
    tool: handleTool,
    stop: handleStop,
    await: handleWait
  };

  // ── Create state machine ──
  // WebInputProvider is the sole InputProvider. It checks hub.isRunning()
  // internally to route between WebSocket (serve mode) and the terminal
  // (UserInputProvider). No runtime swap needed.
  const userInputProvider = new UserInputProvider(() => (ctx.core as Core).getMode());
  const inputProvider = new WebInputProvider(userInputProvider);
  const machine = new AgentStateMachine(
    triologue,
    ctx,
    LEAD_SCOPE,
    conditions,
    sequence,
    hookExecutor,
    inputProvider,
    sessionFilePath,
    handlers,
    requestEmbeddingTracker
  );

  // ── Register global signal/error handlers ──
  // Registered AFTER daemon mode has started its cron timer so the handlers
  // can stop it on shutdown. uncaughtException/unhandledRejection keep the
  // lead alive; SIGINT/SIGTERM tear down (cron, teammates, peer, serve hub).
  // Returns the shared graceful-teardown function so the tombstone reaction
  // below can reuse the exact same ordered shutdown path (§6.7).
  const gracefulTeardown = registerSignalHandlers(ctx, daemonCronJob);

  // ── Tombstone reaction (§6.7) ──
  // A stopper (`mycc-stop` / `mycc-compose down`) terminates the peer
  // best-effort AND stamps a `tombstone` (epoch-ms) into THIS instance's
  // heartbeat file. The IdentityManager detects it on the next beat (every
  // 30 s) and fires this callback ONCE — closing the case the OS signal path
  // cannot: on Windows a SIGTERM maps to TerminateProcess (no handler runs),
  // so a signal the stopper's best-effort kill missed would otherwise leave
  // this peer running forever. Run the SAME graceful teardown SIGTERM uses.
  ctx.peer.setOnTombstone((when) => {
    agentIO.verbose('signal', `tombstone detected (stamped ${new Date(when).toISOString()}) — self-terminating`);
    void gracefulTeardown('tombstone');
  });

  // Ready
  process.send?.({ type: 'ready' });

  // ── Serve mode (--serve CLI flag): start web UI before the REPL loop ──
  // The /serve slash command path activates serve mid-session instead.
  //
  // GATED ON THE HEALTH CHECK. The check above has already completed (and
  // exited the process if the user declined to retry), so serve is only
  // created for a provider connection that tested WORKING. This ordering is
  // deliberate and load-bearing:
  //
  //   - Creating the hub earlier makes ask() take the serve-card branch, and
  //     only a WebUI click can resolve that card. Every prompt raised before
  //     the WS server accepts clients would then be unanswerable — while the
  //     Coordinator's serve-mode stdin filter (index.ts) drops all non-ESC
  //     keys. That combination is the "Retry health check? [Y/n] >" hang.
  //   - With the hub created only after a successful check, a failing
  //     provider never gets a hub: the retry prompt is the ordinary terminal
  //     LineEditor path, and --serve behaves exactly like a plain boot until
  //     the connection is proven.
  //
  // `null` from runHealthCheck means the check was SKIPPED (test mode,
  // --skip-healthcheck, MYCC_SKIP_HEALTHCHECK) — that is an explicit operator
  // decision to trust the environment, so it must not block serve.
  const healthCheckPassed = modelInfo !== null || shouldSkipHealthCheck();
  if (shouldServe() && healthCheckPassed) {
    try {
      await activateServe(getServePort(), getServeHost());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(chalk.red(`Failed to start web UI: ${msg}`));
      console.log(chalk.gray('Continuing in terminal mode.'));
    }
  }

  // ── Wire running state to web UI ──
  // The state machine emits state_transition on every state change. Idle
  // states (PROMPT/AWAIT) mean the agent is waiting for input/events;
  // everything else means the agent is actively processing. The web UI
  // mirrors this as `isRunning` so the rocket button's warp background
  // appears only during actual work, not during auto-mode AWAIT idle.
  loopEvents.on('state_transition', (payload) => {
    const { to } = payload as StateTransitionPayload;
    const running = to !== 'prompt' && to !== 'await';
    // Best-effort: a plain terminal session has no hub, so this is a no-op.
    tryGetServeHub()?.setAgentRunning(running);
  });

  // ── Forward the hint round's verdict to the operator ──
  // `loopEvents.emit` returns immediately when nothing is subscribed, so an
  // event with no consumer is invisible even under `-v`. This is that
  // consumer: the hint round runs several times per turn and was previously
  // silent on every path except its own ad-hoc verbose lines. The LINE itself
  // is built by `formatHintVerdict` beside the payload it renders, so a test
  // asserts the projection instead of this binding's source text.
  loopEvents.on('hint_round', (payload) => {
    agentIO.verbose('hint', formatHintVerdict(payload as HintRoundPayload));
  });

  // ── Run state machine (REPL loop) with resilient retry ──
  // Only Ctrl+C (handled by Coordinator), empty input, 'exit'/'q'/'quit',
  // or 'n'/'no' at the Retry prompt will shut down the agent.
  // All other errors (e.g., Internal Server Error, tool failures) trigger
  // a Retry [Y/n] prompt and the agent continues.
  while (true) {
    try {
      await machine.run();
      // machine.run() returned normally — user typed exit/empty/q/quit
      break;
    } catch (err) {
      // Serve stopped with no terminal to fall back to (headless daemon). The
      // terminal fallback can never resolve, so unwind to the exit path so a
      // supervisor (systemd) observes a clean termination and restarts us.
      if (err instanceof ServeDetachedExitError) {
        console.log(chalk.yellow('Web UI unavailable and no terminal — exiting for restart.'));
        break;
      }
      // Readline closed (race condition on SIGINT/SIGTERM) — clean exit
      if (err instanceof Error && err.message === 'readline was closed') {
        break;
      }

      const errorType = classifyError(err);
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error();
      console.error(chalk.red(`Error: ${errorMessage}`));

      // ── Enhanced diagnostics for the recurring "reading 'role'" crash ──
      // The error "Cannot read properties of undefined (reading 'role')"
      // surfaces intermittently after /compact under both Ollama and DeepSeek,
      // but its call site was never identified (the retry loop swallows the
      // stack trace). When the message matches, dump the full stack trace
      // (pinpoints the exact file:line) plus a structural scan of the current
      // triologue messages array — flagging any entry that is undefined,
      // null, non-object, or missing a `role` field — so the real crash site
      // can be identified from one reproduction instead of code-guessing.
      const isRoleReadCrash = /reading ['"]role['"]/.test(errorMessage);
      if (isRoleReadCrash) {
        if (err instanceof Error && err.stack) {
          console.error(chalk.gray('── stack trace ──'));
          console.error(chalk.gray(err.stack));
          console.error(chalk.gray('────────────────'));
        }
        try {
          const raw = triologue as unknown as {
            messages?: unknown[];
            getMessagesRaw?: () => unknown[];
          };
          const arr = raw.messages ?? [];
          const issues: string[] = [];
          for (let i = 0; i < arr.length; i++) {
            const m = (arr as unknown[])[i];
            if (m === undefined) issues.push(`[${i}] undefined`);
            else if (m === null) issues.push(`[${i}] null`);
            else if (typeof m !== 'object') issues.push(`[${i}] non-object: ${typeof m}`);
            else if (!(m as { role?: unknown }).role)
              issues.push(`[${i}] object missing .role: ${JSON.stringify(Object.keys(m as object))}`);
          }
          console.error(chalk.gray(`messages array: length=${arr.length}`));
          if (issues.length > 0) {
            console.error(chalk.yellow(`malformed entries (${issues.length}):`));
            for (const it of issues) console.error(chalk.yellow(`  ${it}`));
          } else {
            console.error(
              chalk.gray('no malformed entries found in this.messages (crash may be in a derived/copied array)')
            );
          }
        } catch (diagErr) {
          console.error(
            chalk.gray(`(diagnostic scan failed: ${diagErr instanceof Error ? diagErr.message : String(diagErr)})`)
          );
        }
      }

      if (errorType === 'auth') {
        console.error(chalk.yellow('Check OLLAMA_API_KEY in ~/.mycc-store/.env file.'));
      } else if (errorType === 'model') {
        console.error(chalk.yellow(`Check OLLAMA_MODEL in ~/.mycc-store/.env file. Current: ${getChatModel()}`));
      } else if (errorType === 'config') {
        console.error(chalk.yellow('Check TOKEN_THRESHOLD in ~/.mycc-store/.env file.'));
      }

      // Always prompt for retry — only 'n'/'no' exits. In auto mode, skip
      // the prompt and always retry (autonomous operation never blocks).
      console.log(chalk.gray('─'.repeat(40)));
      const answer = agentIO.getAuto()
        ? 'y'
        : await agentIO.ask(chalk.cyan('Retry? [Y/n] > '), { useAsPrompt: true, onEsc: 'n', onEnter: 'y' });
      if (answer.toLowerCase() === 'n' || answer.toLowerCase() === 'no') {
        console.log(chalk.yellow('Exiting at user request.'));
        break;
      }

      console.log(chalk.cyan('Retrying...'));
      console.log();
      // Loop back — machine.run() will be called again
    }
  }

  // Normal exit: shut down the serve hub (Vite dev server + HTTP port)
  // so no child processes are orphaned when the Lead process exits.
  // Best-effort: the hub may never have been loaded in a plain terminal run.
  const exitHub = tryGetServeHub();
  if (exitHub) await exitHub.stop();
  if (daemonCronJob) daemonCronJob.stop();
  // Kill any still-running bg tasks before exit — they are spawned with
  // unref() and otherwise orphan, holding their PIDs after the Lead exits.
  // This mirrors the SIGINT/SIGTERM teardown in signal-handlers.ts; the
  // normal-exit path (empty Enter / 'exit' / 'q') reaches here instead of
  // the signal handlers, so without this the common quit would leak bg PIDs.
  await ctx.bg.killAllRunning();
  ctx.peer.stop(); // Stop heartbeat + channel poll + unregister identity

  // Signal Coordinator to exit
  process.send?.({ type: 'exit' });

  // A detached daemon has no Coordinator to honour the 'exit' IPC (the
  // Coordinator exited at startup via child.unref() + process.exit(0)). Exit
  // explicitly so the supervisor (systemd) observes a clean termination and
  // restarts us via Restart=always.
  if (shouldDaemon()) process.exit(0);
}
