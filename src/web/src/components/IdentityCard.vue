<script setup lang="ts">
/**
 * IdentityCard.vue — the serving instance's identity, as a dropdown panel.
 *
 * Answers "which mycc am I talking to?" when several instances are open: the
 * provider + chat model, the agent's workdir, and the serve session id. The
 * data is the server's own identity, fetched from `/config` (see
 * `InstanceIdentity` in ../types) — this component renders props and never an
 * identity the server did not report.
 *
 * BOUNDARY: this is the PANEL only. StatusBar owns the trigger — an (i) button
 * to the right of the "mycc chat" title — and therefore owns the panel's
 * anchor, its open/closed state, and the outside-click/Escape dismissal. The
 * panel positions itself absolutely relative to that trigger's wrapper
 * (`.status-center`, which StatusBar makes `position: relative`); a panel that
 * also decided where it hung would need to know about the title next to it.
 */
import { computed, onBeforeUnmount, ref } from 'vue';
import type { InstanceIdentity } from '../types';
import { writeClipboardVerified } from '../clipboard';

const props = defineProps<{ identity: InstanceIdentity }>();

/** Placeholder for a field the server did not report. Deliberately distinct
 *  from an empty string, so "unknown" never reads as "blank value". */
const UNKNOWN = '—';

interface IdentityRow {
  label: string;
  value: string;
}

const rows = computed<IdentityRow[]>(() => [
  { label: 'provider', value: props.identity.provider ?? UNKNOWN },
  { label: 'model', value: props.identity.model ?? UNKNOWN },
  { label: 'workdir', value: props.identity.workDir ?? UNKNOWN },
  { label: 'session', value: props.identity.sessionId ?? UNKNOWN }
]);

/** Row just copied (its label), for the transient confirmation. */
const copiedLabel = ref<string | null>(null);
/** Row whose copy FAILED — distinct feedback from success, so the panel never
 *  claims a copy that did not happen. */
const failedLabel = ref<string | null>(null);
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

/** Copy one field's value and report the TRUE outcome. Every row is copyable:
 *  the point of the panel is to carry an id / path / model name elsewhere. */
async function copyValue(row: IdentityRow): Promise<void> {
  if (row.value === UNKNOWN) return;
  const ok = await writeClipboardVerified(row.value);
  copiedLabel.value = ok ? row.label : null;
  failedLabel.value = ok ? null : row.label;
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(
    () => {
      copiedLabel.value = null;
      failedLabel.value = null;
      feedbackTimer = null;
    },
    ok ? 1200 : 2200
  );
}

// The panel unmounts via v-if while a feedback timer may still be pending
// (copy a row → close the dropdown within 1.2–2.2s): clear it so the
// callback never fires against the unmounted instance. Harmless in Vue 3,
// but a real dangling timer and trivially preventable.
onBeforeUnmount(() => {
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
});
</script>

<template>
  <div class="identity-panel" role="dialog" aria-label="mycc 实例信息">
    <div class="identity-title">实例信息</div>
    <button
      v-for="row in rows"
      :key="row.label"
      class="identity-row"
      type="button"
      :disabled="row.value === UNKNOWN"
      :title="row.value === UNKNOWN ? undefined : `点击复制：${row.value}`"
      @click="copyValue(row)"
    >
      <span class="identity-label">{{ row.label }}</span>
      <span class="identity-value" :title="row.value">{{ row.value }}</span>
      <span
        class="identity-feedback"
        :class="{ copied: copiedLabel === row.label, failed: failedLabel === row.label }"
        >{{ copiedLabel === row.label ? '已复制' : failedLabel === row.label ? '复制失败' : '' }}</span
      >
    </button>
  </div>
</template>

<style scoped>
.identity-panel {
  /* Anchored to the trigger's wrapper (.status-center in StatusBar.vue, which
     is position: relative). Opens DOWNWARD, centred on the "mycc chat" title
     the (i) button sits beside. */
  position: absolute;
  top: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%);
  /* Above the chat log and the floating cards (z-index 10). The bar itself is
     also raised (`.status-bar` z-index 60) so this value only has to win
     INSIDE the bar's stacking context. */
  z-index: 50;
  width: 320px;
  max-width: calc(100vw - 32px);
  background: var(--identity-panel-bg);
  color: var(--identity-panel-text);
  border: 1px solid var(--identity-panel-border);
  border-radius: 8px;
  padding: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
}
.identity-title {
  padding: 2px 6px 6px;
  color: var(--identity-label);
  font-size: 11px;
  letter-spacing: 0.04em;
}
.identity-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 5px 6px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
  font: inherit;
}
.identity-row:hover:not(:disabled) {
  background: var(--identity-row-hover);
}
.identity-row:disabled {
  cursor: default;
}
.identity-label {
  flex-shrink: 0;
  width: 56px;
  color: var(--identity-label);
  font-size: 11px;
}
.identity-value {
  flex: 1;
  min-width: 0;
  /* Ids and paths are long single tokens. This panel is 320px wide, so normal
     left-to-right ellipsis is enough and the value's head stays readable.
     `user-select: text` keeps a FAILED copy recoverable by hand. */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 11px;
}
.identity-feedback {
  flex-shrink: 0;
  font-size: 10px;
  /* Reserve the label's space so a copy confirmation never shifts the value. */
  min-width: 40px;
  text-align: right;
  opacity: 0;
  transition: opacity 0.12s;
}
.identity-feedback.copied {
  color: var(--accent);
  opacity: 1;
}
.identity-feedback.failed {
  color: #ff7875;
  opacity: 1;
}
</style>
