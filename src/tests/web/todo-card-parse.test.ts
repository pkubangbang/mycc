/**
 * todo-card-parse.test.ts — pin the todo-line contract the web card consumes.
 *
 * TodoCard.vue builds its display by parsing the `printTodoList()` text that a
 * `todo_create` / `todo_update` / `todo_pinning` log row carries, so the
 * renderer (src/context/shared/todo.ts) and the parser (TodoCard.vue) must
 * agree on WHERE the `[pinned]` tag sits — not merely that it exists.
 *
 * The parser strips the checkbox marker first and then matches the tag
 * POSITIONALLY at the start of the remaining body, which is what keeps a todo
 * whose NAME mentions "[pinned]" from being rendered as pinned. A substring
 * test (`includes('[pinned]')`) or a tag emitted anywhere but that slot would
 * desync silently: the terminal still shows a pin while the card reports
 * pinned=false.
 *
 * These are SOURCE-LEVEL assertions (the SFC is read as text), the same
 * pattern as team-card-clearance.test.ts: the .vue component is outside the
 * vitest include glob and `parseTodos` is not exported, so a behavioural test
 * is not reachable without wiring @vitejs/plugin-vue. What we pin is that the
 * positional contract exists — the exact bug class a refactor to `includes()`
 * reintroduces.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Todo } from '../../context/shared/todo.js';

const card = readFileSync(
  resolve(__dirname, '../../web/src/components/TodoCard.vue'),
  'utf8'
);

describe('TodoCard parse contract', () => {
  it('matches the pin tag positionally at the start of the marker-stripped body', () => {
    // The marker is stripped into `body`, and the tag is tested ANCHORED.
    expect(card).toContain("trimmed.replace(/^\\[[ xX]\\]\\s*/, '')");
    expect(card).toContain('const pinned = /^\\[pinned\\]\\s*/.test(body);');
  });

  it('does not fall back to a substring test (a name mentioning [pinned] would false-positive)', () => {
    expect(card).not.toContain("includes('[pinned]')");
  });

  it('is fed by renderer output that puts the tag between the marker and the id', () => {
    const todo = new Todo();
    const a = todo.createTodo('Task A');
    todo.pinTodo(a.id, a.hash, true);

    const line = todo.printTodoList().split('\n')[1].trim();
    // After the marker, the tag, then the `N. name` body — the shape the
    // positional parser was written against.
    const body = line.replace(/^\[[ xX]\]\s*/, '');
    expect(body.startsWith('[pinned] ')).toBe(true);
    expect(body).toMatch(/^\[pinned\] \d+\. /);
  });
});
