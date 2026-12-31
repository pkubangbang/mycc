<script setup lang="ts">
/**
 * ChatInput.vue — the composer SHELL.
 *
 * Owns only what spans several regions or talks to the backend:
 *   • the text ↔ state.inputText mirror (two watchers, no emit loop)
 *   • the send gate (canSend / warning text) and send() routing (query vs steer)
 *   • the send→running latch (15 s expiry for the `submitted` phase)
 *   • the drag-and-drop bindings — the WHOLE composer is the drop target, so
 *     they cannot move into a child
 *   • the manual top-edge height handle: it owns `composerHeight` (px) and
 *     hands it to <ComposerBox> as the `height` prop; ComposerBox clamps it once
 *     and binds it inline as `--band-h`. There is no inline custom property and
 *     no CSS clamp any more — one number, one place.
 *   • the hidden <input type=file> behind the 附加文件 button
 *
 * Everything visual lives in `components/chat-input/`:
 *   ComposerBox (textarea + floating strip + 发送), AttachmentBar (one line),
 *   AttachmentManager (the popup), InputNoticeBar (warning / upload error).
 * Upload mechanics live in `composables/useAttachmentQueue.ts`.
 *
 * Capability-props invariant: no child receives `state: ChatState`; each takes
 * only the derived values it renders.
 */
import { ref, watch, computed, nextTick } from 'vue';
import type { ChatState } from '../types';
import { chatApi } from '../main';
import { beginDrag, anchoredHeight } from '../composer-height';
import type { DragAnchor } from '../composer-height';
import { useAttachmentQueue } from '../composables/useAttachmentQueue';
import ComposerBox from './chat-input/ComposerBox.vue';
import AttachmentBar from './chat-input/AttachmentBar.vue';
import AttachmentManager from './chat-input/AttachmentManager.vue';
import InputNoticeBar from './chat-input/InputNoticeBar.vue';
import MagicQueryDialog from './chat-input/MagicQueryDialog.vue';
import QuestionDock from './QuestionDock.vue';
import { MAGIC_QUERY_CATEGORIES, magicQueryCatalog } from '../magic-queries';
import type { MagicQuery, MagicQueryCategory } from '../magic-queries';

const props = defineProps<{ state: ChatState }>();

const text = ref(props.state.inputText);
const fileInput = ref<HTMLInputElement | null>(null);
/** The rendered band, read by the drag handler (see onInputHandleMove). A
 *  component `ref` gives the INSTANCE, which is why ComposerBox exposes
 *  `bandHeight()` — the same clamped number it binds as `--band-h`. */
const composerBoxRef = ref<{ bandHeight: () => number; focusText: () => void } | null>(null);
/** Composer band height in px — the single owned value, handed to
 *  <ComposerBox> as `height`. ComposerBox clamps it once; the drag handle below
 *  is the only writer. */
const composerHeight = ref(70);
const dragOver = ref(false);
let dragCounter = 0;
/** Whether the attachment-manager popup is open. */
const managerOpen = ref(false);

// ── Attachment queue (+ per-file upload size cap) ──
//
// All upload concerns live in one composable: read → size guard → base64 →
// pendingFiles, plus the two error banners (超限 / 文件夹拒绝). `files` is the
// single local mirror of `state.pendingFiles`, so send()/canSend can read it
// synchronously. The cap (state.maxUploadMb) is passed as a live getter.
const { files, uploadError, addFiles, onPaste, removeFile, clearFiles } = useAttachmentQueue({
  getMaxMb: () => props.state.maxUploadMb,
  getPending: () => props.state.pendingFiles,
  setPending: (next) => {
    props.state.pendingFiles = next;
  }
});

// Mirror state.inputText ↔ the textarea (two watchers, so an external reset
// of state.inputText reaches the DOM and typing flows the other way).
watch(
  () => props.state.inputText,
  (val) => {
    if (val !== text.value) text.value = val;
  }
);

watch(text, (val) => {
  props.state.inputText = val;
});

// ── Toolbar actions ──

// Lightning-bolt "enter auto mode" button. One-way: clicking enters auto
// mode; if already in auto mode, surface a transient "已经是自动模式了"
// toast locally instead of sending. The toast auto-clears after 2.5s.
const autoToast = ref('');
let autoToastTimer: ReturnType<typeof setTimeout> | null = null;
function onAutoClick(): void {
  if (props.state.isAutoMode) {
    autoToast.value = '已经是自动模式了';
    if (autoToastTimer) clearTimeout(autoToastTimer);
    autoToastTimer = setTimeout(() => {
      autoToast.value = '';
    }, 2500);
    return;
  }
  chatApi.sendAuto();
}

