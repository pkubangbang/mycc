/**
 * question-center.ts - loop-homed singleton for pending teammate questions
 *
 * Teammate questions used to live as an incidental array on TeamManager
 * (`pendingQuestions`, team.ts). That placement caused the QuestionDock
 * BEFORE flaws (see docs/question-dock-prototype.md §1):
 *
 * 1. The queue had no observer surface, so the spinner, the prompt, and the
 *    webui could not project it — the question was log-ephemeral until the
 *    COLLECT drain rendered it as a blocking card.
 * 2. The webui could not answer mid-run: no WS frame addressed the queue,
 *    and the composer locked with a warning bar pointing at a card that
 *    would not exist until COLLECT.
 * 3. Answers had a single writer path (COLLECT), so pre-answered entries
 *    had nowhere to land and would re-block the user.
 *
 * This center is the single owner of the question queue (the design
 * invariant: THE QUEUE IS THE ONLY WRITER OF THE SCREEN). TeamManager is
 * the sole INTAKE writer (child IPC 'question' messages); answer writers
 * are resolveQuestion callers (terminal prompt footer, webui answer dialog,
 * and the COLLECT drain itself). Every mutation bumps a monotonic
 * `revision` and notifies subscribers with the WHOLE snapshot
 * ({revision, questions}); projections (spinner badge, prompt card, webui
 * dock) adopt a snapshot iff `revision > lastAdopted` — the same
 * revisioned-snapshot protocol as steering-manager.ts (see its header for
 * the identity rationale: clears need not name what they consumed).
 *
 * Pure, framework-free, side-effect-free: no imports at all, so it can be
 * unit-tested in the node-environment Vitest suite WITHOUT importing the
 * heavy serve-hub.ts module graph. Loop-homed: team.ts (context) may
 * import it, and the serve layer (hub) imports it to observe — matching
 * the steering-manager dependency direction (serve → loop OK for reads;
 * loop → serve banned).
 */

/** One queued question from a teammate. Mirrors team.ts's queue entries. */
export interface PendingQuestion {
  id: number;
  /** Teammate name that asked. */
  sender: string;
  /** IPC request id — the answer routes back through sendResponse. */
  reqId: number;
  /** The question text. */
  query: string;
  options?: { onEsc?: string; onEnter?: string };
}

/** The queue plus its version — the unit of client adoption. */
export interface QuestionSnapshot {
  revision: number;
  questions: PendingQuestion[];
}

/** Observer signature: called once per mutation with the post-mutation state. */
export type QuestionListener = (snapshot: QuestionSnapshot) => void;

export class QuestionCenter {
  /** Ordered questions; ids are monotonic within the process. */
  private questions: PendingQuestion[] = [];
  private idCounter = 0;
  /**
   * Monotonic queue version. Bumped by EVERY mutation (enqueue / resolve /
   * drop-for-sender / clear) so a client can order snapshots against each
   * other without relying on arrival order. Never reset, not even by clear().
   */
  private revision = 0;
  /** Registered observers (the hub registers exactly one, at start()). */
  private listeners = new Set<QuestionListener>();
  /**
   * Answer responder: sends the answer to the asking child (IPC response +
   * mailbox FYI). Registered by TeamManager — the sole owner of child IPC.
   * Every answer surface (terminal prompt footer, webui answer dialog) calls
   * resolve(), which removes the question and delegates here.
   */
  private responder: ((id: number, sender: string, reqId: number, answer: string) => void) | null = null;
  /**
   * Pre-answered register: question id → answer. Written by resolveQuestion
   * (any surface), consumed by the COLLECT drain — a pre-answered entry is
   * responded to without re-blocking the user.
   */
  private answered = new Map<number, string>();

  /** Current queue + version. The client-side unit of adoption. */
  snapshot(): QuestionSnapshot {
    return { revision: this.revision, questions: this.questions.slice() };
  }

  /** Current version only (read by the /history ETag composition). */
  getRevision(): number {
    return this.revision;
  }

  /**
   * Register the answer responder (TeamManager, sole owner of child IPC).
   * Returns the previous responder so the caller can restore it if needed.
   */
  setResponder(fn: (id: number, sender: string, reqId: number, answer: string) => void) {
    const prev = this.responder;
    this.responder = fn;
    return prev;
  }

  /**
   * Resolve one question: remove it from the queue (every projection drops
   * it) and dispatch the answer to the asker via the responder. Safe on an
   * unknown id (no-op) and on a missing responder (question is dropped; the
   * COLLECT drain's pre-answer path is not consulted because the question
   * is gone from the queue).
   */
  resolve(id: number, answer: string): void {
    const q = this.remove(id);
    if (!q) return;
    this.responder?.(q.id, q.sender, q.reqId, answer);
  }

