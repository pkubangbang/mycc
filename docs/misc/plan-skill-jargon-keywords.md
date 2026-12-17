# Plan — Jargon keywords in skill files (`backlog*`) + mycc jargon skill set

> **Status:** Implemented — `loader.getSkillJargons()` (`src/context/shared/loader.ts`) and `buildSkillJargonMessages()` (`src/loop/populators/skill-jargon.ts`) publish the merged jargon list to the lead and every teammate at each projectContext rebuild. The five built-in jargon skills ship as flat files `skills/mycc-jargon-{loop,triologue,team,runtime,knowledge}.md`, not as `skills/<name>/SKILL.md` directories.

## 1. What is being added

**(a) Jargon keywords.** A skill's frontmatter `keywords:` list may contain a **jargon**: a
keyword whose whole value matches `/.+\*$/` (e.g. `backlog*`). Jargons are **declarative
only**. Nothing in the matching pipeline changes. At every projectContext rebuild the full,
uncapped list of jargons declared by all loaded skills is published to the lead **and** every
teammate, so the agent knows these words carry a project-specific meaning and can search, ask,
or attend to them.

**(b) Five mycc jargon skill files.** The jargon mechanism is only useful if there is
vocabulary to declare. This plan authors five small built-in skills, each declaring a slice of
mycc's own jargon (20 terms, §4) with the definitions in the body so a search leads to an
answer.

Explicitly **out of scope** (decided with the user): no shared helper module, no change to
`getSkillKeywords()`, no change to `scoreSkills` or `skill_search`, no COLLECT short-circuit,
no cap on the published list, no skill names in the published list.

## 2. Semantics

| Frontmatter | Stored in `Skill.keywords` | Effect |
|---|---|---|
| `code` | `code` | unchanged: exact-token match in the scorer |
| `backlog*` | `backlog*` (verbatim, as today) | **additionally** appears in the published jargon list |

1. **Detection is one regex**, `/.+\*$/` applied to the loaded keyword string. A bare `*` does
   not qualify (it needs at least one character before the star).
2. **The stored form is untouched** — the loader's frontmatter parsing already keeps the raw
   string, so nothing there changes.
3. **Every jargon is published, with no cap.** A long list is the project's own declaration;
   truncating it would silently hide vocabulary the agent is supposed to know.
4. **The list is words only** — no owning skill name. The agent learns the vocabulary and
   decides what to do with it.
5. **An empty list returns no messages** — zero tokens for a project declaring no jargons.

### Consequence to respect when authoring a jargon skill

Because the scorer still compares keywords literally (§7), a skill declaring ONLY `backlog*`
is **not** found by `skill_search("backlog")` — the literal keyword `backlog*` is not the
token `backlog`. Every jargon skill therefore also declares **plain single-word keywords** for
the same vocabulary. Two matched keywords are needed to clear the strict `score > 10` gate
(one keyword at weight 10 does not pass), so each skill declares several.

## 3. Code changes (three files touched)

### Step 1 — `src/context/shared/loader.ts` — one method (~10 lines)

```ts
getSkillJargons(): string[]
```

Collect every `Skill.keywords` entry matching `/.+\*$/` into a `Set<string>`; return
`[...set].sort()`. Deduplicated and sorted so the output is byte-stable between rebuilds —
an unstable order would invalidate the prompt-cache prefix for no benefit. No cache field: the
method runs only at projectContext rebuild boundaries (compact/clear), so recomputing is
cheaper than owning a cache plus its reset points. JSDoc states the invariant that holds now
(what a jargon is; that it is published as vocabulary only).

### Step 2 — `src/loop/populators/skill-jargon.ts` — one exported builder

```ts
export function buildSkillJargonMessages(jargons: string[]): Message[]
```

`jargons.length === 0` → return `[]` (the zero-cost no-op shape used by
`buildWikiDomainsMessages`). Otherwise one user + one assistant pair:

```
[System - Skill Jargon]

The following words are jargons which carry specific meanings in this project's context.
Attend to them: when one appears in the conversation, search the skills for more information
instead of assuming their meaning.

- backlog*
- triologue*
- crossroad*
```

No truncation, no per-line skill annotation. Assistant acknowledgement: `Understood. These
words are jargon with project-specific meanings; I will search the skills when one appears.`
Static and disk-free (the data is passed in), so it cannot break the prompt-cache prefix
between rebuilds.

### Step 3 — register in both scopes (two one-line edits)

- `src/loop/agent-repl.ts`, beside `buildWikiDomainsMessages` (line 499):
  ```ts
  triologue.registerProjectContextPopulator(() => buildSkillJargonMessages(loader.getSkillJargons()));
  ```
- `src/context/teammate-worker.ts`, same place (line 203), with `silentLoader`.

Ordering verified: lead `loader.loadAll()` runs at `agent-repl.ts:181`, before the populator
registration block; child `silentLoader.loadAll()` runs at `teammate-worker.ts:992`, before
`teammateLoop` builds the triologue. No manual `rebuildProjectContext()` is added anywhere —
that call is licensed only at compact/clear boundaries (`pitfall` domain).

