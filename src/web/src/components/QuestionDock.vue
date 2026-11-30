<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { PendingAsk, PendingQuestion, AskChoice } from '../types';
import { chatApi } from '../main';

/**
 * QuestionDock.vue — the ONE webui answer surface for everything the agent is
 * waiting on a human for (docs/question-dock-prototype.md §3.2/§3.4).
 *
 * Two entry kinds share this surface and the `question-answer` frame:
 *  - asks      (`state.askQueue`)   — lead-side: bash-judge, git_commit,
 *                                     plan_on/off, DOSQ, hand_over, Retry…
 *  - questions (`state.questionQueue`) — teammate `question` tool calls,
 *                                     answerable here while the asker waits.
 *
 * MOUNTED OUTSIDE `.chat-log`: a pending answer must be visible without the
 * user having to scroll, whether they are at the bottom of the transcript or
 * deliberately scrolled up. This surface never scrolls away.
 *
 * Kind-driven controls (mirrors AskKind server-side): a `notice` ask's correct
 * answer is the EMPTY string, so it renders a single OK button and the empty
 * answer is submitted as a complete answer. Button kinds never require text.
 *
 * No optimistic removal: the server's `question-state` snapshot is the single
 * source of truth, so an entry disappears when (and only when) the server
 * drops it.
 */

const props = defineProps<{ asks: PendingAsk[]; questions?: PendingQuestion[] }>();

/** One card-renderable entry, ask or question. */
interface DockEntry {
  id: number;
  kind: 'ask' | 'question';
  who: string;
  query: string;
  askKind: 'input' | 'confirm' | 'choice' | 'notice';
  choices?: AskChoice[];
  initialContent?: string;
  allowEmpty: boolean;
}

function askEntry(a: PendingAsk): DockEntry {
  return {
    id: a.id,
    kind: 'ask',
    who: a.asker && a.asker !== 'lead' ? a.asker : 'lead',
    query: a.query,
    askKind: a.kind ?? 'input',
    choices: a.choices,
    initialContent: a.initialContent,
    allowEmpty: a.allowEmpty === true
  };
}

function questionEntry(q: PendingQuestion): DockEntry {
  return {
    id: q.id,
    kind: 'question',
    who: q.sender,
    query: q.query,
    // A teammate question accepts free text; its onEsc default (usually '')
    // is what an ESC/answer-less path settles to, never a button.
    askKind: 'input',
    allowEmpty: q.options?.onEnter === ''
  };
}

const entries = computed<DockEntry[]>(() => [
  ...props.asks.map(askEntry),
  ...(props.questions ?? []).map(questionEntry)
]);

/** Answers typed into a free-text entry, keyed by entry id. */
const answers = ref<Record<number, string>>({});

// Seed the draft once per entry from its initialContent so an edited plan
// draft is not silently lost, without clobbering what the user has typed.
watch(
  entries,
  (list) => {
    for (const e of list) {
      if (answers.value[e.id] === undefined) {
        answers.value[e.id] = e.initialContent ?? '';
      }
    }
  },
  { immediate: true }
);

function answerOf(id: number): string {
  return answers.value[id] ?? '';
}

function setAnswer(id: number, text: string): void {
  answers.value[id] = text;
}

/** Submit an explicit value (a button's answer), no text required. */
function submitValue(id: number, value: string): void {
  chatApi.sendQuestionAnswer(id, value);
}

/** Submit the free-text answer; only free-text kinds require non-empty text. */
function submitText(entry: DockEntry): void {
  const text = answerOf(entry.id);
  if (!entry.allowEmpty && !text.trim()) return;
  chatApi.sendQuestionAnswer(entry.id, text);
}

function onAnswerKeydown(e: KeyboardEvent, entry: DockEntry): void {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitText(entry);
  }
}

/** The button that represents "press Enter" for a button-kind entry. */
function defaultChoice(entry: DockEntry): AskChoice | undefined {
  return entry.choices?.find((c) => c.isDefault) ?? (entry.choices?.length === 1 ? entry.choices[0] : undefined);
}
</script>

<template>
  <div v-if="entries.length > 0" class="question-dock" role="region" aria-label="pending questions">
    <div class="question-card" v-for="entry in entries" :key="`${entry.kind}-${entry.id}`">
      <div class="q-head">
        <span class="q-icon">⚠</span>
        <span class="q-kind">{{ entry.kind }}</span>
        <span class="q-sender">{{ entry.who }}</span>
      </div>
      <div class="q-query">{{ entry.query }}</div>

      <!-- Notice / choice / confirm: buttons, no text box. An empty value is a
           legitimate answer here, so it is never gated on non-empty text. -->
      <div v-if="entry.askKind !== 'input'" class="q-choices">
        <button
          v-for="(c, i) in entry.choices"
          :key="`${entry.id}-${i}`"
          type="button"
          :class="['q-btn', c.isDefault ? 'q-btn-primary' : 'q-btn-secondary']"
          :title="c.label"
          @click="submitValue(entry.id, c.value)"
        >
          {{ c.label }}
        </button>
      </div>

      <!-- Free text (input / teammate question). -->
      <template v-else>
        <textarea
          class="q-answer"
          placeholder="回答…"
          rows="2"
          :value="answerOf(entry.id)"
          @input="setAnswer(entry.id, ($event.target as HTMLTextAreaElement).value)"
          @keydown="onAnswerKeydown($event, entry)"
        ></textarea>
        <div class="q-actions">
          <span class="q-spacer"></span>
          <button
            class="q-btn q-btn-primary"
            type="button"
            :disabled="!entry.allowEmpty && !answerOf(entry.id).trim()"
            @click="submitText(entry)"
          >
            submit
          </button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.question-dock {
  /* A sibling of the composer, NOT a child of the scrollable chat log: the
     pending answer is visible regardless of the transcript's scroll position. */
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 6px 16px 0;
  max-height: 45vh;
  overflow-y: auto;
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
  max-height: 30vh;
  overflow: auto;
}
.q-choices {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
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
.q-btn {
  border: none;
  border-radius: 8px;
  padding: 6px 14px;
  cursor: pointer;
  font: inherit;
  font-weight: 600;
}
.q-btn-primary {
  background: var(--accent);
  color: var(--accent-text);
}
.q-btn-primary:disabled {
  background: var(--accent-disabled);
  opacity: 0.6;
  cursor: default;
}
.q-btn-secondary {
  background: var(--bubble-warn-bg);
  color: var(--text-primary);
  border: 1px solid var(--border-input);
}
</style>
