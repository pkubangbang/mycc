/**
 * tail-slug.ts - the TAILSLUG contract (the `#name` declaration at the END of a
 * finale).
 *
 * A tailslug is a word the MODEL writes at the very end of its reply to declare
 * something about that reply. It is `#` + an identifier, it counts ONLY as the
 * last non-whitespace content of the finale, and at most ONE per message (the
 * last one before EOF wins — an earlier occurrence declares nothing). It is a
 * DECLARATION, not a skill keyword: nothing here is ever matched or scored.
 *
 * WHY IT EXISTS
 * -------------
 * Some loop decisions must be the MODEL's to declare, not the system's to
 * infer. The STOP gate's Verified Ending is the first consumer: it runs when
 * the turn end will PARK the loop in AWAIT (`willParkInAwait` in
 * `src/loop/await-park.ts` — auto already on, or autofly armed at threshold),
 * because there an inferred "unfinished" is unrecoverable and a model's own
 * verdict about its reply must not decide whether that reply is audited. When
 * the turn will not park, the reply ending with `#requestContinuation` — the
 * model itself declaring "not finished" — is the additional arming signal. See
 * docs/loop/tail-slug.md.
 *
 * WHERE THE TAILSLUG GOES
 * -----------------------
 * The tailslug stays in the model's context verbatim (it is the model's own
 * declaration and a signal for the gate), in the JOURNAL verbatim, and in the
 * row's `content` verbatim. Only the CLOSING occurrence is display MACHINERY:
 * the WebUI decides at render time to draw the row's body (that same text with
 * the declaration removed) followed by a capsule tag, so the token appears
 * exactly once. Any other `#requestContinuation` is ordinary prose — a quoted
 * prompt, an example — and every surface shows it exactly as the model wrote it.
 *
 * ADDING A TAILSLUG: add one entry to END_TAIL_SLUGS, then add the same name to
 * the client's REGISTERED_TAIL_SLUGS in src/web/src/submitted-text.ts (the WebUI
 * keeps its own copy for echo matching, and a parity test fails until the two
 * agree). The grammar and the closing-token scan read this table, so no other
 * server-side change is needed.
 */

/**
 * The closed registry. A `#word` NOT listed here is ordinary text (a hashtag,
 * a shebang, an issue reference) and is neither detected nor marked.
 */
export const END_TAIL_SLUGS = {
  /**
   * "I am not finished — keep working." Arms the Verified Ending STOP guard
   * (src/loop/states/stop-prevent-stop.ts).
   */
  requestContinuation: true,
  /**
   * "This reply closes a chapter." Never holds the turn: STOP judges the claim
   * with one checker fork and, when it holds, synthesizes a `mycc_title`
   * round-trip in front of the reply (see states/stop-conclusion.ts) so the
   * chapter is named and title-anchor archiving fires.
   */
  requestConclusion: true,
  /**
   * "Audit my todo list." Never holds the turn: STOP runs one checker fork
   * over the conversation plus the current todo list and, when the verdict
   * says the list is deficient, replaces it (recreated items in priority
   * order; an empty item list on replace:true CLEARS the list) — see
   * states/stop-priority.ts.
   */
  requestPriority: true
} as const;

export type TailSlugName = keyof typeof END_TAIL_SLUGS;

/**
 * Whether `text` CLOSES with `#requestConclusion` — the one predicate both the
 * producer (hook.ts, deciding whether to hold the final assistant's journal
 * piece back) and STOP (deciding whether to run the chapter-naming check) read,
 * so the two surfaces can never disagree about what counts as a declaration.
 */
export function closesWithConclusion(text: string | undefined): boolean {
  return parseTailSlug(text ?? '').name === 'requestConclusion';
}

/**
 * Whether `text` CLOSES with `#requestPriority` — read by STOP to decide
 * whether to run the todo-list audit (states/stop-priority.ts).
 */
export function closesWithPriority(text: string | undefined): boolean {
  return parseTailSlug(text ?? '').name === 'requestPriority';
}

/**
 * The closing token: the tailslug is the LAST non-whitespace content.
 *
 * The tail is `\s*`, deliberately NOT `[ \t\n]*`: the tail must accept EVERY
 * character a producer or a transport may leave after the declaration, because
 * a rejected tail is a SILENT miss everywhere downstream (the STOP gate does not
 * arm, the WebUI draws no capsule) with nothing to report it. A narrower class
 * loses at least six real shapes — `\r\n` and `\r` (CRLF text, Windows pipes),
 * a trailing line that holds only a space (`" \n \n"`, the common "indented
 * blank line" ending), NO-BREAK SPACE, IDEOGRAPHIC SPACE (both routine in CJK
 * output), form feed and a trailing BOM. `\s` covers all of them plus `\v`,
 * `\u2028`, `\u2029`, `\u1680`, `\u2000-\u200a`, `\u202f`, `\u205f` and `\ufeff`.
 */
const CLOSING_RE = /(?<![\w#])#([A-Za-z_][A-Za-z0-9_]*)\s*$/;

/**
 * A text split into what is displayed and the trailing declaration, if any.
 *
 * `name` is the registered name the text CLOSES with (undefined when it does not
 * close with one). `body` is the text with ONLY that closing declaration removed
 * and its trailing whitespace trimmed — the text the WebUI draws before appending
 * the capsule tag.
 * Non-closing occurrences are untouched inside `body`.
 */
export interface SplitTailSlug {
  name?: TailSlugName;
  body: string;
}

/**
 * Split a text at its CLOSING registered tailslug.
 *
 * Only the closing position counts: a tailslug in the middle of the body (or
 * followed by a period, a bracket, another sentence) declares nothing. An
 * unregistered name never matches — the registry is the whole vocabulary.
 */
export function splitTailSlug(text: string): SplitTailSlug {
  if (!text.includes('#')) return { body: text };
  const match = CLOSING_RE.exec(text);
  if (!match || !isRegistered(match[1])) return { body: text };
  return { name: match[1], body: text.slice(0, match.index).replace(/\s+$/, '') };
}

/**
 * The tailslug this body CLOSES with, or undefined.
 */
export function parseTailSlug(text: string): { name?: TailSlugName } {
  const { name } = splitTailSlug(text);
  return name ? { name } : {};
}

function isRegistered(name: string): name is TailSlugName {
  return Object.prototype.hasOwnProperty.call(END_TAIL_SLUGS, name);
}
