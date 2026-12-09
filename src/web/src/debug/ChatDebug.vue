<script setup lang="ts">
/**
 * ChatDebug.vue — the `/chat-debug` page (`?chat-debug` in the URL).
 *
 * WHY THIS PAGE EXISTS. Every rule that keeps the chat log correct (identity
 * by journal `seq`, in-place reconciliation of an optimistic echo, the `/clear`
 * boundary, the state-frame guards) was added in response to one real incident.
 * This page renders the RETAINED catalogue assembled by `catalogue.ts` — the 50
 * incident sequences (c01–c50) plus the generated cases that survived the
 * coverage pruning, out of the 1000 the sweep generated — through the PRODUCTION
 * pipeline (`chat-debug-runner` → `applyServerMessage`, `adoptSnapshot`,
 * `reconcileOptimisticUserRow`, `messageKey`) and shows, per case, the steps
 * taken and the rows the real store would render.
 *
 * A pruned case is not silently gone: the `pruned` tab lists what the scoring
 * pass dropped and why, so "where did case r312 go" is answered on the page.
 *
 * TWO VIEWS, ONE CODE PATH:
 *   • state  — the rendered `content` values plus the pass/fail verdict the
 *              test suite asserts, so the page and the test cannot disagree.
 *   • render — the replayed rows are handed to the SAME <MessageItem> component
 *              the chat log uses, so a defect in row rendering is visible too,
 *              not only a defect in state.
 *
 * The page is dev-only (registered in main.ts under import.meta.env.DEV) and
 * never touches the live socket, the live store, or /history.
 */
import { computed, ref } from 'vue';
import { ALL_CASES, DEBUG_CASES, DROPPED_CASES, GENERATED_CASES, KEEP_SHARE } from './catalogue';
import type { DebugCase } from './chat-debug-cases';
import { runCase, runCaseSurface } from './chat-debug-runner';
import type { CaseResult } from './chat-debug-runner';
import MessageItem from '../components/MessageItem.vue';
import { messageKey } from '../message-key';
import type { ChatMessage } from '../types';

/**
 * The retained catalogue: ONE list for the page and the test (`./catalogue`),
 * so a case cannot be green in the browser and red in the suite (or vice
 * versa). It is the incident half plus the generated half that survived the
 * coverage pruning; `DROPPED_CASES` is what the scoring pass removed.
 */
const catalogueSummary = `${ALL_CASES.length} of ${DEBUG_CASES.length + GENERATED_CASES.length} cases retained (${DROPPED_CASES.length} pruned, keep share ${Math.round(KEEP_SHARE * 100)}%)`;

/** Which list the left rail shows: the retained catalogue or what pruning removed. */
const view = ref<'kept' | 'pruned'>('kept');

const selectedId = ref<string>(ALL_CASES[0]?.id ?? '');

/** Replay every case once; the replay is pure, so this is cheap. */
const results = computed<CaseResult[]>(() => ALL_CASES.map((c) => runCase(c)));
const passCount = computed(() => results.value.filter((r) => r.passed).length);