// "魔法查询" (magic query) — the wand opens a dialog listing the available
// magic queries (first: "/compact"). The wand never fires a command itself;
// the dialog is a pure props view that composes slash text and hands it to
// `chatApi.sendInput` (the normal slash-command pipeline), which stays the
// only execution path.
//
// `canSlash` = "a slash command may be sent right now", which is exactly the
// window in which the backend routes raw input into the SLASH state instead of
// a query/steer turn: at PROMPT (isWaiting), not in auto mode, no pending card,
// and connected. The wand button is gated by it, and the dialog re-checks the
// same condition (`runnable`) before expanding and before EVERY write, because
// the dialog can outlive a state change — the first removal itself ends the
// window by flipping the phase to 'submitted'.
const canSlash = computed(
  () =>
    !props.state.isAutoMode &&
    props.state.isWaiting &&
    !props.state.hasPendingCard &&
    props.state.connectionStatus === 'connected'
);

/** Whether the 魔法查询 dialog is open (the wand button only opens it). */
const magicQueryOpen = ref(false);

function onMagicQueryClick(): void {
  if (!canSlash.value) return;
  magicQueryOpen.value = true;
}

/**
 * The built-in 魔法查询 rows, declared HERE because they are part of the
 * composer's own contract, not authored content:
 *
 *   • `/compact` — summarizes the conversation and replaces it with a short
 *     recap, freeing the context budget for new turns.
 *   • `/clear`   — wipes the conversation, todos and issues and starts a
 *     completely fresh session (in-process; no code reload).
 *   • `/reload`  — restarts the lead process with fresh code on disk (the
 *     coordinator is reused, teammates restart, the conversation is cleared).
 *     Useful after editing mycc itself; the web UI reconnects automatically.
 *   • `/auto-commit` — takes arguments, so the row EXPANDS into an editor
 *     instead of firing once (see MagicQueryDialog.vue). Every button in that
 *     editor sends a slash command (`on` / `off` / `off --all`).
 *
 * They are NOT in `magic-queries.json`: the JSON is the EMPTY grouping skeleton
 * for rows that are still to be designed. Its `context` / `git` groups are where
 * a row of those kinds will be added; each built-in above stays here, in the
 * code that owns it, and is rendered by the dialog under the heading of the
 * group it is merged into (see `MAGIC_QUERY_GROUPS`).
 *
 * A row is a PROMPT: its slash text goes out through the ordinary input path
 * (PROMPT → SLASH), so whether a command can run on this backend stays the
 * slash handler's own call.
 */
const BUILTIN_MAGIC_QUERIES: MagicQuery[] = [
  {
    text: '/compact',
    description:
      '压缩上下文：把当前对话总结成一段简短纪要，释放上下文预算；可追加一个关注点，如 “/compact 输入框布局”。'
  },
  {
    text: '/clear',
    description: '清空会话：抹掉当前对话、待办与议题，重开一个全新会话（不重载代码）。'
  },
  {
    text: '/reload',
    description:
      '重载程序：用磁盘上的最新代码重启 lead（复用 coordinator、清空对话）。改了 mycc 源码后用它生效；Web UI 会自动重连。'
  },
  {
    text: '/auto-commit',
    description: '自动提交白名单：展开后可“添加 / 移除 / 全部移除”分支；全部移除即禁止所有自动提交。',
    // Takes arguments, so the row expands into an editor instead of sending.
    editor: 'auto-commit'
  }
];

/**
 * The catalog the dialog renders: the JSON skeleton with the built-in rows
 * merged into their groups.
 *
 * `context` takes `/compact` + `/clear` (they act on the conversation) and
 * `program` takes `/reload`; `git` takes `/auto-commit`. A skeleton group these
 * rows name does not exist (the JSON is author-editable) is APPENDED rather than
 * dropped, so a built-in can never disappear on a JSON edit; a built-in whose
 * group is absent from the skeleton still lands in one.
 */
const BUILTIN_GROUPS: ReadonlyArray<{ id: string; title: string; rows: string[] }> = [
  { id: 'context', title: '上下文与会话', rows: ['/compact', '/clear'] },
  { id: 'program', title: '程序与运行', rows: ['/reload'] },
  { id: 'git', title: 'Git 与提交', rows: ['/auto-commit'] }
];

