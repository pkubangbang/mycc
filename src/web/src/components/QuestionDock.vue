<script setup lang="ts">
import { computed, ref } from 'vue';
import type { PendingAsk } from '../types';
import { chatApi } from '../main';

/**
 * QuestionDock.vue - in-flow lead-ask card (docs/question-dock-prototype.md §3.2)
 *
 * Rendered at the TAIL of the chat flow (ChatLog, next to SteeringReviewCard)
 * while the server's ask queue is non-empty — NOT as a sticky bar above the
 * composer. Lead asks (bash-judge / git_commit / plan_on / DOSQ… —
 * 「只在terminal阻塞的事件」) block only the terminal; on the webui each
 * gets its own answer box here: submitting sends the `question-answer` WS
 * frame — the server's `question-state` snapshot is the single source of
 * truth, so the card disappears when (and only when) the server drops the
 * ask. No optimistic local removal: an unanswered frame would lie about
 * state we do not own (same rationale as resolveSteering).
 *
 * QUESTION MATRIX (lead/teammate × normal/auto): this card is the
 * lead@normal surface ("block waiting for human, show card in flow").
 * Teammate questions are NOT rendered here — they stay queued for the
 * drawer / PROMPT-resume cards (teammate@normal), and auto mode never
 * enqueues either kind (questions settle at intake in team.ts, asks short-
 * circuit in the serve ask() path). Ids share the question namespace, so
 * submitting an ask goes out on the identical `question-answer` frame.
 *
 * Boundary: capability props only (the ask list + the answer sender via
 * chatApi). Purely transient: NOT stored in state.messages, never persists
 * to the chat record, auto-disappears when the queue empties.
 */

/** One card-renderable ask entry. */
export interface DockEntry {
  id: number;
  /** The asker label ('lead' is implicit). */
  who: string;
  query: string;
}

const props = defineProps<{ asks: PendingAsk[] }>();

// Keep this projection reactive: the server can append/remove asks while the
// dock stays mounted. A one-time map would leave stale cards on screen.
const entries = computed<DockEntry[]>(() =>
  props.asks.map((a) => ({
    id: a.id,
    who: a.asker && a.asker !== 'lead' ? a.asker : 'lead',
    query: a.query
  }))
);

/** Per-entry answer drafts, keyed by entry id (independent boxes). */
const answers = ref<Record<number, string>>({});

function answerOf(id: number): string {
  return answers.value[id] ?? '';
}

function setAnswer(id: number, text: string): void {
  answers.value[id] = text;
}

function submit(id: number): void {
  const text = answerOf(id).trim();
  if (!text) return;
  chatApi.sendQuestionAnswer(id, text);
  // NO local queue mutation: the server's question-state snapshot removes
  // the question (confirmation is structural — same as steer-resolve).
}

function onAnswerKeydown(e: KeyboardEvent, id: number): void {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submit(id);
  }
}
</script>

<template>
  <div v-if="entries.length > 0" class="question-card-row">
    <div class="question-card" v-for="entry in entries" :key="entry.id">
      <div class="q-head">
        <span class="q-icon">⚠</span>
        <span class="q-kind">ask</span>
        <span class="q-sender">{{ entry.who }}</span>
      </div>
      <div class="q-query">{{ entry.query }}</div>
      <textarea
        class="q-answer"
        placeholder="回答…"
        rows="2"
        :value="answerOf(entry.id)"
        @input="setAnswer(entry.id, ($event.target as HTMLTextAreaElement).value)"
        @keydown="onAnswerKeydown($event, entry.id)"
      ></textarea>
      <div class="q-actions">
        <span class="q-spacer"></span>
        <button
          class="q-btn q-btn-primary"
          type="button"
          :disabled="!answerOf(entry.id).trim()"
          @click="submit(entry.id)"
        >
          submit
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.question-card-row {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 4px 16px;
  margin: 2px 0;
}
.question-card {
  max-width: 80%;
  width: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border-radius: 10px;
  background: var(--bubble-warn-bg);
  color: var(--text-primary);
  border: 1px solid var(--bubble-warn-border);
}
.q-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.q-icon {
  color: #d97706;
  font-weight: 700;
  flex-shrink: 0;
}
.q-kind {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-steering);
  font-weight: 700;
}
.q-sender {
  font-size: 12px;
  color: var(--text-secondary);
}
.q-query {
  font-size: 14px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 40vh;
  overflow: auto;
}
.q-answer {
  width: 100%;
  box-sizing: border-box;
  /* Inherit the card's own surface, not --bg-input-field: the dark theme's
     navy field color looks foreign inside the amber-warn card panel. */
  background: var(--bubble-warn-bg);
  color: var(--text-primary);
  border: 1px solid var(--border-input);
  border-radius: 8px;
  padding: 8px 10px;
  font: inherit;
  resize: vertical;
}
.q-answer:focus {
  outline: none;
  border-color: var(--accent);
}
.q-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.q-spacer {
  flex: 1;
}
.q-btn-primary {
  background: var(--accent);
  color: var(--accent-text);
  border: none;
  border-radius: 8px;
  padding: 6px 14px;
  cursor: pointer;
  font: inherit;
  font-weight: 600;
}
.q-btn-primary:disabled {
  background: var(--accent-disabled);
  border: none;
  opacity: 0.6;
  cursor: default;
}
</style>
