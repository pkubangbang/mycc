# The finale tailslug (trailing `#name` declarations)

An agent turn's reply is printed in a **letterbox**, and the reply's closing
segment is its **finale**. A **tailslug** is the registry-checked token a model
may hang off the very END of the finale (`#requestContinuation`,
`#requestConclusion`): the model declares a state about its own reply, and the
harness audits that declaration instead of inferring one — it is a declaration,
not a skill keyword, and nothing about it is ever scored or matched.

A tailslug changes how `stop.ts` treats the end of the turn. Implemented in
`src/utils/tail-slug.ts` (`END_TAIL_SLUGS`, `parseTailSlug`, `splitTailSlug`,
`closesWithConclusion`); module and identifiers use the same tailslug vocabulary
as this document.

## Grammar

| Rule | Detail |
|---|---|
| Shape | `#` + a code-identifier-looking name (`[A-Za-z_][A-Za-z0-9_]*`), e.g. `#requestContinuation` |
| Registry | the name must be a member of `END_TAIL_SLUGS` — unknown `#names` are plain text |
| Position | the LAST non-whitespace content of the finale; nothing but whitespace may follow |
| One per message | only the final token is meaningful; an earlier same-shape token is inert |
| Case | case-sensitive (registry keys are exact) |
| Word boundary | a token immediately preceded by `\w` or `#` (e.g. `foo#requestContinuation`, `##x`) is NOT a tailslug |

`parseTailSlug(text)` returns `{ name }` — `name` is present only when the text
closes with a registered tailslug, and the result is `{}` otherwise (never
`null`). A token in the middle of the body carries no meaning.

## Registered tailslugs

| Name | Meaning at STOP |
|---|---|
| `#requestContinuation` | "I am not finished." With zero pinned guards, arms the zero-guard check in `stop-prevent-stop.ts` (see below). |
| `#requestConclusion` | "This reply closes a chapter." Never holds the turn. STOP runs ONE checker fork to judge the claim and, when it holds, synthesizes a `mycc_title` round-trip in front of the reply before the letterbox prints — which is what triggers title-anchor archiving. |

## What `#requestConclusion` does

It is the mirror of `#requestContinuation`: a chapter CLOSED, not work left
open. It never holds the turn and never arms the STOP guard — the reply that
closes a chapter is a completed reply, so its stop must stand.

STOP does not register a note, a reminder row or a next-turn nudge, so no
`conclusion` topic exists in `REMINDER_POLICY`. What it DOES do is decide whether
the closing segment still needs archiving:
`nameChapterIfDeclared()` (`src/loop/states/stop-conclusion.ts`) runs one
fail-open checker fork whose verdict is `{ needsArchiving, title, reason }`. When
the checker answers `needsArchiving: true` it executes the real `mycc_title`
handler through the shared executor and synthesizes the round-trip in front of
the reply (`Triologue.synthesizeToolRoundTripBeforeFinal`); when it answers
`false` — which is the case whenever a `mycc_title` call already covers this
turn's work — the segment has its boundary and nothing is named or archived
again.
The store and the journal both read `… assistant(mycc_title) → tool(result) →
assistant(reply)`; the closing reply's journal piece is held until that decision
so it appears exactly once, after the round-trip. The synthesized round-trip is
what title-anchor archiving anchors on, and it is recorded in the turn's
`Sequence`. Use the tailslug ONLY when a chapter genuinely ends, never as a
habit, and never alongside `#requestContinuation` (only the last tailslug counts).

## What `#requestContinuation` does

`checkPreventStop()` arms its general (zero-guard) branch when ALL of:

1. `isVerifiedEnding()` — `MYCC_VERIFIED_ENDING !== 'false'` (`src/config.ts`),
2. `env.scope === 'main'` (teammates never run the general check),
3. **either** `willParkInAwait(env)` — this turn end PARKS the loop in AWAIT,
   **or** the turn's final assistant message (`chat.assistantContent`) parses to
   `#requestContinuation`.

The park predicate is not "the lead is in auto mode". `willParkInAwait()`
(`src/loop/await-park.ts`) is the ONE decision PROMPT also uses to choose AWAIT
over prompting, so the two cannot drift. It returns true when auto is already
on, OR when the autofly trigger is armed (`--debug-autofly`, or a joined channel
with a fresh peer) and the turn reached `autoflyThreshold` LLM stages — where
`getAuto()` is still FALSE, because PROMPT engages auto only afterwards. A
seeded first query (`--from`) is the exception: PROMPT must run that query, so
the turn is not parked and the predicate returns false.

