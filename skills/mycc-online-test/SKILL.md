---
name: mycc-online-test
description: >
  Use when a mycc change must be verified against a RUNNING instance rather than
  only by unit tests — especially the WebUI (`src/web/`) or any prompt/card that
  only appears while the agent is blocked waiting for a human. Covers two
  concrete recipes: the WebUI recipe (`bg_create` a `mycc --serve <port>`
  instance, drive it with the `agent-browser` CLI) and the CLI recipe (`tmux
  new-session`, run `mycc` in the foreground, `send-keys` the answers). Also
  records the traps that cost the most time: `--auto` settles every question
  with its `onEsc` default so a permission card never renders (use a NON-auto
  instance); `mycc` runs the workspace source directly with no build step and
  the global command is a Junction to the checkout; `agent-browser fill` does
  not reach a Vue textarea (use `click` + `keyboard inserttext`); `tmux
  send-keys ... Enter` needs ~1s of typing-then-send separation. Use for "test
  it live", "check it in the browser", "does the card render", "verify the
  prompt", "run it end to end". Also owns the EVIDENCE contract for proving a
  UI change to a human: a full-page screenshot is routinely rejected as proof —
  the accepted minimum is an a11y `snapshot` (structure) + per-property
  computed-style/geometry measurements (numbers) + an element-cropped screenshot
  (visual), reported as a "code change <-> measured value" table, with injected
  state declared as injected. Use for "test it live", "check it in the browser",
  "does the card render", "verify the prompt", "prove the change is live".
keywords: [live, online, test, verify, webui, serve, agent-browser, tmux, psmux, send-keys, card, prompt, ask, permission, pathscope, e2e, smoke, screenshot, port, junction, auto, onesc, snapshot, a11y, measurement, computed-style, geometry, hover, proof, evidence, inject, reload, replay, running]
---

# Verifying a mycc change on a live instance

Unit tests prove types and pure logic. They never prove that a **card
renders**, that a **prompt appears**, or that a **click reaches the server**.
Those need a running instance. There are exactly two recipes.

## Which recipe

| Change lives in | Recipe | Why |
|---|---|---|
| `src/web/**` (Vue, cards, layout) | **WebUI** | needs a browser to render |
| prompts / LineEditor / terminal output | **CLI** | needs a real TTY |
| both | run both | each surface has its own failure modes |

---

## Recipe 1 — WebUI: `bg_create` a serve instance + `agent-browser`

### 1. Start the instance (background, never foreground)

```
bg_create(command="mycc --serve 3204", intent="RUN SYSTEM TO start a mycc instance serving the WebUI")
```

- `mycc` needs **no build step**: the global command is a Junction
  (`C:\Users\admin\AppData\Roaming\npm\node_modules\@pkubangbang\mycc`) pointing
  at the checkout, so a fresh instance runs the code you just edited. Do not go
  looking for a stale bundle.
- **Never** run the server through the `bash` tool — it always hits the tool
  timeout. `bg_create` only.
- **Do not pass `--auto`** when the thing you test is a question/card:
  `Core.question()` answers immediately with `onEsc` in auto mode
  (`core.ts` auto branch), so the card is never broadcast and you see the
  default answer instead of a widget. Auto mode is still the right choice for
  testing what auto mode *does* (e.g. "auto must deny").
- Pick a unique port per attempt; a dead instance often keeps its port for a
  moment after `bg_remove`.

### 2. Confirm it is listening, then open

```
bash(command="Start-Sleep -Seconds 9; (Invoke-WebRequest -Uri \"http://127.0.0.1:3204/\" -UseBasicParsing -TimeoutSec 10).StatusCode")
bash(command="agent-browser --session perm open \"http://localhost:3204/\"")
```

`open` frequently exits 1 with *"Operation timed out"* on these pages and has
**still navigated**. Verify with `get url` before re-opening — re-opening races
the daemon and spawns a second window.

### 3. Type into the composer — `fill` does NOT work

```
bash(command="agent-browser --session perm snapshot -i")          # find the textbox ref
bash(command="agent-browser --session perm click '@e5'")           # focus it
bash(command="agent-browser --session perm keyboard inserttext \"read the file D:/tmp/x.txt\"")
bash(command="agent-browser --session perm press Enter")
```

`fill @eN` reports `✓ Done` and leaves the textarea **empty** (verified by
reading its `.value`). The composer is a Vue-controlled textarea; only real key
events update its model. Always read the value back if a submit does nothing.

### 4. Read the result

- `snapshot` (full tree) shows card text and button labels; `snapshot -i` shows
  only interactive refs.
- For DOM/props that the a11y tree hides, use `eval -b <base64>` — never inline
  JS through PowerShell quotes:

```
$js = 'Array.from(document.querySelectorAll(".path-chip")).map(c=>c.textContent.trim())'
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($js))
agent-browser --session perm eval -b $b64
```

- A rendered-but-empty component is a real defect, not a test artifact: an empty
  `.path-chips` with 0 children means the payload never arrived. Probe the
  component's props to see which layer dropped it:

```
(()=>{const el=document.querySelector(".card-bubble");
      const card=el.__vueParentComponent.props.card;
      return JSON.stringify({keys:Object.keys(card),kind:card.kind})})()
```

### 5. Clean up

`agent-browser --session perm close`, then `bg_remove(pid)`.

---

## Proving a UI change to a human — the evidence contract

A **full-page screenshot is not proof**. Two live sessions were rejected for
exactly that: a whole-page shot shows the card is visible but not *what changed*,
and a vision description cannot say "this CSS rule took effect".

The accepted minimum is a **three-part kit**, reported together:

| Part | Command | Proves |
|---|---|---|
| structure | `agent-browser --session X snapshot -i -s "<selector>"` | the element tree the user sees (e.g. one path string is really 5 `button` chips + `DENY`) |
| numbers | `eval -b <base64>` reading `getBoundingClientRect()` + `getComputedStyle()` per element | the exact property values the CSS produced |
| visual | `agent-browser --session X screenshot "<selector>" <path>` | the rendered look, cropped to the changed element |

Report it as a **"code change ↔ measured value" table**, one row per change,
with the recomputable number on the right. A bare number proves nothing
visible; a bare picture proves nothing specific.

Worked example (WebUI path-scope card):

```
gap: "6px 0px"
adjacent chips: prev.right === next.left            (difference 0.00px)
denyMarginLeft: "auto"  →  rowRight === denyRight   (difference 0.00px)
denyHasDefaultClass: false
resting state: .path-preview absent
after hover:   preview text "…" , activeChain: "111000"
screenshot selected element: .card-bubble:has(.path-chips) 444×109
```

Rules:

- **Measure the resting state BEFORE the hover state**, then measure again after
  `hover`. Measuring only once cannot distinguish "always rendered" from
  "rendered on hover".
- `--annotate` only numbers interactive elements; it can never mark "this CSS
  changed" — a style change therefore always needs measurements, not annotation.
- Prefer `screenshot <selector> <path>` over a full-page shot and explanation.
- Copy the file into a served directory (`<workdir>/.mycc/public/`, e.g.
  `http://localhost:<port>/proof.png`) — screenshots land in
  `~/.agent-browser/tmp/screenshots/`, which `read_picture` refuses.

### When the live state cannot produce the widget — declare the injection

In `--auto` mode an ask-type card is settled at intake and never broadcasts, so
`cards: 0` on a page proves nothing about the card. If a non-auto instance is
unavailable, inject a card whose fields match the real wire type
(`window.__myccDebug.inject(<AskWire payload>)`) so the real component renders.
That is acceptable evidence **only when the report says so**: it proves the
render/style/interaction layer, NOT the backend broadcast path — cite a prior
end-to-end observation on a non-auto instance as the other half.

## Recipe 2 — CLI: `tmux` + `send-keys`

```
bash(command="tmux new-session -d -s cli2 -x 220 -y 50")
bash(command="tmux send-keys -t cli2 \"mycc\" Enter")
bash(command="Start-Sleep -Seconds 14; tmux capture-pane -t cli2 -p | Select-Object -Last 5")
```

Wait for the `agent >>` prompt, then type the request:

```
tmux send-keys -t cli2 -l "read the file D:/tmp/x.txt"
Start-Sleep -Seconds 1
tmux send-keys -t cli2 Enter
```

**The 1-second gap is mandatory.** `send-keys` with the text and `Enter` in one
call (or back-to-back) only echoes the text: the editor is distinguishing typed
input from a multi-line paste and swallows the return. Read the pane with
`capture-pane -t cli2 -p` (add `| Select-Object -Last N`).

Answer prompts the same way — `send-keys -l "y"`, sleep 1, `send-keys Enter` —
and assert on what the tool reports back, not on the fact that the key arrived.

---

## What to assert (the part that actually proves the feature)

For a permission ask, all four answers need a distinct live observation:

| Answer | Expected |
|---|---|
| `y` | the tool runs and returns the file's content |
| `yy` | the tool runs for a path inside the folder |
| `n` | the tool aborts with `Access denied by user` |
| typed path | allowed when it contains the request, refused otherwise |

In the WebUI also assert the **hover chain**: hovering a chip must highlight it
and every ancestor and preview the path that click would grant. A chip whose
text renders but whose click grants a different prefix is the exact defect that
survives every unit test — assert the answer text that reaches the server, not
just the label on screen.

## Recipe 3 — WebUI multi-turn + reload parity (history adoption)

Unit tests cannot import `main.ts` (Vue bootstrap: DOM/WebSocket/IndexedDB), so a
green suite says nothing about what the browser renders after a reload. Use this
when the change touches history adoption, message dispatch, the collapse window
or the chatlog cache.

1. Start a throwaway instance OUTSIDE the repo so its `.mycc/` never pollutes the
   project: `cd /tmp/mycc-smoke && mycc --serve 8000`, then wait for the
   `🌐 Web UI started` banner and check
   `curl -s -o /dev/null -w '%{http_code}' http://localhost:8000/config` → 200.
