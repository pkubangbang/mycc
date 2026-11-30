# QuestionDock — BEFORE evidence & AFTER prototypes (consensus package)

Live observation of a real blocking teammate question, scratch instance
session e797e7a, mycc 0.11.13, `--serve 8237`. Captures in
`%TEMP%\mycc-before-observe\shots\` (copies staged in `.mycc/longtext/`).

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

**THE QUEUE IS THE ONLY WRITER OF THE SCREEN.** `pendingQuestions`
(team.ts:57-63) is the single source of truth. Spinner notification, prompt
question card, dock, and answer dialog are
read-only projections. One `resolveQuestion(id, answer)`. COLLECT drains
whatever remains unanswered.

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
is answered). The prompt area shows a **special footer line** telling the
user they are answering the question, not composing a query:

```
BEFORE:  agent >> _                                   ← no trace of the question
AFTER:
┌──────────────────────────────────────────────┐
│ (asker) Should the scratch task target       │
│ sqlite or postgres?                          │  ← question card at the prompt
└──────────────────────────────────────────────┘
agent >> _                                        ← typing here answers the question
──────────────────────────────────────────────────
 ⚠ answering @asker's question — ENTER submits the answer, not a query
──────────────────────────────────────────────────
   ↑ special footer line: replaces the normal send semantics while a
     question is pending; reverts to the normal prompt footer once the
     queue is empty
```

Rules:
1. One question at a time at the prompt; answering it pops the next from
   the queue (until empty, then the normal prompt returns).
2. The footer line rides the LineEditor's own re-render — never prints over
   the prompt (immune to the agent-io.ts:459-460 swallow).
3. ENTER submits the answer to `resolveQuestion(id, answer)` and resumes the
   interrupted run (drain consumes the pre-answered entry without
   re-blocking); the queue count in the spinner notification drops
   accordingly if the run is still going.
4. Suppressed under `isPlainOutput()` like the rest of the spinner.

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
│ ⚠ 1 question waiting                         │ ← DOCK LINE: pinned above composer
│  asker: "Should the scratch task target       │    shows the FIRST question's
│  sqlite or postgres?"          [show next ›] │    brief in the largest area;
│                              (1/1)           │    "show next" cycles through
├──────────────────────────────────────────────┤│    the queue (wraps to first)
│ [ chat input…                        ] [send]│ ← composer UNLOCKED
```

**Click the dock line → answer dialog (both widths):**

```
┌──────────────────── question (1/1) ────────────────────┐
│ (asker) Should the scratch task target                 │
│ sqlite or postgres?                                    │
│ [ answer…                              ]  [show next ›]│
│                              [ cancel ]  [ submit ]   │
└───────────────────────────────────────────────────────┘
```

The dialog is the answer surface; submitting calls `resolveQuestion(id, answer)`.
The dock line itself stays a one-line summary — the largest area is the
first question's brief, not the composer.

**375px AFTER** — dock collapses to one compact bar; tapping it opens the
same answer dialog:

```
│ ⚠ 1 question — tap to answer          ›   │
├────────────────────────────────────────────┤
│ [ chat input…                        ] [send]│
```

Key changes vs BEFORE:
1. **One card, not two** — the yellow notification card and the blue reply
   card merge into the single dock; the log keeps one plain row.
2. **Dock line = first question's brief + "show next" switcher + counter** —
   the user sees the head of the queue at a glance and can cycle through all
   pending questions; every question stays reachable until answered. The
   principle: **all questions are eventually answered** — the dock does not
   disappear while the queue is non-empty, and COLLECT drains whatever
   remains.
3. **Click/tap → answer dialog** — the dock line is clickable at any width;
   the dialog carries the answer box (submit/cancel, plus show-next to
   switch which question the answer targets). This replaces the old blue
   inline reply card.
4. **Composer stays enabled** — the main chat input is never hijacked for
   answers (answers go through the dialog); no more "input will not be
   submitted" warning bar.

### 3.3 Journaling

Question rows ride the existing DisplayNote path (tool: `question`); answers
journal as existing `'user'` records via `setUserJournalProvider`. **Zero new
record kinds.** Pending queue state (both questions and asks) is restored from
the server-owned revisioned `/history` snapshot and replayed to each new
WebSocket client; the transcript remains the durable source for chat rows.

### 3.4 Ruling — 「只在terminal阻塞的事件」 (terminal-blocking events)

