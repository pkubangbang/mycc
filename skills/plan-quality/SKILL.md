---
name: plan-quality
description: >
  Strengthens a plan BEFORE you present it. Four rules: (1) run one
  wiki_get on the "pitfall" domain and adjust assumptions against history
  (offer `/domain add pitfall` once if the domain is missing, then move on) —
  then stay SILENT about what you read: the wiki shaped the plan, it must not
  narrate the plan; (2) keep every reply ~500 tokens — a small plan in one
  block, a large plan section-by-section with per-section confirmation, every
  section self-contained (goal + settled-so-far restated, no pointer back to
  a wiki doc or earlier message); (3) for each section ask scope (can a
  higher-level primitive delete this work?) and correlation (ordering, shared
  state, contract shifts) and attach non-trivial findings as a section note;
  (4) never ship a guessed dependency — every name/signature/path is Verified
  (you read it), Derivable (state the rule), or promoted to an explicit
  "verify X first, else Y" step flagged as an unverified assumption; (5)
  after every section is confirmed, show the FULL assembled plan once in
  whole form and get the final go-ahead before plan_off — never replace it
  with a recap, a diff, or "same sections as above". Use
  whenever you are in plan mode and about to give a plan.
  Fires as a mandatory hook: it replaces the stop with a `skill_load` of itself
  (session-scoped `skill_load#plan-quality` guard), because the LLM has a
  known planning-overconfidence blind-spot and will not voluntarily seek
  planning help (recorded in the pitfall domain, commit c9c4f7b).
keywords: [plan, quality, pitfall, presentation, section, confirm, stop,
  hook, reminder, blind-spot, overconfidence, wiki, domain, feedback,
  assumption, verify, before-plan, plan_on, knowledge, check, validate,
  counter-example, trap, lesson, scope, correlation, interaction,
  simplification, design-review, silence, citation, self-contained,
  dependency, grounded, guess, chunk, 500, token]
when: "when mycc stops in plan mode (about to give a plan, no pending tool calls), if this skill has not been loaded yet this session, replace the stop with a skill_load of this skill so the plan is strengthened before it is given"
---

# Plan Quality

## Hard rules (read first)

1. **Check the "pitfall" wiki before planning** — one `wiki_get(domain="pitfall", query="...", topK=5)`; adjust assumptions, then stay SILENT about what you read. The plan speaks in its own voice.
2. **~500 tokens per reply.** A plan that fits → one block; a plan that does not → one section per reply, each opening with the frame (goal + settled-so-far), each self-contained, each ending in a named confirmation question.
3. **Run the two design questions on every section** — *scope* (can a higher-level primitive delete this work?) and *correlation* (ordering / shared state / contract shifts). Surface non-trivial findings as a section note; pad nothing.
4. **No guessed dependency ships.** Every name/signature/path is Verified (you read it), Derivable (state the rule), or promoted to an explicit "verify X first, else Y" step flagged as an unverified assumption. Hedged wording ("probably", "should exist") is not a fix.
5. **Never present and execute in one move.** All sections confirmed → show the FULL assembled plan once (not a recap, not a diff) → get the final go-ahead → `plan_off`. Do not start work on an unconfirmed plan.

## Purpose

When mycc is in plan mode and about to give a plan (it has stopped with no
pending tool calls), this hook replaces the stop with a `skill_load` of this
skill, so the guidance arrives before the plan is given. The skill
strengthens the plan in four ways:

1. **Watch out for known pitfalls** — search the "pitfall" wiki domain for
   traps already stepped into, so basic assumptions are verified against
   history. The "pitfall" domain may not exist yet, so this is
   compatibility-aware (suggest `/domain add pitfall` if missing). It also
   covers collecting user feedback to maintain the pitfall domain over time.
   Whatever the search returned is used and then **dropped from the output**:
   the plan speaks in its own voice (see Part 2).
2. **Present the plan well** — if the plan content is large, describe it
   section by section and let the user confirm each part, rather than
   dumping a wall of text; every section carries its own background.
