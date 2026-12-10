<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from 'vue';
import MarkdownIt from 'markdown-it';
import type { ChatMessage } from '../types';
import { highlightCode, highlightBash } from '../highlight';
import { backslashPolicy } from '../backslash-policy';
import { PLAN_SCOPE_LOG_LABEL } from '../plan-scope';
import PlanScopeCard from './PlanScopeCard.vue';
import { bodyWithoutEndKeyword, closingEndKeyword } from '../submitted-text';

const props = defineProps<{
  message: ChatMessage;
  /** Quote-into-input callback. When the user clicks the 引用 (quote) button
   *  on a result bubble, the content is converted to a markdown blockquote
   *  and passed to this callback so the parent can append it to the chat
   *  input box. Optional — only the toolbar's quote button uses it. */
  onQuote?: (quotedText: string) => void;
}>();

// User messages align right (WeChat self-bubble style); everything else left.
const isUser = computed(() => props.message.type === 'user');

/**
 * Tooltip for the end-keyword capsule. The keyword is a DECLARATION about the
 * reply ("more work is still coming"), so the pill explains itself instead of
 * leaving the reader to decode machinery syntax.
 */
const END_KEYWORD_HINT = '结束标记：该回合尚未完成，mycc 会继续推进这一任务';

const emit = defineEmits<{ (e: 'jump-prev-await'): void }>();

// AWAIT lifecycle note: brief('info', 'await', …) from src/loop/states/await.ts.
// Rendered as one grey line instead of a bubble — it explains what the agent is
// doing, it is not content. 'waiting for an event' opens a wait (red dot, and
// the only one carrying the ↑ prev jump); 'waking up' reports the event that
// ended it (green dot + time). data-await-hint is ChatLog's scan marker.
type AwaitKind = 'await' | 'wake' | 'other';
function awaitKindOf(content: string): AwaitKind {
  if (content.includes('waking up')) return 'wake';
  if (content.includes('waiting for an event')) return 'await';
  return 'other';
}

const isAwaitHint = computed(() => props.message.label === 'await');
const awaitKind = computed<AwaitKind>(() => awaitKindOf(props.message.content ?? ''));
const showPrevJump = computed(() => awaitKind.value === 'await');
const awaitWakeTime = computed(() => {
  if (awaitKind.value !== 'wake' || !props.message.timestamp) return '';
  return new Date(props.message.timestamp).toLocaleTimeString('en-GB', { hour12: false });
});

// Bash tool's pre-execution info log: brief('info', 'bash', command, intent)
// produces a LogEntry with type:'log', label:'bash', content:<command>,
// detail:<intent-lang>. The command is a raw shell string, NOT markdown —
// rendering it through markdown-it would mangle flags (e.g. -rf becoming a
// list item, --porcelain becoming an em-dash).
//
// Bash-style command cards: the bash tool's pre-execution info log
// (label:'bash') AND the bg_create tool's pre-execution info log
// (label:'bg_create') both carry a raw shell command as `content` and an
// intent-lang string as `detail`. Both render as a syntax-highlighted
// terminal block with a dollar prompt prefix (see bashHtml / highlightBash),
// but each keeps its own label as the card title via the `header` computed
// (e.g. "[HH:MM:SS] [bg_create]" vs "[HH:MM:SS] [bash]"). Warn/error bash
// logs (rejections) carry these labels too but have type:'warn'/'error' —
// they keep their existing styling and are NOT treated as command cards.
const BASH_COMMAND_LABELS = new Set(['bash', 'bg_create']);
const isBashCommand = computed(
  () => props.message.type === 'log' && !!props.message.label && BASH_COMMAND_LABELS.has(props.message.label)
);

// Todo tool logs (todo_create / todo_update / todo_pinning) carry the full
// printTodoList() snapshot as `content`. The list is "extracted" from these
// bubbles and shown in the floating TodoCard (App.vue) instead, so the
// inline bubble hides the list body entirely. Only the header
// ([HH:MM:SS] [label]) and the `detail` summary (e.g. "Created #1: Name")
// above render — all three todo tools always pass a detail string.
const TODO_LABELS = new Set(['todo_create', 'todo_update', 'todo_pinning']);
const isTodoCard = computed(
  () => props.message.type === 'log' && !!props.message.label && TODO_LABELS.has(props.message.label)
);

// PLAN-mode scope reflection (src/loop/plan-scope.ts), emitted by the hook
// stage as brief('info', 'plan-scope', formatPlanScopeForDisplay(note)).
// Its content is formatted for a TERMINAL — an ASCII rule line plus four
// padEnd()-aligned label columns — which markdown-it mangles (the rule turns
// into an <hr>, the alignment collapses). It is therefore rendered by the
// dedicated PlanScopeCard instead of the generic labeled-log markdown path.
// The label is the backend contract; matched exactly so no other log whose
// label merely contains "plan-scope" is hijacked.
const isPlanScope = computed(() => props.message.type === 'log' && props.message.label === PLAN_SCOPE_LOG_LABEL);

