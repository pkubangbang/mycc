/**
 * magic-queries.test.ts — the 魔法查询 catalog: two row kinds over one JSON.
 *
 * `src/web/src/magic-queries.ts` reads `magic-queries.json` through a static
 * import. A row's `mode` is the contract this file pins:
 *
 *   - `send`   (default) — the text is a slash command; it must start with `/`
 *     or it would leave the composer as a chat message.
 *   - `insert` — the text is a prompt template written into the composer; it
 *     must NOT start with `/`, or submitting it would be routed into SLASH,
 *     the opposite of what an insert row promises.
 *
 * The built-in four commands live in `ChatInput.vue` and are merged into the
 * skeleton's groups by the composer shell; the merge is pinned from the
 * component source so a JSON edit can never delete a built-in row. The
 * dialog's insert branch is pinned the same way: `MagicQueryDialog.vue` cannot
 * be imported in node, so its contract is asserted over its source text.
 *
 * DOM-free and dependency-free: runs in node.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseMagicQueryCategories, flattenMagicQueries, MAGIC_QUERY_CATEGORIES } from '../../web/src/magic-queries';

const SHELL_PATH = fileURLToPath(new URL('../../web/src/components/ChatInput.vue', import.meta.url));
const DIALOG_PATH = fileURLToPath(new URL('../../web/src/components/chat-input/MagicQueryDialog.vue', import.meta.url));
const COMPOSER_PATH = fileURLToPath(new URL('../../web/src/components/chat-input/ComposerBox.vue', import.meta.url));

/**
 * Re-derive the shell's merge from the component source.
 *
 * This is the same algorithm `ChatInput.vue` runs; restating it here means the
 * assertions cover the shell's DATA (its rows and groups) rather than a copy
 * of its data.
 */
function builtinRowsFromShell(): Array<{ text: string; editor?: string }> {
  const source = readFileSync(SHELL_PATH, 'utf8');
  const block = source.slice(source.indexOf('const BUILTIN_MAGIC_QUERIES'));
  const body = block.slice(0, block.indexOf('];'));
  const rows: Array<{ text: string; editor?: string }> = [];
  for (const match of body.matchAll(/text:\s*'([^']+)'([\s\S]*?)(?=\n\s*\}|\n\s*\])/g)) {
    const editor = /editor:\s*'([^']+)'/.exec(match[2])?.[1];
    rows.push(editor ? { text: match[1], editor } : { text: match[1] });
  }
  return rows;
}

/** The shell's group assignment, read from the same source. */
function builtinGroupsFromShell(): Array<{ id: string; title: string; rows: string[] }> {
  const source = readFileSync(SHELL_PATH, 'utf8');
  const block = source.slice(source.indexOf('const BUILTIN_GROUPS'));
  const body = block.slice(0, block.indexOf('\n];'));
  return [...body.matchAll(/id:\s*'([^']+)',\s*title:\s*'([^']+)',\s*rows:\s*\[([^\]]*)\]/g)].map((m) => ({
    id: m[1],
    title: m[2],
    rows: [...m[3].matchAll(/'([^']+)'/g)].map((r) => r[1])
  }));
}

/** The shell's merge, over an arbitrary skeleton. */
function mergeBuiltins(
  skeleton: ReturnType<typeof parseMagicQueryCategories>,
  builtins: Array<{ text: string; editor?: string }>,
  groups: Array<{ id: string; title: string; rows: string[] }>
): ReturnType<typeof parseMagicQueryCategories> {
  const out = skeleton.map((category) => ({ ...category, queries: [...category.queries] }));
  for (const { id, title, rows } of groups) {
    let group = out.find((entry) => entry.id === id);
    if (!group) {
      group = { id, title, queries: [] };
      out.push(group);
    }
    for (const builtin of builtins) {
      if (rows.includes(builtin.text)) {
        group.queries.push({
          text: builtin.text,
          description: 'stub',
          mode: 'send',
          ...(builtin.editor ? { editor: builtin.editor as 'auto-commit' } : {})
        });
      }
    }
  }
  return out;
}

