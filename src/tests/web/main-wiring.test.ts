/**
 * main-wiring.test.ts — the PAGE'S adoption call site must keep its contract.
 *
 * WHY A SOURCE-LEVEL TEST: `main.ts` is a Vue bootstrap (DOM, WebSocket,
 * IndexedDB, `window`), so no node test can import it. Mutation testing showed
 * the consequence: dropping `liveMain: store.messages`, dropping the `@` split,
 * or re-adding the optimistic-splice loop all left the suite 937/937 green —
 * i.e. every wiring mistake that produces a WRONG LIVE DISPLAY was invisible.
 *
 * This file does not test behaviour (display-cursor.test.ts owns that); it pins
 * the CALL SITE to the shape the behaviour tests assume. A rewrite of the block
 * that keeps the same properties passes; a regression of any of them fails.
 *
 * The production path is `fetchHistory` → `adoptHistorySnapshot`, so the checks
 * are scoped to that function body.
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

describe('fetchHistory — the adoption call site', () => {
  it('adopts BOTH surfaces through adoptHistorySnapshot', () => {
    const body = fetchHistoryBody(mainSource);
    expect(body).toContain('adoptHistorySnapshot({');
    // The live sides travel with the call: without them the merge cannot keep a
    // frame that outran the snapshot, and the just-rendered line blinks out.
    expect(body).toMatch(/liveMain:\s*store\.messages/);
    expect(body).toMatch(/liveTeam:\s*store\.teammateMessages/);
    expect(body).toMatch(/boundarySeq:/);
  });

  it('splits ONE SURFACE PER ROW on the @-prefix label convention', () => {
    const body = fetchHistoryBody(mainSource);
    // Main log = everything that is NOT a teammate row; accordion = the rest.
    // An unfiltered main body renders every '@' line twice after a reload.
    expect(body).toMatch(/bodyMain:\s*[^,\n]*\.filter\(\(m\)\s*=>\s*!m\.label\?\.startsWith\('@'\)\)/);
    expect(body).toMatch(/bodyTeam:\s*[^,\n]*\.filter\(\(m\)\s*=>\s*m\.label\?\.startsWith\('@'\)\)/);
  });

  it('never splices the optimistic echoes out after adoption', () => {
    const body = fetchHistoryBody(mainSource);
    // The echoes that survived adoption are the ones the snapshot could NOT
    // represent — exactly the send the user is waiting to see. A loop that
    // deletes them makes a 200 landing in the send window erase that line.
    expect(body).not.toMatch(/splice\(\s*store\.messages\.findIndex/);
    expect(body).not.toMatch(/filter\(\(m\)\s*=>\s*m\.optimistic === true\)\s*\)\s*\{/);
  });

  it('persists a cache that never carries an optimistic echo', () => {
    const start = mainSource.indexOf('function persistChatlog(');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = mainSource.slice(start, start + 1200);
    expect(body).toMatch(/optimistic !== true/);
  });
});
