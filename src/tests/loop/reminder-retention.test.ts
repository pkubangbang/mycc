/**
 * reminder-retention.test.ts - cadence + retention as loop-owned policy.
 *
 * Replaces fold-notes.test.ts / fold-notes-integration.test.ts: staleness is no
 * longer projected away at READ time (the fold is deleted); it is BLANKED in
 * place by the COLLECT-owned sweep, keyed on the note's retention TOPIC.
 * See docs/loop/reminder-retention.md §4 and §9.
 */

import { describe, it, expect, beforeEach } from 'vite-plus/test';
import { Triologue } from '../../loop/triologue.js';
import { saveTranscript } from '../../loop/triologue/compact.js';
import { REMINDER_POLICY, nudgeEvery, sweepReminders, MAX_NUDGE_EVERY } from '../../loop/states/collect.js';
import { VOID_PLACEHOLDER } from '../../loop/triologue/store.js';
import type { MachineEnv } from '../../loop/state-machine.js';
import type { Message } from '../../types.js';
import { setSessionContext } from '../../config.js';
import { buildPlanBasePrompt } from '../../loop/prompts/lead.js';
import {
  buildOutputBehaviorDigest,
  OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING,
  OUTPUT_BEHAVIOR_DIGEST_MARKER
} from '../../loop/prompts/common.js';
import { EXCLUDED_NOTE_CATEGORIES } from '../../session/restoration.js';
import * as fs from 'fs';
import * as path from 'path';

/** A minimal MachineEnv whose only used surface is `triologue`. */
function envFor(triologue: Triologue): MachineEnv {
  return { triologue } as unknown as MachineEnv;
}

function makeTriologue(): Triologue {
  return new Triologue({ onMessage: () => {}, tokenThreshold: 50000, resultThreshold: 100000 });
}

function contents(messages: readonly Message[]): string[] {
  return messages.map((m) => (typeof m.content === 'string' ? m.content : ''));
}

/** A row is "blanked" when its prefix survives but its payload does not. */
function isBlanked(m: Message): boolean {
  return typeof m.content === 'string' && m.content.endsWith(VOID_PLACEHOLDER);
}