describe('parseMagicQueryCategories — a category survives even with zero rows', () => {
  it('keeps an empty category with its id and title', () => {
    const out = parseMagicQueryCategories({ categories: [{ id: 'context', title: '上下文与会话', queries: [] }] });
    expect(out).toEqual([{ id: 'context', title: '上下文与会话', queries: [] }]);
  });

  it('treats a missing queries key as an empty list', () => {
    const out = parseMagicQueryCategories({ categories: [{ id: 'git', title: 'Git' }] });
    expect(out).toHaveLength(1);
    expect(out[0].queries).toEqual([]);
  });

  it('drops a category that has no id or no title', () => {
    const out = parseMagicQueryCategories({
      categories: [
        { id: '', title: 'x', queries: [] },
        { id: 'a', title: '  ', queries: [] }
      ]
    });
    expect(out).toEqual([]);
  });
});

describe('parseMagicQueryCategories — send rows', () => {
  it('keeps a well-formed row in display order and defaults the mode to send', () => {
    const out = parseMagicQueryCategories({
      categories: [
        {
          id: 'c',
          title: 'C',
          queries: [
            { text: '/a', description: 'A' },
            { text: '/b', description: 'B' }
          ]
        }
      ]
    });
    expect(out[0].queries.map((q) => q.text)).toEqual(['/a', '/b']);
    expect(out[0].queries.map((q) => q.mode)).toEqual(['send', 'send']);
  });

  it('drops a send row whose text is not slash-prefixed', () => {
    // Anything without a leading `/` would leave the composer as a chat
    // message, not a command — a send row must not be able to do that.
    const out = parseMagicQueryCategories({
      categories: [{ id: 'c', title: 'C', queries: [{ text: 'compact', description: 'x' }] }]
    });
    expect(out[0].queries).toEqual([]);
  });

  it('drops a row with no description', () => {
    const out = parseMagicQueryCategories({ categories: [{ id: 'c', title: 'C', queries: [{ text: '/a' }] }] });
    expect(out[0].queries).toEqual([]);
  });

  it('keeps a known editor name and drops an unknown one', () => {
    const out = parseMagicQueryCategories({
      categories: [
        {
          id: 'c',
          title: 'C',
          queries: [
            { text: '/auto-commit', description: 'x', editor: 'auto-commit' },
            { text: '/other', description: 'y', editor: 'no-such-editor' }
          ]
        }
      ]
    });
    expect(out[0].queries[0].editor).toBe('auto-commit');
    expect(out[0].queries[1].editor).toBeUndefined();
    expect('editor' in out[0].queries[1]).toBe(false);
  });
});

describe('parseMagicQueryCategories — insert rows', () => {
  it('keeps a template row and marks it insert', () => {
    const out = parseMagicQueryCategories({
      categories: [{ id: 'c', title: 'C', queries: [{ mode: 'insert', text: '请审查这段代码', description: '审查' }] }]
    });
    expect(out[0].queries).toEqual([{ text: '请审查这段代码', description: '审查', mode: 'insert' }]);
  });

  it('drops an insert row whose text starts with a slash', () => {
    // A template that opens with `/` would be executed as a command on submit
    // — the opposite of "insert and let the user finish it".
    const out = parseMagicQueryCategories({
      categories: [{ id: 'c', title: 'C', queries: [{ mode: 'insert', text: '/compact', description: 'x' }] }]
    });
    expect(out[0].queries).toEqual([]);
  });

  it('carries an optional title on any row, and omits it when blank or slashed', () => {
    // A title is the row's display label — never an invocation: a `/` there
    // would make a template row pass for a command it is not.
    const titled = parseMagicQueryCategories({
      categories: [
        {
          id: 'c',
          title: 'C',
          queries: [
            { mode: 'insert', title: ' 五审一修 ', text: '请审查这段代码', description: '审查' },
            { mode: 'insert', title: '   ', text: '另一种模板', description: '另一种' },
            { mode: 'insert', title: '/五审一修', text: '第三种模板', description: '第三种' }
          ]
        }
      ]
    });
    expect(titled[0].queries[0].title).toBe('五审一修');
    expect(titled[0].queries[1]).toEqual({ text: '另一种模板', description: '另一种', mode: 'insert' });
    expect(titled[0].queries[2]).toEqual({ text: '第三种模板', description: '第三种', mode: 'insert' });
  });

  it('treats any unknown mode as send, so a typo cannot silently flip the row', () => {
    const insertish = parseMagicQueryCategories({
      categories: [{ id: 'c', title: 'C', queries: [{ mode: 'Insert', text: '/a', description: 'x' }] }]
    });
    expect(insertish[0].queries[0].mode).toBe('send');
    const dropped = parseMagicQueryCategories({
      categories: [{ id: 'c', title: 'C', queries: [{ mode: 'Insert', text: 'no slash', description: 'x' }] }]
    });
    expect(dropped[0].queries).toEqual([]);
  });
});

