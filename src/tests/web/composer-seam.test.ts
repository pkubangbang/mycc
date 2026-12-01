/**
 * The composer's top edge has exactly ONE rule.
 *
 * Pinned contract: the visible top border belongs to the composer shell
 * (`.chat-input`, `border-top`). The drag handle is a transparent hit area on
 * top of it — if it paints its own bar, the question dock sitting directly
 * above gets a SECOND line under it (a seam across the composer) and the
 * handle's -3px pull makes that line dip below the strip's rounded corner.
 *
 * Source-level check: the failure is purely visual, so the stylesheet is the
 * contract (the repository has no Vue SFC renderer). See
 * `question-dock-layout.test.ts` for the same approach.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '../../web/src/components/ChatInput.vue'), 'utf8');

/** The body of one top-level rule, e.g. `.input-resize-handle { … }`. */
function rule(selector: string): string {
  const start = source.indexOf(selector + ' {');
  expect(start, `rule ${selector} must exist`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('}', start);
  return source.slice(start + selector.length + 2, end);
}

describe('Composer top edge — one rule only', () => {
  it('keeps the visible rule on the shell', () => {
    expect(rule('.chat-input')).toMatch(/border-top:\s*1px solid/);
  });

  it('leaves the drag handle transparent', () => {
    // A painted handle is the seam. Match the declaration, not the comments
    // that explain why it must stay transparent.
    expect(rule('.input-resize-handle')).toMatch(/background:\s*transparent/);
    expect(rule('.input-resize-handle')).not.toMatch(/background:\s*var\(--border-color\)/);
  });

  it('does not restyle the handle on hover', () => {
    // The old hover state painted a second line on pointer-over.
    expect(source).not.toMatch(/\.input-resize-handle:hover[\s\S]{0,80}background:\s*var\(--accent\)/);
  });
});
