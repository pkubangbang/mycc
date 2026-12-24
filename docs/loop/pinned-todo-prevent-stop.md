# Pinned Todo & Prevent-Stop Guard

> Design doc for the `preventStop` STOP GUARD: a pinned todo that can forbid the
> agent from finishing its turn until a stated state has been reached — and,
> since the stall-prevention extension, until the turn stops ENDING in a
> backward-ask while that state is unmet.

## Motivation

The todo system (`src/context/shared/todo.ts`) is a temporary checklist, kept
ad-hoc: a non-pinned item is ruled out on the very update that marks it done,
so the list only ever shows outstanding work. Pinned todos are exempt from that
rule (they survive completion) so long-term reminders stay visible. The rule
applies to every write that can clear `pinned`, so un-pinning a COMPLETED item
rules it out instead of leaving a done `[x]` line behind.

A reminder, however, is passive: it is visible in the prompt, and whether the
agent acts on it is left entirely to the model's goodwill. Some conditions must
be *enforced*, not remembered — "do not stop before the migration is rolled
back", "tests for the module you touched actually pass", "the schema change is
documented". The agent can claim it is finished while such a condition is still
unmet, and nothing in the loop contradicts it.

`preventStop` closes that gap: a pinned todo may carry a natural-language guard
that **blocks the end of the turn** while it holds.

### What it replaced

The earlier design gave pinned todos a `reactivate` condition: a completed
pinned todo whose condition was judged met got **reopened** (marked not done).
That changed what the checklist displayed but not what the loop allowed — the
turn could still end, and the agent could ignore the reopened item. Reopening
was a suggestion; a guard is a constraint. `preventStop` therefore takes over
the same field slot and REPLACES reactivation outright (the COLLECT pass that
evaluated `reactivate` is gone).

## Design Decisions

### The guard is a statement about state, not a reminder

The field is deliberately named `preventStop`, not `reactivate` or `until`:
the evaluator is asked one question — *has the required state been verifiably
reached?* — and a "no" has exactly one consequence, holding the turn open.

Guards are judged on **evidence**, not intent: the agent saying it will do
something is not proof it did. The evaluation prompt states this explicitly.

### One batched `forkChat` per STOP

Every guard is judged in a SINGLE call:

- `forkChat` preserves the full conversation prefix and the complete tools
  schema, so the prompt cache still hits (unlike `structuredChat`, which
  bypasses the retry layer and cannot carry tools).
- `toolChoice: 'none'` — the fork may not invoke tools.
- One call per STOP, not one per guard, so five guards cost the same as one.
- Wrapped in `escAware`: ESC (terminal or WebUI "停止") aborts the call
  immediately, so a slow endpoint cannot pin the state machine at STOP.

The fork is asked for a JSON array and parsed defensively (see Robustness).

### Staleness detection by id + hash

The evaluator must echo each guard's `id` AND `hash`. This is **not** an
anti-hallucination device — the hash is shown in the prompt, so an invented
verdict carrying the copied hash verifies. What it detects is staleness: a
guard released, re-pinned or edited between the prompt and the verdict has a
different hash, so its verdict is discarded instead of holding the turn on a
deadline that no longer exists. The defences against confabulation are the
EVIDENCE rule in the prompt and the three-part verified-complete test. The gate never mutates the todo: releasing a guard is the
agent's job (`todo_pinning(..., pinned=false)`), which keeps one authority over
the item's state.

### The gate sits after ESC, before presentation

In `stop.ts` the gate runs AFTER the neglection block and BEFORE
`presentResult()` and the auto-mode early return:

- **ESC always wins.** A user interrupt is never blocked by a guard; the
  neglection path returns PROMPT first.
- **DECLARED holds everywhere.** Both declarative sources gate every mode: a
  pinned todo's `preventStop` guard, and the model's own trailing
  `#requestContinuation` declaration (Verified Ending, see
  [tail-slug.md](tail-slug.md)). Placement still matters: auto
  short-circuits STOP to AWAIT, so the gate must fire before that return or a
  declared guard would be ignored in exactly the mode where nobody is
  watching.