describe('retention sweep', () => {
  let triologue: Triologue;
  beforeEach(() => {
    triologue = makeTriologue();
  });

  it('keep leaves every row intact, however many assistant rows follow', () => {
    triologue.note('MAIL', 'first mail', undefined, 'mail');
    triologue.agent('done');
    triologue.agent('done again');
    triologue.note('MAIL', 'second mail', undefined, 'mail');
    sweepReminders(envFor(triologue), new Set());
    const rows = triologue.getMessagesRaw();
    expect(rows.some(isBlanked)).toBe(false);
    expect(contents(rows)).toContain('[MAIL] first mail');
    expect(contents(rows)).toContain('[MAIL] second mail');
  });

  it('once keeps exactly the newest row and only when the topic was replaced', () => {
    triologue.note('NUDGE', 'Update your todos. - [ ] a', undefined, 'todo');
    const [oldRow] = triologue.getMessagesRaw();

    // Not replaced this round: nothing is swept.
    sweepReminders(envFor(triologue), new Set());
    expect(isBlanked(oldRow)).toBe(false);

    // Replaced: the older copy goes, the new one stays.
    triologue.note('NUDGE', 'Update your todos. - [x] a', undefined, 'todo');
    sweepReminders(envFor(triologue), new Set(['todo']));
    const rows = triologue.getMessagesRaw();
    expect(isBlanked(oldRow)).toBe(true);
    expect(isBlanked(rows[rows.length - 1])).toBe(false);
    expect(rows[rows.length - 1].content).toBe('[NUDGE] Update your todos. - [x] a');
  });

  /**
   * `zero` on the `behavior` topic: exactly ONE LLM call of life. In the round
   * that REPLACED it the older copy is EVICTED (removed, not tombstoned) and
   * the fresh row survives its own pass; in a round that did not replace it the
   * stale copy is evicted. This is the bug this test locks: the old
   * `keepNewest = 0` branch blanked the fresh row in its own pass, so a
   * per-turn reminder could never reach the model twice — or at all.
   */
  // The "survives its own pass" half of `zero`: `replaced` is filled only by
  // the caller-local `replaceTopic` closure inside `handleCollect`, so the
  // tests below drive it by passing the topic in the `replaced` set directly.
  // The counterpart rule is audited at the emit site: every `zero` producer
  // must call `replaceTopic`, never `noteTopic` (the `team` bug: it used
  // `noteTopic` and its snapshot was blanked in the pass that wrote it).
  it('zero in a replacing round evicts the OLDER copy and keeps the fresh one', () => {
    triologue.note('NUDGE', 'Output Behavior v1', undefined, 'behavior');
    const [oldRow] = triologue.getMessagesRaw();

    triologue.note('NUDGE', 'Output Behavior v2', undefined, 'behavior');
    sweepReminders(envFor(triologue), new Set(['behavior']));

    const rows = triologue.getMessagesRaw();
    // The old row is gone from the carried context entirely — not blanked.
    expect(rows.includes(oldRow)).toBe(false);
    expect(isBlanked(oldRow)).toBe(false);
    // The fresh copy is untouched and still reachable.
    expect(contents(rows)).toContain('[NUDGE] Output Behavior v2');
  });

  it('zero in a non-replacing round evicts the stale copy', () => {
    triologue.note('NUDGE', 'Output Behavior v1', undefined, 'behavior');
    const [row] = triologue.getMessagesRaw();
    sweepReminders(envFor(triologue), new Set());
    expect(triologue.getMessagesRaw().includes(row)).toBe(false);
  });

  it('eviction falls back to a tombstone when the hole would leave assistant→assistant', () => {
    // assistant / note / assistant: removing the note would put two assistant
    // rows side by side, which stricter providers reject.
    triologue.agent('first');
    const firstAssistant = triologue.getMessagesRaw()[0];
    triologue.note('NUDGE', 'Output Behavior squeezed', undefined, 'behavior');
    triologue.agent('second');
    sweepReminders(envFor(triologue), new Set());

    const rows = triologue.getMessagesRaw();
    expect(rows.length).toBe(3);
    expect(rows[0]).toBe(firstAssistant);
    // The row survived structurally, but its content carries no rule text.
    expect(isBlanked(rows[1])).toBe(true);
    expect(contents(rows)).not.toContain('[NUDGE] Output Behavior squeezed');
  });

  it('a hole keeps length and every surviving TRUE index stable', () => {
    triologue.note('MAIL', 'mail one', undefined, 'mail');
    triologue.note('NUDGE', 'Output Behavior v1', undefined, 'behavior');
    triologue.agent('after the note');
    const before = triologue.length;
    const assistantRow = triologue.at(2);

    sweepReminders(envFor(triologue), new Set());

    // Length is unchanged and the trailing row kept its TRUE-array index —
    // the property wrap-up marks, title anchors and archive fingerprints need.
    expect(triologue.length).toBe(before);
    expect(triologue.at(2)).toBe(assistantRow);
    expect(triologue.getMessagesRaw().length).toBe(before - 1);
  });

  it('todo and peer do not evict each other (separate topics, same category)', () => {
    triologue.note('NUDGE', 'todo list', undefined, 'todo');
    triologue.note('NUDGE', 'peer routing', undefined, 'peer');
    const [todoRow, peerRow] = triologue.getMessagesRaw();
    triologue.note('NUDGE', 'todo list v2', undefined, 'todo');
    sweepReminders(envFor(triologue), new Set(['todo']));
    expect(isBlanked(todoRow)).toBe(true);
    expect(isBlanked(peerRow)).toBe(false);
  });

  it('never touches a note that carries no topic (compatibility rule)', () => {
    triologue.note('NUDGE', 'unregistered producer nudge');
    const [row] = triologue.getMessagesRaw();
    sweepReminders(envFor(triologue), new Set(Object.keys(REMINDER_POLICY)));
    expect(isBlanked(row)).toBe(false);
    expect(row.content).toBe('[NUDGE] unregistered producer nudge');
  });

  it('preserves length, object identity and role sequence; keeps the [CATEGORY] prefix', () => {
    // `once` topic: the stale row is BLANKED in place, so every row object and
    // the hole-filtered view stay exactly as they were.
    triologue.note('NUDGE', 'old todo', undefined, 'todo');
    triologue.agent('working');
    triologue.note('NUDGE', 'new todo', undefined, 'todo');
    const before = triologue.getMessagesRaw().slice();
    const rolesBefore = before.map((m) => m.role);

    sweepReminders(envFor(triologue), new Set(['todo']));

    const after = triologue.getMessagesRaw();
    expect(after.length).toBe(before.length);
    expect(after.map((m) => m.role)).toEqual(rolesBefore);
    for (let i = 0; i < before.length; i++) expect(after[i]).toBe(before[i]); // same OBJECTS
    expect(before[0].content.startsWith('[NUDGE] ')).toBe(true);
    expect(isBlanked(before[0])).toBe(true);
    // The EXACT shape: prefix preserved, payload replaced by the bare marker.
    // No topic echo and no prose — the lead prompt teaches this literal.
    expect(before[0].content).toBe(`[NUDGE] ${VOID_PLACEHOLDER}`);
    expect(before[0].content).not.toContain('todo');
    expect(VOID_PLACEHOLDER).toBe('<void />');
  });

  it('recomputes tokenCount on a blanking round and leaves it alone otherwise', () => {
    triologue.note('NUDGE', 'x'.repeat(400), undefined, 'todo');
    triologue.note('NUDGE', 'y'.repeat(400), undefined, 'todo');

    const before = triologue.getTokenCount();
    // Non-replacing round: `once` is silent, `zero` has nothing stale, `keep`
    // is untouched — so nothing is reclaimed and tokenCount must not move.
    sweepReminders(envFor(triologue), new Set());
    expect(triologue.getTokenCount()).toBe(before);

    // Replacing round: the older todo row is blanked, which reclaims budget.
    sweepReminders(envFor(triologue), new Set(['todo']));
    expect(triologue.getTokenCount()).toBeLessThan(before);
  });
});

