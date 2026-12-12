/**
 * chatlog-render.test.ts - ChatLog.vue's off-screen rendering rules
 *
 * The chat log already bounds how many rows EXIST (the x / t window in
 * collapse-state.ts). These assertions pin the second, rendering-only layer:
 * rows outside the live tail skip layout/paint, while every scrolling
 * behaviour the component implements keeps its inputs unchanged.
 *
 * Source-level on purpose: the rules are CSS + one template binding, and the
 * behaviours they must not disturb (scroll anchoring, "↑ prev", tail follow)
 * are exercised against the real DOM in the browser, not in node.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SOURCE = readFileSync(resolve(__dirname, '../../web/src/components/ChatLog.vue'), 'utf8');

describe('ChatLog off-screen row rendering', () => {
  it('declares the recent-row count the tail exemption is measured in', () => {
    // Must be a plain module-scope const: `<script setup>` rejects ES module
    // exports, and the SFC compiler fails the whole page on one.
    expect(SOURCE).not.toMatch(/export\s+const\s+RECENT_ROWS/);
    expect(SOURCE).toMatch(/^const RECENT_ROWS = \d+;$/m);
    const count = Number(/^const RECENT_ROWS = (\d+);$/m.exec(SOURCE)![1]);
    // A tail that is too short would let the streaming row be skipped.
    expect(count).toBeGreaterThanOrEqual(1);
  });

  it('marks exactly the newest RECENT_ROWS rows as recent', () => {
    expect(SOURCE).toMatch(
      /'is-recent':\s*index >= visibleMessages\.length - RECENT_ROWS/
    );
    expect((SOURCE.match(/'is-recent':/g) ?? []).length).toBe(1);
  });

  it('skips layout and paint only for rows outside the recent tail', () => {
    // The wrapper is display:contents and generates no box, so containment
    // MUST sit on its child; on the wrapper it would be silently inert.
    const rule = /\.chat-msg-row:not\(\.is-recent\)\s*>\s*\*\s*\{([^}]*)\}/.exec(SOURCE);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/content-visibility:\s*auto/);
    // `auto <size>` remembers the last rendered height: a row scrolling back
    // into view must not resize the list under the user.
    expect(rule![1]).toMatch(/contain-intrinsic-size:\s*auto\s+[\d.]+px/);
    // The base rule must stay box-less, or data-msg-key lookup (scroll
    // anchoring) and the display:contents row contract break.
    const base = /\.chat-msg-row\s*\{([^}]*)\}/.exec(SOURCE);
    expect(base).not.toBeNull();
    expect(base![1]).toMatch(/display:\s*contents/);
    expect(base![1]).not.toMatch(/content-visibility/);
  });

  it('keeps the scroll-anchoring, jump and tail-follow hooks untouched', () => {
    // Scroll anchoring locates a row by data-msg-key and measures its first
    // child (a display:contents wrapper has no box).
    expect(SOURCE).toMatch(/\[data-msg-key=/);
    expect(SOURCE).toMatch(/firstElementChild/);
    // Jump-to-previous-await targets a row by the same key.
    expect(SOURCE).toMatch(/scrollIntoView\(\{ block: 'start' \}\)/);
    // Tail follow is unchanged: the window stays the last (capacity + tailBuffer).
    expect(SOURCE).toMatch(/Math\.min\(capacity\.value \+ tailBuffer\.value, MAX_VISIBLE, all\.length\)/);
  });
});
