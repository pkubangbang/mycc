/**
 * QuestionDock's ask list is a projection of the server-owned pending-ask
 * prop. Pin that projection as reactive: the dock remains mounted while the
 * queue changes, so a one-time map would strand later asks behind stale cards.
 *
 * This is a source-level contract test, matching the approach used by the
 * neighboring web layout tests; the repository does not install a Vue SFC
 * component-test renderer.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(
  resolve(__dirname, '../../web/src/components/QuestionDock.vue'),
  'utf8',
);

describe('QuestionDock pending-ask projection', () => {
  it('derives entries reactively from the current asks prop', () => {
    expect(source).toMatch(/import\s*\{[^}]*computed[^}]*\}\s*from\s*'vue'/);
    expect(source).toMatch(
      /const\s+entries\s*=\s*computed<DockEntry\[]>\(\(\)\s*=>\s*props\.asks\.map\(/,
    );
    expect(source).not.toMatch(
      /const\s+entries\s*:\s*DockEntry\[\]\s*=\s*props\.asks\.map\(/,
    );
  });

  it('renders from the reactive projection', () => {
    expect(source).toMatch(/v-if="entries\.length\s*>\s*0"/);
    expect(source).toMatch(/v-for="entry in entries"/);
  });
});
