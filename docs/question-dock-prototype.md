# QuestionDock — BEFORE evidence & AFTER prototypes (consensus package)

Live observation of a real blocking teammate question, scratch instance
session e797e7a, mycc 0.11.13, `--serve 8237`. Captures in
`%TEMP%\mycc-before-observe\shots\` (copies staged in `.mycc/longtext/`).

> **状态：§3.2 的设计已实施。** `src/web/src/components/QuestionDock.vue` 由
> `ChatInput.vue` 导入并挂载为 `:questions="state.questionQueue"`；待答问题队列
> 已迁出 `TeamManager`，由 `src/loop/question-center.ts` 持有。§1 的 BEFORE 观察
> 保留为对照证据。

---

## 1. BEFORE — what actually happens today (observed)

### 1.1 Terminal (capture: `terminal-before.txt`)

The warn line IS printed once, then immediately flushed away by the result card:

```
[15:33:09] [question] Should the scratch task target sqlite or postgres?
asker has a question waiting (will be asked when current task finishes)

.============= 15:33:12 =============.
Notes summaries:            ← result card prints AFTER the warn line
- **notes-a.txt**: ...      ← and scrolls the question out of view
- **notes-b.txt**: ...
```

At the prompt, no trace remains: the question is invisible until COLLECT.
Verified root cause: `brief()` is swallowed while a LineEditor is active
(agent-io.ts:459-460); the spinner rebuilds its own line every 80ms.

### 1.2 Webui, invisible window (capture: `webui-1280-invisible-window.png`)

Question is enqueued mid-run. Observation: the `[question]` row + yellow
notification card DO appear in the log — but only as transient log rows; the
bottom composer switches to a locked state ("请在卡片上回复…"), so mid-run
input is refused and the log keeps scrolling. There is **no sticky surface**
that says "1 question is waiting" — once new rows arrive, the question row
scrolls up like any other log line.

### 1.3 Webui, COLLECT blocking card (captures: `webui-{1280,375}-collect-card.png`)

At COLLECT the question finally surfaces — as a blue inline card mid-log:

- **1280px**: card occupies ~29% width, sits mid-scroll; the notification card
  ("will be asked when current task finishes") is a *separate* yellow card
  ABOVE it — two visuals for one fact. Composer is locked with the warning
  bar "① 请在上方卡片上回复，当前输入不会被提交".
- **375px**: card text wraps tightly (~230px usable width); the
  scroll-down button overlaps the log card; long text is dense; the
  notification card + reply card + locked composer + warning bar stack
  into a cramped column. Two cards for one question again.

**Verdict:** the complaint is confirmed — the question is *log-ephemeral*
until COLLECT, and when it surfaces it renders twice and locks the composer.

---

## 2. Design invariant

**THE QUEUE IS THE ONLY WRITER OF THE SCREEN.** The pending-question queue owned
by `QuestionCenter` (`src/loop/question-center.ts`) is the single source of
truth. Spinner notification, prompt question card, dock, and answer dialog are
read-only projections. One `center.resolve(id, answer)`. Its snapshot is the
teammate-question queue only; lead-side asks never enter it (§3.4), so a
surface never keeps a second copy and never has to filter one out.

`handlePendingQuestions()` at COLLECT drains only **pre-answered** entries
(`takePreAnswer`); an unanswered question stays queued and is answered from its
own surface. Draining it here would be the BEFORE defect — a blocking card in
the transcript instead of the dock.

## 3. AFTER prototypes (annotated on the observed BEFORE states)

### 3.1 Terminal — notification at the spinner, question card at the PROMPT

Two stages, connected by ESC:

**Stage A — mid-run notification (rides the spinner frame):**

```
BEFORE:  ⠧ Thinking...                              ← question invisible
AFTER:   ⠧ Thinking... ⚠ 1 question from @asker     ← notification, rebuilt every 80ms,
                                                     never flushed away
```

Combined with the existing one-shot warn line (kept, unchanged), the
notification tells the user a question is waiting — and that pressing
**ESC** jumps directly to it, interrupting the run:

```
⠧ Thinking... ⚠ 1 question from @asker — press ESC to answer now
```

Pressing ESC at the spinner → the run is interrupted (existing neglected-mode
mechanics) and the question card is shown immediately at the prompt stage.

**Stage B — question card at the PROMPT (one at a time):**

At the prompt, if questions are pending, the FIRST pending question is
rendered as the question card (one at a time — the next one only after this
is answered). The question text IS the LineEditor prompt
(`agentIO.ask(query, { useAsPrompt: true, questionId })`), so the editor itself
says what is being answered:

```
BEFORE:  agent >> _                                   ← no trace of the question
AFTER:   ┌──────────────────────────────────────────────┐
         │ question from @asker (1 of N)                │
         │ Should the scratch task target               │  ← question card at the prompt
         │ sqlite or postgres?                          │
         └──────────────────────────────────────────────┘
         Should the scratch task target sqlite or postgres? >> _   ← typing here is the answer
