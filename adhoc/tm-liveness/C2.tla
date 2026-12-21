------------------------ MODULE C2 ------------------------
(***************************************************************************)
(* C2 — READER SIDE AND CURSOR REPLAY (R1-R8).                              *)
(*                                                                          *)
(* Extends WalSync (the lead owns that file; nothing here modifies it).     *)
(* Every claim below is a state predicate over WalSync's variables, and     *)
(* every one of them is REFUTABLE by at least one variant configuration —   *)
(* that is the only acceptance criterion this round.                        *)
(*                                                                          *)
(* The reader angle: `cur` is what the parent applied, `ledger` is what it  *)
(* believes, `asserted` is what it told the lead. The claims pin down the   *)
(* three edges the W-group leaves open:                                         *)
(*   position -> belief   (R1, R2, R8)   does a belief need a read position? *)
(*   belief   -> receipt  (R3, R4)       is the receipt projected from the   *)
(*                                       APPLIED ledger or from the wire?    *)
(*   position -> log      (R5, R6)       is the cursor grounded in parsable  *)
(*                                       records?                            *)
(*   incarnation          (R7)           does a respawned name inherit an    *)
(*                                       APPLIED OUTCOME (W3 only covers the  *)
(*                                       cursor)?                            *)
(***************************************************************************)
EXTENDS WalSync

(***************************************************************************)
(* R1 — A "done" belief needs a read position.                              *)
(*   Replay from a position is the only way to earn an outcome; a belief     *)
(*   that was never anchored at any position is a fact from nowhere.        *)
(*   REFUTED by SOURCE="wire": WritePhaseEnd -> SendWire -> ApplyWire puts   *)
(*   "done" in the ledger with cur = 0.                                     *)
(***************************************************************************)
R1_LedgerRequiresAPosition ==
  \A n \in Names : ledger[n] = "done" => cur[K(n)] >= 1

(***************************************************************************)
(* R2 — The belief agrees with the record AT THE CURSOR.                    *)
(*   If the reader holds a state and has a position, that position's record  *)
(*   must be what it holds. Otherwise the cursor is a decoration and the     *)
(*   ledger came from somewhere else.                                       *)
(*   REFUTED by SOURCE="wire": drain the queue to cur=1 over a "done"        *)
(*   record, append a newer "working", SendWire, ApplyWire -> ledger says    *)
(*   "working" while position 1 says "done".                                *)
(***************************************************************************)
R2_LedgerAgreesWithCursor ==
  \A n \in Names :
    (ledger[n] # "nothing" /\ cur[K(n)] > 0 /\ cur[K(n)] <= ReadableLen(n) /\ ~torn[n])
      => ledger[n] = logK[n][cur[K(n)]]

(***************************************************************************)
(* R3 — The receipt is projected from the APPLIED ledger.                   *)
(*   `asserted` is the only thing the lead ever sees; it may say "ended"     *)
(*   only if the applied state says "done". Reading the wire to build the    *)
(*   receipt makes the receipt sound-by-accident at best.                   *)
(*   REFUTED by VISIBLE="wire": WritePhaseEnd -> SendWire -> AssertAll ->    *)
(*   ReturnWait asserts "ended" while the ledger is still "nothing".        *)
(***************************************************************************)
R3_ReceiptProjectsTheAppliedLedger ==
  ret => \A n \in Names : asserted[n] = "ended" => ledger[n] = "done"

(***************************************************************************)
(* R4 — "unobserved" is never a state the reader has already applied.       *)
(*   "I could not observe the end" and "I applied the end" are contradictory *)
(*   statements; a receipt that makes both about one teammate is not a       *)
(*   weaker fact, it is a false one.                                        *)
(*   REFUTED by SOURCE="wire" + VISIBLE="wire": WritePhaseEnd -> SendWire -> *)
(*   ApplyWire -> LoseWire -> AssertAll -> ReturnWait: ledger="done",        *)
(*   asserted="unobserved".                                                 *)
(***************************************************************************)
R4_UnobservedIsNotAnAppliedDone ==
  ret => \A n \in Names : asserted[n] = "unobserved" => ledger[n] # "done"

(***************************************************************************)
(* R5 — No holes below the cursor.                                          *)
(*   A cursor at position i claims everything up to i was consumed. A torn   *)
(*   slot below it means the reader skipped a position it never read.        *)
(*   REFUTED by SOURCE="wire": TearTail at 1 (slot claimed, no record),      *)
(*   Write at 2, DrainQ -> cur = 2 with logK[1] = "empty".                  *)
(***************************************************************************)
R5_CurBelowHasNoHoles ==
  \A n \in Names : \A i \in 1..cur[K(n)] : logK[n][i] # "empty"

(***************************************************************************)
(* R6 — The cursor stays inside the parsable log (W2 under a torn tail).     *)
(*   Same formula as W2, exercised with the tear the default configs never    *)
(*   take: a queued position can point at a slot that holds no record.       *)
(*   REFUTED by SOURCE="wire": TearTail at 1, Write at 2, DrainQ ->          *)
(*   cur = 2 while ReadableLen = 1.  This is also the reading of W2: its      *)
(*   "HOLDS" is a property of the config, not of the model.                  *)
(***************************************************************************)
R6_CursorWithinParsable ==
  \A n \in Names : cur[K(n)] <= ReadableLen(n)

(***************************************************************************)
(* R7 — An applied outcome belongs to the incarnation that earned it.        *)
(*   W3 gives a respawned name its own CURSOR, but `Respawn` leaves `ledger` *)
(*   alone, so the new incarnation inherits the old one's "done".            *)
(*   This claim is REFUTED IN THE DEFAULT (log) CONFIG, which is the         *)
(*   finding: the receipt asserts "ended" for a phase the new incarnation    *)
(*   never ran. Witness: WritePhaseEnd -> ApplyNext -> DieRecorded ->        *)
(*   Respawn, with inc = 2, alive, ledger = "done".                          *)
(***************************************************************************)
R7_LedgerBelongsToIncarnation ==
  \A n \in Names : (inc[n] > 1 /\ alive[n]) => ledger[n] # "done"

(***************************************************************************)
(* R8 — A position implies a belief.                                        *)
(*   The converse of R1: advancing a cursor without applying the record it   *)
(*   points at leaves the reader "caught up" while knowing nothing — the      *)
(*   exact shape in which a drained notification is mistaken for progress.   *)
(*   REFUTED by SOURCE="wire": WritePhaseEnd -> DrainQ -> cur = 1, ledger    *)
(*   still "nothing".                                                       *)
(***************************************************************************)
R8_CursorImpliesApplied ==
  \A n \in Names : cur[K(n)] > 0 => ledger[n] # "nothing"

=============================================================================
