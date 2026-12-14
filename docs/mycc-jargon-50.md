# 50 Most Used mycc Jargons (ranked from source scan of src/, docs/, MYCC.md)

Ranked by frequency in `src/**/*.ts` and docs. Terms are core to the mycc agent loop.

| # | Jargon | What it means |
|---|--------|---------------|
| 1 | triologue | The conversation transcript layer (log of user/assistant/tool messages); `TriologueLite` is the lightweight variant for teammates |
| 2 | crossroad | Turning-point detector that offers "best-of-three" continuation candidates when output looks ambiguous |
| 3 | wrap-up | ESC-triggered commit/rollback flow that settles the session when the user interrupts ("neglected" mode) |
| 4 | neglected mode | State entered on ESC interrupt; spinner text "neglected" while awaiting the prompt again |
| 5 | teammate | A child-process agent spawned via `tm_create`, sharing the session dir, driven by `mail_to`/`broadcast` |
| 6 | steering | Mid-task WebUI user direction, queued and drained at COLLECT (`steering-manager`) |
| 7 | letterbox | The framed green block, with a timestamp header, that prints an agent's turn-ending reply; tool activity appears above it (the `agent >> ` input area is the prompt line) |
| 8 | autofly | Auto-mode engagement gate that arms at the PROMPT stage after a per-turn LLM streak (`--autofly=N`) |
| 9 | autoCompact / microCompact | Context-budget compaction: micro summarizes small spans; autoCompact fires past `TOKEN_THRESHOLD` |
| 10 | brief | The checkpoint/status tool — a user-visible, journal-durable progress note with confidence 0-10 |
| 11 | mindmap | Compiled knowledge tree from `MYCC.md`, navigated on demand with the `recall` tool (`src/tools/recall.ts`); on disk it is `mindmap.json` plus `mindmap-patch.jsonl` |
| 12 | session | A mycc run instance; stored as JSONL triologue, sealed on exit, reloadable via `/load` |
| 13 | session-id | Unique identifier per session, used to address peers (`mail_to("<session-id>/lead")`) |
| 14 | peer wire | Dialed WebSocket connection between mycc instances (`peer_connect`, `wire-client`, `peer-wire.ts`) |
| 15 | filesync | Shared-folder sync over the peer wire (`--share <id>`, `sync-*` frames) |
| 16 | hook / hookish | Skill `when`-condition compiled into a proactive hook (`hook/evaluator.ts`, `.vite-hooks/`) |
| 17 | hand_over | Popup-terminal tool that blocks for human TTY interaction (passwords, sudo, interactive TUIs) |
| 18 | state machine | The agent loop FSM: prompt → llm → hook → tool → collect → stop (+ await, slash) |
| 19 | COLLECT | Loop state where teammate mail and steering notes are drained |
| 20 | STOP | Loop state where stop-guards (`preventStop`) and tailslug checks run |
| 21 | bash judge | LLM safeguard that classifies bash commands (SAFE/DANGEROUS/UNCERTAIN) before execution |
| 22 | intent lang | The `VERB OBJECT [PARAM ...] TO PURPOSE` syntax required for tool `intent` params |
| 23 | daemon | Detached headless mode (`--daemon`), forces auto mode, optionally loads a skill cron |
| 24 | auto mode | Autonomous operation without user prompts (`--auto`) |
| 25 | plan mode | Restricted mode (`plan_on`) where code changes are prohibited until `plan_off` |
| 26 | slash command | `/`-prefixed in-chat commands (`/load`, `/compact`, `/mindmap`, `/peer`, `/auto-commit`…) |
| 27 | token threshold | `TOKEN_THRESHOLD` context budget (soft limit, ~70-80% of model max context) |
| 28 | compact | History summarization that replaces long transcripts with a summary pair to fit budget |
| 29 | mycc-store | On-disk root (`~/.mycc-store/`) holding discovery, identity, heartbeats, channel files |
| 30 | channel file | On-disk mailbox used to wire local peers (discovery via `mycc-store/discovery/`) |
| 31 | wire token | Optional shared secret (`MYCC_WIRE_TOKEN`) gating the peer-wire upgrade |
| 32 | mail_to | The async message API used for teammates, local peers, and remote peers alike |
| 33 | tm_create / tm_await | Spawn and block-on teammate child processes |
| 34 | issue_* | Shared, cross-agent task tracking with blockage dependencies |
| 35 | todo / pinned todo | Task tracking; pinned todos persist and can carry `preventStop` guards |
| 36 | preventStop | A pinned-todo guard that blocks ending the turn until a condition holds |
| 37 | #requestContinuation | Trailing tailslug: a registry-checked declaration at the END of the finale asking the turn to continue; kept verbatim in context, journal and row `content`, and drawn as a WebUI capsule on agent rows |
| 38 | crossroad card | Structured wire payload of a detected turning point, broadcast to the WebUI |
| 39 | hint round | Extra LLM round injecting hints (e.g. skill suggestions) before continuing |
| 40 | cancel token / AbortSignal | Cancellation plumbing threaded through chat and tools (`signal.aborted → StreamAbortedError`) |
| 41 | question center | Queue where teammates park questions for the lead |
| 42 | ESC | Interrupt key that enters neglected mode, then returns to the prompt |
| 43 | serve / WebUI | Browser UI on `--serve <port>` exposing `/ws`, `/dump`, `/history` |
| 44 | web input provider | Feeds WebUI-submitted prompts into the loop as user input |
| 45 | daemon-init / startup | Boot sequence wiring config, mindmap, peers, and serve lifecycle |
| 46 | serve hub / registry | WebUI connection registry and client broadcast plumbing |
| 47 | auto-commit | Allow-listed branches auto-committed with an `Auto-Committed-By` trailer (`--allow-auto-commit`) |
| 48 | skill match | Semantic skill matching against the embedding model with `SKILL_MATCH_THRESHOLD` |
| 49 | wiki / RAG (pitfall domain) | Persistent knowledge base; pitfall domain stores lessons keyed by trigger |
| 50 | lfplater / learn-from-past | Daemon that turns successful experiences (brief confidence 10) into reusable skills |
