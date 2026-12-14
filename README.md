# MYCC - My Coding Company

A CLI coding agent using Ollama for local or cloud LLM inference, written in nodejs.

**Getting started:** see [QUICKSTART.md](QUICKSTART.md) for installation,
provider setup (Ollama / DeepSeek), the embedding model, tmux, the setup
wizard, launching the app (auto / daemon / serve), and the optional
cross-machine peer wire.

### Local Ollama versus Ollama Cloud

With `API_PROVIDER=ollama`, capabilities do not all use the same Ollama
endpoint. **Local routed** means a `:cloud` model request goes to the local
Ollama server, which forwards it to Ollama Cloud; inference is therefore
cloud-backed even though the request target is localhost.

| Capability | Local only | Local routed | Cloud only | Request target | `OLLAMA_API_KEY` |
|---|:---:|:---:|:---:|---|---|
| Embedding (wiki/RAG and skill matching) | Yes | No | Yes | `OLLAMA_HOST` (default `127.0.0.1:11434`) | Local only: no; direct cloud: yes |
| Chat + vision (`screen` / `read_picture`) | Yes | Yes | Yes | Local and local-routed: `127.0.0.1:11434`; direct cloud: `ollama.com` | Local only: no; local routed: server sign-in; direct cloud: yes |
| `web_search` / `web_fetch` | No | Yes | Yes | Local/custom: `OLLAMA_HOST` + `/api/experimental/web_*`; direct cloud: `ollama.com/api/web_*` | Cloud: yes; local/custom: server-dependent |

Chat and vision use the configured host. Web requests use host-aware routes:
direct `https://ollama.com` retains the cloud `/api/web_*` endpoints and API
key; local/custom hosts use their **experimental** `/api/experimental/web_*`
routes without forwarding that key. The local server must support them.
Local Ollama can proxy those requests to Ollama Cloud or, where supported, to a
local backend configured by `OLLAMA_CLOUD_BASE_URL`. Consequently, localhost
as mycc's request target does not by itself guarantee local web execution or an
absence of public-network egress. `web_fetch` responses are normalized to supply
a missing URL and convert absent links to an empty list.

For local cloud-routed chat and vision, authenticate the local Ollama server
with `ollama signin`. Direct cloud requests use `OLLAMA_API_KEY`; the key is
also used by embeddings when `OLLAMA_HOST=https://ollama.com`. Local web-tool
authentication belongs to the server/backend, and mycc does not forward that
key to local/custom hosts. Generate a key at
[ollama.com/settings/keys](https://ollama.com/settings/keys).

> New to mycc's concepts (letterbox, session, teammate, mindmap, intent
> language)? The `mycc-self-awareness` skill is a plain-language glossary.

### Token budget (`--token-threshold`)

`TOKEN_THRESHOLD` sets the **context budget** mycc manages for the
conversation history; it is a soft limit enforced *below* the model's max
context via **auto-compaction** (history is summarized and replaced with a
short summary pair once the running estimate exceeds it). Because the
agent's reply, tool schemas and system context are appended *after* the
check, set it at roughly **70–80 % of the model's max context** (e.g.
`--token-threshold 80000`–`100000` for a 128k model).

> Details: [`docs/loop/compact-working-memory.md`](docs/loop/compact-working-memory.md).


## Features

- **tool use**: over 30 tools available for LLM, from basic `bash/read/write/edit`, to advance tools like `web_search`, `read_picture`, and `wiki_put`(RAG).

- **team collaboration**: mycc starts with a single `lead`; teammates can be spawned by you or the `lead` to enable collaboration.

