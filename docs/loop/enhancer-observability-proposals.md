# Loop enhancer observability — Delphi proposal ledger

> **Live document.** Written and updated by the lead while the Delphi round
> runs. Read it before proposing or scoring; it is the single source of truth
> for what has already been proposed and how it scored.
>
> Scope: how a **loop enhancer** (today `HintRound` and `SteeringManager`)
> makes its own behaviour legible at runtime — what it did, why, with what
> inputs, and with what effect on the turn.

## Scope ruling (lead)

In scope:

1. The two enhancers themselves — `src/loop/hint-round.ts`,
   `src/loop/steering-manager.ts`.
2. The call sites that drive them — COLLECT's hint step, the steering enqueue
   / consume sites, and the composition root that constructs them.
3. The channel a proposal lands in: `agentIO.verbose(...)` categories, the
   `[HINT]` triologue note, briefs, tests' ability to assert on the trace, and
   new structured trace records if a proposal argues for them.

Out of scope (do not spend a proposal on it):

- The whole agent loop, the LLM engine, or the Web UI debug catalogue as such.
- Making the enhancers stateful, or moving work out of them — this round is
  about seeing what they do, not reshaping what they do.
- Anything whose only evidence is "it would be nice to have a log line" with
  no consumer able to use it.

## Scoring rules

Every live teammate scores **every** proposal on a 1-10 scale:

- **Cost** — how much code and risk the change carries.
- **Signal** — whether the new observation answers a question someone actually
  asks when the enhancer misbehaves.
- **Contract fit** — whether it respects the enhancer's existing invariants
  (stateless, caller lands the note, no `MachineEnv` binding).

The lead records the arithmetic mean of the scores received. A proposal is
**strong** when its mean is above 7.

## Proposals

Proposals are numbered `P01`, `P02`, … in submission order and are never
renumbered. Scores are in `a / b / c / d / e / f` order. Mean is the arithmetic
mean of all six.

### Round 1 — proposer audit-source-a (hint-round foundation)

| ID | Owner | Proposal | Scores a/b/c/d/e/f | Mean |
|---|---|---|---|---|
| P01 | audit-source-a | A structured `hint_round` loop event: emit `{confusionIndex, messageCount, gateOpen, outcome, attempts, focusOn}` from `run()` — including on the silent gate path, which is the highest-information branch today | 8/9/8/8/9/7 | **8.17** |
| P02 | audit-source-a | A `steering_event` loop event from `addNote`/`drainNotes`/`clear`/`takeForDelivery`: `{op, reason?, ids, queueLenAfter, caller?}` — and give `lastClearReason` a real consumer or delete it | 6/6/7/9/7/6 | **6.83** |
| P03 | audit-source-a | Retag `hint-round.ts`'s verbose calls by stage (`hint:gate` / `hint:llm` / `hint:parse` / `hint:wiki`) instead of every one claiming `'triologue'`; pure string change, zero behaviour risk | 7/7/6/6/4/5 | **5.83** |
| P04 | audit-source-a | Carry the wiki pre-filter's mute reason out via `HintOutcome.inject.wikiMuted` (`no-hit` / `no-hits-both` / `search-error`) so COLLECT can land it in the `[HINT]` note — enhancer still only reports, caller still lands | 8/8/9/5/8/9 | **7.83** |
| P05 | audit-source-a | Drive `hint-round.test.ts` and `steering-manager.test.ts` from `captureLoopEvents()` so the observation layer itself has regression protection — the acceptance gate for P01/P02/P04, no production change | 5/5/5/7/6/8 | **6.00** |

### Round 2 — proposer audit-source-b (the SteeringManager half)

