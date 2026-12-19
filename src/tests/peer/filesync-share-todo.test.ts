/**
 * filesync-share-todo.test.ts — the filesync populator's "pinned reminder must
 * never be lost" contract.
 *
 * A bound share is invisible to the LLM unless a pinned todo names its folder,
 * and `ctx.todo.clear()` (a /clear, the todo editor, or the #requestPriority
 * rebuild) empties the list WITHOUT closing the sync engine. `bind()` therefore
 * runs the pin populator on BOTH paths — a live engine (the cleared-todo case)
 * and a fresh one — and the populator re-creates the reminder when its cached
 * handle points at a todo that no longer exists. Each half alone leaves the
 * reminder lost: without the live-engine call nothing re-pins after a clear,
 * and without the populator self-heal a stale cached id short-circuits it.
 *
 * Source-text assertions (no engine, no share), the same way the shell/dialog
 * contracts are pinned elsewhere: both files need a live share to import.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MANAGER_PATH = fileURLToPath(new URL('../../peer/filesync/manager.ts', import.meta.url));
const CONTEXT_PATH = fileURLToPath(new URL('../../context/parent-context.ts', import.meta.url));

/** The brace-matched body of `bind(share)`. */
function bindBody(source: string): string {
  const start = source.indexOf('bind(share: string): FilesEngine {');
  expect(start).toBeGreaterThan(-1);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error('unbalanced bind() body');
}

/** The populator hook's body, from its declaration to the next hook. */
function pinHookBody(source: string): string {
  const start = source.indexOf('pinShareTodo: (share, rootDir) => {');
  expect(start).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf('unpinShareTodo:', start));
}

describe('filesync bind — the pinned share reminder survives a todo clear', () => {
  const body = bindBody(readFileSync(MANAGER_PATH, 'utf8'));

  it('pins on BOTH paths: a live engine and a freshly started one', () => {
    const calls = body.match(/this\.hooks\.pinShareTodo\?\.\(share, e\.root\)/g) ?? [];
    expect(calls).toHaveLength(2);
    // The live-engine call must sit INSIDE the `if (e) {` branch that precedes
    // the engine construction — that branch is the only code that runs after a
    // todo clear (clear() keeps the engine alive, so bind() takes it).
    const live = body.indexOf('if (e) {');
    const construct = body.indexOf('new FilesEngine(');
    const first = body.indexOf('this.hooks.pinShareTodo?.(share, e.root)');
    expect(live).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(live);
    expect(first).toBeLessThan(construct);
  });

  it('is idempotent: the populator reuses a live reminder and rebuilds a cleared one', () => {
    const block = pinHookBody(readFileSync(CONTEXT_PATH, 'utf8'));
    // A live cached handle re-asserts first (no duplicate row) …
    expect(block).toContain('const existing = this.filesyncTodoIds.get(share);');
    expect(block).toContain('if (existing) {');
    // … and when the handle is stale the row is found BY NAME and reused, so a
    // second resync cannot create a duplicate pinned ghost …
    expect(block).toContain('this.todoModule.getItems().find(');
    expect(block).toContain('this.todoModule.updateTodo(');
    // … with create as the last resort only.
    expect(block).toContain('this.todoModule.createTodo(');
  });
});
