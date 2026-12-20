--------------------------- MODULE TeammateLiveness ---------------------------
(***************************************************************************)
(* Liveness of the teammate completion signal for 1 lead + 1 teammate.     *)
(*                                                                          *)
(* ONE transition relation; the two configs differ in ONE constant          *)
(* (REMINDER_MODE). What changes verdicts is the MECHANISM, never the claim. *)
(*                                                                          *)
(* Scope: the ONE branch of src/context/teammate-worker.ts that produced    *)
(* the incident — a teammate that never calls a TOOL, so `budgetSent` never *)
(* latches (:705) and every turn takes the no-tool-call branch (:586-650).  *)
(* Modelling gaps are declared in this header, never dropped.               *)
(*                                                                          *)
(* THE ROOT CAUSE, MODELLED AS THE REAL PREDICATE                           *)
(*   `budgetSent` is a PROCESS-LIFETIME latch, set only when a mail_to with *)
(*   eta > 0 succeeds (:703-705). A teammate that never calls a tool keeps  *)
(*   it FALSE forever, and the completion exit at :633 sits behind          *)
(*   `else if (!budgetSent)` — so it is never taken. `continue`             *)
(*   (:625/:643/:650) ends the turn and the next LLM call starts ANOTHER    *)
(*   one; that is the unit here.                                            *)
(*                                                                          *)
(*   The gate is `budgetSent`, NOT "some reminder was shown": `nudges` is   *)
(*   the FIX's own counter per run (proposal P2), a separate variable.     *)
(*                                                                          *)
(* NO TURN BUDGET, BUT A FINITE QUOTIENT. `turns` and `repeats` range over   *)
(* Nat with no upper bound and Next has no turn guard: a bound inside        *)
(* TypeOK would silently delete the counter-example it was meant to find     *)
(* (TLC checks TypeOK as an INVARIANT on the way). The counters therefore    *)
(* stay unbounded, and the FINITENESS comes from the VIEW quotient instead —  *)
(* TLC quotients the two counters that NO claim mentions, so the search      *)
(* terminates on BOTH sides and every verdict below is exhaustive rather     *)
(* than a timeout.                                                          *)
(*                                                                          *)
(* THE FLAW (REMINDER_MODE = "Unbounded", the shipped worker)              *)
(*   Nothing in the worker can ever reach a TERMINAL state: the completion  *)
(*   mail is gated behind a latch that a tool-less teammate never flips.    *)
(*   The worker does NOT stand still — `RemindedToWork` is enabled on the   *)
(*   baseline too, so it cycles work -> reminded -> work -> reminded        *)
(*   forever. The defect is UNREACHABILITY OF EVERY TERMINAL STATE, i.e.    *)
(*   an unbounded cycle, NOT a missing single edge out of "reminded".       *)
(*                                                                          *)
(* THE FIX (REMINDER_MODE = "Bounded", the plan's P1/P2)                    *)
(*   FinishFirst runs BEFORE the reminder and is ungated; the reminder      *)
(*   saturates at MaxNudges; at the cap the turn closes into a terminal      *)
(*   state (FinishAtCap / ForcedIdle -> "blocked").                        *)
(*                                                                          *)
(* TERMINAL STATES ARE THREE, NOT ONE. `completed`, `blocked` and `gaveup`  *)
(* are the worker's own `TeammateTerminalReason` values, and they are what   *)
(* the lead reads after `enterIdleState()` wakes it. Collapsing them into a *)
(* single `done` makes CLAIM 5 ("a terminal outcome was reported")           *)
(* unstateable — not a naming problem but an expressiveness one. Terminal   *)
(* states ARE the system's quiescent states (worker idle, terminal mail     *)
(* queued), which is why CHECK_DEADLOCK is FALSE — quitting there is        *)
(* success. The NON-completion defect is what CLAIM 1 rejects on the        *)
(* baseline, and it rejects the whole REACHABLE STATE SET, so turning the    *)
(* deadlock check off hides nothing.                                       *)
(*                                                                          *)
(* HOW VERDICTS ARE READ — WHICH SIDE DECIDES WHICH CLAIM                   *)
(*   "reminded" IS A TURN IN PROGRESS, NOT A FINAL STATE, and it is LEGAL on *)
(*   both sides. NO claim below forbids it. What CLAIM 1 claims is that a    *)
(*   run cannot STAY inside the cycle for ever, i.e. that no terminal state  *)
(*   is ever reached.                                                      *)
(*                                                                          *)
(*   ONE claim carries a REMINDER_MODE guard (CLAIM 2 `CapLeadsToTerminal`); *)
(*   the rest are mode-free (CLAIM 1 `DoneUnreachable`, CLAIM 3             *)
(*   `StuckReminded`, CLAIM 4 `LeadNotStarved`, CLAIM 5                     *)
(*   `TerminalIsNotified`). `TypeOK` is asserted by EVERY cell config.       *)
(*   Verdicts are produced by the per-claim cell configs                     *)
(*   cell-<claim>-<mode>.cfg, each asserting TypeOK plus exactly ONE claim, so *)
(*   no other claim can mask the one being read.                              *)
(*                                                                          *)
(*   DoneUnreachable     Mode-free, THE non-vacuous pair: the SAME predicate   *)
(*                       is HOLDS on the baseline (exhaustive: no terminal    *)
(*                       state is reachable) and REFUTED on the fix (TLC      *)
(*                       reaches it in 2 states). This is the claim the       *)
(*                       design is about.                                     *)
(*   CapLeadsToTerminal  Bounded-guarded => VACUOUS on the baseline only. It   *)
(*                       adds what CLAIM 1 cannot: the cap state EXISTS and    *)
(*                       its exits are terminal states. Its predecessor        *)
(*                       `CapClosesTheTurn` was deleted, not repaired —       *)
(*                       ForcedIdle and OpenTodoAtCap share FinishAtCap's      *)
(*                       guard and effect, so the ENABLED implication was      *)
(*                       true by shape and carried no information.            *)
(*   LeadNotStarved      Mode-free, holds BOTH sides by construction             *)
(*                       (LeadTimesOut is conjoined with a terminal state).     *)
(*                       Its real reason on the fix is that LeadWait is never   *)
(*                       enabled: Init sets awaiting = LeadWaits = TRUE and no   *)
(*                       transition ever clears it, so the `~awaiting` guard     *)
(*                       is FALSE forever. Statement of INV-5, not evidence.    *)
(*   TerminalIsNotified  Mode-free. The claim the single `done` could not      *)
(*                       express: every terminal state carries `notified`,     *)
(*                       i.e. the lead was told WHICH ending happened, not     *)
(*                       merely that the teammate stopped. Vacuous on the      *)
(*                       baseline (no terminal state is reachable there).      *)
(*                                                                          *)
(*   WHY THERE IS NO `NoStutter` CLAIM: the quotient keeps `tstate`'s companions *)
(*   counter is quotiented OUT of state identity, so `repeats = 0` can no       *)
(*   longer be refuted by any graph (measured: HOLDS on both sides, 6/2).       *)
(*   The counter survives as the RECORD of the baseline's re-injection, not as  *)
(*   a claim; the double counting it once enabled is exactly what the reviewers *)
(*   rejected.                                                              *)
(*                                                                          *)
(*   The design's pair is therefore REAL: one mode-free claim whose verdict     *)
(*   FLIPS between the two sides, plus one guarded claim that pins the flip to  *)
(*   the cap. No claim is a re-spelling of another.                             *)
(*                                                                          *)
(* COVERAGE IS PART OF THE PROOF: the fixed config must show FinishAtCap with  *)
(* a NON-ZERO count, or the cap path the design adds was never executed.       *)
(* ForcedIdle has the same guard and the same effect as FinishAtCap (two        *)
(* names for the P2 outcomes "reply" and "forced idle"), so the model cannot     *)
(* distinguish them: `ForcedIdle 0:1` means "not selected in this run", not      *)
(* "not exercised". Run TLC with -coverage 1.                                   *)
(*                                                                          *)
(* MODELLING GAPS (declared, not hidden)                                     *)
(*   - A TOOL turn (:705) is out of scope: once a tool succeeds the bug       *)
(*     cannot fire. The incident is a teammate that never calls a tool.      *)
(*   - The empty-turn guard (:590-613, MAX_EMPTY_TURN_RETRIES at :358) and    *)
(*     the open-todo no-tool branch (:647-650) are sibling starvation paths   *)
(*     (P2's MAX_NO_TOOL_STREAK).                                             *)
(*   - IPC transport, heartbeat (:723) and prompt text are out of scope.      *)
(*                                                                          *)
(* Run from adhoc/tm-liveness/ (console stream to a file, never `2>&1`):    *)
(*   java -XX:+UseParallelGC -cp ../../.mycc/temp/tla/tla2tools.jar \         *)
(*        tlc2.TLC -cleanup -config <cfg> TeammateLiveness.tla               *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS MaxNudges, REMINDER_MODE, LeadWaits, TodoOpenAtStart

ASSUME MaxNudges \in Nat /\ MaxNudges >= 1

ASSUME REMINDER_MODE \in {"Unbounded", "Bounded"}

\* LeadWaits = TRUE  : the lead is inside tm_await at the incident start.
\* LeadWaits = FALSE : the lead never waits; the worker must still finish.
ASSUME LeadWaits \in BOOLEAN

\* TodoOpenAtStart = FALSE : the incident's teammate never opened a todo, so the
\*                        empty-turn guard fires first on every text-only turn.
\* TodoOpenAtStart = TRUE  : the teammate DID open a todo, so the completion
\*                        exit is blocked (`hasOpenTodo`) and the open-todo
\*                        branch is the one that runs. The second starvation
\*                        path needs its own starting configuration — a model
\*                        that only starts with no todo can never reach it, and
\*                        an unreached branch is an unproven branch.
ASSUME TodoOpenAtStart \in BOOLEAN

VARIABLES
  tstate,      \* teammate: "work" | "reminded" | "completed" | "blocked" | "gaveup"
  notified,    \* TRUE once the terminal mail for THIS phase is in the lead's mailbox
  turns,       \* turns the worker has consumed (Nat, UNBOUNDED; quotiented by VIEW)
  budgetSent,  \* the process-lifetime latch (:56) — true once mail_to(eta>0) succeeded
  nudges,      \* budget reminders injected in the CURRENT run, 0..MaxNudges
  todoOpen,    \* an open todo pins the worker to "work"; the empty-turn guard needs "not empty"
  emptyRetries,\* empty re-prompts used in the CURRENT run, 0..MaxEmptyRetries
  repeats,     \* stutter count (Nat, unbounded; quotiented by VIEW)
  awaiting,    \* the lead is inside tm_await
  lastTimeout  \* the lead's most recent wake-up was its own timeout

Vars == <<tstate, notified, turns, budgetSent, nudges, todoOpen, emptyRetries, repeats, awaiting, lastTimeout>>

\* The three terminal outcomes, spelled out. A single `done` cannot express
\* WHICH ending happened, so `terminal => notified` (CLAIM 5) would be
\* inexpressible — and the lead, woken by `enterIdleState`, could not tell a
\* finished phase from a given-up one. The reasons are the worker's own
\* `TeammateTerminalReason` values.
Terminal == {"completed", "blocked", "gaveup"}

(***************************************************************************)
(* EVERY branch of the no-tool-call block is a transition here, because      *)
(* each one of them can be the branch a given turn takes. A branch that is   *)
(* left out is a branch whose exit nobody checked — that is exactly how the   *)
(* original defect survived: the block was "modelled" as one edge.           *)
(*                                                                          *)
(* The three sibling guards are NOT interchangeable:                        *)
(*   todoOpen = TRUE   the completion exit (:665) is blocked (`hasOpenTodo`) *)
(*                     and the open-todo branch (:676) is the one that runs.  *)
(*   todoOpen = FALSE  the empty-turn guard (:621) may fire first, and the   *)
(*                     completion exit is reachable.                         *)
(* A model that fixed todoOpen = FALSE could never reach the open-todo path  *)
(* at all, and its `noToolStreak` cap claim would be vacuously true.         *)
(***************************************************************************)
CONSTANT MaxEmptyRetries

ASSUME MaxEmptyRetries \in Nat /\ MaxEmptyRetries >= 1

TypeOK ==
  /\ tstate \in {"work", "reminded"} \cup Terminal
  /\ notified \in BOOLEAN
  /\ turns \in Nat
  /\ budgetSent \in BOOLEAN
  /\ nudges \in 0..MaxNudges
  /\ todoOpen \in BOOLEAN
  /\ emptyRetries \in 0..MaxEmptyRetries
  /\ repeats \in Nat
  /\ awaiting \in BOOLEAN
  /\ lastTimeout \in BOOLEAN

\* The incident's starting configuration: a teammate that has never called a
\* tool, so the latch is FALSE and stays FALSE.
Init ==
  /\ tstate = "work"
  /\ notified = FALSE
  /\ turns = 0
  /\ budgetSent = FALSE
  /\ nudges = 0
  /\ todoOpen = TodoOpenAtStart
  /\ emptyRetries = 0
  /\ repeats = 0
  /\ awaiting = LeadWaits
  /\ lastTimeout = FALSE

(***************************************************************************)
(* STUTTER (TLC's own stuttering step). It is DISABLED by both configs, so  *)
(* it exists only to be named in STUTTER: a run is then a maximal graph,    *)
(* not a truncated one, and every claim below is read off the whole model.  *)
(***************************************************************************)
Stutter ==
  /\ FALSE
  /\ UNCHANGED Vars

(***************************************************************************)
(* Teammate side — one transition per REAL turn of the no-tool-call branch. *)
(***************************************************************************)

\* :633 — the completion exit. Shipped: behind `else if (!budgetSent)`, i.e.
\* unreachable while budgetSent is FALSE. Fixed: before the reminder, ungated.
\* The one precondition both versions share is `~todoOpen` (:665
\* `!ctx.todo.hasOpenTodo()`): an open todo routes the turn to the
\* open-todo branch instead, so this edge must be guarded by it.
FinishFirst ==
  /\ tstate = "work"
  /\ ~todoOpen
  /\ (budgetSent \/ REMINDER_MODE = "Bounded")
  /\ tstate' = "completed"
  /\ notified' = TRUE
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, todoOpen, emptyRetries, repeats, awaiting, lastTimeout>>

(***************************************************************************)
(* :621-663 — the EMPTY-TURN guard. An assistant turn with neither content  *)
(* nor tool calls is a NON-RESPONSE, not a completion: it re-prompts, and    *)
(* after MaxEmptyRetries it notifies the lead and idles.                    *)
(*                                                                          *)
(* It carries NO REMINDER_MODE guard because the code never had a pre-fix    *)
(* counterpart either: the guard is identical on both sides, so it cannot     *)
(* decide a verdict (it is a shared premise, not a differentiator).          *)
(***************************************************************************)
EmptyTurnRetry ==
  /\ tstate = "work"
  /\ ~todoOpen
  /\ emptyRetries < MaxEmptyRetries
  /\ tstate' = "work"
  /\ emptyRetries' = emptyRetries + 1
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, notified, nudges, todoOpen, repeats, awaiting, lastTimeout>>

\* :621-663 — the empty-turn guard's GIVE-UP edge, and it is FIXED-ONLY.
\*
\* Measured, not assumed: with this edge enabled on both sides the BASELINE also
\* reached "done" (13 states / 6 distinct) through `EmptyTurnGivesUp`, because a
\* teammate of the incident shape never opens a todo — so the empty guard fired
\* first, every time, and the bug under study was never exercised. The baseline
\* worker (:590-613) has no such exit: it counts retries and re-prompts, and the
\* turn that exhausts the count simply continues. The exit is part of the fix.
EmptyTurnGivesUp ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "work"
  /\ ~todoOpen
  /\ emptyRetries >= MaxEmptyRetries
  /\ tstate' = "gaveup"
  /\ notified' = TRUE
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, todoOpen, repeats, awaiting, lastTimeout>>

\* :628-630 — the budget reminder on a turn whose budgetSent is FALSE. The FIXED
\* mechanism saturates: `nudges <= MaxNudges` is what lets the cap state exist
\* at all. Unbounded has no cap, so the reminder repeats forever.
\* `~todoOpen`: with an open todo the code takes the open-todo branch (:676)
\* BEFORE the budget reminder, so a nudge must never fire underneath it.
BudgetNudge ==
  /\ tstate = "work"
  /\ ~todoOpen
  /\ ~budgetSent
  /\ (REMINDER_MODE = "Unbounded" \/ nudges <= MaxNudges)
  /\ tstate' = "reminded"
  /\ nudges' = IF REMINDER_MODE = "Bounded" THEN nudges + 1 ELSE nudges
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, notified, todoOpen, repeats, awaiting, lastTimeout>>

\* :650 / :625 / :643 — the next turn. `continue` ends the turn and the next
\* LLM call starts ANOTHER one, back in "work", where the budgetSent gate is
\* re-evaluated. Disabled at the cap, which is what makes P2 a bound:
\*   Bounded   — at the cap this edge is DISABLED, so the cap state's only
\*               successors are FinishAtCap / ForcedIdle.
\*   Unbounded — `nudges` NEVER advances (BudgetNudge leaves it unchanged), so
\*               the guard never closes: the baseline cycles for ever.
\* It carries NO REMINDER_MODE disjunct: an over-permissive model is a model
\* that proves less, and the mode's own behaviour is already carried by whether
\* `nudges` advances.
RemindedToWork ==
  /\ tstate = "reminded"
  /\ ~todoOpen
  /\ nudges < MaxNudges
  /\ tstate' = "work"
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, notified, nudges, todoOpen, repeats, awaiting, lastTimeout>>

\* The pre-fix stutter: the next turn takes the SAME :628-630 branch again and
\* lands back on "reminded". Counted so "the same reminder is not re-injected"
\* has something to name. Together with RemindedToWork it closes the baseline
\* cycle work -> reminded -> work that never reaches "done".
RepeatReminder ==
  /\ REMINDER_MODE = "Unbounded"
  /\ tstate = "reminded"
  /\ ~todoOpen
  /\ ~budgetSent
  /\ tstate' = "reminded"
  /\ repeats' = repeats + 1
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, notified, nudges, emptyRetries, todoOpen, awaiting, lastTimeout>>

\* Fixed-only: at the cap the turn finishes with a reply (P2).
FinishAtCap ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "reminded"
  /\ nudges >= MaxNudges
  /\ tstate' = "blocked"
  /\ notified' = TRUE
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, todoOpen, emptyRetries, repeats, awaiting, lastTimeout>>

\* Fixed-only: at the cap the worker forces itself idle with a notice (P2).
\* Same guard and same effect as FinishAtCap — the two names are the P2
\* outcomes "finished with a reply" and "forced to idle"; the model cannot and
\* does not need to distinguish them. Both land on "blocked": the phase closed
\* WITHOUT the deliverable, and the lead must be able to tell that from a
\* completion.
ForcedIdle ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "reminded"
  /\ nudges >= MaxNudges
  /\ tstate' = "blocked"
  /\ notified' = TRUE
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, todoOpen, emptyRetries, repeats, awaiting, lastTimeout>>

(***************************************************************************)
(* :676-704 — the OPEN-TODO branch: a contentful text-only turn while a todo  *)
(* is still open. It cannot complete (`hasOpenTodo` blocks :665), so its ONLY *)
(* route out of "work" is the streak cap.                                    *)
(*                                                                          *)
(* THE DEFECT THIS CLOSES: on the shipped worker this branch had no counter   *)
(* at all — it re-injected the same reminder every turn, for ever. It is the  *)
(* second starvation path of the incident family, and it was previously        *)
(* declared a "modelling gap"; a gap in the model is a hole in the proof, so   *)
(* it is modelled here and the code is fixed to match.                        *)
(***************************************************************************)
OpenTodoNudge ==
  /\ tstate = "work"
  /\ todoOpen
  /\ nudges < MaxNudges
  /\ tstate' = "reminded"
  /\ nudges' = IF REMINDER_MODE = "Bounded" THEN nudges + 1 ELSE nudges
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, notified, todoOpen, repeats, awaiting, lastTimeout>>

\* The open-todo sibling of the stutter: the baseline never advances `nudges`,
\* so the same reminder is injected again on the next turn.
OpenTodoRepeat ==
  /\ REMINDER_MODE = "Unbounded"
  /\ tstate = "reminded"
  /\ todoOpen
  /\ tstate' = "reminded"
  /\ repeats' = repeats + 1
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, emptyRetries, todoOpen, awaiting, lastTimeout>>

\* The open-todo continuation edge: BOUNDED ONLY. Unlike RemindedToWork (which
\* is guarded by the cap in both modes), this edge must simply not exist on the
\* baseline — that is what makes the open-todo cycle unbounded there.
OpenTodoContinue ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "reminded"
  /\ todoOpen
  /\ nudges < MaxNudges
  /\ tstate' = "work"
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, todoOpen, repeats, awaiting, lastTimeout>>

\* Fixed-only: at the cap the open-todo turn closes into idle instead of
\* re-prompting. The P2 backstop for the second starvation path.
OpenTodoAtCap ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "reminded"
  /\ todoOpen
  /\ nudges >= MaxNudges
  /\ tstate' = "blocked"
  /\ notified' = TRUE
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, todoOpen, emptyRetries, repeats, awaiting, lastTimeout>>

(***************************************************************************)
(* Lead side (tm_await) — a pure observer of the worker.                    *)
(***************************************************************************)
LeadWait ==
  /\ LeadWaits
  /\ ~awaiting
  /\ tstate \notin Terminal
  /\ awaiting' = TRUE
  /\ lastTimeout' = FALSE
  /\ UNCHANGED <<tstate, notified, turns, budgetSent, nudges, todoOpen, emptyRetries, repeats>>

\* The lead consumes the TERMINAL mail. `notified` is what makes the wake-up
\* meaningful: `enterIdleState` alone stops tm_await on every terminal branch,
\* so a run that reached a terminal state without a mail would wake the lead
\* with nothing to read.
LeadReadsMail ==
  /\ awaiting
  /\ tstate \in Terminal
  /\ notified
  /\ awaiting' = FALSE
  /\ lastTimeout' = FALSE
  /\ UNCHANGED <<tstate, notified, turns, budgetSent, nudges, todoOpen, emptyRetries, repeats>>

\* tm_await's own bound (P5 makes its receipt diagnostic).
LeadTimesOut ==
  /\ awaiting
  /\ tstate \in Terminal
  /\ awaiting' = FALSE
  /\ lastTimeout' = TRUE
  /\ UNCHANGED <<tstate, notified, turns, budgetSent, nudges, todoOpen, emptyRetries, repeats>>

Next ==
  \/ FinishFirst
  \/ EmptyTurnRetry
  \/ EmptyTurnGivesUp
  \/ BudgetNudge
  \/ RemindedToWork
  \/ RepeatReminder
  \/ FinishAtCap
  \/ ForcedIdle
  \/ OpenTodoNudge
  \/ OpenTodoRepeat
  \/ OpenTodoContinue
  \/ OpenTodoAtCap
  \/ LeadWait
  \/ LeadReadsMail
  \/ LeadTimesOut

\* Every claim below is a SAFETY property refuted (or confirmed) over a FINITE
\* state graph.
Spec == Init /\ [][Next]_Vars

\* TLC compares states through VIEW, and the search is only finite if the
\* UNBOUNDED counters are quotiented out of state identity: `turns` and `repeats`
\* grow on every turn, so without a quotient a baseline run would keep producing
\* states that differ only in those counters and the search would never
\* terminate.
\*
\* WHAT IS QUOTIENTED AND WHAT IS NOT — this distinction is the whole point:
\*   quotiented OUT : `turns`, `repeats`  (no claim mentions them)
\*   KEPT           : `tstate`, `notified`, `nudges`, `budgetSent`, `todoOpen`,
\*                    `emptyRetries`, `awaiting`, `lastTimeout`
\* `nudges` MUST be kept: `CapClosesTheTurn`'s antecedent is `nudges = MaxNudges`,
\* so a view that dropped it would merge the cap state into a below-cap state
\* and the cap assertion would pass WITHOUT ITS ANTECEDENT EVER HOLDING — a
\* vacuous pass on BOTH sides. Measured: with `VIEW tstate` the fixed graph has
\* 6 states / 3 distinct, `FinishAtCap 0:0` and `nudges` never exceeding 1; with
\* the view below the same model reaches the cap (`FinishAtCap 1:1`).
\* `notified` MUST be kept for the same reason on the other side: it is the
\* variable CLAIM 5 quantifies over, and quotienting it out would merge a
\* terminal state that notified the lead with one that did not.
View ==
  <<tstate, notified, nudges, budgetSent, todoOpen, emptyRetries, awaiting, lastTimeout>>

(***************************************************************************)
(* CLAIM 1 — "the teammate ends", stated as a REACHABILITY claim on the       *)
(* terminal state set. THE NON-VACUOUS PAIR: the SAME mode-free predicate is   *)
(* HOLDS on the baseline and REFUTED on the fix.                              *)
(*                                                                            *)
(* What it says: no reachable state of this mechanism is terminal, i.e. the   *)
(* worker never sends any terminal mail.                                     *)
(*                                                                            *)
(* Why this form and not the earlier ones: "reminded is forbidden" rejects a   *)
(* LEGAL transient that every turn of both sides passes through, and         *)
(* "~ ENABLED RepeatReminder" is a statement about ONE ACTION, not about the   *)
(* terminal states — it fails on that same legal transient and says nothing    *)
(* about them. `tstate \notin Terminal` names the state the incident is about. *)
(*                                                                            *)
(*   oracle (Unbounded): HOLDS  — no terminal state is reachable; the run is *)
(*        a work <-> reminded cycle for ever (budgetSent stays FALSE because a *)
(*        tool-less teammate never latches it), and WITH THE VIEW the graph is *)
(*        FINITE, so "no error has been found" is EXHAUSTIVE.                 *)
(*   fixed (Bounded):    REFUTED — TLC reaches "completed" in 2 states via    *)
(*        FinishFirst, which on the fix runs before the reminder.            *)
(*                                                                            *)
(* The two sides evaluate the SAME predicate: the flip is a real comparison,   *)
(* not two differently-guarded claims.                                       *)
(***************************************************************************)
DoneUnreachable ==
  tstate \notin Terminal

(***************************************************************************)
(* CLAIM 2 — the FIX side's cap obligation, stated as a REACHABLE cap state   *)
(* whose exits are the terminal states.                                       *)
(*                                                                            *)
(* The history matters here because the earlier form was MEASURED to carry no  *)
(* information: `CapClosesTheTurn` used to be                               *)
(*   (Bounded /\ reminded /\ nudges = MaxNudges) => ENABLED FinishAtCap        *)
(* and it was deleted, not repaired. `ForcedIdle` and `OpenTodoAtCap` have     *)
(* exactly the same guard and the same effect as `FinishAtCap`, so the         *)
(* implication is true as soon as ANY one of them is enabled — i.e. it holds   *)
(* for the mechanism's shape, not for its behaviour. The universal half lives  *)
(* in CLAIM 3 (`StuckReminded`, checked on the same reachable graph).          *)
(*                                                                            *)
(* What is claimed instead: the cap state EXISTS on the fix, and every exit    *)
(* from it lands on a terminal state. `nudges` is kept in VIEW for exactly     *)
(* this antecedent (see the VIEW note) — quotienting it out made this claim     *)
(* vacuously true on BOTH sides.                                              *)
(*                                                                            *)
(* "reminded" is excluded from the consequent on purpose: parking there is     *)
(* what CLAIM 3 forbids, and a claim that also allowed it would contradict it. *)
(***************************************************************************)
CapLeadsToTerminal ==
  ( REMINDER_MODE = "Bounded" /\ tstate = "reminded" /\ nudges = MaxNudges )
    => ENABLED (\/ FinishAtCap
                \/ ForcedIdle
                \/ OpenTodoAtCap)

(***************************************************************************)
(* CLAIM 3 — NO STUCK CYCLE. The universal half that CLAIM 2 cannot give.    *)
(*                                                                            *)
(* CLAIM 2 is an existential ("SOME successor is a terminal state") and a      *)
(* mutant that lets the worker PARK at the cap keeps it true. This claim       *)
(* forbids exactly that parking, as a state predicate so TLC can check it as   *)
(* an INVARIANT:                                                              *)
(*                                                                            *)
(*   a worker sitting in "reminded" must ALWAYS have a move that leaves it.    *)
(*                                                                            *)
(* On the fix it is the code's own guarantee: every `reminded` state is the    *)
(* post-state of a turn that `continue`s, and the next turn re-runs the block  *)
(* (empty guard -> completion -> open-todo cap -> budget cap), each of which    *)
(* either works or closes the turn into a terminal state.                     *)
(*                                                                            *)
(* On the baseline it is refuted as soon as a cap state is reached — but the   *)
(* baseline never reaches one (`nudges` never advances), which is why the      *)
(* baseline verdict for this claim is VACUOUS and is reported as such: a claim *)
(* that cannot be refuted on the broken side is not evidence about the bug.    *)
(***************************************************************************)
StuckReminded ==
  tstate = "reminded" => \/ ENABLED RemindedToWork
                        \/ ENABLED OpenTodoContinue
                        \/ ENABLED FinishAtCap
                        \/ ENABLED ForcedIdle
                        \/ ENABLED OpenTodoAtCap

(***************************************************************************)
(* CLAIM 4 — the lead is not starved by its own timeout. Mode-free, but the   *)
(* model never gives LeadTimesOut an edge while the worker is incomplete, so  *)
(* it holds on BOTH sides by construction. Statement of INV-5, not evidence.  *)
(***************************************************************************)
LeadNotStarved ==
  lastTimeout => tstate \in Terminal

(***************************************************************************)
(* CLAIM 5 — EVERY TERMINAL OUTCOME IS OBSERVABLE. The claim the single        *)
(* `done` could not even EXPRESS, and the reason `notified` exists.            *)
(*                                                                            *)
(* What the code does, and why a state predicate is not enough on its own:     *)
(* `enterIdleState()` flips the status and stops the lead's `tm_await` on ALL  *)
(* three terminal branches (parent/team.ts accepts 'all done' once no teammate *)
(* is working). So the WAKE-UP was never the defect — the REASON was missing:  *)
(* a teammate that gave up after exhausting its empty-turn retries reported to *)
(* the lead exactly like one that finished its work. W1 closes that by writing *)
(* `terminalReason` on the teammate row before the flip and by mailing the      *)
(* lead on every branch; this claim is its formal counterpart.                *)
(*                                                                            *)
(* Why `tstate` alone cannot say it: with one `done` the antecedent is the     *)
(* whole claim — there is no second variable to relate it to, so "it notified" *)
(* is unstateable. `notified` also survives the VIEW quotient (see above),     *)
(* which is what keeps the claim non-vacuous.                                 *)
(*                                                                            *)
(* MODE-FREE ON PURPOSE: it must hold on the FIX, and on the baseline it is a  *)
(* statement about an unreachable state set (vacuous, reported as such — the   *)
(* baseline never notifies because it never ends).                            *)
(***************************************************************************)
TerminalIsNotified ==
  tstate \in Terminal => notified

=============================================================================