## 4. The five jargon skill files

The jargon set is **fixed by the user** — 20 terms, verbatim:

```
crossroad*  autofly*  hint-round*  slash-cmd*  hook*
triologue*  livelog*  backlog*  letterbox*  ctx-populator*  brief()*
teammate*  lead*  goal*  peer*  filesync*  hand-over*
daemon*  dsml*  pitfall*
```

Plain (`skill_search`) keywords are NOT restricted to this list: they are never published in
the populator, so each file keeps a broad plain list (≥2 matches are needed to clear the
`score > 10` gate).

Two notes on the stem spellings, honoured as given:

- `hint-round*`, `slash-cmd*`, `ctx-populator*`, `brief()` are code/CLI-style spellings; prose
  talks about "hint round", "slash command", "project-context populator", "brief". Published
  verbatim they still teach the concept — and since no matcher change is in scope, the list is
  a declaration, not a trigger. Their plain keywords carry the prose spellings.
- `brief()*` renders literally as `brief()*` in the list (the regex `/.+\*$/` accepts the
  parentheses).

All five files are flat reference skills in the built-in layer, `skills/mycc-jargon-<slice>.md`
(not `skills/<name>/SKILL.md` directories). Each is short: a definition table, no procedures.

### 4.1 `skills/mycc-jargon-loop.md`

- **Jargons (5):** `crossroad*` `autofly*` `hint-round*` `slash-cmd*` `hook*`
- **Plain keywords:** `[loop, state, prompt, collect, llm, hook, tool, stop, await, slash, command, turn, autofly, streak, crossroad, hint, round]`
- **Body:** the states `PROMPT` / `COLLECT` / `LLM` / `HOOK` / `TOOL` / `STOP` / `AWAIT` /
  `SLASH`, one line each; `hook` = the HOOK stage plus hookish skills (a `when` compiled into a
  condition, evaluated over `Sequence`, actions `block` / `replace` / `inject_before` /
  `inject_after` / `message` / `compact`); `crossroad` = turning-word detection that forks
  alternative continuations and keeps the prompt cache, surfacing a crossroad card;
  `autofly` = the gate at PROMPT entry that switches auto mode on once the turn's LLM-stage
  `streak` reaches the threshold (default 3); `hint round` = the extra LLM round on confusion
  that yields a `focus_on` captured as `lastHintFocus`; `slash-cmd` = a `/`-prefixed command
  that bypasses the LLM (PROMPT routes `/` to SLASH).

### 4.2 `skills/mycc-jargon-triologue.md`

- **Jargons (6):** `triologue*` `livelog*` `backlog*` `letterbox*` `ctx-populator*` `brief()*`
- **Plain keywords:** `[triologue, livelog, backlog, letterbox, whisper, prompt line, transcript, compact, summary, neglected, esc, wrap-up, recap, brief, populator, projectContext, system prompt, tool result]`
- **Body:** `triologue` = the conversation state manager, a thin facade over `store.ts` /
  `pending-tools.ts` / `compact.ts` / `wrap-up.ts` / `brief.ts` / `recap-note.ts` /
  `truncate.ts`; `livelog` = the in-memory message array (the real context window) versus
  `backlog` = the append-only JSONL record that is never truncated; the TP constraint and
  `tp-fix`; `letterbox` = the framed final reply block, alongside the whisper line and the
  prompt line; `ctx-populator` = a projectContext provider returning a `Message[]` pair with an
  "Understood…" ack, rebuilt only at compact/clear — unlike the system prompt, which is
  recomposed on every LLM call; `brief()` = the status tool whose result carries a `[hash] OK`
  line and acts as a durable checkpoint. Also: compact / microCompact / autoCompact, ESC /
  neglected mode, wrap-up, and the brief-result line shared through `recap-note.ts`
  (cross-reference §4.5 for the mindmap-patch side of the knowledge line).

### 4.3 `skills/mycc-jargon-team.md`

- **Jargons (6):** `teammate*` `lead*` `goal*` `peer*` `filesync*` `hand-over*`
- **Plain keywords:** `[teammate, lead, team, child, ipc, mail, broadcast, issue, todo, pinned, steering, question, peer, wire, remote, filesync, share, hand_over]`
- **Body:** `lead` = the single top-level agent of an instance; `teammate` = a child process it
  spawns (`tm_create`), own context, shared session dir, driven by `mail_to` / `broadcast` /
  `issue_*`; `goal` = a **pinned todo carrying a `preventStop` guard** — while its condition
  holds the turn cannot end; `peer` = a separate local mycc instance (vs `remote` = another
  machine over the wire, vs `compose` = a declarative topology file); `filesync` = shared-folder
  sync over the peer wire (`--share <id>`, `sync-*` frames, all members read-write);
  `hand_over` = the popup-terminal tool that blocks for real human TTY interaction
  (passwords, sudo, TUIs). Also `AgentContext` / `ParentContext` / `ChildContext`, IPC,
  mail vs broadcast, issue vs todo, steering notes.

### 4.4 `skills/mycc-jargon-runtime.md`