```

Rules:
1. One question at a time at the prompt; answering it pops the next from
   the queue (until empty, then the normal prompt returns).
2. ESC at the card leaves the question queued and returns to the normal
   prompt (`onEsc: ''`), so it can be answered later.
3. ENTER submits the answer via `center.resolve(id, answer)` and resumes the
   interrupted run (the drain consumes the pre-answered entry without
   re-blocking); the queue count in the spinner notification drops
   accordingly if the run is still going.
4. Suppressed under `isPlainOutput()` like the rest of the spinner.
5. A webui client attached SUPPRESSES this card entirely — the dock is the
   surface then, and showing both produced a duplicate answer flow after 停止.

### 3.2 Webui — sticky QuestionDock replaces both transient cards

> **Design note — why not a TodoCard-style history projection?** The dock's
> CONTENT could be projected from the journal's `question` rows (like
> TodoCard/TeammateCard render append-only facts), but the question's truth
> is a CONSUMABLE queue, not an append-only log: history has no "still
> pending" marker, so answered-vs-pending would be client-side guessing that
> breaks on repeats, partial answers, and reload ordering. The functional
> minimum the backend must own is (a) the `question-answer` frame (answers
> route to child IPC — there is no other entry point) and (b) one
> authoritative "what is still queued" signal. `question-state` is that
> signal delivered under the SAME revisioned-snapshot protocol as
> steer-state (shared adoption rule, stale-snapshot protection) — an
> alternative would be carrying `questionBuffer` only inside /history, at
> the cost of structural answered/pending guarantees. Recorded 2026-11-30
> after the user challenged the frame as backend overreach.

**1280px AFTER** (new `question-state` frame, revision-gated, adopted like
`steer-state`):

```
│ chat log…                                    │
│ [15:33:09] [question] Should the scratch…     │ ← normal log row (kept)
├──────────────────────────────────────────────┤
│ ⚠ 2 question @asker Should the scratch task…  1/2 › │ ← DOCK LINE (one row)
├──────────────────────────────────────────────┤    count badge + kind + asker +
│ [ chat input…                        ] [send]│ ← composer UNLOCKED + one-line brief +
│                                              │    counter + next switcher
```

The dock line is a FIXED-HEIGHT single row (30px). The brief is the only
elastic part and is truncated by CSS (`text-overflow: ellipsis`), so the
queue's length never changes the dock's footprint.

**Click the dock line → answer dialog:**

```
┌──────────────────── question (1/2) ────────────────────┐
│ ⚠ question   asker                                     │
│ Should the scratch task target sqlite or postgres?     │
│ [ 回答…                                              ] │
│  [ ‹ ] [ next › ]        [ cancel ] [ submit ]         │
└────────────────────────────────────────────────────────┘
```

The dialog is the answer surface; submitting calls
`chatApi.sendQuestionAnswer(id, answer)` → the `question-answer` frame →
`center.resolve(id, answer)`. The dock line itself stays a one-line summary.

**375px** — the SAME line and the SAME dialog; only the elastic brief shrinks
(the CSS truncation absorbs the narrower width). There is no separate
mobile variant.

Key changes vs BEFORE:
1. **One card, not two** — the yellow notification card and the blue reply
   card merge into the single dock; the log keeps one plain row.
2. **Dock line = head of the queue + "next" switcher + counter** — the user
   sees the head of the queue at a glance and can cycle through all pending
   questions; every question stays reachable until answered. The
   principle: **all questions are eventually answered** — the dock does not
   disappear while the queue is non-empty.
3. **Click/tap → answer dialog** — the dock line is clickable at any width;
   the dialog carries the answer box (submit/cancel, plus next to switch
   which question the answer targets). This replaces the old blue inline
   reply card.
4. **Composer stays enabled** — the main chat input is never hijacked for
   answers (answers go through the dialog); no more "input will not be
   submitted" warning bar.
5. **Selection is tracked by entry ID, not index** — an index points at a
   different entry once the queue shrinks, which would submit an answer to the
   wrong question.
6. **The dialog closes itself when the queue empties** (the answered entry
   leaves the server snapshot), and a draft typed for one entry survives
   cycling to another.

### 3.3 Journaling

Question rows ride the existing DisplayNote path (tool: `question`); answers
journal as existing `'user'` records via `hub.journalUserSubmission(...)`
(`serve-ws-handler.ts`, the `question-answer` frame). **Zero new record kinds.**
Pending queue state (teammate questions and the outstanding ask card) is
restored from the server-owned revisioned `/history` snapshot and replayed to
each new WebSocket client; the transcript remains the durable source for chat
rows.

### 3.4 Ruling — 「只在terminal阻塞的事件」 (terminal-blocking events)

The webui "no follow-up cards, banner-only" principle and the 双端保持行为相近
(dual-end behavioral similarity) principle seemed irreconcilable: either the
webui showed a blocking card (violating banner-only) or it did not (the webui
user could miss an ask). The resolution is a **split by OWNER**, not a
trade-off:

**Teammate questions go to the dock; lead-side asks never do.**

- A **teammate question** blocks the CHILD, not the lead — the lead keeps
  working and the user may answer whenever they choose. It is a queued,
  browsable item, so it rides the dock (visible at any moment, never blocking
  the composer). Its native terminal idiom is the PROMPT question card.
- A **lead-side ask** (`bash-judge`, `git_commit`, `plan_on/off`, DOSQ,
  `hand_over`, external-path grants…, raised by `core.question()` /
  `agentIO.ask()`) blocks the LEAD's own control flow. It is not a queue the
  user browses: it is either BLOCKING or INVALIDATED. `core.question()` settles
  it immediately in auto mode (`source: 'auto'`); otherwise it must be answered
  before the loop can continue. Putting it in a browsable dock invites the user
  to page past the one thing the agent is stopped on — a stranded agent and a
  misleading "N pending" badge.

Rules that follow:

1. `QuestionCenter` holds teammate questions only (`questions`). It has no ask
   queue, no ask resolvers, and no `flushAsks()`.
2. `ask()` has TWO transports and no third: with a browser attached it shows
   the webui BLOCKING card (composer locked, like `promptRetry`); without one
   it uses the terminal LineEditor. A browser-connect race is resolved by
   `prompt.ts` Stage B pinning the terminal transport once selected.
3. `question-answer` remains the single answer frame for both kinds — the
   blocking card and the dock both answer by id, so no new frame type is
   needed and the server routes by id alone.
4. flush-on-consumer-loss — the last browser disconnect, explicit interrupt,
   /clear cancellation, or serve shutdown settles a pending blocking card with
   its `onEsc` default (the `waitForCardResponse`-null semantics), so no
   stranded promises. A WebUI restart replays the outstanding card to the
   reconnecting browser.
5. The Retry confirm (`web-input-provider.ts` `promptRetry`) is the same shape
   as every other lead-side ask: inline card + composer lock.

Accepted cost: the webui loses the "answer an ask at any moment" affordance.
It is replaced by an explicit lock — the user always knows the agent is
stopped and what it is stopped on.

## 4. Phase scope

**Implemented** (this is the current state, not a proposal):

- Terminal: spinner notification (§3.1 Stage A) + question card at PROMPT
  (§3.1 Stage B). Files: `src/engine/chat-helpers.ts` (spinner badge),
  `src/loop/states/prompt.ts` (Stage B card), `src/loop/agent-io.ts`
  (`ask({ useAsPrompt, questionId })`, `resolveQuestionPrompt`).
- Webui: sticky one-line dock + "next" switcher + click-to-answer dialog
  (§3.2). Files: `src/web/src/components/QuestionDock.vue` (mounted from
  `ChatInput.vue`), `src/web/src/components/common/ModalShell.vue`,
  `src/serve/serve-ws-handler.ts` (`question-answer` frame),
  `src/web/src/stores/chat-store.ts` (`questionQueue`).
- Shared queue: `src/loop/question-center.ts`.

**Out of the dock by design (§3.4):** lead-side asks (`agentIO.ask()` /
`core.question()`). They use the terminal LineEditor or the webui blocking
card; the dock projects the teammate-question queue only.

**Not implemented / deliberately out of scope:** the Stage-B "special footer
whisper" (a `⚠ answering …` line under the editor). The question text is the
editor prompt instead, which states the same fact without a second surface
that could drift from the LineEditor's own re-render. Treat it as an optional
polish item, not a contract.

## 5. Acceptance test (Phase 1 gate)

Diff the implementation against §3 side by side with the BEFORE captures:
- spinner notification visible during run, naming the asker, the queue
  count, and the ESC shortcut; suppressed under `isPlainOutput()`,
- ESC at the spinner lands on the question card at the prompt; answering it
  calls `center.resolve(id, answer)` and RESUMES the interrupted run; the
  drain at COLLECT does not re-block on pre-answered entries,
- prompt shows the question as the editor's own prompt text (`useAsPrompt`),
  one question at a time; the normal prompt returns when the queue empties,
  and the card is suppressed entirely while a webui client is attached,
- dock line present and sticky during run at 375px AND 1280px: ONE row, whose
  height does not grow with the queue, showing the head entry's brief
  (CSS-truncated), a counter, and a next switcher that cycles with wraparound;
  the dock does not disappear while the queue is non-empty,
- clicking/tapping the dock line opens the answer dialog at both widths;
  submitting answers the currently-shown entry (selected by ID, not index) and
  updates the dock; the dialog closes itself once the queue empties,
- composer stays unlocked at all times; no duplicate notification/reply
  cards — exactly one question surface (dock) plus one plain log row,
- question and answer journaled via existing note/user records (no new
  record kinds); state correct after webui reconnect (`/history` replay
  includes the question snapshot).
