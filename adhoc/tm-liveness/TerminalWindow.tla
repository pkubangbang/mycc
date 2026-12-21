------------------------ MODULE TerminalWindow ------------------------
(***************************************************************************)
(* Round 6, P1: can a `tm_await` receipt MISS a phase that ended inside     *)
(* the interval it watched? Compares the candidate designs on the ONE thing *)
(* that differs between them — WHEN the parent can see the outcome — and    *)
(* nothing else.                                                            *)
(*                                                                          *)
(* THE OBSERVED SEQUENCE (worker side, teammate-worker.ts:165-209)          *)
(*   sendTerminalMail()    synchronous: the mailbox file now says the phase *)
(*                         is over. Visible to the PARENT IMMEDIATELY.      *)
(*   sendTerminalIdle()    asynchronous IPC: the parent records the outcome *)
(*                         into its ledger whenever the socket drains.      *)
(* So the mailbox runs strictly ahead of the ledger, and the parent's mail  *)
(* wake (tm_await returns and projects the ledger) can land inside that     *)
(* gap. The receipt is then empty of an outcome the lead was about to read  *)
(* in the mailbox.                                                          *)
(*                                                                          *)
(* THE FOUR DESIGNS                                                         *)
(*   D1         no deferral: a mail wake returns at once, receipt = ledger. *)
(*   D0         current (975d6c68..a428582e): defer ONE tick when           *)
(*              `terminalReportsInFlight` is non-empty. That set is filled  *)
(*              by the `terminal_idle` HANDLER (parent/team.ts:471), i.e.   *)
(*              at the moment the outcome is ALREADY being recorded — so    *)
(*              it names outcomes that are already in the ledger.           *)
(*   D0mail     the same one-tick deferral keyed on the predicate that      *)
(*              WOULD be right: `mailed[n] /\ stored[n] = "none"`. Still    *)
(*              bounded at one tick, so still exposed to a slow socket.     *)
(*   D2         the outcome record is part of the SAME SYNCHRONOUS write    *)
(*              sequence as the mail (record first, mail second), so a mail *)
(*              wake cannot precede the record. One atomic step.            *)
(*                                                                          *)
(* WHAT IS MODELLED, AND WHAT IS NOT                                         *)
(*   - Three states of an outcome: not ended / ended but invisible to the   *)
(*     parent / ended and visible. `stored` is what the receipt reads.      *)
(*   - The IPC queue as ONE flag per teammate: the socket may drain at any  *)
(*     step, including never (bounded only by MaxStep).                     *)
(*   - MAIL_MODE: `ok` = sendTerminalMail succeeded, `lost` = it THREW, so  *)
(*     no mailbox entry exists and `delivery` is reported as 'failed'.      *)
(*     This is the case that decides whether an empty receipt matters:      *)
(*     with `lost` there is no mail for the lead to fall back on.           *)
(*   - NOT modelled: mailbox read latency, the poll cadence, the wait's     *)
(*     timeout, retries, process death. The receipt is a projection of      *)
(*     `stored` and of nothing else, in all four designs — that is the      *)
(*     common ground the comparison stands on.                              *)
(*                                                                          *)
(* WHY THIS IS A SEPARATE MODULE                                            *)
(*   Adding a DESIGN constant to WaitLedger.tla would invalidate all 24 of  *)
(*   its cfgs ("constant not defined") for a question that does not touch   *)
(*   the ledger's interval semantics. This module is about ONE window.       *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Names, MaxStep, DESIGN, MAIL_MODE, OTHER_MAIL

ASSUME Names # {}
ASSUME MaxStep \in Nat /\ MaxStep >= 3
ASSUME DESIGN \in {"D1", "D0", "D0mail", "D2"}
(* "ok"   sendTerminalMail() succeeded — the report IS in the lead's mailbox.
   "lost" sendTerminalMail() THREW: `delivered` is reported as 'failed' and
          the mailbox holds NOTHING, so the lead has no fallback copy. *)
ASSUME MAIL_MODE \in {"ok", "lost"}
(* "none" | "pending". A wake does NOT have to be caused by the terminal
   report: a teammate question, a peer message or another teammate's report
   all raise the same `mail` wake. Assuming such a mail PENDING from the start
   is the adversarial case, and it is what makes D1 refutable — without it the
   only wake carrying a lost report would be `all done`, which cannot precede
   the record (see AllDoneWake), and D1 would look strictly better than it is. *)
ASSUME OTHER_MAIL \in {"none", "pending"}

VARIABLES
  ended,    \* [name -> BOOLEAN]   the worker finished a phase inside the interval
  mailed,   \* [name -> BOOLEAN]   that phase's report reached the mailbox
  delivery, \* [name -> delivery]  'delivered' | 'failed', reported by the worker
  stored,   \* [name -> reason]    what the PARENT can read (the receipt reads this)
  ipcQ,     \* [name -> BOOLEAN]   the `terminal_idle` IPC is on the wire
  inWait,   \* BOOLEAN             the interval is open
  ret,      \* BOOLEAN             the wait has returned (the receipt is final)
  deferCnt, \* 0..1                ticks already spent deferring a mail wake
  deferGap, \* BOOLEAN             SNAPSHOT at the deferral: was an outcome in the gap?
  receipt,  \* SUBSET Names        the terminal projection the caller receives
  otherMail,\* BOOLEAN             a non-terminal mail is waiting in the mailbox
  step      \* 0..MaxStep

vars == <<ended, mailed, delivery, stored, ipcQ, inWait, ret,
          deferCnt, deferGap, receipt, otherMail, step>>

NoneStored == [n \in Names |-> "none"]
NoneDelivery == [n \in Names |-> "none"]
AllFalse == [n \in Names |-> FALSE]

TypeOK ==
  /\ ended \in [Names -> BOOLEAN]
  /\ mailed \in [Names -> BOOLEAN]
  /\ delivery \in [Names -> {"none", "delivered", "failed"}]
  /\ stored \in [Names -> {"none", "completed", "blocked"}]
  /\ ipcQ \in [Names -> BOOLEAN]
  /\ inWait \in BOOLEAN
  /\ ret \in BOOLEAN
  /\ deferCnt \in 0..1
  /\ deferGap \in BOOLEAN
  /\ receipt \in SUBSET Names
  /\ otherMail \in BOOLEAN
  /\ step \in 0..MaxStep

Init ==
  /\ ended = AllFalse
  /\ mailed = AllFalse
  /\ delivery = NoneDelivery
  /\ stored = NoneStored
  /\ ipcQ = AllFalse
  /\ inWait = TRUE
  /\ ret = FALSE
  /\ deferCnt = 0
  /\ deferGap = FALSE
  /\ receipt = {}
  /\ otherMail = (OTHER_MAIL = "pending")
  /\ step = 0

(***************************************************************************)
(* The worker ends a phase INSIDE the interval. This is the ONLY place the  *)
(* designs differ: where the outcome becomes readable.                      *)
(*   D2  record and mail in ONE atomic step (record first, then the mail).  *)
(*   D1/D0/D0mail  the mail goes out now, the record only when the socket   *)
(*                  drains — the gap stays open for as long as the socket   *)
(*                  takes, which is NOT bounded to one tick.                *)
(***************************************************************************)
WorkerEnd(n) ==
  /\ step < MaxStep
  /\ inWait
  /\ ~ended[n]
  /\ ended' = [ended EXCEPT ![n] = TRUE]
  /\ mailed' = [mailed EXCEPT ![n] = (MAIL_MODE = "ok")]
  /\ delivery' = [delivery EXCEPT ![n] = (IF MAIL_MODE = "ok" THEN "delivered" ELSE "failed")]
  /\ IF DESIGN = "D2"
       THEN stored' = [stored EXCEPT ![n] = "completed"]
       ELSE stored' = stored
  /\ IF DESIGN = "D2"
       THEN ipcQ' = ipcQ
       ELSE ipcQ' = [ipcQ EXCEPT ![n] = TRUE]
  /\ step' = step + 1
  /\ UNCHANGED <<inWait, ret, deferCnt, deferGap, receipt, otherMail>>

(***************************************************************************)
(* The socket drains: the parent's `terminal_idle` handler records the       *)
(* outcome. Under D2 there is nothing on the wire to process.               *)
(***************************************************************************)
ProcessIpc(n) ==
  /\ DESIGN /= "D2"
  /\ step < MaxStep
  /\ ipcQ[n]
  /\ stored[n] = "none"
  /\ stored' = [stored EXCEPT ![n] = "completed"]
  /\ ipcQ' = [ipcQ EXCEPT ![n] = FALSE]
  /\ step' = step + 1
  /\ UNCHANGED <<ended, mailed, delivery, inWait, ret, deferCnt, deferGap, receipt, otherMail>>

(***************************************************************************)
(* Is an outcome in the window?                                            *)
(*   InGap          mailed but not yet recorded — the REAL window.          *)
(*   InFlightStored what D0's `terminalReportsInFlight` amounts to: a mark   *)
(*                  added by the `terminal_idle` handler (team.ts:471), so   *)
(*                  it is set AFTER that same outcome was recorded.          *)
(***************************************************************************)
InGap == \E n \in Names : mailed[n] /\ stored[n] = "none"
InFlightStored == \E n \in Names : stored[n] /= "none"

DeferNow ==
  CASE DESIGN = "D0" -> deferCnt = 0 /\ InFlightStored
    [] DESIGN = "D0mail" -> deferCnt = 0 /\ InGap
    [] OTHER -> FALSE

(***************************************************************************)
(* A wake: the caller is about to get its receipt.                          *)
(* `deferGap` snapshots InGap AT THE DECISION — the round-5 lesson: a claim *)
(* about a decision is judged by the decision's own inputs, never by a      *)
(* state that later steps may have rewritten.                               *)
(***************************************************************************)
WakeNow == DESIGN = "D1" \/ DESIGN = "D2"

MailWake ==
  /\ step < MaxStep
  /\ inWait
  /\ (otherMail \/ \E n \in Names : mailed[n])
  /\ \/ /\ DeferNow
        /\ deferCnt' = 1
        /\ deferGap' = InGap
        /\ step' = step + 1
        /\ UNCHANGED <<ended, mailed, delivery, stored, ipcQ, inWait, ret, receipt, otherMail>>
     \/ /\ ~DeferNow
        /\ ret' = TRUE
        /\ inWait' = FALSE
        /\ receipt' = { n \in Names : stored[n] /= "none" }
        /\ otherMail' = FALSE
        /\ step' = step + 1
        /\ UNCHANGED <<ended, mailed, delivery, stored, ipcQ, deferCnt, deferGap>>

(***************************************************************************)
(* `all done` is a SECOND wake path, raised by `enterIdleState` for every    *)
(* terminal branch — it does not need mail at all. It is the shape where a  *)
(* missing receipt entry is worst: the message says the phase is over and   *)
(* the projection says nothing about how.                                   *)
(*                                                                          *)
(* It is gated on `stored`, NOT on `ended`: the parent records the outcome  *)
(* and sets `idle` in the SAME `terminal_idle` handler (team.ts:448-478), so *)
(* the roster can never show "finished but not recorded". An `all done`      *)
(* raised before the record exists is not a reachable shape, and modelling  *)
(* it as one would over-approximate in the direction that makes D1 look     *)
(* better.                                                                  *)
(***************************************************************************)
AllDoneWake ==
  /\ step < MaxStep
  /\ inWait
  /\ \E n \in Names : stored[n] /= "none"
  /\ \/ /\ DeferNow
        /\ deferCnt' = 1
        /\ deferGap' = InGap
        /\ step' = step + 1
        /\ UNCHANGED <<ended, mailed, delivery, stored, ipcQ, inWait, ret, receipt, otherMail>>
     \/ /\ ~DeferNow
        /\ ret' = TRUE
        /\ inWait' = FALSE
        /\ receipt' = { n \in Names : stored[n] /= "none" }
        /\ step' = step + 1
        /\ UNCHANGED <<ended, mailed, delivery, stored, ipcQ, deferCnt, deferGap, otherMail>>

Next ==
  \/ \E n \in Names : WorkerEnd(n)
  \/ \E n \in Names : ProcessIpc(n)
  \/ MailWake
  \/ AllDoneWake

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* N1 — EveryReturnIsComplete                                              *)
(*   When the wait has returned, every phase that ended INSIDE the interval *)
(*   appears in the receipt. The difference between "the receipt is a       *)
(*   summary" and "the receipt silently drops a phase it existed to report".*)
(*   HOLDS under D2 only.                                                   *)
(***************************************************************************)
EveryReturnIsComplete ==
  ret => \A n \in Names : ended[n] => n \in receipt

(***************************************************************************)
(* N2 — ReceiptIsSound                                                     *)
(*   Nothing in the receipt failed to end inside the interval. The OTHER    *)
(*   half: a receipt may be INCOMPLETE without asserting anything FALSE.    *)
(*   HOLDS in all four designs — that is why a missing entry is a delay in  *)
(* the information, not a lie.                                             *)
(***************************************************************************)
ReceiptIsSound ==
  \A n \in receipt : ended[n]

(***************************************************************************)
(* N3 — DeferralCoversTheWindow                                            *)
(*   A deferral earns its tick only if, at the moment it is taken, a phase  *)
(*   really is in the mail/ledger gap.                                      *)
(*   REFUTED under D0: D0's predicate names outcomes that are ALREADY       *)
(*   recorded, so its deferral fires exactly when the receipt would have    *)
(*   been right anyway. HOLDS (vacuously) under D1/D2, which never defer —  *)
(*   stated, not hidden.                                                    *)
(***************************************************************************)
DeferralCoversTheWindow ==
  deferCnt = 1 => deferGap

(***************************************************************************)
(* N4 — NoSilentLossOnLostMail  (the shape that decides D1)                 *)
(*   A returned receipt must never be empty of terminal outcomes when the   *)
(*   mail that carried them ALSO failed. Under `ok` the lead can read the   *)
(*   mail itself, so an empty projection is a formatting delay; under       *)
(*   `lost` there is nothing to fall back on and the wait's whole purpose   *)
(*   is defeated.                                                          *)
(*   Stated only from what a caller can observe: `receipt` empty while the  *)
(*   worker reported `failed` delivery.                                    *)
(***************************************************************************)
NoSilentLossOnLostMail ==
  (ret /\ \E n \in Names : delivery[n] = "failed") =>
    \E n \in Names : delivery[n] = "failed" /\ n \in receipt

(***************************************************************************)
(* N5 — NoEmptyReceiptWhenSomethingEnded  (the implementable form of N1)    *)
(*   An EMPTY receipt is the only shape `terminalReceipt` cannot describe:   *)
(*   it returns '' when the projection is empty (`tm_await.ts:227`), so the  *)
(*   lead sees `All teammates finished their work.` and NOTHING about how,   *)
(*   nor any "delivery UNRECORDED" line. Any non-empty projection, even an  *)
(*   incomplete one, still produces the verdict sentence that names the      *)
(*   unknown delivery.                                                      *)
(*                                                                          *)
(*   N5 is deliberately weaker than N1 and is what an implementable D2 can   *)
(*   guarantee: the outcome RECORD must be written before the mail (so the   *)
(*   reason is always present), while `delivery` can only be known AFTER the *)
(*   mail attempt. A D2 that writes reason-first therefore satisfies N5 even *)
(*   in the `lost` mode, and never claims a success it cannot prove.         *)
(***************************************************************************)
NoEmptyReceiptWhenSomethingEnded ==
  (ret /\ \E n \in Names : ended[n]) => receipt # {}

=============================================================================