/**
 * chat-flow.ts - the ONE chat-flow data model shared by the CLI and the webui
 *
 * The chat flow is two append-only logs:
 *
 *   EVENTS     what happened, in time order: the user's query, the agent's
 *              reply, tool calls/results, and every ASK (a question the agent
 *              poses to the user). Events are the "background thread" — they
 *              are the single stream both surfaces render.
 *   DECISIONS  what the user said ABOUT a question. A decision is async and
 *              always exists in a pair with its question, keyed by `questionId`.
 *
 * Both logs are append-only, so they sync server → webui clients robustly:
 * a client asks "give me everything after seq N" and replays the rest.
 *
 * ── Division of labour between questioner and surface ──
 * The QUESTIONER (agent loop) emits the COMMON parts of a question event:
 * its kind, the path/choices payload, the question text. The SURFACES (CLI
 * LineEditor, webui card) own only the ANSWER CONTROLS (typed y/yy/n legend
 * vs. path chips) and the DECISION DISPLAY. Once answered, the answer is
 * appended to the decision log and shown back by each surface on its own.
 *
 * Pure, framework-free, side-effect-free: no imports, so it can be unit-tested
 * in the node-environment Vitest suite and imported by both the loop (CLI)
 * and the serve/web layer.
 */
import type { AskKind, AskSpec } from './question-center.js';

/** One entry of the event log. */
export interface ChatEvent {
  /** Monotonic, append-only sequence within the process. */
  seq: number;
  /** Wall-clock time the event was appended. */
  at: number;
  kind: 'user' | 'assistant' | 'tool' | 'ask';
  /** For kind === 'ask': the stable id decisions pair with. */
  questionId?: string;
  /** For kind === 'ask': the common question payload (kind/choices/path). */
  ask?: AskSpec;
  /** Free-text payload for user/assistant/tool events. */
  text?: string;
}

/** One entry of the decision log — the user's answer to a question. */
export interface ChatDecision {
  /** Monotonic, append-only sequence within the process. */
  seq: number;
  at: number;
  /** The question event this decision answers. */
  questionId: string;
  /** The raw answer string (token, free text, or encoded path-scope doc). */
  answer: string;
}

/** The pair a surface renders as ONE question card: ask event + its decision (if any). */
export interface QuestionPair {
  event: ChatEvent & { kind: 'ask' };
  decision: ChatDecision | undefined;
}

/**
 * In-memory chat-flow log. The hub broadcasts snapshots of this to the webui;
 * the CLI reads it directly. Append-only: entries are never mutated or removed.
 */
export class ChatFlow {
  private events: ChatEvent[] = [];
  private decisions: ChatDecision[] = [];
  private eventSeq = 0;
  private decisionSeq = 0;
  private listeners = new Set<(flow: ChatFlowSnapshot) => void>();

  /** Append an event (question asks mint their questionId here). */
  appendEvent(entry: Omit<ChatEvent, 'seq' | 'at'> & { at?: number }): ChatEvent {
    const event: ChatEvent = { seq: ++this.eventSeq, at: entry.at ?? Date.now(), ...entry };
    this.events.push(event);
    this.emit();
    return event;
  }

  /** Append a question event, minting a stable questionId. Returns the id. */
  askQuestion(ask: AskSpec): string {
    const questionId = `q-${++this.eventSeq}-${Date.now()}`;
    this.events.push({ seq: this.eventSeq, at: Date.now(), kind: 'ask', questionId, ask });
    this.emit();
    return questionId;
  }

  /** Append a decision answering a question. */
  appendDecision(questionId: string, answer: string): ChatDecision {
    const decision: ChatDecision = { seq: ++this.decisionSeq, at: Date.now(), questionId, answer };
    this.decisions.push(decision);
    this.emit();
    return decision;
  }

  /** All ask events paired with their decision (undefined while unanswered). */
  questionPairs(): QuestionPair[] {
    return this.events
      .filter((e): e is ChatEvent & { kind: 'ask' } => e.kind === 'ask')
      .map((event) => ({
        event,
        decision: this.decisions.find((d) => d.questionId === event.questionId)
      }));
  }

  /** Events after a given seq (for incremental sync). */
  eventsSince(seq: number): ChatEvent[] {
    return this.events.filter((e) => e.seq > seq);
  }

  /** Decisions after a given seq (for incremental sync). */
  decisionsSince(seq: number): ChatDecision[] {
    return this.decisions.filter((d) => d.seq > seq);
  }

  onChange(listener: (flow: ChatFlowSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): ChatFlowSnapshot {
    return {
      events: this.events.slice(),
      decisions: this.decisions.slice(),
      lastEventSeq: this.eventSeq,
      lastDecisionSeq: this.decisionSeq
    };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const l of this.listeners) {
      try {
        l(snap);
      } catch {
        /* isolate observer failures */
      }
    }
  }
}

/** The wire/replay unit: whole logs plus high-water marks. */
export interface ChatFlowSnapshot {
  events: ChatEvent[];
  decisions: ChatDecision[];
  lastEventSeq: number;
  lastDecisionSeq: number;
}

/** Process-wide singleton accessor. */
let instance: ChatFlow | undefined;

export function getChatFlow(): ChatFlow {
  if (!instance) {
    instance = new ChatFlow();
  }
  return instance;
}

/** Test hook: reset the singleton between unit tests. */
export function resetChatFlow(): void {
  instance = undefined;
}

/** Re-export for surfaces that only need the type union. */
export type { AskKind };