3. **Review each part for scope and correlation** — for every part of the
   change, run a design train-of-thought: (a) *scope* — can the work be
   done at a higher level so the design is much simplified? (b)
   *correlation* — how do the changes in this part interact with the
   changes in the other parts? Report any non-trivial finding as a note on
   that section (see Part 3).
4. **Ground every dependency in reality** — each step a later step depends
   on names something that was actually read; a plausible-but-unverified
   name is a guess and must be checked or removed before the plan is given
   (see Part 4).

## Why a Hook, Not a Voluntary Skill

The "pitfall" domain itself records a foundational lesson (commit `c9c4f7b`):

> The "make-a-plan" skill was removed because it is an LLM blind-spot area:
> LLMs are so confident in their own planning that they do not seek external
> planning help. Skills that rely on the LLM voluntarily asking for help on
> planning are ineffective.

Therefore this is a **mandatory hook** that fires unconditionally when mycc
stops in plan mode. It does not merely remind mycc to load this skill (a
`message` action, which the overconfident LLM may ignore) — it **replaces
the stop with a `skill_load` call** so the guidance is force-loaded into the
turn. The LLM will not self-identify its planning weakness; the hook must
surface the guidance for it, and a `replace`-on-stop action guarantees the
skill is actually loaded before the plan is given.

## Trigger

Fires when mycc **stops** (ends its reply with no pending tool calls) while
in **plan mode** — i.e. it is about to present a plan or has paused
mid-plan. The action replaces the stop with a `skill_load` of this skill.

```
trigger: ["stop"]
condition: isPlanMode() && session.count('skill_load#plan-quality') == 0
action:
  type: replace
  tool: skill_load
  args:
    name: "plan-quality"
```


## Part 1: Watch Out for Known Pitfalls

Before giving the plan, search the **"pitfall"** wiki domain for known
traps relevant to the task. This verifies basic assumptions against history
so the plan does not repeat past mistakes.

### Step 1: Search the pitfall domain

Run a `wiki_get` against the "pitfall" domain with a broad query:

```
wiki_get(query="pitfalls assumptions plan", domain="pitfall", topK=5)
```

### Step 2: Handle the three possible outcomes

The "pitfall" domain is **not guaranteed to exist**. Handle each case:

**Outcome A — Domain unregistered** (`wiki_get` returns an error like
`Unknown domain "pitfall"` or `No domains registered`):
Nobody has created the domain yet. Tell the user and offer to create it:

> The "pitfall" knowledge domain doesn't exist yet — no known pitfalls are
> recorded for this project. You can create it so future plans can be
> checked against recorded traps:
>
> Run: `/domain add pitfall`
>
> (You'll be prompted for a description; e.g. "Known pitfalls, defects, and
> failed approaches recorded from past experience.")

Then proceed to give the plan — do **not** block on the missing domain.

**Outcome B — Domain registered but empty** (`wiki_get` returns zero
results):
The domain exists but no pitfalls have been written yet. This is fine — no
known trap applies. Proceed to give the plan.

**Outcome C — Pitfalls returned**:
Scan the top-K results for relevance to the current task. For each
returned pitfall, check the nascent plan's basic assumptions:
- Does any pitfall directly contradict an assumption?
- Does any pitfall describe a trap the plan would walk into?
- Does any pitfall impose a constraint the plan must satisfy?

Adjust the plan accordingly before giving it:
- If a pitfall invalidates an assumption, rework that part.
- If a pitfall describes a trap, add a step to avoid or test for it.
- If a pitfall imposes a constraint, encode it as a plan requirement.

### Step 3: Collect user feedback to maintain the pitfall domain

After the plan is given and the user responds, watch for feedback that
reveals a pitfall the plan missed — e.g. the user corrects an assumption,
points out a trap, or rejects part of the plan with a reason. When that
happens, consider recording it in the "pitfall" domain so future plans
benefit:

1. If the "pitfall" domain does not exist yet, suggest `/domain add pitfall`.
2. Once it exists, distill the user's correction into a wiki document and
   store it:

   ```
   wiki_prepare(domain="pitfall", title="<short summary>", content="<the pitfall — what the assumption was, why it was wrong, and the constraint to respect>")
   wiki_put(hash="<from prepare>", document={domain:"pitfall", title:"...", content:"...", references:[...]})
   ```

   The content should be facts/rules (50–1000 chars), not opinions. Capture
   what the assumption was, why it failed, and the constraint future plans
   should respect.

3. The `learn-from-past` hook also populates the "pitfall" domain after
   successful tasks; this manual capture complements it for cases where the
   user explicitly surfaces a trap during planning.

**Do not** force this — if the user's feedback is routine or not reusable,
skip recording. The goal is to grow the pitfall domain organically from
real corrections, not to nag.

## Part 2: Present the Plan Well

How the plan is presented matters as much as its content. A large plan
dumped as a wall of text is hard for the user to review and confirm.

### Stay silent about what you read

The pitfall search (Part 1), the files you opened to check a signature, and
any wiki document you consulted are **scaffolding, not content**. Once they
have done their job, the plan reads as if they never happened:

- **No provenance narration.** Do not write "the wiki says…", "per the
  pitfall entry on…", "I loaded the plan-quality skill and it advised…",
  "the knowledge base records that…". The user asked for a plan, not a
  research log.
- **The finding, not the source.** What a pitfall taught becomes a plain
  requirement of the plan ("paths must be absolute after `chdir`"), stated
  in the plan's own voice. Its origin is a detail the plan does not need.
- **Silence is not concealment.** An assumption that a pitfall *contradicts*
  is reworked in Part 1; if the user should still know the old assumption
  was wrong, say what the plan now does and why it must be that way — never
  "a past incident says so".
- **The same rule for the search's failure modes.** A missing or empty
  "pitfall" domain produces one short offer to create it (Part 1, Outcome A)
  and then nothing more: no second reminder, no "I could not check history"
  caveat woven into the plan.

### Every reply must carry the plan's full background

The user may read only ONE message of this conversation — the latest. So
each reply that presents the plan must be **self-contained**:

- **Restate the context it depends on.** Objective, the constraint that
  shapes it, and the state of the work so far — inside the plan text, not by
  pointing at an earlier message ("as I said above", "the wiki covers this",
  "per the earlier section", "see the analysis from before").
- **When the plan is split across replies, each part repeats the frame.** The
  one-line goal plus what is already settled is re-stated at the top of every
  section message, so a reader who arrives at section 3 still knows what
  project and goal it belongs to. Redundancy here is cheaper than a
  misdirected confirmation.
- **A confirmation question names what is being confirmed**, not just "does
  this look right?" — "Section 2 adds the retry helper and rewires the PDF
  step to it; does that split look right?".

### If the plan is small

If the *whole* plan fits in one reply under the ~500-token budget, present
it in one block and ask for overall confirmation. Self-containment still
applies: this single reply must carry the full background itself, because
it may be the only message the user reads.

> Here's my plan:
> 1. ... (short)
> 2. ... (short)
>
> Does this look right? I'll start once you confirm.

### If the plan is large

If the whole plan does **not** fit in one reply under that budget — many
sections, or any section long enough to crowd out the rest — **describe it
section by section** and let the user **confirm each part** before moving
on. This keeps the user engaged, surfaces objections early, and avoids
investing in a plan direction the user would reject.

Pattern (one section per reply, each opening with the frame):

> Goal: <one line>; settled so far: <one line>.
>
> **Section 1 — <title>**
> <description of this part, including what will be done and why>
>
> Does this section look right? (yes / adjust / no)

Wait for the user's response on each section:
- **yes** → move to the next section.
- **adjust** → revise this section per the user's feedback, then re-confirm.
- **no** → discuss the objection, revise the overall approach, re-present.

After all sections are confirmed, **show the plan again in full, assembled
form** — every section, in order, with its confirmed adjustments and notes —
and get the final go-ahead before proceeding. A recap or a diff is **not**
enough: the user confirmed each section in isolation, but has not yet seen
(or approved) the whole they compose into. Only then call `plan_off` to exit
plan mode and start execution (per the plan-mode workflow).

### The full-plan check is mandatory after section-by-section confirmation

Section confirmation answers "is this part right?". The full-plan check
answers a different question: **"is the whole, assembled from those parts,
the plan you want executed?"** A change made to Section 2 during its
`adjust` round can invalidate Section 1's assumption or Section 3's
ordering, and only the assembled plan exposes that. So:

- **Show the whole plan, not the delta.** Re-present every section with its
  final wording; do not write "Section 2 changed as discussed, the rest
  stands" or paste only what changed. The user reviews the artifact that
  `plan_off` will execute, complete and in one place.
- **This is the explicit exception to the ~500-token budget.** The full
  assembled plan is presented in one reply however long it is. The budget
  governs *drafting and section review*; the final check is a single
  reviewable whole, and splitting it again would defeat its purpose.
- **A small plan already satisfies this.** A plan presented in one block
  under the budget (see "If the plan is small") IS the full form — ask for
  its overall confirmation and no second assembly step is needed. The
  mandatory full-plan showing applies only when the plan was split across
  replies.
- **The go-ahead is explicit.** End the full-plan reply with a named
  confirmation ("this is the complete plan I'll execute — proceed?"). Do not
  treat the earlier per-section "yes" answers as that go-ahead.

### The ~500-token budget is the single rule behind both cases

The two patterns above are the same rule seen from both sides: **one reply
should stay around 500 tokens**, so a plan that fits is presented at once and
a plan that does not is presented in slices. Consequences:

- **A single section that is itself over ~500 tokens** is a sign it is really
  two sections, or that the work inside it is not yet decomposed (see Part 3,
  Question 1). Split it before presenting, rather than truncating it.
- **A slice is one section**, plus — only when the second cannot be read
  without it — the section that must land first.
- **No recap of what was already shown *during section review*.** State the
  agreed frame in the one line above and move on; never re-paste a confirmed
  section *while stepping through the sections*. (That frame is background,
  not the section text again.) The ONE exception is the mandatory full-plan
  check at the end, where re-presenting every section in assembled form is
  the entire point.
- **~500 tokens is a review budget, not a hard truncation.** A section that
  cannot be split and lands at 600 tokens is presented whole; what is
  forbidden is a reply whose length makes the reader skim instead of review.

**The full-plan showing is mandatory after section-by-section confirmation**,
not optional and not contingent on the user asking for it (see the full-plan
check above). The one case that yields to the user is the *opposite* request:
if the user explicitly says "no full re-paste, I've seen enough, just
proceed", you may skip the assembled showing — but never substitute a diff
or recap on your own initiative.

### Why section-by-section

- **Early objection surfacing** — the user can reject a flawed direction
  after one section, instead of after reading the whole plan.
- **Manageable review** — a user confirming short sections stays engaged;
  a wall of text gets skimmed and approved uncritically.
- **Incremental agreement** — each confirmed section is a checkpoint, so
  by the end the user has consciously agreed to every part.

## Part 3: Review Each Part for Scope and Correlation

Before and while presenting the plan, run a **design train-of-thought** on
each part of the change. This is the skill's third strengthening pass (after
the pitfall check and the presentation rules) and
it targets the two failure modes an overconfident planner slips into most
easily: **over-complication** (solving at too low a level) and **ignored
interactions** (treating each part as independent when it is not).

