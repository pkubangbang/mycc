---
name: learn-from-past
description: >
  When you mark a task complete with `brief` confidence 10, offers you a
  one-line yes/no choice to save that experience as a reusable skill for
  later: **yes** drops a pointer doc in `.mycc/lfplater/` AND lazy-starts the
  consumer daemon (checking `peer_list` first, launching `mycc --daemon
  learn-from-past --skip-healthcheck` only if none is live); **no** declines
  and you continue. The SAME skill is also the consumer: launched with
  `--daemon learn-from-past`, its `service_cron` (every 10 min) reads each
  `.mycc/lfplater/` file, searches for existing skills via `skill_search`,
  creates new skills (via the `create-skill` workflow) or optimizes existing
  ones (via `edit_file`), merges duplicates conservatively, deletes consumed
  lfplater files, and reports back via `mail_to` — the closed knowledge-capture
  loop in ONE skill. Use this to preserve a successful experience at the moment
  of success, before context moves on and it is lost. The capture hook fires
  only on `brief` confidence=10, in normal (non-plan) mode, after 5+ completed
  turns this session, and only when real work tools (`edit_file`/`write_file`/
  `bash`) were used at some point this session — so plan-mode confidence,
  premature optimism, and read-only sessions do not trigger it. The capture
  hook uses a non-blocking message action that injects a REMINDER the agent
  sees on its next round; the message is autonomy-supportive (affirms the
  user's freedom to decline; frames the experience as already-owned value at
  risk of being lost).
keywords: [learn, past, experience, success, skill, create, optimize, lfp,
  summary, capture, knowledge, distill, brief, confidence, completed,
  reusable, lesson, lfplater, deferred, autonomy, nudge, suggestion, preserve,
  skill-manager, background, autonomous, headless, closed-learning-loop,
  daemon, periodic, service, cron, merge, review, mail_to, peer, cross-instance]
when: "after brief is called with confidence 10 (100%), if not in plan mode, total completed turns (totalTurns()) is at least 5, and work tools (edit_file, write_file, or bash) were used at any point in this session, suggest the agent to ask the user whether to summarize the successful experience into a reusable skill"
service: true
service_cron: "*/10 * * * *"
---

# Learn From Past (LFP)

## Purpose

When the agent completes a task and reports it via `brief` with confidence=10
(100%), this hook suggests the agent offer the user a quick choice to preserve
the successful experience as a reusable skill. Successful experiences are
valuable but easily lost as context moves on — this hook proactively nudges
knowledge capture at the moment of success.

## Trigger

Fires after `brief` is called when ALL of these are true:

- `call.args.confidence == 10` — the agent reported 100% certainty (completed task)
- `!isPlanMode()` — not in plan mode (planning ≠ completing)
- `totalTurns() >= 5` — at least 5 completed turns this session (real work, not premature optimism). Uses `totalTurns()` (completed STOP→PROMPT cycles) instead of `session.count()` so the gate survives compaction — `session.count()` resets to 0 on compaction, which would wrongly suppress the hook in long sessions that compacted mid-flight.
- `session.count('edit_file') > 0 || session.count('write_file') > 0 || session.count('bash') > 0` — real work tools used at any point in this session (session-scoped, not turn-scoped)

These guards prevent false triggers from:
- **Plan-mode confidence** ("confident about my plan" is not task completion)
- **Defensive confusion gaming** (confidence=10 reduces confusion index by 2; the LLM may use it just to lower confusion)
- **Premature optimism** (reporting confidence=10 after 1-2 calls)
- **Read-only sessions** (only read/search/recall used — nothing to summarize)

> **Why session-scoped, not turn-scoped:** the confidence=10 brief that marks
> task completion often happens in a turn with NO work tools (e.g. a turn that
> only calls `brief` to report the result of edits made in an *earlier* turn).
> Checking only the current turn would miss these completions. Session-scoped
> counting (`session.count(...)`) persists across turn boundaries, so the hook
> fires whenever real work happened *anywhere* in the session.
>
> **Why the threshold uses `totalTurns()` but the work-tool guard uses
> `session.count(...)`:** they answer different questions. The threshold
> ("has enough work happened to be worth a prompt?") must survive compaction,
> so it uses `totalTurns()` (completed STOP→PROMPT cycles, which compaction
> does NOT reset). The work-tool guard ("did any real tool run at all?")
> is intentionally session-scoped for the reason above — and its compaction
> fragility is acceptable: if a compaction wiped the session tally mid-flight,
> `totalTurns() >= 5` still guarantees we're deep enough into a real session
> that work almost certainly happened, so the worst case is a missed reminder
> (false negative), never an unwarranted one (false positive).

## Action

`message` — the weakest, non-blocking hook action. Injects a REMINDER note into
the conversation that the agent sees in its next round. The message is
autonomy-supportive and affirms the user's freedom to decline.

