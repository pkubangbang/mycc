# Note Taxonomy & Stale Folding

**Status:** **SUPERSEDED** — the read-time projection this document designed
(`foldStaleNudges` / `STALE_ASSISTANT_ROWS` / `src/loop/triologue/fold-notes.ts`)
no longer exists. Current rules live in **`docs/loop/reminder-retention.md`**:
retention is decided per TOPIC by the `REMINDER_POLICY` registry in
`src/loop/states/collect.ts` and applied by an in-place sweep at COLLECT time
(`TriologueStore.blankNotesByTopic` / `evictNotesByTopic`). Read the sections
below as the reasoning behind the note CATEGORIES, which did survive — not as an
implementation checklist. Deeper rationale is in the `pitfall` wiki domain under
`rationale: …` titles.

## 1. Purpose

The agent's context accumulates notes that `COLLECT` re-emits on every pass
(`src/loop/states/collect.ts`). A handful of them are **renewable snapshots**:
if a note is dropped, the next `COLLECT` can reproduce an equivalent one with
no loss of information. Left in place, they replay every turn and compete with
the live task for model attention.

This document recorded a design in which such notes were **folded out of the
model's view** once they were stale, and how note categories changed to make
that decision possible from `category + staleness` alone. The categories
survived; the folding projection did not — retention is now per topic and
applied to the stored rows at COLLECT time.

### Non-goals

| Non-goal | Why |
|---|---|
| **Saving tokens** | Folding does not change the stored message count, role sequence, or `tokenCount`. The real token weight is `tool` rows holding file contents, not notes. The benefit here is **attention hygiene** only — though `/token` does report the folded conversation, because that is the payload the provider receives (§6). |
| **Teammates** | Intended, but **not achieved structurally** — `TriologueLite` does own a `MessageStore`, so it runs the fold too. It is inert only because teammate producers emit `REMINDER`, never `NUDGE`. See §7 and §11. |
| **Folding event-like notes** | Mail, steering, uploads, hints, interrupts, and serve-state transitions cannot be recomputed. Dropping one loses information permanently. See §4. |

## 2. The single invariant (historical)

> **Write by appending only; supersede older copies at COLLECT time by `topic + retention`.** (Superseded rule, kept for its reasoning: *write by appending only; fold at read time by `category + staleness`*. The category no longer decides lifetime — `[NUDGE]` alone carries five different topics with five different lifetimes; see `reminder-retention.md` §2–§3.)

The folded design was an **outbound projection**, not a mutation of history: the
message array, its length, its role sequence, the journal, and `tokenCount` were
all untouched, and the projection was recomputed on every call. The current
implementation mutates the STORED row instead (`blankNotesByTopic` blanks
`content` in place, `evictNotesByTopic` deletes the row), and its safety
argument is index stability + a neighbour guard, not prefix purity — see
`reminder-retention.md` §4.1–§4.2.

Two alternatives the projection ruled out remain ruled out, for the same
reasons:

- **Deleting messages retroactively** breaks the prompt cache (the rewrite
  lands deep inside the already-sent prefix; a mid-prefix
  `rebuildProjectContext()` was recorded as a cache-invalidating no-op for
  exactly this reason) and would require a new `ControlEvent` plus a matching
  branch in both transcript projections (`collateMessages` and
  `collateEntries`), and would permanently rewrite sealed session archives.
- **Keeping a cursor** (`prevLlmBoundary` and friends) assumes the message
  array is append-only. It is not: compaction, segment-archive, rollback and
  truncate all rewrite it. Any cursor silently drifts after those events.

Because fold state is derived from the array on every call, the projection
converges automatically after any of those rewrites — there is nothing to keep
in sync.

## 3. Taxonomy

The decision axis is: **can a later `COLLECT` reproduce this note's content?**

| category | meaning | lead-path producers | foldable |
|---|---|---|:---:|
| `NUDGE` | periodically re-emitted, content recomputable | `collect.ts` `runTodoNudge` (team snapshot, todo nudge) and `runBriefAndWorktreeNudges` (brief nudge, worktree cleanup) | **yes** |
| `REMINDER` (narrowed) | one-shot user-facing reminder | `collect.ts` steering drain and uploaded files; `prompt.ts` hand-over output and uploads from an interrupted run | no |
| `SYSTEM` | one-shot system state notice | `collect.ts` Web UI start/stop (edge-triggered), `states/stop.ts` stop-guard block, `preventstop` hold notes | no |
| `MAIL` | child/peer mail (drain semantics) | `collect.ts` mail collection | no |
| `HINT` | confusion hint / skill suggestion | `hint-round.ts`, `states/collect-skill.ts` | no |
| `URGENT` | ESC interrupt | `collect.ts` ESC drain | no |