| ID | Owner | Proposal | Scores a/b/c/d/e/f | Mean |
|---|---|---|---|---|
| P06 | audit-source-b | A zero-dependency pure `explainTakeForDelivery(isParked, wrapUpInFlight)`, called from inside `takeForDelivery` itself (single source of truth, behaviour unchanged) so the caller's `null` branch can say *which* of three runtime-indistinguishable reasons fired | 7/9/7/8/8/7 | **7.67** |
| P07 | audit-source-b | Close the wipe-reason chain: `serve-hub.ts:392` calls `clear('serve-stop')` instead of a bare `clear()` (today `lastClearReason` is permanently `'clear'` in real runs) and wire `getLastClearReason()` into the existing verbose/log consumers | 8/8/8/8/7/6 | **7.50** |
| P08 | audit-source-b | Put the note ids on the consume lines: `collect.ts:396` and `prompt.ts:530` record only a count, though ids are the wire currency (`steerId` echo, `resolveBoomerang`, `markDelivered`) | 7/7/7/7/5/6 | **6.50** |
| P09 | audit-source-b | Trace the delivery-provenance decision after `prompt.ts:369 takeDelivered()`: `delivered` / `journaled` / `textMatch` ⇒ `suppressBubble`, and annotate `steerDelivery` at `:568` — the double-bubble bug's crime scene, currently silent | 8/8/7/9/9/8 | **8.17** |
| P10 | audit-source-b | A read-only `getObservation(): {enqueued, drained, queueLen, lastDeliveredIds, lastClearReason, revision}` — pure getters plus two write-only counters that never feed a decision | 4/5/4/4/4/3 | **4.00** |
| P11 | audit-source-b | Trace `isParked` / `wrapUpInFlight` back to their sources at the `null` branch: both are single-field pull reads (`inputResolver !== null` at serve-hub.ts:719-721; `wrapUpState.promise !== null` at wrap-up-state.ts:76-78) with no record at decision time, so a held note cannot be explained | 7/7/8/8/8/8 | **7.67** |
| P12 | audit-source-b | Guard against write-only-counter rot in P10: `drainCount` is incremented only in `drainNotes` (`:241`) and nothing ties it to the real consume sites. Pure test, **bound to P10**: void if P10 is rejected | 5/5/5/4/3/6 | **4.67** |

### Round 3 — proposer audit-doc-c (hint-round, avoiding the taken slots)

| ID | Owner | Proposal | Scores a/b/c/d/e/f | Mean |
|---|---|---|---|---|
| P13 | audit-doc-c | Structure `retryLoop`'s three failure classes: `:503-521` logs them as free text and a terminal failure collapses to `{kind:'continue'}`, so COLLECT cannot tell "never produced JSON" from "produced JSON whose fields failed the schema". Carry `attempts` + `lastFailureClass` | 7/7/6/6/6/8 | **6.67** |
| P14 | audit-doc-c | Snapshot the *provenance* of the two gate inputs: `:285-290` reads `confusionIndex` and `messageCount` without recording where they came from, though `confusionIndex` has 12+ writers. Record `{confusionIndex, messageCount, resetCountSinceLastHint}` | 5/7/6/6/5/6 | **5.83** |
| P15 | audit-doc-c | Verify `focusOn` reaches its downstream use: collect.ts:667 writes `turn.lastHintFocus`, whose only reader is `buildCompositeText` (collect-skill.ts:529) — and `:533` returns early when `compositeText.trim().length < 4`, so the hint's focus can die after burning an LLM round | 7/8/7/8/8/8 | **7.67** |
| P16 | audit-doc-c | Separate the three abort causes that collapse into one: `:365` (`isNeglectedMode()`), the `escAware` cleanup (`:299-303`) and the `neglected` flag into `retryChat` (`:495`) all return `{kind:'stop'}`. Carry `abortCause: 'esc' \| 'neglected' \| 'stream-aborted'` | 4/9/7/8/8/7 | **7.17** |
| P17 | audit-doc-c | Record `pendingSkills`' read moment: `run()` reads `env.conditions.getPending()` right after the gate (`:295`), then `generate()` runs inside `escAware` while the value is only used later in `buildStateSections()` — an LLM round trip separates read from use | 4/5/5/4/5/5 | **4.67** |
| P18 | audit-doc-c | Give the gate branch one assertion (not the whole file): `:287-289` is the lowest-covered high-information branch, and the 13 verbose calls have zero assertions. Uses existing text so it does not depend on P01 | 6/4/4/5/4/3 | **4.33** |
| P19 | audit-doc-c | Make `clear(reason)` compile-time mandatory: `steering-manager.ts:331` defaults `reason` to `'clear'`, which is how `serve-hub.ts:392` ended up passing nothing; production has exactly two call sites (`:392`, `:915`) | 6/6/6/4/6/5 | **5.50** |