- **A hold returns COLLECT WITHOUT `markTurnBoundary()`.** The turn genuinely
  continues: `turn.*` events, hook dedup counters and `totalTurns` all persist.

The LLM learns about the hold through a `[STOP BLOCKED]` SYSTEM note naming the
todo, the guard text, and the evaluator's grounds.

### Stall prevention: judge the ending SHAPE, not only the world state

A guard that judges only *world state* ("is the goal reached?") misses a
second, independent failure: the agent can end its turn with a **backward-ask**
— "Should I now…?", "Which of these do you prefer?", "Do you want me to
continue?" — while the goal is plainly unmet. In interactive mode that is
merely annoying; in **auto mode** it is a hard stall. A question-shaped final
reply routes `STOP → PROMPT → AWAIT`, and AWAIT *parks* the loop waiting for an
external event (a user message, a peer mail) that will never arrive. Nothing
pushes the agent back to work, so the run ends with the goal unmet and the
process idling.

The guard therefore asks a second question of the same batched fork: **what
shape is the agent's final assistant message?**

| `ending` | Meaning | Gate action |
|---|---|---|
| `complete` | A statement of finished work / result. | Legacy `held` behaviour. |
| `blocked` | A HARD blocker (missing credential, destructive ambiguity, irreversible decision) that genuinely cannot proceed without the user. | **Allow stop, overriding `held`** — a real blocker is a legitimate stop, never deflected. |
| `question` | A backward-ask to the user (preference / confirmation / "should I…?") asked INSTEAD of acting. | Deflect when the goal is **not verifiably met** (`held !== false`). |

The verdict loop reduces this to two flags:

- `stall = (ending === 'question') && !goalMet` — the new case.
- `held = v.held || stall` — classic goal-unmet OR a stall.

`blocked` is checked *first* and short-circuits to "allow stop" before `held`
is consulted; that is the bug the first draft of this extension contained
(a declared blocker was being held because the goal was, by definition, unmet).

Because the ending classification rides in the SAME forkChat call as the guard
verdicts, stall prevention costs **zero extra round-trips**. The
`ending` field is optional in the schema and the prompt says "omit if you
cannot tell": an absent or invalid `ending` degrades to the legacy
`held`-only gate — fail-open is preserved.

### Two notes, two remedies

The hold note branches on the cause, because the fix differs:

- `[STOP BLOCKED]` (goal unmet) → "satisfy the guard with verifiable evidence,
  or release it if it no longer applies."
- `[STALL PREVENTED]` (backward-ask with the goal unmet) → "the user is not
  available to answer preference/confirmation questions in auto mode; proceed
  with the most reasonable action toward the goal and **state your assumption
  explicitly**, or — if genuinely blocked — declare the blocker as a
  STATEMENT and call `brief` with low confidence."

The note is cause-specific: a stall that repeats means the agent kept
re-asking, so `[STALL PREVENTED]` names both exits (act on an assumption /
declare a blocker / release the guard) on EVERY hold, not from the second one.
There is no separate escalation stage and no per-id cause bookkeeping: the
newest `[STALL PREVENTED]` note in the transcript already carries the cause, and
the hint round does not restate it — its section is an inventory of LIVE guards
read from the todo store (see §Observability), never a claim about which one
fired or how often.

### No cap, and no counter

There is deliberately **no hard cap**. A cap would need a policy for "what
happens after N holds" — silently releasing the guard would defeat the feature,
and forcing PROMPT would turn a user-visible gate into a silent escape. The
residual risk is that an evaluator never accepts the evidence and the loop
keeps working; that is visible (the note and the brief both report the hold)
and bounded in practice by the agent releasing the guard. If this ever spins in
the field, the fix belongs in the evaluator's prompt (demand concrete
evidence) — not in silently ignoring a guard.

There is also **no hold counter**. Nothing in the escalation wording needs
"which attempt this is": "repeating the same claim will not clear it" is true
on the first hold, and the evaluator already sees the previous hold note in
the context. Removing the counters removed the only state a hold had to persist
across a turn that deliberately does not end.

