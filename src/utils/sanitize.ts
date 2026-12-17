/**
 * sanitize.ts - String sanitization utilities
 */

/**
 * Convert a title to a safe identifier for use in node IDs
 * - Converts spaces and slashes to dashes
 * - Removes special characters but preserves Unicode letters (CJK, etc.), numbers, and dots
 * - Collapses multiple dashes
 * - Removes leading/trailing dashes
 *
 * @param title - The title to sanitize
 * @returns Safe identifier string (lowercase, dash-separated, dots preserved)
 */
export function safeNodeId(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s/]+/g, '-') // Convert spaces and slashes to dashes
    .replace(/[^\p{L}\p{N}_.-]/gu, '') // Remove special chars but keep letters/numbers/dashes/underscores/dots
    .replace(/-+/g, '-') // Collapse multiple dashes
    .replace(/^-|-$/g, ''); // Remove leading/trailing dashes
}

/**
 * The path segment a node's TITLE contributes to its id — the ONE authority for
 * that fact, used by every writer (compile, patch replay) and every reader
 * (`findChild` in get-node.ts, `canonicalPathOf` / `collectPaths` / `rebuildPatches`
 * in patch-jsonl.ts).
 *
 * `safeNodeId` alone is not total: a title made only of characters it strips (e.g.
 * "✔") normalizes to the EMPTY string, which is not a path segment — used raw it
 * would build `id === '/'` at top level (the ROOT's own id) or `parent/` when
 * nested, and a reader re-deriving the segment would look for '' and find nothing.
 * Falling back to a non-empty segment keeps such a node addressable EVERYWHERE, but
 * only because the readers call THIS function too: an id segment no resolver can
 * reproduce is the same defect with a different spelling.
 */
export function nodeSegment(title: string): string {
  const safe = safeNodeId(title);
  if (safe !== '') return safe;
  const raw = title.trim();
  if (raw.length === 0) return 'untitled';
  const slug = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : `section-${hashOf(raw)}`;
}

/** Short stable digest of a string (djb2, base36) — used only for id uniqueness. */
export function hashOf(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

/**
 * The suffix a sibling keeps when a `base`-titled node already occupies `base`.
 */

/**
 * The sibling segment of ONE node among its siblings, given the segments already
 * taken by earlier siblings.
 *
 * `nodeSegment` is not injective — `safeNodeId` lowercases, so `Dup` and `DUP` both
 * yield `dup` — and two children with one id are not two nodes to any reader
 * (`findChild` answers with the FIRST match). The suffix therefore goes into the
 * ID only (`dup`, `dup-2`, …); titles stay exactly as authored, because a title is
 * what `recall` shows.
 *
 * The rule is ORDER-STABLE and derived from the siblings already seen, so the
 * writer (compile's `build_children`, patch replay's `add`) and the reader
 * (`findChild`) can both reproduce it: the reader walks a parent's children in
 * order, takes each child's segment with this same function, and looks for the one
 * the incoming path named. That is why this lives here, next to `nodeSegment`, and
 * not in either caller.
 */
export function siblingSegment(title: string, taken: ReadonlySet<string>): string {
  const base = nodeSegment(title);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Every segment a parent's children occupy, in order (the reader's view). */
export function siblingSegments(titles: readonly string[]): string[] {
  const taken = new Set<string>();
  return titles.map((title) => {
    const segment = siblingSegment(title, taken);
    taken.add(segment);
    return segment;
  });
}