For **each section/part** of the planned change, ask two questions:

### Question 1 — Scope: can you work at a higher level?

> For this part of the change, can the work be done at a higher level so
> the design is much simplified?

Look for a coarser abstraction that dissolves the part's complexity:

- **Is there a shared primitive?** If two or more parts each build their
  own mechanism for the same concern (e.g. two ad-hoc path resolvers, two
  retry loops), hoist it into one helper/type and have every part use it.
  The part may shrink to a one-line call.
- **Is the part fighting the framework instead of using it?** A hand-rolled
  X (parser, scheduler, queue) where the platform/the project already
  offers one is a sign you are working a level too low. Adopting the
  existing primitive often deletes the part entirely.
- **Can several parts collapse into one?** If parts A, B, C are really
  three steps of one operation, present them as one part with sub-steps
  rather than three independent sections — fewer interaction surfaces to
  reason about.
- **Is the granularity driven by the *file layout* rather than the
  *logic*?** Splitting "edit foo.ts" and "edit bar.ts" into two parts when
  they are one logical change inflates the plan and hides their coupling.
  Merge by logic, not by file.

If a higher level exists, **rework the part at that level** before
presenting it. The user sees a simpler section and the plan has fewer
moving parts to go wrong.

### Question 2 — Correlation: how do the changes interact?

