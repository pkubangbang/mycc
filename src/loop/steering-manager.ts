/**
 * steering-manager.ts - the loop-owned steering queue for WebUI mid-task notes
 *
 * LOOP ENHANCER. Like `HintRound` (see hint-round.ts), this is a loop enhancer:
 * a collaborator the loop consults inside a step, constructed ONCE by the
 * composition root and handed to the states that read it. It owns no binding
 * to a state and no per-round state — only the process-wide queue and its
 * monotonic revision.
 *
 * WebUI mid-task steering (notes sent from the browser while the agent works)
 * used to live as an incidental field on ServeHub (`steeringQueue`). That
 * placement caused four defects:
 *
 * 1. 停止-button race: ServeHub.stop() wiped the queue, so a note sent in the
 *    stop window (停止 → wrap-up → PROMPT) was silently destroyed while the
 *    frontend buffer kept showing it.
 * 2. Latent boundary defect: loop states consumed steering via
 *    getServeHub() — a side-effect-instantiating lazy singleton — from inside
 *    src/loop/**, the wrong dependency direction for pure reads.
 * 3. /history payload type mismatch: the hub serialized note TEXTS, while the
 *    frontend types steeringBuffer as {id,text}[] — ids were lost on reload.
 * 4. Ownership was implicit: nothing enforced that only the hub (owner of the
 *    parallel WS input) writes, though only-hub-writes is the safety property
 *    peer-wire verification relies on (peer frames never inject steering).
 *
 * OWNERSHIP
 * ---------
 * `MachineEnv.steering` holds the process's manager. `AgentStateMachine` (the
 * composition root) constructs exactly one and publishes the same instance
 * through `setSteeringManager()` for consumers assembled outside it. So "who
 * holds the mutable queue" is visible in the state machine's data model
 * instead of being implicit in a module-level lazy singleton.
 *
 * ServeHub is the sole WRITER (only it sees the 'steer' WS frame); loop states
 * are READERS via `env.steering` (drainNotes/takeDelivered/isNonEmpty).
 * Serve → loop imports are fine (the hub imports this module); loop → serve
 * reads are banned (see the steering-boundary test).
 *
 * Parked-PROMPT delivery policy (`takeForDelivery`): a parked PROMPT loop
 * cannot poll — `waitForInput` is a blocking IPC wait with no executor
 * between arm and the next inbound event. Delivery therefore rides three
 * instants (note-arrival write-point in pushSteer, park-arm point in
 * waitForInput, wrap-up settle wake in esc-wrap-up), each re-running the same
 * pure boolean check after whichever event lands last. See
 * docs/archived/steering-manager-plan.md §3-§5.
 *
 * Pure, framework-free, side-effect-free: no imports at all, so it can be
 * unit-tested in the node-environment Vitest suite WITHOUT importing the
 * heavy serve-hub.ts module graph (Express + Vite + agent-io).
 *
 * ── Revisioned snapshots (the identity fix) ──────────────────────────────
 * The WebUI used to reconstruct this queue from DELTA events: `steer-echo`
 * (add one, carries an id) and `steer-flush` (clear all, carries NOTHING).
 * A clear-all event cannot be attributed to a specific drain, so the client
 * had to GUESS whether its own `steer-resolve` had landed (see the deleted
 * src/web/src/resolve-guard.ts) and an in-flight /history snapshot could
 * re-insert an already-resolved note.
 *
 * Every mutation now bumps a monotonic `revision` and notifies subscribers
 * with the WHOLE queue ({revision, notes}). The hub registers ONE observer
 * (ServeHub.start) and broadcasts it as `steer-state`; the client adopts a
 * snapshot iff `revision > lastAdopted`. Consequences:
 *   - drains need not name what they consumed (the snapshot says what
 *     SURVIVED), so attribution is structural rather than inferred;
 *   - a stale /history snapshot carries an older revision and is rejected;
 *   - the resolve guard, id-deduping on echoes, and the `steer:<length>`
 *     ETag all disappear (length cannot see id churn; revision can).
 * The revision is per-process: a new serve process starts at 0, so a client
 * that outlives the process must reset its adopted revision (see
 * fetchConfig's session-change branch in main.ts).
 */

export interface SteeringNote {
  id: number;
  text: string;
  /**
   * Whether this note's own `'steer'` submission record became DURABLE in the
   * journal. Stamped by the hub right after it journals the note, read at
   * delivery time.
   *
   * It exists so a delivery row may drop its own display copy ONLY when the
   * submission row provably exists. If the journal write failed, the delivery
   * row is the only trace of the note and must keep rendering.
   */
  journaled?: boolean;
}

