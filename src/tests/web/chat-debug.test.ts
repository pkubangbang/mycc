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
import { RELIABILITY_CASES } from '../../web/src/debug/reliability-cases.js';
import { runAllCases, runCase } from '../../web/src/debug/chat-debug-runner.js';
import type { DebugCase } from '../../web/src/debug/chat-debug-cases.js';

/** The whole catalogue: the incident cases first, then the reliability sweep. */
const ALL_CASES: DebugCase[] = [...DEBUG_CASES, ...RELIABILITY_CASES];

describe('chat-debug — the full delivery catalogue', () => {
  it('holds exactly 500 cases, 50 incidents plus 450 reliability sequences', () => {
    expect(DEBUG_CASES).toHaveLength(50);
    expect(RELIABILITY_CASES).toHaveLength(450);
    expect(ALL_CASES).toHaveLength(500);
  });

  it('every case id is unique across both halves', () => {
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