The same no-cap stance covers the VERIFIED ENDING general check below: a
counter-based exit was proposed and rejected (it converts "goal unmet" into
"abandoned at an arbitrary count", which in auto mode parks the loop with the
goal unmet — the exact stall this gate exists to prevent). Every hold is
VISIBLE — the note and the brief report it each round — and that visibility, not
a counter, is what lets the user intervene.

## Verified Ending (the zero-guards general check)

Since the Verified Ending extension, the gate ALSO runs with **zero guards**:
the final assistant report itself is judged, and a report that shows
unfinished work holds the turn. This is the generalization of the stall
prevention: the pinned-todo guard covers *user-declared* goals, the general
check covers the *request itself*.

### Scope and flag

- `MYCC_VERIFIED_ENDING` / `--verified-ending`, default **ON**, read per call
  (`isVerifiedEnding()` in `src/config.ts`). OFF restores the legacy
  guards-only behavior byte-for-byte.
- **Arms whenever the turn end PARKS the loop in AWAIT.** The predicate is
  `willParkInAwait()` (`src/loop/await-park.ts`), the SAME one PROMPT uses to
  choose AWAIT over prompting, so the two cannot drift: auto mode already on, OR
  the autofly trigger armed (--debug-autofly / a joined channel with a fresh
  peer) with the streak at threshold — where `getAuto()` is still FALSE because
  PROMPT engages it only afterwards. There an inferred "unfinished" is the only
  thing that can still push the agent back to work. Crucially it does NOT depend
  on the model's own verdict about its reply — a model that believes it is done
  never declares "not finished", and that belief is exactly what this check
  audits. A seeded first query is the exception: PROMPT runs that query instead,
  so the turn is not parked.
- **Declared tailslug when the turn does NOT park.** There PROMPT blocks on
  a human who is about to judge the same report, so the branch arms only when
  `chat.assistantContent` closes with `#requestContinuation`
  ([tail-slug.md](tail-slug.md)). Without it the turn ends with no extra
  fork.
- **Main scope only.** Children (teammates) never run the general check: they
  mail the lead, which is their completion channel, and TriologueLite's note
  merging makes child-side hold evidence merge-drop-unsafe.

### The verdict schema

One batched fork per STOP still — the zero-guards case reuses the same
`escAware` call with the same retry budget; there is no second fork. The
`ending` enum gains `partial` and the verdict gains optional fields:

- `ending: 'partial'` — the report itself leaves work open: stated remaining
  steps, "I'll wait for your confirmation", a delivered-vs-asked mismatch, or
  red tool results after the final claim.
- `evidence?: string[]` — concrete artifacts (tool name + decisive line,
  test tallies). A bare claim is NOT evidence.
- `completeness?: { verdict: 'verified' | 'unverified' }` — present only when
  ending is `complete`. VERIFIED requires the three-part test: an ACT (a tool
  call that changed/inspected state), a CHECK (an artifact showing the act's
  effect), and COVERAGE (every deliverable named in the ask has an artifact).
  An UNVERIFIED complete is held as partial — claims without artifacts are
  not evidence.
- `requestKind?: 'action' | 'conversational'` — what the USER asked for.
  `conversational` (explain, summarize, compare, "why…", "what is…") means a
  direct answer IS complete, so the ACT+CHECK+COVERAGE test does not apply;
  `action` (write, fix, run, migrate) keeps it. Optional and strictly ADDITIVE:
  an absent or unrecognized value keeps the strict rule.

### Action matrix (stop.ts)

| Verdict | Action |
|---|---|
| `blocked` | Allow stop (a declared hard blocker is a legitimate ending) |
| `complete` + verified | Allow stop |
| `complete` + `requestKind: "conversational"` | Allow stop — an ANSWER has no ACT to show, so the three-part test cannot apply |
| `complete` + unverified (action ask, or no `requestKind`) | Hold as partial |
| `partial` | Hold: `[PARTIAL RESULT]` note → COLLECT without `markTurnBoundary()` |
| `question` (goal unmet) | Hold as stall: the stall path reuses the `[STALL PREVENTED]` wording family |
| malformed / non-JSON / throw | Fail-open: allow stop |