/**
 * The catalog the dialog renders: the JSON rows with the built-in rows merged
 * into their groups.
 *
 * `context` takes `/compact` + `/clear` (they act on the conversation) and
 * `program` takes `/reload`; `git` takes `/auto-commit`. A skeleton group these
 * rows name does not exist (the JSON is author-editable) is APPENDED rather than
 * dropped, so a built-in can never disappear on a JSON edit; a built-in whose
 * group is absent from the skeleton still lands in one.
 */
const MAGIC_QUERY_GROUPS = computed<MagicQueryCategory[]>(() => {
  // Read the LIVE catalog ref: an HMR update of magic-queries.json swaps
  // `magicQueryCatalog.value`, and this computed re-merges without a page
  // reload. `MAGIC_QUERY_CATEGORIES` is only the initial value.
  const groups: MagicQueryCategory[] = magicQueryCatalog.value.map((category) => ({
    ...category,
    queries: [...category.queries]
  }));
  for (const { id, title, rows } of BUILTIN_GROUPS) {
    let group = groups.find((entry) => entry.id === id);
    if (!group) {
      group = { id, title, queries: [] };
      groups.push(group);
    }
    for (const query of BUILTIN_MAGIC_QUERIES) {
      if (rows.includes(query.text)) group.queries.push(query);
    }
  }
  return groups;
});

function closeMagicQuery(): void {
  magicQueryOpen.value = false;
}

/**
 * Run one 魔法查询 row.
 *
 * A magic query IS a prompt: the row's slash text goes out on the ordinary
 * `input` frame and PROMPT routes it into the SLASH state, whose handler runs
 * inside the loop and returns to PROMPT. There is no per-command WS frame and
 * no client-side capability check — each slash handler refuses for itself on a
 * backend that cannot serve it (e.g. reload.ts prints its refusal in daemon
 * mode), so the client never has to mirror the server's mode.
 *
 * `canSlash` is what makes "run at PROMPT" true. It is re-checked HERE, at the
 * one execution point, because the dialog can outlive a state change (auto mode
 * may engage while it is open).
 */
function runMagicQuery(query: string): void {
  if (!canSlash.value) return;
  chatApi.sendMagicQuery(query);
}

/**
 * Insert one 魔法查询 template into the composer.
 *
 * The row's text is a PROMPT TEMPLATE, not a command: it is written into the
 * composer for the user to finish editing and submit themselves, so nothing is
 * sent and the slash gate does not apply. A typed draft is never destroyed —
 * the template is appended below it, separated by one blank line. Writing
 * `text` is enough: the `text ↔ state.inputText` watcher carries it into the
 * store, so there is no new state and no new WS frame. The caret is moved to the
 * end on the next tick, after the textarea has re-rendered with the longer text.
 */
function insertMagicQuery(t: string): void {
  const base = text.value.trimEnd();
  text.value = base ? `${base}\n\n${t}` : t;
  void nextTick(() => composerBoxRef.value?.focusText());
}

// ── Send gate + warning banner (single source of truth) ──
//
// The textarea is NEVER disabled — not on disconnect, not on a pending card,
// not on the steering-review card. Instead a warning banner tells the user
// when the typed text will not be submitted, and the 发送 button's :disabled
// mirrors the actual send behaviour exactly: enabled ⇒ send() submits,
// disabled ⇒ send() is a no-op. So send() needs no redundant guards.
//
// showSteeringReview: a transient "继续…" card (rendered in ChatLog) is
// pending user action at PROMPT. While it shows, sending is blocked — the
// user must first send those notes as a query or discard them. Treated as a
// card interruption, the same category as hasPendingCard.
const showSteeringReview = computed(() => props.state.isWaiting && props.state.pendingSteeringReview.length > 0);

const canSend = computed(
  () =>
    !props.state.hasPendingCard &&
    !showSteeringReview.value &&
    (text.value.trim() !== '' || files.value.length > 0) &&
    props.state.connectionStatus === 'connected'
);

const showInputWarning = computed(
  () => props.state.hasPendingCard || showSteeringReview.value || props.state.connectionStatus !== 'connected'
);

const inputWarningText = computed(() => {
  if (props.state.hasPendingCard) return '请在上方卡片上回复，当前输入不会被提交';
  if (showSteeringReview.value) return '请先处理上方转向消息卡片，当前输入不会被提交';
  if (props.state.connectionStatus !== 'connected') return '网络未连接，当前输入不会被提交';
  return '';
});