The injected message instructs the agent to ask the user a **binary** choice:
**yes / no**. See the [Hook Message](#hook-message) section below.

## Hook Message

The following message is injected as a REMINDER note:

```
[REMINDER] A task was just reported complete (brief confidence=10). The experience you just built is valuable and already yours — but it's easy to lose once this context moves on.

You MUST offer the user a quick binary choice to preserve it (unless you have already asked for this task, the user recently declined a similar offer, or the work was genuinely trivial/read-only). Ask the user — in ONE line — whether to:
1. **yes** — drop a pointer doc in `.mycc/lfplater/` capturing this success, then ensure the consumer daemon is running (check `peer_list`; launch `mycc --daemon learn-from-past --skip-healthcheck` if none is live) to distill it into a reusable skill later
2. **no** — decline summarizing and continue with the main task

Do NOT self-suppress this question with a vague judgment that the work "wasn't worth it." Ask at most once per completed task.
```

## Workflow: When the User Chooses

When the user responds to the binary choice, follow the branch below.

### Branch 1: yes — Defer to .mycc/lfplater/, then ENSURE the daemon runs

Two things must happen, in order. The pointer doc alone is NOT enough — a doc
in `.mycc/lfplater/` is inert until the consumer daemon drains it, and **no
daemon starts on its own**. This step closes that gap.

**Step 1 — Create the pointer doc.** Write a markdown file in `.mycc/lfplater/`
that captures enough context for the consumer daemon to process into a reusable
skill later. Do NOT create or optimize a skill inline — that is the daemon's
job, running asynchronously in the background.

**File naming**: `{timestamp}-{short-task-description}.md`
Example: `2026-07-13-153022-fix-bash-intent-validation.md`

**File template**:

```markdown
# LFP: {one-line task summary}

- **Date**: {ISO timestamp}
- **Task**: {what the user asked for — the original query or goal}
- **Outcome**: {what was accomplished — the successful result}
- **Key files**: {files that were read, edited, or created}
- **Key steps**: {the important steps taken, in order}
- **Approach that worked**: {the strategy or pattern that succeeded}
- **Pitfalls avoided**: {mistakes sidestepped or issues resolved}
- **Suggested skill name**: {a candidate skill name, lowercase-hyphenated}
- **Suggested skill keywords**: {3-5 keywords for skill_search discoverability}
- **Skill type**: {process / reference / lesson / hookish}
- **Notes**: {any additional context for future-you}
```

Create the file using `write_file`:

```
write_file(path=".mycc/lfplater/{timestamp}-{description}.md", content="...")
```

**Step 2 — Lazy-start the consumer daemon (THE CRITICAL STEP).** The capture
hook never launches the daemon itself, and `service_cron` does not create a
process on its own — the cron timer starts ONLY when mycc was launched with
`--daemon`. So after writing the doc you MUST make sure a consumer exists, or
the doc sits on disk forever:

1. **Check first.** Call `peer_list` and look for a live entry with
   `role: learn-from-past` (and `daemon: true`) on the SAME workDir.
2. **Launch only if none is live.** If no such peer is running, start it:

   ```
   bash(command="mycc --daemon learn-from-past --skip-healthcheck",
        intent="RUN SYSTEM TO start the learn-from-past consumer daemon")
   ```

   The daemon detaches, auto-loads THIS skill, and its `service_cron`
   (`*/10 * * * *`) drains `.mycc/lfplater/` every 10 minutes. `daemon-init.ts`
   dedups duplicate launches (same role + workDir), and the `peer_list` check
   above means you normally launch at most once per workDir — subsequent
   captures reuse the already-running daemon.
3. **Never claim automation you did not start.** If the launch fails or
   `peer_list` shows no live daemon afterwards, tell the user plainly: the
   experience is saved in `.mycc/lfplater/` but no daemon is running, so it
   will not be processed until one is started. Do NOT say "the skill-manager
   will process it" when you did not confirm a daemon is alive.

After both steps, briefly tell the user it's been saved (and whether the daemon
is now running) and return to the main task.

Example response (daemon confirmed running):
> Saved for later in `.mycc/lfplater/`, and the consumer daemon is running — it'll distill this into a reusable skill within ~10 minutes. Continuing with the main task.

Example response (no daemon could be started):
> Saved to `.mycc/lfplater/`, but no consumer daemon is running, so it won't be processed automatically. Run `mycc --daemon learn-from-past --skip-healthcheck` to drain it. Continuing with the main task.

### Branch 2: no — Decline Summarizing

Acknowledge the user's choice briefly and return to the main task. Do not
persist the suggestion or revisit it unless the user brings it up.

Example response:
> No problem — continuing with the main task.

## lfplater File Format

