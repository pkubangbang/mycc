/**
 * main-wiring.test.ts — the PAGE'S history call site must keep its contract.
 *
 * WHY A SOURCE-LEVEL TEST: `main.ts` is a Vue bootstrap (DOM, WebSocket,
 * IndexedDB, `window`), so no node test can import it. Behaviour is covered in
 * display-cursor.test.ts (applyHistoryRows); this file pins the CALL SITE to
 * the shape that behaviour depends on, so a rewrite that keeps the properties
 * passes and a regression of any of them fails.
 *
 * The production path is `fetchHistory` → `applyHistoryRows`, and the request
 * carries the watermark. There is no validator: a history fetch that sends a
 * cache tag, or that adopts a body without consulting the watermark, cannot
 * be incremental — it re-downloads everything and cannot dedupe.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mainSource = readFileSync(fileURLToPath(new URL('../../web/src/main.ts', import.meta.url)), 'utf8');

/** The `fetchHistory` function body, or a loud failure when it cannot be found. */
function fetchHistoryBody(source: string): string {
  const start = source.indexOf('async function fetchHistory(');
  expect(start, 'fetchHistory() must exist in main.ts').toBeGreaterThanOrEqual(0);
  const next = source.indexOf('\nasync function ', start + 1);
  const fallback = source.indexOf('\nfunction ', start + 1);
  const ends = [next, fallback].filter((i) => i > 0);
  const end = ends.length > 0 ? Math.min(...ends) : source.length;
  return source.slice(start, end);
}

describe('fetchHistory — the history call site', () => {
  it('asks for everything above the watermark', () => {
    const body = fetchHistoryBody(mainSource);
    expect(body).toContain('/history?since=');
    expect(body).toMatch(/since=\$\{lastRenderedSeq\}/);
    // The response shape is the journal contract: rows + lastSeq.
    expect(body).toMatch(/rows\?:\s*ChatMessage\[\]/);
    expect(body).toMatch(/lastSeq\?:\s*number/);
  });

  it('folds BOTH surfaces through applyHistoryRows with the watermark', () => {
    const body = fetchHistoryBody(mainSource);
    expect(body).toContain('applyHistoryRows({');
    // The live sides travel with the call: without them the fold cannot keep a
    // frame that outran the response, and the just-rendered line blinks out.
    expect(body).toMatch(/watermark:\s*lastRenderedSeq/);
    expect(body).toMatch(/messages:\s*store\.messages/);
    expect(body).toMatch(/teammateMessages:\s*store\.teammateMessages/);
    // The fold's high-water answer must land back on the cursor, or the next
    // request repeats the same range forever.
    expect(body).toMatch(/lastRenderedSeq\s*=\s*folded\.watermark/);
  });

  it('carries NO cache validator and no dirty flag', () => {
    const body = fetchHistoryBody(mainSource);
    expect(body).not.toMatch(/If-None-Match/i);
    expect(body).not.toMatch(/headers\s*:/);
    expect(body).not.toContain('304');
    expect(body).not.toContain('etag');
    // The retired adoption path and its clear-boundary plumbing are gone.
    expect(body).not.toContain('adoptHistorySnapshot');
    expect(body).not.toContain('clearBoundarySeq');
  });

  it('persists a cache that never carries an optimistic echo', () => {
    const start = mainSource.indexOf('function persistChatlog(');
    expect(start).toBeGreaterThanOrEqual(0);
    const nextFn = mainSource.indexOf('\nfunction ', start + 1);
    const nextAsync = mainSource.indexOf('\nasync function ', start + 1);
    const ends = [nextFn, nextAsync].filter((i) => i > 0);
    const body = mainSource.slice(start, ends.length > 0 ? Math.min(...ends) : mainSource.length);
    // The echo filter is what keeps a lost send from hydrating back forever.
    expect(body).toMatch(/optimistic !== true/);
    // The persisted cursor is the watermark and nothing else.
    expect(body).toMatch(/const cursor = \{\s*lastRenderedSeq\s*\}/);
    expect(body).not.toContain('lastHistoryEtag');
    expect(body).not.toContain('historyDirty');
  });
});
