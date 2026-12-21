------------------------ MODULE WalSyncR ------------------------
(***************************************************************************)
(* WalSyncR — WalSync with the R8/R7 REPAIR, in a COPY.                     *)
(*                                                                          *)
(* WalSync.tla is FROZEN (hash FDA24480C6254933) and is NOT edited: every    *)
(* §1 reading stays attributable to it. This module restates the ONE action *)
(* that the R-group refutes — `Respawn` — with the belief cleared in         *)
(* lockstep with the cursor, and re-derives the spec from it. Everything     *)
(* else is inherited by INSTANCE, so the two modules can never drift in      *)
(* the parts that are not under repair.                                     *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANT Names, MaxLen, MaxInc, MaxQ, MaxStep, SOURCE, KEY, DEATH, VISIBLE

ASSUME Names # {}
ASSUME MaxLen \in Nat /\ MaxLen >= 2
ASSUME MaxInc \in Nat /\ MaxInc >= 1
ASSUME MaxQ \in Nat /\ MaxQ >= 1
ASSUME MaxStep \in Nat /\ MaxStep >= 3
ASSUME SOURCE \in {"log", "wire"}
ASSUME KEY \in {"name+inc", "name"}
ASSUME DEATH \in {"recorded", "silent"}
ASSUME VISIBLE \in {"log", "wire"}

VARIABLES logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
          wire, wDone, syncQ, inInterval, asserted, ret, step, firstIdx,
          snapInc, snapCur, snapLedger, snapSeen, snapLen

vars == <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
          wire, wDone, syncQ, inInterval, asserted, ret, step, firstIdx,
          snapInc, snapCur, snapLedger, snapSeen, snapLen>>

\* The frozen model, instantiated over the SAME variables: `W!A` is WalSync's
\* action A, and using it keeps the unrepaired actions byte-identical to the
\* frozen source instead of being a second transcription that can drift.
W ==
  INSTANCE WalSync WITH
    logK <- logK, logI <- logI, len <- len, inc <- inc, alive <- alive,
    cur <- cur, ledger <- ledger, ledgerI <- ledgerI, seen <- seen,
    torn <- torn, wire <- wire, wDone <- wDone, syncQ <- syncQ,
    inInterval <- inInterval, asserted <- asserted, ret <- ret, step <- step,
    firstIdx <- firstIdx, Names <- Names, MaxLen <- MaxLen, MaxInc <- MaxInc,
    MaxQ <- MaxQ, MaxStep <- MaxStep, SOURCE <- SOURCE, KEY <- KEY,
    DEATH <- DEATH, VISIBLE <- VISIBLE

Init ==
  /\ W!Init
  /\ snapInc = [n \in Names |-> 1]
  /\ snapCur = [n \in Names |-> 0]
  /\ snapLedger = [n \in Names |-> "nothing"]
  /\ snapSeen = [n \in Names |-> 0]
  /\ snapLen = [n \in Names |-> 0]

(***************************************************************************)
(* THE REPAIR. The frozen `Respawn` sets the new incarnation's cursor to     *)
(* `len[n]` — the DEAD incarnation's writer position — while clearing its    *)
(* own belief nowhere. A respawned reader is therefore "caught up" over a    *)
(* log it never applied: R8 (a position implies a belief) and R7 (the        *)
(* belief belongs to the incarnation that earned it) are both violated by    *)
(* exactly that pair of facts.                                              *)
(*                                                                          *)
(* The repair gives the new incarnation its OWN start:                      *)
(*   - `cur'` starts at 0 (nothing applied yet), and                     *)
(*   - `ledger`/`ledgerI` are cleared in lockstep with it.                  *)
(* `seen` still starts at `len[n]`, which is correct and different: the      *)
(* reader may LOOK from the end of the log, but looking is not applying.     *)
(***************************************************************************)
RespawnR(n) ==
  /\ ~alive[n]
  /\ inc[n] < MaxInc
  /\ inc' = [inc EXCEPT ![n] = inc[n] + 1]
  /\ alive' = [alive EXCEPT ![n] = TRUE]
  /\ torn' = [torn EXCEPT ![n] = FALSE]
  /\ inInterval' = [inInterval EXCEPT ![n] = FALSE]
  /\ firstIdx' = [firstIdx EXCEPT ![n] = len[n] + 1]
  /\ seen' = [seen EXCEPT ![n] = len[n]]
  (* the new incarnation starts from an empty applied history *)
  /\ cur' = [cur EXCEPT ![<<n, inc[n] + 1>>] = 0]
  (* belief and stamp cleared IN LOCKSTEP — no outcome of the dead one *)
  /\ ledgerI' = [ledgerI EXCEPT ![n] = 0]
  /\ ledger' = [ledger EXCEPT ![n] = "nothing"]
  /\ UNCHANGED <<logK, logI, len, wire, wDone, syncQ, asserted, ret, step,
                 snapInc, snapCur, snapLedger, snapSeen, snapLen>>

(***************************************************************************)
(* RECEIPT WITH A SNAPSHOT-VALIDITY GATE (the R4 repair).                    *)
(*                                                                          *)
(* The frozen `AssertAll` builds a receipt and `ReturnWait` returns it       *)
(* later, with NO check that the evidence behind it is still the evidence    *)
(* that produced it. The R4 counterexample is exactly that:                  *)
(*                                                                          *)
(*   WritePhaseEnd -> ReadNext -> AssertAll(asserted="unobserved",          *)
(*   ledger="nothing") -> ApplyNext(ledger="done") -> ReturnWait(ret=TRUE)  *)
(*                                                                          *)
(* — the wait returns a STALE receipt for a state the reader has since      *)
(* applied. The repair splits the act in two and gates the return:          *)
(*                                                                          *)
(*   `CloseInterval`      samples the evidence into `snapLedger`/          *)
(*                        `snapInc`/`snapCur`/`snapSeen`/`snapLen`;         *)
(*   `MaterialiseReceipt` writes the conclusion FROM THE SNAPSHOT alone;    *)
(*   `ReturnWaitR`        returns only while the live evidence still EQUALS *)
(*                        the snapshot — otherwise the receipt is stale and *)
(*                        must be rebuilt (`StartInterval`), never returned.*)
(***************************************************************************)
CloseInterval ==
  /\ \A n \in Names : asserted[n] = "pending"
  /\ snapInc' = inc
  /\ snapCur' = [n \in Names |->
       cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n]]
  /\ snapLedger' = ledger
  /\ snapSeen' = seen
  /\ snapLen' = len
  /\ inInterval' = [n \in Names |-> FALSE]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, asserted, ret, step, firstIdx>>

MaterialiseReceipt ==
  /\ \A n \in Names : asserted[n] = "pending"
  /\ asserted' = [n \in Names |->
        IF ~inInterval[n] THEN "nothing"
        ELSE IF (IF VISIBLE = "wire" THEN wDone[n] ELSE snapLedger[n] = "done")
             THEN "ended" ELSE "unobserved"]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, inInterval, ret, step, firstIdx,
                 snapInc, snapCur, snapLedger, snapSeen, snapLen>>