/** The pruned cases, grouped by the reason the scoring pass recorded. */
const droppedRows = computed(() =>
  DROPPED_CASES.map((d) => ({
    id: d.case.id,
    title: d.case.title,
    group: d.case.group,
    reason: d.reason
  }))
);
const droppedReasons = computed(() => {
  const counts = new Map<string, number>();
  for (const d of DROPPED_CASES) counts.set(d.reason, (counts.get(d.reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => `${count}× ${reason}`);
});

const selected = computed<DebugCase | undefined>(() => ALL_CASES.find((c) => c.id === selectedId.value));
const selectedDropped = computed(() => DROPPED_CASES.find((d) => d.case.id === selectedId.value));
const selectedResult = computed<CaseResult | undefined>(() => results.value.find((r) => r.id === selectedId.value));

/** Both surfaces the store keeps: the chat log and the teammate accordion. */
const renderedSurface = computed<{ messages: ChatMessage[]; teammateMessages: ChatMessage[] }>(() =>
  selected.value ? runCaseSurface(selected.value) : { messages: [], teammateMessages: [] }
);
const renderedRows = computed<ChatMessage[]>(() => renderedSurface.value.messages);
const renderedTeammateRows = computed<ChatMessage[]>(() => renderedSurface.value.teammateMessages);

/** Step labels for the "what happened" list. */
function stepsOf(c: DebugCase): string[] {
  return c.steps.map((s, i) => {
    switch (s.kind) {
      case 'frame':
        return `${i + 1}. frame ${s.msg.type}${s.seq === undefined ? '' : ` seq=${s.seq}`} — ${s.msg.content || '(no content)'}`;
      case 'snapshot':
        return `${i + 1}. snapshot ${s.rows.length} row(s), boundary=${s.clearBoundarySeq ?? 0}`;
      case 'echo':
        return `${i + 1}. optimistic echo — ${s.msg.content}`;
      case 'clear':
        return `${i + 1}. clear-history boundary`;
    }
  });
}

function statusOf(r: CaseResult): string {
  return r.passed ? 'PASS' : `FAIL — ${[...r.failures, ...r.duplicateKeys].join('; ')}`;
}
</script>

<template>
  <div class="chat-debug">
    <header class="chat-debug__bar">
      <strong>chat-debug</strong>
      <span class="chat-debug__count">{{ passCount }} / {{ results.length }} cases pass</span>
      <span class="chat-debug__hint">{{ catalogueSummary }}</span>
      <span class="chat-debug__hint">
        every case replays through the live pipeline: applyServerMessage → adoptSnapshot → reconcileOptimisticUserRow
      </span>
    </header>

    <div class="chat-debug__body">
      <nav class="chat-debug__rail">
        <div class="chat-debug__tabs">
          <button :class="['chat-debug__tab', { 'is-active': view === 'kept' }]" @click="view = 'kept'">
            kept {{ results.length }}
          </button>
          <button :class="['chat-debug__tab', { 'is-active': view === 'pruned' }]" @click="view = 'pruned'">
            pruned {{ droppedRows.length }}
          </button>
        </div>

        <ul v-if="view === 'pruned'" class="chat-debug__reasons">
          <li v-for="(reason, i) in droppedReasons" :key="i">{{ reason }}</li>
        </ul>

        <div class="chat-debug__list">
          <button
            v-for="r in results"
            v-show="view === 'kept'"
            :key="r.id"
            :class="['chat-debug__item', { 'is-selected': r.id === selectedId, 'is-fail': !r.passed }]"
            @click="selectedId = r.id"
          >
            <span class="chat-debug__id">{{ r.id }}</span>
            <span class="chat-debug__title">{{ r.title }}</span>
            <span class="chat-debug__group">{{ r.group }}</span>
          </button>
          <button
            v-for="d in droppedRows"
            v-show="view === 'pruned'"
            :key="`dropped-${d.id}`"
            :class="['chat-debug__item', 'is-dropped', { 'is-selected': d.id === selectedId }]"
            @click="selectedId = d.id"
          >
            <span class="chat-debug__id">{{ d.id }}</span>
            <span class="chat-debug__title">{{ d.title }}</span>
            <span class="chat-debug__group">{{ d.group }}</span>
            <span class="chat-debug__reason">{{ d.reason }}</span>
          </button>
        </div>
      </nav>

      <section v-if="selectedDropped && !selected" class="chat-debug__case">
        <h2>{{ selectedDropped.case.id }} · {{ selectedDropped.case.title }}</h2>
        <p class="chat-debug__why">{{ selectedDropped.case.why }}</p>
        <h3>Pruned</h3>
        <p class="chat-debug__verdict is-dropped">{{ selectedDropped.reason }}</p>
        <p class="chat-debug__rows">
          a cheaper case already proves this delivery shape; the case is listed here so it is reproducible from the URL,
          not silently deleted.
        </p>
        <h3>Steps</h3>
        <ol class="chat-debug__steps">
          <li v-for="(s, i) in stepsOf(selectedDropped.case)" :key="i">{{ s.replace(/^\d+\. /, '') }}</li>
        </ol>
      </section>

      <section v-if="selected" class="chat-debug__case">
        <h2>{{ selected.id }} · {{ selected.title }}</h2>
        <p class="chat-debug__why">{{ selected.why }}</p>

        <h3>Steps</h3>
        <ol class="chat-debug__steps">
          <li v-for="(s, i) in stepsOf(selected)" :key="i">{{ s.replace(/^\d+\. /, '') }}</li>
        </ol>

        <h3>Verdict</h3>
        <p :class="['chat-debug__verdict', { 'is-fail': !selectedResult?.passed }]">
          {{ selectedResult ? statusOf(selectedResult) : '' }}
        </p>
        <p class="chat-debug__rows">
          expected {{ JSON.stringify(selected.expect.rows) }} · got
          {{ JSON.stringify(selectedResult?.rows ?? []) }}
          <template v-if="selected.expect.teammateRows">
            · teammate expected {{ JSON.stringify(selected.expect.teammateRows) }} / got
            {{ JSON.stringify(selectedResult?.teammateRows ?? []) }}
          </template>
        </p>

        <h3>Rendered rows (same MessageItem as the chat log)</h3>
        <div class="chat-debug__render">
          <MessageItem v-for="(m, i) in renderedRows" :key="messageKey(m, i)" :message="m" />
          <p v-if="renderedRows.length === 0" class="chat-debug__empty">(no rows — correct for a state-only case)</p>
        </div>

        <h3>Renderable teammate rows (accordion surface)</h3>
        <div class="chat-debug__render">
          <MessageItem v-for="(m, i) in renderedTeammateRows" :key="messageKey(m, i)" :message="m" />
          <p v-if="renderedTeammateRows.length === 0" class="chat-debug__empty">(no teammate rows)</p>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.chat-debug {
  display: flex;
  flex-direction: column;
  height: 100%;
  font-size: 13px;
  color: var(--text-primary);
  background: var(--bg-main, #1e1e1e);
}
.chat-debug__bar {
  display: flex;
  gap: 12px;
  align-items: baseline;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-color);
}
.chat-debug__count {
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.chat-debug__hint {
  color: var(--text-muted);
  font-size: 11px;
}
.chat-debug__body {
  display: grid;
  grid-template-columns: 320px 1fr;
  min-height: 0;
  flex: 1;
}
.chat-debug__rail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--border-color);
}
.chat-debug__tabs {
  display: flex;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-color);
}
.chat-debug__tab {
  flex: 1;
  padding: 3px 6px;
  border: 1px solid var(--border-color);
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.chat-debug__tab.is-active {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  color: inherit;
}
.chat-debug__reasons {
  margin: 0;
  padding: 6px 8px 6px 22px;
  font-size: 10px;
  color: var(--text-muted);
  border-bottom: 1px solid var(--border-color);
}
.chat-debug__list {
  overflow-y: auto;
  flex: 1;
  min-height: 0;
}
.chat-debug__item {
  display: grid;
  grid-template-columns: 34px 1fr auto;
  gap: 6px;
  width: 100%;
  padding: 5px 8px;
  text-align: left;
  background: transparent;
  border: 0;
  border-bottom: 1px solid color-mix(in srgb, var(--border-color) 60%, transparent);
  color: inherit;
  cursor: pointer;
  font: inherit;
}
.chat-debug__item.is-selected {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
}
.chat-debug__item.is-fail .chat-debug__id {
  color: #f87171;
  font-weight: 700;
}
.chat-debug__item.is-dropped {
  opacity: 0.6;
}
.chat-debug__reason {
  grid-column: 1 / -1;
  color: var(--text-muted);
  font-size: 10px;
}
.chat-debug__id {
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  color: var(--text-muted);
}
.chat-debug__group {
  color: var(--text-muted);
  font-size: 10px;
}
.chat-debug__case {
  overflow-y: auto;
  padding: 12px 16px;
}
.chat-debug__case h2 {
  font-size: 15px;
  margin: 0 0 4px;
}
.chat-debug__case h3 {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  margin: 14px 0 4px;
}
.chat-debug__why,
.chat-debug__rows {
  color: var(--text-muted);
  margin: 0;
}
.chat-debug__steps {
  margin: 0;
  padding-left: 18px;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 11px;
}
.chat-debug__verdict {
  margin: 0;
  color: #34d399;
  font-weight: 600;
}
.chat-debug__verdict.is-fail {
  color: #f87171;
}
.chat-debug__render {
  border: 1px solid var(--border-color);
  border-radius: 6px;
  padding: 8px;
}
.chat-debug__empty {
  color: var(--text-muted);
  margin: 0;
}
</style>
