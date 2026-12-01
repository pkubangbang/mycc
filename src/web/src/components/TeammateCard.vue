<script setup lang="ts">
/**
 * TeammateCard.vue — floating team summary card.
 *
 * A floating card positioned at the top-right of the chat area. Shows one
 * row per active teammate, format `@name(count): currentTool`:
 *   - `count`        — number of messages for that teammate
 *   - `currentTool`  — tool tag from the most recent message's @name/tool
 *                      label (or `—` if no tool tag)
 *
 * Clicking a row emits `open-teammate(name)` so the parent (App.vue) opens
 * the TeammateDrawer with that teammate's accordion expanded. The card is
 * hidden when the drawer is open (controlled by the parent via v-if) and
 * when there are no teammate messages.
 *
 * Grouping is a frontend computed property — no backend per-teammate state.
 * See the "@-prefix teammate label convention" section in MYCC.md.
 */
import { computed, ref, onMounted, onBeforeUnmount, watch } from 'vue';
import type { ChatMessage } from '../types';
import { groupTeammates, formatTime, type TeammateSummary } from '../teammate-groups';

const props = defineProps<{ teammateMessages: ChatMessage[] }>();
const emit = defineEmits<{ (e: 'open-teammate', name: string): void }>();

/**
 * Narrow-screen flag — true when the viewport matches the codebase-wide
 * `max-width: 600px` breakpoint (same one TeammateDrawer and ChatInput use
 * for their phone-width layout). On narrow screens the collapsed team panel
 * further narrows from the multi-row card into a single-line `TEAM (x)` pill
 * (x = active/non-retired teammate count) so it hogs minimal horizontal
 * space; the full card restores once the viewport widens. Driven by a
 * matchMedia listener (set up in onMounted, torn down in onBeforeUnmount)
 * rather than a raw resize handler so it only re-evaluates on breakpoint
 * crossings, not every pixel change.
 *
 * KEEP IN SYNC with App.vue's `@media (max-width: 600px)` block, which sets
 * the narrow --team-card-clearance (111px = 16 right offset + 95 widest pill).
 * This breakpoint decides WHEN the card becomes a pill; App.vue decides how
 * much room the bubble reserves for that pill — they must share the cutoff.
 */
const NARROW_QUERY = '(max-width: 600px)';
const isNarrow = ref(false);
let mql: MediaQueryList | null = null;

function onMqlChange(e: MediaQueryListEvent): void {
  isNarrow.value = e.matches;
}

onMounted(() => {
  // Guard for non-browser (SSR / jsdom) environments where matchMedia may
  // be absent — the flag simply stays false (wide-screen layout).
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mql = window.matchMedia(NARROW_QUERY);
    isNarrow.value = mql.matches;
    mql.addEventListener('change', onMqlChange);
  }
});

onBeforeUnmount(() => {
  mql?.removeEventListener('change', onMqlChange);
  mql = null;
});

/**
 * The panel's two faces. `active` lists live teammates and `retired` is the
 * RETIREMENT LIST — the back face that keeps the front clean. Both subsets
 * come from ../teammate-groups, the same projection the drawer reads, so the
 * card and the drawer cannot disagree about who retired.
 */
const grouped = computed(() => groupTeammates(props.teammateMessages));
const active = computed(() => grouped.value.active);
const retired = computed(() => grouped.value.retired);

/** Which face to show. */
type TeamFace = 'active' | 'retired';

/**
 * The face the DATA asks for: the front while anyone is working, the back
 * once everyone has retired. This is what makes the retirement list reachable
 * without a click — the panel never sits empty over an active chat log.
 */
const autoFace = computed<TeamFace>(() => (active.value.length > 0 ? 'active' : 'retired'));

/**
 * The user's explicit choice, or null when following the data. THE ONLY
 * user-written face value — `face` is the single projection every render
 * reads, so there is exactly one writer for the shown face and no second
 * source that can disagree.
 */
const pinnedFace = ref<TeamFace | null>(null);

/** The face actually rendered: an explicit choice wins over the data. */
const face = computed<TeamFace>(() => pinnedFace.value ?? autoFace.value);

/** Rows for the shown face — one `v-for`, not two copies of the row markup. */
const visible = computed(() => (face.value === 'active' ? active.value : retired.value));

