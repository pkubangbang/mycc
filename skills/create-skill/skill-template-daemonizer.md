---
name: daemonizer-task
description: >
  Detailed description for RAG search. State WHAT the daemon does on each
  nudge (the actionable work), that it is SESSION-SCOPED (visible only to
  the one mycc instance whose session directory hosts it), and how it
  reports back. Cover the domain, the cron schedule, and keywords
  (daemonizer, service, cron, daemon, session-scoped, background, headless).

  Example: A session-scoped daemon that watches the caller's pending-work
  queue every 5 minutes and processes each item, reporting progress back to
  the calling mycc instance by session id. Use when a background worker
  must be private to one session and die with its caller. Covers: cron
  nudge handling, idempotent item processing, caller-liveness self-check,
  progress reporting via mail_to to the caller's session id.
  Token limit: < 800 tokens
keywords: [daemonizer, service, cron, daemon, session-scoped, background, headless, scheduled, tag1, tag2]
service: true
service_cron: "0/5 * * * *"
---

# [Daemon Task Name]

## Overview

Brief introduction: what background work this daemon does, what schedule
drives it (`service_cron`), and which mycc instance it reports to.

> **This is a DAEMONIZER skill — a session-scoped service.** Unlike a normal
> service skill (installed at user/project level and visible to every mycc
> instance), a daemonizer lives **inside one session directory**:
>
> ```
> <workdir>/.mycc/sessions/<sessionid>/.mycc/skills/<task>/SKILL.md
> ```
>
> It is loaded only by a mycc process whose working directory is that
> session directory, so it is **visible to exactly one mycc instance**
> (usually the current one that spawned it). It runs headless via
> `--daemon` and is materialized with two lifetime rules baked into its
> body: report progress to the caller by session id, and die when the
> caller dies.

## How a daemonizer differs from a service skill

| Aspect | Service skill | Daemonizer skill |
|--------|---------------|------------------|
| Location | `~/.mycc-store/skills/` or `<project>/.mycc/skills/` | `<workdir>/.mycc/sessions/<sessionid>/.mycc/skills/<task>/` |
| Visibility | Every mycc instance (user) / one project | **One session only** |
| Launch | `mycc --daemon <name>` from the project | `cd <workdir>/.mycc/sessions/<sessionid> && mycc --daemon <task>` |
| Reports to | configured recipient | the **caller**, by `<sessionid>` |
| Lifetime | independent of caller | **caller dies → daemon dies** (self-checked) |

Use a daemonizer when the background work is **private to one session** —
e.g. a helper this instance spawned for its own task, that must not leak
into other instances and must not outlive its caller.

## Location & Launch (the session-scoped mechanism)

The skill file is written to the **session directory's own** `.mycc/skills/`:

```
<workdir>/.mycc/sessions/<sessionid>/.mycc/skills/<task>/SKILL.md
```

It is picked up because the daemon is launched **with that session directory
as its working directory** — from there, the path IS the project-level
`.mycc/skills/` that the loader reads. Launch:

```bash
cd <workdir>/.mycc/sessions/<sessionid> && mycc --daemon <task>
```

The Coordinator spawns the Lead detached and exits immediately; the Lead
auto-loads `<task>` (because `service: true`) and, on every `service_cron`
tick, mails a `[Service nudge]` into its own mailbox.

## Materialized lifetime rules (baked into the body)

These two rules are written into the skill content itself — they are NOT
automatic:

### Rule 1 — Report progress to the caller by session id

Every nudge that does work reports back to the calling instance:

```
mail_to(name="<sessionid>/lead", title="daemon progress: <task>", content="...")
```

`<sessionid>` is the caller's session id (the same id in the launch path).
A second launch with the same role+workDir is refused, so there is exactly
one daemon per session+task.

### Rule 2 — When your caller dies, so will you

