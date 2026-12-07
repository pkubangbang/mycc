# End Keywords (trailing `#keyword` declarations)

An **end keyword** is an LLM-authored token placed at the very END of an
assistant message that changes how `stop.ts` treats the end of the turn. It is
mycc's first keyword grammar: the model declares a state about its own reply,
and the harness audits that declaration instead of inferring one.

Implemented in `src/utils/end-keyword.ts`.

## Grammar

| Rule | Detail |
|---|---|
| Shape | `#` + a code-identifier-looking name (`[A-Za-z_][A-Za-z0-9_]*`), e.g. `#requestContinuation` |
| Registry | the name must be a member of `END_KEYWORDS` — unknown `#names` are plain text |
| Position | the LAST non-whitespace content of the message; nothing but whitespace may follow |
| One per message | only the final token is meaningful; an earlier same-shape token is inert |
| Case | case-sensitive (registry keys are exact) |
| Word boundary | a token immediately preceded by `\w` or `#` (e.g. `foo#requestContinuation`, `##x`) is NOT a keyword |

`parseEndKeyword(text)` returns the trailing keyword's descriptor or `null`.
A token in the middle of the body carries no meaning.

## Registered keywords

| Name | Meaning at STOP |
|---|---|
| `#requestContinuation` | "I am not finished." With zero pinned guards, arms the zero-guard check in `stop-prevent-stop.ts` (see below). |

## What `#requestContinuation` does

`checkPreventStop()` arms its general (zero-guard) branch when ALL of:

1. `isVerifiedEnding()` — `MYCC_VERIFIED_ENDING !== 'false'` (`src/config.ts`),
2. `env.scope === 'main'` (teammates never run the general check),
3. the turn's final assistant message (`chat.assistantContent`) parses to
   `#requestContinuation`.

With no keyword the branch does not run: the model is treated as having
declared the turn complete, and the turn ends normally — no extra forkChat.
With the keyword the verdict schema, the `ending` enum and the `[PARTIAL
RESULT]` escalation all behave as described in
[pinned-todo-prevent-stop.md](pinned-todo-prevent-stop.md) §"Verified Ending".

A DECLARED `preventStop` guard on a pinned todo is independent of the keyword:
guards hold in every mode and never require it.

Interaction notes:

- **crossroad** — when crossroad truncates `chat.assistantContent` to a prefix
  in the same turn, the keyword is gone with it; crossroad already returns
  COLLECT, so the two mechanisms do not double-hold.
- **ESC / flag** — ESC wins before the gate, and `MYCC_VERIFIED_ENDING=false`
  disables the whole general branch.
- **fail-open** — every failure path (no fork, throw, non-JSON, malformed
  verdict) allows the stop.

## Display strip vs journal fidelity

The keyword is filtered out **before display only**:

| Surface | Keyword visible? | Site |
|---|---|---|
| Terminal letter box | no | `displayLetterBox` in `src/utils/letter-box.ts` |
| Terminal brief (text + detail) | no | `brief()` in `src/loop/agent-io.ts` |
| WebUI (live socket, `/history`, refresh) | no | `projectDisplayRecord` in `src/serve/serve-history.ts` |
| Journal (`transcript-*.jsonl`) | YES | written raw |
| `/load` (`--from`) summarizer | YES | reads the raw transcript |

`stripEndKeywords(text)` removes every registered keyword occurrence (so a
mid-body duplicate is stripped too) and leaves unknown `#hashtags` untouched.
It is applied at the three display收口 points only; never at the journal
write. Keeping the raw keyword in the transcript is deliberate — debugging
must see exactly what the model emitted.

## Adding another keyword

1. Add an entry to `END_KEYWORDS` in `src/utils/end-keyword.ts` with its
   meaning and the state branch it drives.
2. Wire the consumer (the STOP gate, a display surface, …) to
   `parseEndKeyword(...).name`.
3. Cover it in `src/tests/utils/end-keyword.test.ts`; display behaviour in
   `src/tests/loop/stop-display-strip.test.ts`.