/** The queue plus its version — the unit of client adoption. */
export interface SteeringSnapshot {
  revision: number;
  notes: SteeringNote[];
}

/** Observer signature: called once per mutation with the post-mutation state. */
export type SteeringListener = (snapshot: SteeringSnapshot) => void;

/**
 * Resolve a steering queue with positive "boomerang" semantics:
 *
 * - `sendIds` declares which note ids to SEND.
 * - Every note NOT in `sendIds` is implicitly DISCARDED.
 * - The WHOLE queue is drained atomically (returned notes are the selected
 *   subset in queue order), so a later peek sees an empty queue and cannot
 *   re-synthesize the same notes.
 *
 * Filter-based, NOT id-de-duplicated: when two notes share an id, a single
 * sendIds entry selects BOTH (pinned by the duplicate-id test, A4 contract).
 *
 * @param queue - the current ordered queue (caller replaces it with `[]`).
 * @param sendIds - ids to send; empty/omitted means "discard all".
 * @returns the selected notes in queue order (empty when nothing selected).
 */
export function resolveSteeringQueue(queue: SteeringNote[], sendIds: number[] = []): SteeringNote[] {
  return queue.filter((n) => sendIds.includes(n.id));
}

/**
 * Join selected steering notes for submission. Blank-line separated so each
 * note remains visually distinct in the synthesized/echoed text.
 */
export function joinSteeringNotes(notes: SteeringNote[]): string {
  return notes.map((n) => n.text).join('\n\n');
}

/** Why a parked-delivery attempt did (or did not) hand notes to the loop. */
export type TakeForDeliveryReason = 'deliver' | 'empty-queue' | 'not-parked' | 'wrapup-open';

/**
 * Name the outcome of `takeForDelivery`'s decision, so a caller that gets
 * `null` can say WHICH reason fired.
 *
 * Three of the five matrix rows return `null` and are indistinguishable at the
 * call site — the caller only knows the two booleans it passed in. A held note
 * therefore could not be explained after the fact ("was the queue empty, was
 * the loop not parked, or was a wrap-up in flight?"), which is what the
 * delivery trace needs to answer.
 *
 * `takeForDelivery` delegates to this so the matrix has one source of truth.
 */
export function explainTakeForDelivery(
  queueLength: number,
  isParked: boolean,
  wrapUpInFlight: boolean
): TakeForDeliveryReason {
  if (queueLength === 0) return 'empty-queue';
  if (!isParked) return 'not-parked';
  if (wrapUpInFlight) return 'wrapup-open';
  return 'deliver';
}

export class SteeringManager {
  /** Ordered notes; ids are monotonic within the process (never reset by clear()). */
  private notes: SteeringNote[] = [];
  private idCounter = 0;
  /** Reason passed to the last clear() — diagnostics for a silent wipe. */
  private lastClearReason = 'never';
  /**
   * Monotonic queue version. Bumped by EVERY mutation (add / drain / resolve
   * / clear) so a client can order snapshots against each other without
   * relying on arrival order — the whole point of the revisioned-snapshot
   * protocol (see the header). Never reset, not even by clear().
   */
  private revision = 0;
  /** Registered observers (the hub registers exactly one, at start()). */
  private listeners = new Set<SteeringListener>();
  /**
   * Delivery-provenance register: note id → "is this note's own `'steer'`
   * submission row durable?" Armed by the hub at RESOLVE time (inside the
   * branch that really invokes the parked resolver) and consumed once by
   * PROMPT, so it describes exactly one turn.
   *
   * Keyed by note ID, never by text: a user may type a sentence identical to an
   * earlier note, and `joinSteeringNotes` joins N notes with '\n\n' so a text
   * key would not even match the joined delivery.
   *
   * It lives on this loop-homed singleton because the delivery text crosses a
   * promise boundary between the serve layer (which writes it) and PROMPT
   * (which journals the query). That keeps `src/loop/**` a READER of the
   * manager and spares it any reach into the hub (see steering-boundary test).
   */
  private delivered = new Map<number, boolean>();
  /** Text handed to PROMPT by the last delivery, to recognise a typed repeat. */
  private deliveredText = '';

  /** Current queue + version. The client-side unit of adoption. */
  snapshot(): SteeringSnapshot {
    return { revision: this.revision, notes: this.notes.slice() };
  }

  /** Current version only (read by the /history ETag composition). */
  getRevision(): number {
    return this.revision;
  }

