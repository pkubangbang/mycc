/**
 * QuestionDock's entry list is a projection of the server-owned pending-ask
 * and pending-question props. Pin that projection as reactive: the dock remains
 * mounted while the queue changes, so a one-time map would strand later asks
 * behind stale cards.
 *
 * Pinned contracts:
 *  - entries are derived with `computed(...)`, never assigned once;
 *  - BOTH queues project into the same surface (teammate questions must have a
 *    webui answer path — render-nowhere was the P0 "invisible ask" defect);
 *  - a `notice` ask renders buttons and is submit-able with an empty answer
 *    (its correct answer is ''), so its submit is not gated on non-empty text.
 *
 * This is a source-level contract test, matching the approach used by the
 * neighboring web layout tests; the repository does not install a Vue SFC
 * component-test renderer.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '../../web/src/components/QuestionDock.vue'), 'utf8');

describe('QuestionDock entry projection', () => {
  it('derives entries reactively from the current props', () => {
    expect(source).toMatch(/import\s*\{[^}]*computed[^}]*\}\s*from\s*'vue'/);
    expect(source).toMatch(/const\s+entries\s*=\s*computed<DockEntry\[\]>/);
    expect(source).not.toMatch(/const\s+entries\s*:\s*DockEntry\[\]\s*=/);
  });

  it('projects BOTH the ask queue and the teammate question queue', () => {
    expect(source).toMatch(/props\.asks\.map\(/);
    expect(source).toMatch(/props\.questions/);
  });

  it('renders from the reactive projection', () => {
    expect(source).toMatch(/v-if="entries\.length\s*>\s*0"/);
    expect(source).toMatch(/v-for="entry in entries"/);
  });

  it('renders a notice ask as a button, and lets an empty answer submit', () => {
    // Button kinds render choices and submit an explicit value with no text.
    expect(source).toMatch(/entry\.askKind\s*!==\s*'input'/);
    expect(source).toMatch(/submitValue\(entry\.id,\s*c\.value\)/);
    // A free-text submit is gated on text ONLY when the entry forbids empty.
    expect(source).toMatch(/allowEmpty/);
  });
});