// Render markdown for conversational content (user + assistant result) and
// for labeled `log` messages (brief() structured status — e.g. the crossroad
// alternatives list). Unlabeled `log`/error/warn stay plain-text monospace —
// they are raw tool results where markdown interpretation would be noise.
// The labeled/unlabeled split mirrors the visibility rule in main.ts
// (isMessageVisible): a label marks a message as intentional structured
// status rather than raw stdout.
// EXCEPTION: a bash command log (label:'bash', type:'log') renders the
// command as a monospace terminal block — never markdown.
const renderMarkdown = computed(
  () =>
    !isBashCommand.value &&
    !isPlanScope.value &&
    (props.message.type === 'user' ||
      props.message.type === 'result' ||
      (props.message.type === 'log' && !!props.message.label))
);

// markdown-it with html disabled (default) — raw HTML in LLM output is
// escaped, preventing XSS. linkify auto-links bare URLs; breaks converts
// single \n to <br> for chat-style line wrapping. The `highlight` option
// delegates fenced code blocks to Shiki (see highlight.ts), which returns a
// dual-theme `<pre>` (light + dark via CSS variables) so a single render
// switches colors with the WebUI theme toggle. main.ts awaits the Shiki
// highlighter init before mounting, so this sync callback is safe at render
// time. Unknown languages fall back to an escaped plain block.
const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  highlight(code, lang): string {
    return highlightCode(code, lang);
  }
});

// Second instance for PATH-BEARING tool messages only (see backslash-policy.ts).
// markdown-it has no `escape` option; the native switch is the inline ruler.
// Disabling the `escape` rule makes a backslash literal, so a quoted Windows
// path survives (C:\x\.mycc no longer collapses to C:\x.mycc). Prose bubbles
// keep `md` above, so authored markdown escapes are unaffected. Code fences
// and spans are untouched in both instances.
const mdVerbatim = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  highlight(code, lang): string {
    return highlightCode(code, lang);
  }
});
mdVerbatim.inline.ruler.disable('escape');

