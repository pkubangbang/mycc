# Loop enhancer observability — implementation status

Ten proposals from the Delphi round scored above 7.0. All ten have landed.
Recorded here is what each one now makes observable, and the note that matters
for whoever touches the enhancers next.

## Landed

| ID | Mean | Change | Where |
|---|---|---|---|
| P01 | 8.17 | `hint_round` loop event + payload, emitted on all four exits: the silent gate (`gateOpen:false` with both inputs), `injected`, `failed` (with the attempt count), `aborted` (with its cause). Reaches `-v` through the forwarder in `agent-repl.ts` | `src/loop/loop-events.ts`, `src/loop/hint-round.ts`, `src/loop/agent-repl.ts` |
| P04 | 7.83 | The wiki pre-filter's mute reason reaches the `[HINT]` note: `no-hit` says the knowledge base has nothing, `search-error` says the lookup broke. Two different next actions that used to render identically | `src/loop/hint-round.ts` |
| P06 | 7.67 | Pure `explainTakeForDelivery(queueLength, isParked, wrapUpInFlight)`; `takeForDelivery` delegates to it so the five-row matrix has one source of truth | `src/loop/steering-manager.ts` |
| P07 | 7.50 | `clearSteering()` passes `'serve-stop'` instead of taking the `'clear'` default, so `lastClearReason` stops being permanently uninformative | `src/serve/serve-hub.ts` |
| P09 | 8.17 | The `suppressBubble` decision is traced at the instant it is final: `delivered` / `journaled` / `textMatch` ⇒ `suppressBubble` — the double-bubble bug's crime scene | `src/loop/states/prompt.ts` |
| P11 | 7.67 | `flushSteeringAtSeam` takes both inputs once, passes them to the pure decision, and on a HELD non-empty queue logs the reason plus each input's source | `src/serve/serve-hub.ts` |
| P15 | 7.67 | A hint focus that dies at the extraction gate is recorded: `buildCompositeText` folds `turn.lastHintFocus` in, and the `<4`-char early return now says so instead of discarding silently | `src/loop/states/collect-skill.ts` |
| P16 | 7.17 | The three abort sources are distinguishable: `{ status: 'aborted'; abortCause: 'esc' \| 'neglected' \| 'fault-during-esc' }` instead of one `{kind:'stop'}` | `src/loop/hint-round.ts` |
| P30 | 8.17 | Two gate-boundary cases (`confusionIndex=10`, `messageCount=6`) — the only tests that distinguish `<` from `<=` | `src/tests/loop/hint-round.test.ts` |
| P33 | 7.67 | The COLLECT-side write of `turn.lastHintFocus` is asserted, including the case where the outcome omits it | `src/tests/loop/states/collect-hint-focus.test.ts` |

## What `-v` actually shows

An observation exists at three layers, and only the third one is what an
operator sees in a `-v` session:

1. **computed** — the value is produced in the enhancer,
2. **emitted/logged** — it leaves the code (a `loopEvents` emit or an
   `agentIO.verbose` line),
3. **rendered under `-v`** — it reaches the terminal.

Two facts separate layer 2 from layer 3 here:

- `loopEvents.emit()` returns immediately when nothing is subscribed
  (`src/loop/loop-events.ts`), so a new event is *invisible* by default. P01's
  emit alone would print nothing; what makes it visible is the subscriber
  registered in `src/loop/agent-repl.ts` (before `machine.run()`), which
  forwards the payload to `agentIO.verbose('hint', …)`. That subscriber is the
  only output path for P01, and it has its own regression file
  (`src/tests/loop/hint-round-forward.test.ts`) because the emit-side
  assertions in `hint-round.test.ts` stay green without it.
- Seven of the ten observations need a RUNTIME SITUATION, not just a code
  path: a real turn with a high confusion index and a wiki miss (P04), a serve
  session with a non-empty steering queue (P07, P11), a delivered steer (P09),
  a standing hint focus at the extraction gate (P15), and an ESC mid-hint
  (P16). A `-v` session that never reaches those situations shows nothing —
  that is the situation not occurring, not the observation being broken.

Verification therefore has two halves, and both were done:

| Layer | Evidence |
|---|---|
| strings present in the source | `rg -cF` on each of the ten log/verbose strings: one hit each |
| emit → forward → `verbose` | `hint-round-forward.test.ts` replays each of the four verdicts through the shared emitter and asserts the exact rendered line; a companion case asserts that with nobody subscribed `verbose` is never called |

The second half is what a live `-v` session cannot prove on its own: in a real
session the loop ran zero turns (the process sat at the `agent >>` prompt), so
the forwarding chain was verified by probe instead of by transcript.

## Still open

- **`wikiMuted` is narrower than the proposal.** The ledger offered
  `no-hit | no-hits-both | search-error`; the implementation carries
  `no-hit | search-error`. The third value would have distinguished "both the
  suggested domain and the snapped domain missed" — a case that currently
  renders as `no-hit`. No user-visible difference in the advice line, so it was
  not added; the ledger wording is the looser of the two.
- **`lastHeldSignature` is not cleared on the deliver path.** The held-reason
  log de-dupes on `reason|isParked|wrapUpInFlight` and only resets in the
  `else` branch, so a repeat held verdict after a successful delivery goes
  unlogged. Deliberate for now: the seam runs many times per second and the
  cost of a missed repeat is one log line, while the cost of dropping the
  signature too eagerly is the spam the de-dupe exists to prevent.
- **`Delivery provenance` is gated on `delivered > 0`.** P09's trace therefore
  stays silent for the "never delivered" case, which its own comment
  overpromises. The gate is what keeps the line off the hot path; widening it
  needs a rate limit of its own.
- **`loopEvents.emit()` has no try/catch around the listener loop.** A throwing
  subscriber now propagates into `hintRound.run()` → COLLECT's catch → PROMPT.
  Latent until an event has a subscriber; `hint_round` now has one.

## What the landing taught

`generate()` returned a bare `'failed'` string, so the attempt count could not
travel with the outcome. It now returns a discriminated union —
`{ status: 'aborted'; abortCause } | { status: 'failed'; attempts } | { status: 'success'; focusOn; note; attempts }` —
and `run()` narrows on `result.status`. The emit goes through one helper
(`emitHintRound`) so the four exits cannot drift apart.

`loopEvents.emit` is a Map lookup that returns immediately when no listener is
attached, so the production path pays nothing for the new event.

## Test-scaffolding notes

- **P33 lives in its own file** (`collect-hint-focus.test.ts`). It has to
  provide a real `focusOn` for step 6 to run at all, and step 6 owns a
  process-wide throttle; keeping it out of `collect-esc-hint.test.ts` stops that
  singleton from perturbing the note-landing cases there.
- **`collect-esc-hint.test.ts` mocks `loader` with `importOriginal`.** A partial
  mock (`getToolsForScope` only) made step 6 throw inside COLLECT, and the state
  then silently fell back to PROMPT — an inject-only stub used to hide it.
