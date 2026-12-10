# WebUI history reconciliation — fix plan

Status: agreed plan (Sections 1+2 in scope, Section 3 deferred). Scope:
`src/web/src/{display-cursor.ts,main.ts,debug/chat-debug-runner.ts}` + tests.

## Verdict on the review

Both P2s are real and share one root cause: history adoption is orchestrated inline in
`main.ts`, so the harness and production each grew their own (different) version of it.

The invariant the fix establishes is **ownership-by-identity**: a `seq`-carrying row is
server-owned — a snapshot transfers it only by identity; a seq-less row is page-owned — a
snapshot never erases it, and only the page may drop it (when its own durable row arrives, or on
`/clear`). That is why `mergeSnapshot`'s seq-less drop stays correct and why echo re-attachment
lives in the caller.

## Finding 1 — pending optimistic echoes are deleted, not preserved

`src/web/src/main.ts:519-533` (introduced by `4bbe916a`). The comment says "Re-appending the
optimistic rows restores them at the end"; the loop removes every `optimistic === true` row and
appends nothing. `adoptSnapshot()` at `:488` has already dropped the echo (no seq ⇒ not the
snapshot's to keep), so the loop scans a store that no longer holds it. The journaled row may
arrive a turn later, or never.

## Finding 2 — the teammate accordion loses the live tail

`src/web/src/main.ts:474/487/489`. The main log adopts through `adoptSnapshot()`; the accordion is
replaced wholesale with the body projection. `connectWebSocket()` also calls `fetchHistory()` on
`ws.onopen` (`:735`), so a teammate frame arriving during that request is discarded, and the
`/clear` boundary is never applied to the live teammate side.

## Finding 3 — the harness is more correct than production

`src/web/src/debug/chat-debug-runner.ts:104-155` merges the accordion, dedupes body-internal seqs
and filters `question-state`; production does none of the three. Case `c25` therefore pins
behaviour production lacks.

## Steps

1. `display-cursor.ts` (additive): `dedupeBySeq`, `reattachPendingEchoes`, and
   `adoptHistorySnapshot({bodyMain, bodyTeam, liveMain, liveTeam, boundarySeq})` = dedupe →
   `adoptSnapshot()` per surface → reattach echoes. The body predicate (empty prompt,
   `steer-state`, `question-state`, `file-*`, `synthetic`) moves in here so both callers share it.
2. `main.ts` `fetchHistory`: one `adoptHistorySnapshot` call replaces `:461-489`; the echo loop at
   `:519-533` is deleted.
3. `main.ts` `persistChatlog`: filter `optimistic` rows — required because step 2 keeps them in
   the store; a lost send must not hydrate back forever.
4. `chat-debug-runner.ts`: call `adoptHistorySnapshot`; delete its local `dedupeBySeq` and its
   extra body filter.

## Tests

`src/tests/web/display-cursor.test.ts`: echo kept when unrepresentable; echo dropped when its
durable row is present; teammate live tail preserved (red before the fix); boundary applied to
both surfaces and both live tails; body-internal duplicate collapsed.
`chat-debug-cases.ts`: `echo → snapshot`, `echo → frame → snapshot` (one row),
`team frame(seq 5) → snapshot(team seq 3)` (both kept).

## Deferred

Making `teammateMessages` a derived view of `messages` would delete the second adoption surface
outright; it changes the render path (`ChatLog.vue` must skip `@` rows) and the cache hydration
shape, so it is a follow-up, not part of this fix.