// Custom image rule: render markdown images as clickable thumbnails that
// open the dedicated ImageViewer popup (mounted in App.vue) instead of
// flowing at natural size (which overflows the chat bubble for large
// diagrams). The rendered <img> carries a data-zoomable marker; a delegated
// click handler (bound in onMounted on the markdown-body element) reads the
// src and dispatches a window `open-image-viewer` CustomEvent. CSS
// (.markdown-body img) constrains the image to the bubble width. A title
// hint ("点击放大") makes the affordance discoverable on hover.
md.renderer.rules.image = (tokens, idx): string => {
  const token = tokens[idx];
  // attrGet returns string | number | null — coerce to string so a numeric
  // attribute value (typed, rare) doesn't break esc()'s .replace().
  const src = String(token.attrGet('src') ?? '');
  const alt = token.content || '';
  const title = String(token.attrGet('title') ?? '点击放大');
  // Escape attribute values to prevent quote-breakout from the markdown
  // source (markdown-it with html:false already escapes alt text, but the
  // src/title come from raw attributes — escape them defensively).
  const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<img src="${esc(src)}" alt="${esc(alt)}" title="${esc(title)}" data-zoomable="true" draggable="false" />`;
};

// Custom table wrapper: markdown-it emits a bare <table>. On a narrow chat
// bubble the table is force-compressed to the bubble width with no scroll,
// which shatters cell content mid-character ("Cha/nge", "col/lec/t.ts").
// Wrap each table in a horizontally-scrollable .md-table-wrap container so
// the table keeps a usable min width and overflows with a scrollbar instead
// of crushing columns. The default table_open/table_close rules are
// undefined (markdown-it falls back to renderToken), so we capture that
// fallback and prepend/append our wrapper div around it.
const defaultTableOpen =
  md.renderer.rules.table_open || ((tokens, idx, opts, _env, self) => self.renderToken(tokens, idx, opts));
const defaultTableClose =
  md.renderer.rules.table_close || ((tokens, idx, opts, _env, self) => self.renderToken(tokens, idx, opts));
md.renderer.rules.table_open = (tokens, idx, opts, env, self): string =>
  `<div class="md-table-wrap">\n${defaultTableOpen(tokens, idx, opts, env, self)}`;
md.renderer.rules.table_close = (tokens, idx, opts, env, self): string =>
  `${defaultTableClose(tokens, idx, opts, env, self)}\n</div>`;

/**
 * The end keyword this row DRAWS as a capsule, or null.
 *
 * Display-only: the row carries the model's text verbatim (no wire field), and
 * the renderer decides here that a row ENDING with a registered keyword is a
 * declaration about the reply rather than prose inside it. AGENT text only —
 * the capsule says "this turn will continue", which is meaningless on a user
 * bubble and false on a bash command, todo card or plan-scope block.
 */
const endKeyword = computed(() =>
  isUser.value || isBashCommand.value || isTodoCard.value || isPlanScope.value
    ? null
    : closingEndKeyword(props.message.content ?? '')
);

/**
 * The text the bubble DRAWS: the content minus its ONE closing declaration when
 * the capsule is drawn, so the token appears exactly once (in the pill, not also
 * in the prose). Every other row renders its content verbatim — a keyword quoted
 * mid-prose, or one inside a bash command or a user message, stays as written.
 */
const displayText = computed(() =>
  endKeyword.value ? bodyWithoutEndKeyword(props.message.content ?? '') : (props.message.content ?? '')
);

const rendered = computed(() => {
  if (!renderMarkdown.value) return '';
  // Per-message policy (backslash-policy.ts): tool messages that quote paths
  // render with backslashes verbatim; agent prose keeps markdown escapes.
  const renderer = backslashPolicy(props.message) === 'verbatim' ? mdVerbatim : md;
  return renderer.render(displayText.value);
});

// Ref to the markdown-body element so the delegated click handler can bind
// to it. Event delegation (one listener on the container, check the target's
// closest('[data-zoomable]')) is cheaper + simpler than binding per-image,
// and it survives v-html re-renders without re-binding.
const markdownBodyEl = ref<HTMLElement | null>(null);

// Delegated click handler: when an image marked data-zoomable is clicked,
// dispatch a window `open-image-viewer` CustomEvent carrying the src + alt.
// The ImageViewer component (mounted once in App.vue) listens for this event
// and opens the full-screen popup. This keeps MessageItem decoupled from
// the viewer — no prop drilling through App → ChatLog → MessageItem.
function onMarkdownClick(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  if (!(target instanceof HTMLImageElement)) return;
  if (!target.hasAttribute('data-zoomable')) return;
  e.preventDefault();
  e.stopPropagation();
  window.dispatchEvent(
    new CustomEvent('open-image-viewer', {
      detail: { src: target.currentSrc || target.src, alt: target.alt }
    })
  );
}

onMounted(() => {
  markdownBodyEl.value?.addEventListener('click', onMarkdownClick);
});

onBeforeUnmount(() => {
  markdownBodyEl.value?.removeEventListener('click', onMarkdownClick);
});

// Bash command card: highlight the raw shell command with Shiki (lang
// 'bash') and prepend the `$` prompt span outside the tokenized code. The
// highlighter outputs a dual-theme `<pre><code>` (light/dark via CSS vars),
// so this single render switches colors with the WebUI theme toggle. See
// highlight.ts for the async-init / sync-use design.
const bashHtml = computed(() => (isBashCommand.value ? highlightBash(props.message.content) : ''));

// Pre-wrap preserves tool output formatting (newlines, indentation).
// Monospace for log/result/error so code/output reads cleanly.
// EXCEPTION: a labeled `log` (brief structured status, e.g. crossroad) is
// rendered as markdown (see renderMarkdown) — it needs normal font + no
// pre-wrap, otherwise markdown's <p>/<ul>/<h3> would be forced monospace and
// distorted by white-space:pre-wrap. Unlabeled `log` is raw tool stdout →
// keep monospace + pre-wrap.
const isMonospace = computed(() => {
  if (isPlanScope.value) return false;
  if (props.message.type === 'log' && props.message.label) return false;
  return props.message.type === 'log' || props.message.type === 'error' || props.message.type === 'warn';
});

// Terminal-style [HH:MM:SS] [label] header — shown for non-user messages
// that carry a label (assistant/brief/question/bash/...). Mirrors the
// terminal brief() header so the Web UI reads like the terminal log.
const header = computed(() => {
  if (isUser.value) return '';
  const label = props.message.label;
  if (!label) return '';
  const ts = props.message.timestamp
    ? new Date(props.message.timestamp).toLocaleTimeString('en-GB', { hour12: false })
    : '';
  return ts ? `[${ts}] [${label}]` : `[${label}]`;
});

// ── Action toolbar (download / copy / quote) ──
//
// Only agent markdown replies (type:'result') get the toolbar. User messages
// and every other message type (log/warn/error/system/prompt) never show it.
// The toolbar lives INSIDE the result bubble, below the markdown body,
// separated by a hairline divider, right-aligned. It is always visible (no
// auto-hide) so the actions are discoverable without hovering.
const showToolbar = computed(() => props.message.type === 'result');

// Transient "已复制" feedback flag. Set true after a successful clipboard
// write, auto-reset after 1.5s so the button label swaps back. Using a ref
// (not part of the message object) keeps this UI-only state ephemeral and
// per-card — it never leaks into the persisted messageLog / transcript.
const copied = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

// Download the raw markdown source of the reply as a .md file. Uses a Blob
// + a transient <a download> element (the standard programmatic-download
// pattern). The filename embeds the message timestamp when available so
// repeated downloads from different bubbles don't collide.
function downloadMarkdown(): void {
  const content = props.message.content ?? '';
  const ts = props.message.timestamp
    ? new Date(props.message.timestamp).toISOString().replace(/[:.]/g, '-').slice(0, 19)
    : Date.now().toString();
  const filename = `reply-${ts}.md`;
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Revoke on the next tick so the download has a chance to start.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// Copy the raw markdown source to the system clipboard. Uses the async
// Clipboard API (navigator.clipboard.writeText), available in all modern
// browsers over http(s) + localhost. A 1.5s "已复制" label confirms success.
async function copyContent(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.message.content ?? '');
    copied.value = true;
    if (copyResetTimer) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copied.value = false;
    }, 1500);
  } catch {
    // Clipboard API can reject in non-secure contexts (plain http on a
    // remote host) or when permissions are denied. Fall back to a hidden
    // textarea + execCommand('copy') so the feature still works there.
    try {
      const ta = document.createElement('textarea');
      ta.value = props.message.content ?? '';
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      copied.value = true;
      if (copyResetTimer) clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        copied.value = false;
      }, 1500);
    } catch {
      /* clipboard unavailable — silently ignore; the button just no-ops */
    }
  }
}

// Quote the reply into the chat input box as a markdown blockquote.
// Each line of the source is prefixed with "> " so the whole reply becomes
// a single quote block when the user later sends it. A leading blank quote
// line + a trailing blank line leave a clean separation from any text the
// user types before/after. Invokes the onQuote prop callback; if no
// callback is wired, the button no-ops (graceful degradation).
function quoteContent(): void {
  if (!props.onQuote) return;
  const content = props.message.content ?? '';
  const quoted = content
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  // Blank quote line above + blank line below for readability.
  props.onQuote(`> \n${quoted}\n\n`);
}
</script>

<template>
  <div v-if="isAwaitHint" class="await-hint" data-await-hint>
    <span v-if="awaitKind !== 'other'" class="await-dot" :class="awaitKind" aria-hidden="true" />
    <span class="await-text">{{ message.content }}</span>
    <span v-if="awaitWakeTime" class="await-time">({{ awaitWakeTime }})</span><!--
      No whitespace between the time and the button on purpose: the row is an
      INLINE flow (see .await-hint), so a newline here would render as a space
      and detach PREV from the text it leads away from.
   --><button
      v-if="showPrevJump"
      class="await-prev"
      type="button"
      title="跳到上一条 AWAIT"
      aria-label="跳到上一条 AWAIT"
      @click="emit('jump-prev-await')"
    >
      <!-- A DRAWN chevron, sized and centred by layout rather than by character
           metrics. Character substitutions (⌃, ＾, ‸) all sit differently inside
           their em box and none of them reads as the intended "go up" chevron.
           An inline-flex row with `align-items: center` puts the icon's box
           centre on the label's box centre, which is the requested "same height
           as the text" — one rule, no pixel offsets. -->
      <svg
        class="await-prev-icon"
        viewBox="0 0 24 24"
        width="9"
        height="9"
        fill="none"
        stroke="currentColor"
        stroke-width="3"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <polyline points="6 15 12 9 18 15" />
      </svg>
      <span class="await-prev-label">PREV</span>
    </button>
  </div>
  <div v-else class="message-row" :class="{ 'is-user': isUser }">
    <div class="message-col">
      <div v-if="header" class="message-header">{{ header }}</div>
      <div
        class="bubble"
        :class="[message.type, { mono: isMonospace, 'bash-card': isBashCommand, 'plan-scope-bubble': isPlanScope }]"
      >
        <div v-if="message.detail" class="bubble-detail">{{ message.detail }}</div>
        <template v-if="isBashCommand">
          <!-- Bash command card: the shell command is syntax-highlighted
               with Shiki (lang 'bash') and the `$` prompt is prepended as a
               styled span outside the tokenized code. The intent-lang string
               is already shown above in the .bubble-detail outline box.
               v-html is safe here — highlightBash returns Shiki output
               (escaped tokens in colored spans), not raw user HTML. -->
          <!-- eslint-disable-next-line vue/no-v-html -->
          <div class="bash-command-html" v-html="bashHtml"></div>
        </template>
        <template v-else-if="isTodoCard">
          <!-- Todo tool log: the full todoList snapshot is "extracted" into
               the floating TodoCard, so the inline bubble hides the list
               body entirely. Only the header + detail summary above render. -->
        </template>
        <template v-else-if="isPlanScope">
          <!-- PLAN-mode scope reflection: a terminal-formatted block (ASCII
               rule + aligned label columns) that markdown mangles. Rendered
               as its own violet card with one row per check. -->
          <PlanScopeCard :content="message.content" />
        </template>
        <template v-else-if="renderMarkdown">
          <!-- eslint-disable-next-line vue/no-v-html -- markdown-it escapes raw HTML (html:false) -->
          <div ref="markdownBodyEl" class="markdown-body" v-html="rendered"></div>
        </template>
        <template v-else>
          {{ displayText }}
        </template>
        <!-- End-keyword capsule: the CLOSING `#requestContinuation` is a
             declaration about the reply, not prose inside it. The row carries the
             model's text verbatim (no wire field); this component detects the
             closing keyword at render time and draws it as a small pill so the
             reader sees "this turn will continue" without reading machinery
             syntax. A non-closing occurrence draws no pill and renders as
             ordinary text. `endKeyword` owns the AGENT-ONLY scope; the body above
             is `displayText`, which drops the token when this pill is drawn, so it
             is never printed twice. -->
        <div v-if="endKeyword" class="end-keyword-row">
          <span class="end-keyword-pill" :title="END_KEYWORD_HINT">#{{ endKeyword }}</span>
        </div>
        <!-- Action toolbar — only on agent markdown replies (type:'result').
             Lives inside the bubble, below the markdown body, right-aligned,
             separated by a hairline divider. Download the raw markdown,
             copy it to the clipboard (with "已复制" feedback), or quote it
             into the chat input as a markdown blockquote. -->
        <div v-if="showToolbar" class="bubble-toolbar">
          <button class="toolbar-btn" title="下载 Markdown 文件" @click="downloadMarkdown">
            <svg
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            <span>下载</span>
          </button>
          <button class="toolbar-btn" :title="copied ? '已复制' : '复制内容'" @click="copyContent">
            <svg
              v-if="!copied"
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
            <svg
              v-else
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <polyline points="20 6 9 17 4 12" />
            </svg>
            <span>{{ copied ? '已复制' : '复制' }}</span>
          </button>
          <button class="toolbar-btn" title="引用内容到输入框" @click="quoteContent">
            <svg
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path
                d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"
              />
              <path
                d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-1.25 5v1c0 1 0 1 1 1z"
              />
            </svg>
            <span>引用</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.await-hint {
  /* INLINE FLOW, not a flex row.
   *
   * The hint is one sentence with a ghost control trailing it, so the control
   * must be part of the SENTENCE. In a flex row the button is its own item: when
   * the text is long enough to wrap, the item goes to the next line by itself and
   * PREV ends up stranded on a line of its own, detached from the text it leads
   * away from. As an inline-level box the button simply follows the last word,
   * and if the line is full it wraps exactly like any other word.
   *
   * The row's own alignment is `baseline` on each child rather than
   * `align-items`: the dot is an inline-block that needs a nudge, while the
   * button's baseline is already the baseline of the word "PREV" (see
   * .await-prev). */
  display: block;
  padding: 2px 16px;
  margin: 1px 0;
  font-size: 12px;
  line-height: 1.5;
  font-style: italic;
  color: var(--text-muted);
  user-select: none;
  border-radius: 4px;
  /* Landing flash after a jump. A TRANSITION, not an @keyframes animation:
     a keyframes block in this SFC makes vue-tsc abort with an internal parse
     error, so the flash is expressed as a class toggled by ChatLog that these
     transitions ease back to rest. */
  transition:
    background-color 0.9s ease-out,
    color 0.9s ease-out;
}
/* Dot = state: red blocked on an external event, green woken. */
.await-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  /* One space of separation from the text, the same gap the flex row used. */
  margin-right: 6px;
  transform: translateY(-1px);
}
.await-dot.await {
  background: #e5484d;
}
.await-dot.wake {
  background: #30a46c;
}
.await-time {
  font-variant-numeric: tabular-nums;
  opacity: 0.8;
}
/* Inline text button, not a flex row.
 *
 * Two constraints meet here. The hint ROW must be inline flow, because in a flex
 * row this button is a separate item and a long message strands it on a line of
 * its own; inside the sentence it wraps like any other word instead. And the
 * button must be ONE control, so its icon and label are an inline-flex box.
 *
 * Baseline: an inline-level box seats itself on the line's baseline by its LAST
 * line box. For the inline-flex control that is the word "PREV", which is what
 * makes it read as part of the sentence rather than floating beside it. The
 * chevron is a flex item inside that box, so it inherits the same centre.
 *
 * Sizing is the text's own: font-size and line-height inherit from the hint, and
 * the only padding is horizontal breathing room for the hover wash. */