// The pin lives only as long as its content: when the pinned face runs out of
// rows there is nothing left to look at, so the panel returns to the derived
// default. A pin whose face still HAS rows survives a data change — a new
// teammate joining must not yank a reader off the retirement list they
// deliberately opened.
// ORDER MATTERS: `visible` must be declared before this watcher — the argument
// is evaluated at setup time, so watching a `const` declared below throws
// "Cannot access 'visible' before initialization" and the card never mounts.
watch(visible, (rows) => {
  if (pinnedFace.value !== null && rows.length === 0) pinnedFace.value = null;
});

/** The tab strip renders only when something is behind the front face. */
const hasBackFace = computed(() => retired.value.length > 0);

/** The card's own scroll container; reset on a face switch. */
const cardRef = ref<HTMLElement | null>(null);

/**
 * The single entry point for a face change. Clears the pin's scroll position
 * so the other face does not open mid-list from where the previous one was.
 */
function setFace(next: TeamFace): void {
  pinnedFace.value = next;
  if (cardRef.value) cardRef.value.scrollTop = 0;
}

/**
 * Arrow-key navigation for the tab strip. Roles are declared in the template
 * (tablist/tab); this supplies the keyboard behaviour a tablist is expected
 * to have while leaving the buttons in the natural Tab order.
 */
function onTabKeydown(e: KeyboardEvent): void {
  if (!hasBackFace.value) return;
  const target: TeamFace | null =
    e.key === 'ArrowLeft' || e.key === 'Home' ? 'active' : e.key === 'ArrowRight' || e.key === 'End' ? 'retired' : null;
  if (target === null) return;
  e.preventDefault();
  setFace(target);
}

/** Open the drawer for a teammate; the drawer shows the full timeline. */
function onClick(name: string): void {
  emit('open-teammate', name);
}

/**
 * On narrow screens the multi-row card is replaced by a single-line pill.
 * Clicking it opens the drawer on the first teammate of the shown face, so
 * an all-retired panel still leads the reader somewhere.
 */
function onNarrowClick(): void {
  const target = visible.value[0]?.name ?? grouped.value.all[0]?.name;
  if (target) emit('open-teammate', target);
}

/** Time for a summary row, via the shared formatter. */
function rowTime(t: TeammateSummary): string {
  return t.lastTime || (t.messages.length ? formatTime(t.messages[t.messages.length - 1].timestamp) : '');
}
</script>