/**
 * The brief line, flattened to plain text for the composer placeholder.
 *
 * The placeholder WRAPS inside the field and never participates in layout, so
 * there is no length rule here — a character cap would invent a height that does
 * not exist. What this does is strip what reads as noise in grey hint text:
 * every line is kept (blank ones dropped, so a multi-line brief is not cut to
 * its first line), markdown headings / bullets / emphasis markers go, and the
 * lines are joined with a space. The field's own wrapping decides the rows; the
 * band's fixed height and its `overflow: hidden` decide how many are visible —
 * exactly the rule that applies to text the user types.
 */
/**
 * The brief text, VERBATIM, for the composer placeholder.
 *
 * No processing: the hint must be identical to what `brief()` reported, so the
 * user can trust it as the agent's own words. That rules out stripping markdown,
 * joining lines, or capping the length — each of those made the placeholder
 * disagree with the log. Only surrounding blank space is dropped, because a
 * trailing newline would otherwise eat a line of the field.
 *
 * The hint WRAPS in the field and never participates in layout, so an
 * arbitrarily long brief cannot change the composer's geometry; the band's
 * fixed height decides how many rows are visible, exactly as for typed text.
 */
function briefPlaceholder(message: string): string {
  return message.trim();
}

/**
 * Placeholder, resolved from the four states the composer can be in.
 *
 * The idle fallback (agent busy, nothing to type) is the LATEST BRIEF instead
 * of a static "等待回复中…": the progress report would otherwise only be
 * visible by scrolling the log back up. A conversation with no brief yet keeps
 * the neutral wording. The hint is presentation only — it never touches the
 * composer's height (see ComposerBox's `:placeholder`).
 *
 * TWO SOURCES, one answer. `lastBrief` is the fast path written by the live
 * stream; `lastBriefInLog` is derived from the log the page holds, and it is
 * the one that survives a refresh — after a reload `/history` answers a
 * watermark request whose rows are all already folded, so no brief passes
 * through the dispatcher. Reading the log when the ref is empty is what keeps
 * the hint correct across reloads without a server field.
 */
const placeholder = computed(() => {
  if (props.state.hasPendingCard) return '请在卡片上回复…';
  if (props.state.isWaiting) return '输入消息…';
  if (props.state.isAutoMode) return '给自动模式发指引…';
  const latest = props.state.lastBrief ?? props.state.lastBriefInLog;
  const brief = latest ? briefPlaceholder(latest) : '';
  return brief || '等待回复中…';
});

/**
 * Whether focus currently sits in the composer, i.e. whether the user is
 * working in the input rather than reading somewhere else.
 *
 * Used by send() to decide the focus restore: a click on 发送 moves focus onto
 * that button, which the same click's phase change then disables — and the
 * browser drops focus from a disabled element onto <body>, so the next
 * keystroke would go nowhere. A send that did NOT start in the composer (the
 * user was reading the transcript) keeps whatever focus it had.
 */
function focusInComposer(): boolean {
  const active = document.activeElement;
  if (!active || active === document.body) return false;
  return active.closest('.composer-box') !== null;
}

function send(): void {
  // canSend is the single source of truth — the button mirrors it, and the
  // Enter key path calls this same function.
  if (!canSend.value) return;
  // Capture BEFORE anything re-renders: this click's own phase change
  // re-evaluates 发送's :disabled.
  const restoreFocus = focusInComposer();
  const value = text.value;
  const payload = files.value.length > 0 ? [...files.value] : undefined;
  // Tag the content with the actual loop stage: a PROMPT wait (isWaiting) →
  // a fresh query (type:'input'); every other state (working, auto, the
  // transient send→running gap) → a steering note (type:'steer'), buffered in
  // the backend and drained at the next COLLECT or surfaced for review at the
  // next PROMPT.
  if (props.state.isWaiting) {
    chatApi.sendInput(value, payload);
    // Arm the send→running latch (see latchSubmitted below).
    latchSubmitted();
  } else {
    chatApi.sendSteer(value, payload);
  }
  text.value = '';
  clearFiles();
  // Give the keyboard back to the textarea on the next tick, after the
  // clearing has re-rendered: the send button is disabled by then, so focus
  // cannot stay on it, and typing the next message must not need a click.
  if (restoreFocus) void nextTick(() => composerBoxRef.value?.focusText());
}

// ── ComposerBox events ──

/** 附加文件: open the hidden picker (the input element lives in this shell). */
function openFilePicker(): void {
  fileInput.value?.click();
}

