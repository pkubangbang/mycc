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
 * infer. The STOP gate's Verified Ending is the first consumer: it runs only
 * when the reply ends with `#requestContinuation`, i.e. when the model itself
 * declares "not finished". The system then audits a DECLARED state instead of
 * guessing one on every turn end.
 *
 * WHERE THE KEYWORD GOES
 * ----------------------
 * The keyword stays in the model's context verbatim (it is the model's own
 * declaration and a signal for the gate), and stays in the JOURNAL verbatim
 * (journal is a faithful record of what the model emitted). It is stripped
 * ONLY on the display surfaces — terminal and WebUI — where it is noise. See
 * docs/loop/end-keyword.md.
 *
 * ADDING A KEYWORD: add one entry to END_KEYWORDS. The grammar, the stripping
 * and the closing-token scan all read this table, so nothing else changes.
 */

/**
 * The closed registry. A `#word` NOT listed here is ordinary text (a hashtag,
 * a shebang, an issue reference) and is neither detected nor stripped.
 */
export const END_KEYWORDS = {
  /**
   * "I am not finished — keep working." Arms the Verified Ending STOP guard
   * (src/loop/states/stop-prevent-stop.ts).
   */
  requestContinuation: true
} as const;

export type EndKeywordName = keyof typeof END_KEYWORDS;

/**
 * Shape of one keyword occurrence: `#` + an identifier, NOT preceded by a word
 * character (so `foo#bar` is not a keyword) and NOT followed by an identifier
 * character (so `#abc-def` matches only `#abc`).
 */
const KEYWORD_RE = /(?<![\w#])#([A-Za-z_][A-Za-z0-9_]*)/g;

/** The closing token: the keyword is the LAST non-whitespace content. */
const CLOSING_RE = /(?<![\w#])#([A-Za-z_][A-Za-z0-9_]*)\s*$/;

/**
 * The keyword this body CLOSES with, or undefined.
 *
 * Only the closing position counts: a keyword in the middle of the body (or
 * followed by a period, a bracket, another sentence) declares nothing. An
 * unregistered name never matches — the registry is the whole vocabulary.
 */
export function parseEndKeyword(text: string): { name?: EndKeywordName } {
  if (!text.includes('#')) return {};
  const match = CLOSING_RE.exec(text);
  if (!match) return {};
  const name = match[1];
  if (!isRegistered(name)) return {};
  return { name };
}

/**
 * Remove every REGISTERED keyword occurrence from a text before DISPLAY.
 *
 * Removes all occurrences, not only the closing one: a mid-body keyword is
 * grammatically inert (it declares nothing) but is still machinery the user
 * should not read. Unregistered `#word` tokens are left untouched.
 */
export function stripEndKeywords(text: string): string {
  if (!text.includes('#')) return text;
  const stripped = text.replace(KEYWORD_RE, (whole, name: string) => (isRegistered(name) ? '' : whole));
  if (stripped === text) return stripped;
  // Drop the whitespace the removal leaves behind at the end of the line, so a
  // display line never ends with stray spaces where the keyword was.
  return stripped
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
}

function isRegistered(name: string): name is EndKeywordName {
  return Object.prototype.hasOwnProperty.call(END_KEYWORDS, name);
}
