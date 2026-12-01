/**
 * QuestionDock is the webui surface for pending TEAMMATE QUESTIONS only
 * (docs/question-dock-prototype.md §3.4, decision A). A lead-side ask is a
 * blocking card in the chat log and must never reach this dock.
 *
 * Pinned contracts:
 *  - the ONLY prop is `questions`; there is no ask queue to project (a leak
 *    of one here is pinned NEGATIVELY);
 *  - entries are derived with `computed(...)`, never assigned once — the dock
 *    stays mounted while the queue changes;
 *  - the surface is ONE dock line plus a modal answer dialog: a queue of N
 *    questions must not render N cards above the composer;
 *  - the selection is tracked by entry ID, never by index (an index points at a
 *    different entry once the queue shrinks, submitting an answer to the wrong
 *    question);
 *  - an empty answer is submit-able exactly where the question allows it
 *    (`onEnter === ''`), never as a blanket rule.
 *
 * This is a source-level contract test, matching the approach used by the
 * neighboring web layout tests; the repository does not install a Vue SFC
 * component-test renderer.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '../../web/src/components/QuestionDock.vue'), 'utf8');

describe('QuestionDock scope — teammate questions only', () => {
  it('takes exactly one capability prop: the question queue', () => {
    expect(source).toMatch(/defineProps<\{\s*questions:\s*PendingQuestion\[\]\s*\}>/);
    // Decision A, pinned negatively: no ask prop, no ask projection.
    expect(source).not.toMatch(/PendingAsk/);
    expect(source).not.toMatch(/props\.asks/);
    expect(source).not.toMatch(/askQueue/);
  });

  it('derives entries reactively from the current props', () => {
    expect(source).toMatch(/import\s*\{[^}]*computed[^}]*\}\s*from\s*'vue'/);
    expect(source).toMatch(/const\s+entries\s*=\s*computed<[^>]*>/);
    expect(source).not.toMatch(/const\s+entries\s*:\s*\w+\[\]\s*=/);
  });
});

describe('QuestionDock surface shape', () => {
  it('renders one dock line for the whole queue instead of one card per entry', () => {
    // The line exists while anything is pending…
    expect(source).toMatch(/v-if="entries\.length\s*>\s*0"/);
    // …and it is a single full-width rectangle, not a v-for over every entry.
    expect(source).toMatch(/class="dock-strip"/);
    expect(source).not.toMatch(/v-for="entry in entries"/);
  });

  it('shows the queue counter and a next-question switcher on the line', () => {
    // The strip carries the queue size as a badge and the optional switcher.
    expect(source).toMatch(/class="dock-count"/);
    expect(source).toMatch(/class="dock-next"/);
    expect(source).toMatch(/v-if="entries\.length\s*>\s*1"/);
  });

  it('puts the full question and its answer box in a modal dialog', () => {
    expect(source).toMatch(/import\s+ModalShell\s+from\s+'\.\/common\/ModalShell\.vue'/);
    expect(source).toMatch(/<ModalShell/);
    expect(source).toMatch(/dialogOpen/);
    // The dialog body renders exactly ONE entry (`current`), never the list.
    expect(source).toMatch(/v-if="current"/);
    expect(source).toMatch(/class="q-answer"/);
  });

  it('tracks the active entry by id so a shrinking queue cannot mis-target an answer', () => {
    expect(source).toMatch(/const\s+activeId\s*=\s*ref<number \| null>/);
    expect(source).toMatch(/activeId\.value\s*=\s*list\[0\]!\.id/);
    // Guard: never select by positional binding.
    expect(source).not.toMatch(/activeIndex/);
  });
});

describe('QuestionDock answer semantics', () => {
  it('allows an empty answer only where the question declares one', () => {
    expect(source).toMatch(/options\?\.onEnter === ''/);
    // A free-text submit is gated on text ONLY when the entry forbids empty.
    expect(source).toMatch(/!allowEmpty\.value\s*&&\s*!text\.trim\(\)/);
  });

  it('submits through the server-owned question-answer frame, with no optimistic removal', () => {
    expect(source).toMatch(/chatApi\.sendQuestionAnswer\(/);
    expect(source).not.toMatch(/questionQueue\.value\s*=/);
  });
});
