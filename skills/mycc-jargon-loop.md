---
name: mycc-jargon-loop
description: >
  Plain-language definitions of the mycc agent-loop vocabulary — agent loop,
  routine, crossroad, autofly, hint round, slash command, and hook — plus the
  loop's stages (PROMPT, COLLECT, LLM, HOOK, TOOL, STOP, AWAIT, SLASH) and how
  turn, chat and session differ. Use when a word from this group appears in the
  user's message, a log line, a doc, or a source file and you need to know what
  it means in THIS project before acting on it.
keywords: [loop, state, routine, agent loop, prompt, collect, llm, hook, tool, stop, await, slash, command, turn, chat, autofly, streak, crossroad, hint, round, condition, sequence, agent-loop*, crossroad*, autofly*, hint-round*, slash-cmd*, hook*]
---

# mycc Jargon — The Agent Loop

The **agent loop** (also called the **routine**) is a state machine, not a
`while (true)`. One pass runs the stages below; the loop as a whole is the
ordered sequence of those passes, driven by `src/loop/state-machine.ts`.

## Stages

| Stage | What it decides |
|-------|-----------------|
| `PROMPT` | Show the prompt and block for input, or (in auto mode / with a pending initial query) continue straight to `AWAIT`/`WAIT`. Also the autofly gate. |
| `COLLECT` | Pre-LLM pipeline: drain teammate questions, mail, steering notes, uploads; run the hint round; todo/brief nudges; proactive skill discovery (step 6). |
| `LLM` | Build the system prompt, call the provider with retry, handle proactive compaction. |
| `HOOK` | After the reply, before tools: augment calls with metadata and evaluate hookish conditions; may block, replace, inject, message or force a compact. |
| `TOOL` | Execute the (possibly modified) tool calls sequentially. |
| `STOP` | No tool calls: run stop guards (`preventStop`), end-keyword and zero-guard checks, await teammates. |
| `AWAIT` | Wait for external input (user, mail, teammate status) without a tool call. |
| `SLASH` | A `/`-prefixed command from the user, handled without the LLM. |

## Jargon

**`agent-loop`** — the whole state machine and the module that drives it
(`src/loop/state-machine.ts`). Every other word on this page is a part of it.

**`routine`** — an older name for the same thing: the ordered steps of one pass
through the loop. Source comments and older docs still say "routine"; read it as
"the agent loop".

**`crossroad`** — turning-word detection. When the draft reply reaches a phrase
that signals a fork ("However", "但是"), the loop forks alternative
continuations, picks the better path, and keeps the prompt cache warm. Runs in
the HOOK stage (`src/loop/crossroad.ts`); a detected crossroad can also surface
a crossroad card to the WebUI. Disable with `--disable-crossroad` when it fires
on a legitimate mention of a turning word.

**`autofly`** — the gate that switches **auto mode** on by itself. It arms when
there is a trigger (`--debug-autofly` or an active peer channel) and the
current turn has accumulated enough momentum. Evaluated at `PROMPT` entry.
A related config flag is `--autofly=N` for the stage streak threshold.

**`streak`** — the momentum `autofly` counts: the number of **LLM stages in
the current turn**, reset to 0 at `PROMPT` entry, `+1` per completed LLM stage.
The default threshold is 3. It is strictly per-turn; ESC resets it to 0.

**`hint-round`** — an extra LLM round injected when the agent looks stuck. The
Confusion Index (see below) crossing its gate starts a hint round whose output
carries a `focus_on` value; that value is captured as `turn.lastHintFocus` and
feeds the next skill-discovery pass.

**`slash-cmd`** — a `/`-prefixed command typed at the prompt (`/help`,
`/compact`, `/load`, `/mode`, `/plan`, `/mindmap`, `/reload`, …). `PROMPT`
routes it to `SLASH`, so it never reaches the LLM and costs no tokens. `/help`
lists the live set.

**`hook`** — two meanings, both this project's:
1. the `HOOK` stage — the interception point between the LLM reply and tool
   execution.
2. a **hookish skill** — a skill with a `when:` frontmatter field, compiled by
   `skill_compile` into a structured condition (never `eval`; a jsep AST is
   walked), evaluated against a `Sequence` of the current turn/session. Its
   action is one of `block`, `replace`, `inject_before`, `inject_after`,
   `message`, `compact`.

## Confusion Index

A metric for how stuck the agent is: `+1` per assistant reply, `0` for
exploration tools, `-1` for action tools, `+2` per tool error, `+1` for
repetition. At the gate (default 10) the lead runs a hint round; a teammate
mails the lead for guidance instead.

## Words that are NOT jargon

`turn` / `chat` / `session` are ordinary English at their surface, but they are
turned into a precise triad elsewhere: **turn** = one user query to the next;
**chat** = one LLM reply including all its tool calls; **session** = the
livelog lifetime, from start (or last compact) to the next compact or restart.