/** Hidden <input type=file> change handler: queue the picked files, then
 *  reset the input so re-picking the same file fires change again. */
function onFilesPicked(event: Event): void {
  const input = event.target as HTMLInputElement;
  const rawFiles = input.files;
  if (rawFiles && rawFiles.length > 0) addFiles(rawFiles);
  input.value = '';
}

// Clipboard paste: hand FILE items to the attachment queue (text pastes stay
// native — no preventDefault). The queue synthesises a filename for clipboard
// image blobs, which carry no original name.
function onPasteFiles(event: ClipboardEvent): void {
  if (onPaste(event)) event.preventDefault();
}

// ── Drag-and-drop on the whole composer ──
//
// The root is the drop target, so these bindings stay in the shell. A drop's
// default action would otherwise navigate the page to the file. Any file type
// is accepted; size and folder rejections happen inside the queue.
function onDragEnter(event: DragEvent): void {
  event.preventDefault();
  dragCounter++;
  dragOver.value = true;
}

function onDragOver(event: DragEvent): void {
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy';
  }
}

function onDragLeave(event: DragEvent): void {
  event.preventDefault();
  dragCounter--;
  if (dragCounter === 0) {
    dragOver.value = false;
  }
}

function onDrop(event: DragEvent): void {
  // Suppress the browser's default FIRST: without it a drop that carries no
  // files (e.g. text/url drag) would navigate this tab. Then always reset the
  // hover state — even when there are no files to add — so a drag that ends
  // without dragLeave (dropped on our own drop zone with empty data) cannot
  // strand `dragOver` true. Only then dispatch files.
  event.preventDefault();
  dragCounter = 0;
  dragOver.value = false;
  const rawFiles = event.dataTransfer?.files;
  if (!rawFiles || rawFiles.length === 0) return;
  addFiles(rawFiles);
}

// ── Pending-file manager popup ──
function openManager(): void {
  managerOpen.value = true;
}
function closeManager(): void {
  managerOpen.value = false;
}
function removeAllFiles(): void {
  clearFiles();
  managerOpen.value = false;
}

// ── Manual input-box height (top-edge drag handle) ──
//
// ChatInput OWNS the height: `composerHeight` is a reactive px value handed to
// <ComposerBox> as the `height` prop. ComposerBox clamps it once (70–320) and
// binds it inline as `--band-h`. The handler below only moves a number.
//
// ONE FIXED ANCHOR PER GESTURE. pointerdown records `(anchorY, anchorHeight)`
// and every move derives the height absolutely from it — never by accumulating
// a delta. A delta that is clamped away is overshoot the handle must repay
// before it can follow the pointer again; that is the (m − 80)px / (800 − M)px
// offset at both ends. `anchorHeight` is the band's RENDERED height (the DOM's
// own floor is higher than COMPOSER_MIN_H), so the first pixel of travel is
// already faithful when the band started clamped.
let inputDragging = false;
let dragMoved = false;
/** The gesture's fixed anchor — see anchoredHeight(). */
let dragAnchor: DragAnchor = { anchorY: 0, anchorHeight: 0 };
/** Pixels of vertical travel before the drag engages (a plain click on the
 *  handle must not resize the box). */
const DRAG_THRESHOLD = 3;

function onInputHandleDown(e: PointerEvent): void {
  inputDragging = true;
  dragMoved = false;
  (e.target as HTMLElement).setPointerCapture(e.pointerId);
  e.preventDefault();
  // Measure what the DOM rendered, not the value we asked for.
  dragAnchor = beginDrag(e.clientY, composerBoxRef.value?.bandHeight() ?? composerHeight.value);
}
function onInputHandleMove(e: PointerEvent): void {
  if (!inputDragging) return;
  // Swallow the first couple of pixels: without this, pressing the handle and
  // twitching the pointer resizes the box by a jump of one or two rows.
  if (!dragMoved) {
    if (Math.abs(e.clientY - dragAnchor.anchorY) < DRAG_THRESHOLD) return;
    dragMoved = true;
  }
  // Absolute, not accumulated: the height is a pure function of where the
  // pointer is, so returning to a Y always returns to the same height and the
  // handle cannot drift from the cursor past either bound.
  composerHeight.value = anchoredHeight(dragAnchor, e.clientY);
}
function onInputHandleUp(e: PointerEvent): void {
  inputDragging = false;
  dragMoved = false;
  try {
    (e.target as HTMLElement).releasePointerCapture(e.pointerId);
  } catch {
    /* already released */
  }
}

