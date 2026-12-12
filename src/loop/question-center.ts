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
 * 3. Answers had a single writer path (COLLECT), so an answer given at the
 *    dock before COLLECT had nowhere to land and would re-block the user.
 *
 * This center is the single owner of the question queue (the design
 * invariant: THE QUEUE IS THE ONLY WRITER OF THE SCREEN). TeamManager is
 * the sole INTAKE writer (child IPC 'question' messages); answer writers
 * are resolve() callers (terminal prompt footer, webui answer dialog, and
 * the COLLECT drain itself). Every mutation bumps a monotonic `revision`
 * and notifies subscribers with the WHOLE snapshot
 * ({revision, questions}); projections (spinner badge, prompt card, webui
 * dock) adopt a snapshot iff `revision > lastAdopted` — the same
 * revisioned-snapshot protocol as steering-manager.ts (see its header for
 * the identity rationale: clears need not name what they consumed).
 *
 * ── Scope: teammate questions ONLY ──
 * Lead-side asks (bash-judge confirmations, git_commit, plan_on/off,
 * hand_over, external-path grants…) do NOT enter this queue. A lead ask
 * stops the loop, so it is either answered in the foreground or
 * invalidated: on the webui it is a BLOCKING card broadcast by
 * `agentIO.ask()` (`askViaCard` → hub.broadcastCard / waitForCardResponse),
 * in the terminal it is the LineEditor prompt, and in auto mode it settles
 * at intake with its `onEsc` default. See
 * docs/question-dock-prototype.md §3.4 for the ruling and §3.2 for the
 * dock's collapsed single-row projection.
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

/**
 * How a lead-side ask's answer surface renders it. Declared at the ask's
 * SOURCE by `toAskSpec` (src/loop/ask-spec.ts) from the same grammar the
 * terminal LineEditor honours, so the webui blocking card offers the same
 * buttons the terminal would accept (no divergence between the two surfaces):
 * - `input`   — free text only.
 * - `confirm` — one button for `options.onEnter` (Enter-to-continue).
 * - `choice`  — one button per trailing `[a/B/c]` token (uppercase = default).
 * - `notice`  — a single OK button resolving to `options.onEnter`; the answer
 *               is normally the EMPTY string, so the answer surface must never
 *               demand non-empty text (an empty answer is a complete answer).
 * - `pathscope` — the external-path permission ask: the requested path is
 *               rendered as clickable chips (each chip = grant that prefix and
 *               everything under it; the final chip = that file only) plus a
 *               free-text path box. Only the caller's `pathScope` option
 *               produces it, never the query grammar.
 */
export type AskKind = 'input' | 'confirm' | 'choice' | 'notice' | 'pathscope';

/**
 * Runtime guard for {@link AskKind}.
 *
 * A card read back from the journal is untrusted input: `kind` selects which
 * answer controls a surface renders, so a hand-edited or legacy record must not
 * reach a component as an unhandled mode. The guard keeps the list of kinds in
 * one place — adding a kind here (and to the union) is the whole change.
 */
export function isAskKind(value: unknown): value is AskKind {
  return value === 'input' || value === 'confirm' || value === 'choice' || value === 'notice' || value === 'pathscope';
}

/** One selectable answer on a `choice`/`confirm`/`notice` ask. */
export interface AskChoice {
  label: string;
  value: string;
  /** True for the bracket's uppercase token (the Enter/default answer). */
  isDefault?: boolean;
}

/**
 * ONE ask, as every surface receives it.
 *
 * `question` is the complete sentence the user is being asked — no legend, no
 * terminal shorthand, nothing a surface has to strip. `mode` says HOW the ask
 * is answered, which is what selects the answer controls:
 *
 *  - `free`      a textarea (`input`);
 *  - `confirm`   Continue / Cancel;
 *  - `choice`    one button per `choices` token;
 *  - `notice`    a single OK;
 *  - `pathscope` the nested path picker (`pathScope` payload).
 *
 * A surface renders `question` verbatim and adds only what ITS OWN answer
 * controls need. The terminal additionally prints the `y`/`yy`/`n`/`<path>`
 * legend because the terminal user answers by TYPING those tokens; the webui
 * card shows the chips instead and therefore prints no legend. Neither side
 * parses the question text to decide what to show.
 */
export interface AskSpec {
  /** The question, exactly as both surfaces display it. */
  question: string;
  mode: AskKind;
  /** `choice` / `confirm` / `notice`: the selectable answers. */
  choices?: AskChoice[];
  /** `pathscope`: the structured permission ask behind the chips. */
  pathScope?: import('./path-scope-ask.js').PathScopeAsk;
  /** Enter's default answer, where the surface offers one. */
  onEnter?: string;
  /** ESC's default answer (the safe/deny value in auto mode). */
  onEsc?: string;
  /** Pre-filled text of the answer box. */
  initialContent?: string;
  /** Placeholder of the answer box. */
  placeholder?: string;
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
   * Answer a queued question: remove it (a no-op on an unknown id) and, when
   * found, delegate to the responder so the asking child's awaiting Promise
   * resolves inline. Safe on an unknown id (no-op) and on a missing
   * responder (the question is still removed — it has no answer surface to
   * ride once resolved).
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
   * questions — only TeamManager's IPC intake calls it. Auto-mode questions
   * never reach here: the intake settles them with the source:'auto'
   * default before enqueueing.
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

  /** Find one queued question by id (answer path resolves through `resolve`). */
  get(id: number): PendingQuestion | undefined {
    return this.questions.find((q) => q.id === id);
  }

  /** The first pending question, if any (prompt card shows this). */
  peekHead(): PendingQuestion | undefined {
    return this.questions[0];
  }

  /** Queue length without consuming (spinner badge count). */
  count(): number {
    return this.questions.length;
  }

  /** The full snapshot (projections and per-socket replays read this). */
  snapshot(): QuestionSnapshot {
    return { revision: this.revision, questions: this.questions.slice() };
  }

  /**
   * Register the answer responder (TeamManager binds child IPC here).
   * Unregistering with null is honoured on teardown.
   */
  setResponder(responder: ((id: number, sender: string, reqId: number, answer: string) => void) | null): void {
    this.responder = responder;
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
    this.emit();
    return removed;
  }

  /**
  /** Drop everything (team dismissal). IPC responses are the caller's job. */
  clear(): PendingQuestion[] {
    const drained = this.questions;
    this.questions = [];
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
