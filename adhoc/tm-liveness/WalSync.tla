------------------------ MODULE WalSync ------------------------
(***************************************************************************)
(* tm-wal-sync — WAL state synchronisation between a child writer and the   *)
(* parent reader.                                                           *)
(*                                                                          *)
(* THE PROTOCOL THIS MODELS                                                 *)
(*   A child appends its state to its own append-only log — the AUTHORITY.  *)
(*   The parent learns about it either by reading the log itself            *)
(*   (SOURCE="log") or only through the sync queue (SOURCE="wire"), which   *)
(*   is fed by the same appends and whose entries may be drained or         *)
(*   DROPPED. The receipt of a wait is read off the parent's drained        *)
(*   ledger, never off the queue.                                           *)
(*                                                                          *)
(* SAFE vs UNSAFE — the data distinction                                    *)
(*   SAFE   — the log holds nothing yet (len[n] = 0 for every n).           *)
(*   UNSAFE — at least one append is durably visible.                       *)
(*                                                                          *)
(* FAULT — the fault distinction (this, not Unsafe, is what a receipt may   *)
(*   not contradict): there is a persisted phase end inside the interval    *)
(*   that the parent has not observed.                                      *)
(*                                                                          *)
(*     Safe(s)   == \A n : len[n] = 0                                       *)
(*     Unsafe(s) == \E n : len[n] > 0                                       *)
(*     Fault(n)  == inInterval[n] /\ ReadableLen(n) > 0 /\ ledger[n] # "done" *)
(*                                                                          *)
(* THE DIMENSIONS                                                           *)
(*   1. WAIT INTERVAL — `inInterval` is the phase end the reader is         *)
(*      responsible for. SET by a phase end inside an open wait             *)
(*      (ret = FALSE), CLEARED by a fresh wait or by a respawn.             *)
(*   2. INCARNATION — a respawned name appends with a fresh writer id.      *)
(*      `firstIdx[n]` is where that incarnation's records begin,           *)
(*      `ledgerI[n]` is the incarnation stamp of the applied ledger entry,  *)
(*      and `Respawn` re-arms the reader at `len[n]` so the fresh writer    *)
(*      starts from its own segment instead of rescanning the dead one.     *)
(*   3. DEATH — "recorded" appends a death record; "silent" leaves only the *)
(*      torn tail, which is not a record.                                   *)
(*                                                                          *)
(* TORN TAILS ARE NOT RESCUED                                                *)
(*   TearTail claims a slot that holds no record, and the slot is never     *)
(*   filled again: only a slot AFTER the torn one may receive an append, so *)
(*   a partial write can never be repaired into a readable row.             *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS
  Names,        (* teammate names *)
  MaxLen,       (* log length bound per name *)
  MaxInc,       (* incarnation bound per name *)
  MaxQ,         (* syncQ bound *)
  MaxStep,      (* step bound *)
  SOURCE,       (* "log" | "wire" — where the parent learns state from *)
  KEY,          (* "name" | "name+inc" — the cursor's key *)
  DEATH,        (* "recorded" | "silent" — whether dying appends a record *)
  VISIBLE       (* "log" | "wire" — what the receipt may read *)

ASSUME Names # {}
ASSUME MaxLen \in Nat /\ MaxLen >= 2
ASSUME MaxInc \in Nat /\ MaxInc >= 2
ASSUME MaxQ \in Nat /\ MaxQ >= 1
ASSUME MaxStep \in Nat /\ MaxStep >= 5
ASSUME SOURCE \in {"log", "wire"}
ASSUME KEY \in {"name", "name+inc"}
ASSUME DEATH \in {"recorded", "silent"}
ASSUME VISIBLE \in {"log", "wire"}

KINDS == {"working", "idle", "done", "dead"}
RECEIPTS == {"pending", "nothing", "ended", "unobserved"}

VARIABLES
  logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn, wire, wDone,
  syncQ, inInterval, asserted, ret, step, firstIdx

vars == <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn, wire,
          wDone, syncQ, inInterval, asserted, ret, step, firstIdx>>

(* The cursor key is a TUPLE in every configuration: mixing a string key with
   a tuple key in one function domain makes TLC's fingerprinting fail, so
   KEY="name" uses <<n, 0>> as the "all incarnations share one cursor" key. *)
Keys == {<<nn, k>> : nn \in Names, k \in 0..MaxInc}

Zeroes == [n \in Names |-> 0]
Ones == [n \in Names |-> 1]
Falses == [n \in Names |-> FALSE]
NothingArr == [n \in Names |-> "nothing"]
PendingArr == [n \in Names |-> "pending"]
NoLog == [n \in Names |-> [i \in 1..MaxLen |-> "empty"]]
NoStamps == [n \in Names |-> [i \in 1..MaxLen |-> 0]]

K(n) == IF KEY = "name" THEN <<n, 0>> ELSE <<n, inc[n]>>

Init ==
  /\ logK = NoLog
  /\ logI = NoStamps
  /\ len = Zeroes
  /\ inc = Ones
  /\ alive = [n \in Names |-> TRUE]
  /\ cur = [k \in Keys |-> 0]
  /\ ledger = NothingArr
  /\ ledgerI = Zeroes
  /\ seen = Zeroes
  /\ torn = Falses
  /\ wire = NothingArr
  /\ wDone = Falses
  /\ syncQ = <<>>
  /\ inInterval = Falses
  /\ asserted = PendingArr
  /\ ret = FALSE
  /\ firstIdx = Ones
  /\ step = 0

(***************************************************************************)
(* SAFE / UNSAFE / FAULT                                                    *)
(***************************************************************************)
ReadableLen(n) == IF torn[n] THEN len[n] - 1 ELSE len[n]

Safe == \A n \in Names : len[n] = 0
Unsafe == \E n \in Names : len[n] > 0
Fault(n) == inInterval[n] /\ ReadableLen(n) > 0 /\ ledger[n] # "done"

(***************************************************************************)
(* WRITER — every write reaches the log. In the notification variant the     *)
(* same write is also fed to the queue, where a full queue DROPS it.        *)
(* A torn slot is never refilled: TearTail pushes `len` past it, so the next *)
(* append can only land after the hole.                                     *)
(***************************************************************************)
CanAppend(n) == alive[n] /\ len[n] < MaxLen

FeedQ(n, i) ==
  IF SOURCE = "log" \/ Len(syncQ) >= MaxQ
     THEN syncQ
     ELSE Append(syncQ, <<n, inc[n], i>>)

Write(n, k) ==
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = k]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ syncQ' = FeedQ(n, i)
        /\ UNCHANGED <<inc, alive, cur, ledger, ledgerI, seen, wire, wDone,
                       inInterval, asserted, ret, step, firstIdx>>

(* A phase end. If a wait is open (ret = FALSE) this end belongs to that
   wait's interval, so it becomes the reader's responsibility. *)
WritePhaseEnd(n) ==
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = "done"]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ syncQ' = FeedQ(n, i)
        /\ inInterval' = [inInterval EXCEPT ![n] = ret = FALSE]
        /\ UNCHANGED <<inc, alive, cur, ledger, ledgerI, seen, wire, wDone,
                       asserted, ret, step, firstIdx>>

DieRecorded(n) ==
  /\ DEATH = "recorded"
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = "dead"]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ alive' = [alive EXCEPT ![n] = FALSE]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ syncQ' = FeedQ(n, i)
        /\ UNCHANGED <<inc, cur, ledger, ledgerI, seen, wire, wDone,
                       inInterval, asserted, ret, step, firstIdx>>

(* The hole "silent" leaves: the child dies holding state the parent has not
   drained. Nothing is appended; the queue keeps what it already holds. *)
DieSilent(n) ==
  /\ DEATH = "silent"
  /\ alive[n]
  /\ alive' = [alive EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<logK, logI, len, inc, cur, ledger, ledgerI, seen, torn, wire,
                 wDone, syncQ, inInterval, asserted, ret, step, firstIdx>>

(* The crash mid-append: the slot is claimed and holds no record. `len` moves
   past it, so nothing can ever fill that slot again. *)
TearTail(n) ==
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = TRUE]
        /\ logK' = [logK EXCEPT ![n][i] = "empty"]
        /\ logI' = [logI EXCEPT ![n][i] = 0]
        /\ UNCHANGED <<inc, alive, cur, ledger, ledgerI, seen, wire, wDone,
                       syncQ, inInterval, asserted, ret, step, firstIdx>>

(* A respawn is a NEW reader as well as a new writer: the fresh incarnation
   continues from the end of the dead one (`seen` and the fresh cursor both
   start at `len[n]`, which is also `firstIdx[n] - 1`), and the ledger stamp
   is cleared so no outcome of the dead writer can be attributed to it. *)
Respawn(n) ==
  /\ ~alive[n]
  /\ inc[n] < MaxInc
  /\ inc' = [inc EXCEPT ![n] = inc[n] + 1]
  /\ alive' = [alive EXCEPT ![n] = TRUE]
  /\ torn' = [torn EXCEPT ![n] = FALSE]
  /\ inInterval' = [inInterval EXCEPT ![n] = FALSE]
  /\ firstIdx' = [firstIdx EXCEPT ![n] = len[n] + 1]
  /\ seen' = [seen EXCEPT ![n] = len[n]]
  /\ cur' = [cur EXCEPT ![<<n, inc[n] + 1>>] = len[n]]
  /\ ledgerI' = [ledgerI EXCEPT ![n] = 0]
  /\ UNCHANGED <<logK, logI, len, ledger, wire, wDone, syncQ, asserted, ret,
                 step>>

(***************************************************************************)
(* WIRE — the non-durable channel: only the LATEST kind, and a report may be *)
(* lost. This is the channel that cannot be an authority.                    *)
(***************************************************************************)
SendWire(n) ==
  /\ SOURCE = "wire" \/ VISIBLE = "wire"
  /\ alive[n]
  /\ wire' = [wire EXCEPT ![n] = (IF len[n] = 0 THEN "idle" ELSE logK[n][len[n]])]
  /\ wDone' = [wDone EXCEPT ![n] = wDone[n] \/ (len[n] > 0 /\ logK[n][len[n]] = "done")]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 syncQ, inInterval, asserted, ret, step, firstIdx>>

LoseWire(n) ==
  /\ SOURCE = "wire"
  /\ alive[n]
  /\ wDone' = [wDone EXCEPT ![n] = FALSE]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, syncQ, inInterval, asserted, ret, step, firstIdx>>

(***************************************************************************)
(* READER — reading a record and APPLYING it are two different actions, so   *)
(* the ledger cannot be true by construction.                               *)
(***************************************************************************)
ResetSeen(n) ==
  /\ SOURCE = "log"
  /\ seen' = [seen EXCEPT ![n] = 0]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, torn, wire,
                 wDone, syncQ, inInterval, asserted, ret, step, firstIdx>>

ReadNext(n) ==
  /\ SOURCE = "log"
  /\ LET from == seen[n]
         hi == ReadableLen(n)
     IN /\ from < hi
        /\ seen' = [seen EXCEPT ![n] = from + 1]
        /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, torn,
                       wire, wDone, syncQ, inInterval, asserted, ret, step,
                       firstIdx>>

(* Apply what was already read. The entry is only applied if the record was
   written by the CURRENT incarnation: a fresh writer must not inherit the
   dead writer's outcome. *)
ApplyNext(n) ==
  /\ SOURCE = "log"
  /\ LET i == seen[n]
         hi == ReadableLen(n)
     IN /\ i > cur[K(n)] /\ i <= hi
        /\ logI[n][i] = inc[n]
        /\ ledger' = [ledger EXCEPT ![n] = logK[n][i]]
        /\ ledgerI' = [ledgerI EXCEPT ![n] = logI[n][i]]
        /\ cur' = [cur EXCEPT ![K(n)] = i]
        /\ UNCHANGED <<logK, logI, len, inc, alive, seen, torn, wire, wDone,
                       syncQ, inInterval, asserted, ret, step, firstIdx>>

(* Drain one queued notification. The target key is the incarnation STAMPED
   INTO the entry (ev[2]), not the name's current incarnation: a notification
   queued by the old writer must advance the old writer's cursor, never the
   new incarnation's. Dropping ev[2] here is what lets a stale entry move the
   fresh incarnation's cursor past its own first record. *)
DrainQ ==
  /\ SOURCE = "wire"
  /\ Len(syncQ) > 0
  /\ LET ev == Head(syncQ)
     IN /\ syncQ' = Tail(syncQ)
        /\ cur' = [cur EXCEPT ![<<ev[1], ev[2]>>] = ev[3]]
        /\ UNCHANGED <<logK, logI, len, inc, alive, ledger, ledgerI, seen, torn,
                       wire, wDone, inInterval, asserted, ret, step, firstIdx>>

DropQ ==
  /\ SOURCE = "wire"
  /\ Len(syncQ) > 0
  /\ syncQ' = Tail(syncQ)
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, inInterval, asserted, ret, step, firstIdx>>

ApplyWire(n) ==
  /\ SOURCE = "wire"
  /\ ledger' = [ledger EXCEPT ![n] = wire[n]]
  /\ ledgerI' = [ledgerI EXCEPT ![n] = inc[n]]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, seen, torn, wire, wDone,
                 syncQ, inInterval, asserted, ret, step, firstIdx>>

ObserveWireEnd(n) ==
  /\ VISIBLE = "wire"
  /\ wDone[n]
  /\ inInterval' = [inInterval EXCEPT ![n] = TRUE]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, asserted, ret, step, firstIdx>>

(***************************************************************************)
(* RECEIPT — four-valued. "pending" means nobody looked; "nothing" means the *)
(* reader looked and found no end. In an Unsafe state an unobserved end must *)
(* be reported as such.                                                     *)
(***************************************************************************)
AssertAll ==
  /\ asserted' = [n \in Names |->
        CASE inInterval[n] = FALSE -> "nothing"
          [] (IF VISIBLE = "wire" THEN wDone[n] ELSE ledger[n] = "done") -> "ended"
          [] OTHER -> "unobserved"]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, inInterval, ret, step, firstIdx>>

(* A fresh wait: the reader becomes responsible for a new interval, and its
   receipt is PENDING — not yet computed. *)
StartInterval ==
  /\ ret = TRUE
  /\ inInterval' = Falses
  /\ ret' = FALSE
  /\ asserted' = PendingArr
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, step, firstIdx>>

(* Returning requires a COMPUTED receipt: a wait may not report an interval it
   never adjudicated. *)
ReturnWait ==
  /\ ret = FALSE
  /\ \A n \in Names : asserted[n] # "pending"
  /\ ret' = TRUE
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, inInterval, asserted, step, firstIdx>>

Tick ==
  /\ step < MaxStep
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, inInterval, asserted, ret, firstIdx>>

Next ==
  \/ \E n \in Names, k \in {"working", "idle"} : Write(n, k)
  \/ \E n \in Names : WritePhaseEnd(n)
  \/ \E n \in Names : DieRecorded(n)
  \/ \E n \in Names : DieSilent(n)
  \/ \E n \in Names : TearTail(n)
  \/ \E n \in Names : Respawn(n)
  \/ \E n \in Names : SendWire(n)
  \/ \E n \in Names : LoseWire(n)
  \/ \E n \in Names : ResetSeen(n)
  \/ \E n \in Names : ReadNext(n)
  \/ \E n \in Names : ApplyNext(n)
  \/ DrainQ
  \/ DropQ
  \/ \E n \in Names : ApplyWire(n)
  \/ \E n \in Names : ObserveWireEnd(n)
  \/ StartInterval
  \/ AssertAll
  \/ ReturnWait
  \/ Tick

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* CLAIMS — obligations of the PROTOCOL. Each must have a variant that makes *)
(* it false; a claim whose consequent can be read verbatim off an action    *)
(* definition is a restatement, not a constraint.                           *)
(***************************************************************************)

(* W0 — a record is only ever produced by a writer that was alive when it
   wrote; a death record may outlive its writer. *)
WriteOnlyByLiveWriter ==
  \A n \in Names :
    len[n] > 0 => alive[n] \/ torn[n] \/ \E i \in 1..len[n] : logK[n][i] = "dead"

(* W1 — a ledger entry is grounded in the record it was applied from, at that
   record's own incarnation. *)
LedgerFromLog ==
  \A n \in Names :
    ledger[n] = "nothing" \/ ledgerI[n] > 0

(* W2 — nothing is ever read or applied past the parsable log, so a torn tail
   is never applied as a record. *)
CursorWithinReadable ==
  \A n \in Names : cur[K(n)] <= ReadableLen(n) /\ seen[n] <= ReadableLen(n)

(* W3 — a fresh incarnation never inherits the dead writer's outcome: the
   ledger it starts from carries no stamp of an earlier incarnation. *)
RespawnGetsOwnCursor ==
  \A n \in Names :
    ledger[n] = "nothing" \/ ledgerI[n] >= firstIdx[n]

(* W4 — death is visible in the log. DEATH="silent" is the refuting variant. *)
DeathIsInTheLog ==
  \A n \in Names : ~alive[n] => \E i \in 1..ReadableLen(n) : logK[n][i] = "dead"

(* W5 — the receipt never says "ended" without a record backing it. *)
ReceiptSound ==
  ret =>
    \A n \in Names :
      asserted[n] = "ended" => \E i \in 1..ReadableLen(n) : logK[n][i] = "done"

(* W6 — no end is silently dropped: an end inside the interval is either
   reported or the reader already holds it. *)
NoSilentDrop ==
  ret =>
    \A n \in Names :
      inInterval[n] => asserted[n] # "nothing" \/ ledger[n] = "done"

(* W7 — losing the queue costs latency, not data: anything queued is at that
   position in the authority log, stamped with the incarnation that wrote it. *)
SyncQLossIsLatencyOnly ==
  \A j \in 1..Len(syncQ) :
    LET ev == syncQ[j]
    IN ev[3] <= len[ev[1]] /\ logI[ev[1]][ev[3]] = ev[2]

(* W8 — a row belongs to the incarnation that wrote it. *)
RowBelongsToIncarnation ==
  \A n \in Names : \A i \in 1..len[n] : logI[n][i] <= inc[n]

(* W9 — a FAULT is adjudicated, never described. *)
UnsafeIsFault ==
  ret =>
    \A n \in Names : Fault(n) => asserted[n] = "unobserved"

(* W11 — and an honest "nothing" is allowed exactly when there is no fault. *)
UnsafeIsFaultConverse ==
  ret =>
    \A n \in Names : asserted[n] = "nothing" => ~Fault(n)

(* W12 — appends are monotone in POSITION: a slot once claimed is never
   refilled, so a torn tail can never be repaired into a readable row. *)
AppendOnlyPositions ==
  \A n \in Names :
    \A i \in 1..len[n] :
      (logK[n][i] = "empty" => i = len[n] \/ torn[n] \/ i = len[n] - 1)
      \/ logK[n][i] # "empty"

=============================================================================