<template>
  <!-- Narrow-screen pill: at least one teammate exists but the viewport is
       ≤600px, where the multi-row card (let alone two tabs) does not fit.
       A single-line pill hugging the top-right opens the drawer on the first
       teammate of the shown face. Restores to the full card once the viewport
       widens (isNarrow flips false). -->
  <button
    v-if="grouped.all.length > 0 && isNarrow"
    class="teammate-card narrow-pill"
    type="button"
    :title="`TEAM (${active.length})${retired.length ? ` · 已完成 ${retired.length}` : ''} — 点击展开`"
    @click="onNarrowClick"
  >
    <span class="narrow-pill-label">TEAM ({{ active.length }})</span>
  </button>
  <!-- Full card (wide screens, at least one teammate). The header is a tab
       strip only when something sits behind the front face; with no retirement
       list it is the plain title, so the panel stays visually unchanged until
       there is a back face to offer. -->
  <div class="teammate-card" v-else-if="grouped.all.length > 0" ref="cardRef">
    <div v-if="hasBackFace" class="card-tabs" role="tablist" aria-label="Team faces" @keydown="onTabKeydown">
      <button
        id="team-tab-active"
        class="card-tab"
        type="button"
        role="tab"
        :aria-selected="face === 'active'"
        aria-controls="team-face"
        @click="setFace('active')"
      >
        {{ active.length }} 活跃
      </button>
      <button
        id="team-tab-retired"
        class="card-tab"
        type="button"
        role="tab"
        :aria-selected="face === 'retired'"
        aria-controls="team-face"
        @click="setFace('retired')"
      >
        {{ retired.length }} 完成
      </button>
    </div>
    <div v-else class="card-title">Team</div>
    <!-- One list for both faces: only the middle cell differs, so the row
         markup exists once. -->
    <div
      id="team-face"
      class="card-face"
      :role="hasBackFace ? 'tabpanel' : undefined"
      :aria-labelledby="hasBackFace ? `team-tab-${face}` : undefined"
    >
      <button
        v-for="t in visible"
        :key="t.name"
        class="teammate-row"
        :class="{ retired: t.done }"
        type="button"
        :title="t.done ? `${t.name} 已完成 — Open ${t.name}'s message timeline` : `Open ${t.name}'s message timeline`"
        @click="onClick(t.name)"
      >
        <span class="row-name">@{{ t.name }}</span>
        <span class="row-count-pill" :class="{ 'is-done': t.done, 'is-failed': t.failed }">
          <template v-if="t.failed">✗ {{ t.count }}</template>
          <template v-else-if="t.done">✓ {{ t.count }}</template>
          <template v-else>{{ t.count }}</template>
        </span>
        <span class="row-tool" :class="{ 'is-failed': t.failed }">{{
          t.failed ? '异常退出' : t.done ? '已完成' : t.currentTool
        }}</span>
        <span class="row-time" v-if="rowTime(t)">{{ rowTime(t) }}</span>
      </button>
      <div v-if="visible.length === 0" class="card-empty">
        <template v-if="face === 'active'">
          暂无进行中的 teammate
          <button v-if="hasBackFace" class="empty-link" type="button" @click="setFace('retired')">
            查看已完成 ({{ retired.length }})
          </button>
        </template>
        <template v-else>暂无已完成的 teammate</template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.teammate-card {
  /* right offset clears the ChatLog's scrollbar (~16px gutter) so the card
     doesn't overlap it. top inset matches. */
  position: absolute;
  top: 8px;
  right: 16px;
  z-index: 10;
  background: var(--bg-status);
  color: var(--text-status);
  border-radius: 8px;
  padding: 6px 8px;
  /* Preferred outer width on wide screens — the card does not grow/shrink
     with content. The four-corner row layout keeps each field on its own cell
     so long tool names truncate within their cell rather than overflowing.
     Narrowed from 200px to 180px since content now splits across two lines. */
  width: 180px;
  /* Cap the card to the footprint budgeted by --team-card-clearance (App.vue)
     so it never crosses into the assistant bubble column. clearance = right
     offset (16px) + card width, so max-width = clearance − 16. With clearance
     0 (card hidden) this component isn't rendered, so the clamp only applies
     while visible. Single source of truth: the clearance var is the one
     number both this cap and MessageItem's bubble padding derive from. */
  max-width: calc(var(--team-card-clearance, 196px) - 16px);
  /* Cap the card to the chat area so a long teammate list scrolls inside the
     card instead of spilling past the viewport. top inset (8px) + a matching
     bottom gap. The card itself is the scroll container; rows are fixed 44px
     so scrolling stays stable as messages arrive. */
  max-height: calc(100% - 16px);
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--border-color) transparent;
  box-shadow: var(--scroll-shadow);
  font-size: 13px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
/* Header when there is no back face: the plain title. */
.card-title,
.card-tabs {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-status-btn);
  text-transform: uppercase;
  letter-spacing: 0.5px;
  padding: 0 4px 4px;
  /* A hairline that is visible on the card's DARK surface in BOTH themes.
     --border-color is tuned for the page background: it reads as a highlight
     on the light theme's near-black card (10.3:1) and vanishes on the dark
     theme's navy card (1.1:1). A tint of the retired-name token measures
     ~1.5:1 in both, which is a separating rule rather than a lit edge. */
  border-bottom: 1px solid color-mix(in srgb, var(--team-retired-name) 20%, transparent);
}
/* Tab strip: one segment per face. Rendered only when a retirement list
   exists, so the panel is unchanged until there is a back face to offer. */
.card-tabs {
  display: flex;
  gap: 2px;
  padding: 0 0 4px;
}
.card-tab {
  flex: 1 1 auto;
  /* Per-segment floor: at N≥10 a two-digit count must not reflow the strip
     and shift the selected underline. */
  min-width: 64px;
  padding: 2px 6px;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-status-btn);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition:
    color 0.12s,
    border-color 0.12s;
}
.card-tab:hover {
  color: var(--text-status);
}
.card-tab[aria-selected='true'] {
  color: var(--text-status);
  border-bottom-color: var(--accent);
}
/* The rows of the shown face. One list for both faces — only the middle
   cell differs — so a face switch is a content swap in a fixed footprint. */
