/**
 * Tests for stop-priority.ts — the `#requestPriority` STOP consumer.
 *
 * Covers the verdict parser (tri-state replace semantics, fail-closed on
 * malformed shapes) and the apply path against a real Todo module, including
 * the two edge cases: an empty current list that the verdict CREATES, and a
 * replace:true with an empty items array that CLEARS the list.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parsePriorityVerdict, applyPriorityVerdict } from '../../loop/states/stop-priority.js';
import type { PriorityVerdict } from '../../loop/states/stop-priority.js';
import { Todo } from '../../context/shared/todo.js';

/** Minimal MachineEnv stub: only ctx.todo / ctx.core.brief / triologue.note are touched by apply. */
function makeEnv(todo: Todo) {
  const notes: string[] = [];
  const briefs: string[] = [];
  return {
    env: {
      scope: 'main',
      ctx: {
        todo,
        core: { brief: (_level: string, _tool: string, msg: string) => briefs.push(msg) }
      },
      triologue: {
        note: (_cat: string, msg: string) => notes.push(msg),
        blankNotesByTopic: (_topic: string, _keep: number) => 0
      }
    } as never,
    notes,
    briefs
  };
}

describe('parsePriorityVerdict', () => {
  it('parses replace:false and leaves items empty', () => {
    expect(parsePriorityVerdict('{"replace": false, "reason": "ok"}')).toEqual({
      replace: false,
      items: [],
      reason: 'ok'
    });
  });

  it('parses replace:true with recreated items', () => {
    const v = parsePriorityVerdict(
      '{"replace": true, "items": [{"name": "fix bug", "note": "urgent"}, {"name": "docs", "pinned": true, "preventStop": "lint clean"}]}'
    );
    expect(v.replace).toBe(true);
    expect(v.items).toHaveLength(2);
    expect(v.items[1]).toEqual({ name: 'docs', pinned: true, preventStop: 'lint clean' });
  });

  it('parses replace:true with an empty items array as CLEAR (not malformed)', () => {
    expect(parsePriorityVerdict('{"replace": true, "items": []}')).toEqual({ replace: true, items: [] });
  });

  it('fail-closes to replace:false on replace:true without an items array', () => {
    expect(parsePriorityVerdict('{"replace": true}').replace).toBe(false);
  });

  it('fail-closes to replace:false when every item is unusable (never a silent clear)', () => {
    // A non-empty array that parses to nothing (every item lacked a name — the
    // checker emitted "title", or a bare number) is a malformed answer, not an
    // instruction to empty the list: applying it would clear the whole table.
    for (const raw of [
      '{"replace": true, "items": [{"note": "x"}]}',
      '{"replace": true, "items": [{"note": "x"}, 42]}'
    ]) {
      expect(parsePriorityVerdict(raw)).toEqual({ replace: false, items: [] });
    }
  });

  it('fail-closes on non-JSON, non-object, and garbage', () => {
    expect(parsePriorityVerdict('').replace).toBe(false);
    expect(parsePriorityVerdict('not json at all').replace).toBe(false);
    expect(parsePriorityVerdict('{"replace": "yes"}').replace).toBe(false);
    expect(parsePriorityVerdict('[1,2]').replace).toBe(false);
  });

  it('extracts the first {...} block from noisy output', () => {
    const v = parsePriorityVerdict('Sure! {"replace": true, "items": [{"name": "a"}]} done');
    expect(v.replace).toBe(true);
    expect(v.items[0].name).toBe('a');
  });

  it('skips malformed items but keeps valid ones', () => {
    const v = parsePriorityVerdict('{"replace": true, "items": [{"note": "no name"}, {"name": "ok"}, 42]}');
    expect(v.items).toEqual([{ name: 'ok' }]);
  });
});

describe('applyPriorityVerdict', () => {
  it('replaces the list in priority order and re-pins guards', () => {
    const todo = new Todo();
    todo.createTodo('old item');
    const { env, notes, briefs } = makeEnv(todo);
    const verdict: PriorityVerdict = {
      replace: true,
      items: [
        { name: 'blocking fix' },
        { name: 'guarded item', pinned: true, preventStop: 'tests pass' }
      ]
    };
    applyPriorityVerdict(env, verdict);
    const items = todo.getItems();
    expect(items.map((i) => i.name)).toEqual(['blocking fix', 'guarded item']);
    expect(items[1].pinned).toBe(true);
    expect(items[1].preventStop).toBe('tests pass');
    expect(todo.getPreventStopTodos()).toHaveLength(1);
    expect(notes[0]).toContain('#requestPriority');
    expect(briefs[0]).toContain('blocking fix'); // todo_update brief for the WebUI card
  });

  it('edge case: empty current list + replace:true creates the list from scratch', () => {
    const todo = new Todo();
    const { env } = makeEnv(todo);
    applyPriorityVerdict(env, { replace: true, items: [{ name: 'new tracked work' }] });
    expect(todo.getItems().map((i) => i.name)).toEqual(['new tracked work']);
  });

  it('edge case: replace:true with empty items clears the list', () => {
    const todo = new Todo();
    todo.createTodo('done thing');
    const { env, briefs } = makeEnv(todo);
    applyPriorityVerdict(env, { replace: true, items: [], reason: 'all complete' });
    expect(todo.getItems()).toEqual([]);
    expect(briefs[0]).toBe('No todos.');
  });
});

describe('STOP ordering — the audit runs AFTER the letterbox', () => {
  // `presentResult` prints `triologue.getMessagesRaw().at(-1)` regardless of
  // role, and the audit's SYSTEM note becomes the last message. Running the
  // audit first therefore replaced the model's reply in the terminal letterbox
  // with the audit summary (terminal-only loss: the journal still carried it).
  // Pinned over the handler source, the same way the shell/dialog contracts are
  // pinned elsewhere: handleStop needs a live agent loop to import.
  it('calls presentResult() before reconcileTodoPriority()', () => {
    const source = readFileSync(fileURLToPath(new URL('../../loop/states/stop.ts', import.meta.url)), 'utf8');
    const present = source.indexOf('presentResult(triologue);\n\n    await reconcileTodoPriority(');
    expect(present).toBeGreaterThan(-1);
    // No earlier audit call may precede the letterbox in the main path.
    const firstAudit = source.indexOf('await reconcileTodoPriority(env, chat.assistantContent)');
    expect(firstAudit).toBeGreaterThan(present);
  });
});