.await-prev {
  /* Inline-flex so the icon and the word are laid out as one control, and its
     CENTRE is shared: `align-items: center` puts the 9px chevron's box centre on
     the 10px label's box centre. That is the "same height as the text" the
     control needs, and it is one rule instead of per-element offsets.
     `align-self: baseline` would drag the row back to the old replaced-element
     problem; `center` here is about the button's OWN children, while the button
     still participates in the hint line as a normal inline-level box. */
  display: inline-flex;
  align-items: center;
  /* The row now lays this button out in INLINE flow with the message text, so
     the box's own baseline is what seats PREV on the text's baseline. For an
     inline-flex box that baseline is the baseline of its first-line content —
     the word "PREV" — which is exactly the alignment the hint needs. */
  vertical-align: baseline;
  gap: 2px;
  margin: 0;
  /* Horizontal breathing room for the hover wash, and VERTICAL height so the
     control reads as a button rather than as 10px of type. The hint's font is
     12px/1.5 (18px line box); with a 10px label and 1px line-height the button
     is only ~10px tall, which is why it looked thin. 3px of block padding lifts
     it to ~16px — still inside the 18px line box, so it grows in height without
     adding line height or pushing the message text apart. */
  padding: 3px 5px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  font: inherit;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  /* Upright: the hint line is italic, and a slanted all-caps label reads as a
     rendering fault rather than emphasis. */
  font-style: normal;
  line-height: 1;
  color: var(--text-muted);
  opacity: 0.7;
  cursor: pointer;
  white-space: nowrap;
  transition:
    opacity 0.15s ease,
    background-color 0.15s ease,
    color 0.15s ease;
}
/* Drawn chevron: the SVG scales with the label's font size (em units), so the
   icon stays proportionate if the hint's typography ever changes. */
