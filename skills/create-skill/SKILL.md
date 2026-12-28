---
name: create-skill
description: >
  Use when the user asks to create a new skill — "create a skill for X",
  "I need a skill to handle Y", "make a skill for Z", "make this knowledge
  reusable". This is the meta-skill that walks the whole skill-creation
  pipeline: gather requirements (domain, problem, type), research the topic
  via web_search / wiki_get / skill_load, pick the right template from six
  types (process, reference, lesson, hookish, service, daemonizer), write
  frontmatter +
  body, save under .mycc/skills/ or ~/.mycc-store/skills/, and verify
  against a quality checklist. Covers frontmatter best practices —
  function-first description (< 800 tokens) for RAG semantic search,
  keyword + jargon* selection for discoverability, and the `when` field
  grammar for hookish triggers — plus naming conventions, file-location
  choice, reload semantics (project-level is watched; user-level needs
  /skills build or a restart), anti-patterns, and iteration on feedback.
  Do NOT use for automatic knowledge distillation after tasks — only when
  the user explicitly asks to capture knowledge as a skill.
keywords: [skill, create, new, template, documentation, knowledge, meta, process, reference, lesson, hookish, service, daemon, cron, scheduled, background, headless, frontmatter, RAG, "best practice", discoverability, reusable, condition, expression, when, hook, trigger, jsep, evaluator]
---

# Creating Effective Skills

Use this skill when the user asks to create a new skill. **NOT** for automatic
knowledge distillation after tasks — only when explicitly requested.

## Hard rules (read first)

1. **Type before prose.** Decide the skill type from the table *before*
   writing a single sentence — the template dictates section order.
2. **Function-first description.** The `description` field opens with what
   the skill does for the reader and when to reach for it; trigger mechanics
   are demoted to a trailing "Fires when…" clause (see below for examples).
3. **Reload truth.** After writing the file, state plainly whether it is
   live: project-level → live now; user-level → needs `/skills build` or a
   mycc restart. Never imply a user-level skill is already loaded.
4. **Examples, not abstractions.** Every principle in the body carries a
   concrete example or code snippet; abstract advice ("write good code") is
   a defect, not content.

## Skill Types

| Type | Use for | Template |
|------|---------|---------|
| **Process** | Step-by-step workflows, procedures | `skill-template-process.md` |
| **Reference** | Lookup info, formats, configurations | `skill-template-reference.md` |
| **Lesson** | Captured lessons learned from experience | `skill-template-lesson.md` |
| **Hookish** | Auto-triggering skills based on conditions (hooks) | `skill-template-hookish.md` |
| **Service** | Long-lived headless background workers run via `--daemon` (cron-scheduled or event-driven) | `skill-template-service.md` |
| **Daemonizer** | A **session-scoped** service: lives at `<workdir>/.mycc/sessions/<sessionid>/.mycc/skills/<task>/SKILL.md`, visible to one mycc instance only; reports to the caller by session id and dies when the caller dies | `skill-template-daemonizer.md` |

Read the template file to understand the structure for the chosen type.

> **Service skills must be ACTIONABLE.** A service skill runs headless via
> `--daemon` with no human to redirect it, so every cron nudge / external
> mail must tell the LLM exactly what to inspect, what to do, and how to
> report. Vague instructions ("monitor the system") produce a daemon that
> wakes, finds nothing concrete, and idles. Use the
> `skill-template-service.md` template and make Step 1 name an exact
> pending-work signal, Step 2 name exact tools + decision logic, and Step 4
> consume each item so the loop is idempotent.
>
> **Vague (bad):** "Periodically check the issue tracker and handle issues."
> **Actionable (good):**
> 1. **Signal:** run `gh issue list --label daemon-ready --state open`; if the
>    output is empty, `brief(confidence=5)` and stop.
> 2. **Decide:** for each issue number, read the body with `gh issue view <n>`;
>    skip any issue already carrying a `daemon-claimed` comment.
> 3. **Act:** claim with `gh issue comment <n> --body "daemon-claimed"`, then
>    do the work the body specifies.
> 4. **Consume:** on success close with `gh issue close <n>` so the next cron
>    tick does not re-process it; on failure comment the error and leave open.

## Creation Process

