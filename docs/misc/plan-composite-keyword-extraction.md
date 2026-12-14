# Plan: Composite Keyword Extraction (X+Y+Z) in COLLECT

**Date:** 2026-09-16
**Status:** Implemented — `TurnVars` carries `lastBriefMessage` / `lastHintFocus` (`src/loop/state-machine.ts`, initialized at both `TurnVars` construction sites); `extractedKeywords` has been removed. `tool.ts` writes `turn.lastBriefMessage`; `src/loop/hint-round.ts`'s `generate()` / `retryLoop()` return `{ status: 'success'; focusOn }`; the COLLECT side consumes it with `turn.lastHintFocus = result.focusOn`. The composite text, the Y-change trigger and the 3-pass cooldown live on the `skillSuggester` singleton in `src/loop/states/collect-skill.ts`, which COLLECT calls.

## Goal

Improve the `extractedKeywords` → `suggestedSkills` pipeline by composing
keywords from three sources (X, Y, Z) and moving keyword extraction from the
PROMPT state to the COLLECT state.

| Source | Label | Meaning |
|---|---|---|
| X | last brief message | Agent's self-reported current focus |
| Y | last user query OR last steering note | User's current intent (the trigger) |
| Z | hint round `focus_on` | Recovery guidance from the last hint round |

## Background — Current Flow (BEFORE)

1. **PROMPT** (`src/loop/states/prompt.ts`): `extractKeywords(userQuery)`
   → `turn.extractedKeywords`. Only the user query text is used.
2. **TOOL** (`src/loop/states/tool.ts`): if `turn.extractedKeywords` is empty
   and the brief tool was called, `extractKeywords(briefMessage)` →
   `turn.extractedKeywords` (fallback).
3. **COLLECT** (`src/loop/states/collect.ts`): consume
   `turn.extractedKeywords`, match against the skill list, inject a HINT note
   with suggested skills.

**Problem:** Only the user query (Y) feeds extraction. The brief message (X)
is a weak fallback that only fires when Y produced nothing. The hint round's
`focus_on` (Z) is never used. The autonomous null-input path (PROMPT returns
COLLECT without user input) gets zero skill discovery.

## New Flow (AFTER)

1. **PROMPT**: no extraction — only sets `turn.lastUserQuery`.
2. **TOOL**: no extraction — stores `turn.lastBriefMessage` (one line).
3. **COLLECT**: `skillSuggester` (`src/loop/states/collect-skill.ts`)
   composes the X+Y+Z text → if Y changed AND the cooldown expired →
   `extractKeywords(compositeText)` → match against skills → inject HINT.

### Why move to COLLECT

All three sources converge in COLLECT:

- Steering notes are drained here (Y).
- The hint round fires here (Z).
- The brief message from the prior TOOL pass is on TurnVars (X).

The autonomous null-input path gets skill discovery for free because COLLECT
runs on every pipeline pass regardless of input source.

## Throttle Design

**Trigger:** Only Y changes (new user query or new steering note). X and Z
enrich the composite but never trigger extraction by themselves.

**Rationale:**

- A brief message (X) fires frequently during work — triggering skill
  discovery on every brief would be noisy.
- A hint round (Z) fires during confusion recovery — not a "new task"
  signal.
- Only user content (Y) represents a genuine context shift where new skills
  might be relevant.

**Cooldown:** After extraction fires, suppress for **3** COLLECT passes even
if Y changes again. Prevents rapid re-triggering from consecutive user
messages.

**Composite text construction:**

```typescript
// X — last brief message (agent's self-reported focus)
// Y — steering note, else last user query (the trigger source; the steering
//     note has precedence because it is the freshest mid-task direction)
// Z — last hint round focus_on (recovery guidance)
const query = skillSuggester.computeQuerySource(firstSteerNote, turn.lastUserQuery);
const compositeText = skillSuggester.buildCompositeText(
  turn.lastBriefMessage, query, turn.lastHintFocus);
```

**Trigger + cooldown check:**

```typescript
// Decrement cooldown each pass (state lives on the skillSuggester singleton)
skillSuggester.decrementCooldown();

// Only extract when Y changed AND cooldown expired AND the composite is meaningful
if (skillSuggester.shouldExtract(
      skillSuggester.queryChanged(query), skillSuggester.getCooldown(), compositeText)) {
  const keywords = await ctx.core.escAware(
    async (ac) => extractKeywords(compositeText, ac.signal),
    () => [] as string[],
  );
  // Mark BOTH the trigger source AND the fallback source as "seen" so
  // neither re-triggers spuriously. Without marking the fallback
  // (lastUserQuery) when a steering note was the trigger, the consumed
  // steering note would disappear on the next pass and the unchanged
  // lastUserQuery would re-trigger after cooldown expires.
  // (Review finding BUG 1 — spurious double-trigger.)
  skillSuggester.markQuerySeen(firstSteerNote ?? turn.lastUserQuery);
  if (firstSteerNote && turn.lastUserQuery) {
    skillSuggester.markQuerySeen(turn.lastUserQuery); // also mark the fallback as seen
  }
  skillSuggester.armCooldown();
  // ... match keywords against skills (current step 6 logic), inject HINT
}
```

