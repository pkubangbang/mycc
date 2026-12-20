--------------------------- MODULE TeammateLiveness ---------------------------
(***************************************************************************)
(* Liveness of the teammate terminal report for 1 lead + 1 teammate.        *)
(*                                                                          *)
(* TARGET: src/context/teammate-worker.ts and src/context/parent/team.ts at *)
(* commit 664b602 ("split the terminal record into outcome and delivery").  *)
(* Two facts from that commit were NOT modelled before and are modelled now: *)
(*   1. the terminal record has TWO dimensions — `TeammateTerminalReason`   *)
(*      (execution outcome, types.ts:503 sibling) and `TeammateDelivery`    *)
(*      ('delivered' | 'failed', types.ts:503). Collapsing them loses one:   *)
(*      a phase can complete and its report be lost.                        *)
(*   2. the report is ONE acknowledged IPC write — `sendTerminalIdle        *)
(*      (reason, delivery)` (child/ipc-helpers.ts:186) — which also carries *)
(*      the idle status, and is awaited BEFORE `enterIdleState`             *)
(*      (teammate-worker.ts:204-206, called at :712/:739/:776).            *)
(*                                                                          *)
(* TWO LAYERS, MODELLED AS SEPARATE VARIABLES. `tstate` is the WORKER's     *)
(* state; `outcome`/`delivery` are the PARENT's record, which is what the   *)
(* lead reads (`listTeammates` rows, parent/team.ts:637-656). They must be  *)
(* separate because the record lives in the parent process: MemoryStore is  *)
(* a module-level Map and the worker is a separate `spawnTsx` process whose *)
(* copy holds no teammate row, so a local write is a silent no-op.          *)
(*                                                                          *)
(* THE TERMINAL REPORT IS ONE ACTION HERE (see `Terminalize`), which is what *)
(* makes `TerminalOutcomeRecorded` a statement about the mechanism instead  *)
(* of a tautology. The previous version of this file hardcoded              *)
(* `notified' = TRUE` on every terminal edge and called that a proof; it    *)
(* could not be refuted by anything. `IPC_MODE` is the constant that makes  *)
(* the new claim falsifiable: with "split" (the pre-664b602 two-send shape) *)
(* the same terminal state is reachable with nothing recorded.              *)
(*                                                                          *)
(* VERDICTS ARE SPLIT INTO THREE CLASSES, and the class is part of the      *)
(* claim's name so no reader can mistake one for another:                  *)
(*   PROVED-FLIPPING (falsifiable, verdict differs between the two sides):  *)
(*     DoneUnreachable           baseline HOLDS / fix REFUTED in 2 states.  *)
(*   PROVED-ON-THE-FIX (falsifiable, refutable by a mutant or by the        *)
(*   pre-fix shape; meaningless or vacuous on the baseline):                *)
(*     TerminalOutcomeRecorded   refuted by IPC_MODE = "split".             *)
(*     CapLeadsToTerminal        refuted by a mutant that parks at the cap. *)
(*     StuckReminded             refuted by the same mutant.               *)
(*   DOCUMENTED-REFUTATION (refuted on BOTH sides ON PURPOSE — these say    *)
(*   what the code does NOT guarantee, and a model that "proved" them would *)
(*   be describing a mechanism the code does not have):                     *)
(*     TerminalReportDelivered   `mailTo` can throw (shared/mail.ts:130): a *)
(*                               phase can complete with delivery=failed,  *)
(*                               and the lead still has to be told so.     *)
(*     LeadNotStarved            the lead's valve fires while a teammate is *)
(*                               still working (parent/team.ts:709-711), so *)
(*                               a lead CAN wake to "no report yet". The   *)
(*                               OLD spec hid this by giving its timeout    *)
(*                               edge the inverted guard `tstate \in       *)
(*                               Terminal`; that guard is gone.            *)
(*                                                                          *)
(* Scope: the ONE branch of teammate-worker.ts that produced the incident — *)
(* a teammate that never calls a TOOL, so `budgetSent` never latches and   *)
(* every turn takes the no-tool-call block.                                *)
(*                                                                          *)
(* MODELLING GAPS (declared, not hidden)                                    *)
(*   - A TOOL turn is out of scope: once a tool succeeds the bug cannot     *)
(*     fire. The incident is a teammate that never calls a tool.            *)
(*   - Mailbox file format, IPC framing/ack timing, heartbeat text, prompt  *)
(*     text and the lead's LLM turn are out of scope. What IS modelled from *)
(*     that layer is the one fact the record depends on: outcome + idle     *)
(*     travel as ONE message (IPC_MODE = "atomic") or not ("split").        *)
(*   - `hasContent` is not a guard on the completion exit: an                  *)
(*     OVER-APPROXIMATION, declared. It adds behaviour only, so it can make *)
(*     a REFUTATION easier and a HOLDS harder, never the reverse; the fix   *)
(*     side of `DoneUnreachable` is refuted with it, so the refutation holds *)
(*     for the real code a fortiori.                                        *)
(*                                                                          *)
(* NO TURN BUDGET, BUT A FINITE QUOTIENT. `turns`/`repeats` range over Nat  *)
(* with no turn guard; a bound inside TypeOK would silently delete the      *)
(* counter-example it was meant to find (TLC checks TypeOK on the way).     *)
(* Finiteness comes from VIEW, which quotients exactly the two counters no  *)
(* claim mentions.                                                          *)
(*                                                                          *)
(* Run (classpath and cfg may be absolute; stream the console to a file,    *)
(* never `2>&1`):                                                           *)
(*   java -XX:+UseParallelGC -cp <abs>/tla2tools.jar tlc2.TLC -cleanup \    *)
(*        -config <abs>/<cfg> <abs>/TeammateLiveness.tla                    *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS MaxNudges, MaxEmptyRetries, REMINDER_MODE, IPC_MODE, LeadWaits, TodoOpenAtStart

ASSUME MaxNudges \in Nat /\ MaxNudges >= 1
ASSUME MaxEmptyRetries \in Nat /\ MaxEmptyRetries >= 1

\* "Unbounded": the shipped worker — nothing can ever reach a terminal state.
\* "Bounded"  : the fix — the completion exit runs first, reminders saturate.
ASSUME REMINDER_MODE \in {"Unbounded", "Bounded"}

\* "atomic": `sendTerminalIdle` — outcome, delivery and idle in ONE message.
\* "split" : the pre-fix shape, where the idle status can reach the parent on
\*           its own, so the parent observes a terminal state with nothing
\*           recorded. This is the constant that makes CLAIM 4 falsifiable.
ASSUME IPC_MODE \in {"atomic", "split"}

\* LeadWaits = TRUE : the lead is inside tm_await at the incident start.
ASSUME LeadWaits \in BOOLEAN

\* TodoOpenAtStart = FALSE : the incident's teammate never opened a todo, so the
\*                        empty-turn guard fires first on every text-only turn.
\* TodoOpenAtStart = TRUE  : the teammate DID open a todo, so the completion
\*                        exit is blocked (`hasOpenTodo`) and the open-todo
\*                        branch is the one that runs. The second starvation
\*                        path needs its own starting configuration.
ASSUME TodoOpenAtStart \in BOOLEAN

\* The worker's terminal states ARE the `TeammateTerminalReason` values, so
\* "which ending happened" is a state of the worker, not a label that could
\* disagree with it.
Terminal == {"completed", "blocked", "gave_up"}

\* The parent's record. "none" is the ABSENCE of the fact — a phase that is
\* still working, or a terminal phase whose record never landed. It is a
\* separate value from `failed` on purpose: "we do not know" must never read
\* as "it did not arrive" (src/tools/tm_await.ts:206-209).
OutcomeValues == {"none"} \cup Terminal
DeliveryValues == {"none", "delivered", "failed"}

VARIABLES
  tstate,      \* worker: "work" | "reminded" | Terminal
  outcome,     \* parent record: which ending was reported ("none" = unrecorded)
  delivery,    \* parent record: did the report reach the lead ("none" = unrecorded)
  turns,       \* turns the worker has consumed (Nat, UNBOUNDED; quotiented by VIEW)
  budgetSent,  \* the process-lifetime latch — true once mail_to(eta>0) succeeded
  nudges,      \* budget reminders injected in the CURRENT phase, 0..MaxNudges
  todoOpen,    \* an open todo pins the worker to "work"; the empty-turn guard needs "not empty"
  emptyRetries,\* empty re-prompts used in the CURRENT phase, 0..MaxEmptyRetries
  repeats,     \* stutter count (Nat, unbounded; quotiented by VIEW)
  awaiting,    \* the lead is inside tm_await
  lastTimeout  \* the lead's most recent wake-up was its own valve

Vars == <<tstate, outcome, delivery, turns, budgetSent, nudges, todoOpen,
          emptyRetries, repeats, awaiting, lastTimeout>>

TypeOK ==
  /\ tstate \in {"work", "reminded"} \cup Terminal
  /\ outcome \in OutcomeValues
  /\ delivery \in DeliveryValues
  /\ turns \in Nat
  /\ budgetSent \in BOOLEAN
  /\ nudges \in 0..MaxNudges
  /\ todoOpen \in BOOLEAN
  /\ emptyRetries \in 0..MaxEmptyRetries
  /\ repeats \in Nat
  /\ awaiting \in BOOLEAN
  /\ lastTimeout \in BOOLEAN

\* The incident's starting configuration: a teammate that has never called a
\* tool, so the latch is FALSE and stays FALSE. No phase has ended, so the
\* parent's record holds neither fact.
Init ==
  /\ tstate = "work"
  /\ outcome = "none"
  /\ delivery = "none"
  /\ turns = 0
  /\ budgetSent = FALSE
  /\ nudges = 0
  /\ todoOpen = TodoOpenAtStart
  /\ emptyRetries = 0
  /\ repeats = 0
  /\ awaiting = LeadWaits
  /\ lastTimeout = FALSE

(***************************************************************************)
(* STUTTER — disabled by every config. It exists only to be named in        *)
(* STUTTER, so a run is a maximal graph rather than a truncated one.        *)
(***************************************************************************)
Stutter ==
  /\ FALSE
  /\ UNCHANGED Vars

(***************************************************************************)
(* THE TERMINAL REPORT — one action, three effects.                        *)
(*                                                                          *)
(* This is `markTerminalAndIdle(reason, delivered)` (teammate-worker.ts:204),*)
(* which awaits `sendTerminalIdle(reason, delivery)` (:205) and only then    *)
(* enters idle. Because it is ONE action here, no reachable state can carry  *)
(* a terminal `tstate` with an unrecorded outcome — which is exactly CLAIM 4.*)
(*                                                                          *)
(* `delivery` is NON-DETERMINISTIC on purpose: `ctx.team.mailTo` is a        *)
(* synchronous append that can throw (shared/mail.ts:130) and the worker     *)
(* records the real result (`delivered ? 'delivered' : 'failed'`, :205). A   *)
(* spec that fixed it to "delivered" would prove a guarantee the code does   *)
(* not give — that is CLAIM 5, which is therefore refuted on both sides.     *)
(***************************************************************************)
Terminalize(reason) ==
  /\ tstate \in {"work", "reminded"}
  /\ tstate' = reason
  /\ outcome' = reason
  /\ delivery' \in {"delivered", "failed"}
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, todoOpen, emptyRetries, repeats, awaiting, lastTimeout>>

\* The OTHER half of the comparison: the pre-664b602 shape, where the idle
\* status reaches the parent WITHOUT the record. This is the race the atomic
\* send closed, and the reason CLAIM 4 is a claim about the mechanism and not
\* about the specification.
TerminalStatusOnly(reason) ==
  /\ IPC_MODE = "split"
  /\ tstate \in {"work", "reminded"}
  /\ tstate' = reason
  /\ outcome' = "none"
  /\ delivery' = "none"
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, nudges, todoOpen, emptyRetries, repeats, awaiting, lastTimeout>>

(***************************************************************************)
(* Teammate side — one transition per REAL turn of the no-tool-call block.  *)
(***************************************************************************)

\* The completion exit. Shipped: behind `else if (!budgetSent)`, i.e.
\* unreachable while budgetSent is FALSE. Fixed: before the reminder, ungated.
\* The precondition both versions share is `~todoOpen` (`!ctx.todo.hasOpenTodo()`,
\* :665): an open todo routes the turn to the open-todo branch instead.
FinishFirst ==
  /\ tstate = "work"
  /\ ~todoOpen
  /\ (budgetSent \/ REMINDER_MODE = "Bounded")
  /\ Terminalize("completed")

\* The EMPTY-TURN guard: an assistant turn with neither content nor tool calls
\* is a NON-RESPONSE, not a completion (:621-655). It re-prompts, bounded. No
\* REMINDER_MODE guard: the block is identical on both sides, so it cannot
\* decide a verdict (a shared premise, not a differentiator).
EmptyTurnRetry ==
  /\ tstate = "work"
  /\ ~todoOpen
  /\ emptyRetries < MaxEmptyRetries
  /\ tstate' = "work"
  /\ emptyRetries' = emptyRetries + 1
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, outcome, delivery, nudges, todoOpen, repeats, awaiting, lastTimeout>>

\* The empty-turn guard's GIVE-UP edge (`emptyGiveUp`, :702-712). FIXED-ONLY:
\* the shipped worker re-prompts after exhausting the count and continues; it
\* does not idle. (Measured earlier: with this edge on both sides the baseline
\* also reached a terminal state and the bug under study was never exercised.)
EmptyTurnGivesUp ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "work"
  /\ ~todoOpen
  /\ emptyRetries >= MaxEmptyRetries
  /\ Terminalize("gave_up")

\* The budget reminder on a turn whose budgetSent is FALSE. The FIXED mechanism
\* saturates (`budgetNudges < MAX_BUDGET_NUDGES`, :797); Unbounded has no cap,
\* so the reminder repeats forever. `~todoOpen`: with an open todo the code
\* takes the open-todo branch BEFORE the budget reminder.
BudgetNudge ==
  /\ tstate = "work"
  /\ ~todoOpen
  /\ ~budgetSent
  /\ (REMINDER_MODE = "Unbounded" \/ nudges < MaxNudges)
  /\ tstate' = "reminded"
  /\ nudges' = IF REMINDER_MODE = "Bounded" THEN nudges + 1 ELSE nudges
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, outcome, delivery, todoOpen, repeats, awaiting, lastTimeout>>

\* The next turn: `continue` ends the turn and the next LLM call starts another
\* one, back in "work", where the gate is re-evaluated. Disabled at the cap,
\* which is what makes the bound a bound:
\*   Bounded   — at the cap only the terminal exits remain.
\*   Unbounded — `nudges` never advances, so the guard never closes.
RemindedToWork ==
  /\ tstate = "reminded"
  /\ ~todoOpen
  /\ nudges < MaxNudges
  /\ tstate' = "work"
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, outcome, delivery, nudges, todoOpen, repeats, awaiting, lastTimeout>>

\* The pre-fix stutter: the next turn takes the SAME reminder branch again and
\* lands back on "reminded", so the baseline cycle never reaches a terminal
\* state. Counted so "the same reminder is re-injected" has something to name.
RepeatReminder ==
  /\ REMINDER_MODE = "Unbounded"
  /\ tstate = "reminded"
  /\ ~todoOpen
  /\ ~budgetSent
  /\ tstate' = "reminded"
  /\ repeats' = repeats + 1
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, outcome, delivery, nudges, emptyRetries, todoOpen, awaiting, lastTimeout>>

\* At the cap the turn finishes with a reply, and that phase closed WITHOUT the
\* deliverable — a `blocked` phase, not a completion. Same guard and effect as
\* ForcedIdle: two names for the P2 outcomes "reply" and "forced idle", and the
\* model neither can nor needs to distinguish them.
FinishAtCap ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "reminded"
  /\ ~todoOpen
  /\ nudges >= MaxNudges
  /\ Terminalize("blocked")

ForcedIdle ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "reminded"
  /\ ~todoOpen
  /\ nudges >= MaxNudges
  /\ Terminalize("blocked")

(***************************************************************************)
(* The OPEN-TODO branch (:758-790): a contentful text-only turn while a todo  *)
(* is still open. It cannot complete (`hasOpenTodo` blocks the completion    *)
(* exit), so its only route out of "work" is the no-tool-streak cap.         *)
(***************************************************************************)
OpenTodoNudge ==
  /\ tstate = "work"
  /\ todoOpen
  /\ nudges < MaxNudges
  /\ tstate' = "reminded"
  /\ nudges' = IF REMINDER_MODE = "Bounded" THEN nudges + 1 ELSE nudges
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, outcome, delivery, todoOpen, repeats, awaiting, lastTimeout>>

\* The open-todo sibling of the stutter: the baseline never advances `nudges`,
\* so the same reminder is injected again on the next turn.
OpenTodoRepeat ==
  /\ REMINDER_MODE = "Unbounded"
  /\ tstate = "reminded"
  /\ todoOpen
  /\ tstate' = "reminded"
  /\ repeats' = repeats + 1
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, outcome, delivery, nudges, emptyRetries, todoOpen, awaiting, lastTimeout>>

\* The open-todo continuation edge: BOUNDED ONLY. Unlike RemindedToWork (guarded
\* by the cap in both modes) this edge must simply not exist on the baseline —
\* that is what makes the open-todo cycle unbounded there.
OpenTodoContinue ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "reminded"
  /\ todoOpen
  /\ nudges < MaxNudges
  /\ tstate' = "work"
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, outcome, delivery, nudges, todoOpen, repeats, awaiting, lastTimeout>>

\* At the cap the open-todo turn closes into idle after mailing the lead that
\* the phase is BLOCKED (:758-790). The P2 backstop for the second path.
OpenTodoAtCap ==
  /\ REMINDER_MODE = "Bounded"
  /\ tstate = "reminded"
  /\ todoOpen
  /\ nudges >= MaxNudges
  /\ Terminalize("blocked")

(***************************************************************************)
(* PHASE BOUNDARY — the parent CLEARS the record when the next phase begins. *)
(*                                                                          *)
(* parent/team.ts:318-320: on `status === 'working'` the parent deletes BOTH *)
(* terminalReason and terminalDelivery, because the two describe ONE phase.  *)
(* The worker resumes from idle on new mail (`enterIdleState` -> 'resume',   *)
(* then `continue`, :747-755), and that is this edge. Without it a terminal  *)
(* state is absorbing, every claim about the record is a claim about the     *)
(* first phase only, and a stale `completed` could be read as the outcome of *)
(* a later phase — the exact confusion the clear exists to prevent.          *)
(***************************************************************************)
PhaseResume ==
  /\ tstate \in Terminal
  /\ tstate' = "work"
  /\ outcome' = "none"
  /\ delivery' = "none"
  /\ nudges' = 0
  /\ emptyRetries' = 0
  /\ turns' = turns + 1
  /\ UNCHANGED <<budgetSent, todoOpen, repeats, awaiting, lastTimeout>>

(***************************************************************************)
(* Lead side (tm_await) — a pure observer of the worker.                    *)
(***************************************************************************)
LeadWait ==
  /\ LeadWaits
  /\ ~awaiting
  /\ tstate \notin Terminal
  /\ awaiting' = TRUE
  /\ lastTimeout' = FALSE
  /\ UNCHANGED <<tstate, outcome, delivery, turns, budgetSent, nudges, todoOpen, emptyRetries, repeats>>

\* The lead consumes the terminal report. `outcome`/`delivery` are what make
\* the wake-up meaningful: `enterIdleState` alone stops tm_await on every
\* terminal branch, so a run that reached idle with nothing recorded would wake
\* the lead with nothing to read — which the receipt spells out as
\* "(no delivery recorded)" (src/tools/tm_await.ts:239).
LeadReadsReport ==
  /\ awaiting
  /\ tstate \in Terminal
  /\ outcome /= "none"
  /\ awaiting' = FALSE
  /\ lastTimeout' = FALSE
  /\ UNCHANGED <<tstate, outcome, delivery, turns, budgetSent, nudges, todoOpen, emptyRetries, repeats>>

\* The lead's own valve. THE GUARD IS THE CODE'S GUARD: parent/team.ts:709-711
\* fires the timeout "while a teammate is still working", i.e. NOT in a terminal
\* state. (The previous version of this edge required `tstate \in Terminal` —
\* the inverted condition — which let the spec "prove" the lead cannot be
\* starved by a valve it had rewritten.)
LeadTimesOut ==
  /\ awaiting
  /\ tstate \notin Terminal
  /\ awaiting' = FALSE
  /\ lastTimeout' = TRUE
  /\ UNCHANGED <<tstate, outcome, delivery, turns, budgetSent, nudges, todoOpen, emptyRetries, repeats>>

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
  \/ TerminalStatusOnly("completed")
  \/ TerminalStatusOnly("blocked")
  \/ TerminalStatusOnly("gave_up")
  \/ PhaseResume
  \/ LeadWait
  \/ LeadReadsReport
  \/ LeadTimesOut

\* Every claim below is a SAFETY property, checked as an INVARIANT over a
\* FINITE reachable graph.
Spec == Init /\ [][Next]_Vars

(***************************************************************************)
(* VIEW — what TLC quotients out of state identity.                        *)
(*   quotiented OUT : `turns`, `repeats` — no claim mentions them, and they *)
(*                    grow on every turn, so keeping them makes the graph    *)
(*                    infinite and every run a timeout.                     *)
(*   KEPT           : `tstate`, `outcome`, `delivery`, `nudges`,             *)
(*                    `budgetSent`, `todoOpen`, `emptyRetries`, `awaiting`,  *)
(*                    `lastTimeout`.                                          *)
(* `outcome`/`delivery` MUST be kept: quotienting them out would merge a     *)
(* recorded terminal state with an unrecorded one, and that merge is the     *)
(* only thing CLAIM 4 quantifies over. `nudges` MUST be kept or             *)
(* CapLeadsToTerminal passes without its antecedent ever holding.           *)
(***************************************************************************)
View ==
  <<tstate, outcome, delivery, nudges, budgetSent, todoOpen, emptyRetries, awaiting, lastTimeout>>

(***************************************************************************)
(* CLAIM 1 — THE NON-VACUOUS PAIR. `DoneUnreachable` says: no reachable      *)
(* state of this mechanism is terminal, i.e. the worker never reports ANY    *)
(* ending. The SAME mode-free predicate is HOLDS on the baseline and REFUTED *)
(* on the fix, so the flip is a comparison and not two differently guarded   *)
(* claims.                                                                  *)
(*   oracle (Unbounded): HOLDS  — the run is a work <-> reminded cycle;      *)
(*        `budgetSent` stays FALSE because a tool-less teammate never        *)
(*        latches it. With VIEW the graph is FINITE, so "no error found" is  *)
(*        exhaustive.                                                       *)
(*   fixed (Bounded):    REFUTED — 2 states, through FinishFirst.            *)
(***************************************************************************)
DoneUnreachable ==
  tstate \notin Terminal

(***************************************************************************)
(* CLAIM 2 — the fix's cap obligation: the cap state must EXIST and its exits *)
(* must land in a terminal state. Bounded-guarded, therefore VACUOUS on the   *)
(* baseline (the antecedent is unreachable there) — reported as such.        *)
(*                                                                          *)
(* It does NOT say "the cap state is forbidden": the cap is a LEGAL,         *)
(* necessarily transient state of the fixed mechanism, and forbidding it     *)
(* would make the fix refute itself. ENABLED is evaluated on the PRE-state,  *)
(* so this is a legal TLC INVARIANT.                                        *)
(*                                                                          *)
(* WHAT IT DOES NOT SAY: ENABLED is an existential ("SOME successor is       *)
(* terminal"), so a mutant that parks at the cap keeps it true. The universal *)
(* half is CLAIM 3.                                                         *)
(***************************************************************************)
CapLeadsToTerminal ==
  ( REMINDER_MODE = "Bounded" /\ tstate = "reminded" /\ nudges = MaxNudges )
    => ENABLED (\/ FinishAtCap \/ ForcedIdle \/ OpenTodoAtCap)

(***************************************************************************)
(* CLAIM 3 — NO STUCK CYCLE, the universal half CLAIM 2 cannot give: a       *)
(* worker sitting in "reminded" must ALWAYS have a move that leaves it.      *)
(* Mode-free. On the baseline it HOLDS without information (the cycle is     *)
(* legitimately unbounded there and `nudges` never reaches a cap), so its    *)
(* baseline cell is reported as descriptive, not as evidence.                *)
(***************************************************************************)
StuckReminded ==
  tstate = "reminded" => \/ ENABLED RemindedToWork
                        \/ ENABLED OpenTodoContinue
                        \/ ENABLED FinishAtCap
                        \/ ENABLED ForcedIdle
                        \/ ENABLED OpenTodoAtCap

(***************************************************************************)
(* CLAIM 4 — THE TERMINAL RECORD IS ATOMIC. This replaces the old            *)
(* `TerminalIsNotified` (`terminal => notified`, with every terminal edge     *)
(* hardcoding `notified' = TRUE`), which was a tautology about the            *)
(* specification rather than a property of the mechanism.                    *)
(*                                                                            *)
(* What it says: a terminal state ALWAYS carries BOTH recorded dimensions.    *)
(* They are checked together because the record is what the lead reads, and   *)
(* they answer different questions:                                           *)
(*   - `outcome` ("which ending happened") must never be missing;             *)
(*   - `delivery` must never be missing either. NOTE that `failed` SATISFIES  *)
(*     this claim: "the report did not arrive" is a fact the lead can act on, *)
(*     while `none` is the lead being unable to tell.                         *)
(*                                                                            *)
(* WHY IT IS FALSIFIABLE — the reason IPC_MODE exists:                        *)
(*   atomic : outcome, delivery and idle leave in ONE message, so no          *)
(*            reachable state has a terminal `tstate` with nothing recorded.   *)
(*   split  : the pre-664b602 shape, refuted.                                  *)
(* A claim that the pre-fix shape could not refute would not be describing     *)
(* the fix.                                                                   *)
(***************************************************************************)
TerminalOutcomeRecorded ==
  tstate \in Terminal => (outcome /= "none" /\ delivery /= "none")

(***************************************************************************)
(* CLAIM 5 — DOCUMENTED REFUTATION: what the code does NOT guarantee.         *)
(* `mailTo` is a synchronous append that can throw (shared/mail.ts:130); the   *)
(* worker records the real result and enters idle either way. So this claim    *)
(* is REFUTED on BOTH sides BY CONSTRUCTION — a spec that "proved" it would    *)
(* be describing a mechanism the code does not have.                           *)
(* Its value is the refutation itself: `delivery = failed` is reachable, and   *)
(* the lead's four-tier receipt (src/tools/tm_await.ts:210-221) is what makes  *)
(* that visible as "FAILED to reach you" instead of silently reading as a      *)
(* delivered result.                                                          *)
(***************************************************************************)
TerminalReportDelivered ==
  tstate \in Terminal => delivery = "delivered"

(***************************************************************************)
(* CLAIM 6 — DOCUMENTED REFUTATION: the lead's valve fires while a teammate   *)
(* is STILL WORKING (parent/team.ts:709-711), so a lead can wake to "no        *)
(* report yet" and must go back to waiting. This is the incident's symptom,    *)
(* and the claim that says the opposite is false about the code.              *)
(*                                                                            *)
(* History that matters for reading this: the OLD spec gave its timeout edge   *)
(* the inverted guard `tstate \in Terminal` and then "proved"                  *)
(* `LeadNotStarved == lastTimeout => tstate \in Terminal`. That verdict was    *)
(* a statement about a valve the code does not have. The guard below is the    *)
(* code's own, and the same predicate is now refuted in 2 states from Init.    *)
(*                                                                            *)
(* WHAT THIS DOES NOT SAY: that the fix fails to help. The fix's mitigation is *)
(* CLAIM 1's flip — the worker now always reports, so the valve is no longer  *)
(* the only way the lead learns anything. It remains a real limit of the       *)
(* mechanism, not a defect this spec can prove away.                          *)
(***************************************************************************)
LeadNeverWakesEarly ==
  lastTimeout => tstate \in Terminal

=============================================================================
