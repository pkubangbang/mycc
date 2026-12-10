import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * end-keyword-display-matrix.test.ts — the display contract around the closing
 * end keyword, exercised through the REAL seams.
 *
 * DISPLAY IS A RENDER DECISION, NOT A WIRE FIELD. The projection carries the
 * model's text verbatim and nothing else; the WebUI decides at render time
 * (`MessageItem`: `closingEndKeyword(content)` for the capsule,
 * `bodyWithoutEndKeyword(content)` for the prose). These tests therefore pin two
 * things and keep them apart:
 *
 *   1. The PROJECTION never deletes and never adds: a brief note that QUOTES the
 *      keyword mid-prose, a note that CLOSES with it, and a CRLF-terminated
 *      closing note all keep `content` byte-identical and carry no extra field.
 *      That is what makes the same rule work for live frames, /history and
 *      replay without a per-surface projection.
 *
 *   2. The RENDER rule (submitted-text.ts, the client copy of the closing rule)
 *      picks exactly the closing registered occurrence: the capsule is drawn
 *      only for it, and the drawn body drops exactly it, so the token appears
 *      once. A mid-prose occurrence draws no capsule and is left in the body.
 */

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycc-endkw-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Project ONE note record through the real display projection. */
async function projectNote(text: string, tool = 'assistant') {
  const { projectDisplayRecord } = await import('../../serve/serve-history.js');
  return projectDisplayRecord({
    kind: 'note',
    note: { level: 'info', tool, text, at: '10:00:00' },
    timestamp: 1
  } as never);
}

/** Project ONE transcript message record. */
async function projectMessage(content: string, role = 'assistant') {
  const { projectDisplayRecord } = await import('../../serve/serve-history.js');
  return projectDisplayRecord({ role, content, kind: 'new', timestamp: 1 } as never);
}

describe('projection — verbatim content, no display fields', () => {
  it('keeps a keyword QUOTED mid-prose in a brief note and adds nothing', async () => {
    const text = 'Gate reads #requestContinuation only at the end, so a quote is prose.';
    const row = await projectNote(text);

    expect(row?.content).toBe(text);
    expect(Object.keys(row ?? {})).not.toContain('endKeyword');
    expect(Object.keys(row ?? {})).not.toContain('body');
  });

  it('keeps a note that CLOSES with the keyword verbatim (the client draws it)', async () => {
    const text = 'Still working on it. #requestContinuation';
    const row = await projectNote(text);

    expect(row?.content).toBe(text);
    expect(Object.keys(row ?? {})).not.toContain('endKeyword');
    expect(Object.keys(row ?? {})).not.toContain('body');
  });

  it('keeps a CRLF-terminated closing note verbatim', async () => {
    const text = 'Still working on it. #requestContinuation\r\n';
    const row = await projectNote(text);

    expect(row?.content).toBe(text);
  });

  it('keeps an assistant message verbatim and adds nothing', async () => {
    const text = 'Done. #requestContinuation';
    const row = await projectMessage(text);

    expect(row?.content).toBe(text);
    expect(Object.keys(row ?? {})).not.toContain('endKeyword');
    expect(Object.keys(row ?? {})).not.toContain('body');
  });
});

describe('render rule — the capsule and the drawn body', () => {
  async function client() {
    return import('../../web/src/submitted-text.js');
  }

  it('draws the capsule ONLY for the closing registered occurrence', async () => {
    const { closingEndKeyword } = await client();

    expect(closingEndKeyword('Still working. #requestContinuation')).toBe('requestContinuation');
    // CRLF: every character a producer may leave after the declaration.
    expect(closingEndKeyword('Still working. #requestContinuation\r\n')).toBe('requestContinuation');
    // Quoted mid-prose declares nothing.
    expect(closingEndKeyword('Use #requestContinuation when unfinished.')).toBeNull();
    // Unregistered names are ordinary text.
    expect(closingEndKeyword('See #issue-42')).toBeNull();
    expect(closingEndKeyword('#requestContinuation')).toBe('requestContinuation');
  });

  it('drops exactly the closing token, so the body plus the capsule shows it once', async () => {
    const { closingEndKeyword, bodyWithoutEndKeyword } = await client();
    const text = 'The gate reads #requestContinuation at the end. #requestContinuation';

    const body = bodyWithoutEndKeyword(text);
    expect(closingEndKeyword(text)).toBe('requestContinuation');
    expect(body).toBe('The gate reads #requestContinuation at the end.');
    expect(body.split('#requestContinuation').length - 1).toBe(1);
  });

  it('leaves prose without a closing declaration byte-identical', async () => {
    const { closingEndKeyword, bodyWithoutEndKeyword } = await client();
    const text = 'A quoted #requestContinuation in the middle stays.\n\nSecond paragraph.';

    expect(closingEndKeyword(text)).toBeNull();
    expect(bodyWithoutEndKeyword(text)).toBe(text);
  });

  it('a keyword-only reply draws an empty body and the capsule', async () => {
    const { closingEndKeyword, bodyWithoutEndKeyword } = await client();

    expect(closingEndKeyword('#requestContinuation')).toBe('requestContinuation');
    expect(bodyWithoutEndKeyword('#requestContinuation')).toBe('');
  });
});