### Round 4 — proposer audit-doc-d (10 proposals; consumer named in three parts)

| ID | Owner | Proposal | Scores a/b/c/d/e/f | Mean |
|---|---|---|---|---|
| P20 | audit-doc-d | Measure what a hint round costs: `run()` (`:284`, from collect.ts:648) has no timing and no token accounting, though `:481` is a synchronous `retryChat`. Attach `elapsedMs` + `tokenDelta`; consumer is `collect.ts:697`'s call to `logVerboseStats` (defined `:608`), later in the same pass | 8/7/6/8/5/7 | **6.67** |
| P21 | audit-doc-d | Assert enhancer identity at runtime: compare the instance a state receives against the holder's at collect.ts:647. **Trigger unreachable by construction** — single instances, one construction site — so it guards an unrepresentable state | 4/4/4/6/4/6 | **4.67** |
| P22 | audit-doc-d | Receipt for the `[HINT]` landing: `collect.ts:658` posts the note and stops, leaving no evidence of which message index it landed at. The `:654-666` catch already covers write *failure*, so this only adds write *position* | 7/6/6/6/3/7 | **5.83** |
| P23 | audit-doc-d | Record the hint prompt's composition sizes. **The stated consumer is the dump itself** — `agentIO.verbose('triologue', truncatedPrompt, '')` at `:483` already prints the whole prompt | 4/5/5/5/4/5 | **4.67** |
| P24 | audit-doc-d | Count the steer-state broadcast's reach. **Two defects**: the client count already ships in the diagnostics snapshot (`serve-hub.ts:958`), and the cited `:498` is the generic `private log(msg)` helper, not a broadcast reader | 4/5/6/7/3/4 | **4.83** |
| P25 | audit-doc-d | Close the "Generating hint..." bracket: `:294` briefs when the gate passes, `:331` warns on failure — only success says nothing. Partly falsified: the `[HINT]` note itself lands in the conversation | 5/8/8/5/5/7 | **6.33** |
| P26 | audit-doc-d | Record the after-effects of ESC: the abandoned promise keeps running — confirmed at `core.ts:1199`, where the losing `operationPromise` only gets a `.catch` — and its result is dropped without a record | 3/5/5/5/3/5 | **4.33** |
| P27 | audit-doc-d | Put a budget on the `[HINT]` body: `:540-542` joins the sections with no cap recorded. The only reader is the `-v` operator and no branch changes on it | 3/4/4/5/3/5 | **4.00** |
| P28 | audit-doc-d | Expose the id gap after a wipe via `lastIssuedId`. **Out of scope: lands in `src/web`**, and `adoptSteering` replaces the table wholesale, so it cannot detect a missing id even if told | 3/4/3/4/3/3 | **3.33** |
| P29 | audit-doc-d | Record the startup enhancer census: the composition root logs only when an adopt happens (state-machine.ts:216-218). The only reader is the boot-time operator, once | 2/4/4/4/2/4 | **3.33** |

### Round 5 — proposer audit-test-e (test-side; every row carried `verified:`)

