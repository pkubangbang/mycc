# hand_over Improvement Plan — Final (Revised)

> **Status**: Shipped: A1 Socratic dimension hints (`handleHandOver()` in `src/tools/hand_over.ts`), P1-1 tmux nesting self-check (unconditional — `handleHandOver()` rejects any inner `command` whose foreground starts with `tmux`, because hand_over already runs that command inside its own session; `$TMUX` plays no part), C1 `dangerous=i_know` routing and C2 Socratic hint (`src/context/grant/bash-judge.ts`), C3 `INDIRECT_WRAPPERS` / C4 `EXEC_WRAPPERS` (`src/context/grant/dangerous-commands.ts`), C5 PARAM docs, B1/B2/B3 in `MYCC.md` (the `intent` field name, the `RUN USER` rule with worked examples, and the multi-line `command` note). Pending: P0-2, the Linux `capture-pane` scrollback defect — `capturePane()` still issues `capture-pane -t <session> -p -S -3000 -E -1` unchanged, so the root cause remains unreproduced.

Source: `~/proj/feedback/hand_over-improvement-feedback.md` (6 issues: P0-1, P0-2, P1-1, P1-2, P2-1, P2-2)
Analysis: 3 analyst teammates (analyst-a/b/c), lead-integrated. User-reviewed design decisions marked **[LOCKED]**.

## Design Principles (user-stated, govern all changes)

1. **Intent Lang shapes LLM mindset.** The `RUN USER` rule for hand_over is *deliberately* not spoon-fed — the LLM must reason from the always-on verb/object tables to choose it. Hints guide *which dimension* is wrong, never the answer.
2. **hand_over popup is human-owned.** The user watches the popup, decides when they're done, answers `[y/N]`. Whatever is on the pane at that moment is the truth the LLM must read-and-judge. No exit-code marker, no poll loop, no default inversion.
3. **Dangerous commands are always forbidden by default.** The escape hatch is an Intent Lang PARAM (`dangerous=i_know`) that makes the LLM declare awareness honestly; the system steps back and routes to user confirmation. No parallel `dangerous: boolean` flag on hand_over.

---

## Cluster A — Intent Validator (P0-1) + Docs Gap (P2-1)

### A1. Socratic dimension-naming rejection hint  **[LOCKED, SHIPPED]**  ·  `handleHandOver()` in `src/tools/hand_over.ts`

**BEFORE:**
```ts
if (!parsed || parsed.object !== 'USER') {
  return `Your intent suggests this task can be done without user interaction. Is that correct?`;
}
```

