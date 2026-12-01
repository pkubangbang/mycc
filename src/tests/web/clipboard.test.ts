/**
 * clipboard.test.ts — the copy verdict must be TRUTHFUL in both directions.
 *
 * The identity panel renders "已复制" or "复制失败" from this boolean, so a
 * wrong `true` is a UI lie and a wrong `false` hides a working copy. The
 * decision table is checked here with an injected document/navigator, because
 * no headless browser grants a real clipboard (both `execCommand` and
 * `navigator.clipboard` fail there with `document.hasFocus() === false`).
 */
import { describe, it, expect, vi } from 'vitest';
import { writeClipboardVerified } from '../../web/src/clipboard';

/** A document stub whose `execCommand('copy')` answers `verdict`. */
function makeDoc(verdict: boolean | (() => never)): Document {
  const ta = { value: '', style: {}, setAttribute: () => {}, select: () => {}, setSelectionRange: () => {} };
  return {
    createElement: () => ta,
    body: { appendChild: () => {}, removeChild: () => {} },
    execCommand: typeof verdict === 'function' ? verdict : () => verdict
  } as unknown as Document;
}

/** A navigator stub exposing (or omitting) the async clipboard API. */
function makeNav(writeText?: (t: string) => Promise<void>): Navigator {
  return { clipboard: writeText ? { writeText } : undefined } as unknown as Navigator;
}

describe('writeClipboardVerified', () => {
  it('reports success when the legacy execCommand("copy") succeeds', async () => {
    const nav = makeNav(vi.fn(async () => {}));
    await expect(writeClipboardVerified('sid', makeDoc(true), nav)).resolves.toBe(true);
    // The async API is never needed once the legacy path has proved success.
    expect(nav.clipboard?.writeText).not.toHaveBeenCalled();
  });

  it('reports FAILURE when the legacy path fails and the async API is denied', async () => {
    const deny = vi.fn(async () => {
      throw new DOMException('denied', 'NotAllowedError');
    });
    await expect(writeClipboardVerified('sid', makeDoc(false), makeNav(deny))).resolves.toBe(false);
    expect(deny).toHaveBeenCalledOnce();
  });

  it('reports failure when NO copy route exists at all', async () => {
    await expect(writeClipboardVerified('sid', makeDoc(false), makeNav(undefined))).resolves.toBe(false);
  });

  it('recovers through the async API when execCommand is absent (non-legacy browser)', async () => {
    const doc = { createElement: () => ({}), body: { appendChild: () => {}, removeChild: () => {} } } as unknown as Document;
    const ok = vi.fn(async () => {});
    await expect(writeClipboardVerified('sid', doc, makeNav(ok))).resolves.toBe(true);
    expect(ok).toHaveBeenCalledWith('sid');
  });

  it('falls back to the async API when execCommand THROWS', async () => {
    const ok = vi.fn(async () => {});
    const doc = makeDoc(() => {
      throw new Error('blocked');
    });
    await expect(writeClipboardVerified('sid', doc, makeNav(ok))).resolves.toBe(true);
  });

  it('never reports success while every available route has refused', async () => {
    const doc = makeDoc(() => {
      throw new Error('blocked');
    });
    const deny = vi.fn(async () => {
      throw new DOMException('denied', 'NotAllowedError');
    });
    await expect(writeClipboardVerified('sid', doc, makeNav(deny))).resolves.toBe(false);
  });
});
