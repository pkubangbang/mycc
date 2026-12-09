/**
 * chat-debug.test.ts — the 50 anomalous DELIVERY cases, replayed headlessly.
 *
 * Every case is replayed through the PRODUCTION pipeline (applyServerMessage,
 * adoptSnapshot, reconcileOptimisticUserRow, messageKey) by chat-debug-runner,
 * so a rule that regresses fails here instead of waiting for a user to report a
 * doubled bubble. The same 50 cases are what /chat-debug renders in the browser.
 */
import { describe, it, expect } from 'vite-plus/test';
import { DEBUG_CASES } from '../../web/src/debug/chat-debug-cases.js';
import { runAllCases, runCase } from '../../web/src/debug/chat-debug-runner.js';

describe('chat-debug — 50 anomalous delivery cases', () => {
  it('holds exactly 50 cases, each with a unique id', () => {
    expect(DEBUG_CASES).toHaveLength(50);
    expect(new Set(DEBUG_CASES.map((c) => c.id)).size).toBe(50);
  });

  const results = runAllCases(DEBUG_CASES);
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
    for (const c of DEBUG_CASES) {
      const result = runCase(c);
      if (result.duplicateKeys.length > 0) {
        offenders.push(`${c.id}: ${result.duplicateKeys.join(',')} rows=${JSON.stringify(result.rows)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
