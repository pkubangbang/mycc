/**
 * QuestionDock layout — ONE full-width coloured rectangle, no wrapper.
 *
 * Pinned contracts:
 *  - the dock element IS the coloured box: `.question-dock` carries the amber
 *    surface, spans the full width (`width: 100%`, no gutter, square corners)
 *    and holds the icon, sender, brief, count and the optional "next question"
 *    control directly. There is no inner `.dock-strip`, so the strip can never
 *    read as a card inside a card;
 *  - the rectangle is the dialog's click target (role="button" + keydown) and
 *    the dialog lives in a modal, so a queue of N questions still occupies one
 *    row;
 *  - it carries no warning glyph — the amber surface already marks a pending
 *    question, and an alert triangle on every queued question read as an error
 *    banner.
 *
 * Source-level contract test: the repository has no Vue SFC renderer, so the
 * rendered geometry is asserted against the component's own markup and
 * stylesheet (see `question-dock.test.ts` for the same approach).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '../../web/src/components/QuestionDock.vue'), 'utf8');

/** The body of one top-level rule, e.g. `.question-dock { … }`. */
function rule(selector: string): string {
  const start = source.indexOf(selector + ' {');
  expect(start, `rule ${selector} must exist`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('}', start);
  return source.slice(start + selector.length + 2, end);
}

describe('QuestionDock layout — one full-width rectangle', () => {
  it('paints the surface on the strip itself, with no nested dock wrapper', () => {
    const strip = rule('.dock-strip');
    expect(strip).toMatch(/background:/);
    expect(strip).toMatch(/border-bottom:/);
    // No second coloured box: the wrapper class must not exist at all.
    expect(source).not.toMatch(/class="question-dock"/);
    expect(source).not.toMatch(/\.question-dock\s*\{/);
  });

  it('spans the full width with square corners', () => {
    const dock = rule('.dock-strip');
    expect(dock).toMatch(/width:\s*100%/);
    expect(dock).toMatch(/border-radius:\s*0/);
    // A gutter would inset the bar; the rectangle is a band of the composer.
    expect(dock).not.toMatch(/padding:\s*[\d.]+px\s+1[6-9]px\s/);
  });

  it('holds the icon, sender, brief, count and the next-question button', () => {
    const start = source.indexOf('class="dock-strip"');
    const body = source.slice(start, source.indexOf('</div>', start));
    expect(body).toMatch(/class="dock-icon"/);
    expect(body).toMatch(/class="dock-who"/);
    expect(body).toMatch(/class="dock-brief"/);
    expect(body).toMatch(/class="dock-count"/);
    // The attribute and the v-if sit on the same element, in either order.
    const next = source.slice(source.indexOf('class="dock-next"') - 200, source.indexOf('class="dock-next"') + 200);
    expect(next).toMatch(/v-if="entries\.length\s*>\s*1"/);
  });

  it('is the dialog click target and carries no warning glyph', () => {
    const start = source.indexOf('class="dock-strip"');
    const body = source.slice(start, source.indexOf('</div>', start));
    expect(body).toMatch(/role="button"/);
    expect(body).toMatch(/@click="openDialog"/);
    expect(body).not.toMatch(/⚠/);
  });
});
