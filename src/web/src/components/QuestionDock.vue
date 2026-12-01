<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { PendingQuestion } from '../types';
import { chatApi } from '../main';
import ModalShell from './common/ModalShell.vue';

/**
 * QuestionDock.vue — the webui surface for pending TEAMMATE QUESTIONS
 * (docs/question-dock-prototype.md §3.2/§3.4).
 *
 * SCOPE: teammate `question` tool calls only. A lead-side ask (bash-judge,
 * git_commit, plan_on/off, DOSQ, hand_over, external-path grant…) stops the
 * loop, so it is NEVER a dock row: it is a BLOCKING card in the chat log
 * (`CardItem`) answered through `card-response`, or it is invalidated in auto
 * mode. The two surfaces therefore never compete for the user's attention.
 *
 * SHAPE: a single dock LINE pinned above the composer, plus an answer DIALOG.
 * The line states the current entry (who, one-line brief, counter); the dialog
 * carries the textarea. A queue of N questions therefore occupies one row, not
 * N cards — the composer keeps its room.
 *
 * MOUNTED OUTSIDE `.chat-log`: a pending answer must be visible without the
 * user having to scroll, whether they are at the bottom of the transcript or
 * deliberately scrolled up. This surface never scrolls away.
 *
 * A teammate question always takes free text; an empty answer is legitimate
 * when the question's `onEnter` is '' (`allowEmpty`).
 *
 * No optimistic removal: the server's `question-state` snapshot is the single
 * source of truth, so an entry disappears when (and only when) the server
 * drops it. `activeId` follows the entry, not its index — an index would point
 * at a DIFFERENT entry after the queue shrinks and submit an answer to the
 * wrong question.
 */

const props = defineProps<{ questions: PendingQuestion[] }>();

const entries = computed<PendingQuestion[]>(() => props.questions);

/** Which entry the line summarises and the dialog answers (by id, not index). */
const activeId = ref<number | null>(null);
/** Whether the answer dialog is open. */
const dialogOpen = ref(false);

/**
 * The entry currently shown. Falls back to the head of the queue whenever
 * `activeId` no longer names a live entry, so a closed/answered question can
 * never leave the line pointing at nothing.
 */
const current = computed<PendingQuestion | undefined>(() => {
  const list = entries.value;
  return list.find((e) => e.id === activeId.value) ?? list[0];
});

const currentIndex = computed(() => {
  const found = entries.value.findIndex((e) => e.id === activeId.value);
  return found < 0 ? 0 : found;
});

/** True when an empty answer counts as a complete answer for this question. */
const allowEmpty = computed(() => current.value?.options?.onEnter === '');

// Keep the selection INSIDE the queue as it changes: an answered entry leaves
// the server snapshot, so the next live entry becomes current (the dialog
// switches with it). An emptied queue closes the dialog — there is nothing left
// to answer, and a modal over an empty dock would strand the user.
watch(entries, (list) => {
  // Prune drafts for entries that left the queue: the map is keyed by id, so
  // an answered/withdrawn question would otherwise keep its (large) draft
  // alive for as long as the dock is mounted.
  for (const key of Object.keys(answers.value)) {
    const id = Number(key);
    if (!list.some((e) => e.id === id)) delete answers.value[id];
  }
  if (list.length === 0) {
    dialogOpen.value = false;
    activeId.value = null;
    return;
  }
  if (!list.some((e) => e.id === activeId.value)) {
    activeId.value = list[0]!.id;
  }
});

/** Advance (or rewind) the selection, wrapping around the queue. */
function cycle(step: number): void {
  const list = entries.value;
  if (list.length === 0) return;
  const index = (currentIndex.value + step + list.length) % list.length;
  activeId.value = list[index]!.id;
}

function openDialog(): void {
  if (entries.value.length === 0) return;
  if (!entries.value.some((e) => e.id === activeId.value)) {
    activeId.value = entries.value[0]!.id;
  }
  dialogOpen.value = true;
}

function closeDialog(): void {
  dialogOpen.value = false;
}

/** One-line brief for the dock line: the query's first non-empty line. */
function brief(query: string): string {
  const line = query.split('\n').find((l) => l.trim() !== '') ?? '';
  return line.trim();
}

/** Answers typed per entry, keyed by entry id. */
const answers = ref<Record<number, string>>({});

function answerOf(id: number): string {
  return answers.value[id] ?? '';
}

function setAnswer(id: number, text: string): void {
  answers.value[id] = text;
}

/** Submit the free-text answer (an empty one only where it is a real answer). */
function submitText(entry: PendingQuestion): void {
  const raw = answerOf(entry.id);
  // Normalize at the dock: a draft is whitespace-only, or already empty,
  // either means "empty answer" — send one canonical '' instead of raw
  // keystrokes (a trailing newline would otherwise become the onEnter payload).
  const text = allowEmpty.value ? raw.trim() : raw;
  if (!allowEmpty.value && !text.trim()) return;
  chatApi.sendQuestionAnswer(entry.id, text);
}