> How do the changes in this part interact with the changes in the other
  parts?

Treat the plan as a graph of changes, not a flat list. For this part,
consider its edges to every other part:

- **Ordering / dependency** — does this part *require* another part to land
  first (it reads a field the other part adds), or *forbid* another part
  from landing first (they edit the same lines)? Mark the ordering
  constraint explicitly so execution does not race.
- **Shared state** — do two parts read/write the same variable, file,
  table, or config key? An interaction here can cause one part to silently
  undo or duplicate the other. Name the shared resource and the
  read/write direction per part.
- **Contract shifts** — does this part change an interface (signature,
  return shape, error mode, file format) that another part consumes? A
  contract change ripples; flag it so the consuming part is updated in the
  same plan, not discovered later as a breakage.
- **Cancellation / redundancy** — does this part make another part
  obsolete (the higher-level primitive from Question 1 replaces it), or
  duplicate its effect (two parts both set the same flag)? Surface the
  overlap so the redundant part is dropped, not both shipped.

### Report non-trivial findings as a section note

If either question turns up something **non-trivial** — a real
simplification opportunity, a hidden ordering/contract/shared-state
interaction — attach it as a short note to that section when presenting:

> **Section 2 — PDF generation**
> <description>
>
> *Note (scope):* The retry logic here duplicates Section 1's HTML-render
> retry; I'll hoist both into one `withRetry` helper and this section
> becomes a one-line call — simpler, and a single place to tune backoff.
> *Note (correlation):* This part writes `output.pdf` that Section 3
> (verification) reads, so Section 3 must run after this one — ordering
> constraint noted.

If a section's review is trivial (no simplification, no interaction),
**do not pad the section with an empty note** — silence is the correct
signal that the part is clean. The note exists only to surface real
findings the user should weigh in on.

### Why this pass

- **Scope combats over-complication** — the overconfident planner accepts
  its first decomposition and buries complexity per-part; the higher-level
  question forces a re-abstraction that often deletes work.
- **Correlation combats the "independent parts" illusion** — a flat
  section list invites treating each part in isolation; the interaction
  question forces the planner to name the edges, which is where the real
  bugs and integration surprises live.
- **Notes make findings reviewable** — surfacing a non-trivial scope or
  correlation finding as a section note gives the user a concrete point
  to accept, adjust, or reject at the section checkpoint, instead of the
  interaction biting during execution.

## Part 4: Every Dependency Rests on Reality

A plan is a chain of dependencies: step 3 calls the helper step 2 writes,
step 4 rewires the caller that step 3 changed, the test pins the export the
refactor introduced. A chain is only as strong as the **weakest named link**,
and a link is weak exactly when it was *guessed* — a plausible function name,
a signature that "almost certainly" takes two arguments, a file that "must
exist somewhere". Such a guess reads as authoritative in the plan and
collapses during execution; the plan must not carry one.

### Sort every dependency before writing it down

While drafting each step, list what that step **depends on** being true, and
classify each item:

- **Verified** — you READ it this session: the call site, the signature, the
  export list, the file's actual location. Name it concretely (file + symbol).
  This may go into the plan as a fact.
- **Derivable** — follows from something verified by a rule you can state
  (a new export needed by a verified call site; a type the compiler will
  demand). State the rule in one clause; it is as good as verified.
