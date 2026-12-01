/**
 * clipboard.ts — put text on the clipboard and report whether it ACTUALLY
 * landed.
 *
 * The verdict matters because the caller renders it to the user: a panel that
 * says "已复制" over a clipboard it never touched is worse than no copy button
 * at all. `navigator.clipboard.writeText` returns no value, so it cannot be the
 * signal on its own; `execCommand('copy')` can, and it is the only route that
 * works without transient user activation.
 *
 * Order:
 *   1. Legacy path FIRST when `execCommand` exists — synchronous, inside the
 *      click handler, and truthful: it returns false when the document has no
 *      focus or the browser denies the clipboard.
 *   2. `navigator.clipboard.writeText` only when the legacy API is absent, or
 *      as a retry after the legacy path reported failure (a browser may block
 *      `execCommand` but grant the async API to a real user gesture).
 *
 * Reaching the async path last is what keeps the verdict honest: no path can
 * report success while another path has proved failure. If both refuse, the
 * answer is false.
 *
 * `doc`/`nav` are injectable so the decision table is unit-testable — no
 * headless browser grants a clipboard.
 */

/** The pre-Clipboard-API copy route: a selected hidden textarea + `copy`. */
export function legacyCopy(text: string, doc: Document = document): boolean {
  const ta = doc.createElement('textarea');
  ta.value = text;
  // Off-screen but still focusable: `display: none` and `visibility: hidden`
  // both make the element unselectable, and execCommand would copy nothing.
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.opacity = '0';
  doc.body.appendChild(ta);
  try {
    ta.select();
    ta.setSelectionRange(0, text.length);
    return doc.execCommand('copy');
  } catch {
    return false;
  } finally {
    doc.body.removeChild(ta);
  }
}

/** Copy `text`, resolving to whether the copy verifiably happened. */
export async function writeClipboardVerified(
  text: string,
  doc: Document = document,
  nav: Navigator = navigator
): Promise<boolean> {
  if (typeof doc.execCommand === 'function') {
    if (legacyCopy(text, doc)) return true;
  }
  try {
    if (nav.clipboard?.writeText) {
      await nav.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* denied — fall through to the failure verdict */
  }
  return false;
}