function onAnswerKeydown(e: KeyboardEvent, entry: PendingQuestion): void {
  // IME guard: Enter during CJK composition confirms the candidate — do not
  // submit the half-composed draft as the final answer.
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitText(entry);
  }
}

/**
 * The dialog only closes on an EXPLICIT close (ESC / ✕ / 取消), never merely
 * because the pointer left it: the draft typed in the textarea must survive a
 * stray click on the backdrop.
 */
function onDialogClose(): void {
  closeDialog();
}
</script>

<template>
  <!-- One line, always pinned above the composer while anything is pending. -->
  <div v-if="entries.length > 0" class="question-dock" role="region" aria-label="pending questions">
    <button class="dock-strip" type="button" :title="current!.query" @click="openDialog">
      <span class="dock-icon" aria-hidden="true">⚠</span>
      <span class="dock-count">{{ entries.length }}</span>
      <span class="dock-who">@{{ current!.sender }}</span>
      <span class="dock-brief">{{ brief(current!.query) }}</span>
      <span class="dock-index">{{ currentIndex + 1 }}/{{ entries.length }}</span>
      <!-- Separate control: cycles the queue without opening the dialog, so a
           click meant to "answer the other one" does not first open this one. -->
      <span
        v-if="entries.length > 1"
        class="dock-next"
        role="button"
        tabindex="0"
        aria-label="next question"
        @click.stop="cycle(1)"
        @keydown.enter.stop.prevent="cycle(1)"
        @keydown.space.stop.prevent="cycle(1)"
        >›</span
      >
    </button>
  </div>

  <!-- The answer surface. Capability props only: the dock owns selection and
       drafts, chatApi owns the write. -->
  <ModalShell
    :open="dialogOpen && !!current"
    :title="`question (${currentIndex + 1}/${entries.length})`"
    :max-width="560"
    :backdrop-close="false"
    @close="onDialogClose"
  >
    <template v-if="current">
      <div class="q-head">
        <span class="q-icon">⚠</span>
        <span class="q-sender">@{{ current.sender }}</span>
      </div>
      <div class="q-query">{{ current.query }}</div>

      <textarea
        class="q-answer"
        placeholder="回答…"
        rows="3"
        :value="answerOf(current.id)"
        @input="setAnswer(current.id, ($event.target as HTMLTextAreaElement).value)"
        @keydown="onAnswerKeydown($event, current)"
      ></textarea>
    </template>

    <template #footer>
      <button v-if="entries.length > 1" class="q-btn q-btn-secondary" type="button" @click="cycle(-1)">‹</button>
      <button v-if="entries.length > 1" class="q-btn q-btn-secondary" type="button" @click="cycle(1)">next ›</button>
      <span class="q-spacer"></span>
      <button class="q-btn q-btn-secondary" type="button" @click="closeDialog">cancel</button>
      <button
        v-if="current"
        class="q-btn q-btn-primary"
        type="button"
        :disabled="!allowEmpty && !answerOf(current.id).trim()"
        @click="submitText(current)"
      >
        submit
      </button>
    </template>
  </ModalShell>
</template>

<style scoped>
.question-dock {
  /* A sibling of the composer, NOT a child of the scrollable chat log: the
     pending answer is visible regardless of the transcript's scroll position. */
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 6px 16px 0;
}
.dock-strip {
  width: 100%;
  max-width: 80%;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  /* One line, fixed height: the queue's length does not change the dock's
     footprint. */
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  background: var(--bubble-warn-bg);
  border: 1px solid var(--bubble-warn-border);
  color: var(--text-primary);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.dock-strip:hover {
  border-color: var(--accent);
}
.dock-icon {
  color: #d97706;
  font-weight: 700;
  flex-shrink: 0;
}
.dock-count {
  flex-shrink: 0;
  min-width: 16px;
  padding: 0 4px;
  border-radius: 8px;
  background: #d97706;
  color: #fff;
  font-weight: 700;
  text-align: center;
}
.dock-who {
  flex-shrink: 0;
  color: var(--text-secondary);
}
.dock-brief {
  /* The only elastic part: CSS owns the truncation, since the brief's width is
     intrinsic to the text and nothing in JS needs the clamped value. */
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text-primary);
}
.dock-index {
  flex-shrink: 0;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.dock-next {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: 4px;
  color: var(--text-muted);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.dock-next:hover {
  color: var(--accent);
}

/* ── dialog body ── */
.q-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.q-icon {
  color: #d97706;
  font-weight: 700;
  flex-shrink: 0;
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
  margin-bottom: 8px;
}
.q-answer {
  width: 100%;
  box-sizing: border-box;
  background: var(--bg-input);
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
  font-size: 13px;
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
  background: none;
  color: var(--text-primary);
  border: 1px solid var(--border-color);
}
.q-btn-secondary:hover {
  border-color: var(--accent);
}
</style>