- **Guessed** — plausible but unchecked: "there's probably a util for this",
  "`foo()` likely accepts an options object", "the config lives under `.mycc/`".
  This is **the only unsafe kind**, and it never goes into the plan as written.

### A guess is resolved, never softened

**Bad → Good:**

> Bad: "Section 3 calls `withRetry(fn, opts)` to wrap the PDF render."
> *(the helper was never read — name and arity are guessed)*
>
> Good: "Section 3, step 1: `rg -n "withRetry" src` — if the helper exists,
> wrap the render with its real signature; if not, add it in Section 1 where
> the retry loop already lives, and this section calls it. This section
> assumes `withRetry`; unverified until step 1 runs."

Hedged wording is not a fix — "should be available", "likely already exists",
"or something similar" hands the uncertainty to the executor who then has to
discover the truth anyway, only after the user approved a plan built on it.
For each guessed item, do exactly one of:

1. **Check it** (one focused read or `rg -n` for the symbol/path) and replace
   the guess with the verified fact.
2. **Design it away** — if the dependency is there only because the plan
   reached a level too low, hoist the logic into something this plan owns
   (Part 3, Question 1), and the unknown disappears.
3. **Turn it into an explicit step, and name it as an assumption** — when it
   genuinely cannot be checked at planning time (a third-party API behind a
   network the session lacks, a value only known at runtime), make "verify X,
   and if it differs, do Y" the FIRST step of that section, with the branch
   spelled out, and say on that section that the assumption is unverified.
   That sentence is what makes the section acceptable; an unknown promoted to
   a step but left looking like a fact is the defect this part forbids.

### Report the residue

After the first two moves, a section may still lean on something unverified
that the third move turned into an explicit step. Say so **on that section**,
in the plan's own voice and without provenance noise: "this section assumes
the PDF library is already a dependency; I did not confirm it, so step 1
checks `package.json` first". The user then confirms a plan whose uncertainty
they can see, instead of discovering it in execution.

A guess that was neither checked, designed away, nor promoted to a named
assumption has no residue to report — it must simply not be in the plan.

### Why this pass

- **Guesses masquerade as facts** — a plan's declarative prose gives every
  sentence the same confidence, so the one guessed identifier is
  indistinguishable from the ten verified ones.
- **The cost lands on the wrong party** — the planner could have spent one
  read to settle it; the executor instead burns a turn, and the user's
  approval was given on false premises.
- **It composes with the other passes** — scope review (Part 3) often is the
  cheapest way to *delete* a guessed dependency rather than verify it, and
  the honest residue is exactly what a self-contained section (Part 2) must
  state outright.


## Example

**Scenario:** The agent is planning a feature that involves generating PDFs
via Edge headless on Windows, and the plan has three parts (HTML render,
PDF generation, verification).

1. The agent stops in plan mode. This hook fires: since
   `skill_load("plan-quality")` has not run this session
   (`session.count('skill_load#plan-quality') == 0`), the stop is replaced
   with a `skill_load("plan-quality")` call.
2. The skill loads and its guidance is in attention.
3. **Part 1:** The agent runs `wiki_get(query="pitfalls assumptions plan",
   domain="pitfall", topK=5)`.
   - Suppose the "pitfall" domain exists and returns the "Edge headless PDF"
     pitfall documenting the absolute-path trap and CJK word-break issue.
   - The agent adjusts its plan to use absolute paths and
     `word-break: keep-all` — and drops the pitfall from the plan's wording:
     the section reads "assets are referenced by absolute path, since the
     renderer's working directory is not the file's", not "a pitfall said
     paths must be absolute".
4. **Part 2:** The plan is large (3 sections) and does not fit under
   ~500 tokens, so the agent presents it one slice per reply. Every slice
   opens with the same frame (objective + what is already settled) so it
   stands alone:
   > Goal: render an HTML report to PDF on Windows; settled so far: sections
   > 1–0 confirmed, nothing executed yet.
   >
   > **Section 1 — HTML render** ... (using absolute paths for assets)
   > Does this look right?

   The user confirms. The agent continues to Section 2, then Section 3.
   Nothing in any slice says "the pitfall entry warned us": the pitfall
   shaped the plan, and the plan speaks for itself.