describe('parseMagicQueryCategories — order and duplicates', () => {
  it('preserves JSON order and merges a repeated id into the first occurrence', () => {
    const out = parseMagicQueryCategories({
      categories: [
        { id: 'a', title: 'A', queries: [{ text: '/one', description: '1' }] },
        { id: 'b', title: 'B', queries: [] },
        { id: 'a', title: 'A again', queries: [{ text: '/two', description: '2' }] }
      ]
    });
    expect(out.map((c) => c.id)).toEqual(['a', 'b']);
    expect(out[0].title).toBe('A');
    expect(out[0].queries.map((q) => q.text)).toEqual(['/one', '/two']);
  });

  it('returns an empty catalog for a malformed document', () => {
    expect(parseMagicQueryCategories(null)).toEqual([]);
    expect(parseMagicQueryCategories({ categories: 'nope' })).toEqual([]);
    expect(parseMagicQueryCategories({})).toEqual([]);
  });
});

describe('flattenMagicQueries', () => {
  it('walks category order, then row order', () => {
    const categories = parseMagicQueryCategories({
      categories: [
        { id: 'a', title: 'A', queries: [{ text: '/one', description: '1' }] },
        {
          id: 'b',
          title: 'B',
          queries: [
            { text: '/two', description: '2' },
            { mode: 'insert', text: 'template', description: '3' }
          ]
        }
      ]
    });
    expect(flattenMagicQueries(categories).map((q) => q.text)).toEqual(['/one', '/two', 'template']);
  });

  it('is empty for a catalog with only empty categories', () => {
    expect(flattenMagicQueries([{ id: 'a', title: 'A', queries: [] }])).toEqual([]);
  });
});