1. **Gather requirements** — domain/topic, problem it solves, type, existing resources.
2. **Research** — `web_search` for current info, `wiki_get` for project knowledge, `skill_load` to check similar skills.
3. **Select template** — from the table above.
4. **Write the skill** — frontmatter + content (see below).
5. **Add quality content** — be specific, show examples, document pitfalls. See [Writing Quality Content](./writing-quality-content.md) for detailed guidance.
6. **Create the file** — in `.mycc/skills/`. See [File Organization](./skill-file-organization.md) for single-file vs folder structure.
7. **Verify** — check against the checklist below.
8. **Reload mycc** — see [Reloading the new skill](#reloading-the-new-skill). A user-level skill does not take effect until mycc is restarted; say so explicitly in your final report instead of implying it is live.
9. **Present to user** — show the skill, ask for feedback.
10. **Iterate** — refine based on feedback.

## Reloading the new skill

A skill file is read from disk by the loader, but **the running process does not
always pick it up**. State the truth about the location you chose:

| Where the skill was created | Visible to the current session? | How it becomes available |
|---|---|---|
| Project `.mycc/skills/` (single file or `<name>/SKILL.md`) | Yes — the loader watches this directory recursively | Saved file is loaded by the watcher; `skill_load(name="...")` then works |
| User `~/.mycc-store/skills/` (single file or `<name>/SKILL.md`) | **No** — user skills are loaded once at startup and are *not* watched | **Restart mycc** (start a new instance); the skill appears in the new session's `skill_search`/`skill_load` |
| Built-in `skills/` (ships with the package) | No | New process, or ship it with the package |

Rules:

- **Never claim a user-level skill is loaded.** After writing one, verify the
  frontmatter parses (e.g. run gray-matter on the file) and tell the user
  plainly: "written to `~/.mycc-store/skills/<name>/SKILL.md`; it becomes
  available after restarting mycc."
- A failed `skill_load` / empty `skill_search` for a file you just wrote under
  `~/.mycc-store/skills/` is **expected**, not a format bug — check the
  location and startup rule before touching the file.
- `/skills build` reloads skills from disk inside a running session (project
  and user roots); recommend it when the user wants the skill available
  without a restart.
- Hookish skills additionally need their `when` condition compiled in the
  process that loads them (`skill_compile`); a restart re-compiles, so a
  restart is also the clean way to re-arm a changed trigger.

## Frontmatter (Required)

```yaml
---
name: skill-name
description: >
  Detailed description for RAG search. Cover main concepts, use cases,
  related keywords. Explain when to use. Include synonyms.
  Token limit: < 800 tokens
keywords: [tag1, tag2, tag3]
when: trigger condition (only for hookish skills)
---
```

- `description` is for **RAG search**, not a brief summary. Cover concepts and use cases, include related keywords naturally, stay under 800 tokens.
- `keywords` aid discoverability via `skill_search`.
- A keyword ending in `*` (`backlog*`) is a **jargon**: it declares a word with a
  project-specific meaning, and every jargon is published to the agent as a
  vocabulary list at startup. Use it for a term the agent must notice when the
  user says it; still declare the plain word for `skill_search`, and never star
  a generic English word (`tool*`, `plan*`) — the published list would match
  ordinary conversation and bury the real vocabulary.

> **⚠️ Lead with FUNCTION, not mechanics.** The `description` is surfaced to
> the agent (and the user) in `[HINT] New relevant skills:` nudges, so its
> framing directly shapes how the skill is understood and reached for. Open
> with one sentence stating **what the skill does for the user/agent and when
> to reach for it** — the *function*. Demote internal trigger mechanics
> (guards, counters, hook actions, `session.count(...)` predicates, scoping)
> to a trailing clause ("Fires when…"). Keep all factual content — reorder,
> don't delete.
>
> **Bad (mechanics-first):**
> > Hookish skill that fires when `brief` confidence is 10 and guards against
> > finishing without edits by checking `session.count('edit_file') > 0`…
>
> **Good (function-first):**
> > Distills a finished task into a reusable lesson so the next session does
> > not re-derive it. Use when the agent has just completed non-trivial work
> > and wants to capture what was learned. Fires before a `brief(confidence=10)`
> > when the session contains real edits.
>
> The bad version teaches the reader the skill's plumbing; the good version
> teaches its purpose. Both contain the same facts — only the order differs.

### Hookish `when` field

The `when` field defines WHEN the skill triggers — it must contain ONLY the
trigger condition, NOT the actions to take. Be specific about timing and
conditions. Example: `before LLM finishes reply (no tool calls pending), if edit_file or write_file was used this session`.

The natural-language `when` text is compiled into a structured hook condition by
`skill_compile`. The compiled **condition expression** is a safe subset of
JavaScript evaluated via jsep (AST parsing, no `eval`/`Function`).

> **Writing a hookish `when` condition?** Read the full expression grammar,
> available functions, tool-spec syntax, and worked examples in
> [Condition Expression Reference](./condition-expression-reference.md).

## File Location

Create skills in `.mycc/skills/` (project-level, higher priority) or
`~/.mycc-store/skills/` (user-level, shared across projects). Prototype at
project-level; share by moving to user-level. For single-file vs folder
structure details, see [File Organization](./skill-file-organization.md).

## Naming Conventions

- Lowercase with hyphens: `tech-doc-writing.md` or `tech-doc-writing/SKILL.md`
- Be descriptive: `api-error-handling.md`, not `errors.md`
- Match name in frontmatter: filename/folder name and `name:` should match
- For folder-based skills: folder name is the skill name, entry file is `SKILL.md`

## Verification Checklist

- [ ] **Location**: saved to `.mycc/skills/` (project) or `~/.mycc-store/skills/` (user)
- [ ] **Naming**: lowercase-hyphenated; filename/folder matches frontmatter `name:`
- [ ] **Frontmatter**: `name`, `description` (< 800 tokens), `keywords` present
- [ ] **Description is function-first**: opens with what the skill does / when
      to reach for it; trigger guards, counters, and hook actions live only in
      a trailing "Fires when…" clause
- [ ] **Jargon starred sparingly**: only project-specific terms get `*`; generic
      words (`tool`, `plan`) stay plain
- [ ] **Template match**: section order follows the chosen skill-type template
- [ ] **Examples present**: every principle has a concrete example or snippet
- [ ] **Pitfalls documented**: common mistakes + fixes included
- [ ] **Hookish only**: `when` contains ONLY the trigger condition (no actions);
      `skill_compile` ran cleanly to produce the expression
- [ ] **Reload verified**: project-level → `skill_load(name=...)` returns the
      skill now; user-level → user told it needs `/skills build` or a restart
      (never claimed as live)
- [ ] No typos or grammar errors

## On-Demand References

These are kept in separate files so they only load when needed:

- [Writing Quality Content](./writing-quality-content.md) — how to be specific, show examples, document pitfalls
- [File Organization](./skill-file-organization.md) — single-file vs folder+SKILL.md structure, when to use each
- [Condition Expression Reference](./condition-expression-reference.md) — full hookish `when` expression grammar (jsep-based)

## Related Skills

- **`environment-detection`** (`skill_load(name="environment-detection")`) — list project-level and user-level skills, explains layer priority ordering