The `>= 4` guard matches the existing trivial-query skip in
`keyword-extractor.ts` (line 48) — avoids an LLM call for empty or
single-char composites.

## Data-Availability Gaps

### X — Last Brief Message (new `TurnVars.lastBriefMessage`)

The brief message is only available at tool execution time. Currently it is
extracted synchronously in `tool.ts` and never persisted. Fix:

- **TOOL state** (`tool.ts`, inside the existing `if (toolName === 'brief')`
  block, after the `turn.nextBriefNudge = 5` reset): `turn.lastBriefMessage =
  briefMessage;`. The `briefMessage` variable is already parsed; the storage
  line replaces the old extraction block.
- **TurnVars** (`state-machine.ts`): `lastBriefMessage: string`, initialized
  to `''` at both `TurnVars` construction sites.
- **Scope:** Turn-scoped — resets to `''` at each PROMPT/AWAIT boundary.

### Z — Hint Round `focus_on` (expose from HintRoundManager)

`HintRoundManager.generate()` currently returns `'aborted' | 'success' |
'compact'` — the parsed `HintData` (including `focus_on`) is private and
discarded after formatting the HINT note. Fix:

1. **`hint-round.ts`** — change the return type of `generate()` and
   `retryLoop()` to:
   ```typescript
   'aborted' | 'compact' | { status: 'success'; focusOn: string }
   ```
   On the `'success'` path in `retryLoop()` (after
   `this.deps.note('HINT', ...)`), return `{ status: 'success', focusOn:
   hintData.focus_on }` instead of `'success'`. The `'aborted'` and
   `'compact'` paths return as before. The caller in `generate()`
   propagates this through the retry loop unchanged (it only checks `!==
   'retry'`).

2. **`collect.ts`** — in the hint round block, after a successful result:
   ```typescript
   if (result !== 'aborted' && result !== 'compact') {
     turn.lastHintFocus = result.focusOn;
   }
   ```
   Add `lastHintFocus: string` to TurnVars, initialized to `''`.

3. **`triologue.ts`** — update the `generateHintRound()` return type
   annotation (pass-through). No logic change.

## Files to Change

| # | File | Action | Details |
|---|---|---|---|
| 1 | `src/loop/state-machine.ts` | EDIT | TurnVars: remove `extractedKeywords`, add `lastBriefMessage: string`, `lastHintFocus: string`. Initialize at both construction sites. (`lastSkillY` / `skillDiscoveryCooldown` never landed on TurnVars — the trigger cursor and cooldown live on the `skillSuggester` singleton.) |
| 2 | `src/loop/states/prompt.ts` | EDIT | Remove the `extractKeywords` import and the extraction block: the `turn.extractedKeywords = await escAware(...)` call and the `isDebuggingPrompt()` debug print. |
| 3 | `src/loop/states/tool.ts` | EDIT | Remove the `extractKeywords` import. In the `if (toolName === 'brief')` block: replace the extraction sub-block with `turn.lastBriefMessage = briefMessage;`, keeping `turn.nextBriefNudge = 5`. |
| 4 | `src/loop/hint-round.ts` | EDIT | Return type: `'aborted' \| 'failed' \| { status: 'success'; focusOn: string }` from `generate()`, `'aborted' \| 'retry' \| { status: 'success'; focusOn: string }` from `retryLoop()`. Success path returns `focusOn`. |
| 5 | `src/loop/triologue.ts` | EDIT | Update `generateHintRound()` return type annotation (pass-through). |
| 6 | `src/loop/states/collect-skill.ts` (called from `collect.ts`) | EDIT | Own the composite X+Y+Z extraction, the Y-change cursor and the 3-pass cooldown on the `skillSuggester` singleton; `collect.ts` captures `focusOn` from a successful hint round into `turn.lastHintFocus` and delegates matching + HINT injection. The `turn.extractedKeywords` consumption is gone. |

**No new files in `src/`.** No config changes. `keyword-extractor.ts` is
unchanged.

## Edge Cases

1. **First COLLECT pass of a turn (auto mode, no user input):**
   `lastUserQuery` is `''`, no steering note, no brief yet, no hint round.
   Composite text is empty → the `>= 4` guard skips extraction. No LLM call,
   no HINT. Correct — nothing to discover yet.

2. **Steering note drained this pass (Y = firstSteerNote):** Triggers
   extraction even if `lastUserQuery` is empty (auto mode with webui
   steering). `turn.lastSkillY` is set to `firstSteerNote` to prevent
   re-triggering on the next pass.

3. **Hint round fires this pass (Z captured):** `turn.lastHintFocus` is set
   in step 3. If Y also changed, the composite includes Z. If Y did not
   change, no extraction fires — but Z is persisted for the next Y-change
   trigger.

4. **Multiple briefs in one turn:** Each brief overwrites
   `turn.lastBriefMessage`. Only the latest brief enriches the composite.
   Correct — the latest brief reflects the agent's most recent
   self-assessment.

