---
name: mycc-jargon-triologue
description: >
  Plain-language definitions of mycc's conversation-state vocabulary —
  triologue, livelog, backlog, letterbox, finale, tailslug, context populator,
  and brief() — plus
  the surrounding mechanics (TP constraint, compact/microCompact/autoCompact,
  ESC and neglected mode, wrap-up, recap). Use when one of these words appears
  in a user message, a log line, a doc or a source file and you need to know
  what it means in THIS project before touching the conversation code.
keywords: [triologue, livelog, backlog, letterbox, finale, tailslug, whisper, prompt line, transcript, compact, summary, neglected, esc, wrap-up, recap, brief, populator, projectContext, system prompt, tool result, triologue*, livelog*, backlog*, letterbox*, finale*, tailslug*, ctx-populator*, brief()*]
---

# mycc Jargon — Conversation State

## The two transcripts

**`triologue`** — the conversation state manager. Tracks message history,
runs compaction, drives hook conditions through `Sequence`, and produces hint
rounds. Since the layered refactor `src/loop/triologue.ts` is a thin facade
over `src/loop/triologue/`: `store.ts` (message array, token accounting,
project-context populators), `pending-tools.ts`, `compact.ts`, `wrap-up.ts`,
`brief.ts`, `recap-note.ts`, `truncate.ts`.

**`livelog`** — the in-memory `messages` array: the actual context window sent
to the LLM. It is truncated and summarized by compaction.

**`backlog`** — the append-only transcript file (`triologue-lead-{ts}.jsonl`),
never truncated while the session lives. It is the authoritative record used by
`/load`, `/history` and session archiving. Note the word does NOT mean "work
queue" here.

Both must satisfy the **TP constraint** (Triologue Parity): the role sequence
`system → user → assistant → tool → assistant → …`. Violations are auto-repaired
by `tp-fix.ts` (or thrown under `--debug-tp`).

## The three display lines

**`letterbox`** — the framed block that renders an agent's final reply of a turn,
with a timestamp header. Tool activity happens above it. Under DeepSeek the
letterbox strips the provider's internal markup first (see **dsml**).

**`finale`** — the closing segment of an agent's reply: the last paragraph before
the model stops, i.e. exactly what the letterbox prints last.

**`tailslug`** — a registry-checked token hung off the very END of the finale:
`#requestContinuation` ("I am not finished") or `#requestConclusion` ("this reply
closes a chapter"). Only the LAST non-whitespace content of the finale is a
tailslug; the same token quoted mid-sentence is ordinary prose. It is a
DECLARATION parsed by `parseTailSlug` (`src/utils/tail-slug.ts`) and audited
at STOP — it is NOT a skill keyword and is never matched or scored. Both tokens
stay in the model's context, the journal and the row's `content` verbatim; only
the closing one is rendered as a capsule tag by the WebUI. Grammar and per-surface
behaviour: `docs/loop/tail-slug.md`. Identifiers use the same vocabulary
(`END_TAIL_SLUGS` is the registry constant, `parseTailSlug` / `splitTailSlug`
the readers).

Related: the **prompt line** is where the user types (`agent >> `, `plan >> `,
`run cmd ! `); the **whisper line** is the subtle transient hint above it.

## `ctx-populator`

A **context populator** is a function returning a `Message[]` pair — typically a
`[System - …]` user block plus an assistant "Understood…" acknowledgment —
registered with `triologue.registerProjectContextPopulator(...)`.

Two channels feed the prompt prefix and they differ on exactly two axes:

| | system prompt | projectContext (populators) |
|---|---|---|
| Rebuilt | every LLM call | only at `compact()` / `clear()` (plus one startup build) |
| Acknowledged | no (a bare string) | yes (the pair carries the agent's own "Understood") |

Invariant: never call `rebuildProjectContext()` mid-conversation — a rebuild
outside a compact/clear boundary pays a full prompt-cache re-prefill and gains
nothing. Volatile content (date, PID) belongs in a populator, not the system
prompt, because the system prompt is recomposed every pass.

## `brief()`

The status/checkpoint tool. Its result carries a `[<hash>] OK` line, the user
sees the message, and it is the durable record of the stretch that follows it.
It is also a **recap anchor**: `recap` collapses the conversation back to a
`brief`, replacing everything after it with a note inside that brief's own tool
result. The note is overwritten, never stacked.

`recap` runs two concurrent LLM forks — the summary and a mindmap patch — so a
recap can silently add/update/delete ONE mindmap node.

## Context budget

**compact** — the umbrella word for shrinking the history. `microCompact`
summarizes small spans opportunistically; `autoCompact` fires once the running
estimate passes the **token threshold** (`TOKEN_THRESHOLD`, a soft budget aimed
at ~70–80 % of the model's max context). The compacted history is replaced by a
short summary pair.

## Interruption

**ESC** aborts the in-flight LLM call, skips queued tools and enters
**neglected mode**: the agent produces a text-only wrap-up and returns to the
prompt. **wrap-up** is that settling flow — the point at which the interrupted
run is reconciled and the turn is closed.