.await-prev-icon {
  flex: 0 0 auto;
  width: 0.9em;
  height: 0.9em;
  display: block;
}
.await-prev-label {
  line-height: 1;
}
.await-prev:hover,
.await-prev:focus-visible {
  opacity: 1;
  color: var(--text-secondary);
  background-color: rgba(127, 127, 127, 0.18);
  outline: none;
}
/* The landing state ChatLog applies for ~1s: the line briefly gains a wash and
   a darker hue, then eases back via the transition above. */
.await-hint--landed {
  color: var(--text-secondary);
  background-color: rgba(127, 127, 127, 0.16);
}
.message-row {
  display: flex;
  padding: 4px 16px;
  margin: 2px 0;
}
/* User rows right-align the whole bubble column (WeChat self-bubble style).
   This row-level justify-content is what actually pushes the column to the
   right edge; the .is-user .message-col align-items below only aligns the
   column's own children. Must NOT be dropped when adding assistant clearance
   rules — without it user bubbles collapse to the left. */
.message-row.is-user {
  justify-content: flex-end;
}
/* Assistant (left-aligned) rows reserve the card's footprint on the right so
   their bubbles never slide under the floating TeammateCard. EVERY non-user
   row is left-aligned (assistant, tool results, system notes, hook/steering
   rows, and any future left-aligned type) and must clear the card — hence
   :not(.is-user) rather than a list of specific row classes. The two
   variables are published on .middle-section (App.vue) and inherited:
   --team-card-clearance = card footprint (right offset + card width),
   --team-card-gap = breathing room. Both are 0 when the card is hidden, so
   this is a no-op then. User rows (.is-user) are excluded — they stay flush
   to the right edge. */
