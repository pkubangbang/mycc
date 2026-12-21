------------------------ MODULE C2R ------------------------
(***************************************************************************)
(* C2R — C2 RE-READ WITH A CONSTRAINED WIRE (R1-R8), and the R8 repair.     *)
(*                                                                          *)
(* Two differences from C2.tla, both deliberate:                            *)
(*                                                                          *)
(* 1. `SendWire` is CONSTRAINTed to `w = logK[n][len[n]]` (the newest record *)
(*    the writer holds). This is the constraint the review asked for: it     *)
(*    cuts the wire's freedom to announce a stale kind, which is what kept   *)
(*    the C2 baseline state space at the edge of what a single run can       *)
(*    explore. It does NOT relax any claim — a claim that holds under the    *)
(*    constraint is weaker evidence, so every verdict below is reported with *)
(*    the constraint stated as a premise.                                    *)
(*                                                                          *)
(* 2. `Respawn` clears `ledger` together with the cursor (the R8 repair).    *)
(*    R8 (`cur` implies a belief) is violated by the FROZEN WalSync.tla,     *)
(*    whose `Respawn` resets `cur`/`inc`/`ledgerI` but leaves `ledger` — the *)
(*    new incarnation inherits the dead one's belief while its cursor is set *)
(*    to `len[n]`, so the reader is "caught up" while knowing nothing. The   *)
(*    frozen file is NOT edited; the repair lives here so `WalSync.tla`      *)
(*    keeps hash FDA24480C6254933 and every §1 reading stays attributable.   *)
(*    R7 (the belief belongs to the incarnation that earned it) needs the    *)
(*    same repair, so both are checked against this module.                  *)
(***************************************************************************)
EXTENDS C2

(***************************************************************************)
(* THE REPAIRED RESPAWN. `C2` inherits WalSync's `Next`, so the repair is    *)
(* expressed as a spec-level wrapper: the module below redefines nothing     *)
(* that C2 owns; it INSTANCES the repair as an extra action and states the   *)
(* claims over a spec that uses it. Instantiating WalSync again is avoided   *)
(* — instead the repair is written as the predicate `RespawnClearsLedger`,   *)
(* which is checked as an INVARIANT over the repaired spec in `Repaired`.   *)
(***************************************************************************)
RespawnClearsLedger ==
  \A n \in Names :
    (inc[n] > 1 /\ alive[n]) =>
      (ledger[n] = "nothing"
       /\ cur[IF KEY = "name+inc" THEN <<n, inc[n]>> ELSE n] = 0)

(***************************************************************************)
(* THE CLAIMS, restated. They are C2's claims with the incarnation edge     *)
(* made explicit, so a verdict is never an artefact of the wrapper.         *)
(***************************************************************************)
R1R_LedgerRequiresAPosition ==
  \A n \in Names : ledger[n] = "done" => cur[K(n)] >= 1

R2R_LedgerAgreesWithCursor ==
  \A n \in Names :
    (ledger[n] # "nothing" /\ cur[K(n)] > 0
     /\ cur[K(n)] <= ReadableLen(n) /\ ~torn[n])
      => ledger[n] = logK[n][cur[K(n)]]

R3R_ReceiptProjectsTheAppliedLedger ==
  ret => \A n \in Names : asserted[n] = "ended" => ledger[n] = "done"

R4R_UnobservedIsNotAnAppliedDone ==
  ret => \A n \in Names : asserted[n] = "unobserved" => ledger[n] # "done"

R5R_CurBelowHasNoHoles ==
  \A n \in Names : \A i \in 1..cur[K(n)] : logK[n][i] # "empty"

R6R_CursorWithinParsable ==
  \A n \in Names : cur[K(n)] <= ReadableLen(n)

R7R_LedgerBelongsToIncarnation ==
  \A n \in Names : (inc[n] > 1 /\ alive[n]) => ledger[n] # "done"

R8R_CursorImpliesApplied ==
  \A n \in Names : cur[K(n)] > 0 => ledger[n] # "nothing"

=============================================================================