| ID | Owner | Proposal | Scores a/b/c/d/e/f | Mean |
|---|---|---|---|---|
| P30 | audit-test-e | Cover the gate's equality boundary: `hint-round.ts:289` tests `< threshold \|\| < MIN`, and the suite only exercises `confusionIndex: 9` and the default 12 — no case sits exactly on 10 / 6, so flipping `<` to `<=` stays green while costing the user an entire round of HINT | 8/9/8/8/8/8 | **8.17** |
| P31 | audit-test-e | Cover `:634`'s ESC-during-wiki guard. `:814` already covers the upstream "already aborted → don't call the LLM" branch, so the residual window is narrow and the consequence is one missing suggestion | 8/7/5/5/6/6 | **6.17** |
| P32 | audit-test-e | Cover `:578`'s swallowed-fault trace: while aborted, `isCancellation` swallows *any* error, so this verbose is the only record of a real fault vs a user ESC. Deleting it changes no behaviour | 7/6/7/6/7/7 | **6.67** |
| P33 | audit-test-e | Assert the COLLECT-side write of `turn.lastHintFocus`: `collect.ts:667` assigns it, yet the inject stub at `collect-esc-hint.test.ts:312` has **no `focusOn`**, so writing `undefined` passes | 8/8/8/8/7/7 | **7.67** |
| P34 | audit-test-e | Give the test's triologue double the real note invariant: `triologue.ts:538` guarantees one note = one message with a `[CATEGORY] ` prefix, which `collect-skill.ts:86` anchors on. Protects the double's fidelity, not the product | 6/7/6/7/6/6 | **6.33** |
| P35 | audit-test-e | Cover the unregistered fallback's identity: `:388` keeps one instance whose docstring promises stable identity; `steering-manager.test.ts:174` only asserts "registered → returns owner". Per-call `new` splits `addNote` from `markJournaled` with nothing failing | 6/8/7/7/5/7 | **6.67** |
| P36 | audit-test-e | Remove the enhancer contract from `as never`: **63** casts (the proposal claimed 69) so a change in `retryChat`'s shape compiles silently. A whole-file de-assertion overhaul | 7/4/4/4/5/4 | **4.67** |
| P37 | audit-test-e | Make `emit()`'s observer isolation visible. **Already covered** — `steering-observer.test.ts:87` turns red if the try/catch goes | 4/4/6/5/6/6 | **5.17** |
| P38 | audit-test-e | Pair `__resetSteeringManagerForTests` with a teardown. The "no `afterEach`" claim is overstated — two suites have one, they just don't call the seam; Vitest's per-file isolation covers the rest | 5/5/7/6/4/5 | **5.33** |
| P39 | audit-test-e | Stop the fixture inventing a disconnected manager: `esc-test-helpers.ts:236` defaults `steering: options.steering ?? new SteeringManager()`, so `env.steering` and the holder can differ. Only misleads when the option is forgotten | 5/7/7/6/5/7 | **6.17** |

### Round 6 — proposer audit-test-f (the batch that crosses 50)

| ID | Owner | Proposal | Scores a/b/c/d/e/f | Mean |
|---|---|---|---|---|
| P40 | audit-test-f | Back-test the hint prompt's sections: six sections concatenate at `:432-437` and nothing records whether any is used. An experiment (ablate, re-run the LLM), not a deliverable — no consumer can hold it | 5/6/6/4/3/6 | **5.00** |
| P41 | audit-test-f | Document where the two magic thresholds came from: `:71` (`10`) and `:73` (`6`) are bare literals, while the neighbouring `HINT_WIKI_SIMILARITY_BAR` (`:93-98`) has an env override and a written rationale — two governance standards in one file | 7/7/6/7/6/7 | **6.67** |
| P42 | audit-test-f | Cross-assert `focusOn` against the note. **Divergence does not hold**: `:543` and `:558` read one field and `validateHintData` trims in place (`:711`), so they cannot differ by construction. (Cited `:540`, an empty-string push.) | 6/8/8/7/3/5 | **6.17** |
| P43 | audit-test-f | `addNote` has neither capacity cap nor hold TTL (`:205-208`). Capacity governance rather than observability, and a TTL would silently discard user steering | 5/5/6/5/5/6 | **5.33** |
| P44 | audit-test-f | Record the two enhancers' construction order (`:1038` import time vs state-machine.ts:215). The contrast is real, but `new HintRound()` takes no arguments and cannot throw — no failure mode to observe | 7/7/5/6/3/5 | **5.50** |
| P45 | audit-test-f | Bound the hint brief's frequency: `:294` per gate pass and `:331` on exhaustion have no dedupe key, and confusion is preserved after failure, so the next pass re-briefs. The pair is mutually exclusive, so it is not unbounded spam | 6/6/7/6/6/7 | **6.33** |
| P46 | audit-test-f | Name which gate condition failed: `:288-291` short-circuits on `\|\|`, so only "the gate closed" is knowable. Genuinely finer than P01's `gateOpen` — the two causes need opposite fixes — though it lands as a P01 payload field | 6/7/6/6/7/7 | **6.50** |
| P47 | audit-test-f | Give the retry verbose a machine-readable class (`:504`/`:510`/`:519`). **A sub-step of P13**, whose `lastFailureClass` payload is exactly this. (The proposal cited `:501`, which is a `try {`.) | 5/8/5/4/4/5 | **5.17** |
| P48 | audit-test-f | Bind the REMINDER's note indices to ids: `collect.ts:389` renders `(${i + 1})`. The `(i)` is a render index, so "no correspondence" is trivially true, and P08 already puts ids on the drain line — no reader joins across lines | 4/7/5/4/5/5 | **5.00** |
| P49 | audit-test-f | Make "drained, nothing there" distinguishable from "drain never ran": `:239-241` returns early on an empty queue — correct design whose cost is that every pass's drain is invisible. Not a P02 duplicate: an empty drain is precisely a non-mutation | 5/8/7/6/5/6 | **6.17** |
| P50 | audit-test-f | Count the steering listeners (`:139`, `:181-184`). **The stacking premise is refuted** — `serve-lifecycle.ts:142-143` unsubscribes before re-subscribing and `:207-208` documents the stop-side teardown, so the count is only ever 0 or 1 | 6/7/4/5/4/6 | **5.33** |
| P51 | audit-test-f | Log `HINT_WIKI_SIMILARITY_BAR`'s effective value (`:93-98`). Weakened by `:665`, which already logs `bar=${threshold}` on the no-hit path — the parameter is printed precisely when a mute is being explained | 5/6/5/4/4/6 | **5.00** |

