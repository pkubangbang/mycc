<script setup lang="ts">
/**
 * App.vue — the harness shell.
 *
 * It is deliberately THIN: no chat logic of its own. Left is the scenario list
 * (the 50 anomalous histories), right is a REAL <ChatLog> fed by a REAL Pinia
 * chat store that was populated by re-playing the scenario through the REAL
 * modules (`applyServerMessage`, `adoptSnapshot`, `reconcileOptimisticUserRow`).
 *
 * The two panels under the log make the edge-case verdict readable:
 *   • EXPECTED / RENDERED  — the assertion data (what must be on screen)
 *   • STORE FACTS          — row count, v-for key uniqueness, optimistic rows
 *
 * A duplicate bubble in the browser here is a duplicate bubble in the product:
 * the same component, the same store, the same projector.
 */
import { computed, ref } from 'vue';
import ChatLog from '../../../src/web/src/components/ChatLog.vue';
import type { ChatMessage } from '../../../src/web/src/types';
import { groupedScenarios, SCENARIOS } from './history-scenarios';
import type { HarnessScenario } from './history-scenarios';
import { loadScenario } from './load-scenario';
import type { LoadedScenario } from './load-scenario';

const groups = groupedScenarios();
const selectedId = ref<string>(SCENARIOS[0]?.id ?? '');

/** Every scenario, loaded once so the sidebar can show a pass/fail dot. */
const loaded = computed<Record<string, LoadedScenario>>(() => {
  const map: Record<string, LoadedScenario> = {};
  for (const c of SCENARIOS) map[c.id] = loadScenario(c);
  return map;
});

const selected = computed<HarnessScenario | undefined>(() => SCENARIOS.find((c) => c.id === selectedId.value));
const current = computed<LoadedScenario | undefined>(() =>
  selected.value ? loaded.value[selected.value.id] : undefined
);

const passCount = computed(() => Object.values(loaded.value).filter((l) => l.pass).length);

/** The live store of the loaded scenario — the REAL one, not a copy. */
const state = computed(() => current.value?.store);

/** ChatLog reads `state.messages`; the store already holds them. */
const messages = computed<ChatMessage[]>(() => state.value?.messages ?? []);

const keyReport = computed(() => current.value?.keys ?? { total: 0, unique: 0, duplicates: [] as string[] });
</script>

<template>
  <div class="harness">
    <aside class="sidebar">
      <header class="sidebar__head">
        <div class="sidebar__title">webui history harness</div>
        <div class="sidebar__stat" :class="{ 'is-bad': passCount !== SCENARIOS.length }">
          {{ passCount }} / {{ SCENARIOS.length }} scenarios render as expected
        </div>
      </header>
      <div v-for="[group, cases] in groups" :key="group" class="group">
        <div class="group__name">{{ group }}</div>
        <button
          v-for="c in cases"
          :key="c.id"
          class="case"
          :class="{ 'is-selected': c.id === selectedId, 'is-bad': !loaded[c.id]?.pass }"
          @click="selectedId = c.id"
        >
          <span class="case__dot"></span>
          <span class="case__id">{{ c.id }}</span>
          <span class="case__title">{{ c.title }}</span>
        </button>
      </div>
    </aside>

    <main class="main">
      <header class="main__head">
        <h1>{{ selected?.id }} · {{ selected?.title }}</h1>
        <p class="main__why">{{ selected?.why }}</p>
      </header>

      <section class="facts">
        <div class="fact">
          <span class="fact__k">expected rows</span>
          <span class="fact__v">{{ JSON.stringify(selected?.expect.rows ?? []) }}</span>
        </div>
        <div class="fact" :class="{ 'is-bad': current && !current.pass }">
          <span class="fact__k">rendered rows</span>
          <span class="fact__v">{{ JSON.stringify(current?.rows ?? []) }}</span>
        </div>
        <div class="fact" v-if="selected?.expect.teammateRows">
          <span class="fact__k">teammate rows</span>
          <span class="fact__v">{{ JSON.stringify(current?.teammateRows ?? []) }}</span>
        </div>
        <div class="fact" :class="{ 'is-bad': keyReport.duplicates.length > 0 }">
          <span class="fact__k">v-for keys</span>
          <span class="fact__v">{{ keyReport.unique }} unique / {{ keyReport.total }} rows</span>
        </div>
        <div class="fact" v-if="current?.failures.length">
          <span class="fact__k">failures</span>
          <span class="fact__v is-bad">{{ current.failures.join(' · ') }}</span>
        </div>
      </section>

      <section class="chrome">
        <div class="chrome__label">real &lt;ChatLog&gt; · same store · same MessageItem</div>
        <div class="chrome__viewport">
          <ChatLog v-if="state" :messages="messages" :state="state" />
          <div v-else class="chrome__empty">no scenario loaded</div>
        </div>
      </section>
    </main>
  </div>
</template>

<style>
/* Harness chrome only — the chat log keeps its own production styles. */
* {
  box-sizing: border-box;
}
html,
body {
  margin: 0;
  height: 100%;
  font-family:
    system-ui,
    -apple-system,
    'Segoe UI',
    sans-serif;
  background: #1a1a1a;
  color: #e6e6e6;
}
#app {
  height: 100%;
}
.harness {
  display: grid;
  grid-template-columns: 360px 1fr;
  height: 100%;
}
.sidebar {
  overflow-y: auto;
  border-right: 1px solid #333;
  background: #141414;
}
.sidebar__head {
  position: sticky;
  top: 0;
  padding: 10px 12px;
  background: #141414;
  border-bottom: 1px solid #333;
  z-index: 2;
}
.sidebar__title {
  font-weight: 700;
  font-size: 13px;
}
.sidebar__stat {
  font-size: 11px;
  color: #34d399;
  margin-top: 2px;
}
.sidebar__stat.is-bad {
  color: #f87171;
}
.group__name {
  padding: 8px 12px 2px;
  font-size: 10px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #888;
}
.case {
  display: grid;
  grid-template-columns: 10px 34px 1fr;
  gap: 6px;
  align-items: baseline;
  width: 100%;
  padding: 4px 12px;
  background: transparent;
  border: 0;
  color: inherit;
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.case:hover {
  background: #1f1f1f;
}
.case.is-selected {
  background: #253349;
}
.case__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #34d399;
}
.case.is-bad .case__dot {
  background: #f87171;
}
.case__id {
  color: #888;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
}
.main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
}
.main__head {
  padding: 12px 16px 8px;
  border-bottom: 1px solid #333;
}
.main__head h1 {
  margin: 0;
  font-size: 15px;
}
.main__why {
  margin: 4px 0 0;
  color: #999;
  font-size: 12px;
}
.facts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 16px;
  border-bottom: 1px solid #333;
}
.fact {
  display: flex;
  gap: 6px;
  padding: 3px 8px;
  border: 1px solid #333;
  border-radius: 6px;
  font-size: 11px;
}
.fact.is-bad,
.fact__v.is-bad {
  border-color: #f87171;
  color: #f87171;
}
.fact__k {
  color: #888;
}
.fact__v {
  font-family: ui-monospace, Consolas, monospace;
}
.chrome {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
}
.chrome__label {
  padding: 6px 16px;
  font-size: 10px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #888;
}
.chrome__viewport {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  border-top: 1px solid #333;
}
.chrome__empty {
  padding: 16px;
  color: #888;
}
</style>