The daemon is **fully detached** (the Coordinator exits immediately), so
caller-death is NOT automatic. The skill body must **verify the caller's
liveness on every tick** and self-terminate when it is gone:

1. Read the caller's discovery `identity.json` (under
   `~/.mycc-store/discovery/`) for the caller's session id.
2. Check its heartbeat is fresh (younger than ~90 seconds).
3. If the caller is missing or the heartbeat is stale → send a final
   `mail_to("<sessionid>/lead")` farewell if still possible, then exit
   (stop the cron loop / let the process end).

Without this self-check a daemonizer whose caller has exited would keep
ticking forever — an orphan.

## On Each Nudge — Do This (the actionable workflow)

> **A daemonizer must be ACTIONABLE.** No human is at the terminal. Every
> nudge must tell the LLM exactly what to inspect, what to do, and how to
> report. Vague instructions ("monitor the system") produce a daemon that
> wakes, finds nothing concrete, and idles.

When woken by the cron nudge, follow this loop **in order**. Stop and idle
as soon as a step finds nothing to do.

### Step 0: Verify the caller is alive (Rule 2)
Check the caller's `identity.json` heartbeat (< ~90 s). If the caller is
dead → self-terminate. Do this FIRST, before any work.

### Step 1: Check for pending work
Name the EXACT signal — a directory, glob, or query:

```bash
# Example: list pending items for this session's task
ls -1 <workdir>/.mycc/sessions/<sessionid>/queue/ 2>/dev/null
```

If nothing is pending → report "nothing to do" to `<sessionid>/lead` and idle.

### Step 2: For each work item, do the action
One concrete action per item. Name the tools and decision logic.

### Step 3: Report progress (Rule 1)
`mail_to(name="<sessionid>/lead", ...)` with a per-item summary.

### Step 4: Consume & idle
Consume each item (delete/move to `done/`) so the next tick is idempotent.
Then idle until the next nudge.

## Common Pitfalls

### Pitfall 1: Assuming caller-death kills the daemon
**Problem:** The skill relies on "when my caller dies, so will you" as if it
were automatic. It is not — the daemon is detached.
**Solution:** Step 0 must actively check the caller's heartbeat and
self-terminate; the rule is materialized in the body, not granted by the OS.

### Pitfall 2: Writing to a user/project skill path
**Problem:** Installing the daemonizer at `~/.mycc-store/skills/` makes it
visible to every instance — defeating session-scoping.
**Solution:** Always write to `<workdir>/.mycc/sessions/<sessionid>/.mycc/skills/<task>/`.

### Pitfall 3: Not actionable
**Problem:** "Monitor the queue" with no exact path/glob.
**Solution:** Step 1 names an exact signal; Step 2 names exact tools.

### Pitfall 4: Re-processing items
**Problem:** Items never consumed → each tick redoes them.
**Solution:** Step 4 consumes each item; the loop is idempotent.

### Pitfall 5: Depending on human input
**Problem:** Calling `question`/`hand_over`. In daemon mode `question()`
auto-replies with its `onEsc` default — the prompt is silently skipped.
**Solution:** Never depend on human input; use self-contained defaults.

## Verification Checklist

- [ ] File is at `<workdir>/.mycc/sessions/<sessionid>/.mycc/skills/<task>/SKILL.md`
- [ ] Frontmatter has `service: true` and `service_cron`
- [ ] `keywords` include `daemonizer, service, cron, session-scoped, background, headless`
- [ ] Step 0 verifies caller liveness (identity.json heartbeat < ~90 s) and self-terminates
- [ ] Step 1 names an EXACT pending-work signal
- [ ] Step 2 names EXACT tools + decision logic
- [ ] Step 3 reports via `mail_to("<sessionid>/lead")`
- [ ] Step 4 consumes items (idempotent loop)
- [ ] No dependency on human input
- [ ] Launched via `cd <workdir>/.mycc/sessions/<sessionid> && mycc --daemon <task>`
