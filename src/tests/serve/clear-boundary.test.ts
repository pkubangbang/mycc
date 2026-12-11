/**
 * clear-boundary.test.ts — the `/clear` boundary, end to end at the SEAMS
 *
 * It drives the REAL producer seams — `Triologue.clear()` → `emitControl` →
 * `onMessage` → `JsonlTranscriptWriter.append` — and pins the one fact the
 * whole hydration design rests on: **a clear is a record in the append-only
 * journal**, so it needs no side channel. The writer stamps it with its own
 * `seq`, the projection turns it into one `clear-history` row in stream
 * position, and a client folds that row to truncate its own log. `/history`
 * therefore never states a boundary number, and a reload re-derives exactly
 * what a live client saw.
 *
 * The cases that survive from the boundary-era suite are the ones that are NOT
 * about a separate boundary field: the source-level ordering (marker before
 * broadcast), the card-resolver drain, and the absence of a dedicated
 * `clear-conversation` frame.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Triologue } from '../../loop/triologue.js';
import { ServeHub } from '../../serve/serve-hub.js';
import { JsonlTranscriptWriter } from '../../loop/triologue/transcript.js';
import { projectDisplayRecords, readTranscriptRecords } from '../../serve/serve-history.js';
import { handleWsMessage } from '../../serve/serve-ws-handler.js';
import type { LogEntry } from '../../serve/serve-types.js';
import type { Message } from '../../types.js';

/** The sending socket. handleWsMessage only uses it for broadcastExcept. */
const fakeSender = {} as never;

/** An OPEN fake client: records every frame the hub sends it. */
interface FakeClient {
  readyState: number;
  sent: string[];
  send(payload: string): void;
}

function fakeClient(): FakeClient {
  return {
    readyState: 1, // WebSocket.OPEN
    sent: [],
    send(payload: string) {
      this.sent.push(payload);
    }
  };
}