// ── State-machine stage tag row (diagnostic) ──

// Labels use the unified uppercase vocabulary PROMPT / RUNNING / AWAIT /
// PARSING / QCARD / IDLE / OFFLINE. Each maps 1:1 onto a phase, so routing
// semantics are unchanged:
//   1. OFFLINE  — no connection; nothing is sent anyway.
//   2. QCARD    — card phase; routing is blocked by the card gate.
//   3. PROMPT   — isWaiting, no card → sendInput (query).
//   4. RUNNING  — working → sendSteer (COLLECT drains as REMINDER).
//   5. AWAIT    — auto-mode idle → sendSteer (await.ts polls the queue).
//   6. PARSING  — the send→running gap (`submitted`): a query was just
//                 submitted and the backend is still inside the PROMPT
//                 handler doing post-input LLM work; messages sent here go to
//                 the steer buffer and ARE consumed at the imminent COLLECT.
//   7. IDLE     — the phase-enum vacuum: send() would route to sendSteer with
//                 no consumer scheduled (the 停止-button vacuum). Amber.
const stage = computed(() => {
  if (props.state.connectionStatus !== 'connected') return 'OFFLINE';
  const phase = props.state.phase;
  if (phase === 'card') return 'QCARD';
  if (phase === 'prompt') return 'PROMPT';
  if (phase === 'working') return 'RUNNING';
  if (phase === 'await') return 'AWAIT';
  if (phase === 'submitted') return 'PARSING';
  return 'IDLE';
});
// The IDLE vacuum is the smoking-gun state — flag it so it renders amber.
const isVacuumStage = computed(() => stage.value === 'IDLE');

// ── Send→running latch ──
//
// The `submitted` phase is set optimistically by chatApi.sendInput. This latch
// is its 15 s expiry safety net: if the backend is genuinely desynced (e.g.
// the input was silently dropped by a stale-client race), `submitted` MUST
// expire back to `idle` so the genuine vacuum stage re-surfaces. The watcher
// clears the timer the moment any server message moves the phase away.
const justSubmitted = ref(false);
let submitLatchTimer: ReturnType<typeof setTimeout> | null = null;
function latchSubmitted(): void {
  justSubmitted.value = true;
  if (submitLatchTimer) clearTimeout(submitLatchTimer);
  submitLatchTimer = setTimeout(() => {
    justSubmitted.value = false;
    // Only fall back if we're STILL in `submitted` — a server message may have
    // already transitioned us (the watcher normally clears the timer first).
    if (props.state.phase === 'submitted') {
      chatApi.expireSubmitted();
    }
  }, 15000);
}
function clearSubmitLatch(): void {
  justSubmitted.value = false;
  if (submitLatchTimer) {
    clearTimeout(submitLatchTimer);
    submitLatchTimer = null;
  }
}
watch(
  () => [props.state.phase, props.state.connectionStatus] as const,
  ([newPhase, conn]) => {
    if (justSubmitted.value && (newPhase !== 'submitted' || conn !== 'connected')) {
      clearSubmitLatch();
    }
  }
);

