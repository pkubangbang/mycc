/**
 * submitted-text.ts - "is this projected row the text I typed?"
 *
 * The WebUI pushes an optimistic echo carrying the RAW compose text, while a
 * history row is projected on the server through `stripAnsi(…)` (serve-history.ts)
 * and keeps the text verbatim — a CLOSING tailslug included. Display strips
 * that one declaration at RENDER time (MessageItem draws the body + a capsule
 * tag), so the projection is a pure text pass and the data structure stays a
 * plain content string. Echo matching must therefore compare the same text on
 * both sides, which is why the key below removes the closing tailslug from BOTH.
 *
 * Kept DOM-free and dependency-free so both the page and the test suite can use
 * it without pulling Node globals into the browser bundle. The regexes mirror
 * `stripAnsi` (src/serve/serve-utils.ts) and the CLOSING rule of `splitTailSlug`
 * (src/utils/tail-slug.ts); a change to either projection must change this too.
 */

const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC = /\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g;
const ANSI_ESC = /\x1b[@-Z\\-_]/g;

// A `#token` is machinery only when it is REGISTERED as a tailslug AND it is the
// closing content. This list is the registry's membership as the projection
// sees it (src/utils/tail-slug.ts END_TAIL_SLUGS); an unregistered `#123` issue
// reference, or a registered tailslug quoted inside prose, is user text and must
// keep matching.
const REGISTERED_TAIL_SLUGS = new Set(['requestContinuation', 'requestConclusion', 'requestPriority']);
// MUST stay byte-identical in behaviour to CLOSING_RE in src/utils/tail-slug.ts:
// this is the client's copy of the server's rule, so a tail accepted there and
// refused here makes the echo miss its durable row (a duplicated user bubble).
// The tail is `\s*` for the same reason stated there — a narrow class silently
// drops CRLF, a space-only trailing line, NO-BREAK SPACE, IDEOGRAPHIC SPACE and
// form feed.
const CLOSING_TAIL_SLUG = /(?<![\w#])#([A-Za-z_][A-Za-z0-9_]*)\s*$/;

export function stripAnsiForDisplay(text: string): string {
  /* oxlint-disable no-control-regex */
  return text.replace(ANSI_CSI, '').replace(ANSI_OSC, '').replace(ANSI_ESC, '');
  /* oxlint-enable no-control-regex */
}

export function stripTailSlugsForDisplay(text: string): string {
  if (!text.includes('#')) return text;
  const match = CLOSING_TAIL_SLUG.exec(text);
  if (!match || !REGISTERED_TAIL_SLUGS.has(match[1])) return text;
  return text.slice(0, match.index).replace(/\s+$/, '');
}

/**
 * The text a projected row would carry for this raw submission, tailslug aside.
 */
export function normalizeSubmittedText(text: string): string {
  return stripTailSlugsForDisplay(stripAnsiForDisplay(text)).trim();
}

/**
 * The tailslug this text CLOSES with, or null — the display contract for the
 * capsule tag.
 *
 * Mirrors CLOSING_RE in src/utils/tail-slug.ts: only the closing position
 * counts, and only a REGISTERED name is a declaration. The WebUI runs this at
 * render time so the projection and the wire stay a plain content string.
 */
export function closingTailSlug(text: string): string | null {
  if (!text.includes('#')) return null;
  const match = CLOSING_TAIL_SLUG.exec(text);
  if (!match || !REGISTERED_TAIL_SLUGS.has(match[1])) return null;
  return match[1];
}

/**
 * The text to DRAW for a rendered declaration: the content minus its ONE
 * closing tailslug, so the capsule tag does not repeat the token the prose
 * already contains. Anything else is returned untouched — a tailslug quoted
 * mid-prose, an unregistered `#token`, a body without a declaration.
 */
export function bodyWithoutTailSlug(text: string): string {
  return stripTailSlugsForDisplay(text);
}

/**
 * Does a projected history row carry the SAME text the user submits?
 *
 * The echo is never rewritten — only matched against the projection.
 */
export function sameSubmittedText(projected: string, echoed: string | undefined): boolean {
  if (echoed === undefined) return false;
  return normalizeSubmittedText(projected) === normalizeSubmittedText(echoed);
}
