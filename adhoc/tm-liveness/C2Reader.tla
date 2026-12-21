------------------------ MODULE C2Reader ------------------------
(***************************************************************************)
(* C2 — READER-SIDE OBLIGATIONS OF THE NEW PROTOCOL (R1-R8).                 *)
(*                                                                          *)
(* Standalone: this module does NOT extend WalSync (the lead owns that file  *)
(* and is editing it). It models only the reader half of the new protocol:   *)
(* an append-only per-teammate log is the single authority; the wake queue   *)
(* is a hint; the receipt answers for ONE wait interval; a respawn is a new  *)
(* writer with its own cursor.                                              *)
(*                                                                          *)
(* Every claim is an OBLIGATION of the new design, refutable by a variant    *)
(* that drops exactly the mechanism carrying it.                             *)
(*                                                                          *)
(* CONSTANTS                                                                *)
(*   SOURCE      "log" | "wire"   does the parent learn state from the log   *)
(*                                or from the queue itself                   *)
(*   KEY         "name" | "name+inc"  the cursor's key                       *)
(*   DEATH       "recorded" | "silent"  does dying append a record           *)
(*   THIRD       "yes" | "no"     does the receipt have an "unobserved" value*)
(*   RECEIPT_SRC "ledger" | "wire"  what the receipt is projected from       *)
(*   POLL        "poll" | "wake-only"  is there a replay trigger that does   *)
(*                                not depend on the queue                    *)
(*   RESPAWN     "fresh" | "inherit"  does a respawned name keep the old     *)
(*                                incarnation's applied outcome              *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS Names, MaxLen, MaxInc, MaxQ, MaxStep,
          SOURCE, KEY, DEATH, THIRD, RECEIPT_SRC, POLL, RESPAWN

ASSUME Names # {}
ASSUME MaxLen \in Nat /\ MaxLen >= 2
ASSUME MaxInc \in Nat /\ MaxInc >= 2
ASSUME MaxQ \in Nat /\ MaxQ >= 1
ASSUME MaxStep \in Nat /\ MaxStep >= 5
ASSUME SOURCE \in {"log", "wire"}
ASSUME KEY \in {"name", "name+inc"}
ASSUME DEATH \in {"recorded", "silent"}
ASSUME THIRD \in {"yes", "no"}
ASSUME RECEIPT_SRC \in {"ledger", "wire"}
ASSUME POLL \in {"poll", "wake-only"}
ASSUME RESPAWN \in {"fresh", "inherit"}

KINDS   == {"working", "idle", "done", "dead", "empty"}
WIREKND == {"working", "idle", "done"}
RECEIPT == {"pending", "nothing", "ended", "unobserved"}

VARIABLES
  logK, logI, len, torn, inc, alive, cur, firstIdx, ledger, seen, syncQ,
  wire, inInterval, asserted, ret, step

vars == <<logK, logI, len, torn, inc, alive, cur, firstIdx, ledger, seen,
          syncQ, wire, inInterval, asserted, ret, step>>

(* Cursors live in ONE key-space; both `n` and `<<n,k>>` are members of Keys, *)
(* so the function has a single domain shape (the mixed-type bug the lead hit *)
(* in WalSync is not reproducible here).                                     *)
Keys == Names \cup {<<nn, k>> : nn \in Names, k \in 1..MaxInc}

Zeroes  == [n \in Names |-> 0]
Falses  == [n \in Names |-> FALSE]
NoLog   == [n \in Names |-> [i \in 1..MaxLen |-> "empty"]]
NoStamp == [n \in Names |-> [i \in 1..MaxLen |-> 0]]
NothingArr  == [n \in Names |-> "nothing"]
PendingArr  == [n \in Names |-> "pending"]

K(n) == IF KEY = "name" THEN n ELSE <<n, inc[n]>>

Init ==
  /\ logK = NoLog
  /\ logI = NoStamp
  /\ len = Zeroes
  /\ torn = Falses
  /\ inc = [n \in Names |-> 1]
  /\ alive = [n \in Names |-> TRUE]
  /\ cur = [k \in Keys |-> 0]
  /\ firstIdx = Zeroes
  /\ ledger = NothingArr
  /\ seen = Zeroes
  /\ syncQ = <<>>
  /\ wire = NothingArr
  /\ inInterval = Falses
  /\ asserted = PendingArr
  /\ ret = FALSE
  /\ step = 0

ReadableLen(n) == IF torn[n] THEN len[n] - 1 ELSE len[n]
CanAppend(n)   == alive[n] /\ len[n] < MaxLen

FeedQ(n, i) ==
  IF SOURCE = "log" \/ Len(syncQ) >= MaxQ
  THEN syncQ
  ELSE Append(syncQ, <<n, inc[n], i>>)

(***************************************************************************)
(* WRITER                                                                   *)
(***************************************************************************)
Write(n, k) ==
  /\ CanAppend(n)
  /\ k \in {"working", "idle"}
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = k]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ syncQ' = FeedQ(n, i)
        /\ step' = step + 1
        /\ UNCHANGED <<inc, alive, cur, firstIdx, ledger, seen, wire,
                       inInterval, asserted, ret>>

(* A phase end. Inside an open wait it becomes THIS interval's obligation. *)
WritePhaseEnd(n) ==
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ logK' = [logK EXCEPT ![n][i] = "done"]
        /\ logI' = [logI EXCEPT ![n][i] = inc[n]]
        /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = FALSE]
        /\ syncQ' = FeedQ(n, i)
        /\ inInterval' = [inInterval EXCEPT ![n] = (ret = FALSE)]
        /\ step' = step + 1
        /\ UNCHANGED <<inc, alive, cur, firstIdx, ledger, seen, wire,
                       asserted, ret>>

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
        /\ step' = step + 1
        /\ UNCHANGED <<inc, cur, firstIdx, ledger, seen, wire, inInterval,
                       asserted, ret>>

DieSilent(n) ==
  /\ DEATH = "silent"
  /\ alive[n]
  /\ alive' = [alive EXCEPT ![n] = FALSE]
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, cur, firstIdx, ledger, seen,
                 syncQ, wire, inInterval, asserted, ret>>

(* Crash mid-append: the slot is claimed but holds no record. *)
TearTail(n) ==
  /\ CanAppend(n)
  /\ LET i == len[n] + 1
     IN /\ len' = [len EXCEPT ![n] = i]
        /\ torn' = [torn EXCEPT ![n] = TRUE]
        /\ logK' = [logK EXCEPT ![n][i] = "empty"]
        /\ logI' = [logI EXCEPT ![n][i] = 0]
        /\ step' = step + 1
        /\ UNCHANGED <<inc, alive, cur, firstIdx, ledger, seen, syncQ, wire,
                       inInterval, asserted, ret>>

(* A respawn is a NEW writer: its first record lands at len+1, and the old
   incarnation's applied outcome must not survive it.
   RESPAWN="fresh" is the protocol obligation R6 states: a respawn is THREE
   things at once — a new writer (new records), a new cursor (keyed by
   name+inc), and a CLEARED applied outcome. "inherit" keeps only the first
   two, which is exactly the model hole R6 refutes (836:389). A cursor key
   alone does not help: `ledger` is keyed by NAME, so a new incarnation
   inherits the old incarnation's "done" until something explicitly clears
   it. *)
Respawn(n) ==
  /\ ~alive[n]
  /\ inc[n] < MaxInc
  /\ inc' = [inc EXCEPT ![n] = inc[n] + 1]
  /\ alive' = [alive EXCEPT ![n] = TRUE]
  /\ torn' = [torn EXCEPT ![n] = FALSE]
  /\ inInterval' = [inInterval EXCEPT ![n] = FALSE]
  /\ firstIdx' = [firstIdx EXCEPT ![n] = len[n] + 1]
  /\ ledger' = IF RESPAWN = "fresh" THEN [ledger EXCEPT ![n] = "nothing"] ELSE ledger
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, cur, seen, syncQ, wire, asserted, ret>>

(***************************************************************************)
(* THE HINT CHANNEL                                                         *)
(***************************************************************************)
(* A state carried ON the wire: the queue is a channel, not a hint. Its      *)
(* content is chosen freely, because that is what "state on the wire" means. *)
SendWire(n) ==
  /\ (SOURCE = "wire" \/ RECEIPT_SRC = "wire")
  /\ alive[n]
  /\ \E w \in WIREKND : wire' = [wire EXCEPT ![n] = w]
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, cur, firstIdx, ledger,
                 seen, syncQ, inInterval, asserted, ret>>

ApplyWire(n) ==
  /\ SOURCE = "wire"
  /\ ledger' = [ledger EXCEPT ![n] = wire[n]]
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, cur, firstIdx, seen,
                 syncQ, wire, inInterval, asserted, ret>>

DrainQ ==
  /\ SOURCE = "wire"
  /\ Len(syncQ) > 0
  /\ LET ev == Head(syncQ)
         n  == ev[1]
     IN /\ syncQ' = Tail(syncQ)
        /\ cur' = [cur EXCEPT ![K(n)] = ev[3]]
        /\ step' = step + 1
        /\ UNCHANGED <<logK, logI, len, torn, inc, alive, firstIdx, ledger,
                       seen, wire, inInterval, asserted, ret>>

DropQ ==
  /\ SOURCE = "wire"
  /\ Len(syncQ) > 0
  /\ syncQ' = Tail(syncQ)
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, cur, firstIdx, ledger,
                 seen, wire, inInterval, asserted, ret>>

(***************************************************************************)
(* READER                                                                   *)
(***************************************************************************)
ReadNext(n) ==
  /\ SOURCE = "log"
  /\ seen[n] < ReadableLen(n)
  /\ seen' = [seen EXCEPT ![n] = seen[n] + 1]
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, cur, firstIdx, ledger,
                 syncQ, wire, inInterval, asserted, ret>>

ApplyNext(n) ==
  /\ SOURCE = "log"
  /\ seen[n] > cur[K(n)]
  /\ seen[n] <= ReadableLen(n)
  /\ ledger' = [ledger EXCEPT ![n] = logK[n][seen[n]]]
  /\ cur' = [cur EXCEPT ![K(n)] = seen[n]]
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, firstIdx, seen, syncQ,
                 wire, inInterval, asserted, ret>>

(***************************************************************************)
(* RECEIPT                                                                  *)
(***************************************************************************)
(* Three facts, not one: what the interval demands (inInterval), what the
   parent has applied (ledger — or, in the refutable variant, the wire), and
   whether the design even HAS a word for "I could not observe it".        *)
EndedObserved(n) ==
  IF RECEIPT_SRC = "wire" THEN wire[n] = "done" ELSE ledger[n] = "done"

AssertAll ==
  /\ asserted' = [n \in Names |->
       CASE inInterval[n] = FALSE -> (IF ret THEN "nothing" ELSE "pending")
         [] EndedObserved(n) -> "ended"
         [] THIRD = "yes" -> "unobserved"
         [] OTHER -> "nothing"]
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, cur, firstIdx, ledger,
                 seen, syncQ, wire, inInterval, ret>>