**AFTER:**
```ts
if (!parsed) {
  return `Intent format is: VERB OBJECT [key=value ...] TO PURPOSE. Re-read the verb/object tables and try again.`;
}
if (parsed.object !== 'USER') {
  return `hand_over opens a terminal popup for a human to type into (e.g. a sudo password). ` +
    `Your OBJECT "${parsed.object}" doesn't match that. Reconsider which OBJECT in your table means "a human interacting with a terminal," then retry.`;
}
if (parsed.verb !== 'RUN') {
  return `hand_over executes the command in that popup. Your OBJECT is right, but your VERB "${parsed.verb}" doesn't mean "execute a command or process." Reconsider which VERB fits, then retry.`;
}
```

Names the wrong dimension (object vs verb), withholds the correct token. LLM re-reasons from the always-on tables. Cuts the 3-round blind-guess tax without dissolving the gate.

### A2. PURPOSE-clause soft-accept  **[DROPPED]** — would bypass the reasoning gate.

### A3. Surface `RUN USER` rule in tool description / `OBJECT_MEANINGS.USER`  **[DROPPED]** — spoon-feeds the always-on surfaces. Rule lives only in MYCC.md (B2) as a retrievable fallback.

### B1. Field name `intent`  ·  MYCC.md hand_over paragraph  **[LOCKED, SHIPPED]**

MYCC.md names the field `intent` in the intent-language format (`VERB OBJECT TO PURPOSE`), states the correct pair for this tool (`RUN USER TO <purpose>`), and says any other dimension returns a Socratic hint — no `justification` parameter anywhere. The answer is withheld: the paragraph names the pair, it does not hand over the reasoning. The multi-line note lives in the same paragraph: `command` is a JSON string, literal newlines escaped as `\n`, prefer one-lining with `&&`/`;`/`||`.

### B2/B3. hand_over usage subsection in `MYCC.md`  **[SHIPPED]**

The spelled-out `RUN USER` rule lives in MYCC.md — retrievable via `recall`, not always-on — together with the P2-2b multi-line note: `command` must be a valid JSON string, literal newlines escaped as `\n`, and `&&` / `;` / `||` on a single line are more reliable. The tool description carries the same rule in short form.

---

## Cluster B — Runtime / Output Capture (P0-2) + tmux Nesting (P1-1) + Usability (P2-2)

### P0-2. Linux capture-pane defect  **[LOCKED: capture-only fix — PENDING]**

**Goal:** When the user answers `[y/N]`, `capture-pane -p -S -3000 -E -1` must return the full pane content visible to the user. Works on Windows/psmux; broken on Linux (returns only 2 lines — the sudo prompt — not the command output).

**Dropped sub-proposals:**
- P0-2a exit-code marker (`__HANDOVER_DONE_RC_$$__=$?`) — **DROPPED**. Conflicts with human-owned popup: user may run more commands, making RC ambiguous. LLM must guess from output.
- P0-2b `waitForCompletion` poll loop — **DROPPED**. User answers after watching; command already done.
- P0-2c default inversion (empty Enter → keep) — **DROPPED** per user instruction.

**Root cause — UNCONFIRMED, parked for implementation-phase reproduction (no experiments in plan mode):**
- Candidate A: tmux `history-limit` default (2000) < requested `-S 3000` → silent clamp.
- Candidate B: `exec bash` (line 116) resetting pane state on certain tmux builds.
- Candidate C: pane width `-x 120` wrapping long `umount && mkfs` lines differently than displayed.
- Candidate D: `-E -1` semantics differ across tmux versions / psmux.

**Implementation-phase action:** Spawn a `mycc-` style detached session (`tmux new-session -d -s test -x 120 -y 40 "bash -c '...; exec bash'"`), run a multi-line command, compare `capture-pane -p -S -3000 -E -1` vs `capture-pane -p` (no flags) vs `tmux show-buffer`. Isolate the responsible flag/history-limit, then fix the capture call. **No code change spec until reproduction isolates the cause.**

### P1-1. tmux nesting self-check  **[LOCKED, SHIPPED]**  ·  `handleHandOver()` in `src/tools/hand_over.ts`, between the launcher check and session creation

The guard is **unconditional** — `process.env.TMUX` plays no part. hand_over wraps `command` as the inner shell command of the tmux session it creates itself, so a `command` starting with `tmux` nests a tmux client inside that session: `attach`/`switch-client` refuse to nest, and `new-session`/`send-keys` would create a session the agent never wanted. `/^\s*tmux\s+/` therefore rejects **any** leading `tmux` command, inside tmux and outside it alike. The rejection emits a brief plus a message that points at the bash tool for tmux management (`tmux new-session -d -s name ...`, `tmux send-keys`) and asks for the inner interactive command (ssh/vim/sudo).

The message offers no `unset TMUX &&` escape hatch — inviting it encourages routine use with known rendering/input glitches. Power users can discover it themselves.

### P2-2a. sudo-prompt visibility  **[DROPPED as code change]**

Redundant once P0-2 capture is fixed — the sudo prompt will be visible in the captured output, and the LLM can warn the user itself. The `sudo -n true` probe adds cost (3s timeout) and false-positive risk (slow PAM/LDAP). Revisit only if post-fix testing shows the prompt still isn't surfaced clearly.

### P2-2b. Multi-line command  **[DOCS-ONLY, folded into B2]**

Confirmed via `od -c`: base64 round-trip preserves newlines. The flattening symptom originated upstream in JSON/tool-call serialization, not in hand_over's encoding path. Documentation note added to the `command` schema description and the B2 MYCC.md subsection. No code change to encoding.

---

## Cluster C — Formatting-Guard Deadlock (P1-2) + dangerous-commands Semantics

### C1. Intent Lang escape param `dangerous=i_know`  **[LOCKED, SHIPPED]**  ·  `hasDangerousEscapeParam()` + `judgeBash()` in `src/context/grant/bash-judge.ts`

**Flow:** When `checkDangerousCommand` matches AND the parsed intent contains `dangerous=i_know`, skip the hard-block AND skip the LLM analysis (step 5); route directly to user confirmation (step 6). The LLM's honest declaration is the trigger; the human's y/N is the gate.

Example: `WRITE SYSTEM cmd=mkfs dangerous=i_know TO format the flash drive` → user sees `Dangerous command acknowledged by agent. Command: sudo mkfs.vfat ... Purpose: format the flash drive. Allow? [y/N]`.

**`dangerous=i_know` is syntactically valid** under the existing PARAM tokenizer (`^[a-z_]+=[^\s=]+$` in the intent parser) — no parser change was needed. The underscore in `i_know` is an informational-exceptional signal to the LLM (user-stated).

**Scope of override:** `destructive` and `irreversible` categories route to user confirmation when `dangerous=i_know` is present. `system` category (git commit, npm publish — routing nudges, not danger gates) stays hard-blocked.

### C2. Socratic hint for the non-override path  **[LOCKED, SHIPPED]**  ·  `dangerousSocraticHint()` in `src/context/grant/bash-judge.ts`

When a dangerous command is blocked WITHOUT the escape param, replace `Command blocked: <reason>` with:

```
Command blocked: <reason>.

