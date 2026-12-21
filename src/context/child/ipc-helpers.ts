/**
 * ipc-helpers.ts - IPC communication primitives for child process
 *
 * IPC is transient and handles request-response concurrency only.
 * Mail from teammates goes through ctx.mail (file-based), not here.
 */

import type { TeammateStatus, TeammateTerminalReason, TeammateDelivery } from '../../types.js';
import { RingStateLog, type StateWalRecord } from '../shared/state-wal.js';

/**
 * This process's own state log.
 *
 * The teammate's state is INTERNAL to it: the ring is the record of what this
 * process did, and the parent holds its own ring fed by what travels on the
 * wire. Nothing is persisted — the log lives exactly as long as the sync does.
 */
const stateLog = new RingStateLog();

/**
 * Take the next state change into this process's ring and return the record to
 * send. A caller must send THAT record (not a rebuild of it) so both sides hold
 * the same `seq` for the same change.
 *
 * The parent applies a batch by ordering on `seq`, which is why a lost, delayed
 * or duplicated notification costs latency instead of correctness — the state
 * is recoverable from the record, never from the fact that a message arrived.
 */
function nextStateRecord(draft: {
  kind: StateWalRecord['kind'];
  status?: TeammateStatus;
  reason?: TeammateTerminalReason;
  delivery?: TeammateDelivery;
}): StateWalRecord {
  return stateLog.append(draft);
}

/**
 * Answer a replay request from the parent.
 *
 * This is the channel that makes a LOST WAKE a latency problem instead of a
 * lost state (RingSync `Poll`): the parent asks from its own cursor, and this
 * side answers with the suffix its ring still holds. `lost` is reported
 * separately from the records because an empty suffix has two very different
 * meanings — "caught up" and "the history you are missing was overwritten" —
 * and only this side can tell them apart.
 *
 * A parent whose cursor is already current gets `records: []`, `lost: false`,
 * which is the only shape that licenses a "nothing happened" conclusion.
 */
function handleStateReplay(msg: { reqId?: unknown; cursor?: unknown }): boolean {
  if (typeof msg.reqId !== 'number') return false;
  const cursor = typeof msg.cursor === 'number' && Number.isInteger(msg.cursor) && msg.cursor >= 0 ? msg.cursor : 0;
  const { records, lost, nextSeq } = stateLog.replaySince(cursor);
  process.send?.({ type: 'state_replay_result', reqId: msg.reqId, success: true, data: { records, lost, nextSeq } });
  return true;
}

/**
 * Pending request tracking
 */
interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Response message types from parent
 * All follow the same structure: reqId + success + optional data/error
 */
interface IpcResponse {
  type: 'db_result' | 'wt_result' | 'team_result' | 'question_result' | 'grant_result' | 'core_result' | 'wiki_result';
  reqId: number;
  success: boolean;
  data?: unknown;
  error?: string;
}

/**
 * Response types that resolve pending requests
 */
const RESPONSE_TYPES = new Set([
  'db_result',
  'wt_result',
  'team_result',
  'question_result',
  'grant_result',
  'core_result',
  'wiki_result'
]);

/**
 * Type guard to check if a message is an IPC response
 */
function isResponse(msg: {
  type: string;
  reqId?: unknown;
  success?: unknown;
  data?: unknown;
  error?: unknown;
}): msg is IpcResponse {
  return RESPONSE_TYPES.has(msg.type) && typeof msg.reqId === 'number';
}

/**
 * IPC Client for child process communication with parent
 * Only handles request-response pattern (sendRequest) and fire-and-forget (sendNotification)
 */
export class IpcClient {
  private reqIdCounter = 0;
  private pendingRequests = new Map<number, PendingRequest>();

  /**
   * Send a notification to parent (no response expected)
   */
  sendNotification(type: string, payload: Record<string, unknown>): void {
    process.send?.({ type, ...payload });
  }

  /**
   * Send a request to parent and wait for response
   * @param type - Message type
   * @param args - Request arguments
   * @param timeoutMs - Timeout in milliseconds (0 = no timeout, default 30000)
   */
  sendRequest<T>(type: string, args: Record<string, unknown>, timeoutMs = 30000): Promise<T> {
    return new Promise((resolve, reject) => {
      const reqId = ++this.reqIdCounter;
      this.pendingRequests.set(reqId, {
        resolve: (data) => resolve(data as T),
        reject
      });

      process.send?.({ type, reqId, ...args });

      if (timeoutMs > 0) {
        setTimeout(() => {
          if (this.pendingRequests.has(reqId)) {
            this.pendingRequests.delete(reqId);
            reject(new Error(`IPC request timeout: ${type}`));
          }
        }, timeoutMs);
      }
    });
  }