StartInterval ==
  /\ ret = TRUE
  /\ inInterval' = Falses
  /\ asserted' = PendingArr
  /\ ret' = FALSE
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, cur, firstIdx, ledger,
                 seen, syncQ, wire>>

(* No receipt before it is materialized. *)
ReturnWait ==
  /\ ret = FALSE
  /\ \A n \in Names : asserted[n] # "pending"
  /\ ret' = TRUE
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, cur, firstIdx, ledger,
                 seen, syncQ, wire, inInterval, asserted>>

Tick ==
  /\ step < MaxStep
  /\ step' = step + 1
  /\ UNCHANGED <<logK, logI, len, torn, inc, alive, cur, firstIdx, ledger,
                 seen, syncQ, wire, inInterval, asserted, ret>>

Next ==
  \/ \E n \in Names, k \in {"working", "idle"} : Write(n, k)
  \/ \E n \in Names : WritePhaseEnd(n)
  \/ \E n \in Names : DieRecorded(n)
  \/ \E n \in Names : DieSilent(n)
  \/ \E n \in Names : TearTail(n)
  \/ \E n \in Names : Respawn(n)
  \/ \E n \in Names : SendWire(n)
  \/ \E n \in Names : ApplyWire(n)
  \/ DrainQ
  \/ DropQ
  \/ \E n \in Names : ReadNext(n)
  \/ \E n \in Names : ApplyNext(n)
  \/ AssertAll
  \/ StartInterval
  \/ ReturnWait
  \/ Tick

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* R1 — THE AUTHORITY IS SINGLE.                                            *)
(*   A belief must be a record the log actually holds. A state that exists  *)
(*   only on the wake channel has no authority behind it.                   *)
(*   REFUTED by SOURCE="wire": SendWire(free) -> ApplyWire.                 *)
(***************************************************************************)
R1_AuthorityIsSingleSource ==
  \A n \in Names :
    ledger[n] # "nothing" =>
      \E i \in 1..ReadableLen(n) : logK[n][i] = ledger[n]

