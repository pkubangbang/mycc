/**
 * magic-queries.ts — the 魔法查询 catalog, grouped by category.
 *
 * The DATA lives in `magic-queries.json` next to this file, so adding or
 * retiring a row is a JSON edit that needs no component change. It is imported
 * as a MODULE, and that import is load-bearing: Vite resolves `.json` through
 * rolldown's `viteJsonPlugin` (registered unconditionally in
 * `vite/src/node/plugins/index.ts`), which parses the file into a JS module
 * whose edit is an ordinary module-graph invalidation. The catalog must stay on
 * that path — serving it as raw data over HTTP puts it OUTSIDE the module
 * graph, where the dev server cannot invalidate it and an edit is never picked
 * up. This module is the only place that reads the catalog: it validates the
 * shape once at module load and the composer shell hands the result to
 * <MagicQueryDialog>, which renders group by group.
 *
 * A row has exactly two effects, and `mode` names which one:
 *   • `send`   (default) — the text goes out through the ordinary input path
 *     (PROMPT → SLASH), so whether a command can run on THIS backend is the
 *     slash handler's own call; the client never mirrors it.
 *   • `insert` — the text is written into the composer for the user to finish
 *     editing and submit. Nothing executes on the click, so an insert row is
 *     never gated on the slash window. Its text is a PROMPT TEMPLATE and
 *     therefore must not start with `/` (that would make it a command).
 *
 * DOM-free and dependency-free: unit-tested in node.
 *
 * The catalog ships as MODULE DATA and is re-read in place on an edit through
 * the HMR boundary at the bottom of this file — not through a fetch, and not by
 * a full page reload.
 */
import { shallowRef } from 'vue';

/** How a row's click lands. */
export type MagicQueryMode = 'send' | 'insert';

/** A category of rows in the 魔法查询 dialog. */
export interface MagicQueryCategory {
  /** Stable slug used as the render key, e.g. `context`. */
  id: string;
  /** Heading printed above the rows, e.g. `上下文与会话`. */
  title: string;
  /** Rows in this category, in display order. May be empty. */
  queries: MagicQuery[];
}

/** A row in the 魔法查询 dialog. */
export interface MagicQuery {
  /** The text this row acts on: a slash command when sent, a prompt template
   *  when inserted. Unique across the whole catalog (it is the render key). */
  text: string;
  /**
   * The row's display title, rendered in the row's headline slot (the same
   * monospace accent style a slash command uses) so the row reads as an entry
   * point. Absent = the row has no title line. It must NEVER start with `/`:
   * a slash there would make a template row pass for a command it is not.
   */
  title?: string;
  /** One-line human explanation shown next to the text. */
  description: string;
  /** What the click does. Absent = `send`. */
  mode?: MagicQueryMode;
  /**
   * Present when the command takes ARGUMENTS: the row expands into an editor
   * instead of submitting immediately. The name selects the editor shape, so
   * a second argument-taking command does not need a boolean of its own.
   */
  editor?: 'auto-commit';
}

/** The editors a row may name. Any other value is dropped at load. */
const EDITOR_NAMES = new Set<string>(['auto-commit']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One raw row, normalized — or `null` when it cannot be rendered.
 *
 * A `send` row must carry a `/`-prefixed text (anything else would go out as a
 * chat message). An `insert` row must NOT start with `/`, or the text it drops
 * into the composer would be routed into SLASH on submit — the opposite of an
 * insert row's contract. Both need a description, the row's only explanation.
 */
function parseQuery(raw: unknown): MagicQuery | null {
  if (!isRecord(raw)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  const mode: MagicQueryMode = raw.mode === 'insert' ? 'insert' : 'send';
  if (!text || !description) return null;
  if (mode === 'send' && !text.startsWith('/')) return null;
  if (mode === 'insert' && text.startsWith('/')) return null;
  const editor = typeof raw.editor === 'string' && EDITOR_NAMES.has(raw.editor) ? raw.editor : undefined;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const row: MagicQuery = { text, description, mode };
  // A title is a LABEL, never an invocation: a `/` there would let a template
  // row pass for a command (and be copied back as one), so it is dropped whole
  // — rewriting it would silently invent a title the author never wrote.
  if (title && !title.startsWith('/')) row.title = title;
  if (editor === 'auto-commit') row.editor = editor;
  return row;
}

/**
 * The catalog from a raw JSON document.
 *
 * Keeps a category with zero rows: an empty category is the documented state of
 * a placeholder group, and dropping it would silently delete a heading the
 * author put there. Categories whose `id` repeats are merged in first-seen
 * order, so the render key stays unique.
 */
export function parseMagicQueryCategories(raw: unknown): MagicQueryCategory[] {
  const source = isRecord(raw) && Array.isArray(raw.categories) ? raw.categories : [];
  const out: MagicQueryCategory[] = [];
  const byId = new Map<string, MagicQueryCategory>();
  for (const entry of source) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    if (!id || !title) continue;
    let category = byId.get(id);
    if (!category) {
      category = { id, title, queries: [] };
      byId.set(id, category);
      out.push(category);
    }
    const queries = Array.isArray(entry.queries) ? entry.queries : [];
    for (const item of queries) {
      const parsed = parseQuery(item);
      if (parsed) category.queries.push(parsed);
    }
  }
  return out;
}

/** Flat view of the catalog, in category then display order. */
export function flattenMagicQueries(categories: readonly MagicQueryCategory[]): MagicQuery[] {
  return categories.flatMap((category) => category.queries);
}

import catalog from './magic-queries.json';

/** The catalog the dialog lists. Order = category order in the JSON. */
export const MAGIC_QUERY_CATEGORIES: MagicQueryCategory[] = parseMagicQueryCategories(catalog);

/**
 * The live catalog ref. A consumer reads `.value` and re-renders when it
 * changes; the JSON's own HMR update below is the only writer.
 */
export const magicQueryCatalog = shallowRef<MagicQueryCategory[]>(MAGIC_QUERY_CATEGORIES);

// HMR BOUNDARY FOR THE CATALOG.
//
// Without an `accept`, a change to `magic-queries.json` is answered by Vite's
// only remaining option: a FULL page reload (nothing under src/web self-accepts).
// The catalog is DATA, so it does not need that — accepting the JSON update
// here swaps the parsed rows in place, leaving the mounted app, the socket and
// the conversation untouched.
//
// The callback form receives the updated module. Vite's dev module graph
// invalidates this module too (`magic-queries.ts` imports the JSON), so the
// accept is registered on the JSON dependency and this module re-executes with
// the new rows — `shallowRef` keeps identity stable for the consumers that
// already captured it.
if (import.meta.hot) {
  import.meta.hot.accept('./magic-queries.json', (updated) => {
    const next = (updated as { default?: unknown } | undefined)?.default;
    magicQueryCatalog.value = parseMagicQueryCategories(next);
  });
}

/** Whether the catalog has nothing to show at all. */
export const MAGIC_QUERIES_EMPTY = flattenMagicQueries(MAGIC_QUERY_CATEGORIES).length === 0;
