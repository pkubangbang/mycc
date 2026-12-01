# Changelog Archive - November 2026

This file contains archived changelog entries from the mycc project for November 2026.
For current changelog, see `changelog-todo.md`.

> Generated 2026-12-01 by rotating November entries out of `changelog-todo.md`
> (summaries compiled from the November git log).

## 2026-11-01 — 2026-11-03
### Features
- **Filesync**: Shared folders synced across wire peers — bind a folder with `--share <id>`/`MYCC_SHARES`/`/share`, and members whose `announce` carries the same id converge on one folder over the existing peer wire. FastCDC chunking, a content-addressed piece store (resume cursor + dedupe cache), LWW manifests with tombstones, atomic apply, and conflict copies reported to the lead by mail. The wire carries `sync-*` frames; the engine speaks transport-free `kind` messages, and `wire-codec.ts` is the only place the two vocabularies meet.
- **Filesync**: chokidar watcher + a closed scan→baseline race — the watcher is latency only, never correctness; if it cannot start the engine degrades to the 30 s gossip and still converges.
- **Filesync**: a share bound after the wires are up still finds its partners; a peer must present a share-proof before it becomes a partner.
- **Peer**: `--debug-filesync` frame audit (`.sync/<id>/frames-*.jsonl`), logging each outbound manifest per PARTNER rather than as a `*` aggregate.
### Fixes
- **Serve**: Gate WebUI activation on a successful health check; mirror plan/normal mode live instead of caching the last broadcast.
- **Grant**: Classify complex commands with the LLM instead of blocking outright in plan mode.
- **Triologue**: Stop the double write (`triologue-lite`: one call is one message); check the summary head, not the live tail, on a head splice.
- **Web**: Render backslashes verbatim in path-bearing tool messages and image logs; split the No button with a refusal reason.
- **Read**: Implement the documented `limit` argument.
- **Filesync**: announce capability tags; merge tombstones without a local file; ask the transport who the partners are before every gossip; share-proof gating; stop double-folding sync frames.
### Tests
- **Tests**: Pin vacuous assertions to real output (three batches); delete duplicate suites and the dead state-machine harness; mute environment-bound suites behind `RUN_SLOW=1`.
### Refactoring
- **Filesync-Manager**: Extract `@pkubangbang/filesync-manager` into its own repo and npm package (v0.1.0). The package owns disk work only — chunking, piece store, manifests/tombstones, watcher, gossip clock — and exposes transport through an injected `PeerPort`; it carries no socket, HTTP or TLS dependency, which a hardening test now enforces.
- **Filesync-Manager**: Publish a build, not raw TypeScript — `files` ships `dist/` with `.d.ts` and maps; a barrel-only contract test drives the README usage example.
- **Filesync-Manager**: Hardening gate (H1–H10) before the version froze — pending TTL, the pending cap, the request window, restart over an existing state dir, engine-level conflict preservation, atomic apply, edge paths, the layer boundary, the exact barrel export set, and gossip/close teardown.
- **Filesync-Manager**: `MAX_PENDING_FILES` is now a hard admission bound evicting in insertion order — it was best-effort, and a manifest burst could reach `MAX + 1`.
- **Loader**: Hot-reload project tools/skills with chokidar rather than `fs.watch`.
- **Triologue**: Delete the dead brief-merge and brief-index lookups.
- **Tests**: Consolidate suites under `src/tests/`, add a registry-driven tool-metadata test and shared `test-utils`, and give VS Code the dedicated test tsconfig.
### Docs / Chores
- **Brief**: batching allowed — the brief-isolation gate and its skill are gone.
- **Triologue**: Title-anchor segment archiving — a `mycc_title` call closes the current paragraph and archives it under that heading.
- **WebUI**: `ChatInput` split into capability-prop components; prop-driven composer height with an IME-safe viewport.
- **Set-title**: A title is a paragraph bookmark, not a tab name — one per chunk of finished work, retitled when the focus moves.
- **Chores-handbook**: Split into progressive-disclosure files and add Chore 5.
- **Release**: 0.11.9; `filesync-manager` now comes from npm (`^0.1.0`) instead of a monorepo workspace member; lockfile refreshed and the release age pinned. PR #38 (`feat/peer-filesync`) merged into `main`.

