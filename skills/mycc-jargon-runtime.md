---
name: mycc-jargon-runtime
description: >
  Plain-language definitions of mycc's runtime vocabulary — daemon and DSML —
  plus the surrounding execution machinery (auto vs plan mode, the grant
  system and intent language, Ollama vs DeepSeek, embeddings, prompt cache).
  Use when one of these words appears in a user message, a config flag, a log
  line or a source file and you need to know what it means in THIS project
  before starting or explaining a run.
keywords: [daemon, service, cron, headless, auto, mode, plan, provider, ollama, deepseek, dsml, markup, tool call, embedding, grant, intent, judge, threshold, prompt cache, daemon*, dsml*]
---

# mycc Jargon — Runtime Modes and Providers

## `daemon`

A detached, headless mycc process: `mycc --daemon` (optionally
`--daemon <skill>`). It forces auto mode, has no terminal, and stays alive to
exchange mail.

A skill becomes a **service** by declaring `service: true` in its frontmatter.
With `service_cron: "<cron expr>"` the daemon starts a timer that appends a
periodic self-nudge mail to its own mailbox, and the loop drains it in COLLECT —
deterministic scheduling, not the LLM deciding to check in. Without
`service_cron` it is a **passive daemon**: triggered only by an external
`mail_to`. The canonical service is the built-in `lfplater-skill-manager`.

## `dsml`

DeepSeek's internal markup (`<ds_safety>`, `<ds_thinking>`, tool-call blocks).
`stripInternalMarkup()` removes it from the letterbox before display, matching
both the ASCII-pipe and fullwidth-vline forms, with a fast path gated on
`includes('DSML')`. Without it a DeepSeek reply would leak provider-internal
plumbing to the user.

## Modes

**auto mode** (`--auto`) — the lead runs without waiting for a human at the
prompt; `autofly` can switch it on mid-session. **plan mode** (`plan_on`) —
read-only reasoning: file edits and state-changing commands are refused until
`plan_off` (which needs an explicit confirmation in plan mode; `--allow-plan-off`
auto-approves it in auto mode).

## Command safety

The `bash` tool requires an **intent** written in **intent language**:
`VERB OBJECT [PARAM key=value …] TO PURPOSE`, the verb and object being drawn
from fixed vocabularies. The **judge** then classifies the command
(SAFE / DANGEROUS / UNCERTAIN); the **grant** system runs the five-step check
(dangerous patterns → intent grammar → mode + verb → LLM analysis for RUN →
user prompt for the uncertain), and blocks a destructive command with a
Socratic hint instead of executing it. Two escape params exist:
`dangerous=i_know` and `batch=i_know` — they route the decision to the human,
they do not authorize it.

## Providers

**Ollama** supports local, local-routed (`:cloud` model forwarded by the local
server) and direct cloud (`OLLAMA_API_KEY`) use. **DeepSeek** replaces chat and
vision but has no `web_fetch`. Regardless of provider, **embedding** for the
wiki/RAG and skill matching goes through Ollama, so a local Ollama is a hard
dependency for those features.

**prompt cache** — the providers cache the prompt prefix (system prompt,
projectContext, conversation, tools). Anything volatile in that prefix
invalidates it, which is why the system prompt carries no dates/PIDs and why
projectContext is rebuilt only at compact/clear boundaries. A cache miss is
invisible: tests stay green, only latency and cost change.