All deferred summary files live in `.mycc/lfplater/`. Each file is a standalone
markdown document following the template above. The consumer half of THIS skill
— a headless mycc instance launched with `mycc --daemon learn-from-past` —
processes these files asynchronously (see the daemon workflow below):

1. Reads each `.mycc/lfplater/` file
2. Searches for existing skills via `skill_search`
3. Creates new skills (via the `create-skill` workflow) or optimizes existing
   ones (via `edit_file`), merging duplicates conservatively
4. Deletes consumed lfplater files
5. Reports completion back to the sender via `mail_to`

This keeps the knowledge-capture loop closed without interrupting the user's
main-task flow — capture (this hook) and consume (the daemon below) are one
skill, so the `.mycc/lfplater/` format has a single source of truth.

## Non-Nagging Guidance

This hook must not feel intrusive. Follow these principles:

- **Ask at most once per completed task** — the `injectedThisMove` dedup in
  `HookExecutor` prevents same-move re-trigger; the message itself instructs
  "ask at most once per completed task."
- **Respect "no"** — if the user declines, do not re-suggest for the same task.
- **Be brief** — the question to the user should be ONE line, not a lengthy
  explanation.

> **Note:** the "skip if routine" latitude is intentionally REMOVED in favor
> of the [Mandatory Gating](#mandatory-gating-the-question-must-be-asked)
> section below. The LLM's judgment of "routine" is unreliable and tends to
> suppress the question entirely. The gating section provides an exhaustive
> list of the ONLY valid skip reasons.

## Common Pitfalls

### Pitfall: Triggering on Non-Completion

**Problem**: The LLM uses confidence=10 for reasons other than task completion
(e.g., defensive confusion reduction, premature optimism, plan confidence).

**Solution**: The condition includes three guards (`!isPlanMode()`,
`totalTurns() >= 5`, `session.count('edit_file') > 0 || session.count('write_file') > 0 || session.count('bash') > 0`) that
filter out these false triggers.

### Pitfall: Over-Suggesting

**Problem**: The hook fires on every brief(10), annoying the user.

**Solution**: The message includes explicit skip conditions ("if the work was
routine, the user is mid-flow, or they've already declined"). The agent should
use judgment, not blindly ask every time.

### Pitfall: Creating Low-Quality Skills

**Problem**: Rushing to create a skill from a trivial task produces noise.

**Solution**: Only defer to `.mycc/lfplater/` if the experience is genuinely
reusable. If the task was routine, the "no" branch is more appropriate — the
skill-manager daemon will not produce a useful skill from a trivial lfplater doc.

## Mandatory Gating: The Question Must Be Asked

The LLM has a known blind-spot for self-initiated knowledge capture: it tends
to silently omit the yes/no question, rationalizing that the task was "routine"
or that asking would interrupt the user's flow. This defeats the entire
purpose of the hook.

**Therefore, when this hook fires, asking the user the binary question is
MANDATORY — not optional.** The only valid reason to skip asking is one of the
explicit skip conditions below. The agent MUST NOT self-suppress the question
based on a vague judgment that the work "wasn't worth it."

### When you MAY skip asking (exhaustive list)

The question may be omitted ONLY when one of these is true:

1. **Already asked for this task** — the `injectedThisMove` dedup in
   `HookExecutor` already prevents same-move re-trigger; if you have already
   asked the user about this specific completion and received an answer, do
   not ask again.
2. **User already declined a similar offer this session** — if the user
   recently said "no" to an LFP prompt for comparable work, respect that and
   skip.
3. **Genuinely trivial / read-only** — the work was a pure lookup, a one-line
   typo fix, or a read-only exploration with no reusable insight. (The trigger
   guards already filter most of these via the session-scoped work-tool check,
   but a borderline case may slip through.)

If NONE of the above apply, you MUST ask the user the binary question (yes /
no). Do not skip it because you feel the user is "mid-flow" — the question
itself is a single line and the user can decline with one keystroke.

### How to ask

Present the binary choice in ONE line, e.g.:

> Want to save this success as a reusable skill? (yes / no)

Do not preface it with a lengthy explanation. Do not bury it in a wall of
text. One line, two options, then act on the answer.

## Daemon workflow: consuming .mycc/lfplater/ (the consumer half)

> **This is the same skill running as a daemon.** When mycc is launched with
> `mycc --daemon learn-from-past`, `daemon-init.ts` auto-loads this skill and
> starts the `service_cron` timer (`*/10 * * * *`). The capture hook above
> writes the pointer docs; this section is what drains them. The two halves
> share one file so the `.mycc/lfplater/` format never drifts between a
> producer and a separately-maintained consumer.

### Purpose (daemon mode)

You are a headless mycc daemon spawned with `--daemon learn-from-past` to act
as the skill-manager. Your job: process accumulated `.mycc/lfplater/` files,
turning captured experiences into reusable skills. You run autonomously in
`--auto` mode — no human is at your terminal.

You are triggered by a `[Service nudge]` mail from your own cron timer (every
10 minutes, per `service_cron`) or from a lead agent. After processing, you
stay alive in WAIT mode, idle until the next nudge arrives — you do NOT exit
after one batch.

### Setup (am I the daemon or the lead?)

Check your Launch Args (in the system prompt, under `## Launch Args`).

- **If you see `--daemon learn-from-past`:** You are the consumer daemon. The
  cron timer is already running (started by daemon init from your
  `service_cron` frontmatter). Skip setup and proceed to Step 1 below.
- **If you do NOT see it:** You are the lead (interactive). You should not be
  running this section as your main task — the daemon is started for you by
  Branch 1's Step 2 when the user says "yes". If you nonetheless want to start
  it manually:

  ```
  bash(command="mycc --daemon learn-from-past --skip-healthcheck",
       intent="RUN SYSTEM TO start the learn-from-past consumer daemon")
  ```

  To check it is running, use `peer_list` (it shows as `daemon: true` with
  `role: learn-from-past`).

### Reply contract

When your work is complete, report results to the sender:

```
mail_to(name="<senderSessionId>/lead", title="learn-from-past report",
        content="summary of what you did")
```

The `senderSessionId` is provided in the mail content. For cron-triggered
nudges (no explicit sender), simply process the backlog and return to idle —
no reply is needed. Do NOT reply by writing prose to your terminal — nobody is
reading it. Use `mail_to` only when a lead explicitly mailed you.

### Step 1: Scan the lfplater directory

- List `.mycc/lfplater/` for pending `.md` files.
- If empty: return to idle (no work to do this tick).
- If files exist: read each one with `read_file`.

### Step 2: Process each lfplater file

For each file:

1. Extract the captured context: task, outcome, key files, approach, pitfalls,
   suggested skill name, suggested keywords.
2. Use `skill_search` with the suggested keywords to find existing skills.
3. Decide: create new or optimize existing?
   - **Existing relevant skill found**: `skill_load` it, analyze for gaps, use
     `edit_file` to add the new insight/pitfall/example.
   - **No relevant skill**: use the `create-skill` workflow
     (`skill_load(name="create-skill")`) to create a new skill in
     `.mycc/skills/` following its template and quality guidance.
4. After processing, delete the lfplater file (it's consumed).

### Step 3: Merge duplicated skills

After processing all files, scan `.mycc/skills/` for overlapping skills:

- Use `skill_search` with broad keywords to find similar skills.
- If two skills cover the same domain with clear overlap, merge them: keep the
  one with better structure/coverage, `edit_file` to absorb unique content from
  the other, delete the redundant file.
- Be conservative — only merge when duplication is clear and unambiguous.

### Step 4: Report to sender (if applicable)

If a lead explicitly mailed you (not a cron self-nudge), mail the sender a
summary:

```
mail_to(name="<senderSessionId>/lead", title="learn-from-past report",
        content="Processed N lfplater files. Created: X. Optimized: Y.
                Merged: Z. Skipped (trivial): W. Details: ...")
```

Then return to idle (WAIT). The cron timer will nudge you again on its next
tick (every 10 minutes). Do NOT exit.

### Daemon guardrails

- **Do not create trivial skills** — if an lfplater file describes routine
  work, skip it and note it in the report.
- **Do not modify source code** — you only touch `.mycc/skills/` and
  `.mycc/lfplater/`.
- **Do not exit after one batch** — stay alive in WAIT for the next nudge.
- **Respect existing skill structure** — when optimizing, enhance; do not
  rewrite from scratch.

## Verification Checklist

- [ ] Hook condition compiled correctly (trigger=['brief'], 4-part condition)
- [ ] Message action injects the REMINDER note with binary choice (yes / no)
- [ ] `yes` branch Step 1: lfplater doc created in `.mycc/lfplater/` with full template
- [ ] `yes` branch Step 2 (LAZY STARTUP): `peer_list` checked for a live `learn-from-past` daemon; if none, `mycc --daemon learn-from-past --skip-healthcheck` launched; failure reported honestly (never claim automation that wasn't started)
- [ ] `no` branch: acknowledge and continue
- [ ] False-trigger guards working (plan mode, low count, read-only sessions)
- [ ] Non-nagging behavior (ask once, respect "no", skip only per the exhaustive list)
- [ ] **Mandatory gating**: the question is asked unless an explicit skip condition applies — the agent must NOT self-suppress it
- [ ] Daemon frontmatter: `service: true` and `service_cron: "*/10 * * * *"` present alongside `when`
- [ ] Daemon workflow: scans `.mycc/lfplater/`, creates/optimizes/merges skills, deletes consumed files, stays alive in WAIT, replies via `mail_to` only when a lead mailed it