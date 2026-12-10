/**
 * stop-display-strip.test.ts — the end keyword is DISPLAY machinery, never a
 * deletion.
 *
 * The journal and every displayed body keep the model's text verbatim; a
 * `#requestContinuation` quoted inside prose reads exactly as written. Only the
 * CLOSING declaration is display machinery: the terminal prints it verbatim, and
 * the WebUI decides AT RENDER TIME (MessageItem) to draw it as a capsule — the
 * projection itself adds no field, so a row is a plain content string everywhere.
 */
import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import { displayLetterBox, setResultCallback } from '../../utils/letter-box.js';
import { projectDisplayRecord } from '../../serve/serve-history.js';
import type { TranscriptRecord } from '../../loop/triologue/transcript.js';

const DECLARED = 'Still working on it. #requestContinuation';
const QUOTED = 'End a message with #requestContinuation when it is unfinished.';

describe('terminal letter-box — verbatim', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setResultCallback(null);
  });

  it('prints the closing keyword exactly as the model wrote it', () => {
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

    expect(written.join('')).toContain(DECLARED);
    expect(mirrored).toContain(DECLARED);
  });

  it('keeps a keyword quoted mid-prose (it is not a declaration)', () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });

    displayLetterBox(QUOTED);

    expect(written.join('')).toContain(QUOTED);
  });

  it('prints a keyword-ONLY reply as the token, not the markup fallback', () => {
    // The fallback is reachable only when markup removal leaves nothing: the
    // end keyword is never stripped here, so this reply prints its token.
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    let mirrored = '';
    setResultCallback((content) => {
      mirrored = content;
    });

    displayLetterBox('#requestContinuation');

    expect(written.join('')).toContain('#requestContinuation');
    expect(written.join('')).not.toContain('no displayable content');
    expect(mirrored).toBe('#requestContinuation');
  });
});

describe('WebUI projection — verbatim content, no display fields', () => {
  /** The projection is pure: it must not mutate the record it reads. */
  function assistantRecord(content: string): TranscriptRecord {
    return { role: 'assistant', content, kind: 'new', timestamp: 1 } as unknown as TranscriptRecord;
  }

  it('keeps an assistant MESSAGE row verbatim and adds nothing', () => {
    const record = assistantRecord(DECLARED);
    const row = projectDisplayRecord(record);
    expect(row).not.toBeNull();
    expect(row!.content).toBe(DECLARED);
    // The capsule is a RENDER decision (MessageItem), not a wire field.
    expect('endKeyword' in row!).toBe(false);
    expect('body' in row!).toBe(false);
    // JOURNAL FIDELITY: the record itself is untouched.
    expect(record.content).toBe(DECLARED);
  });

  it('keeps a keyword quoted mid-prose verbatim', () => {
    const row = projectDisplayRecord(assistantRecord(QUOTED));
    expect(row!.content).toBe(QUOTED);
    expect('endKeyword' in row!).toBe(false);
  });

  it('keeps a brief NOTE row that closes with the keyword verbatim', () => {
    const record = {
      kind: 'note',
      note: { level: 'info', tool: 'assistant', text: DECLARED, at: '10:00:00' },
      timestamp: 2
    } as unknown as TranscriptRecord;
    const row = projectDisplayRecord(record);
    expect(row).not.toBeNull();
    expect(row!.content).toBe(DECLARED);
    expect('body' in row!).toBe(false);
  });

  it('leaves unregistered #tokens untouched', () => {
    const row = projectDisplayRecord(assistantRecord('See #issue-42 for details.'));
    expect(row!.content).toBe('See #issue-42 for details.');
    expect('endKeyword' in row!).toBe(false);
  });
});
