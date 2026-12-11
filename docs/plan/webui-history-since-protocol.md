# WebUI history: the journal is the protocol

Status: converged plan, second revision. The first revision pre-truncated the
projection at `lastClearIndex` and then shipped a separate `boundary` number so the
client could re-derive the same cut. One fact, two representations. This revision
deletes both.

Scope: `src/serve/serve-history.ts`, `src/serve/serve-web-stack.ts`,
`src/serve/serve-hub.ts`, `src/serve/serve-clients.ts`, `src/serve/serve-types.ts`,
`src/loop/triologue/transcript.ts`, `src/web/src/main.ts`,
`src/web/src/display-cursor.ts`, `src/web/src/message-dispatch.ts`,
`src/web/src/chatlog-cache.ts` + tests.

## The layering

Four layers, each with one job. A fact enters at the bottom; no layer above
re-derives it.

| Layer | Job | Owns |
|---|---|---|
| 1. Journal | append-only, one `seq` per record | `transcript.ts` |
| 2. Projection | record → row, **total** (drops nothing that is a display event) | `projectDisplayRecord` |
| 3. Transport | `seq > since` slice + `lastSeq` | `/history`, WS |
| 4. Client reducer | fold one row into state | `display-cursor.ts` |

The rule that makes this work: **layer 2 must be total in the dimension of
events.** Whether a row is a display event is a property of that record alone. It
must never be "a display event that we cut away because a later record said so" —
that decision belongs to layer 4, which sees the stream in order.

`/clear` is a record. `JsonlTranscriptWriter.append` stamps `seq` on every record
unconditionally (`transcript.ts:772`), including `kind:'clear'`. So the clear is
already an event in the append-only stream. The plan is to stop destroying it in
projection and let the client fold it.

### BEFORE

- `projectDisplayRecord` returns `null` for `isControlKind` (`serve-history.ts:367`) —
  the clear event is destroyed at projection time.
- `projectDisplayRecords` compensates by cutting the record array at
  `lastClearIndex` (`:447`).
- `/history` ships `clearBoundarySeq` (`serve-web-stack.ts:291`) so the client can
  re-apply the same cut to its own rows.
- Live path opens a side channel, `broadcastState('clear-history')`
  (`serve-hub.ts:1079`), because the writer does not forward boundary records
  (`transcript.ts:790`).
- Client keeps `clearBoundarySeq` + `clearEpochSeq` + `isClearedByBoundary` +
  `withoutClearedRows` — two epochs that can disagree.

Five mechanisms, one fact.

### AFTER

- `projectDisplayRecord` maps `kind:'clear'` → `{ type: 'clear-history', content: '', seq }`.
- `projectDisplayRecords` = `records.map(projectDisplayRecord).filter(nonNull)`.
  No cut, no index, no `lastClearIndex`.
- `/history?since=N` = `rows.filter(r => r.seq > N)`, plus `lastSeq`.
- The writer forwards `kind:'clear'` (the only control kind that is also a display
  event) to the display observer, so the live socket carries the row `/history`
  projects.
- The client reducer folds it: empty both arrays, `watermark = row.seq`.

One mechanism, one fact.

## Why the truncation needs no second number

A `clear-history` row at `seq = c` sets `watermark = c`. Any row with `seq <= c`
arriving afterwards is rejected by the same comparison that rejects a duplicate —
no epoch, no boundary field, no per-row "was this cleared?" predicate.

That one property closes four review findings that looked independent:

| Finding | How the fold answers it |
|---|---|
| rev-client B1 — a delta cannot express a deletion, so a stale hydrated cache after `/clear` never heals | the clear row **is** the deletion; it arrives inside the delta |
| rev-falsify B1 — `seq > since` can never delete a prefix | same: the deletion is a row, not an absence of rows |
| rev-cursor B1 — `since === boundary` off-by-one resurrects cleared content | there is no boundary, so the off-by-one cannot exist |
| rev-cursor M2 — `debug.inject` bypasses the socket and can resurrect a pre-clear row | its `seq` is at or below the watermark the clear row set |

`clearEpochSeq` and `isClearedByBoundary` become dead weight: the watermark, set by
the clear row, is the same guard.