  /** Test helper: the current responder (undefined when unregistered). */
  getResponder() {
    return this.responder ?? undefined;
  }

  /**
   * Register a mutation observer. Returns an unsubscribe function.
   *
   * Emission is INTRINSIC to mutation, deliberately: a projection added
   * later cannot be forgotten by a mutator that never calls it. A throwing
   * listener is isolated — the queue has already mutated by then; the emit
   * is a report, not part of the transaction.
   */
  onChange(listener: QuestionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Bump the revision and report the post-mutation snapshot to all observers. */
  private emit(): void {
    this.revision++;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        /* isolate observer failures */
      }
    }
  }

  /**
   * Enqueue a question, minting its stable id. Sole entry point for new
   * questions — only TeamManager's IPC intake calls it.
   */
  enqueue(entry: Omit<PendingQuestion, 'id'>): PendingQuestion {
    const question: PendingQuestion = { id: ++this.idCounter, ...entry };
    this.questions.push(question);
    this.emit();
    return question;
  }

  /** Peek question objects without consuming (projections read this). */
  peekQuestions(): PendingQuestion[] {
    return this.questions.slice();
  }

  /** The first pending question, if any (prompt card shows this). */
  peekHead(): PendingQuestion | undefined {
    return this.questions[0];
  }

  /** Queue length without consuming (spinner badge count). */
  count(): number {
    return this.questions.length;
  }

  /**
   * Record an answer for a queued question WITHOUT removing it from the
   * queue. The queue stays the single source of truth (projections keep
   * projecting until the drain pops it); the COLLECT drain sees the
   * pre-answered register and responds without re-blocking.
   *
   * Idempotent: re-answering the same id overwrites the stored answer.
   * Unknown ids are ignored (the question may have been dropped).
   */
  preAnswer(id: number, answer: string): void {
    if (this.questions.some((q) => q.id === id)) {
      this.answered.set(id, answer);
      this.emit();
    }
  }

  /** Take the pre-answered answer for a question, if one was recorded. */
  takePreAnswer(id: number): string | undefined {
    const answer = this.answered.get(id);
    if (answer !== undefined) {
      this.answered.delete(id);
    }
    return answer;
  }

  /**
   * Pop the head question (FIFO). The COLLECT drain iterates with this.
   * Mutates and emits — a popped question disappears from all projections.
   */
  popHead(): PendingQuestion | undefined {
    const head = this.questions.shift();
    if (head) {
      this.emit();
    }
    return head;
  }

  /**
   * Remove a single question by id (answer path). Mutates and emits when
   * found — the question disappears from all projections at once. Returns
   * the removed question, or undefined for an unknown id.
   */
  remove(id: number): PendingQuestion | undefined {
    const idx = this.questions.findIndex((q) => q.id === id);
    if (idx === -1) {
      return undefined;
    }
    const [removed] = this.questions.splice(idx, 1);
    this.answered.delete(id);
    this.emit();
    return removed;
  }

  /**
   * Drop every queued question sent by `sender` (their IPC response is the
   * caller's job — the center does not own IPC). Used when a teammate is
   * removed or the team is dismissed: asking the user a question whose asker
   * is gone is the misfire this prevents.
   */
  dropForSender(sender: string): PendingQuestion[] {
    const dropped: PendingQuestion[] = [];
    const kept: PendingQuestion[] = [];
    for (const q of this.questions) {
      if (q.sender === sender) {
        dropped.push(q);
        this.answered.delete(q.id);
      } else {
        kept.push(q);
      }
    }
    if (dropped.length > 0) {
      this.questions = kept;
      this.emit();
    }
    return dropped;
  }

  /** Drop everything (team dismissal). IPC responses are the caller's job. */
  clear(): PendingQuestion[] {
    const drained = this.questions;
    this.questions = [];
    this.answered.clear();
    if (drained.length > 0) {
      this.emit();
    }
    return drained;
  }
}

/**
 * Process-wide singleton accessor. The hub registers its observer exactly
 * once at start(); every other consumer reads.
 */
let instance: QuestionCenter | undefined;

export function getQuestionCenter(): QuestionCenter {
  if (!instance) {
    instance = new QuestionCenter();
  }
  return instance;
}

/** Test hook: reset the singleton between unit tests. */
export function resetQuestionCenter(): void {
  instance = undefined;
}