## 2026-11-06 — 2026-11-09
### Features
- **Engine**: own the Ollama HTTP transport and make cancellation real — cancellation propagates and the cause of an aborted stream is named (`7ed56c12`, `7cdd17ee`).
- **Loop**: stall prevention — stream-stall observability (progress + stall-warn + TTFT) and deflection of backward-asks at STOP (`4c6f7f0b`, `fb200bd2`).
- **WebUI**: AWAIT hint line, prev-AWAIT jump, quiet ^PREV control, inline taller PREV button landing 50px above the floor; composer floor raised to 70px with an always-on mode label; minimal composer scrollbar in a reserved column (`ea324096`, `85a9e5ca`, `db5c0af0`, `35082817`).
- **WebUI**: 魔法查询 auto-commit branch editor with read-only wire; the compact button becomes a magic-query wand dialog; verbose-log toggle hidden unless serve runs with `-v` (`5393f3ac`, `392c1976`, `8aa02185`).
- **Crossroad**: adopt the 0.2.1 detector lattice as the cut grid (`db5af9f9`).
- **Tools**: `edit_file` steers agents away from shell text replacement (`a6b491e8`); `hand_over` encourages tmux session reuse (`a3c222d3`).
- **Tools**: support running mycc with production dependencies only (`11456643`).
### Fixes
- **WebUI**: stop drawing the assistant paragraph twice on tool rounds; fixed margin + translucent fill on the composer icon strip (`0d620512`, `b0532bf6`).
- **Serve**: label transcript tool turns so /history keeps tool results (`7fbbb063`).
- **Setup**: clear dead validator, unify local-host detection, repair provider docs (`bdd4b955`).
- **Session**: compare project dirs case-insensitively on Windows (`a3257009`).
### Refactoring / Docs
- **Toolchain**: migrate to Vite+ 1.5.0 (oxlint/oxfmt/vitest), bump 0.11.11; consolidate all static checks into `pnpm lint`; adopt prettier-managed layout, split format from lint (`ace33c5e`, `931c91c8`, `01dd90e4`).
- **Prompts**: move the agent-behaviour rules from the system prompt into project context (`e016c2a3`).
- **Serve**: project the WebUI chat log from one transcript record stream (`3cb42613`).
- **Loop**: count AbortSignal listeners with `getEventListeners`; remove dead exports in peer/session/mindmap (`5bc7a3b1`, `66e71d28`).
- **Docs**: record the agent-driven wire + compose simulation test (Chore 6); hand-over-ethics skill documents the tmux-held ssh sudo-ticket lesson.
- **Tests**: remove the slow peer-wire and mycc-compose suites (replaced by the simulation chore).

## 2026-11-15 — 2026-11-20
### Features
- **Mail**: breaking change — external app mail senders are one-way and non-routable (`d8df7dac`).
- **Loop**: fold stale NUDGE notes at read time; measure the folded conversation in /token (`5460f626`, `85882007`).
- **WebUI**: incident dump; duplicate-row fixes and the composer drag handle (`fa3b7b46`).
### Fixes
- **WebUI**: funnel every chat-log insert through one duplicate guard (`fecff766`).

