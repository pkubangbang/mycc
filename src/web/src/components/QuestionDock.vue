<script setup lang="ts">
import { ref, computed } from 'vue';
import type { PendingQuestion, PendingAsk } from '../types';
import { chatApi } from '../main';

/**
 * QuestionDock.vue - sticky pending-question dock (docs/question-dock-prototype.md §3.2)
 *
 * One dock line pinned above the composer while the server's question queue
 * is non-empty. The FIRST question's brief owns the largest area; a
 * "show next" switcher + counter cycle through the queue. Clicking/tapping
 * the line opens the answer dialog; submitting sends the `question-answer`
 * WS frame — the server's `question-state` snapshot is the single source of
 * truth, so the dock disappears when (and only when) the server drops the
 * question. No optimistic local removal: an unanswered frame would lie
 * about state we do not own (same rationale as resolveSteering).
 *
 * ASK entries (bash-judge / git_commit / DOSQ… — 「只在terminal阻塞的事件」)
 * render in the SAME dock: they block only the terminal; on the webui they
 * are persistent, non-blocking, answerable at any moment. Ids share the
 * question namespace, so submitting an ask goes out on the identical
 * `question-answer` frame.
 *
 * Boundary: capability props only (the entry list + the answer sender).
 * The 375px compact bar is CSS (container query) — no JS width measuring.
 */

/** One dock-renderable entry: a question or an ask, unified for the line/dialog. */
export interface DockEntry {
  id: number;
  /** '@name' for questions, the asker label for asks. */
  who: string;
  query: string;
  kind: 'question' | 'ask';
}

const props = defineProps<{ questions: PendingQuestion[]; asks: PendingAsk[] }>();

const entries = computed<DockEntry[]>(() => [
  ...props.questions.map<DockEntry>((q) => ({
    id: q.id,
    who: `@${q.sender}`,
    query: q.query,
    kind: 'question' as const
  })),
  ...props.asks.map<DockEntry>((a) => ({
    id: a.id,
    who: a.asker && a.asker !== 'lead' ? a.asker : 'lead',
    query: a.query,
    kind: 'ask' as const
  }))
]);

/** Which queue slot the dock line currently shows. Wraps via modulo. */
const cursor = ref(0);
const dialogOpen = ref(false);
const answerText = ref('');

const current = computed(() => entries.value[cursor.value % Math.max(1, entries.value.length)]);
const total = computed(() => entries.value.length);
const position = computed(() => `${(cursor.value % Math.max(1, total.value)) + 1}/${total.value}`);

function next(): void {
  if (total.value > 0) cursor.value = (cursor.value + 1) % total.value;
}

function openDialog(): void {
  answerText.value = '';
  dialogOpen.value = true;
}

function submit(): void {
  const q = current.value;
  if (q && answerText.value.trim()) {
    chatApi.sendQuestionAnswer(q.id, answerText.value);
    dialogOpen.value = false;
    // NO local queue mutation: the server's question-state snapshot removes
    // the question (confirmation is structural — same as steer-resolve).
  }
}

function onAnswerKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submit();
  }
}
</script>

