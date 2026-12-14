# Conclusion → Chapter Title → Segment Archiving

How a reply that closes with `#requestConclusion` gets a `mycc_title` round-trip
without the model ever calling the tool.

## The chain

```
assistant(reply … #requestConclusion)          ← the model's final text
   │
   ├─ hook.ts          append with deferEmit: the journal piece is HELD
   │
STOP
   ├─ checkPreventStop()      held ⇒ COLLECT (a held guard is not a chapter end)
   ├─ nameChapterIfDeclared()
   │    ├─ evaluateConclusion()   ONE forkChat, tool_choice:'none', fail-open
   │    │     └─ not a chapter end / failure / no title ⇒ PATH a: nothing happens
   │    └─ PATH b:
   │         ├─ loader.execute('mycc_title', {title})   the REAL handler
   │         ├─ Triologue.synthesizeToolRoundTripBeforeFinal(...)
   │         │     store:   … assistant(mycc_title) → tool("OK") → assistant(reply)
   │         │     journal: the SAME three pieces, the reply emitted once at the end
   │         ├─ env.sequence.add(...)                   the naming is observable
   │         └─ triggerTitleArchive()                   fire-and-forget
   └─ presentResult()    the letterbox prints the re-seated reply
```

## Invariants

1. **One trigger.** Main scope only; only when the message CLOSES with the
   keyword (`closesWithConclusion`, the same predicate the producer uses).
2. **Path a is a no-op.** Store, journal and letterbox are byte-identical to a
   turn without the keyword. Every evaluator failure — throw, timeout, ESC,
   non-JSON, empty title — lands here.
3. **The round-trip is real.** `titleAnchorEnds()` sees a complete batch
   (`assistant.tool_calls` + its result), so archiving needs no special case.
4. **TP holds.** The array ends `tool → assistant` with no outstanding calls; the
   next real call is a natural `assistant → user` transition. `--debug-tp`
   stays silent.
5. **Journaled once.** The closing reply's piece is held (`deferEmit`) and emitted
   exactly once, after the round-trip. STOP flushes the hold in a `finally`, so
   every exit path journals it once.
6. **Executor, not stage.** The tool runs through `loader.execute` + `escAware`
   (the same entry point the TOOL stage uses); `states/tool.ts`'s framework —
   hookResult, blocked calls, confusion scoring, the embedding tracker, read-file
   tracking, `tool_executed` — is deliberately NOT reused.

## Where it lives

| Piece | File |
|---|---|
| Keyword predicate | `src/utils/end-keyword.ts` (`closesWithConclusion`) |
| Deferred final emit + synthesis | `src/loop/triologue.ts` (`deferEmit`, `emitPendingFinal`, `synthesizeToolRoundTripBeforeFinal`) |
| Producer of the hold | `src/loop/states/hook.ts` (normal terminal append) |
| Checker + naming | `src/loop/states/stop-conclusion.ts` |
| STOP hook point + flush | `src/loop/states/stop.ts` |
| Archiving trigger (shared) | `src/loop/title-archive-trigger.ts` |

## Tests

`src/tests/loop/stop-conclusion.test.ts` pins: path b shape (store and journal),
the executor call, the sequence entry, path a (false verdict / evaluator
throw / no held message), the non-keyword no-op, and the deferred-emit rules
(exactly once, order guard, later hold replaces the earlier one).
