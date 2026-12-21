-------------------------- MODULE C3receipt --------------------------
(***************************************************************************)
(* C3 — RECEIPT SEMANTICS AND THE WAIT INTERVAL (S1–S8).                    *)
(*                                                                          *)
(* DIRECTION: these are OBLIGATIONS OF THE NEW PROTOCOL, not diagnoses of   *)
(* the current code. Each one must be refuted by at least one CONSTANT       *)
(* variant, otherwise it is a tautology and goes back for rework.           *)
(*                                                                          *)
(* Mapping to the repo's real objects (see REPORT-doc-contract-5x.md):      *)
(*   ledger    = team.ts:96   waitPhaseEnds                                  *)
(*   inInterval= team.ts:805-813 recordPhaseEndDuringWait acceptance gates   *)
(*   ret       = team.ts:758-792 waitToken / waitIntervalOwner              *)
(*   alive     = team.ts:283 child.on('exit')                               *)
(*   inc       = team.ts:278/286/326 processes.get(name) !== child          *)
(*   asserted  = tm_await.ts:226 terminalReceipt                            *)
(*   logK/len/cur/seen/wDone/syncQ have no code counterpart (TO BE BUILT).   *)
(*                                                                          *)
(* This module does not modify WalSync.tla (lead owns it); it EXTENDS it.   *)
(***************************************************************************)
EXTENDS WalSync

(* S1 — INTERVAL EXACTNESS. A receipt may only report "ended" for a name that
   the interval actually accepted, i.e. whose end was recorded inside THIS
   wait. The ledger keeps `done` across waits (team.ts:784 "entries are
   PRESERVED"), so a second wait re-reports the first wait's outcome. *)
S1 ==
  ret =>
    \A n \in Names :
      asserted[n] = "ended" =>
        inInterval[n] /\ ledger[n] = "done"

(* S2 — NO OMISSION. An end recorded inside the interval must be reported:
   silence for a name the interval owns is precisely the "no delivery
   recorded" receipt a real run produced. *)
S2 ==
  ret =>
    \A n \in Names :
      (inInterval[n] /\ ledger[n] # "nothing") =>
        asserted[n] # "nothing"

(* S3 — NO OVER-CLAIM. "nothing" may only be said when the authority holds no
   end for that name at all — an empty receipt is a description only when it
   is true of the log, not merely of the parent's map. *)
S3 ==
  ret =>
    \A n \in Names :
      asserted[n] = "nothing" => \A i \in 1..len[n] : logK[n][i] # "done"

(* S4 — INCARNATION SCOPING. A receipt never attributes an outcome to a writer
   that no longer owns the name: the end it reports must come from the current
   incarnation (a respawn starts a fresh writer with a fresh cursor). *)
S4 ==
  ret =>
    \A n \in Names :
      asserted[n] = "ended" =>
        \E i \in 1..ReadableLen(n) : logK[n][i] = "done" /\ logI[n][i] = inc[n]

(* S5 — NO PREMATURE RECEIPT. The receipt is materialised before it is
   returned: nothing may be returned while the interval is still accepting
   ends, and no participant may be left unadjudicated at return time. *)
S5 ==
  ret =>
    \A n \in Names : inInterval[n] => asserted[n] # "nothing"

(* S6 — NO GHOST INTERVAL. An interval that outlives its writer can never be
   discharged by it: once the writer is gone the wait must have adjudicated
   rather than keep an armed obligation. *)
S6 ==
  \A n \in Names : inInterval[n] => alive[n] \/ asserted[n] = "unobserved"

(* S7 — A TORN TAIL IS NOT AN END. A crash mid-append leaves a slot that holds
   no record; reporting it as an ending is the receipt inventing an outcome. *)
S7 ==
  ret =>
    \A n \in Names :
      (asserted[n] = "ended" /\ torn[n]) =>
        \E i \in 1..ReadableLen(n) : logK[n][i] = "done"

(* S8 — THE RECEIPT NEVER READS PAST THE PARSABLE PREFIX. Neither the cursor
   nor the reader position may exceed what the log actually holds, so no
   receipt can be backed by a record the reader could not parse. *)
S8 ==
  \A n \in Names : cur[K(n)] <= ReadableLen(n) /\ seen[n] <= ReadableLen(n)

=============================================================================