// ── Last-server-message timestamp (tag row) ──
function fmtTime(at: number): string {
  const d = new Date(at);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
</script>

<template>
  <div
    :class="['chat-input', { 'drag-over': dragOver }]"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <!-- Pending teammate questions sit directly above the composer, OUTSIDE
         the scrollable chat log: a blocked teammate and its asker must be
         visible without scrolling, whether the user is at the bottom of the
         transcript or scrolled up. Lead-side asks are not here — they are
         blocking cards in the log, and the composer locks while one is
         pending. -->
    <QuestionDock :questions="state.questionQueue" />

    <!-- State-machine stage tag row (diagnostic) — visible ONLY in
         detailed-logs (详细日志) mode. -->
    <div v-if="state.verboseLogs" class="stage-row" :class="{ 'stage-row--vacuum': isVacuumStage }">
      <span class="stage-chip stage-chip--phase" :class="{ 'stage-chip--warn': isVacuumStage }">{{ stage }}</span>
      <span class="stage-chip stage-chip--steer">steerBuffer={{ state.steeringBuffer.length }}</span>
      <span class="stage-chip stage-chip--review">review={{ state.pendingSteeringReview.length }}</span>
      <span v-if="state.lastServerMsg" class="stage-chip stage-chip--msg"
        >最后消息: {{ state.lastServerMsg.type }} @{{ fmtTime(state.lastServerMsg.at) }}</span
      >
    </div>

    <!-- Drag handle: the composer's top edge. A child of the flex-column shell,
         NOT a grid item of <ComposerBox>: as a grid item it filled one row of
         that box's 4-row template and shifted every following row by one, so
         the box laid out ~one row shorter than `--band-h` and the visible edge
         never matched the height the drag wrote. -->
    <div
      class="input-resize-handle"
      @pointerdown="onInputHandleDown"
      @pointermove="onInputHandleMove"
      @pointerup="onInputHandleUp"
      @pointercancel="onInputHandleUp"
      title="拖拽调整输入框高度"
    ></div>

    <!-- textarea + floating action strip + 发送. ComposerBox owns the grid and
         the height clamp; the `ref` is the component INSTANCE — the drag
         handler calls `bandHeight()` for the height the DOM actually rendered. -->
    <ComposerBox
      ref="composerBoxRef"
      :text="text"
      :placeholder="placeholder"
      :height="composerHeight"
      :can-send="canSend"
      :can-slash="canSlash"
      :is-auto-mode="state.isAutoMode"
      :plan-mode="state.isPlanMode"
      :connected="state.connectionStatus === 'connected'"
      @update:text="(v: string) => (text = v)"
      @send="send"
      @magic-query="onMagicQueryClick"
      @auto="onAutoClick"
      @attach="openFilePicker"
      @paste-files="onPasteFiles"
    />
    <!-- Transient "already in auto mode" toast, floating just above the box. -->
    <transition name="auto-toast">
      <div v-if="autoToast" class="auto-toast">{{ autoToast }}</div>
    </transition>

    <!-- Hidden picker for 附加文件 (the shell owns it; the button emits). -->
    <input ref="fileInput" type="file" multiple class="file-input-hidden" @change="onFilesPicked" />

    <InputNoticeBar :warning="showInputWarning ? inputWarningText : null" :error="uploadError || null" />
    <AttachmentBar :files="files" @manage="openManager" @remove="removeFile" />
    <!-- Teleported to <body> by ModalShell; sits here only for prop wiring. -->
    <MagicQueryDialog
      :open="magicQueryOpen"
      :categories="MAGIC_QUERY_GROUPS"
      :runnable="canSlash"
      :auto-commit-branches="props.state.autoCommitBranches"
      :load-auto-commit="chatApi.requestAutoCommitList"
      :run-query="runMagicQuery"
      :insert-text="insertMagicQuery"
      @close="closeMagicQuery"
    />
    <AttachmentManager
      :open="managerOpen"
      :files="files"
      @close="closeManager"
      @remove="removeFile"
      @remove-all="removeAllFiles"
    />
  </div>
</template>

<style scoped>
/* The shell root IS the composer box: it carries the drag target, the drop
   target, and the height contract. */
.chat-input {
  display: flex;
  flex-direction: column;
  /* NO horizontal padding (full-bleed, so the drag handle spans the whole
     width) — each visual child owns its own x-margin via --composer-gutter.
     The BOTTOM inset belongs to the shell alone: whatever the last child is
     (textarea, notice, or attachment bar) it sets no bottom margin, so the
     visual bottom margin stays exactly ~8px and never stacks. (8px = the
     original 5px + 3px of extra breathing room.) */
  padding: 0 0 8px;
  background: var(--bg-input);
  border-top: 1px solid var(--border-color);
  flex-shrink: 0;
  transition: background 0.15s;
  position: relative;
}
.chat-input.drag-over {
  background: color-mix(in srgb, var(--accent) 8%, var(--bg-input));
}
/* ── Layout variables ──
   The composer's HEIGHT is not a CSS variable any more: ChatInput owns it as
   `composerHeight` and passes it to <ComposerBox> as the `height` prop, which
   clamps it once in TypeScript and binds it inline as `--band-h` on the row.
   Only the static insets live here. */
.chat-input {
  --composer-gutter: 8px;
  --toolbar-w: 98px;
  --toolbar-inset: 2px;
}

/* ── State-machine stage tag row (diagnostic, detailed-logs only) ──
   A full-width chip strip above the composer. Amber accent when the stage is
   the IDLE vacuum state (the smoking-gun for the isWaiting desync). */
.stage-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  /* Aligned to the composer box's x-gutter (same variable the textarea, notice
     bar and attachment bar use), so the chip strip sits flush with the input
     box edges instead of hanging wider by the gutter. */
  padding: 6px var(--composer-gutter);
  border-radius: 6px;
  font-size: 11px;
  line-height: 1.4;
  user-select: text;
}
.stage-row--vacuum {
  background: color-mix(in srgb, #f59e0b 10%, transparent);
  border: 1px solid color-mix(in srgb, #f59e0b 35%, transparent);
}
.stage-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--bg-input-field);
  color: var(--text-muted);
  border: 1px solid var(--border-color);
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}
/* Fixed-width value chips: anti-jitter. min-width (NOT width) + a ch budget
   that INCLUDES the 18px border-box chrome (2×8px padding + 2×1px border):
   the widest realistic value (steerBuffer=99=14ch, review=99=9ch) fills the
   pill exactly; narrower values stay centered.
   min-width over width: an underestimated budget makes the chip grow ~1ch
   (harmless reflow) instead of spilling glyphs past the pill. Keep the 18px
   in sync with .stage-chip's horizontal padding (2×8px) + border (2×1px). */