.message-row:not(.is-user) {
  padding-right: calc(var(--team-card-gap, 16px) + var(--team-card-clearance, 0px));
}
/* Assistant column width cap. Base cap is the aesthetic 80% (also used by
   user rows). For ASSISTANT rows the cap is --team-assistant-max, published
   on .middle-section (App.vue) and INHERITED down: 80% normally, 100% when
   the team card is visible (has-team-card) and clearance is reserved. Lifting
   the cap only while clearance > 0 lets assistant bubbles use the full
   reserved content box — on a 390px phone the 80% cap limited them to 182px
   and left a dead band even though the gutter already keeps them clear of
   the card. User rows are untouched (the base 80% rule below governs them);
   their flush-right alignment is set on .is-user. Using an inherited custom
   property (not the ancestor .has-team-card selector) keeps this scoped
   stylesheet decoupled from App.vue's markup. */
.message-col {
  max-width: 80%;
  display: flex;
  flex-direction: column;
}
.message-row:not(.is-user) .message-col {
  max-width: var(--team-assistant-max, 80%);
}
.message-row.is-user .message-col {
  align-items: flex-end;
}
.message-header {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 11px;
  color: var(--md-header-text);
  padding: 0 4px 2px;
  user-select: none;
}
.bubble {
  max-width: 100%;
  padding: 10px 14px;
  border-radius: 8px;
  font-size: 14px;
  line-height: 1.5;
  word-break: break-word;
}
.bubble.mono {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 13px;
  white-space: pre-wrap;
}
.bubble.user {
  background: var(--bubble-user-bg);
  color: var(--bubble-user-text);
}
.bubble.result {
  background: var(--bubble-result-bg);
  color: var(--bubble-result-text);
  border: 1px solid var(--bubble-result-border);
  box-shadow: var(--bubble-result-shadow);
}
.bubble.log,
.bubble.system {
  background: var(--bubble-log-bg);
  color: var(--bubble-log-text);
  border: 1px solid var(--bubble-log-border);
}
.bubble.warn {
  background: var(--bubble-warn-bg);
  color: var(--bubble-warn-text);
  border: 1px solid var(--bubble-warn-border);
}
.bubble.error {
  background: var(--bubble-error-bg);
  color: var(--bubble-error-text);
  border: 1px solid var(--bubble-error-border);
}
.bubble.prompt {
  background: var(--bubble-prompt-bg);
  color: var(--bubble-prompt-text);
  border: 1px solid var(--bubble-prompt-border);
  font-style: italic;
}

/* Tool intent box — outlined summary of what the tool was asked to do.
   Shown above the raw command/output, bordered and slightly inset so it
   stands out from the surrounding monospace content. */