describe('the blanked prefix is the row\'s own category, not a constant', () => {
  /**
   * `blankAt` slices the prefix out of the row's EXISTING content, so the
   * `[CATEGORY] ` half of every placeholder is whatever the emitter stamped on
   * that row. A shared literal here would relabel rows and break the two
   * prefix readers (hint-round's analyzer, restoration's readback) for every
   * category except the one hard-coded.
   */
  it('keeps NUDGE / SYSTEM / HINT prefixes distinct through one sweep', () => {
    const triologue = makeTriologue();
    // Three `once` topics whose categories all differ.
    triologue.note('NUDGE', 'todo body', undefined, 'todo');
    triologue.note('SYSTEM', 'stop gate body', undefined, 'preventstop');
    triologue.note('HINT', 'hint body', undefined, 'hint');
    const [todoRow, stopRow, hintRow] = triologue.getMessagesRaw();

    // Replace only `todo`; the other two are blanked by the producer-owned
    // path instead, so each category gets blanked here explicitly.
    triologue.note('NUDGE', 'todo body v2', undefined, 'todo');
    sweepReminders(envFor(triologue), new Set(['todo']));

    expect(todoRow.content).toBe(`[NUDGE] ${VOID_PLACEHOLDER}`);
    // `preventstop` / `hint` are `once` / `keep`; blank them via the primitive
    // the sweep would call, to prove the prefix travels with each row.
    triologue.blankNotesByTopic('preventstop', 0);
    expect(stopRow.content).toBe(`[SYSTEM] ${VOID_PLACEHOLDER}`);
    triologue.blankNotesByTopic('hint', 0);
    expect(hintRow.content).toBe(`[HINT] ${VOID_PLACEHOLDER}`);
  });

  it('a row with no [CATEGORY] prefix degrades to the bare marker', () => {
    const triologue = makeTriologue();
    // No emitter category: content that cannot be parsed into a prefix.
    triologue.note('NUDGE', 'bare body', undefined, 'todo');
    const [row] = triologue.getMessagesRaw();
    row.content = 'bare body with no tag';
    triologue.blankNotesByTopic('todo', 0);
    expect(row.content).toBe(VOID_PLACEHOLDER);
  });
});