  /**
   * Register a mutation observer. Returns an unsubscribe function.
   *
   * Emission is INTRINSIC to mutation, deliberately: the previous design made
   * each drain site hand-broadcast `steer-flush`, so a new drain site added
   * later would silently forget to notify anyone. Callers of the mutators
   * cannot forget a listener they never call.
   *
   * A throwing listener is isolated — one bad observer must not break a
   * mutation (the queue has already been mutated by then; the emit is a
   * report, not part of the transaction).
   */
  onChange(listener: SteeringListener): () => void {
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
   * Append a note, minting its stable id. Sole entry point for new notes —
   * only ServeHub (owner of the WS 'steer' frame) calls it.
   */
  addNote(text: string): SteeringNote {
    const note: SteeringNote = { id: ++this.idCounter, text };
    this.notes.push(note);
    this.emit();
    return note;
  }

  /**
   * Atomically resolve the queue with boomerang semantics. The whole queue
   * drains in one step: `selected` carries the notes to submit, `discarded`
   * carries the implicitly-dropped remainder (kept for source-side verbose
   * logging in the hub). Duplicate ids are not de-duplicated (A4).
   */
  resolveBoomerang(sendIds: number[] = []): { selected: SteeringNote[]; discarded: SteeringNote[] } {
    const drained = this.drainNotes();
    const selected = resolveSteeringQueue(drained, sendIds);
    const selectedSet = new Set(selected);
    const discarded = drained.filter((n) => !selectedSet.has(n));
    return { selected, discarded };
  }

  /** Peek note objects ({id,text}) without consuming. */
  peekNotes(): SteeringNote[] {
    return this.notes.slice();
  }

  /** Peek note texts without consuming (PROMPT synthesis gate). */
  peekTexts(): string[] {
    return this.notes.map((n) => n.text);
  }

  /**
   * Atomically take all notes; queue becomes empty. A no-op drain does NOT
   * emit — an empty queue has no state change to report (a drain site runs on
   * every COLLECT, and a pointless emit per turn would spam every client).
   */
  drainNotes(): SteeringNote[] {
    if (this.notes.length === 0) return [];
    const drained = this.notes;
    this.notes = [];
    this.emit();
    return drained;
  }

  /** Non-consuming emptiness flag (awaitTeammates / background peek polls). */
  isNonEmpty(): boolean {
    return this.notes.length > 0;
  }

  /**
   * Parked-delivery decision core. Returns the drained notes only when the
   * loop is parked waiting for input AND the wrap-up window is closed;
   * returns null (hold) otherwise — the caller then defers to a later seam.
   *
   * Matrix (docs/archived/steering-manager-plan.md §3):
   *   empty queue                        → null (nothing to deliver)
   *   !isParked  && !wrapUpInFlight      → null (hold; turn drains collect)
   *   !isParked  &&  wrapUpInFlight      → null (hold)
   *    isParked  && !wrapUpInFlight      → drained notes (deliver)
   *    isParked  &&  wrapUpInFlight      → null (hold; wake seam delivers)
   *
   * Hold-during-wrapup justification: submitting an input while the wrap-up
   * promise is in flight risks evaluateWrapUp → rollback, whose wrap-up-mark
   * truncation would delete the just-appended query message.
   */
  takeForDelivery(isParked: boolean, wrapUpInFlight: boolean): SteeringNote[] | null {
    if (explainTakeForDelivery(this.notes.length, isParked, wrapUpInFlight) !== 'deliver') return null;
    return this.drainNotes();
  }
  /**
   * Stamp whether a queued note's own submission record is durable. Called by
   * the hub right after it journals the note; a no-op when the note already
   * left the queue (the write seam delivered it synchronously — that path
   * carries the verdict it stamped before flushing).
   */
  markJournaled(noteId: number, journaled: boolean): void {
    const note = this.notes.find((n) => n.id === noteId);
    if (note) note.journaled = journaled;
  }

  /**
   * Record that notes were really delivered INTO THE LOOP — a parked PROMPT wait
   * actually resolved with them — and whether each one's `'steer'` row is
   * durable.
   *
   * Called by the hub at resolve time, never at drain time: `resolveSteering`
   * drains the queue unconditionally and then calls `submitInput`, which
   * silently drops the text when no wait is parked. Arming a mark there would
   * strand it and later suppress the bubble of a genuinely typed query.
   */
  markDelivered(noteIds: readonly number[], journaled: readonly boolean[], text: string): void {
    noteIds.forEach((id, i) => this.delivered.set(id, journaled[i] === true));
    this.deliveredText = text;
  }

  /**
   * Consume the delivery provenance — read exactly once by PROMPT, immediately
   * after its input wait resolves, so a mark can never outlive its turn.
   *
   * Consume-on-read and always defined (never `undefined`), so a caller cannot
   * leave a stale value behind on a re-prompt. The delivered TEXT rides along
   * because the steering synthesis can rewrite the query afterwards, and only
   * the raw delivered text can be compared with what the bridge handed over.
   */
  takeDelivered(): { delivered: number; journaled: number; text: string } {
    let journaled = 0;
    for (const ok of this.delivered.values()) {
      if (ok) journaled++;
    }
    const delivered = this.delivered.size;
    const text = this.deliveredText;
    this.delivered.clear();
    this.deliveredText = '';
    return { delivered, journaled, text };
  }

  /** Wipe the queue. Lifecycle-only: terminal stop / input fallback (A2) —
   * never called by restartServe() or any park-time seam.
   *
   * Emits even when already empty (unlike drainNotes): clear() is an
   * authoritative "queue is empty" statement, and a client that missed
   * earlier events can then be re-synced by the resulting snapshot.
   *
   * `reason` (row loop-b/005): the INPUT-FALLBACK wipe drops notes the user
   * typed in the WebUI AFTER they were journaled into the durable transcript,
   * with the hub's observer already unsubscribed — so the bubble survives in
   * /history while the note never reaches the agent. Naming the reason lets the
   * caller record that drop (see WebInputProvider's fallback) instead of it
   * being silent.
   */
  clear(reason: string = 'clear'): void {
    this.lastClearReason = reason;
    this.notes = [];
    // A wipe invalidates the QUEUE, not the delivery PROVENANCE. The marks
    // describe notes that were already handed to a parked wait and already
    // journaled; the turn that consumes them has not run yet. Wiping them here
    // makes PROMPT read `delivered = 0` and journal the delivery as an ordinary
    // query row — right next to the submission row that already rendered, so
    // the same text becomes two bubbles. The empty-queue ACK path reaches this
    // method, so that window is one stale client message wide.
    //
    // `takeDelivered()` clears both maps itself when the wait resolves, which is
    // the only point at which they are genuinely spent.
    this.emit();
  }

  /** Why the queue was last wiped — read by callers that log the drop. */
  getLastClearReason(): string {
    return this.lastClearReason;
  }
}

/**
 * The composition root's holder for THIS process's manager.
 *
 * `AgentStateMachine` (the loop's composition root) constructs one
 * `SteeringManager` per process and hands the SAME instance to every consumer
 * that lives OUTSIDE the state machine — ServeHub, WebInputProvider, the
 * teammate/bg liveness probes — via `setSteeringManager()`. Loop states never
 * come through here: they read `env.steering`, so the owner of the mutable
 * queue is visible in the state machine's own data model.
 *
 * The holder exists only because those out-of-loop consumers are assembled
 * before (or independently of) the machine; it is a POINTER to the owner's
 * instance and never an owner itself: the FIRST registration wins, and
 * `setSteeringManager` returns that effective owner so a caller can adopt it
 * instead of keeping a queue nothing writes to.
 *
 * Reads before any registration return one SHARED empty manager: "no writer
 * yet" and "nothing queued" are indistinguishable to a reader, a probe must
 * never side-effect-instantiate the real owner, and a writer pair such as
 * addNote/markJournaled must land on the same object.
 */
let registered: SteeringManager | null = null;
/**
 * The one manager handed out before any registration. Stable identity on
 * purpose: a writer pair such as `addNote()` then `markJournaled()` issues two
 * separate `getSteeringManager()` calls and must land on the SAME object, or
 * the note is journaled but never queued. Nothing writes before the
 * composition root registers, so this instance stays empty in practice.
 */
const unregistered = new SteeringManager();

/**
 * Register the process's manager and return the EFFECTIVE owner.
 *
 * The first registration wins: a second one is refused so a later construction
 * can never re-point the writer away from the queue the live machine drains.
 * The return value is therefore what the caller must USE — adopting it makes
 * "env.steering is not the owner's instance" unrepresentable.
 */
export function setSteeringManager(manager: SteeringManager): SteeringManager {
  if (!registered) registered = manager;
  return registered;
}

/**
 * Drop the registration. TEST-ONLY seam: the holder is process-global, so a
 * suite that installs its own manager must be able to hand the process back in
 * the state it found (no owner) without re-creating the module.
 */
export function __resetSteeringManagerForTests(): void {
  registered = null;
}

/** The registered manager, or the shared empty one when none is registered. */
export function getSteeringManager(): SteeringManager {
  return registered ?? unregistered;
}