.bubble-detail {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 13px;
  color: var(--text-primary);
  background: var(--md-code-bg);
  border: 1px dashed var(--border-input);
  border-radius: 5px;
  padding: 6px 10px;
  margin-bottom: 8px;
  white-space: normal;
  word-break: break-word;
  line-height: 1.4;
}

/* Bash command card — the bash tool's pre-execution info log
   (label:'bash', type:'log') is recognized and rendered as a reinforced
   card: the shell command is Shiki-highlighted (lang 'bash') in a monospace
   terminal block with a dollar prompt prefix, distinct from a plain log
   bubble. The intent-lang string renders above it in the .bubble-detail
   outline box (unchanged). The bubble itself stays sans-serif so the dashed
   intent box keeps its normal font; only the command block is monospace. */
.bubble.bash-card {
  background: var(--md-pre-bg);
  border: 1px solid var(--bubble-result-border);
}
/* Plan-scope reflection: the card owns its own violet panel, so the
   surrounding log bubble becomes a transparent frame (the card is inset by
   10px 14px, so a same-colour bubble would otherwise double the padding and
   show a grey band around it). */
.bubble.plan-scope-bubble {
  background: transparent;
  border: none;
  padding: 2px 0;
}
.bash-command-html {
  margin: 0;
}
.bash-command-html :deep(pre) {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-primary);
  margin: 0;
  padding: 0;
  background: transparent;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
}
.bash-command-html :deep(code) {
  font-family: inherit;
  background: none;
  padding: 0;
}
.bash-prompt {
  color: var(--accent);
  margin-right: 8px;
  user-select: none;
  font-weight: 600;
}

.markdown-body :deep(p) {
  margin: 0 0 8px;
}
.markdown-body :deep(p:last-child) {
  margin-bottom: 0;
}
.markdown-body :deep(h1),
.markdown-body :deep(h2),
.markdown-body :deep(h3),
.markdown-body :deep(h4) {
  margin: 12px 0 6px;
  font-weight: 600;
  line-height: 1.3;
}
.markdown-body :deep(h1) {
  font-size: 1.3em;
}
.markdown-body :deep(h2) {
  font-size: 1.2em;
}
.markdown-body :deep(h3) {
  font-size: 1.1em;
}
.markdown-body :deep(ul),
.markdown-body :deep(ol) {
  margin: 4px 0 8px;
  padding-left: 22px;
}
.markdown-body :deep(li) {
  margin: 2px 0;
}
.markdown-body :deep(code) {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 13px;
  background: var(--md-code-bg);
  padding: 1px 5px;
  border-radius: 4px;
}
/* Shiki-highlighted fenced code blocks. Shiki emits a `<pre class="shiki">`
   with inline-styled `<span>` tokens. In dual-theme mode (defaultColor:false)
   each token uses CSS variables --shiki-light / --shiki-dark, so we map them
   to the active WebUI theme: light vars under :root, dark vars under
   :root.dark. The pre background is overridden with the WebUI's own
   --md-pre-bg so code blocks blend with the bubble instead of using
   Shiki's theme background (which would clash with the chat surface). */
.markdown-body :deep(pre.shiki),
.markdown-body :deep(pre.shiki-fallback) {
  margin: 8px 0;
  padding: 10px 12px;
  background: var(--md-pre-bg) !important;
  border-radius: 6px;
  overflow-x: auto;
}
.markdown-body :deep(pre.shiki code),
.markdown-body :deep(pre.shiki-fallback code) {
  background: none;
  padding: 0;
  font-size: 13px;
  line-height: 1.5;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  counter-reset: none;
}
/* Unstyled (non-Shiki) pre fallback — keep the original look for any pre
   that Shiki did not produce (e.g. legacy renders before highlighter init). */
.markdown-body :deep(pre:not(.shiki):not(.shiki-fallback)) {
  margin: 8px 0;
  padding: 10px 12px;
  background: var(--md-pre-bg);
  border-radius: 6px;
  overflow-x: auto;
}
.markdown-body :deep(pre:not(.shiki):not(.shiki-fallback) code) {
  background: none;
  padding: 0;
  font-size: 13px;
  line-height: 1.5;
}
.markdown-body :deep(blockquote) {
  margin: 8px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--md-blockquote-border);
  color: var(--md-blockquote-text);
}
.markdown-body :deep(a) {
  color: var(--md-link);
  text-decoration: none;
}
.markdown-body :deep(a:hover) {
  text-decoration: underline;
}
/* ── Markdown tables ──
   On a narrow chat bubble a bare <table> is force-compressed to the bubble
   width with no scroll, which shatters cell content mid-character. The
   table_open/table_close renderer rules wrap each table in a
   .md-table-wrap div that scrolls horizontally, so the table keeps a usable
   min width (columns don't crush below ~4em) and overflows with a scrollbar
   instead. Inside cells, word-break:break-word lets long tokens wrap at
   boundaries while very-long unbreakable strings still wrap. The header row
   gets a subtle tint + bottom border to read as a header; zebra-striping
   the body rows aids scanning across wide tables. */
