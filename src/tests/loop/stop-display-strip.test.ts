/**
 * stop-display-strip.test.ts — the end keyword is DISPLAY-ONLY machinery.
 *
 * The journal must stay a faithful record of what the model emitted (the
 * keyword is the model's own declaration, and a debugger needs to see it),
 * while the terminal and the WebUI chat log must NEVER show it. These tests
 * pin both halves of that split: the three display choke points strip it, and
 * the projection only ever derives rows FROM the raw record (it never rewrites
 * the record), so the journal keeps the keyword verbatim.
 */
import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import { displayLetterBox, setResultCallback } from '../../utils/letter-box.js';
import { projectDisplayRecord } from '../../serve/serve-history.js';
import type { TranscriptRecord } from '../../loop/triologue/transcript.js';

const DECLARED = 'Still working on it. #requestContinuation';

describe('display strip — terminal letter-box', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setResultCallback(null);
  });

  it('neither writes the keyword to stdout nor hands it to the result callback', () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    let mirrored = '';
    setResultCallback((content) => {
      mirrored = content;
    });

    displayLetterBox(DECLARED);

    expect(written.join('')).toContain('Still working on it.');
    expect(written.join('')).not.toContain('#requestContinuation');
    expect(mirrored).toContain('Still working on it.');
    expect(mirrored).not.toContain('#requestContinuation');
  });
});

describe('display strip — WebUI projection', () => {
  /** The projection is pure: it must not mutate the record it reads. */
  function assistantRecord(content: string): TranscriptRecord {
    return { role: 'assistant', content, kind: 'new', timestamp: 1 } as unknown as TranscriptRecord;
  }

  it('strips the keyword from an assistant MESSAGE row', () => {
    const record = assistantRecord(DECLARED);
    const row = projectDisplayRecord(record);
    expect(row).not.toBeNull();
    expect(row!.content).toContain('Still working on it.');
    expect(row!.content).not.toContain('#requestContinuation');
    // JOURNAL FIDELITY: the record itself is untouched — the keyword is still
    // there for a debugger reading the transcript.
    expect(record.content).toBe(DECLARED);
  });

  it('strips the keyword from a brief NOTE row', () => {
    const record = {
      kind: 'note',
      note: { level: 'info', tool: 'assistant', text: DECLARED, at: '10:00:00' },
      timestamp: 2
    } as unknown as TranscriptRecord;
    const row = projectDisplayRecord(record);
    expect(row).not.toBeNull();
    expect(row!.content).not.toContain('#requestContinuation');
  });

  it('leaves unregistered #tokens untouched', () => {
    const row = projectDisplayRecord(assistantRecord('See #issue-42 for details.'));
    expect(row!.content).toBe('See #issue-42 for details.');
  });
});
