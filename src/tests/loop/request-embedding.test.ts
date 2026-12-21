/**
 * Tests for request-embedding.ts — RequestEmbeddingTracker
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// Use vi.hoisted() so the mock function is available when the hoisted
// vi.mock() factory runs.
const { mockGetEmbedding } = vi.hoisted(() => ({
  mockGetEmbedding: vi.fn()
}));

// Mock agentIO before importing the module under test
vi.mock('../../loop/agent-io.js', () => ({
  agentIO: {
    verbose: vi.fn()
  }
}));

// Mock getEmbedding — each test controls the return value via mockGetEmbedding
vi.mock('../../engine/rag-provider.js', () => ({
  getEmbedding: mockGetEmbedding
}));

import { RequestEmbeddingTracker } from '../../loop/request-embedding.js';

/**
 * Generate a fake embedding vector of the given dimension.
 * Uses a simple hash of the seed so different seeds produce different vectors,
 * but the same seed always produces the same vector — deterministic and testable.
 */
function fakeEmbedding(seed: number, dimension = 768): number[] {
  const vec: number[] = [];
  for (let i = 0; i < dimension; i++) {
    // Simple deterministic pseudo-random based on seed and index
    vec.push(Math.sin(seed * 1000 + i) * 0.5 + 0.5);
  }
  // Normalize to unit length for clean cosine similarity results
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  return vec.map((v) => v / norm);
}