### Why split `REMINDER`

The old `REMINDER` category conflated six unrelated meanings, of which only
three are recomputable. Worse, it made **steering — a user's mid-task
direction — category-identical to a todo nudge**. Folding by the `[REMINDER]`
prefix would therefore silently discard user instructions. Provenance cannot
fix this: the distinction has to live in the category, because the category is
what the fold rule reads.

### Why exactly one new member

A second new member (e.g. splitting "periodic reminder" from "status
snapshot") was considered and rejected. The fold rule needs exactly one
property — *recomputable* — and that property is orthogonal to whether the note
nags or merely reports. Extra members would add regex sites, documentation, and
a gap for future misuse, without making any decision finer.

## 4. The fold rule (historical — not implemented)

> The projection below was removed along with `src/loop/triologue/fold-notes.ts`.
> Read it as the reasoning that produced the categories and the
> `category + staleness` question; the shipped rule is per-topic retention in
> `REMINDER_POLICY` (`src/loop/states/collect.ts`) applied by
> `TriologueStore.blankNotesByTopic` / `evictNotesByTopic`.

```
fold(note) ⇔  lead
            ∧ note.category === 'NUDGE'
            ∧ staleness(note) ≥ STALE_ASSISTANT_ROWS
```

### `lead` is structural, not a runtime check

The fold was meant to live in `MessageStore`, which only the lead's `Triologue`
uses; `TriologueLite` was assumed not to. There is no `isLead` flag. That
assumption was wrong — `TriologueLite` owns a `MessageStore` too, so the
projection would have run on teammate and explorer paths as well (§7).

### `staleness` — derived, never stored

> A note's staleness is **the number of `assistant` rows that appear after it
> in the array**, recomputed on every outbound projection.

```
about to run LLM call k (one assistant row per call):
  notes injected before call k     → 0 assistant rows after → kept
  notes injected before call k-1   → 1 assistant row  after → FOLDED
  notes injected before call k-2…  → ≥2                   → FOLDED
```

Labelled by LLM call, not by COLLECT pass: a pass may span several calls (one
per tool round), and it is the assistant rows between the note and the present
that define staleness.

`STALE_ASSISTANT_ROWS = 1`, i.e. **"everything injected before the previous
`assistant` row is folded"** — the constant lived in `fold-notes.ts` and is gone
with it.

**The unit was an `assistant` row (one LLM call), not a turn.** A single turn can
contain many assistant rows — one per tool round — so a nudge emitted at
COLLECT was folded on the *second* LLM call of that same turn. Because the
throttled producers fire every 3 or 5 passes, a brief or worktree nudge was
therefore visible for roughly one LLM call — readable at the moment it fired,
which is the moment it was actionable — but "staleness" here was a per-call
counter, not a per-turn one. That short visible life is exactly what the
per-topic retention in `reminder-retention.md` replaces.

**Why 1 and not 2.** A larger threshold folds an older position, moving the
first divergent message further back in the prefix and costing more prompt-cache
re-prefill on every call. 1 keeps the stable prefix as long as possible while
still eliding everything older than the previous LLM call — without claiming,
as "superseded" would, that a replacement note is guaranteed to exist (§5).
The shipped retention rule makes the same choice by cadence instead
(`every` clamped to `MAX_NUDGE_EVERY = 5` and a per-topic `once`/`zero`).

### Why an `assistant` row is a clean boundary

`note()` defers whenever `ledger.size > 0` (`src/loop/triologue.ts:460-462`), so
a `user`-role note can **never** be interposed between an assistant's
`tool_calls` and its results. An `assistant` row is therefore an unambiguous
LLM-call boundary (one exception: synthetic TpAutoFixer bridge rows, which are
not real calls), and staleness never had to reason about tool batch structure.

VOCABULARY: "pass" is the right word exactly where the claim is that a boundary
fell *inside* a COLLECT cycle; "LLM call" everywhere else. Six sites originally
used the wrong one — that was a single conceptual slip, not six typos.

## 5. What a retired note looks like (historical)

The row was kept and only its `content` replaced:

```
[NUDGE] (earlier nudge — content elided)
```

The row is kept, but only its `content` is replaced:

```
[NUDGE] <void />
```

- the shape is `[CATEGORY] <void />` — the row's own `[CATEGORY] ` prefix is
  preserved and EVERYTHING after it is the fixed marker `VOID_PLACEHOLDER`
  (`src/loop/triologue/store.ts`), written by the single private `blankAt`.
  The topic is NOT echoed: a blanked row carries no subject a reader could
  mistake for live state, and the text is identical under every policy row
- no original content, no imperative, no claim that a successor exists. An
  earlier prose wording ("superseded by a later nudge") was false whenever the
  folded row was the last of its kind, which throttling makes common (todo every
  5), so it could invite the model to skip a still-live obligation. The prose
  placeholders were replaced by the tag for the same reason: the model reads a
  tag as a shape rather than parsing a sentence for meaning
- the lead's system prompt teaches the marker (`OUTPUT_BEHAVIOR_VOID_RULES_HEAD`
  in `src/loop/prompts/common.ts`): a `[CATEGORY] <void />` row was garbage
  collected, is unimportant by construction, and must not be reconstructed