.markdown-body :deep(.md-table-wrap) {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  margin: 8px 0;
  max-width: 100%;
}
.markdown-body :deep(table) {
  border-collapse: collapse;
  font-size: 13px;
  /* Keep columns usable on narrow screens: never crush below this, let the
     wrapper scroll instead. margin:0 because the wrapper owns the spacing. */
  min-width: max-content;
  width: 100%;
  margin: 0;
}
.markdown-body :deep(th),
.markdown-body :deep(td) {
  border: 1px solid var(--md-table-border);
  padding: 6px 10px;
  /* Wrap long content within a cell at word boundaries; only break a token
     itself if it's unbreakably long, so identifiers stay readable. */
  word-break: break-word;
  overflow-wrap: anywhere;
  vertical-align: top;
  /* Don't let a single cell steal all the width; let columns share space. */
  max-width: 60ch;
}
.markdown-body :deep(th) {
  font-weight: 600;
  background: var(--md-code-bg);
  text-align: left;
  white-space: nowrap;
}
.markdown-body :deep(td) {
  /* Body cells wrap (unlike headers); give each a sane minimum so a short
     label column doesn't collapse to a couple of characters. */
  min-width: 4em;
}
.markdown-body :deep(tr:nth-child(even) td) {
  background: color-mix(in srgb, var(--md-code-bg) 35%, transparent);
}
.markdown-body :deep(hr) {
  border: none;
  border-top: 1px solid var(--md-hr);
  margin: 10px 0;
}

/* ── Inline images (markdown ![..](..)) ──
   Constrained to the bubble width so large diagrams don't overflow the chat
   bubble. The markdown-it image rule (above) marks them data-zoomable; a
   delegated click handler opens the ImageViewer popup. The thumbnail keeps
   aspect ratio (height:auto) and gets a subtle rounded border + hover tint
   so the click affordance is visible. */
.markdown-body :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
  border: 1px solid var(--md-table-border);
  cursor: zoom-in;
  display: block;
  margin: 8px 0;
  transition:
    filter 0.15s,
    border-color 0.15s;
}
.markdown-body :deep(img:hover) {
  filter: brightness(1.06);
  border-color: color-mix(in srgb, var(--accent) 50%, var(--md-table-border));
}

/* ── Shiki dual-theme CSS variable mapping ──
   Shiki's multi-theme mode (defaultColor:false) emits the base text color as
   inline `--shiki-light` / `--shiki-dark` on the `<pre>` element, and per-
   token colors as the same variables on each `<span>`. We resolve them to
   the active WebUI theme so a single highlighted render switches colors when
   the user toggles light/dark — no re-highlighting needed.

   The LIGHT rules live here (scoped, applied by default). The DARK rules
   (`:root.dark ...`) live in style.css as GLOBAL rules — Vue's `:deep()`
   cannot combine with a leading `:global()` ancestor (it strips the
   `:deep()` target, leaving a bare `:root.dark { color }` that colors the
   <html> instead of the spans). Global rules in style.css avoid that
   scoping bug entirely. */
.markdown-body :deep(pre.shiki),
.bash-command-html :deep(pre.shiki) {
  color: var(--shiki-light, var(--text-primary));
}
.markdown-body :deep(pre.shiki span),
.bash-command-html :deep(pre.shiki span) {
  color: var(--shiki-light, inherit);
}

/* ── Action toolbar (download / copy / quote) ──
   Lives INSIDE the result bubble, below the markdown body. A hairline
   divider sits above it; the button row is right-aligned. Buttons are
   subtle text+icon chips — no strong background, just a hover tint — so
   they read as a quiet utility row rather than competing with the reply.
   Both light and dark themes are covered by using CSS variable tokens. */
.bubble-toolbar {
  display: flex;
  justify-content: flex-end;
  gap: 4px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--md-hr);
}
.toolbar-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  font-family: inherit;
  line-height: 1;
  color: var(--text-muted);
  cursor: pointer;
  transition:
    color 0.15s,
    background 0.15s,
    border-color 0.15s;
  user-select: none;
}
.toolbar-btn svg {
  flex-shrink: 0;
}
.toolbar-btn:hover {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  border-color: color-mix(in srgb, var(--accent) 30%, transparent);
}
.toolbar-btn:active {
  background: color-mix(in srgb, var(--accent) 20%, transparent);
}
/* End-keyword capsule — the CLOSING `#requestContinuation` drawn as a small
   pill under the reply body. It states a fact about the turn (the reply is a
   "not finished" declaration), so it is styled like the other status chips:
   muted tint, rounded, no shadow. A block of its own (the body above it already
   dropped the token), so the tag never shares a line with prose it contradicts. */
.end-keyword-row {
  margin-top: 8px;
  line-height: 1.2;
}
.end-keyword-pill {
  display: inline-block;
  /* A registered keyword is one unbreakable token in a monospace face: without
     a cap it overflows a narrow bubble instead of shrinking. The cap keeps it
     inside the bubble and lets a long name break if it ever has to. */
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 11px;
  cursor: default;
  user-select: text;
}
</style>