  /**
   * Handle incoming message from parent
   * Returns true if handled as a response, false otherwise
   */
  handleMessage(msg: { type: string; reqId?: unknown; success?: unknown; data?: unknown; error?: unknown }): boolean {
    // A replay request is answered from THIS side's ring. It is checked before
    // the response guard because it carries a `reqId` of its own (the parent's),
    // not one of ours.
    if (msg.type === 'state_replay_request') {
      return handleStateReplay(msg);
    }
    if (isResponse(msg)) {
      this.handleResponse(msg);
      return true;
    }
    return false;
  }

  /**
   * Handle response from parent for a pending request
   */
  private handleResponse(msg: IpcResponse): void {
    const pending = this.pendingRequests.get(msg.reqId);
    if (!pending) return;

    this.pendingRequests.delete(msg.reqId);

    if (msg.success) {
      pending.resolve(msg.data);
    } else {
      pending.reject(new Error(msg.error || 'Unknown error'));
    }
  }
}

/**
 * Global IPC client instance
 */
export const ipc = new IpcClient();

/**
 * Send status notification to parent.
 *
 * The change is recorded in THIS process's ring first, and the record that goes
 * on the wire is the one that was stored — same `seq`, same payload. A parent
 * that orders by `seq` is therefore ordering the child's real history, not a
 * fresh guess at it.
 */
export function sendStatus(status: TeammateStatus): void {
  const record = nextStateRecord({ kind: 'status', status });
  ipc.sendNotification('status', { status, state: record });
}

/**
 * Report WHY this phase ended to the parent, which owns the teammate record.
 *
 * The child cannot write this itself: `MemoryStore` is a module-level Map, so
 * the child's copy never contains the teammate row the parent created (the
 * worker is a separate `spawnTsx` process). A local write returns `false` and
 * the reason is lost — no exception to catch. The IPC notification is the only
 * channel, so the reason travels the same wire as `status`.
 *
 * `delivery` rides along because the transport outcome is a fact only this side
 * can observe (it is the side that attempted the mailbox append), while the lead
 * is the side that needs it.
 *
 * `process.send` is ASYNCHRONOUS, and a worker can be killed between sending
 * and flushing (see the lifecycle handlers in teammate-worker.ts). The returned
 * promise settles once the message is on the wire, so a caller that cannot rely
 * on later turns can await it instead of hoping the process outlives the write.
 */
export function sendTerminalReason(reason: TeammateTerminalReason, delivery: TeammateDelivery): Promise<void> {
  const record = nextStateRecord({ kind: 'terminal', reason, delivery });
  return new Promise((resolve) => {
    if (!process.send) {
      resolve();
      return;
    }
    try {
      process.send({ type: 'terminal_reason', reason, delivery, state: record }, () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Report the terminal reason AND the idle status as ONE acknowledged write, and
 * resolve only once the message is on the wire.
 *
 * Two separate sends are not safe here. The parent stops waiting the moment no
 * teammate is `working`, so the status must arrive — but the worker is usually
 * killed rather than unwound (the lifecycle handlers call `process.exit` from a
 * `setImmediate`), and that gives an in-flight `process.send` no chance to
 * flush. A real run showed the consequence: the parent saw the teammate go idle
 * while the reason/delivery it had just been told never landed, and the receipt
 * read "completed (no delivery recorded)".
 *
 * Combining them makes the pair atomic at the receiving end too: the parent
 * handles one message, so it cannot see `idle` derived from a reason-less state.
 */
export function sendTerminalIdle(reason: TeammateTerminalReason, delivery: TeammateDelivery): Promise<void> {
  const record = nextStateRecord({ kind: 'terminal', reason, delivery });
  return new Promise((resolve) => {
    if (!process.send) {
      resolve();
      return;
    }
    try {
      process.send({ type: 'terminal_idle', reason, delivery, state: record }, () => resolve());
    } catch {
      resolve();
    }
  });
}