An ALLOW is reported back to STOP, not swallowed: when the reply closed with
`#requestContinuation`, `checkPreventStop()` returns
`{ held: false, continued: { by } }` with `by` = `verified complete`,
`conversational` or `blocked`, and STOP writes a `[CONTINUATION ALLOWED]` SYSTEM
note naming that judgment (see §"An allow is not a permission" below). Without
the tailslug the allow stays silent — the turn ended the ordinary way.

The `conversational` row is what keeps arming on every parked turn from
spinning: without it EVERY ordinary reply in auto mode would be held (an answer
has no tool act, so "verified" is unreachable) and a hold returns COLLECT, so the
loop would cycle COLLECT↔STOP with no counter and no cap. It is strictly
additive — an absent or unrecognized `requestKind` keeps the strict ACT-required
rule, and the `ending` must still be `complete` (a `partial` or `question`
reading of a conversational request still holds).

The `[PARTIAL RESULT]` note says: continue and complete with concrete
artifacts — **do not ask, do not wait for approval** — or declare a hard
blocker as a statement. It names the exits (new tool results, a declared
blocker, ESC, or the flag) and states that restating the same claim will not
clear it.

### No cap, and no counter either

There is no threshold, no abandonment, no forced exit, and NO hold counter: a
hold does not end the turn, so TurnVars is not the place to remember one, and
every fact an escalation would name is already present in the conversation —
the newest `preventstop` note carries the evaluator's grounds (the gate's
EVIDENCE requirement lives in the prompt), and the live guards are always
readable from the todo store. The exits are: finish with evidence, declare a
hard blocker, ESC (checked before the gate every round), fail-open on
evaluator malfunction, or the flag.

### Observability

Both STOP statements — the hold note and the `[CONTINUATION ALLOWED]` allow note
— are emitted through the one `preventstop` REMINDER_POLICY topic (`SYSTEM`,
`every: 1`, retention `once`): the newest statement about this STOP stays
visible to the next evaluation while stale ones sweep, so an uncapped hold
grind cannot accumulate unbounded note rows, and a hold followed by an allow
(the ordinary case after the agent finishes) leaves no stale hold behind. No
new category and no new topic: a hold and an allow are the same kind of row.
This also fixes the pre-existing defect that raw uncategorized SYSTEM notes
were never swept.

### An allow is not a permission

The allow note (`[CONTINUATION ALLOWED]`) exists because a SILENT allow is read
by the model as consent: it declared `#requestContinuation` ("not finished"),
nothing pushed it back, therefore — in its reading — the human let it through.
Nothing was let through. The note names the evaluator's grounds (`by`:
`verified complete`, `conversational`, `blocked`) and states plainly that the
allow carries no approval, no acknowledgement and no permission, because no
human spoke; remaining work must be continued, and a question that needs the
user must be asked rather than assumed answered. It is written BEFORE
`presentResult()`, so the turn the user reads is already carrying the
correction in context for the next turn.

## Data Model

```ts
export interface TodoItem {
  id: number;
  name: string;
  done: boolean;
  note?: string;
  hash: string;
  pinned?: boolean;       // exempt from ad-hoc retention: survives completion
  preventStop?: string;   // STOP-GUARD condition (replaces `reactivate`)
}

export interface TodoModule {
  // ... existing methods unchanged ...
  pinTodo(id: number, hash: string, pinned: boolean, preventStop?: string): TodoItem | null;
  getPreventStopTodos(): TodoItem[];
}
```

`getPreventStopTodos()` returns pinned todos with a guard and is **not**
filtered on `done`: the guard describes the state the work must reach, which is
independent of the todo's own checkbox. Its consumers are
`src/loop/states/stop-prevent-stop.ts` (the STOP guard) and
`src/loop/hint-round.ts` (the hold message). `pinTodo()` sets the pin/guard and
`hasOpenTodo()` answers whether any unpinned work is open.

### Hash stays `name|done|note`