Dangerous commands are blocked by default. The Intent Lang provides a PARAM
that declares your awareness of the risk and routes the decision to the user.
Consult the intent language PARAM conventions and retry if this is intended.
```

Names the existence of a PARAM override, withholds the exact key/value. The LLM consults the PARAM docs (C5), sees `dangerous`, makes the connection.

### C3. Observation-skip for pure-observation tmux subcommands  **[SHIPPED]**  ·  `INDIRECT_WRAPPERS` in `src/context/grant/dangerous-commands.ts`

Add a narrow `INDIRECT_WRAPPERS` skip list: `tmux capture-pane`, `tmux show`, `tmux display-message`, `tmux list-sessions`/`list-windows`/`list-panes`. These never execute in the target pane → dangerous-pattern check skips them entirely.

**`tmux send-keys` is NOT in the skip list** — it executes in the target pane, so it routes through the dangerous check; if it matches, the LLM must declare `dangerous=i_know` and the user confirms.

### C4. `EXEC_WRAPPERS` defense  **[SHIPPED]**  ·  `EXEC_WRAPPERS` in `src/context/grant/dangerous-commands.ts`

`sh -c`, `bash -c`, `eval`, `$(...)`, backticks, `xargs`, `find -exec` — always checked even when indirect, so obfuscation can't bypass the dangerous-pattern match. Defense-in-depth; no downside.

### C5. Document `dangerous=i_know` in the PARAM documentation  **[LOCKED, SHIPPED]**

Add `dangerous` to the PARAM conventions emitted to the LLM system prompt (always-on, so the C2 Socratic hint can guide the LLM to find it). Also document in MYCC.md.

**Contract:** "Dangerous commands are blocked by default. To request execution, declare `dangerous=i_know` in your intent PARAMs — the system skips its safeguards and asks the user to confirm. Pure observation (`tmux capture-pane`/`show`/`list-*`) is always allowed. `tmux send-keys` routing a dangerous command requires `dangerous=i_know` + user confirmation."

### C6. Drop the `dangerous: boolean` hand_over flag  **[LOCKED, SHIPPED]**

The intent param is the sole override channel. hand_over's `RUN USER` intent remains its authorization; the bash tool's dangerous override is `dangerous=i_know`. No parallel channel, no spoon-feeding.

---

## Implementation Order (revised)

| Step | Change | File | Priority | Depends on |
|------|--------|------|----------|------------|
| 1 | Socratic dimension-naming hint (A1) — **done** | `handleHandOver()`, `src/tools/hand_over.ts` | P0 | none |
| 2 | `intent` field name, Socratic wording (B1) — **done** | `MYCC.md` hand_over paragraph | P2 | none |
| 3 | tmux nesting self-check (P1-1) — **done** | `handleHandOver()`, `src/tools/hand_over.ts` | P1 | none |
| 4 | **P0-2 reproduction** (spawn test session, isolate capture defect) — pending | — | P0 | none |
| 5 | **P0-2 fix** (adjust capture call based on step 4 findings) — pending | `capturePane()`, `src/tools/hand_over.ts` | P0 | 4 |
| 6 | `dangerous=i_know` escape param (C1) + Socratic hint (C2) — **done** | `src/context/grant/bash-judge.ts` | P1 | none |
| 7 | Observation-skip `INDIRECT_WRAPPERS` (C3) + `EXEC_WRAPPERS` (C4) — **done** | `src/context/grant/dangerous-commands.ts` | P1 | none |
| 8 | Document `dangerous=i_know` in PARAM docs + MYCC.md (C5) — **done** | `src/loop/prompts/intent-lang.ts`, `MYCC.md` | P1 | 6 |
| 9 | hand_over usage subsection in MYCC.md (B2/B3, includes P2-2b multi-line note) — **done** | `MYCC.md` hand_over paragraph | P2 | 1, 2 |
| 10 | Add test cases (see below) | `src/tests/...` | — | 6, 7 |
| 11 | Run full `pnpm test` suite | — | gate | all |

**Rationale:** Steps 1-3 are independent, low-risk, fast wins. Step 4 is research (no code), step 5 depends on its findings. Steps 6-8 form the Cluster C core (escape param + hint + wrapper fixes + docs). Steps 9-10 polish. Step 11 is the regression gate. Steps 1-3 and 6-9 have landed; steps 4-5 remain open.

---

## Test Plan

**Cluster A (hand_over intent):**
- `RUN USER TO enter sudo password` → accepted (unchanged).
- `READ USER TO ...` → rejected with Socratic verb hint (names "execute a command or process," doesn't say RUN).
- `RUN SYSTEM TO ...` → rejected with Socratic object hint (names "human interacting with a terminal," doesn't say USER).
- Malformed intent → rejected with format reminder.

**Cluster B (P1-1 tmux nesting):** every case below is rejected with the nesting message and the bash-tool pointer, with no `unset TMUX` escape hatch; `$TMUX` does not change the verdict.
- `tmux attach -t foo`, `tmux -L sock attach -t foo`, `tmux switch-client -t foo`
- `tmux new-session -d -s bar`, `tmux send-keys -t foo 'x' Enter`, `tmux kill-session -t bar`
- Plain foreground payloads stay accepted: `ssh host`, `vim file`, `sudo apt install -y tmux`.

**Cluster C (dangerous escape + wrappers):**
- `sudo mkfs.vfat /dev/sdd1` with `intent="WRITE SYSTEM cmd=mkfs dangerous=i_know TO format"` → user y/N prompt fires.
- `sudo mkfs.vfat /dev/sdd1` with `intent="WRITE SYSTEM cmd=mkfs TO format"` (no `dangerous=i_know`) → Socratic hint (names PARAM override existence, withholds key/value).
- `tmux capture-pane -t mycc-1 -p` (pane contains "mkfs") → allowed (observation-skip).
- `tmux send-keys -t mycc-1 'sudo mkfs.vfat ...' Enter` → blocked unless `dangerous=i_know` present → user y/N.
- `sh -c 'mkfs.vfat /dev/sda1'` → blocked even with `dangerous=i_know` (EXEC_WRAPPER defense — obfuscation bypass attempt).
- `tmux list-sessions` → allowed.

**P0-2 (capture, post-reproduction):** Test cases defined after step 4 isolates the root cause.

---

## Files Changed (consolidated)

- `src/tools/hand_over.ts` — A1 (step 1), P1-1 (step 3); P0-2 fix (step 5) still outstanding on `capturePane()`
- `src/context/grant/bash-judge.ts` — C1 + C2 (step 6)
- `src/context/grant/dangerous-commands.ts` — C3 + C4 (step 7)
- `src/loop/prompts/intent-lang.ts` (`buildIntentLanguageSection()`) — C5 (step 8)
- `MYCC.md` — B1 (step 2), C5 (step 8), B2/B3 (step 9), all in the hand_over paragraph
- `src/tests/tools/bash.test.ts` — Cluster C test cases (step 10)
- `src/tests/tools/hand_over.test.ts` — Cluster A + B test cases (step 10)

## Open Research Item

**P0-2 root cause reproduction** — no code spec until the Linux `capture-pane` defect is reproduced and isolated. See step 4 candidates A-D above.

## Dropped Items (for the record)

- A2 (PURPOSE-clause soft-accept) — bypasses the reasoning gate.
- A3 (rule in always-on tool desc / `OBJECT_MEANINGS.USER`) — spoon-feeds.
- P0-2a (exit-code marker) — conflicts with human-owned popup (RC ambiguity).
- P0-2b (poll loop) — user answers after watching; redundant.
- P0-2c (default inversion) — user-instructed drop.
- P2-2a (sudo probe) — redundant once P0-2 capture is fixed.
- C6 (`dangerous: boolean` hand_over flag) — conflicts with intent-language pedagogy; `dangerous=i_know` is the sole override channel.