describe('RequestEmbeddingTracker', () => {
  let tracker: RequestEmbeddingTracker;

  beforeEach(() => {
    vi.clearAllMocks();
    tracker = new RequestEmbeddingTracker();
  });

  // ============================================================================
  // addEntry — basic behavior
  // ============================================================================

  describe('addEntry', () => {
    it('should add an entry to the buffer via getEmbedding', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));

      await tracker.addEntry('read_file', { path: '/foo/bar.ts' });

      // Buffer has 1 entry, so getMaxSimilarity should return 0
      expect(tracker.getMaxSimilarity()).toBe(0);
    });

    it('should call getEmbedding with mode="document"', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));

      await tracker.addEntry('read_file', { path: '/foo/bar.ts' });

      expect(mockGetEmbedding).toHaveBeenCalledTimes(1);
      // Second arg is the embed mode — must be 'document' for stored tool calls
      const modeArg = mockGetEmbedding.mock.calls[0][1];
      expect(modeArg).toBe('document');
    });

    it('should generate the correct text representation format', async () => {
      // Spy on the embedding call to inspect the text being embedded
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));

      await tracker.addEntry('bash', { command: 'ls -la', cwd: '/home' });

      expect(mockGetEmbedding).toHaveBeenCalledTimes(1);
      const textArg = mockGetEmbedding.mock.calls[0][0] as string;
      expect(textArg).toContain('bash:');
      expect(textArg).toContain('command="ls -la"');
      expect(textArg).toContain('cwd="/home"');
    });

    it('should skip null and undefined argument values', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));

      await tracker.addEntry('test_tool', {
        a: 'hello',
        b: null,
        c: undefined,
        d: 'world'
      });

      const textArg = mockGetEmbedding.mock.calls[0][0] as string;
      expect(textArg).toContain('a="hello"');
      expect(textArg).toContain('d="world"');
      expect(textArg).not.toContain('b=');
      expect(textArg).not.toContain('c=');
      // Mode should still be 'document' regardless of args
      expect(mockGetEmbedding.mock.calls[0][1]).toBe('document');
    });

    it('should truncate long individual values at MAX_VALUE_LENGTH (200)', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));
      const longValue = 'x'.repeat(500);

      await tracker.addEntry('write_file', { path: '/f.txt', content: longValue });

      const textArg = mockGetEmbedding.mock.calls[0][0] as string;
      // The value should be truncated to 200 chars + "..."
      expect(textArg).toContain('x'.repeat(200) + '..."');
      expect(textArg).not.toContain('x'.repeat(201));
      // Mode must be 'document' for stored tool-call embeddings
      expect(mockGetEmbedding.mock.calls[0][1]).toBe('document');
    });

    it('should truncate the full text at MAX_TEXT_LENGTH (1000)', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));
      // Create many args with long values to exceed 1000 chars
      const args: Record<string, unknown> = {};
      for (let i = 0; i < 20; i++) {
        args[`key${i}`] = 'x'.repeat(100);
      }

      await tracker.addEntry('many_args', args);

      const textArg = mockGetEmbedding.mock.calls[0][0] as string;
      expect(textArg.length).toBeLessThanOrEqual(1000);
    });

    it('should evict oldest entry when buffer exceeds MAX_SIZE (20)', async () => {
      // Add 25 entries — each with a distinct embedding
      for (let i = 0; i < 25; i++) {
        mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(i));
        await tracker.addEntry('tool', { index: i });
      }

      // Buffer should be capped at 20. The oldest 5 are evicted.
      // Note: call numbers in the report are 1-based buffer positions,
      // so after eviction they are renumbered 1–20 (not 6–25).
      // Verify by counting unique call numbers — should be at most 20.
      const callNumbers = new Set<number>();
      const pairPattern = /Call #(\d+)/g;
      const report = tracker.getDuplicationReport();
      for (const match of report.matchAll(pairPattern)) {
        callNumbers.add(parseInt(match[1], 10));
      }
      // After eviction, call numbers should be within 1–20
      expect(callNumbers.size).toBeGreaterThan(0); // report is non-empty
      expect(Math.max(...callNumbers)).toBeLessThanOrEqual(20);
      expect(Math.min(...callNumbers)).toBeGreaterThanOrEqual(1);
    });

    it('should gracefully handle getEmbedding failure', async () => {
      mockGetEmbedding.mockRejectedValueOnce(new Error('Ollama connection refused'));

      // Should not throw
      await tracker.addEntry('read_file', { path: '/test.ts' });

      // Buffer should still be empty — entry was skipped
      expect(tracker.getMaxSimilarity()).toBe(0);
    });
  });

  // ============================================================================
  // getMaxSimilarity
  // ============================================================================

  describe('getMaxSimilarity', () => {
    it('should return 0 with fewer than 2 entries', () => {
      expect(tracker.getMaxSimilarity()).toBe(0);
    });

    it('should return 0 with exactly 1 entry', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));
      await tracker.addEntry('tool', { a: 1 });
      expect(tracker.getMaxSimilarity()).toBe(0);
    });

    it('should return high similarity for identical tool calls', async () => {
      // Same seed → identical embedding → cosine similarity ≈ 1.0
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(42));
      await tracker.addEntry('bash', { command: 'npm test' });

      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(42));
      await tracker.addEntry('bash', { command: 'npm test' });

      const sim = tracker.getMaxSimilarity();
      expect(sim).toBeCloseTo(1.0, 1);
    });

    it('should return moderate similarity for similar but not identical calls', async () => {
      // Different seeds → different but related embeddings
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));
      await tracker.addEntry('read_file', { path: '/src/a.ts' });

      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(2));
      await tracker.addEntry('read_file', { path: '/src/b.ts' });

      const sim = tracker.getMaxSimilarity();
      // Different seeds produce different vectors; should be < 1.0
      expect(sim).toBeLessThan(1.0);
      expect(sim).toBeGreaterThan(-1.0);
    });

    it('should compare latest entry against all previous, returning max', async () => {
      // Entry 1
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(100));
      await tracker.addEntry('tool', { index: 0 });

      // Entry 2 — very different from entry 1
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(999));
      await tracker.addEntry('tool', { index: 1 });

      // Entry 3 — similar to entry 1 (same seed), should find this match
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(100));
      await tracker.addEntry('tool', { index: 2 });

      const sim = tracker.getMaxSimilarity();
      // Should be high because entry 3 matches entry 1
      expect(sim).toBeCloseTo(1.0, 0);
    });
  });

  // ============================================================================
  // similarityToDelta
  // ============================================================================

  describe('similarityToDelta', () => {
    it('should return 0 for similarity < 0.7', () => {
      expect(tracker.similarityToDelta(0)).toBe(0);
      expect(tracker.similarityToDelta(0.5)).toBe(0);
      expect(tracker.similarityToDelta(0.699)).toBe(0);
    });

    it('should return 1 for similarity between 0.7 and 0.85 (inclusive lower)', () => {
      expect(tracker.similarityToDelta(0.7)).toBe(1);
      expect(tracker.similarityToDelta(0.75)).toBe(1);
      expect(tracker.similarityToDelta(0.85)).toBe(1);
    });

    it('should return 3 for similarity > 0.85', () => {
      expect(tracker.similarityToDelta(0.851)).toBe(3);
      expect(tracker.similarityToDelta(0.9)).toBe(3);
      expect(tracker.similarityToDelta(1.0)).toBe(3);
    });
  });

  // ============================================================================
  // getDuplicationReport
  // ============================================================================

  describe('getDuplicationReport', () => {
    it('should return empty string with fewer than 2 entries', () => {
      expect(tracker.getDuplicationReport()).toBe('');
    });

    it('should return empty string when no pairs exceed 0.7 similarity', async () => {
      // Use very different seeds so cosine similarity stays low
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));
      await tracker.addEntry('tool_a', { x: 1 });

      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(999));
      await tracker.addEntry('tool_b', { y: 2 });

      expect(tracker.getDuplicationReport()).toBe('');
    });

    it('should report pairs with similarity >= 0.7', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(42));
      await tracker.addEntry('bash', { command: 'ls' });

      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(42));
      await tracker.addEntry('bash', { command: 'ls' });

      const report = tracker.getDuplicationReport();
      expect(report).toContain('Semantic Duplication Analysis:');
      expect(report).toContain('Call #2');
      expect(report).toContain('Call #1');
      expect(report).toContain('similarity=');
    });

    it('should include similarity score formatted to 3 decimal places', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(10));
      await tracker.addEntry('tool_a', {});

      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(10));
      await tracker.addEntry('tool_b', {});

      const report = tracker.getDuplicationReport();
      expect(report).toMatch(/similarity=\d\.\d{3}/);
    });

    it('should pair the LATEST entry against every earlier entry', async () => {
      // 6 entries, all identical embeddings → latest (Call #6) is similar to #1–#5,
      // and no pair NOT involving the latest may appear.
      for (let i = 0; i < 6; i++) {
        mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));
        await tracker.addEntry('tool', { index: i });
      }

      const report = tracker.getDuplicationReport();
      const pairPattern = /Call #(\d+).*Call #(\d+)/;
      for (const line of report.split('\n')) {
        const match = line.match(pairPattern);
        if (match) {
          const a = parseInt(match[1], 10);
          const b = parseInt(match[2], 10);
          // The latest call is #6 — every reported pair must involve it
          expect(a === 6 || b === 6).toBe(true);
        }
      }
    });

    it('should cap the report at 5 pair lines and count the omitted rest when the buffer is full', async () => {
      // Fill buffer to max with identical embeddings: 19 hits, only 5 shown
      for (let i = 0; i < 20; i++) {
        mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));
        await tracker.addEntry('tool', { index: i });
      }

      const report = tracker.getDuplicationReport();
      const pairLines = report.split('\n').filter((l) => l.includes('similar to'));
      expect(pairLines).toHaveLength(5);
      expect(report).toContain('and 14 more similar pairs omitted');
    });

    it('should include a snippet of the repeated call text in each line', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(7));
      await tracker.addEntry('bash', { command: 'pnpm test --filter hint' });

      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(7));
      await tracker.addEntry('bash', { command: 'pnpm test --filter hint' });

      const report = tracker.getDuplicationReport();
      expect(report).toContain('repeated: bash: command="pnpm test --filter hint"');
    });
  });

  // ============================================================================
  // clear
  // ============================================================================

  describe('clear', () => {
    it('should empty the buffer', async () => {
      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(1));
      await tracker.addEntry('tool', { a: 1 });

      mockGetEmbedding.mockResolvedValueOnce(fakeEmbedding(2));
      await tracker.addEntry('tool', { b: 2 });

      expect(tracker.getMaxSimilarity()).not.toBe(0);

      tracker.clear();

      expect(tracker.getMaxSimilarity()).toBe(0);
      expect(tracker.getDuplicationReport()).toBe('');
    });
  });

  // ============================================================================
  // cosineSimilarity edge cases (tested indirectly via getMaxSimilarity)
  // ============================================================================

  describe('cosineSimilarity (indirect)', () => {
    it('should handle zero vectors gracefully', async () => {
      // Two entries with zero-valued embeddings should not throw
      mockGetEmbedding.mockResolvedValueOnce(new Array(768).fill(0));
      await tracker.addEntry('tool_a', {});

      mockGetEmbedding.mockResolvedValueOnce(new Array(768).fill(0));
      await tracker.addEntry('tool_b', {});

      // Zero-norm vectors → cosine returns 0 (guard clause)
      expect(tracker.getMaxSimilarity()).toBe(0);
    });

    it('should return 0 for vectors of different lengths', async () => {
      // Two entries with embeddings of DIFFERENT lengths — cosine must
      // return 0 (guard clause) rather than throw or produce NaN.
      mockGetEmbedding.mockResolvedValueOnce([1, 0, 0]);
      await tracker.addEntry('tool_a', {});

      mockGetEmbedding.mockResolvedValueOnce([1, 0, 0, 0]);
      await tracker.addEntry('tool_b', {});

      expect(tracker.getMaxSimilarity()).toBe(0);
    });

    it('should compute cosine similarity for orthogonal vectors as 0', async () => {
      // [1,0,0] and [0,1,0] are orthogonal → cosine = 0.
      mockGetEmbedding.mockResolvedValueOnce([1, 0, 0]);
      await tracker.addEntry('tool_a', {});

      mockGetEmbedding.mockResolvedValueOnce([0, 1, 0]);
      await tracker.addEntry('tool_b', {});

      expect(tracker.getMaxSimilarity()).toBeCloseTo(0, 10);
    });

    it('should compute cosine similarity for identical vectors as 1', async () => {
      // Identical unit vectors → cosine = 1.
      mockGetEmbedding.mockResolvedValueOnce([1, 0, 0]);
      await tracker.addEntry('tool_a', {});

      mockGetEmbedding.mockResolvedValueOnce([1, 0, 0]);
      await tracker.addEntry('tool_b', {});

      expect(tracker.getMaxSimilarity()).toBeCloseTo(1, 10);
    });

    it('should clamp negative cosine similarity to 0 (maxSim starts at 0)', async () => {
      // [1,0,0] and [-1,0,0] are anti-parallel → cosine = -1, but
      // getMaxSimilarity() initializes maxSim to 0 and only keeps sim > maxSim,
      // so negative similarities are clamped to 0.
      mockGetEmbedding.mockResolvedValueOnce([1, 0, 0]);
      await tracker.addEntry('tool_a', {});

      mockGetEmbedding.mockResolvedValueOnce([-1, 0, 0]);
      await tracker.addEntry('tool_b', {});

      expect(tracker.getMaxSimilarity()).toBe(0);
    });

    it('should compute a known cosine value for a 45-degree pair', async () => {
      // [1,0] and [1,1] (normalized) → cosine = 1/√2 ≈ 0.7071.
      mockGetEmbedding.mockResolvedValueOnce([1, 0]);
      await tracker.addEntry('tool_a', {});

      mockGetEmbedding.mockResolvedValueOnce([1, 1]);
      await tracker.addEntry('tool_b', {});

      expect(tracker.getMaxSimilarity()).toBeCloseTo(Math.SQRT1_2, 5);
    });
  });
});
