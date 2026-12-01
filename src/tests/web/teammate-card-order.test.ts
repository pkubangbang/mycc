/**
 * TeammateCard setup ORDER — `watch(visible, …)` must not be evaluated before
 * `visible` is declared.
 *
 * Pinned contract: the pin-clearing watcher takes `visible` as its FIRST
 * argument, which is evaluated at setup time. Declaring the watcher above the
 * `const visible = computed(...)` throws
 * "Cannot access 'visible' before initialization" during `setup()`; Vue aborts
 * the mount, so App applies `has-team-card` (the class lives on the parent) and
 * the panel silently never appears while teammates exist.
 *
 * A source-level order assertion is the only check that catches this: the
 * error is a TDZ at runtime, invisible to types, and the repository has no Vue
 * SFC renderer. See `question-dock.test.ts` for the same approach.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '../../web/src/components/TeammateCard.vue'), 'utf8');

describe('TeammateCard — setup declaration order', () => {
  it('declares `visible` before the watcher that reads it', () => {
    const visibleDecl = source.search(/const\s+visible\s*=\s*computed/);
    const watcher = source.search(/watch\(\s*visible\s*,/);
    expect(visibleDecl, '`const visible = computed(...)` must exist').toBeGreaterThan(-1);
    expect(watcher, '`watch(visible, …)` must exist').toBeGreaterThan(-1);
    expect(visibleDecl).toBeLessThan(watcher);
  });

  it('gates the panel on the grouped teammates only', () => {
    // The card's own visibility is data-driven; the parent's v-if is the
    // second gate and both read the same store array.
    expect(source).toMatch(/v-else-if="grouped\.all\.length > 0"/);
  });
});
