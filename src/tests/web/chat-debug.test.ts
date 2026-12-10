/**
 * chat-debug.test.ts — the full DELIVERY catalogue, replayed headlessly.
 *
 * Two halves make up the catalogue the /chat-debug page renders:
 *
 *   • `chat-debug-cases.ts` (c01–c50) — one real INCIDENT per case, pinning a
 *     single identity rule (a doubled bubble, a lost row, a resurrected
 *     cleared log).
 *   • `reliability-cases.ts` (r001–r450) — the PROPERTY: for a set of distinct
 *     journal records, every record renders exactly once, in journal order,
 *     whether the wire replays it, reorders it, races a snapshot at it, or cuts
 *     it with `/clear`. Generated from declarative parameters so each family
 *     covers its parameter space rather than a handful of lucky sequences.
 *
 * Every case is replayed through the PRODUCTION pipeline (applyServerMessage,
 * adoptSnapshot, reconcileOptimisticUserRow, messageKey) by chat-debug-runner,
 * so a rule that regresses fails here instead of waiting for a user to report a
 * doubled bubble. The same cases are what /chat-debug renders in the browser.
 */
import { describe, it, expect } from 'vite-plus/test';
import { DEBUG_CASES } from '../../web/src/debug/chat-debug-cases.js';
import { ALL_CASES, DROPPED_CASES, GENERATED_CASES, KEEP_SHARE } from '../../web/src/debug/catalogue.js';
import { runAllCases, runCase } from '../../web/src/debug/chat-debug-runner.js';
import { coverageKey } from '../../web/src/debug/catalogue-select.js';

describe('chat-debug — the full delivery catalogue', () => {
  it('holds exactly 1000 cases before pruning: 50 incidents plus 950 generated', () => {
    expect(DEBUG_CASES).toHaveLength(50);
    expect(GENERATED_CASES).toHaveLength(950);
    expect(DEBUG_CASES.length + GENERATED_CASES.length).toBe(1000);
  });

  it('prunes to the keep share without dropping an incident case', () => {
    expect(DROPPED_CASES.length).toBe(Math.round(GENERATED_CASES.length * (1 - KEEP_SHARE)));
    expect(ALL_CASES).toHaveLength(DEBUG_CASES.length + GENERATED_CASES.length - DROPPED_CASES.length);
    for (const c of DEBUG_CASES) expect(ALL_CASES.some((k) => k.id === c.id)).toBe(true);
  });

  it('keeps one witness for every retained coverage key', () => {
    // Every generated coverage key keeps its FIRST case; the pruning pass may
    // only drop later siblings of the same key, never the witness itself.
    const keptIds = new Set(ALL_CASES.map((c) => c.id));
    const witnesses = new Map<string, string>();
    for (const c of GENERATED_CASES) {
      const key = coverageKey(c);
      if (!witnesses.has(key)) witnesses.set(key, c.id);
    }
    const missing = [...witnesses].filter(([, id]) => !keptIds.has(id)).map(([key, id]) => `${key} → ${id}`);
    expect(missing).toEqual([]);
  });

  it('every retained case id is unique', () => {
    expect(new Set(ALL_CASES.map((c) => c.id)).size).toBe(ALL_CASES.length);
  });

  it('every case has at least one step and a stated expectation', () => {
    const offenders = ALL_CASES.filter((c) => c.steps.length === 0 || !Array.isArray(c.expect.rows)).map((c) => c.id);
    expect(offenders).toEqual([]);
  });

  const results = runAllCases(ALL_CASES);
  for (const result of results) {
    it(`${result.id} ${result.title}`, () => {
      // A failure lists both the rendered rows and the expectation, so the
      // report says WHICH rule broke.
      expect({ failures: result.failures, duplicateKeys: result.duplicateKeys }).toEqual({
        failures: [],
        duplicateKeys: []
      });
      expect(result.passed).toBe(true);
    });
  }

  it('every case renders at most one row per journal identity', () => {
    // A structural cross-check independent of the per-case expectations: no
    // replayed case may leave two rows sharing a v-for key.
    const offenders: string[] = [];
    for (const c of ALL_CASES) {
      const result = runCase(c);
      if (result.duplicateKeys.length > 0) {
        offenders.push(`${c.id}: ${result.duplicateKeys.join(',')} rows=${JSON.stringify(result.rows)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