(* The gate: every live evidence component still equals the instant the
   receipt was built from. Anything the reader has applied since — or a
   respawn, a tear, a new read — invalidates the receipt. *)
SnapshotStillValid ==
  /\ inc = snapInc
  /\ ledger = snapLedger
  /\ seen = snapSeen
  /\ len = snapLen
  /\ snapCur = [n \in Names |->
       cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n]]

ReturnWaitR ==
  /\ ret = FALSE
  /\ \A n \in Names : asserted[n] # "pending"
  /\ SnapshotStillValid
  /\ \A n \in Names : asserted[n] = "nothing" => ~inInterval[n]
  /\ ret' = TRUE
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, inInterval, asserted, step, firstIdx,
                 snapInc, snapCur, snapLedger, snapSeen, snapLen>>

StartIntervalR ==
  /\ ret = TRUE
  /\ ret' = FALSE
  /\ inInterval' = [n \in Names |-> FALSE]
  /\ asserted' = [n \in Names |-> "pending"]
  /\ UNCHANGED <<logK, logI, len, inc, alive, cur, ledger, ledgerI, seen, torn,
                 wire, wDone, syncQ, step, firstIdx,
                 snapInc, snapCur, snapLedger, snapSeen, snapLen>>

(***************************************************************************)
(* WRAPPERS. The repaired module adds five snapshot variables that the       *)
(* frozen actions cannot know about, and TLA+ requires EVERY action of Next  *)
(* to specify EVERY variable. So each inherited action is wrapped: the       *)
(* frozen body does the work and the wrapper states that the snapshot is     *)
(* untouched. The frozen file stays unedited.                               *)
(***************************************************************************)
SnapshotsUnchanged ==
  UNCHANGED <<snapInc, snapCur, snapLedger, snapSeen, snapLen>>

WriteR(n, k) == W!Write(n, k) /\ SnapshotsUnchanged
WritePhaseEndR(n) == W!WritePhaseEnd(n) /\ SnapshotsUnchanged
TearTailR(n) == W!TearTail(n) /\ SnapshotsUnchanged
DieRecordedR(n) == W!DieRecorded(n) /\ SnapshotsUnchanged
DieSilentR(n) == W!DieSilent(n) /\ SnapshotsUnchanged
SendWireR(n) == W!SendWire(n) /\ SnapshotsUnchanged
LoseWireR(n) == W!LoseWire(n) /\ SnapshotsUnchanged
ResetSeenR(n) == W!ResetSeen(n) /\ SnapshotsUnchanged