## 2026-11-26 — 2026-11-27
### Features
- **Edit**: `edit_file` runs a post-edit duplication sanity check (`src/utils/edit-sanity.ts`) and appends a non-fatal warning to an otherwise successful OK result (`adjacent-duplicate` and `anchor-retained` shapes; never rolls back). Tests: `src/tests/utils/edit-sanity.test.ts` (20) + 6 integration cases.
- **Vision**: `imgDescribe` pins `think: false` on both providers (wire-level tests in `src/tests/engine/vision-think.test.ts`), and the model is told the frame it sees — `src/utils/vision-frame.ts` states original/sent size and scale, instructs ORIGINAL-image pixel reporting, and a `_[frame: W×H → w×h ×scale]_` suffix reaches the agent so coordinates stay convertible; `resizeImageIfNeeded` re-reads actual output geometry; undecodable images yield an "unknown dimensions" frame.
- **Screen**: diff the previous frame against the new one (`e9d2c57b`).
- **Loop**: topic-keyed reminder retention replaces the read-time fold (`e5ddcd3b`); restore output-behavior to the system prompt and merge the reply rules (`c0d8ceba`).
- **Todo**: rule out a non-pinned todo the moment it is done (`c8c7ec1c`).
### Fixes
- **BG/verbose-log**: never re-write a dead fd, and reap orphaned bg children — the `docs/loop/orphan-write-spin.md` class (a failing write latch + reap discipline) is closed (`2a2e1d1b`).
- **Serve**: suppress duplicate steering-delivery bubble (`15b8f7cb`).
- **File-lock**: CPU-free synchronous waits, hard stale ceiling, ownership-checked release (`a32c7958`).
- **Web**: keep assistant bubbles clear of the floating team card; team panel scrolls vertically; smart accordion height policy in the drawer (`2032b46c`, `87fa4680`).
- **Tests**: fix two cross-platform (bg, verbose-log) failures on origin/main (`7ab39be6`).
- **Serve**: decompose ServeHub into 5 modules; fix the browser /clear boundary (`a0e0ad7d`).
- **Stop**: per-cause refusal verdicts + human-readable stop messages (`63f9e273`).
- **WebUI**: run the 魔法查询 /clear as a synthesized prompt, not a WS frame; every 魔法查询 row runs at the PROMPT stage via one sender (`71644b28`, `837f683b`).
- **Serve/memory/webui/crossroad**: loopback bind, pitfall-wiki traces (auto-injection), magic query, length-based crossroad guards (`7c91ff3c`).

## 2026-11-30
### Features
- **QuestionDock**: revisioned question queue with a WebUI dock + terminal Stage B — lead asks render as in-flow cards instead of a sticky dock; terminal-blocking events de-block the webui with a dock-only surface; pending asks hydrate from history and replay+flush on serve abort; teammate questions surface in the dock, kind-aware answers; dock answers route into the active terminal prompt (pinned to question id). Companion commit `9500dcdd`: 0.11.14.
- **STOP**: Verified Ending — the STOP gate now judges the final report even with zero guards; the inferred partial-result guard arms only in AUTO mode (`f0a69a4d`, `3517ed6d`).
### Fixes
- **Question/ask**: settle teammate questions at IPC intake in auto mode; tighten the verified-ending verdict; plug a question-observer leak on serve start failure; correct terminal prompt completion callback wiring; settle dock asks when the last browser disconnects; settle deferred asks on interrupt; use the terminal when no browser and flush asks on interrupt; pin Stage B question to terminal input; restore pending asks from history; include pending interactions in the history version; replay question snapshots on serve abort (`25ad3e23`, `42183e7c`, `aa12e753`, `d859cde0` wiring, `95f60087`, `a99b299e`, `feb80fd1`, `91834045`, `8105071e`).
- **Docs**: clarify QuestionDock queue restoration, pending ask cancellation semantics, transient revisions in the history ETag, ask cancellation and reconnect behavior.
### Tests
- Interaction-center ask pipeline (5 unit tests + §3.4 ruling); dock ask settlement on browser disconnect; headless ask terminal fallback; ask history restoration and cache invalidation; question revision invalidating the history ETag; dock answer waking the terminal prompt; reset active terminal question prompt state.
