/**
 * conclusion-keyword.test.ts — `#requestConclusion` end to end.
 *
 * `#requestContinuation` pushes the turn back to work; `#requestConclusion` is
 * its mirror: the reply is a COMPLETED reply that closes a chapter, so it must
 * never hold the turn. What it buys is the next chat — a `conclusion` reminder
 * urging `mycc_title`, written at the declaration so a compaction between this
 * stop and the next PROMPT cannot swallow it.
 *
 * Pinned here:
 *   1. the registry knows the name, and the reminder names the REAL tool
 *      (`mycc_title`) while telling the agent to use the keyword only when
 *      necessary;
 *   2. `registerConclusionKeyword` notes the reminder for main scope only;
 *   3. a reply WITHOUT the keyword registers nothing — the keyword is a
 *      declaration, not a per-turn habit;
 *   4. a repeated declaration leaves exactly one reminder row (`once`
 *      retention, retired by the producer itself).
 */
import { describe, it, expect } from 'vite-plus/test';
import { END_KEYWORDS, CONCLUSION_REMINDER, parseEndKeyword } from '../../utils/end-keyword.js';
import { registerConclusionKeyword } from '../../loop/states/stop.js';
import { REMINDER_POLICY } from '../../loop/states/collect.js';
import type { MachineEnv } from '../../loop/state-machine.js';

function fakeEnv(scope: 'main' | 'teammate' = 'main') {
  const notes: Array<{ category: string; message: string; hookName?: string; topic?: string }> = [];
  const blanked: Array<{ topic: string; keepNewest: number }> = [];
  const env = {
    scope,
    triologue: {
      note: (category: string, message: string, hookName?: string, topic?: string) => {
        notes.push({ category, message, hookName, topic });
      },
      blankNotesByTopic: (topic: string, keepNewest: number) => {
        blanked.push({ topic, keepNewest });
        return 0;
      }
    }
  } as unknown as MachineEnv;
  return { env, notes, blanked };
}

describe('#requestConclusion — registry and reminder text', () => {
  it('is a registered end keyword', () => {
    expect(END_KEYWORDS.requestConclusion).toBe(true);
    expect(parseEndKeyword('Chapter closed. #requestConclusion').name).toBe('requestConclusion');
  });

  it('the reminder tells the agent to name the chapter with mycc_title', () => {
    expect(CONCLUSION_REMINDER).toContain('mycc_title(title=');
    expect(CONCLUSION_REMINDER).toContain('#requestConclusion');
  });

  it('the reminder says the keyword is for chapter ends only', () => {
    expect(CONCLUSION_REMINDER).toContain('ONLY when a chapter genuinely ends');
    expect(CONCLUSION_REMINDER).toContain('#requestContinuation');
  });

  it('has a registered retention policy so the next COLLECT keeps the marker', () => {
    expect(REMINDER_POLICY.conclusion).toBeDefined();
    expect(REMINDER_POLICY.conclusion.retention).toBe('once');
  });
});

describe('registerConclusionKeyword', () => {
  it('notes the conclusion reminder on a declared chapter end', () => {
    const { env, notes } = fakeEnv();
    expect(registerConclusionKeyword(env, 'Shipped it. #requestConclusion')).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ category: 'SYSTEM', topic: 'conclusion' });
    expect(notes[0].message).toBe(CONCLUSION_REMINDER);
  });

  it('retires the previous reminder before noting, so rows do not accumulate', () => {
    const { env, blanked } = fakeEnv();
    registerConclusionKeyword(env, '#requestConclusion');
    expect(blanked).toEqual([{ topic: 'conclusion', keepNewest: 0 }]);
  });

  it('registers nothing without the keyword', () => {
    const { env, notes } = fakeEnv();
    expect(registerConclusionKeyword(env, 'Still working. #requestContinuation')).toBe(false);
    expect(registerConclusionKeyword(env, 'Plain reply.')).toBe(false);
    expect(notes).toHaveLength(0);
  });

  it('ignores teammates: they have no window title to name', () => {
    const { env, notes } = fakeEnv('teammate');
    expect(registerConclusionKeyword(env, '#requestConclusion')).toBe(false);
    expect(notes).toHaveLength(0);
  });
});
