/**
 * end-keyword.ts - the END-KEYWORD contract (mycc's first keyword).
 *
 * An end keyword is a word the MODEL writes at the very end of a message to
 * declare something about that message. It is `#` + an identifier, it counts
 * ONLY as the last non-whitespace content of the body, and at most ONE per
 * message (the last one before EOF wins — an earlier occurrence declares
 * nothing).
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
 * docs/loop/end-keyword.md.
 *
 * WHERE THE KEYWORD GOES
 * ----------------------
 * The keyword stays in the model's context verbatim (it is the model's own
 * declaration and a signal for the gate), in the JOURNAL verbatim, and in the
 * row's `content` verbatim. Only the CLOSING occurrence is display MACHINERY:
 * the WebUI decides at render time to draw the row's body (that same text with
 * the declaration removed) followed by a capsule tag, so the token appears
 * exactly once. Any other `#requestContinuation` is ordinary prose — a quoted
 * prompt, an example — and every surface shows it exactly as the model wrote it.
 *
 * ADDING A KEYWORD: add one entry to END_KEYWORDS, then add the same name to
 * the client's REGISTERED_KEYWORDS in src/web/src/submitted-text.ts (the WebUI
 * keeps its own copy for echo matching, and a parity test fails until the two
 * agree). The grammar and the closing-token scan read this table, so no other
 * server-side change is needed.
 */

/**
 * The closed registry. A `#word` NOT listed here is ordinary text (a hashtag,
 * a shebang, an issue reference) and is neither detected nor marked.
 */
export const END_KEYWORDS = {
  /**
   * "I am not finished — keep working." Arms the Verified Ending STOP guard
   * (src/loop/states/stop-prevent-stop.ts).
   */
  requestContinuation: true,
  /**
   * "This reply closes a chapter." Never holds the turn: STOP registers the
   * declaration (see `requestEndKeywordConclusion` in src/loop/states/stop.ts)
   * and the NEXT COLLECT injects the `conclusion` reminder from
   * `CONCLUSION_REMINDER`, which urges the agent to call `mycc_title` so the
   * new chapter is visible in the terminal banner and window title.
   */
  requestConclusion: true
} as const;

export type EndKeywordName = keyof typeof END_KEYWORDS;

/**
 * The closing token: the keyword is the LAST non-whitespace content.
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
export interface SplitEndKeyword {
  name?: EndKeywordName;
  body: string;
}

/**
 * The reminder the next COLLECT injects after a reply closed with
 * `#requestConclusion`. Written for the AGENT, not for a human: it restates
 * the scope (the keyword marks a chapter boundary, not a habit) and names the
 * real tool, so the agent can act on it in one call.
 */
export const CONCLUSION_REMINDER = [
  '[CONCLUSION] Your last reply closed with `#requestConclusion`, declaring a chapter boundary.',
  'Call mycc_title(title="<under 40 chars>") now to name the chapter you just closed — e.g. mycc_title(title="pinning the img_describe IPC hop").',
  'The banner and window title make long sessions navigable; without a title the chapter stays unnamed.',
  'Use `#requestConclusion` ONLY when a chapter genuinely ends — not for every message. A reply that is still work in progress should end with `#requestContinuation` instead.'
].join('\n');

/**
 * Split a text at its CLOSING registered keyword.
 *
 * Only the closing position counts: a keyword in the middle of the body (or
 * followed by a period, a bracket, another sentence) declares nothing. An
 * unregistered name never matches — the registry is the whole vocabulary.
 */
export function splitEndKeyword(text: string): SplitEndKeyword {
  if (!text.includes('#')) return { body: text };
  const match = CLOSING_RE.exec(text);
  if (!match || !isRegistered(match[1])) return { body: text };
  return { name: match[1], body: text.slice(0, match.index).replace(/\s+$/, '') };
}

/**
 * The keyword this body CLOSES with, or undefined.
 */
export function parseEndKeyword(text: string): { name?: EndKeywordName } {
  const { name } = splitEndKeyword(text);
  return name ? { name } : {};
}

function isRegistered(name: string): name is EndKeywordName {
  return Object.prototype.hasOwnProperty.call(END_KEYWORDS, name);
}