`pinned` and `preventStop` are set only via `todo_pinning` (scope `['main']`),
which itself requires the current hash, so the anti-hallucination contract is
preserved without folding the new fields into the signature. Every existing
`todo_create` / `todo_update` caller is untouched.

## Behaviour Changes in `Todo`

| Method | Change |
|---|---|
| `pinTodo(id, hash, pinned, preventStop?)` | Sets/overwrites the guard when pinning; clears it when unpinning. Hash never recomputed. |
| `getPreventStopTodos()` | NEW — `pinned && preventStop`, copies. |
| `printTodoList()` | Annotates a guarded item with `[preventStop: <condition>]`. |
| `hasOpenTodo()` | Back to "some item is not done": a guard blocks the END, so it must not also drive the "keep working" nudge — otherwise the nudge and the hold fight over the same iteration. |

## STOP Integration

```
handleStop(env, turn)
  ├─ neglection block            → PROMPT (ESC always wins)
  ├─ checkPreventStop(env)       → held or stall? note [STOP BLOCKED] / [STALL PREVENTED];
  │                                return COLLECT (no turn boundary)
  ├─ presentResult()             → the final answer is displayed
  ├─ auto mode?                  → PROMPT → AWAIT
  └─ interactive teammate wait   → COLLECT / PROMPT as before
```

`checkPreventStop` returns `{ held, guard, reason, stall? }`. `stall` is set
only when the cause is a backward-ask with the goal unmet; `held` is set for
both causes, which is what keeps the branch above a single condition.


## Robustness

| Failure | Handling |
|---|---|
| No guards | Return immediately — no forkChat. |
| `forkChat` throws | verbose log → no hold (fail-open). |
| Non-JSON / non-array | Try `JSON.parse`, else regex-extract `[...]`; still bad → no hold. |
| Malformed entry | `typeof` guards per entry; skip it, keep going. |
| `id`/`hash` mismatch | Skip — hallucination / stale guard. |
| ESC during the fork | `escAware` aborts → no hold; the interrupt is honoured. |
| Missing / invalid `ending` | Verdict still applies to goal state; no stall flag — degrades to the legacy `held`-only gate. |
| `ending: 'blocked'` | Allow stop regardless of `held` — a declared hard blocker overrides the guard. |
| Several guards held | Report the topmost (lowest id) — one actionable guard per STOP. |


Fail-open is the rule: a broken evaluator must never trap the agent.

## Observability

- `[STOP BLOCKED]` SYSTEM note: todo id + name, the guard text, and the release
  call. The evaluator's one-sentence `reason` is printed only by the
  `[PARTIAL RESULT]` (zero-guard) note, whose verdict has no guard to quote.
- `[STALL PREVENTED]` SYSTEM note: same fields, plus the fact that the last
  message was a question and the remedy (state an assumption and act, or
  declare a hard blocker as a statement).
- `ctx.core.brief('info', 'stop', ...)` on every hold — `Stop guard held (#<id>)`
  or `Stall prevented (#<id>) — backward-ask deflected`. A hold emits one line
  each time, so a spin is visible without any counter.
  The hold note is emitted with the `preventstop` topic and the producer retires
  its own predecessor (`blankNotesByTopic('preventstop', 0)`) before writing the
  new one — STOP is not a COLLECT producer, so the COLLECT-owned sweep would
  never see it. The newest note is therefore the ONLY one in context, which is
  what bounds a long uncapped hold now that the counter is gone.
- The hint round's OUT-OF-BAND sections gain
  `## Stop Guards (live — may not have fired)`, read from `getPreventStopTodos()`:
  an INVENTORY of guards that could block, never a claim that one did. The
  analyzer sees each live guard's condition instead of inventing a blocker from
  repeated "I'm done" claims, while the actual hold stays attributable to the
  note in the transcript. This matters because a turn CAN be held with zero
  guards (the partial-result path), so "guard present" and "guard blocked" are
  not the same statement.
- The gate draws the spinner `Checking stop guards...` for the duration of its
  own fork — the terminal is otherwise blank at exactly the moment the turn
  was NOT allowed to end (see the spinner comment in
  `stop-prevent-stop.ts`).