- **Jargons (2):** `daemon*` `dsml*`
- **Plain keywords:** `[daemon, service, cron, headless, auto, provider, ollama, deepseek, dsml, markup, letterbox, embedding, grant, intent, judge, mode, plan, threshold]`
- **Body:** `daemon` = detached headless mode (`mycc --daemon <skill>`, forces auto mode); a
  skill declaring `service: true` + `service_cron` runs as a service and receives cron-driven
  self-nudge mail (canonical example `lfplater-skill-manager`); `dsml` = DeepSeek's internal
  markup (`<ds_safety>`, `<ds_thinking>`, tool-call blocks) stripped by `stripInternalMarkup()`
  before the letterbox renders. Also: auto vs plan mode, the grant system and intent language,
  `Ollama` local vs local-routed vs cloud, `DeepSeek`, embedding always via Ollama, prompt
  cache and what breaks its prefix.

### 4.5 `skills/mycc-jargon-knowledge.md`

- **Jargons (1):** `pitfall*`
- **Plain keywords:** `[pitfall, wiki, rag, domain, mindmap, recall, longtext, knowledge, lesson, trigger, learn-from-past]`
- **Body:** `pitfall` = the wiki domain holding lessons keyed by trigger (three parts: trigger
  condition / what went wrong / what holds now); `learn-from-past` writes it after successful
  tasks, the `plan-quality` hook reads it before a plan is given. Also the surrounding
  knowledge surfaces, since a one-word file should still answer: `mindmap` (tree compiled from
  `MYCC.md`, queried with `recall`), the wiki (`wiki_prepare` → `wiki_put`, `wiki_get`),
  registered `domain` names, and `longtext` (oversized tool results dumped and summarized by
  `read_read`).

### 4.6 One cross-reference edit

`skills/mycc-self-awareness/SKILL.md` gets a single line in its "Sibling references" area:
for developer-level vocabulary inside the mycc checkout use `mycc-jargon-*` (this file stays
the end-user tutor for users in other projects). Its `keywords` list is unchanged.

## 5. Docs

- `docs/tools/dynamic-loading.md` — next to the Skill interface block: `keywords` may carry
  `word*` jargons, what that means, and the plain-keyword-alongside convention from §2.
- `docs/tools/skill-visibility.md` — a short subsection: this is the one deliberate exception
  to "skills are opaque" — the jargon *words* are published; skill names and content are not.
- `skills/create-skill/SKILL.md` — one bullet under frontmatter guidance: use `word*` for
  domain vocabulary the agent must notice, keep a plain keyword for the same word, and do not
  star a generic English word.
- `MYCC.md` — extend the "Skill Suggestion" paragraph with the jargon declaration + populator,
  and add the five `mycc-jargon-*` skills to the Built-in Skills Reference.
- `pitfall` wiki entry via `wiki_prepare` / `wiki_put`: a `*`-suffixed keyword is a declaration
  only — the scorer still compares it literally, so populator + a plain keyword is what makes
  the word both visible and searchable.

## 6. Tests

| File | Cases |
|---|---|
| `src/tests/loop/prompt-populators.test.ts` | `buildSkillJargonMessages([])` → `[]`; non-empty → exactly a user+assistant pair; user content contains `[System - Skill Jargon]`, the jargon verbatim (`backlog*`), and the instruction sentence; a 100-entry list renders all 100 bullets (no truncation); no skill name appears |
| loader test (extend the existing loader/hot-reload test file) | skills loaded with `keywords: [backlog*, code]` → `getSkillJargons()` returns exactly `['backlog*']`; the same jargon declared by two skills appears once; a bare `*` keyword is not reported; output is sorted; a project with no jargons returns `[]` |

No scoring arithmetic is involved, so no truth table is needed. Existing suites must stay
green: no existing function changes behaviour.

## 7. Accepted residuals

- **`skill_search("backlog")` does not score a skill that declared only `backlog*`.**
  `scoreSkills` compares keywords literally. Mitigated by §2's authoring convention (declare
  the plain word too) and by the semantic boost; widening the matcher is a separate decision.
- **`getSkillKeywords()` still shows `backlog*` to the extractor** — unchanged on purpose; the
  token is a real keyword owned by a skill.
- **Populator staleness** — a jargon added mid-session appears at the next compact/clear, the
  same contract as every other projectContext populator.
- **Uncapped list size** — 20 jargons in the shipped set; a project declaring hundreds pays
  that many lines at each rebuild. Accepted deliberately: a silently dropped jargon is worse
  than a long list.
- **No policy on stem length or spelling** — `a*` is a useless declaration; code-style stems
  teach the concept without prefix-matching prose. Treated as an authoring smell, mentioned in
  `create-skill`, not enforced.
- **No change** to `src/types.ts`, IPC, the wiki skill document, or any scoring code.

## 8. Execution order

1. `loader.getSkillJargons()` → 2. `buildSkillJargonMessages()` → 3. two registrations →
4. five `mycc-jargon-*` skill files → 5. `mycc-self-awareness` cross-reference → 6. docs →
7. tests. Gate: `pnpm lint` + `pnpm test`.
