<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import type { ChatState } from '../types';
import { chatApi } from '../main';
import IdentityCard from './IdentityCard.vue';

const props = defineProps<{ state: ChatState }>();

/**
 * The (i) identity dropdown. StatusBar owns the open state, the trigger and the
 * panel's anchor (`.status-center` is `position: relative`); IdentityCard.vue
 * owns only the panel's contents. Dismissal lives here because both the trigger
 * and the "click anywhere else" target are this component's DOM.
 */
const identityOpen = ref(false);
const identityWrap = ref<HTMLElement | null>(null);

function toggleIdentity(): void {
  if (identityOpen.value) closeIdentity();
  else openIdentity();
}

/**
 * The trigger lies inside the "outside" test: a capture-phase `pointerdown`
 * fires BEFORE the button's `click`, so an un-excluded anchor would close the
 * panel on the very click that opens it (and then `toggleIdentity` would
 * reopen it — a panel that flashes and re-opens on every click). Excluding the
 * wrapper makes the trigger solely `toggleIdentity`'s business.
 */
function onDocumentPointerDown(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (target && identityWrap.value?.contains(target)) return;
  closeIdentity();
}

function openIdentity(): void {
  identityOpen.value = true;
  // Capture phase: the outside-click test must see the click even when the
  // target stops propagation (the chat composer and cards do).
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('keydown', onDocumentKeydown, true);
}

function closeIdentity(): void {
  identityOpen.value = false;
  document.removeEventListener('pointerdown', onDocumentPointerDown, true);
  document.removeEventListener('keydown', onDocumentKeydown, true);
}

function onDocumentKeydown(event: KeyboardEvent): void {
  // Honor another consumer's Esc first: the panel is a passive popover, a
  // modal dialog's Esc (ModalShell closes itself and preventDefaults) wins.
  if (event.defaultPrevented) return;
  if (event.key === 'Escape') closeIdentity();
}

// Listeners are added only while open, but the component can unmount open
// (a drawer remount of the shell) — never leave a document listener behind.
onBeforeUnmount(closeIdentity);

const statusText = computed(() => {
  switch (props.state.connectionStatus) {
    case 'connected':
      return '已连接';
    case 'reconnecting':
      return '重连中…';
    default:
      return '未连接';
  }
});

function onRetry(): void {
  chatApi.sendRetry('y');
}

function onExit(): void {
  if (window.confirm('确定要退出吗？')) {
    chatApi.sendExit();
  }
}

/** Persistent (headless daemon) mode: the 退出 button becomes a 重启 button.
 *  Clicking sends the 'restart-webui' WS message so the backend recycles the
 *  Vite dev server on the same port WITHOUT killing the daemon process — a
 *  plain exit would terminate the daemon and take the Web UI down for good
 *  (no terminal to restart it from). The confirm wording reflects this. */
function onRestart(): void {
  if (window.confirm('确定要重启 Web UI 吗？')) {
    chatApi.sendRestartWebui();
  }
}
</script>

<template>
  <div class="status-bar">
    <div class="status-left">
      <span class="status-dot" :class="state.connectionStatus"></span>
      <span class="status-text">{{ statusText }}</span>
    </div>
    <div class="status-center">
      <span class="status-title">mycc chat</span>
      <div ref="identityWrap" class="identity-anchor">
        <button
          class="identity-btn"
          :class="{ on: identityOpen }"
          type="button"
          title="实例信息（模型 / 工作目录 / 会话 ID）"
          aria-label="实例信息"
          :aria-expanded="identityOpen"
          @click="toggleIdentity"
        >
          <svg
            viewBox="0 0 24 24"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="10.5" x2="12" y2="16.5" />
            <line x1="12" y1="7.5" x2="12" y2="7.6" />
          </svg>
        </button>
        <IdentityCard v-if="identityOpen" :identity="state.identity" />
      </div>
    </div>
    <div class="status-right">
      <button
        v-if="state.showRetry"
        class="retry-btn"
        :disabled="state.connectionStatus !== 'connected'"
        @click="onRetry"
      >
        Retry
      </button>
      <span v-if="state.connectionError" class="conn-error">{{ state.connectionError }}</span>
      <button class="theme-btn" :title="state.darkMode ? '切换亮色主题' : '切换暗色主题'" @click="chatApi.toggleTheme">
        <!-- Sun icon (light mode) -->
        <svg
          v-if="state.darkMode"
          class="theme-icon"
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="5" />
          <line x1="12" y1="1" x2="12" y2="3" />
          <line x1="12" y1="21" x2="12" y2="23" />
          <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" />
          <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
          <line x1="1" y1="12" x2="3" y2="12" />
          <line x1="21" y1="12" x2="23" y2="12" />
          <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" />
          <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
        </svg>
        <!-- Moon icon (dark mode) -->
        <svg
          v-else
          class="theme-icon"
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
        </svg>
      </button>
      <button
        v-if="state.verboseAvailable"
        class="verbose-btn"
        :class="{ on: state.verboseLogs }"
        :title="state.verboseLogs ? '正在显示全部日志，点击仅显示摘要' : '点击显示全部日志'"
        @click="chatApi.toggleVerboseLogs"
      >
        <!-- Eye icon: open eye when logs visible, eye-with-slash when hidden -->
        <svg
          v-if="state.verboseLogs"
          class="eye-icon"
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
        <svg
          v-else
          class="eye-icon"
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path
            d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"
          />
          <line x1="1" y1="1" x2="23" y2="23" />
        </svg>
        <span>详细日志</span>
      </button>
      <button
        v-if="state.persistent"
        class="exit-btn"
        :disabled="state.connectionStatus !== 'connected'"
        @click="onRestart"
      >
        重启
      </button>
      <button v-else class="exit-btn" :disabled="state.connectionStatus !== 'connected'" @click="onExit">退出</button>
    </div>
  </div>