(* A reader may advance only through a continuous, readable prefix. The
   frozen ReadNext uses ReadableLen alone: after a later write clears the
   single `torn` flag, an interior "empty" slot becomes invisible to that
   bound. These wrappers retain the frozen action and add the missing guard;
   the frozen module remains unchanged. *)
ReadNextR(n) ==
  W!ReadNext(n)
  /\ seen[n] + 1 <= len[n]
  /\ logK[n][seen[n] + 1] # "empty"
  /\ SnapshotsUnchanged

ApplyNextR(n) ==
  W!ApplyNext(n)
  /\ \A i \in 1..seen[n] : logK[n][i] # "empty"
  /\ SnapshotsUnchanged

DrainQR == W!DrainQ /\ SnapshotsUnchanged
DropQR == W!DropQ /\ SnapshotsUnchanged
ApplyWireR(n) == W!ApplyWire(n) /\ SnapshotsUnchanged
ObserveWireEndR(n) == W!ObserveWireEnd(n) /\ SnapshotsUnchanged
TickR == W!Tick /\ SnapshotsUnchanged

Next ==
  \/ \E n \in Names, k \in {"working", "idle", "done"} : WriteR(n, k)
  \/ \E n \in Names : WritePhaseEndR(n)
  \/ \E n \in Names : TearTailR(n)
  \/ \E n \in Names : DieRecordedR(n)
  \/ \E n \in Names : DieSilentR(n)
  \/ \E n \in Names : RespawnR(n)
  \/ \E n \in Names : SendWireR(n)
  \/ \E n \in Names : LoseWireR(n)
  \/ \E n \in Names : ResetSeenR(n)
  \/ \E n \in Names : ReadNextR(n)
  \/ \E n \in Names : ApplyNextR(n)
  \/ DrainQR \/ DropQR
  \/ \E n \in Names : ApplyWireR(n)
  \/ \E n \in Names : ObserveWireEndR(n)
  \/ StartIntervalR \/ CloseInterval \/ MaterialiseReceipt \/ ReturnWaitR
  \/ TickR

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* THE CONSTRAINT THE REVIEW ASKED FOR. A wire announcement is the NEWEST   *)
(* record the writer holds — `w = logK[n][len[n]]` — so `SendWire` may not  *)
(* announce a stale kind. Cutting that freedom is what makes the C2 state   *)
(* space explorable in one run; it is a PREMISE of every verdict below, not *)
(* a relaxation of any claim.                                               *)
(***************************************************************************)
WireIsNewest ==
  \A n \in Names : wire[n] = "nothing" \/ wire[n] = (IF len[n] = 0 THEN "idle" ELSE logK[n][len[n]])

(***************************************************************************)
(* R1-R8 OVER THE REPAIRED SPEC.                                            *)
(***************************************************************************)
R1_LedgerRequiresAPosition ==
  \A n \in Names : ledger[n] = "done" => cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n] >= 1

R2_LedgerAgreesWithCursor ==
  \A n \in Names :
    LET c == cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n]
    IN (ledger[n] # "nothing" /\ c > 0 /\ c <= len[n] /\ ~torn[n])
         => ledger[n] = logK[n][c]

R3_ReceiptProjectsTheAppliedLedger ==
  ret => \A n \in Names : asserted[n] = "ended" => ledger[n] = "done"

R4_UnobservedIsNotAnAppliedDone ==
  ret => \A n \in Names : asserted[n] = "unobserved" => ledger[n] # "done"

R5_CurBelowHasNoHoles ==
  \A n \in Names :
    \A i \in 1..cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n] : logK[n][i] # "empty"

R6_CursorWithinParsable ==
  \A n \in Names : cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n] <= len[n]

R7_LedgerBelongsToIncarnation ==
  \A n \in Names : (inc[n] > 1 /\ alive[n]) => ledger[n] # "done"

(* R7E — R7 stated as the INHERITANCE the claim is really about.

   R7 above is false under the repaired spec, and its counterexample is not a
   defect: `RespawnR -> Write(done) -> ReadNext -> ApplyNext` gives a fresh
   incarnation a "done" belief IT EARNED. Stating R7 as "a respawned live name
   may never believe done" is therefore too strong — it forbids the new
   incarnation from doing its job. The obligation the incarnation boundary
   really carries is that the belief is never INHERITED: a fresh incarnation
   starts at cursor 0 believing "nothing", and only an application of a
   position it reached itself can move the belief. *)
R7E_LedgerNotInherited ==
  \A n \in Names :
    LET c == cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n]
    IN (inc[n] > 1 /\ alive[n]) =>
         (ledger[n] = "nothing" /\ c = 0) \/ ledger[n] = logK[n][c]

R8_CursorImpliesApplied ==
  \A n \in Names :
    cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n] > 0 => ledger[n] # "nothing"

=============================================================================