## Files Touched

| File | Change |
|---|---|
| `src/types.ts` | `TodoItem.reactivate` → `preventStop`; `TodoModule.pinTodo` param; `getReactivationCandidates` → `getPreventStopTodos` |
| `src/context/shared/todo.ts` | guard storage, annotation, `getPreventStopTodos`, `hasOpenTodo` |
| `src/tools/todo_pinning.ts` | `preventStop` parameter + lead-facing description |
| `src/loop/states/stop-prevent-stop.ts` | NEW — batched evaluation, parse, fail-open; `ending` + `requestKind` classification and the `stall` flag; zero-guard branch armed by `willParkInAwait(env)` (`src/loop/await-park.ts`) or, when the turn will not park, by the trailing `#requestContinuation` tailslug |
| `src/loop/await-park.ts` | `willParkInAwait(env)` — the ONE "will this turn end park in AWAIT" decision, shared by PROMPT and the STOP gate; owns the seeded-first-query singleton (`setInitialQuery` / `takeInitialQuery`), re-exported by `prompt.ts` |
| `src/loop/states/stop.ts` | gate placement, `[STOP BLOCKED]` / `[STALL PREVENTED]` / `[PARTIAL RESULT]` notes; passes `chat.assistantContent` to the gate; retires its own previous hold note (`blankNotesByTopic('preventstop', 0)`) and writes the new one under the `preventstop` topic |
| `src/utils/tail-slug.ts` | NEW — `END_TAIL_SLUGS` registry, `parseTailSlug`, `splitTailSlug`; nothing is deleted from a display surface |
| `src/utils/letter-box.ts` | `displayLetterBox` prints the reply verbatim (internal markup aside); no tailslug strip |
| `src/loop/agent-io.ts` | `brief()` relays `text` / `detail` verbatim; no tailslug strip |
| `src/serve/serve-history.ts` | `projectDisplayRecord` keeps the row text verbatim on every role and adds no display field; the WebUI detects the CLOSING tailslug at render time and draws it as a capsule; nothing is deleted |
| `src/loop/state-machine.ts` | reactivation field removed from TurnVars; hold state deliberately absent (a held turn holds nothing) |
| `src/loop/states/collect.ts` | reactivation pass removed from the nudge cycle |
| `src/loop/prompts/common.ts` | Prevent-Stop Guards section replaces Reactivation |
| `src/loop/hint-round.ts` | `## Stop Guards (live — may not have fired)` out-of-band section, an inventory read from the todo store (never a claim that a guard blocked) |
| `src/tests/**` | todo/pinning tool tests rewritten; parser + gate tests added; zero-guard arming cases (auto / interactive / flag off) in `loop/states/stop-prevent-stop.test.ts` |

## Usage Example

```
# Enforced outcome: the turn cannot end until the check passes
todo_create(name="Fix the flaky todo test")
todo_pinning(id=1, hash="<h>", pinned=true,
  preventStop="the todo test passes three times in a row and lint is clean")

# ... agent tries to stop ...
#   → STOP: checkPreventStop() → forkChat judges the guard HELD
#   → SYSTEM: [STOP BLOCKED] Pinned todo #1 … ; returns to COLLECT
# ... agent runs the test, it passes ...
#   → STOP: gate judges NOT HELD → turn ends normally

# Guard no longer applies (scope changed):
todo_pinning(id=1, hash="<current>", pinned=false)
```

### Stall example (the case the guard used to miss)

```
# Guard pinned: "the migration is rolled back and the suite is green"
# ... agent runs out of obvious next steps ...
# ... agent replies: "The suite is updated. Should I also drop the legacy
#     table, or keep it around for a release?"          ← a backward-ask, goal unmet
#   → STOP: checkPreventStop() → forkChat returns
#         {"held": true, "ending": "question", ...}
#   → stall = true → [STALL PREVENTED] … returns to COLLECT
#   → the loop does NOT park in AWAIT waiting for an answer that never comes
# ... agent states an assumption and acts, or declares a hard blocker ...
#   → its next reply ends in a STATEMENT → turn may end
```