/** Frames of one wire `type` a client received (parsed). */
function framesOf(client: FakeClient, type: string): Array<Record<string, unknown>> {
  return client.sent
    .map((raw) => {
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((f): f is Record<string, unknown> => f !== null && f.type === type);
}

describe('/clear — one journal record, one projected row, no side channel', () => {
  let tmpDir: string;
  let transcriptPath: string;
  let writer: JsonlTranscriptWriter;
  let triologue: Triologue;
  let hub: ServeHub;

  /** The projection of the journal on disk right now. */
  const rows = (): LogEntry[] => projectDisplayRecords(readTranscriptRecords(transcriptPath));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-boundary-'));
    transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    writer = new JsonlTranscriptWriter(transcriptPath);
    triologue = new Triologue({
      onMessage: (msg: Message) => {
        const { role, content, ...extra } = msg as Message & Record<string, unknown>;
        writer.append({ role, content, ...extra } as unknown as Parameters<typeof writer.append>[0]);
      },
      tokenThreshold: 50000,
      resultThreshold: 100000
    });
    hub = new ServeHub();
    hub.setTranscriptPath(transcriptPath);
    // The production wiring (activate.ts → wireOutputMirroring).
    writer.setDisplayObserver((record) => hub.broadcastDisplayRecord(record));
  });

  afterEach(() => {
    writer.setDisplayObserver(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('the clear record projects to ONE `clear-history` row, in stream position', () => {
    triologue.user('pre-clear question'); // seq 1
    triologue.user('another pre-clear question'); // seq 2
    expect(rows().map((r) => r.type)).toEqual(['user', 'user']);

    triologue.clear(); // seq 3 — a journal record like any other

    const projected = rows();
    // NOTHING is retracted: the projection is complete, and the clear is drawn
    // where it happened. A client that folds these rows in order empties its log
    // at the marker and keeps whatever follows.
    expect(projected.map((r) => r.type)).toEqual(['user', 'user', 'clear-history']);
    expect(projected[2]).toMatchObject({ type: 'clear-history', content: '', seq: 3 });

    triologue.user('post-clear question'); // seq 4
    const after = rows();
    expect(after.map((r) => r.type)).toEqual(['user', 'user', 'clear-history', 'user']);
    // The post-clear row is strictly above the marker, so a client watermark at
    // 3 admits it — the marker is what advances the watermark across the clear.
    expect(after[3].seq).toBe(4);
    expect(after[3].content).toBe('post-clear question');
  });

  it('the live stream carries the SAME clear record the journal holds', () => {
    const client = fakeClient();
    (hub as unknown as { clients: { add(ws: unknown): void } }).clients.add(client);

    triologue.user('pre-clear question'); // seq 1
    triologue.clear(); // seq 2

    // The clear reaches an open browser as a display RECORD (the writer forwards
    // kind 'clear'), so the live surface folds exactly what a reload projects.
    const streamed = framesOf(client, 'clear-history');
    expect(streamed).toHaveLength(1);
    expect(streamed[0].seq).toBe(2);
  });

  it('clearing drains a pending card resolver instead of leaving the agent blocked', async () => {
    // A card the browser can no longer show once its row is cut. The resolver
    // must answer "stop waiting" (null), or waitForCardResponse parks forever
    // behind an invisible widget — and the client's hasPendingCard keeps the
    // composer disabled.
    const pending = hub.waitForCardResponse('card-1');
    hub.clearDisplayedHistory();
    await expect(pending).resolves.toBeNull();
  });

  /**
   * THE BROWSER PATH.
   *
   * A magic query IS a prompt: the 魔法查询 `/clear` row submits the slash text
   * `/clear` through the ordinary input frame, PROMPT routes it to SLASH, and
   * `src/slashes/clear.ts` runs the one clear body.
   *
   * THERE IS NO `clear-conversation` FRAME. A dedicated side channel cleared the
   * triologue from outside the loop and aborted the parked browser wait, which
   * PROMPT reads as an autonomous iteration — the wiped session then answered
   * the re-injected context in a whole LLM turn and the browser showed that
   * reply as an "ack" row right after the clear.
   *
   * WHY THERE IS NO LOCAL COPY OF THE ROUTINE HERE. The body lives inline in
   * `agent-repl.ts` (a `main`-scope closure, not importable), so the binding is
   * asserted STRUCTURALLY below.
   */
  it('agent-repl keeps the ONE clear routine, and the terminal callback still names it', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/loop/agent-repl.ts'), 'utf-8');
    // No hub provider seam: the browser reaches the clear as a prompt, not as a
    // frame routed into the hub.
    expect(source).not.toContain('setClearConversationProvider');
    // The TERMINAL entry point must survive the refactor: same body, not a
    // second copy. Both callbacks naming the same function is the contract.
    expect(source).toMatch(/setDoubleCtrlLCallback\(\(\)\s*=>\s*clearConversation\(\)\)/);
    // Ordering, pinned at the source: the transcript marker (triologue.clear)
    // must precede the live broadcast (clearDisplayedHistory), or a reload and
    // an open page disagree about where the marker sits in the stream.
    const body = source.slice(source.indexOf('function clearConversation(): void'));
    const markerAt = body.indexOf('triologue.clear()');
    const broadcastAt = body.indexOf('clearDisplayedHistory()');
    expect(markerAt).toBeGreaterThan(-1);
    expect(broadcastAt).toBeGreaterThan(-1);
    expect(markerAt).toBeLessThan(broadcastAt);
    // The fresh-session reset travels with the boundary, not beside it.
    for (const step of [
      'sequence.fullClear()',
      'clearWrapUp()',
      'ctx.todo.clear()',
      'ctx.issue.clearAll()',
      'beginFreshSession(turn)',
      'reconcileServeStateAfterClear()'
    ]) {
      expect(body).toContain(step);
    }
  });

  it('the loop-owned clear journals its marker through the writer', () => {
    const client = fakeClient();
    (hub as unknown as { clients: { add(ws: unknown): void } }).clients.add(client);

    triologue.user('pre-clear question'); // seq 1

    // The ONE clear body, as the loop runs it (the WebUI's 魔法查询 `/clear` is
    // a prompt, so it reaches this same body through SLASH → clearCommand).
    triologue.clear();
    hub.clearDisplayedHistory();

    // The marker is durable: a reload re-derives it from the journal alone.
    const kinds = readTranscriptRecords(transcriptPath).map((r) => r.kind);
    expect(kinds.filter((k) => k === 'clear')).toHaveLength(1);
    const markerRows = rows().filter((r) => r.type === 'clear-history');
    expect(markerRows).toHaveLength(1);
  });

  it('there is NO dedicated clear WS frame: a magic query is a prompt', () => {
    // A `clear-conversation` side channel cleared the triologue from OUTSIDE the
    // loop and aborted the parked browser wait, which PROMPT reads as an
    // autonomous iteration — the wiped session then answered the re-injected
    // context in a whole LLM turn, and the browser showed that reply as an "ack"
    // row right after the clear. The frame is gone: the WebUI submits the slash
    // text `/clear` through the ordinary input path.
    const client = fakeClient();
    (hub as unknown as { clients: { add(ws: unknown): void } }).clients.add(client);
    triologue.user('still here');

    expect(() => handleWsMessage(hub, fakeSender, JSON.stringify({ type: 'clear-conversation' }))).not.toThrow();

    expect(framesOf(client, 'clear-history')).toHaveLength(0);
    expect(triologue.getMessages()).toHaveLength(1);
  });
});
