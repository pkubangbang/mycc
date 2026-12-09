/**
 * input-echo-no-duplicate.test.ts — the socket handler must never echo a user
 * submission back without a `seq`.
 *
 * WHY THIS PIN EXISTS: the WebUI folds duplicate rows by journal `seq` (the ws
 * cursor gate in main.ts). A row with no `seq` cannot be folded, so a seq-less
 * echo makes the submitter's own browser render the query TWICE — once from the
 * echo, once from the journaled row. The handler therefore relies on the
 * journal path alone, in BOTH display-writer states.
 *
 * The assertion is on behaviour, not on call counts: whatever else the handler
 * does, it must not broadcast a `user` frame while handling `input` or `steer`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { handleWsMessage } from '../../serve/serve-ws-handler.js';
import type { HubHandler } from '../../serve/serve-ws-handler.js';

interface Frame {
  type: string;
  content: string;
}

/**
 * A hub recording every frame it would push to the client, with the display
 * writer either bound (a live agent loop consumes the input) or unbound (no
 * loop yet — the input is buffered).
 */
function makeHub(opts: { writerBound: boolean }) {
  const sent: Frame[] = [];
  const calls: string[] = [];
  const hub: Partial<HubHandler> = {
    getDisplayWriter: () => (opts.writerBound ? {} : null),
    submitInput: (text: string) => calls.push(`submitInput:${text}`),
    pushSteer: (text: string) => calls.push(`pushSteer:${text}`),
    pushFileUpload: () => calls.push('pushFileUpload'),
    broadcast: (type: string, content: string) => sent.push({ type, content }),
    broadcastExcept: (_ws: unknown, type: string, content: string) => sent.push({ type, content })
  };
  return { hub: hub as HubHandler, sent, calls };
}

/** The socket is only ever used to EXCLUDE the sender from an echo. */
const ws = {} as never;

describe('input handling does not echo a seq-less user frame', () => {
  for (const writerBound of [true, false]) {
    it(`input, with the display writer ${writerBound ? 'bound' : 'unbound'}`, () => {
      const { hub, sent, calls } = makeHub({ writerBound });
      handleWsMessage(hub, ws, JSON.stringify({ type: 'input', text: 'a query typed by the user' }));

      expect(sent.filter((f) => f.type === 'user')).toEqual([]);
      expect(calls).toEqual(['submitInput:a query typed by the user']);
    });
  }

  it('a file-only input still submits a non-empty placeholder and pushes the upload', () => {
    const { hub, sent, calls } = makeHub({ writerBound: true });
    handleWsMessage(
      hub,
      ws,
      JSON.stringify({ type: 'input', files: [{ filename: 'a.txt', data: 'x', mimeType: 'text/plain' }] })
    );

    expect(calls).toEqual(['submitInput:(uploaded files)', 'pushFileUpload']);
    expect(sent.filter((f) => f.type === 'user')).toEqual([]);
  });

  it('steer pushes to the queue and never echoes (its journal write is synchronous)', () => {
    const { hub, sent, calls } = makeHub({ writerBound: true });
    handleWsMessage(hub, ws, JSON.stringify({ type: 'steer', text: 'a steering note' }));

    expect(sent.filter((f) => f.type === 'user')).toEqual([]);
    expect(calls).toEqual(['pushSteer:a steering note']);
  });
});