(***************************************************************************)
(* R2 — A CURSOR WITHOUT AN APPLIED RECORD IS NOT PROGRESS.                 *)
(*   Draining a hint may not move the reader's position past what it has    *)
(*   actually applied. Otherwise "caught up" and "knows nothing" coexist.   *)
(*   REFUTED by SOURCE="wire": WritePhaseEnd -> DrainQ (cur=1, ledger none).*)
(***************************************************************************)
R2_CursorImpliesApplied ==
  \A n \in Names : cur[K(n)] > 0 => ledger[n] # "nothing"

(***************************************************************************)
(* R3 — THE BELIEF AGREES WITH THE RECORD AT THE CURSOR.                    *)
(*   REFUTED by SOURCE="wire": apply one record via the wire after a newer  *)
(*   record was appended, so the cursor and the belief diverge.             *)
(***************************************************************************)
R3_LedgerAgreesWithCursor ==
  \A n \in Names :
    ( ledger[n] # "nothing" /\ ~torn[n]
      /\ cur[K(n)] > 0 /\ cur[K(n)] <= ReadableLen(n) )
      => ledger[n] = logK[n][cur[K(n)]]

(***************************************************************************)
(* R4 — AN END INSIDE THE INTERVAL IS NEVER REPORTED AS "NOTHING".          *)
(*   The receipt must be able to say "I could not observe it". A two-valued *)
(*   receipt silently converts an unobserved end into "nothing happened".   *)
(*   REFUTED by THIRD="no".                                                 *)
(***************************************************************************)
R4_IntervalGapIsAFault ==
  ret => \A n \in Names : inInterval[n] => asserted[n] # "nothing"

(***************************************************************************)
(* R5 — "ENDED" IS APPLIED AND INSIDE THE INTERVAL.                         *)
(*   A receipt must not report an end it has not applied, nor one that      *)
(*   happened outside the interval it answers for.                          *)
(*   REFUTED by RECEIPT_SRC="wire" (asserted="ended" while ledger="nothing")*)
(***************************************************************************)
R5_EndedIsAppliedInsideInterval ==
  ret => \A n \in Names : asserted[n] = "ended" => (inInterval[n] /\ ledger[n] = "done")

(***************************************************************************)
(* R6 — THE BELIEF BELONGS TO THE CURRENT INCARNATION.                      *)
(*   A respawned name may hold "done" only if a record at or after its own  *)
(*   first slot, and at or below the cursor, says so.                       *)
(*   REFUTED by RESPAWN="inherit".                                          *)
(***************************************************************************)
R6_BeliefBelongsToCurrentIncarnation ==
  \A n \in Names :
    ( alive[n] /\ inc[n] > 1 /\ ledger[n] = "done" ) =>
      \E i \in firstIdx[n]..ReadableLen(n) : logK[n][i] = "done" /\ i <= cur[K(n)]

(***************************************************************************)
(* R7 — DEATH LEAVES A RECORD.                                              *)
(*   A torn tail is not a record: it tells the reader a slot was claimed,   *)
(*   not that the writer died.                                              *)
(*   REFUTED by DEATH="silent".                                             *)
(***************************************************************************)
R7_DeathLeavesRecord ==
  \A n \in Names : ~alive[n] => \E i \in 1..ReadableLen(n) : logK[n][i] = "dead"

(***************************************************************************)
(* R8 — REPLAY CLOSES THE GAP WITHOUT THE QUEUE.                            *)
(*   Whenever the reader is behind, something that does not depend on the   *)
(*   queue must still be able to drive it forward.                          *)
(*   REFUTED by POLL="wake-only" (drop the wake and the gap stays).         *)
(***************************************************************************)
R8_ReplayClosesTheGap ==
  \A n \in Names :
    cur[K(n)] < ReadableLen(n) =>
      ( POLL = "poll" \/ \E j \in 1..Len(syncQ) : syncQ[j][1] = n )

=============================================================================
