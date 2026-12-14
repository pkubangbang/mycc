# Conclusion → Chapter Title → Segment Archiving

How a reply that closes with `#requestConclusion` gets a `mycc_title` round-trip
without the model ever calling the tool.

The checker answers ONE question about the closing segment: **does it still need
archiving?** Its verdict is `{ needsArchiving, title, reason }`. A chapter whose
boundary a `mycc_title` call already drew needs no second archiving, so the
checker answers `needsArchiving: false` and the whole chain below is skipped.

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
   │    │     └─ needsArchiving false (already named by a mycc_title call,
   │    │        not a chapter, failure, no title) ⇒ PATH a: nothing happens
   │    └─ PATH b (needsArchiving true):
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
   tailslug (`closesWithConclusion`, the same predicate the producer uses).
2. **Path a is a no-op.** Store, journal and letterbox are byte-identical to a
   turn without the tailslug. Every evaluator failure — throw, timeout, ESC,
   non-JSON, empty title, an absent or non-boolean `needsArchiving` — lands here.
   Parsing is fail-closed: only an explicit `true` WITH a title proceeds.
3. **A chapter is archived once.** When the conversation already contains a
   `mycc_title` call covering the work the reply reports, the boundary is drawn
   and the checker answers `needsArchiving: false`. That is what keeps a
   `mycc_title` immediately followed by `#requestConclusion` from writing the
   title twice and enqueuing a second segment archive.
4. **The round-trip is real.** `titleAnchorEnds()` sees a complete batch
   (`assistant.tool_calls` + its result), so archiving needs no special case.
5. **TP holds.** The array ends `tool → assistant` with no outstanding calls; the
   next real call is a natural `assistant → user` transition. `--debug-tp`
   stays silent.
6. **Journaled once.** The closing reply's piece is held (`deferEmit`) and emitted
   exactly once, after the round-trip. STOP flushes the hold in a `finally`, so
   every exit path journals it once.
7. **Executor, not stage.** The tool runs through `loader.execute` + `escAware`
   (the same entry point the TOOL stage uses); `states/tool.ts`'s framework —
   hookResult, blocked calls, confusion scoring, the embedding tracker, read-file
   tracking, `tool_executed` — is deliberately NOT reused.

## Where it lives

| Piece | File |
|---|---|
| Tailslug predicate | `src/utils/tail-slug.ts` (`closesWithConclusion`) |
| Deferred final emit + synthesis | `src/loop/triologue.ts` (`deferEmit`, `emitPendingFinal`, `synthesizeToolRoundTripBeforeFinal`) |
| Producer of the hold | `src/loop/states/hook.ts` (normal terminal append) |
| Checker + naming | `src/loop/states/stop-conclusion.ts` |
| STOP hook point + flush | `src/loop/states/stop.ts` |
| Archiving trigger (shared) | `src/loop/title-archive-trigger.ts` (`triggerTitleArchive`) |
| Segment archiving | `src/loop/triologue/segment-archive.ts` (`SegmentArchiver`, `MIN_SEGMENT_TOKENS = 2000`, `ARCHIVE_WATCHDOG_MS` default 120s / `MYCC_ARCHIVE_WATCHDOG_MS`) |
| Facade side of the swap | `src/loop/triologue.ts` (`installCompacted`, `compactChain`; `emitControl` accepts `'clear' \| 'compact' \| 'rollback' \| 'segment-archive'`) |

## Tests

`src/tests/loop/stop-conclusion.test.ts` pins: the verdict parser (including the
fail-closed rules — an absent, non-boolean or legacy-named field is `false`),
path b shape (store and journal), the executor call, the sequence entry, path a
(`needsArchiving: false` / evaluator throw / no held message), the no-tailslug
no-op, and the deferred-emit rules (exactly once, order guard, later hold
replaces the earlier one).