describe('topic metadata is memory-only', () => {
  it('never reaches the provider view (allow-list drops it)', () => {
    const triologue = makeTriologue();
    triologue.note('NUDGE', 'todo list', undefined, 'todo');
    for (const m of triologue.getMessages()) expect(m.meta).toBeUndefined();
    // ...while the in-memory row still carries it for the sweep.
    expect(triologue.getMessagesRaw()[0].meta).toEqual({ topic: 'todo' });
  });

  it('never reaches the journal copy handed to onMessage', () => {
    let seen: Message | undefined;
    const triologue = new Triologue({
      onMessage: (msg: Message) => {
        if (msg.role === 'user') seen = msg;
      },
      tokenThreshold: 50000,
      resultThreshold: 100000
    });
    triologue.note('NUDGE', 'todo list', undefined, 'todo');
    expect(seen?.meta).toBeUndefined();
  });

  it('never reaches the compaction snapshot JSONL', async () => {
    const sid = 'reminder-retention-test';
    setSessionContext(sid);
    const triologue = makeTriologue();
    triologue.note('NUDGE', 'todo list', undefined, 'todo');
    const file = saveTranscript(triologue.getMessagesRaw());
    try {
      // saveTranscript opens the write stream ASYNCHRONOUSLY — poll until the
      // flushed file is readable, then assert on it and delete it.
      const readFlushed = async (): Promise<string> => {
        for (let i = 0; i < 100; i++) {
          try {
            const text = fs.readFileSync(file, 'utf-8');
            if (text.trimEnd().endsWith('}')) return text;
          } catch {
            /* not flushed yet */
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`transcript never flushed: ${file}`);
      };
      const text = await readFlushed();
      const lines = text.trim().split('\n');
      expect(lines.some((l) => l.includes('"meta"'))).toBe(false);
      expect(lines.some((l) => l.includes('[NUDGE] todo list'))).toBe(true);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('is carried through DEFERRAL so a mid-batch note keeps its topic', () => {
    const triologue = makeTriologue();
    triologue.agent('', [{ id: 'c1', function: { name: 'bash', arguments: {} } } as never]);
    triologue.note('NUDGE', 'deferred todo', undefined, 'todo'); // deferred: ledger open
    expect(triologue.getMessagesRaw().some((m) => m.content === '[NUDGE] deferred todo')).toBe(false);
    triologue.tool('bash', 'ok', 'c1'); // ledger closes → replay
    const replayed = triologue.getMessagesRaw().find((m) => m.content === '[NUDGE] deferred todo');
    expect(replayed?.meta).toEqual({ topic: 'todo' });
  });
});

describe('cadence registry', () => {
  it('clamps every cadence to MAX_NUDGE_EVERY', () => {
    for (const topic of Object.keys(REMINDER_POLICY)) {
      const every = nudgeEvery(topic);
      if (every !== undefined) expect(every).toBeLessThanOrEqual(MAX_NUDGE_EVERY);
    }
  });

  it('gives no cadence to event topics and no policy to unregistered topics', () => {
    expect(nudgeEvery('mail')).toBeUndefined();
    expect(nudgeEvery('hook')).toBeUndefined();
    expect(nudgeEvery('not-a-topic')).toBeUndefined();
  });

  it('keeps hook retention at keep (content-probed by hook/sequence.ts)', () => {
    expect(REMINDER_POLICY.hook.retention).toBe('keep');
  });

  it('registers the Output Behavior restatement as a per-turn zero NUDGE', () => {
    expect(REMINDER_POLICY.behavior).toEqual({ category: 'NUDGE', every: 1, retention: 'zero' });
    expect(nudgeEvery('behavior')).toBe(1);
  });
});

describe('restoration readback skips infrastructure notes', () => {
  it('the STORED row opens with the constant marker the readback filter keys on', () => {
    // note() prepends the category, so the row as persisted is the digest body
    // behind `[NUDGE] ` — that full string is what the marker names.
    const digest = buildOutputBehaviorDigest();
    expect(digest.startsWith(OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING)).toBe(true);
    expect(`[NUDGE] ${digest}`.startsWith(OUTPUT_BEHAVIOR_DIGEST_MARKER)).toBe(true);
  });

  it('the body opening is self-contained — heading AND its terminating colon', () => {
    // The readback matches this constant literally, so an opening that stops
    // mid-heading (leaving the colon to be glued on by the builder) would make
    // every identity check a prefix guess.
    expect(OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING).toBe('Output Behavior (restated, no repeating):');
    expect(buildOutputBehaviorDigest().split('\n')[0]).toBe(OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING);
    expect(buildOutputBehaviorDigest()).not.toContain('):' + '\n[Output Behavior');
  });

  it('a LEGACY row without the category prefix is still recognised', () => {
    // Rows written before the marker absorbed `[NUDGE] ` carry the bare body;
    // restoration.ts falls back to the body opening for exactly those.
    const legacyRow = buildOutputBehaviorDigest();
    expect(legacyRow.startsWith(OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING)).toBe(true);
    expect(legacyRow.startsWith(OUTPUT_BEHAVIOR_DIGEST_MARKER)).toBe(false);
  });

  it('EXCLUDED_NOTE_CATEGORIES still names the per-turn reminder tags', () => {
    // `toContain` on an array is a vitest-only matcher; the plain loop keeps
    // the assertion independent of the matcher's type narrowing.
    for (const tag of ['NUDGE', 'REMINDER']) {
      expect((EXCLUDED_NOTE_CATEGORIES as readonly string[]).includes(tag)).toBe(true);
    }
  });
});

describe('Output Behavior sandwich', () => {
  it('is NOT DRY: the tail is an independent, compact artifact', () => {
    const tail = buildOutputBehaviorDigest();
    // One prefix, owned by the emitter: note() supplies `[<category>] ` and the
    // digest body opens with its own heading — never a second `[NUDGE]`.
    expect(tail.startsWith(OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING)).toBe(true);
    expect(OUTPUT_BEHAVIOR_DIGEST_MARKER.startsWith('[NUDGE] ')).toBe(true);
    // The four rules a model actually forgets mid-turn ride every call…
    expect(tail).toContain("Reply in the user's language.");
    expect(tail).toContain('File IO: prefer read_file/write_file/edit_file over bash');
    expect(tail).toContain('#requestContinuation');
    expect(tail).toContain('#requestConclusion');
    expect(tail).toContain('Otherwise end plain');
    expect(tail).toContain('Conclusion first');
    // …and nothing else: the tail must not grow back into a head summary.
    expect(tail).not.toContain('dilemma');
    expect(tail).not.toContain('BEFORE / AFTER');
    expect(tail).not.toContain('Provide your evidence');
  });

  it('carries NO [NUDGE] prefix — triologue.note() owns the category prefix', () => {
    // One prefix, owned by the emitter: a digest that repeats it renders
    // `[NUDGE] [NUDGE] …` on every row AND stops matching the marker the /load
    // readback compares against.
    const digest = buildOutputBehaviorDigest();
    expect(digest.startsWith('[NUDGE]')).toBe(false);
    expect(digest.startsWith(OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING)).toBe(true);
    const stored = `[NUDGE] ${digest}`;
    expect(stored.startsWith(OUTPUT_BEHAVIOR_DIGEST_MARKER)).toBe(true);
    expect(stored.match(/\[NUDGE\]/g)).toHaveLength(1);
  });

  it('is delivered in plan mode too (the head is not only in buildCommonSections)', () => {
    expect(buildPlanBasePrompt(process.cwd())).toContain('## Output Behavior');
  });
});