5. **Compact mid-turn (hint round signals compact):** The compact path
   resets confusion, sequence, hooks. TurnVars are NOT reset (persist
   across COLLECT→COLLECT mid-turn). `lastHintFocus` is NOT updated on the
   compact path (the hint round returned `'compact'`, not success). The
   stale value from a previous hint round persists. Acceptable: after
   compaction, the next Y-change uses whatever Z is available.

6. **ESC during extraction:** `escAware` returns `[]` on interrupt. The
   cooldown is NOT set (extraction did not complete). `lastSkillY` is NOT
   updated. Next pass retries if Y is still "changed". Mirrors current
   behavior in `prompt.ts`.

## Testing

| # | Test file | What it covers |
|---|---|---|
| 1 | `src/tests/loop/states/collect-keyword-discovery.test.ts` (NEW) | Composite text construction, Y-change detection, cooldown decrementation, skip-when-empty, steering-note-priority-over-userQuery, HINT injection on match, no-HINT on no-match, **steering-note-then-no-steering-note multi-pass spurious double-trigger** (Review BUG 1) |
| 2 | `src/tests/loop/hint-round.test.ts` | `generate()` returns `{ status: 'success', focusOn: '...' }` on success, `'aborted'` on ESC, and the compact branch when `should_compact` |
| 3 | `src/tests/state-machine/state-machine.test.ts` (EDIT) | Replace `extractedKeywords` assertions with the new TurnVars fields |
| 4 | `src/tests/loop/esc-test-helpers.ts` (EDIT) | Replace `extractedKeywords: []` with the new field initializers in the TurnVars mock |

## Design Review Notes

### Scope

- `extractKeywords()` (keyword-extractor.ts) is unchanged — it already
  handles multi-language input and returns 2-5 English keywords. The change
  is purely *what text* we feed it and *where* we call it.
- Six source files, all small targeted edits. The largest change is the
  extraction block itself, which moved into `collect-skill.ts` — the
  matching/HINT-injection logic is reused verbatim, just gated by the new
  trigger.
- No new files in `src/`, no new abstractions.

### Correlation

- The `hint-round.ts` return type change ripples to `triologue.ts` (facade
  type) and `collect.ts` (caller). All three must change together — a
  partial change causes a type error.
- The TurnVars field changes ripple to `state-machine.ts` (definition + two
  init sites), `prompt.ts` (removes a write), `tool.ts` (removes a write,
  adds a new write), and `collect.ts` (removes a read, adds new reads).
- No ordering constraint between the hint-round and TurnVars changes — they
  are independent axes that converge in `collect.ts`.
- `turn.extractedKeywords` as a cross-state shuttle becomes unnecessary —
  keywords are produced and consumed in the same COLLECT function. The field
  and its consume-clear pattern are removed entirely.

## Review Findings (Counterwork Peer Review)

**Method:** Counterwork/Debate pattern. deepseek-reviewer (skeptical stance)
terminated due to repeated LLM watchdog timeouts. glm-reviewer delivered
both constructive (round 1) and skeptical (round 2) positions, verified
all claims against the 6 source files.

### Verdict: Plan is sound

All 5 constructive gaps proposed in round 1 were withdrawn under skeptical
scrutiny in round 2:

1. **Brief accumulation** → adds noise, latest-only is correct.
2. **Compact-path focus_on** → stale after compaction wipes context; the
   plan's design (don't capture on compact path) is correct.
3. **Composite text order (Y+X+Z)** → LLM keyword extraction isn't
   sequential reading; order has negligible effect.
4. **Cooldown re-arm only on match** → would allow re-extraction of
   unchanged composites on every Y-change, wasting LLM calls.
5. **wiki_query opportunity** → scope creep; conflates skill matching with
   knowledge retrieval.

### BUG 1 (found & fixed): Spurious double-trigger after steering note exhaustion

When a steering note triggers extraction, `lastSkillY` is set to the
steering note text. On subsequent passes the steering note is consumed
(`firstSteerNote = null`), so `yChanged` falls back to checking
`lastUserQuery` — which was set before the steering note arrived and
differs from `lastSkillY`. After the 3-pass cooldown expires, extraction
fires again on the same stale user query.

**Fix:** After extraction, mark BOTH the trigger source AND the fallback
source as "seen" (see the updated trigger + cooldown check above). This
prevents the fallback `lastUserQuery` from re-triggering after a steering
note is consumed.

### Verified claims

- The return type change is fully accounted for — all callers traced
  (`generate()` retry loop checks `!== 'retry'`, `collect.ts` string
  comparisons for `'aborted'`/`'compact'` still work, `triologue.ts`
  pass-through).
- TurnVars reset boundaries are correct at both construction sites in
  `state-machine.ts`.
- No missed downstream consumers of `extractedKeywords`.

### Test amendment

Added a test case for the steering-note-then-no-steering-note multi-pass
spurious double-trigger scenario to the new
`collect-keyword-discovery.test.ts`.