</template>

<style scoped>
.status-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px;
  background: var(--bg-status);
  color: var(--text-status);
  font-size: 14px;
  flex-shrink: 0;
  /* The identity dropdown is a popover that must paint ABOVE everything below
     the bar (chat log, TodoCard, TeammateCard — all positioned with z-index 10
     inside their own stacking contexts). A bare z-index on the panel cannot
     escape the bar's stacking context, and a flex item with `z-index` but no
     `position` ignores it entirely; making the bar `relative` + `z-index` puts
     the whole bar — and therefore the panel — above the sibling sections. */
  position: relative;
  z-index: 60;
}
.status-left {
  display: flex;
  align-items: center;
}
.status-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-right: 6px;
}
.status-dot.connected {
  background: #07c160;
}
.status-dot.reconnecting {
  background: #faad14;
}
.status-dot.disconnected {
  background: #ff4d4f;
}
.status-center {
  /* The identity dropdown anchors to this wrapper (IdentityCard.vue positions
     itself against the nearest positioned ancestor). */
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
}
.status-title {
  font-weight: 600;
  /* `normal` = the font's own line box (15 ascent + 4 descent = 19px here), so
     the span's box IS its ink box. This keeps the title's height honest; the
     icon's final optical placement is owned by .identity-anchor alone (below),
     so no line-height on either side is tuned to compensate for the other. */
  line-height: normal;
}
.identity-anchor {
  display: flex;
  align-items: center;
  /* The ONE vertical alignment correction in this cluster. Flex centring
     aligns the icon's 18px BOX with the title's 19px box; the glyph ink inside
     that box is not concentric with it (the font's ascent/descent split leaves
     the visible letters ~2px below the box centre), so a round icon reads high
     until it is nudged down by exactly that amount. Measured by ink rows, not
     box centres — see the "measure INK" rule in the vue-webui-development
     skill. */
  transform: translate(0, 1px);
}
.identity-btn {
  background: transparent;
  color: var(--text-status);
  border: 1px solid transparent;
  padding: 0;
  /* An 18px square. Its position inside the title row is set by
     .identity-anchor; nothing here compensates for the title's line box. */
  width: 18px;
  height: 18px;
  border-radius: 50%;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
  opacity: 0.75;
  transition:
    opacity 0.15s,
    background 0.15s;
}
.identity-btn > svg {
  /* A flex item, so it does not ride a text baseline; block keeps its own box
     exactly the 13px glyph box while justify/align centre it in the button. */
  display: block;
}
.identity-btn:hover,
.identity-btn.on {
  opacity: 1;
  background: var(--bg-status-btn);
  border-color: var(--bg-status-btn-hover);
}
.status-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.retry-btn {
  background: #faad14;
  color: #000;
  border: none;
  padding: 4px 12px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
}
.retry-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.conn-error {
  color: #ff7875;
  font-size: 12px;
  padding: 0 4px;
}
.verbose-btn {
  background: var(--bg-status-btn);
  color: var(--text-status-btn);
  border: 1px solid #666;
  padding: 4px 12px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
  transition:
    background 0.15s,
    color 0.15s;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.verbose-btn:hover {
  background: var(--bg-status-btn-hover);
}
.verbose-btn.on {
  background: #07c160;
  color: #fff;
  border-color: #07c160;
}
.eye-icon {
  flex-shrink: 0;
}
.theme-btn {
  background: transparent;
  color: var(--text-status-btn);
  border: 1px solid #555;
  padding: 4px 8px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
  transition:
    background 0.15s,
    color 0.15s;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
}
.theme-btn:hover {
  background: var(--bg-status-btn-hover);
  color: #ffd700;
}
.theme-icon {
  flex-shrink: 0;
}
.exit-btn {
  background: #ff4d4f;
  color: #fff;
  border: none;
  padding: 4px 12px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
}
.exit-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