2. Drive a MULTI-TURN conversation whose turns are distinguishable (a number
   guessing game is ideal: every assistant reply carries a unique number).
   Re-snapshot after every send — the composer ref changes.
3. Assert on the DOM, never on a screenshot:
   `agent-browser --session smoke --json eval "Array.from(document.querySelectorAll('.bubble')).map(e => e.innerText.trim().replace(/\s+/g,' ').slice(0,30)).join(' || ')"`
   `--json eval` needs an EXPRESSION (an IIFE returning a value); a bare
   `() => …` returns `{}`.
4. Reload (`agent-browser reload`) to force `fetchHistory` →
   `adoptHistorySnapshot`, re-run the eval, and compare against the server body:
   `curl -s http://localhost:8000/history | python3 -c "import json,sys; d=json.load(sys.stdin); print(len(d['messages']), [m.get('seq') for m in d['messages']])"`
   The body carries MORE rows than the DOM (state frames are filtered); the chat
   rows must match one-for-one, in order, with no duplicates.
5. Teardown: `ss -ltnp | grep :8000` first — the first `kill` hits the launcher,
   not the `node …/bin/mycc --serve` child that keeps the port — then
   `agent-browser --session smoke close`.

Extra traps for this recipe:
- A disabled `发送` button after reload is usually a STALE REF, not a bug —
  re-snapshot and fill the new textbox ref before concluding anything.
- A screenshot is not an assertion: vision descriptions mis-report scrolled logs
  as "missing turns". The log auto-scrolls to the bottom on reload, so early
  rows are above the fold but still present.
- Screenshots land outside the workspace (`~/.agent-browser/tmp/screenshots/`)
  and `read_picture` refuses that path — copy into `.mycc/public/` first.
- Chained cleanup (`rm -rf dir && rm file`) trips the batch-delete gate; remove
  one explicit path per call.

## Recipe 4 — WebUI card: decision persistence across reload

A reload IS the history-replay test: `/history` replays the journaled card, the
client re-renders it, then the socket replays `running:on`. Assert the whole
order, not just the card:

1. query bubble → card bubble with its recorded decision (`√ test.md`,
   `√ <folder>`, `× DENIED`) → the tool result → the next pending card.
2. the decision line sits directly below the chip row, with no blank preview row
   and no divider (`path-preview.has-decision` collapsed, `card-decision--inline`).
3. **no `停止` button** while the loop is parked on a pending card — i.e. the
   phase stayed `card`.
4. the pending card is still answerable: chips enabled, composer locked
   (`发送` disabled, placeholder `请在卡片上回复…`).

The class of bug this catches: a replay branch that forces `phase = 'working'`
for *any* incoming `running:on`, clobbering a replayed `card` phase and lighting
`停止` over a blocking ask. When a phase-sensitive branch is edited, the reload
assertion is the regression test — the unit suite cannot import `main.ts`.
Grace on reconnect already exists (`ASK_CARD_ABORT_GRACE_MS` = 2000), so a quick
refresh must NOT abandon the pending card; if it does, that is a defect.

## Recipe 5 — Child-process worker: dead-endpoint driver (assets/)

For changes inside a teammate child process (`src/context/teammate-worker.ts`),
unit tests cannot drive the IPC-spawned loop. Use the bundled driver
`assets/teammate-dead-endpoint-driver.ts`: it spawns the worker exactly like
`TeamManager.createTeammate` (IPC `spawn`) but with `OLLAMA_HOST` pointed at a
closed port, so every LLM call throws a transient `fetch failed`:

```
pnpm exec tsx skills/mycc-online-test/assets/teammate-dead-endpoint-driver.ts
```

Then read the triologue it prints (`.mycc/livetest/triologue-livetest-*.jsonl`).
Post-fix expectation for the heartbeat circuit breaker: transient errors log
`[SYSTEM] Transient network error (N in a row)…` with backoff 1s→2s→4s→…→10s
capped, the worker stays `working`, and NO idle WARNING ever appears. Pre-fix
behavior was idle after 3 consecutive failures. Fatal (non-transient) errors
must still trip the 3-strike idle — that path is the control case.

## Traps checklist

- `--auto` → questions settle at intake; no card. Use a non-auto instance.
- Global `mycc` = Junction to the checkout → no build, no stale-bundle hunt.
- `agent-browser fill` on a Vue textarea → silently empty; use
  `click` + `keyboard inserttext`, then read `.value` back.
- `agent-browser open` timeout ≠ failure → check `get url`.
- One agent-browser command per `bash` call, timeout 60; two clients on one
  session spawn a second Chrome.
- `tmux send-keys` text + Enter in one breath → echo only; sleep 1 between.
- A journaled card is rebuilt field-by-field by `serve-history.ts`; a new card
  field missing from that whitelist renders as an empty widget **only** after a
  reload/replay — always `open` the page fresh when testing a card payload.