- **cross-machine peers**: connect mycc instances running on **different machines** over a peer wire so they can exchange mail via the same `mail_to` interface used for same-machine peers. Use `peer_connect` to add a remote instance by its serve URL, `peer_list` to see all reachable peers (local and remote) with a liveness indicator, and `peer_disconnect` to hang up. See [Cross-machine peer wire](QUICKSTART.md#7-cross-machine-peer-wire-optional) in QUICKSTART.md.

- **skill use**: describe the specialist knowledge using markdown, and LLM will learn it when needed.

- **mindmap**: compile your `MYCC.md` into a navigable knowledge tree; agents retrieve context on-demand via the `recall` tool for efficient knowledge navigation.

- **extensibility**: you can bring your own tools/skills into mycc, at project-level, or at the user-level that shared across projects.

- **session storage**: a new session is created at each start. Sessions are **sealed** once the process exits — they become read-only archives and are never written to again. `/load <id>` (or `mycc --from <id>`) derives a **brand new** session from the old one: the LLM re-understands the old transcript and generates a fresh starting context. Loading the same id multiple times yields different new sessions (variation by re-understanding) — use this to branch and explore alternatives.


## Configuration Flags

All environment variables can be overridden via CLI flags. These take highest priority, overriding `.env` files and system environment variables.

| Flag | Env Variable | Description |
|------|-------------|-------------|
| `--ollama-host` | `OLLAMA_HOST` | Ollama server URL (default: http://127.0.0.1:11434) |
| `--ollama-api-key` | `OLLAMA_API_KEY` | Direct Ollama Cloud API key for chat/embeddings/web; local-routed chat uses `ollama signin`; local/custom web authentication is server-side |
| `--ollama-model` | `OLLAMA_MODEL` | Ollama chat model (default: glm-5:cloud) |
| `--ollama-vision-model` | `OLLAMA_VISION_MODEL` | Ollama vision model for screen/image tools |
| `--ollama-embedding-model` | `OLLAMA_EMBEDDING_MODEL` | Embedding model for semantic search/RAG |
| `--deepseek-host` | `DEEPSEEK_HOST` | DeepSeek API endpoint (default: https://api.deepseek.com) |
| `--deepseek-api-key` | `DEEPSEEK_API_KEY` | DeepSeek API key |
| `--deepseek-model` | `DEEPSEEK_MODEL` | DeepSeek model name (default: deepseek-v4-pro) |
| `--deepseek-vision-model` | `DEEPSEEK_VISION_MODEL` | DeepSeek vision model for screen/image tools (default: deepseek-flash) |
| `--api-provider` | `API_PROVIDER` | API provider: "ollama" or "deepseek" (default: ollama) |
| `--token-threshold` | `TOKEN_THRESHOLD` | Context limit threshold (default: 100000) |
| `--editor` | `EDITOR` | Text editor for file editing |
| `--skill-match-threshold` | `SKILL_MATCH_THRESHOLD` | Skill similarity threshold 0-1 (default: 0.5) |
| `--max-upload-mb` | `MYCC_MAX_UPLOAD_MB` | Max single-file upload size (MB) for the `/serve` Web UI (default: 50) |
| `--host <addr>` | — | Bind address for the `/serve` Web UI. **Omitted = `127.0.0.1` only** (the Web UI has no auth on `/ws`, `/dump`, `/history`). `--host` alone or `--host 0.0.0.0` (or `::`) = every interface, announced with a security warning. `--host <specific-ip>` = that address only |
| `--auto` | — | Start in autonomous mode (no user prompts) |
| `--daemon [skill]` | — | Detached headless daemon (forces auto mode); optionally auto-load a service skill and start its cron |
| `--allow-plan-off` | `MYCC_ALLOW_PLAN_OFF` | In auto mode, auto-approve `plan_off` to exit plan mode without confirmation |
| `--allow-auto-commit <branches>` | `MYCC_ALLOW_AUTO_COMMIT` | SEED for the live auto-commit branch allow-list (exact names, no globs). Seeded branches also bypass the commit prompt outside auto mode. Edit the live list at runtime with `/auto-commit on <b>` / `off <b>` / `off --all`; `/reload` re-seeds from this flag (the original value), so session edits are discarded. Auto-approved commits carry an `Auto-Committed-By` trailer. Pair with CI on protected branches — the flag is a narrow operator grant, not a security boundary |
| `--wire-token` | `MYCC_WIRE_TOKEN` | Optional shared secret for the `/peer/ws` peer-wire upgrade (set the same value on both instances to enable the in-app auth gate; unset on both to run the wire open — see [Cross-machine peer wire](QUICKSTART.md#7-cross-machine-peer-wire-optional) in QUICKSTART.md) |

Example usage:
```bash
mycc --ollama-model gemma4:31b-cloud --token-threshold 80000
```

### Understanding `--token-threshold` / `TOKEN_THRESHOLD`

See [Token budget](#token-budget---token-threshold) above.

## Debug Flags

mycc provides several `--debug-*` flags for investigating specific subsystems:

| Flag | Effect |
|------|--------|
| `--debug-tp` | **Triologue Parity** — when a role transition violation occurs (e.g., `tool → user` without an `assistant` bridge), throw an error with a stack trace instead of auto-recovering. Useful when developing the auto-fixer or debugging `triologue.ts`. |
| `--debug-eval` | **Expression Evaluation** — prints the parsed AST tree for each hook condition expression during evaluation. Useful when developing hookish skills with custom `when` conditions in `evaluator.ts`. |
| `--disable-crossroad` | **Skip Crossroad** — disables turning-word detection entirely. No truncation, no continuation generation. Use when crossroad fires false positives (e.g. when the LLM's output legitimately mentions a word matching a turning pattern, such as a state name). |
| `--debug-ansi` | **Force Plain Output** — force the plain (no-TTY) output path even inside a real terminal: the spinner, progress bars and colour are suppressed, exactly as if stdout were piped or redirected. Use it to reproduce/verify the piped-output behaviour interactively. Equivalent to setting `MYCC_DEBUG_ANSI=true`. |
| `--debug-autofly` | **Autofly Debug** — arms the autofly gate at the PROMPT stage so auto mode engages once the per-turn LLM-stage streak meets the threshold (`--autofly=N`, default 3), without requiring an active peer channel. Useful for testing auto-mode engagement in isolation. |
| `--debug-wire` | **Wire Debug** — test-only escape hatch (`MYCC_WIRE_ALLOW_LOCAL`): allows `peer_connect` to a same-store / self peer (same-machine smoke test). Not for production. |
| `--debug-filesync` | **Filesync Frame Audit** — log every `sync-*` frame (both directions) to `.mycc/filesync/.sync/<id>/frames-*.jsonl` for auditing shared-folder sync (data frames logged as hash+bytes, not raw payload). `MYCC_DEBUG_FILESYNC=true` equivalent. |
| `--share <id>` | **Filesync Share** — bind a shared folder `.mycc/filesync/<id>/`, synced automatically with any wired peer announcing the same id (repeatable; `MYCC_SHARES` comma-list keeps the secret out of `ps`). All members read-write. See `docs/peers/filesync.md`. |

Combine with `-v` (verbose) for maximum detail:
```bash
mycc -v --debug-tp --debug-eval
```

## Key Concepts

See the following documentation for detailed explanations:

- **Agent Loop**: `docs/loop/agent-loop.md` - STAR principle, microCompact, autoCompact, todo nudging
- **Child Process Teammates**: `docs/context/child-context.md` - IPC, state machine, auto-claim
- **Dynamic Loading**: `docs/tools/dynamic-loading.md` - Hot-reload, tool scopes, skill format
- **Mindmap**: `docs/mindmap/mindmap-design.md` - Knowledge navigation, A-N-C-E summarization, process isolation
- **Remote Peer Wire**: `docs/peers/remote-peer-protocol.md` - Cross-machine peer connections, dialer/acceptor, pair-dedupe, optional wire token
- **Tail Slug**: `docs/loop/tail-slug.md` - The `#requestContinuation` / `#requestConclusion` tailslug appended to the finale of an agent reply: registry/grammar, and how every surface renders it verbatim (WebUI capsule marker) instead of stripping it

## Day-to-day Workflow as a user

1. open up the terminal and `cd` to the target folder
2. run `mycc` and wait for the `agent >> ` prompt to show
3. type something to instruct LLM to work for you
4. check the output and iterate
5. **If you find LLM go astray, hit ESC to interrupt (enter neglected mode), then wait for the prompt to show again to chat.**
6. Once finished work, hit ENTER at the prompt to exit, or use Ctrl + C anytime to quit the app.

## License

MIT