.card-face {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.card-empty {
  padding: 8px 4px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--team-retired-meta);
  text-align: center;
}
.empty-link {
  display: block;
  margin: 4px auto 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--team-retired-name);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.teammate-row {
  /* Four-corner layout via a 2×2 grid:
       top-left: name     | top-right: count pill
       bottom-left: tool  | bottom-right: time */
  display: grid;
  grid-template-columns: 1fr auto;
  grid-template-rows: auto auto;
  column-gap: 8px;
  row-gap: 2px;
  align-items: center;
  /* Fixed height so every teammate row occupies the same vertical space
     regardless of whether the time cell is present — keeps the card a
     stable anchor and avoids jitter as messages arrive. flex-shrink: 0 is
     REQUIRED: the card is a flex column capped by max-height, and without
     it the rows compress and overlap instead of overflowing to scroll. */
  height: 44px;
  flex-shrink: 0;
  box-sizing: border-box;
  background: transparent;
  color: var(--text-status);
  border: none;
  border-radius: 5px;
  padding: 4px 8px;
  cursor: pointer;
  font-size: 13px;
  text-align: left;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  transition: background 0.12s;
  overflow: hidden;
}
.teammate-row:hover {
  background: var(--bg-status-btn-hover);
}
/* WebKit scrollbar styling for the card's overflow-y scroll — paired with
   the standard scrollbar-width/scrollbar-color on .teammate-card above so
   both engines render the same minimal pill thumb. */
.teammate-card::-webkit-scrollbar {
  width: 6px;
}
.teammate-card::-webkit-scrollbar-track {
  background: transparent;
}
.teammate-card::-webkit-scrollbar-thumb {
  background: var(--border-color);
  border-radius: 999px;
}
.teammate-card::-webkit-scrollbar-button {
  display: none;
}
/* Top-left: teammate name. Occupies grid cell (1,1) naturally by source order. */
.row-name {
  font-weight: 600;
  color: #5cdbd3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* Top-right: message-count pill. A compact rounded badge so the count reads
   as a secondary metric rather than inline prose. Turns teal when the
   teammate has retired (prefixes the count with ✓). */
.row-count-pill {
  justify-self: end;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-status-btn);
  background: var(--bg-status-btn-hover);
  border-radius: 999px;
  padding: 0 7px;
  line-height: 1.6;
  white-space: nowrap;
}
/* Retired count pill: tinted from the name token instead of the solid track
   the active pill uses, so the two pills differ in texture, not only hue. The
   mix anchors on --bg-status (opaque) rather than `transparent`, so the track
   survives the row hover instead of dissolving behind it. */
.row-count-pill.is-done {
  color: var(--team-retired-name);
  background: color-mix(in srgb, var(--team-retired-name) 16%, var(--bg-status));
}
/* Crash (异常退出): the only place amber appears in the card. */
.row-count-pill.is-failed {
  color: var(--team-retired-alert);
  background: color-mix(in srgb, var(--team-retired-alert) 16%, var(--bg-status));
}
/* Bottom-left: tool tag from the most recent message, or the retirement
   state once the teammate has exited. */
.row-tool {
  color: #ffd666;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.row-tool.is-failed {
  color: var(--team-retired-alert);
}
/* Bottom-right: last-message time (HH:mm:ss), dimmed to match the tool line.
   No `opacity` here — an opacity dim is exactly what dropped retired rows
   below AA before; the explicit meta token is the dimmer. */
.row-time {
  justify-self: end;
  color: var(--text-status-btn);
  font-size: 11px;
  white-space: nowrap;
}
/* A retired row: desaturated name + meta instead of `opacity`. Dimming the
   whole row took the count pill and the timestamp below AA with it, and left
   nothing legible at 11px. Hover PRESSES DEEPER (the darker button surface)
   rather than lighting up, which reads as an archive row rather than an
   invitation back. */
.teammate-row.retired .row-name {
  color: var(--team-retired-name);
}
.teammate-row.retired .row-tool,
.teammate-row.retired .row-time {
  color: var(--team-retired-meta);
}
.teammate-row.retired:hover {
  background: var(--bg-status-btn);
}
/* Narrow-screen pill: the viewport is ≤600px (the codebase-wide phone-width
   breakpoint), where neither the multi-row card nor a two-segment tab strip
   fits. A single-line `TEAM (x)` pill hugging the top-right opens the drawer
   on the first teammate of the shown face. Restores to the full card once the
   viewport widens past the breakpoint. */
.teammate-card.narrow-pill {
  width: auto;
  padding: 4px 10px;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 11px;
  border: none;
  cursor: pointer;
  transition: opacity 0.18s;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
}
.teammate-card.narrow-pill:hover {
  opacity: 0.85;
}
.narrow-pill-label {
  color: var(--text-status-btn);
  font-weight: 600;
  letter-spacing: 0.3px;
  white-space: nowrap;
}
</style>