.stage-chip--steer {
  min-width: calc(14ch + 18px);
  justify-content: center;
}
.stage-chip--review {
  min-width: calc(9ch + 18px);
  justify-content: center;
}
/* The FIRST (stage/phase) chip carries the unified uppercase vocabulary
   PROMPT / RUNNING / AWAIT / PARSING / QCARD / IDLE / OFFLINE — the widest
   label is 7ch. Same recipe as above: min-width = 7ch content budget + 18px
   border-box chrome, so the pill's width is CONSTANT across label flips (no
   reflow as the phase changes) while always containing its text. */
.stage-chip--phase {
  min-width: calc(7ch + 18px);
  justify-content: center;
}
.stage-chip--warn {
  background: color-mix(in srgb, #f59e0b 18%, var(--bg-input-field));
  color: #f59e0b;
  border-color: color-mix(in srgb, #f59e0b 50%, transparent);
  font-weight: 600;
}
.stage-chip--msg {
  color: var(--text-primary);
  border-style: dashed;
}
/* Horizontal resize handle at the top edge of the composer. A thin bar with a
   wider transparent hit area; row-resize cursor. Highlights on hover/active.

   touch-action:none is REQUIRED for stable touch dragging: without it the
   browser interprets the first pointermove as a pan/scroll gesture and fires
   pointercancel (or lets the page scroll), which severs setPointerCapture
   mid-drag — the "can't drag reliably on touchscreen" bug. */
.input-resize-handle {
  /* The composer's top edge: the first row of the shell's flex column, above
     <ComposerBox>. It spans the full width (the shell carries no horizontal
     padding). 3px of transparent padding straddles the box's top border so the
     grip is reachable from just outside; 2px of visible bar marks the edge.
     It is NOT a grid item: as one it silently filled a row of the box's grid
     template and shifted every following row by one, which made the visible
     edge disagree with `--band-h`. */
  flex: 0 0 auto;
  /* The visible bar is the shell's OWN top rule — see .chat-input above. One
     rule for the top edge; a painted bar here draws a SECOND line under the
     question strip (a seam inside the composer), and the -3px pull makes it
     dip below the strip's rounded corner. The transparent padding is the drag
     target only. */
  position: relative;
  height: 2px;
  margin: -3px 0 0;
  padding: 3px 0;
  cursor: row-resize;
  background: transparent;
  z-index: 5;
  touch-action: none;
  -webkit-touch-callout: none;
  user-select: none;
}
.input-resize-handle:hover,
.input-resize-handle:active {
  /* The handle only signals grab-ability (the row-resize cursor); painting it
     on hover re-creates the seam under the question strip. */
  cursor: row-resize;
}
/* Transient toast shown when the user clicks the lightning bolt while
   already in auto mode. Floats above the composer, auto-clears in 2.5s. */
.auto-toast {
  position: absolute;
  bottom: calc(100% + 6px);
  right: 12px;
  background: color-mix(in srgb, #f59e0b 16%, var(--bg-input));
  color: #b45309;
  border: 1px solid color-mix(in srgb, #f59e0b 40%, transparent);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  white-space: nowrap;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
  z-index: 6;
  pointer-events: none;
}
.auto-toast-enter-active,
.auto-toast-leave-active {
  transition:
    opacity 0.2s,
    transform 0.2s;
}
.auto-toast-enter-from,
.auto-toast-leave-to {
  opacity: 0;
  transform: translateY(4px);
}
.file-input-hidden {
  display: none;
}
</style>