- the `[CATEGORY] ` prefix is preserved so prefix-reading consumers keep working
  (`hint-round.ts`'s analyzer filter, `restoration.ts`'s readback)
- notes are **not merged**: each stale note becomes its own single line, so the
  "one note = one message" invariant (`triologue.ts:479-485`) holds

## 6. Insertion point (historical)

The removed projection sat on the outbound read path:

```
triologue.getMessages()
  └→ store.getFullMessages()               ← the array the model sees
       ├─ sysPrompt
       ├─ projectContext                   ← never folded (not conversation)
       └─ conversation                     ← store.getConversationForProvider()
                                              = foldStaleNudges(getRaw()) — a projection copy
```

`getFullMessages()` / `getConversationForProvider()` still exist and are still
the outbound path, but they no longer project anything: retention happens earlier,
on the stored rows, at COLLECT time.

`getFullMessages()` is documented in-tree as "the OUTBOUND path (`retryChat`,
explorer-agent, esc-wrap-up)" and "a single chokepoint for ALL message access",
so no projection can bypass the fold. The conversation segment is materialised
by `store.getConversationForProvider()` so the fold rule has ONE site.

**`/token` measures the same projection — through ONE read.** `triologue.getContextBudget()`
returns both `conversation` (tokens) and `conversationMessages` (rows), estimated
from the same `store.getConversationForProvider()` array, and the `/token` report
prints both from that single object. There is deliberately **no** message
accessor for `/token` to call: two reads could describe two payloads, and the
"messages" number would then qualify a token figure it did not come from. The
figure therefore describes the payload the next LLM call sends, not the raw
history. (Before this, both read `getRaw()`, so `/token` overstated the
conversation by the size of every folded nudge's body.)

Untouched by construction: `getMessagesRaw()`, `at()`, `length`, `tokenCount`,
the journal, and the display/livelog path. `getContextBudget` deliberately does
NOT change `tokenCount`/`needsCompact()`: compaction must keep firing on the
stored array (§2 "Non-goals: saving tokens" still holds — the fold removes no
message, so the budget the compaction threshold guards is unchanged).

## 7. Teammates — not structurally excluded

The tempting claim is that the fold lived in `MessageStore`, which "only the
lead's `Triologue` instantiates", so teammate workers "structurally cannot
acquire this behaviour". That claim is false: `TriologueLite` imports
`MessageStore`, owns one, delegates its `note()` into it, and returns
`store.getFullMessages()` from `getMessages()`. A teammate worker — and the
mindmap explorer — therefore ran the same projection. There was never an
`isLead` guard.

What actually kept the fold inert for teammates was narrower and weaker:
teammate producers emit `'REMINDER'`, never `'NUDGE'` (`teammate-worker.ts`).
That is a *category assignment*, not a structural exclusion — migrating a
teammate nudge to `NUDGE` would have turned folding on there with nothing to
stop it. The shipped design has no such asymmetry to reason about: retention is
keyed on the topic, and a topic absent from `REMINDER_POLICY` is not swept at
all.

Neither fix was needed in the end: the folding projection itself was removed, so
no consumer of `MessageStore` projects anything today.

## 8. Risks and verification

| risk | assessment |
|---|---|
| **Triologue parity (TP)** | Cannot break. The array, row count and role sequence are unchanged. `parityViolations` / `headViolations` see identical input. |
| **Journal / restore divergence** | Cannot occur. Folding writes nothing to the journal. |
| **`src/loop/hint-round.ts` prefix filter** | **Confirmed, must fix.** `/^\[(?:REMINDER\|WRAP_UP)\]/` — after migration, nudges no longer match, so stale nudges would be treated as ordinary conversation by the hint analyzer. The filter now reads `/^\[(?:NUDGE\|REMINDER\|WRAP_UP)\]/` and runs on `getMessagesRaw()` (the unfolded array), so the reason a `[NUDGE]` line is excluded is "not diagnostic", not "already elided". It is a *pre*-filter: a `[NUDGE]` line is only ever dropped from the analyzer's context, never from the model's. The retention placeholder keeps the original `[CATEGORY] ` prefix precisely so this filter keeps matching. |
| **Web UI rendering** | **Confirmed safe — no change needed.** User bubbles are admitted by a **`user_origin` marker**, not by content prefix or journal kind: `serve-history.ts:352` is `if (role === 'user' && record.user_origin !== true) return null; // injected note`. Notes reach the journal through `addMessage()` (`triologue.ts:1173`), which is called *without* `isUserOrigin`, so `NUDGE` is suppressed exactly like every other note. |
| **Compaction cache prefix** | **Confirmed safe for the fold, and a real cost for the sweep.** `compact.ts` takes its focus `forkChat` prefix from `getFullMessages()`, so the fold left it byte-identical. The in-place sweep mutates a stored row, so it invalidates the cached prefix once per sweep — which is why the sweeps are cadence-bounded (`every` clamped to `MAX_NUDGE_EVERY`) rather than run every round. |
| **Session reload** | **Better than the earlier draft.** The category is baked into the journaled content prefix (`[NUDGE] …`), so a reloaded session is classified correctly — no in-memory provenance field is needed. The sweep keys on `meta.topic`, so rows restored from an older journal (which carry no topic) match no sweep key and are never blanked. |
| **Prompt cache** | The fold position was fixed relative to the current LLM call, so re-prefill was bounded by about one call, not the whole history. |
| **Half-irreversible** | Code revert is a two-way edit (drop the member). But sessions written in the interim permanently carry a `[NUDGE]` prefix, and after a revert any prefix parser (e.g. the hint filter) mis-classifies them. Accepted explicitly. |

### 8.1 Resolved while drafting

Two questions were open when this document was first drafted. Both were closed
by reading the source:

1. **How does the Web UI hide injected notes — by content prefix or by journal
   kind?** Neither. It is the **`user_origin` marker**:
   `serve-history.ts:352` → `if (role === 'user' && record.user_origin !== true) return null; // injected note`.
   Notes are appended through `addMessage()` (`triologue.ts:1173`) without
   `isUserOrigin`, so a new category is suppressed with no UI change.
   *(The draft had assumed a prefix or `kind` list and flagged `NUDGE` as a
   possible UI regression. That risk does not exist.)*
2. **Is folding inside `getFullMessages()` safe with respect to the compaction
   cache prefix?** Yes, and it is marginally better than not folding.
   `compact.ts:183` builds the focus `forkChat` prefix from
   `getFullMessages()`, so the prefix is byte-identical on both sides of a
   fold. A retroactive deletion would have made them differ.

### 8.2 One comment was false

`src/loop/states/collect.ts` carried the comment *"REMINDER NoteCategory — no new
category needed."* That statement is what this design overturns, and the
migration rewrote it together with the category change.

## 9. Implementation order (as executed, historical)

| # | file | change |
|---|---|---|
| 0 | `docs/loop/note-taxonomy.md` | this document |
| 1 | `src/types.ts` | add `'NUDGE'` to `NoteCategory` |
| 2 | `src/loop/states/collect.ts` | migrate the four producers to `NUDGE` (team snapshot, todo, brief, worktree) and rewrite the stale comment (§8.2) |
| 3 | `src/loop/triologue/fold-notes.ts` (new, since removed) | pure `foldStaleNudges(messages)` + `STALE_ASSISTANT_ROWS` |
| 4 | `src/loop/triologue/store.ts` | call the fold on the conversation segment |
| 5 | `src/hint-round.ts` | extend the prefix filter to `(?:NUDGE\|REMINDER\|WRAP_UP)` |
| 6 | `src/tests/fold-notes.test.ts` | table-driven: staleness 0/1/2/3; `NUDGE` folds, the other five never do; folded output preserves length and role sequence |

Steps 3, 4 and 6 were later deleted when the per-topic sweep replaced the
projection; steps 1, 2 and 5 are still in force.

## 10. Verification (as executed, historical)

1. Unit: the four staleness buckets; each of the six categories; folded output
   has identical `length` and identical `role` sequence.
2. Integration: after three consecutive LLM calls, the outbound projection
   contains complete content only for the newest nudge (`src/tests/fold-notes-integration.test.ts`).
3. `vp check` and `vp test`, run against the exact bytes being committed.

The suites of steps 1–2 above died with `fold-notes.ts`; what pins the current
rule is `src/tests/context/shared/todo.test.ts` plus the retention tests around
`blankNotesByTopic` / `evictNotesByTopic`.

## 11. Review record

The change was reviewed line by line by four independent reviewers (core rule,
taxonomy split, store wiring, integration/tests). All four returned
**FIX-FIRST**; the defects were in the *justifications and documentation*, not
in the runtime logic — the projection itself was hand-traced clean on every
required array shape, and the consumer sweep (12 sites plus 3 unlisted) found no
consumer that needs true nudge text and receives folded text.

What the review changed, and why:

| # | finding | resolution |
|---|---|---|
| 1 | §7 / §2 / `types.ts` claimed teammates were *structurally* excluded. **False**: `TriologueLite` owns a `MessageStore`. | §7 states the (weak) guarantee that actually applied; two structural fixes are named. The shipped sweep has no such asymmetry — a topic absent from `REMINDER_POLICY` is not swept at all. |
| 2 | Placeholder asserted "superseded by a later nudge" — false for throttled producers. | Neutral wording `[NUDGE] (earlier nudge — content elided)`. A *successor check* was proposed and **rejected**: it would retain the last nudge of each kind verbatim, and the team snapshot (`collect.ts:165`) and worktree nudge (`:350-358`) stop firing when their state clears — so those rows would be not merely stale but FALSE, violating §5's "no original content". |
| 3 | `[NUDGE] (stale — omit)` proposed as the fix. | Rejected: "omit" is an imperative, violating §5. A false descriptive claim would have been traded for an unearned directive. |
| 4 | `isNudge()` could elide a genuine user message starting with `[NUDGE]`. | Now requires the trailing space **and** `user_origin !== true`. |
| 5 | `compact.ts` summarised `getRawMessages()` (true text) while the focus fork used `getFullMessages()` (folded) — the fold leaked through compaction. | Summary now reads `getFullMessages()`, so it describes what the model actually saw. `saveTranscript` still persists true text. |
| 6 | The staleness model implied one assistant row per **pass**; a pass spans many LLM calls. | §4 states the unit is one LLM call. Residual per-pass phrasing was tracked and rewritten across §4/§8/§10 and two comment blocks; per-call granularity is retained deliberately — pass granularity would need the cursor §2 rejects. |
| 7 | Stale line references across §3/§6/§9; a wrong test path; a false status line. | Line references replaced by symbols where they would keep drifting; the affected statements re-checked against the tree. |
| 9 | The channel block inside `runTodoNudge` is the only foldable content that is an **address** (`mail_to(name="<session-id>/lead")`) rather than a status. | Recovery is `peer_list`; a pointer is now appended to that one nudge. Rejected alternative: appending it to the shared todo message, which would pay tokens on every todo nudge even with no channels and cannot be aged independently of the todo list. |
| 8 | No test pinned the *negative* direction — that non-recomputable producers stay `REMINDER`. | Added; that direction is the dangerous one (silent, permanent loss of a user instruction, and both union members type-check). |

Two reviewer proposals were caught by other reviewers before they reached the
code: the successor check (#2) and the "omit" wording (#3). Both would have
introduced a worse defect than the one they fixed. This is recorded because the
reasoning matters more than the verdict — the same two ideas will look
attractive again to the next reader.