## Wire contract

```
GET /history?since=N
→ { rows, lastSeq, steeringRevision, steeringBuffer,
    questionRevision, questionBuffer, isRunning }
```

```ts
const rows         = projectDisplayRecords(records);     // total, includes clear rows
const unpositioned = records.length === 0 || rows.some(r => typeof r.seq !== 'number');
const lastSeq      = unpositioned ? 0 : maxSeqOfRecords(records);
const body         = lastSeq === 0 ? rows : rows.filter(r => r.seq! > since);
```

- `lastSeq === 0` is the "no positional journal" sentinel: the `messageLog`
  fallback has no `seq`, and legacy rows predate the field. It replaces a separate
  `full` boolean — it is the same number the client needs anyway.
- `lastSeq` comes from **all records**, not from projected rows: control, merge and
  synthetic records consume a `seq` while producing no row, so row space is sparse.
- `body` and `lastSeq` come from **one** `readTranscriptRecords` call
  (`serve-web-stack.ts:259`); never re-read.
- `since` non-finite or negative is treated as absent.
- Transient fields ride **every** response; deleting the 304 path removes the
  "only refreshed on a 200-replace" guarantee.

Removed from the payload: `clearBoundarySeq`.

## Client reducer

One function, one rule, both arrays (`messages` and `teammateMessages` share a `seq`
space, so one watermark covers both).

The **same** reducer serves both transports: `fetchHistory` feeds it the `/history`
body, and `ws.onmessage` feeds it each live row. There is no second fold for the live
stream, so a frame and its replay row cannot be handled differently.

The clear row is a **command**, not a stored bubble: the reducer consumes it and
never lets it enter either array. It needs no render rule and no `isMessageVisible`
entry; it carries `content: ''` only because `LogEntry.content` is required.

```
lastSeq === 0          → replace: body, plus every seq-less optimistic row
lastSeq <  watermark   → replace: body, plus every seq-less optimistic row
otherwise              → for each row in seq order:
                           clear-history           → empty both arrays, watermark = row.seq
                           else if seq > watermark → append, watermark = row.seq
                           else                    → drop
watermark = lastSeq
```

The clear empties both arrays **including seq-less optimistic rows**. That is not a
special case: stream position is the whole answer. An echo typed before the clear is
in the array when the clear row arrives, so it goes; an echo typed after appears
later, so it is never touched. `horizonOfEchoes` reconstructed this ordering from a
watermark; the fold reads it off the stream instead, which is why it disappears.

The one ambiguous case — an echo typed while a clear was being journaled — resolves
itself. The echo is provisional: if the server kept the submission, its durable row
arrives with `seq >` the clear and reappears; if the clear took it, nothing arrives.
Being briefly wrong is self-healing because the journal, not the page, decides.

Replace mode keeps **all** optimistic rows rather than pairing them by text, which is
why `reattachPendingEchoes`' counted text-matching rule disappears: it existed to
decide *which* echo a durable row consumed. Consuming none is simpler and is what the
unique-coverage case asks for (two same-text submits keep two bubbles,
`display-cursor.test.ts:531`).

`display-cursor.ts` after this revision:

| Export | Duty |
|---|---|
| `maxSeqOf` | highest `seq` in a set |
| `isAlreadyRendered` | pure `seq <= watermark` predicate for the live gate (keeps the dump's `droppedByGate` evidence) |
| `applyHistoryRows` | the reducer above |
| `reconcileOptimisticUserRow` | seq-less echo identity (`broadcastExcept` still emits one, `serve-clients.ts:219-229`) |
| `reattachPendingEchoes` | replace-mode echo preservation, without the text pairing |

Deleted: `mergeSnapshot`, `adoptSnapshot`, `adoptHistorySnapshot`, `dedupeBySeq`,
`wasRenderedBefore`, `horizonOfEchoes`, `clipToInterval`, `withoutClearedRows`,
`isClearedByBoundary`, `advanceCursor` (the reducer owns advancement).

Deleted elsewhere: `lastClearIndex`, `computeClearBoundarySeq`,
`projectDisplayRecordsFrom`, the `isControlKind` null branch in
`projectDisplayRecord`, the ETag family (`djb2`, `computeHistoryVersion`,
`parseEtagToken`, `etagMatchesIfNoneMatch`), `historyDirty`, `lastHistoryEtag`
(module state and cache field), `clearEpochSeq`, `broadcastState('clear-history')`,
and the whole `clear-history` branch of `message-dispatch.ts` (`:253-291`), whose
only remaining job — emptying the arrays — is one line of the fold.

## Server-side details

`clearDisplayedHistory()` (`serve-hub.ts:1063`) keeps resetting `messageLog`,
`lastDisplayTimestamp` and the pending card — those are the fallback source and a
transient card, not the row stream. It **loses** the
`clients.broadcastState('clear-history')` line; the journal record now delivers it.

The writer's forward guard (`transcript.ts:790`) becomes
`!isControlKind(record.kind) || record.kind === 'clear'`, with a comment stating why
clear is the one control kind that is also a display event (`compact` / `rollback` /
`segment-archive` remain journal-only: they do not retract what the user saw).

`LogEntry.type` gains `'clear-history'` in `serve-types.ts`.

While `records.length === 0`, `/history` still serves `messageLog`; those rows have
no `seq`, so `lastSeq === 0` and the client is in replace mode. Bounded to the window
before the first journal write, which is the existing fallback contract.

## Two additions, each with a named failure

- `fetchInFlight` single-flight around `fetchHistory`: boot and `ws.onopen` can run
  concurrently against one watermark today (no such guard exists).
- `visibilitychange → visible` triggers one fetch (delta is cheap). Only `hidden` is
  handled today (`main.ts:956-958`).

## Explicitly out of scope

- The seq contract's **scope** is one journal file, single writer, never truncated.
  `teammate-worker.ts:156` truncates on spawn and `:165` omits `startSeq`, so a
  same-second restart reuses `seq` from 1. The client keys its watermark to
  `(sessionId, bootToken)`; that reset stays, with a comment recording the scope.
- `/history` has no `MAX_LOG_SIZE` cap (`serve-history.ts:274` documents one the
  implementation lacks). Unchanged; the delta path makes long sessions cheaper.
- A failed `wsSend` leaves an optimistic echo on screen. Current behaviour;
  deleting `historyDirty` does not worsen it (review-confirmed).
- Replace mode can briefly show one extra bubble when the server is behind and two
  same-text submissions are pending. Accepted; the alternative is the text-pairing
  rule this revision deletes.
- `compact` / `rollback` / `segment-archive` stay journal-only. They are not display
  events: none of them retracts a row the user saw.

## Migration order (suite green at every step)

0. `projectDisplayRecord` returns a clear row; writer forwards `clear`. Retarget
   `serve-history.test.ts` and `clear-boundary.test.ts` at the row instead of the
   cut. No wire change yet.
1. `/history` gains `since` + `lastSeq`, drops `clearBoundarySeq`. Rewrite
   `serve-web-stack-routes.test.ts:285-299/301-309/321-332` as `since` assertions;
   `display-stream-fixture.test.ts:131-139` → "legacy ⇒ lastSeq 0".
2. `main.ts` switches to `applyHistoryRows` — **same commit** as
   `main-wiring.test.ts:35`, which string-matches `main.ts` source.
3. `chat-debug-runner.ts:143` switches to the new engine, **keeping
   `adoptHistorySnapshot` exported** (otherwise 1000 debug cases fail at once);
   after this step the engine is swapped and its assertions need no edits.
4. Port the five unique-coverage cases to the new API, then one commit deleting the
   old exports and the affected cases.
5. Delete `serve-history-version.test.ts` (ETag-only) and
   `serve-clear-boundary-seq.test.ts`, whose invariant is re-pinned in steps 0-1
   under the new mechanism.

## Acceptance

- New incognito window: the whole session renders.
- Warm reload: a small delta, no duplicates.
- `/clear` in tab A while tab B sits on pre-clear rows; wake tab B: it fetches with
  its old watermark, receives the clear row plus post-clear rows, and ends up
  showing only post-clear content.
- `/clear`, then reload twice: pre-clear content does not return.
- Two same-text submissions render two bubbles.
- `pnpm lint` and `pnpm test` pass.