<template>
  <div v-if="total > 0" class="question-dock">
    <!-- 375px collapses to this compact single line via container query -->
    <button class="dock-line" type="button" @click="openDialog" :title="current?.query">
      <span class="q-icon">⚠</span>
      <span class="q-brief"
        >{{ total }} 待处理{{ total > 1 ? '（多个）' : '' }} — {{ current?.who }}: {{ current?.query }}</span
      >
      <span v-if="total > 1" class="q-position">{{ position }}</span>
    </button>
    <button v-if="total > 1" class="q-next" type="button" @click="next" title="show next">›</button>

    <!-- Click-to-answer dialog -->
    <div v-if="dialogOpen" class="q-dialog-backdrop" @click.self="dialogOpen = false">
      <div class="q-dialog" role="dialog" aria-label="answer question">
        <div class="q-dialog-head">{{ current?.kind === 'ask' ? 'ask' : 'question' }} ({{ position }})</div>
        <div class="q-dialog-sender">{{ current?.who }}</div>
        <div class="q-dialog-query">{{ current?.query }}</div>
        <textarea
          v-model="answerText"
          class="q-dialog-answer"
          placeholder="回答…"
          rows="3"
          @keydown="onAnswerKeydown"
        ></textarea>
        <div class="q-dialog-actions">
          <button
            v-if="total > 1"
            class="q-btn"
            type="button"
            @click="next"
            title="switch which question this answer targets"
          >
            show next ›
          </button>
          <span class="q-spacer"></span>
          <button class="q-btn" type="button" @click="dialogOpen = false">cancel</button>
          <button class="q-btn q-btn-primary" type="button" :disabled="!answerText.trim()" @click="submit">
            submit
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.question-dock {
  flex-shrink: 0;
  display: flex;
  align-items: stretch;
  gap: 4px;
  padding: 6px 16px;
  background: var(--bg-steering);
  border-bottom: 1px solid var(--border-steering);
}
.dock-line {
  /* The FIRST question's brief owns the largest area — flex: 1 on the line,
     the switcher keeps its intrinsic width. */
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  background: transparent;
  border: none;
  cursor: pointer;
  text-align: left;
  padding: 2px 0;
  color: inherit;
  font: inherit;
}
.q-icon {
  color: #d97706;
  font-weight: 700;
  flex-shrink: 0;
}
.q-brief {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-steering);
  font-weight: 600;
}
.q-position {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-steering);
  opacity: 0.8;
}
.q-next {
  flex-shrink: 0;
  background: var(--bg-steering-chip);
  color: var(--text-steering-chip);
  border: none;
  border-radius: 6px;
  width: 26px;
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
}
.q-next:hover {
  filter: brightness(1.1);
}
/* Theming: every color is a theme variable so dark mode (:root.dark in
   style.css) works without per-mode overrides here. The amber accents ride
   the steering token pair (--text-steering / --border-steering), the dialog
   surface uses the bubble-warn panel tokens, and inputs/buttons use the same
   input/accent tokens the composer uses — no literal colors. */
.q-dialog-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 50;
  padding: 16px;
}
.q-dialog {
  background: var(--bubble-warn-bg);
  color: var(--text-primary);
  border: 1px solid var(--bubble-warn-border);
  border-radius: 10px;
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.25);
  width: min(480px, 100%);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.q-dialog-head {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-steering);
  font-weight: 700;
}
.q-dialog-sender {
  font-size: 12px;
  color: var(--text-secondary);
}
.q-dialog-query {
  font-size: 14px;
  line-height: 1.5;
  white-space: pre-wrap;
  max-height: 40vh;
  overflow: auto;
}
.q-dialog-answer {
  width: 100%;
  box-sizing: border-box;
  /* Inherit the dialog panel's own surface, not --bg-input-field: the dark
     theme's navy field color looks foreign inside the amber-warn dialog
     panel. var(--bubble-warn-bg) keeps the textarea native to the dialog. */
  background: var(--bubble-warn-bg);
  color: var(--text-primary);
  border: 1px solid var(--border-input);
  border-radius: 8px;
  padding: 8px 10px;
  font: inherit;
  resize: vertical;
}
.q-dialog-answer:focus {
  outline: none;
  border-color: var(--accent);
}
.q-dialog-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.q-spacer {
  flex: 1;
}
.q-btn {
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-primary);
  border-radius: 8px;
  padding: 6px 14px;
  cursor: pointer;
  font: inherit;
}
.q-btn:hover {
  border-color: var(--accent);
}
.q-btn-primary {
  background: var(--accent);
  color: var(--accent-text);
  border-color: var(--accent);
  font-weight: 600;
}
.q-btn-primary:disabled {
  background: var(--accent-disabled);
  border-color: var(--accent-disabled);
  opacity: 0.6;
  cursor: default;
}
.q-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
</style>
