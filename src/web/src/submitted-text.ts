/**
 * submitted-text.ts - "is this projected row the text I typed?"
 *
 * The WebUI pushes an optimistic echo carrying the RAW compose text, while a
 * history row is projected on the server through `stripAnsi(stripEndKeywords(…))`
 * (serve-history.ts). The end-keyword strip is not cosmetic: `#requestContinuation`
 * and the other registered tokens are typed by the USER, so a send ending in one
 * produces a durable row WITHOUT it. Comparing raw strings misses the page's own
 * send and renders that prompt twice — the echo re-appended at the tail beside
 * the journaled row.
 *
 * Kept DOM-free and dependency-free so both the page and the test suite can use
 * it without pulling Node globals into the browser bundle. The regexes mirror
 * `stripAnsi` (src/serve/serve-utils.ts) and `stripEndKeywords`
 * (src/utils/end-keyword.ts); a change to either projection must change this too.
 */

const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC = /\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g;
const ANSI_ESC = /\x1b[@-Z\\-_]/g;

// A `#token` is machinery only when it is REGISTERED as an end keyword. This
// list is the registry's membership as the projection sees it (src/utils/
// end-keyword.ts END_KEYWORDS); an unregistered `#123` issue reference is user
// text and must keep matching.
const REGISTERED_KEYWORDS = new Set(['requestContinuation']);

export function stripAnsiForDisplay(text: string): string {
  /* oxlint-disable no-control-regex */
  return text.replace(ANSI_CSI, '').replace(ANSI_OSC, '').replace(ANSI_ESC, '');
  /* oxlint-enable no-control-regex */
}

export function stripEndKeywordsForDisplay(text: string): string {
  if (!text.includes('#')) return text;
  const stripped = text.replace(/#([A-Za-z][A-Za-z0-9_-]*)/g, (whole, name: string) =>
    REGISTERED_KEYWORDS.has(name) ? '' : whole
  );
  if (stripped === text) return stripped;
  return stripped
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
}

/** The text a projected row would carry for this raw submission. */
export function normalizeSubmittedText(text: string): string {
  return stripEndKeywordsForDisplay(stripAnsiForDisplay(text)).trim();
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