## Final totals

**51 proposals** (P01–P51), every one scored by all six teammates.
**10 proposals above 7.0:**

| Rank | ID | Mean | What it observes |
|---|---|---|---|
| 1 | P01 | 8.17 | A structured `hint_round` event — including the silent gate path |
| 1 | P09 | 8.17 | The `suppressBubble` decision (the double-bubble bug's crime scene) |
| 1 | P30 | 8.17 | The gate's `<` / `<=` equality boundary, unpinned by 53 tests |
| 4 | P04 | 7.83 | The wiki pre-filter's mute reason, carried into the `[HINT]` note |
| 5 | P06 | 7.67 | `explainTakeForDelivery` — which of three `null` reasons fired |
| 5 | P11 | 7.67 | Why `isParked` / `wrapUpInFlight` had the values they did |
| 5 | P15 | 7.67 | Whether `focusOn` ever reaches `buildCompositeText` |
| 5 | P33 | 7.67 | The COLLECT-side write of `turn.lastHintFocus` |
| 9 | P07 | 7.50 | The `clear(reason)` chain, permanently `'clear'` in real runs |
| 10 | P16 | 7.17 | Separating the three abort causes collapsed into `{kind:'stop'}` |

**Near misses (6.5–6.9)**, kept as follow-ups: P02 6.83, P13 6.67, P32 6.67,
P35 6.67, P41 6.67, P46 6.50.

**Rejected by the room** (kept on record so nobody re-proposes them): P28 3.33
(out of scope, `src/web`), P29 3.33, P27 4.00, P10 4.00, P18 4.33, P26 4.33,
P36 4.67, P12 4.67, P21 4.67.

## Method notes

- Six proposers, six rounds: a → b → c → d → e → f. Each batch was scored by
  the five non-proposers plus the proposer; means are arithmetic over the six
  columns.
- **Three rounds ran without a verification rule** and produced claims that did
  not survive `rg` — round 4 yielded zero proposals above 7. From round 5 on,
  proposers had to quote the cited line (`verified: <file:line> = <actual
  code>`) before submitting, and the refutations in rounds 5–6 are what that
  rule caught: an already-covered invariant (P37), a wrong count (P36, 63 not
  69), a wrong line (`:501` is a `try {`; `:540` is an empty-string push), a
  false premise (P42's divergence, P50's listener stacking), and a hidden
  upstream fact (`:665` already logs the bar).
- **The question that separated 7s from 5s:** *delete the behaviour this
  proposal protects — does any test go red?* P30, P33 and P35 are the ones
  where the answer was no.
- **Scope held throughout**, and the two proposals that overstepped (P28 into
  `src/web`, P43 into capacity governance) were scored down rather than
  reinterpreted.