5. **Part 3:** Before presenting, the agent runs the scope/correlation
   review on each section. Suppose it finds two non-trivial items:
   - *Scope (Section 1 vs Section 2):* both HTML render and PDF generation
     each roll their own retry-on-failure loop. The agent hoists a shared
     `withRetry` helper — Section 2's retry block collapses to a one-line
     call, so the plan is simpler and backoff is tuned in one place.
   - *Correlation (Section 2 → Section 3):* Section 2 writes `output.pdf`,
     which Section 3 (verification) reads and asserts on. So Section 3 is
     order-dependent on Section 2 — the agent notes this so execution does
     not run verification before generation.
   
   The agent attaches these as notes on the relevant sections as it
   presents them (see the Part 3 note format), and the user confirms each
   section with the notes in view.
6. **Part 4:** Section 2 names the headless-browser launcher and the PDF
   library it will call. The launcher is verified (`rg -n` found the export
   and its signature); the PDF library is **guessed** — the agent has not
   read `package.json`. Rather than hedge ("a PDF library should be
   available"), the section's first step becomes "read `package.json`; if no
   PDF library is present, add it with `pnpm add`, then continue" — the
   unknown is now an explicit branch the user can see.
7. After all sections are confirmed, the agent shows the **full assembled
   plan in one reply** — Section 1 (HTML render, absolute paths), Section 2
   (PDF generation via `withRetry`, with the package.json verify-first step),
   Section 3 (verification reading `output.pdf`, noted order-dependent) —
   every section re-presented with its final wording and notes, not a recap
   or a diff. The reply ends with a named confirmation ("this is the complete
   plan I'll execute — proceed?"). Only on the user's go-ahead does the agent
   call `plan_off`. The earlier per-section "yes" answers confirmed the parts;
   this showing confirmed the whole.

If instead the "pitfall" domain did not exist, the agent would offer
`/domain add pitfall` once and then present the plan exactly as above,
with no further mention of the missing history.

If the plan were long and the user said "no full re-paste, I've seen enough,
just proceed", the agent would skip the assembled showing and call `plan_off`
on that explicit request — the only case where the mandatory full-plan check
yields. Absent such a request, the whole plan is always re-presented before
execution.

## Notes

### On the Dedup Guard

The condition `session.count('skill_load#plan-quality') == 0` is
**session-scoped**: once this skill has been loaded at any point in the
session, the hook will not re-fire. The `tool#pattern` substring matching
reads `skill_load`'s `args.name` (via `extractSearchKey()`), so the guard is
precise — it detects *this* skill specifically, not any `skill_load`.

On top of that, the hook executor caps `stop` + `block`/`replace` hooks at
**once per turn** (`stopDisturbance` set on `HookExecutor`, cleared at the
turn boundary by `resetTurn()`). So even across multiple stop batches in one
turn, a given `replace`-on-stop hook fires at most once. The two guards
compose: session-level `totalCount` prevents re-loading the skill across the
whole session; per-turn `stopDisturbance` prevents re-firing within a single
turn before the session log is consulted.

### On the "pitfall" Domain Name

Always use the singular `"pitfall"` — this matches the domain used by the
`learn-from-past` hook and the `"search wiki on errors"` example in
`conditions.ts`. Do not use `"pitfalls"` or searches will miss existing
entries.

### Relationship to Other Hooks

- **`learn-from-past`** writes to the "pitfall" domain after successful
  tasks; this skill reads it before giving a plan and also writes to it
  from user planning feedback. Together they form a read/write loop.
- This hook fires at `stop` in plan mode (before the plan is given); a
  `plan_on`-triggered hook would fire earlier (on entry to plan mode).
  Firing at `stop` ensures the guidance arrives exactly when the plan is
  about to be presented.