When the turn parks, the tailslug is irrelevant: the check runs on every such
turn end. The model's own verdict about its reply must not decide whether that
reply gets audited — a model that believes it is done never declares "not
finished", and that belief is exactly what the check exists to test. When the
loop parks, nothing else pushes the agent back to work, so an inferred
"unfinished" is the only remaining correction.

When the turn does NOT park (a human is about to judge the same report), the
branch runs only with the tailslug: an unconditional forkChat on every turn end
is not worth its cost. Without the tailslug the turn ends normally — no extra
forkChat. With it, the verdict schema, the `ending` enum and the
`[PARTIAL RESULT]` note all behave as described in
[pinned-todo-prevent-stop.md](pinned-todo-prevent-stop.md) §"Verified Ending".

### An ALLOW is a judgment, not a permission

A declared `#requestContinuation` that the evaluator ALLOWS does not come back
as silence. `checkPreventStop()` returns `{ held: false, continued: { by } }`
(`by`: `verified complete`, `conversational`, `blocked`), and `stop.ts` writes
one `[CONTINUATION ALLOWED]` SYSTEM note on the `preventstop` topic naming that
judgment. The note exists because a silent allow is what a model reads as
consent ("I said I was not finished, nobody pushed back, so the human agreed"):
no human spoke, an evaluator judged the ending legitimate. The note therefore
states that the allow carries no approval, no acknowledgement, and no
permission — a remaining gap must be continued or asked about plainly, never
assumed answered. On a turn that declared nothing, the allow is silent.

A DECLARED `preventStop` guard on a pinned todo is independent of the tailslug:
guards hold in every mode and never require it.

Interaction notes:

- **crossroad** — when crossroad truncates `chat.assistantContent` to a prefix
  in the same turn, the tailslug is gone with it; that matters only in
  interactive mode (auto arms regardless), and crossroad already returns
  COLLECT, so the two mechanisms do not double-hold.
- **ESC / flag** — ESC wins before the gate, and `MYCC_VERIFIED_ENDING=false`
  disables the whole general branch.
- **fail-open** — every failure path (no fork, throw, non-JSON, malformed
  verdict) allows the stop.

## Display: render, never delete

The tailslug is **never removed** from any surface. Only the CLOSING occurrence
is display machinery, and every surface shows the text exactly as the model
wrote it:

| Surface | The closing tailslug | A NON-closing occurrence |
|---|---|---|
| Terminal letterbox / brief | printed verbatim | printed verbatim (quoted prose) |
| WebUI (live socket, `/history`, refresh) | the row carries `content` verbatim (no display field on the wire); `MessageItem.vue` detects the closing token at RENDER time and draws `body` (that text minus the one occurrence) followed by the token as a capsule tag, so it appears once | rendered as ordinary text, no marker |
| Journal (`transcript-*.jsonl`) | written raw | written raw |
| `/load` (`--from`) summarizer | reads the raw transcript | reads the raw transcript |

Why not strip: a `#requestContinuation` quoted inside prose (an explanation of
this very contract, a pasted prompt) is not a declaration, and deleting it
mangles the sentence. `splitTailSlug(text)` therefore returns
`{ name, body }`: `name` is set ONLY for the closing declaration, `body` is the
text with just that one occurrence removed. `body` is what the WebUI body
renders; the capsule supplies the token, so the row shows it exactly once.

Only AGENT rows are marked (`MessageItem.vue`, whose `tailSlug` computed returns
`null` for user, bash-command, todo-card and plan-scope rows): the capsule
asserts "this turn is unfinished", which is a claim about an agent turn. A
`#requestContinuation` a user typed stays in that row's `content` with no
marker. `projectDisplayRecord` (`src/serve/serve-history.ts`) adds no display
field either — it projects plain `content`; the client never deletes anything, and
`sameSubmittedText` (src/web/src/submitted-text.ts) applies the same
closing-only rule on both sides of the echo comparison, from its own copy of the
registry (`REGISTERED_TAIL_SLUGS`).

## Adding another tailslug

1. Add an entry to `END_TAIL_SLUGS` in `src/utils/tail-slug.ts` with its
   meaning and the state branch it drives.
2. Wire the consumer (the STOP gate, a display surface, …) to
   `parseTailSlug(...).name`.
3. Add the name to `REGISTERED_TAIL_SLUGS` in `src/web/src/submitted-text.ts` —
   the client keeps its own copy of the registry for echo matching, and
   `src/tests/web/tail-slug-registry-parity.test.ts` fails until the two
   lists agree.
4. Cover it in `src/tests/utils/tail-slug.test.ts`; display behaviour in
   `src/tests/loop/stop-display-strip.test.ts`.
