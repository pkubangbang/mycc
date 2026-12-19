# Tailslugs explained: the two end-of-reply declarations

A **tailslug** is a `#name` token the agent may append as the very last
content of its reply. It is a **declaration about the reply itself** — the
harness audits the declaration instead of inferring one. It is not a skill
keyword; nothing scores or matches its text. The registry lives in
`END_TAIL_SLUGS` in `src/utils/tail-slug.ts`, and the grammar is enforced by
`parseTailSlug` / `splitTailSlug` in the same module. Full mechanics:
[`tail-slug.md`](tail-slug.md).

## Grammar (applies to every tailslug)

- Shape: `#` + identifier (`[A-Za-z_][A-Za-z0-9_]*`), e.g. `#requestContinuation`.
- The name must be in the registry; unknown `#names` are plain text.
- It must be the **last non-whitespace** content of the reply; only whitespace may follow.
- One per message: only the final token counts; earlier same-shape tokens are inert.
- Case-sensitive, and a token preceded by a word char or `#` (e.g. `foo#x`) is not a tailslug.

## The registered tailslugs

### `#requestContinuation` — "I am not finished."

Arms the zero-guard verified-ending check at STOP: the harness forks a checker
that audits whether the work is actually done, and holds the turn if it is not
(fail-open: any checker failure allows the stop). In turns that park in AWAIT
(auto mode), the check runs regardless, so the slug only adds value when a
human is about to judge the reply. Declared `preventStop` guards on pinned
todos are independent and always hold.

Use it whenever the task is unfinished — end the message with it.

### `#requestConclusion` — "This chapter is closed."

Never holds the turn. STOP runs one checker fork; when it judges the closing
segment needs archiving (and no `mycc_title` call already covers this turn),
the harness synthesizes a `mycc_title` round-trip before the reply, which
triggers title-anchor archiving of the transcript.

Use it only when a whole chapter genuinely ends — never as a habit, and never
together with `#requestContinuation` (only the last token counts).

### `#requestPriority` — "Audit my todo list."

Never holds the turn. STOP runs one checker fork over the same conversation
plus the current todo list and recreates the list **only when deficient**:
`replace:true` with items rebuilds it in priority order (re-pinning
pinned/preventStop entries, creating the list from scratch when it was empty),
`replace:true` with an empty array clears it, and `replace:false` (also the
fail-closed parse of any malformed verdict) leaves it alone. A `todo_update`
brief after a replace updates the WebUI todo card. Fail-open on every fork
error; the slug never blocks stopping.

## Display: rendered verbatim, never stripped

Every surface shows the closing token exactly as written — terminal letterbox,
WebUI capsule tag, journal JSONL. Only the closing occurrence is treated as a
declaration; a `#requestContinuation` quoted inside prose stays ordinary text.
The WebUI client keeps its own copy of the registry in
`src/web/src/submitted-text.ts` (`REGISTERED_TAIL_SLUGS`).

## Adding the 3rd / 4th tailslug

1. Add an entry to `END_TAIL_SLUGS` in `src/utils/tail-slug.ts` with its meaning
   and the state branch it drives.
2. Wire the consumer (STOP gate, display surface, …) to `parseTailSlug(...).name`.
3. Add the name to `REGISTERED_TAIL_SLUGS` in `src/web/src/submitted-text.ts` —
   `src/tests/web/tail-slug-registry-parity.test.ts` fails until both lists agree.
4. Cover it in `src/tests/utils/tail-slug.test.ts`; display behaviour in
   `src/tests/loop/stop-display-strip.test.ts`.
5. Update this doc and `tail-slug.md`.