The webui "no follow-up cards, banner-only" principle and the 双端保持行为相近
(dual-end behavioral similarity) principle seemed irreconcilable: either the
webui showed a blocking card (violating banner-only) or it did not (the webui
user could miss an ask). The resolution is a reframe, not a trade-off:

**Capability-Parity Invariant** — every pending user-input event is visible
and answerable at any moment on BOTH ends, each through its native idiom:
the terminal blocks on it (the `ask()` card, unchanged), the webui carries
it in the persistent dock (answerable any time, never blocking the chat
window). Parity is of CAPABILITY, not of chrome. Banner-only webui is the
invariant's consequence, not a compromise against it.

Implemented (branch `question-dock`, commit `3833755`):

1. **Two entry kinds in one interaction center** (`src/loop/question-center.ts`):
   `question` (teammate-raised, IPC-routed) and `ask` (lead-side: bash-judge
   confirmations, git_commit, plan_on/off, DOSQ, hand_over, Retry…) backed
   by a **deferred promise** — judgeBash/core.question interfaces unchanged.
2. **`ask()` transport selection** (agent-io.ts): with a browser attached
   (`hasWebClient()`), asks register in the center and the webui renders
   them in the dock; without one (headless serve), they use the terminal
   LineEditor rather than an unanswered WebSocket card. `prompt.ts` Stage B
   forces the terminal transport once selected, avoiding a browser-connect
   race and the post-停止 duplicate card.
3. **Shared id namespace** — asks and questions resolve through the SAME
   `question-answer` frame (no new WS frame types); answers journal as
   `[answer to <asker>] …` records.
4. **flush-on-consumer-loss** — the last browser disconnect, explicit
   interrupt, /clear cancellation, or serve shutdown settles pending asks
   with their `onEsc` default (the exact `waitForCardResponse`-null
   semantics; no stranded deferred promises). A WebUI restart preserves asks
   and replays the current snapshot to the reconnecting browser.
5. **Retry card exception** — the serve-mode Retry confirm
   (web-input-provider.ts `promptRetry`) keeps its inline card + composer
   lock: it is a transport-level recovery affordance, not an agent ask.

Accepted cost: the webui loses the forced-answer nudge (an ask can sit in
the dock while the user types other input). Mitigation: dock persistence +
the spinner Stage-A badge + flush-on-consumer-loss.

## 4. Phase scope

- **Phase 1 (recommended)**: full question-presence surface — spinner
  notification + ESC-to-question + prompt question card with the special
  answer footer (terminal), and the sticky dock with first-question brief,
  "show next" switcher, and click-to-answer dialog (webui, both widths).
  Both surfaces answer early: terminal via the prompt footer, webui via the
  dialog (`question-answer` frame → `resolveQuestion(id, answer)`, mirroring
  `card-response` at serve-ws-handler.ts:149); COLLECT consumes pre-answered
  entries without re-blocking. Touches ~5-6 files
  (question-center.ts, chat-helpers.ts, prompt/prompt-line, serve-hub.ts,
  serve-ws-handler.ts, src/web ChatState + App.vue).
- **Phase 2 (additive)**: polish — dock counter/queue-list richness and
  dialog ergonomics (options, multi-line answers). Pending questions and asks
  are restored through revisioned /history and WebSocket snapshots; no
  transcript record kind is added, and the queue remains the single source
  of truth.

## 5. Acceptance test (Phase 1 gate)

Diff the implementation against §3 side by side with the BEFORE captures:
- spinner notification visible during run, naming the asker, the queue
  count, and the ESC shortcut; suppressed under `isPlainOutput()`,
- ESC at the spinner lands on the question card at the prompt; answering
  via the footer calls `resolveQuestion(id, answer)` and RESUMES the
  interrupted run; the drain at COLLECT does not re-block on pre-answered
  entries,
- prompt shows the special answer footer (ENTER = answer, not query), one
  question at a time; footer reverts to normal when the queue empties,
- dock line present and sticky during run at 375px AND 1280px: shows the
  FIRST question's brief as the largest element, "show next" cycles with
  a counter, dock does not disappear while the queue is non-empty,
- clicking/tapping the dock line opens the answer dialog at both widths;
  submitting answers the currently-shown question and updates the dock,
- composer stays unlocked at all times; no duplicate notification/reply
  cards — exactly one question card surface (dock) plus one plain log row,
- question and answer journaled via existing note/user records (no new
  record kinds); state correct after webui reconnect (`/history` replay
  includes the question snapshot).