describe('the catalog is a module, not served data', () => {
  it('magic-queries.ts imports the JSON so Vite parses it into the module graph', () => {
    // `.json` is resolved by rolldown's viteJsonPlugin (registered
    // unconditionally by vite's resolvePlugins), which turns the file into a JS
    // module whose edit is an ordinary module-graph invalidation. Serving the
    // catalog over HTTP instead would place it OUTSIDE that graph: the dev
    // server could never invalidate it and an edit would never reach the page.
    const moduleSource = readFileSync(
      fileURLToPath(new URL('../../web/src/magic-queries.ts', import.meta.url)),
      'utf8'
    );
    expect(moduleSource).toMatch(/^\s*import\s+\w+\s+from\s+'\.\/magic-queries\.json'/m);
    expect(moduleSource).not.toContain('fetch(');
  });

  it('the serve stack does not hand the catalog out as a static file', () => {
    // A served copy would be a second, independent source of the same rows.
    const stackSource = readFileSync(fileURLToPath(new URL('../../serve/serve-web-stack.ts', import.meta.url)), 'utf8');
    expect(stackSource).not.toMatch(/app\.get\('\/magic-queries\.json'/);
  });
});

/**
 * 墓碑 · TOMBSTONE — do not add a test that checks a super prompt's CONTENT.
 *
 * 这里曾按行写断言（某个分类 id 必须在列表里、某段正文必须含某串字），
 * 结果是每次改提示词都要顺手改测试：提示词正文与测试一起动，测试就不再
 * 证明任何事，只把「更新提示词」变成「更新提示词 + 改测试」两处编辑。
 * 已全部删除。
 *
 * 超级提示词的更新必须只涉及 `src/web/src/magic-queries.json` 一个文件。
 * 因此本文件对已发布正文只钉 SHAPE，不钉内容：
 *   - 钉什么：行键唯一、`mode` 与 `/` 前缀的方向、头部数量下限、首节
 *     【交付去向】、末节 【自检】、存在 【流程】/【停止点】——这些是
 *     parse 与 composer 真的依赖的契约。
 *   - 不钉什么：分类 id 与顺序、某条正文里的句子/字段/断言/节数上限、
 *     某行的 `title` 或 `description` 的字面。它们属于作者的编辑空间。
 *
 * 新增一条提示词 = 只改 JSON，本文件零改动。若某个内容断言确实必须存在，
 * 那是因为代码读它；此时先改代码契约，再让测试跟着契约走。
 */
describe('the shipped catalog', () => {
  it('parses to categories that each carry an id and a title', () => {
    expect(MAGIC_QUERY_CATEGORIES.length).toBeGreaterThan(0);
    for (const category of MAGIC_QUERY_CATEGORIES) {
      expect(category.id).not.toBe('');
      expect(category.title).not.toBe('');
      expect(Array.isArray(category.queries)).toBe(true);
    }
  });

  it('has unique category ids (the render key)', () => {
    const ids = MAGIC_QUERY_CATEGORIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has unique row texts across the whole catalog (the row key)', () => {
    const texts = flattenMagicQueries(MAGIC_QUERY_CATEGORIES).map((q) => q.text);
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('carries no built-in slash command: those rows live in the shell, not the JSON', () => {
    const rows = flattenMagicQueries(MAGIC_QUERY_CATEGORIES);
    expect(rows.filter((q) => q.text.startsWith('/'))).toEqual([]);
    expect(rows.every((q) => q.mode === 'insert')).toBe(true);
  });

  it('ships every prompt template as an insert row with its own title', () => {
    // A prompt template is a row whose text is a 超级提示词: it opens with the
    // 「请按…」 heading form and carries a title. Nothing here names a template,
    // so adding one is a JSON edit alone — this test only pins the SHAPE that
    // every template must satisfy.
    const rows = flattenMagicQueries(MAGIC_QUERY_CATEGORIES);
    const templates = rows.filter((q) => q.text.startsWith('请按「'));
    expect(templates.length).toBeGreaterThan(0);
    for (const row of templates) {
      expect(row.mode).toBe('insert');
      expect(row.title).toBeDefined();
      expect(row.title?.startsWith('/')).toBe(false);
      expect(row.text.startsWith('/')).toBe(false);
      // Section headers in order: each on its own line, none empty, and the
      // eleven-section frame the templates share (【流程】 before the closing
      // 【自检】). The exact header LIST is the author's to choose.
      const headers = [...row.text.matchAll(/^【[^】]+】/gm)].map((m) => m[0]);
      expect(headers.length).toBeGreaterThanOrEqual(9);
      expect(headers[0]).toBe('【交付去向】');
      expect(headers.at(-1)).toBe('【自检】');
      expect(headers).toContain('【流程】');
      expect(headers).toContain('【停止点】');
      // A template must carry a stop section and a self-check checklist: the
      // two sections that make it safe to run unattended.
      expect(row.text).toContain('【停止点】');
      expect(row.text).toContain('【自检】');
    }
  });
});

describe('the dialog insert branch — insert writes, never executes', () => {
  const source = readFileSync(DIALOG_PATH, 'utf8');
  const expandBody = source.slice(source.indexOf('function expand('), source.indexOf('function collapse('));

  it('renders an insert row title in the command slot and shows no 插入 badge', () => {
    // The insert row reads like a command entry: optional `title` in the
    // monospace accent slot, description beneath, and no extra badge — the
    // row's own text is the only affordance it needs.
    expect(source).toMatch(/v-else-if="q\.title" class="mq-query">\{\{ q\.title \}\}/);
    expect(source).not.toContain('>插入<');
  });

  it('declares the insertText capability prop', () => {
    expect(source).toMatch(/insertText:\s*\(text:\s*string\)\s*=>\s*void/);
  });

  it('handles an insert row BEFORE the runnable gate and returns without runQuery', () => {
    const insertAt = expandBody.indexOf("q.mode === 'insert'");
    const gateAt = expandBody.indexOf('if (!props.runnable) return;');
    expect(insertAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(-1);
    // Order matters: a runnable gate in front would grey out a row that only
    // writes text.
    expect(insertAt).toBeLessThan(gateAt);
    const insertBranch = expandBody.slice(insertAt, gateAt);
    expect(insertBranch).toContain('props.insertText(q.text)');
    expect(insertBranch).not.toContain('props.runQuery');
  });

  it('disables only send rows, not insert rows', () => {
    expect(source).toMatch(/:disabled="q\.mode !== 'insert' && !props\.runnable"/);
  });
});

describe('the composer exposes a caret-placement hook', () => {
  it('defineExpose includes focusText, which focuses and puts the caret at the end', () => {
    const source = readFileSync(COMPOSER_PATH, 'utf8');
    expect(source).toMatch(/defineExpose\(\{[^}]*focusText/);
    expect(source).toMatch(/el\.setSelectionRange\(end, end\)/);
  });
});

describe('the shell merge — built-in rows survive any skeleton', () => {
  const builtins = builtinRowsFromShell();
  const groups = builtinGroupsFromShell();

  it('declares all four built-in rows with a group for each', () => {
    expect(builtins.map((row) => row.text)).toEqual(['/compact', '/clear', '/reload', '/auto-commit']);
    const assigned = groups.flatMap((group) => group.rows);
    for (const row of builtins) {
      expect(assigned).toContain(row.text);
    }
    // `/auto-commit` is the one row that takes arguments.
    expect(builtins.filter((row) => row.editor === 'auto-commit').map((row) => row.text)).toEqual(['/auto-commit']);
  });

  it('wires the dialog to both capabilities', () => {
    const source = readFileSync(SHELL_PATH, 'utf8');
    expect(source).toMatch(/:run-query="runMagicQuery"/);
    expect(source).toMatch(/:insert-text="insertMagicQuery"/);
  });

  it('inserts into the composer without sending and keeps a typed draft', () => {
    const source = readFileSync(SHELL_PATH, 'utf8');
    const body = source.slice(source.indexOf('function insertMagicQuery'), source.indexOf('\n}', source.indexOf('function insertMagicQuery')));
    expect(body).toContain('text.value = base ? `${base}\\n\\n${t}` : t');
    expect(body).toContain('focusText()');
    expect(body).not.toContain('sendMagicQuery');
  });

  it('places every built-in under its own group when the skeleton names it', () => {
    const merged = mergeBuiltins(MAGIC_QUERY_CATEGORIES, builtins, groups);
    const placed = merged
      .flatMap((category) => category.queries.map((q) => `${category.id}:${q.text}`))
      .filter((entry) => entry.includes(':/'));
    expect(placed).toEqual(['context:/compact', 'context:/clear', 'program:/reload', 'git:/auto-commit']);
  });

  it('appends a missing group instead of dropping its built-in rows', () => {
    const merged = mergeBuiltins([], builtins, groups);
    expect(merged.map((category) => category.id)).toEqual(['context', 'program', 'git']);
    expect(flattenMagicQueries(merged).map((q) => q.text)).toEqual(['/compact', '/clear', '/reload', '/auto-commit']);
  });

  it('keeps skeleton rows ahead of the built-in rows of the same group', () => {
    const skeleton = parseMagicQueryCategories({
      categories: [{ id: 'context', title: '上下文与会话', queries: [{ text: '/future', description: 'f' }] }]
    });
    const merged = mergeBuiltins(skeleton, builtins, groups);
    expect(merged.find((c) => c.id === 'context')?.queries.map((q) => q.text)).toEqual([
      '/future',
      '/compact',
      '/clear'
    ]);
  });

  it('does not mutate the imported skeleton', () => {
    const before = MAGIC_QUERY_CATEGORIES.map((category) => category.queries.length);
    mergeBuiltins(MAGIC_QUERY_CATEGORIES, builtins, groups);
    expect(MAGIC_QUERY_CATEGORIES.map((category) => category.queries.length)).toEqual(before);
  });
});
