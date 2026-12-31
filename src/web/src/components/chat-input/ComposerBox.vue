<script setup lang="ts">
/**
 * ComposerBox.vue — textarea + floating icon strip + send button.
 *
 * This component is a PASS-THROUGH: its root is `display: contents`, so its
 * three children are laid out by the SHELL root's grid (ChatInput.vue carries
 * `.composer-box`, the `--composer-*` variables and the height authority).
 * That is what keeps manual resize trivial: the drag handle is a sibling inside
 * the shell root, so it reaches the box with `currentTarget.parentElement`
 * instead of a template `ref` (which on a child component yields the component
 * instance, not an Element — the reason drags were no-ops after the split).
 *
 * Layout the shell provides:
 *   row 1  stage strip (verbose only)
 *   row 2  [ textarea (col 1) + floating strip (col 1, bottom-right) | 发送 (col 2) ]
 *   row 3  warning / upload error
 *   row 4  attachment bar (always one line)
 *
 * The textarea is NEVER disabled — not on disconnect, not on a pending card,
 * not on the steering-review card. Keeping it always enabled means it never
 * loses focus during the send→running gap or while a card is pending (the
 * browser only moves focus off a focused element when it becomes disabled).
 * The shell's warning banner explains when typed text will not be submitted,
 * and the 发送 button's :disabled is the single gatekeeper.
 *
 * Capability props only — this component never sees `ChatState`.
 */
import { computed, onMounted, ref } from 'vue';
import type { FileInfo } from '../../types';
import { clampComposerHeight } from '../../composer-height';

const props = defineProps<{
  /** Current text (v-model:text). */
  text: string;
  /** Placeholder, resolved by the shell from the phase. */
  placeholder: string;
  /** Composer band height in px — the ONE number this component lays itself
   *  out from. The shell owns it (it also drives the drag handle), so nothing
   *  in here has to measure the DOM or re-clamp in CSS: the component clamps
   *  the value once and binds it inline as `--band-h`. */
  height: number;
  /** Send button gate — mirrors the shell's send() guard exactly. */
  canSend: boolean;
  /** 魔法查询 (magic query) gate — identical to "a slash command may be sent
   *  right now" (the wand only opens a dialog of slash commands). */
  canSlash: boolean;
  /** Lightning bolt is "on" (orthogonal to phase). */
  isAutoMode: boolean;
  /** Lead is in PLAN mode (backend `mode` broadcast) — drives the mode text. */
  planMode: boolean;
  /** WS connection state; controls the auto/attach enabled flags. */
  connected: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:text', value: string): void;
  (e: 'send'): void;
  (e: 'magic-query'): void;
  (e: 'auto'): void;
  /** The 附加文件 button was pressed — the shell owns the hidden picker. */
  (e: 'attach'): void;
  /** Clipboard held FILE items; the shell pushes them into the queue. */
  (e: 'paste-files', event: ClipboardEvent): void;
}>();

function onKeydown(event: KeyboardEvent): void {
  // IME guard: while a CJK composition is in flight, Enter CONFIRMS the
  // candidate — with key==='Enter' in that event. Sending here would submit
  // the half-composed text (and preventDefault breaks the commit).
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    emit('send');
  }
}

// Text pastes are left to the textarea's native behaviour (no preventDefault);
// only file-bearing clipboard payloads are taken over.
function onPaste(event: ClipboardEvent): void {
  emit('paste-files', event);
}

// ── Band height (the one layout input) ──
//
// `props.height` arrives from the shell (the same number its drag handle
// writes). It is clamped ONCE here and then bound inline as `--band-h` on the
// row, which replaces the old CSS `clamp()` over a registered custom property:
// the arithmetic lives in one TypeScript expression instead of a
// `@property` + `clamp(min, raw, max)` triple spread across the stylesheet.
// The bounds come from composer-height.ts because the shell's drag handler
// clamps against the SAME numbers (see nextDragHeight) — one declaration.
const bandHeight = computed(() => clampComposerHeight(props.height));
// The drag handler (the shell) needs the number the DOM actually renders, not
// the one it asked for: the band's real floor is its intrinsic content height,
// which can exceed COMPOSER_MIN_H. Exposing the same computed it binds keeps
// that a single source of truth.
// Focus target for the textarea — owned here because this is the only writer
// and the shell never needs to force focus.
const textareaEl = ref<HTMLTextAreaElement | null>(null);

// Page load: the input box takes focus by default so typing works without
// clicking first (the textarea is never disabled, so nothing can have stolen
// focus at mount time).
onMounted(() => {
  textareaEl.value?.focus();
});

/**
 * Put the caret at the END of the text and focus the textarea.
 *
 * The shell calls this after inserting a magic-query template, so the user's
 * next keystroke continues the inserted text and Enter submits it as typed.
 * The textarea is never disabled, so `focus()` cannot be undone by the
 * send→running gap.
 */
function focusText(): void {
  const el = textareaEl.value;
  if (!el) return;
  el.focus();
  const end = el.value.length;
  el.setSelectionRange(end, end);
}

defineExpose({ bandHeight: () => bandHeight.value, focusText });

// ── Mode-label visibility (NORMAL / PLAN under 发送) ──
//
// The label is ALWAYS visible: the band floor (composer-height.ts
// COMPOSER_MIN_H = 70px) is above
// the label's natural requirement (40px button + 4px gap + 12px line = 56px of
// content box, plus the row's 8px top padding), so there is no height at which
// it would spill past the send column's bottom edge. No visibility computed, no
// ResizeObserver, no container query.
//
// WHY NOT A CONTAINER QUERY: `container-type: size` on the send column implies
// `contain: size`, so the column's own size would ignore its contents; combined
// with `justify-self: end` it collapsed to width 0, pushing 发送 out of the band
// and hiding both the button and the label.
</script>

<template>
  <div class="composer-box">
    <!-- Drag handle (top edge), supplied by the shell. Slot content lands
         inside .composer-box, so its pointer handlers can resolve the box with
         `closest('.composer-box')`. -->
    <slot name="handle" />
    <div class="composer-row" :style="{ '--band-h': `${bandHeight}px` }">
      <div class="input-band" ref="bandEl">
        <!-- Text field wrapper: the CONTAINING BLOCK for the floating icon
             strip. The textarea fills it; the strip is absolutely positioned
             against its (bottom, right) corner, so the strip's clearance is
             the declared offset itself instead of `--toolbar-w` minus the
             strip's width. That subtraction is what used to collapse at
             browser zoom (fractional px rounding on both operands). -->
        <div class="input-field">
          <textarea
            ref="textareaEl"
            :value="props.text"
            class="composer-box__textarea"
            :class="{ 'composer-box__textarea--empty': props.text === '' }"
            :placeholder="props.placeholder"
            rows="2"
            @input="emit('update:text', ($event.target as HTMLTextAreaElement).value)"
            @keydown="onKeydown"
            @paste="onPaste"
          ></textarea>
          <!-- Three action buttons, overlaid INSIDE the field at the
             bottom-right. Order left→right: magic query, auto, attach. -->
          <div class="composer-box__actions">
            <!-- Magic wand: opens the 魔法查询 dialog (first entry /compact).
               It never fires a command itself — its availability is the
               slash-command window (`canSlash`), the same gate the old
               压缩上下文 button used. -->
            <button
              class="tool-btn magic-btn"
              :disabled="!props.canSlash"
              title="魔法查询"
              aria-label="魔法查询"
              @click="emit('magic-query')"
            >
              <!-- Magic wand — supplied by the project owner. Only the viewBox is
                   changed (48 -> 24 via `viewBox`), so the owner's coordinates
                   and 4-unit stroke are kept byte-for-byte and the SVG scales
                   itself; no coordinate rewriting, no refit maths.

                   Shape: a hollow 5-point star (the wand head) with a short
                   handle stub running from its lower-right point out to the
                   bottom-right corner — exactly the owner's two paths. -->
              <svg
                width="14"
                height="14"
                viewBox="0 0 48 48"
                fill="none"
                stroke="currentColor"
                stroke-width="4"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path
                  d="M24.9507 42.3603L30.4164 30.3695L43.1046 26.6501L33.3383 17.7699L33.7059 4.60732L22.2044 11.1099L9.74329 6.69439L12.4013 19.5934L4.33228 30.027L17.4766 31.4965L24.9507 42.3603Z"
                />
                <path d="M36.1777 36.0537L44.1777 44.0179" />
              </svg>
            </button>
            <!-- Lightning bolt: one-way "enter auto mode". If already in auto
               mode the shell shows a transient "已经是自动模式了" toast. -->
            <button
              class="tool-btn auto-btn"
              :class="{ 'auto-btn--on': props.isAutoMode }"
              :disabled="!props.connected"
              :title="props.isAutoMode ? '已经是自动模式了' : '进入自动模式'"
              @click="emit('auto')"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
              </svg>
            </button>
            <button class="tool-btn attach-btn" :disabled="!props.connected" title="附加文件" @click="emit('attach')">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
            </button>
          </div>
        </div>
        <div class="send-wrap">
          <button class="send-btn" :disabled="!props.canSend" @click="emit('send')">发送</button>
          <!-- Mode text: DIRECTLY below 发送, inside the send column. Plain
               text (no capsule/pill), uppercase, muted, so it reads as state
               rather than an action. Always visible — the band floor (70px)
               always has room for it (see the script comment). -->
          <span
            class="mode-text"
            :class="{ 'mode-text--plan': props.planMode }"
            :title="props.planMode ? '计划模式：只读探索，不修改代码' : '普通模式'"
            >{{ props.planMode ? 'PLAN' : 'NORMAL' }}</span
          >
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ── The composer box: placement grid (NOT the height box) ──
 *
 * The height contract lives on `.composer-row` (below): that row is the
 * min-height/max-height box, and it carries the vertical padding. The shell
 * and this box have NO padding, so nothing can add an empty band below the
 * last child (the attachment bar). ──
 *
 *   columns: [ text | 发送 ]
 *   rows   : [ stage strip? ] [ COMPOSER BAND ] [ notices ] [ attachments ]
 *
 * The middle band is sized by `--band-h`. Because it is a real grid
 * row of a real box, the textarea (`height:100%`) and the floating strip
 * (`align-self:end`) fill it automatically — no px math anywhere.
 *
 * `--band-h` is bound INLINE on `.composer-row` from the `height` prop, so this
 * stylesheet holds no clamp and no second source of truth for the height.
 *
 * The stage strip is `v-if`-ed, so placement is keyed off its presence with
 * `:has()`; the middle band is always row 2 when it shows and row 1 when it
 * does not.
 */
.composer-box {
  display: grid;
  grid-template-columns: 1fr auto;
  grid-template-rows: auto auto auto auto;
  align-content: start;
  align-items: start;
  /* NO row-gap: the box's height is the composer row plus the notice rows,
     so the bottom of the box IS the bottom of the textarea (a gap here would
     show as an empty line under the textarea). */
  gap: 0;
  /* The stage strip needs breathing room above the composer row. */
  row-gap: 0;
  width: 100%;
  position: relative;
  box-sizing: border-box;

  /* Clamps are NOT on the box: the box = composer row + notice rows + the
     attachment bar, which must be able to add their own height below the
     textarea. A max-height here would scroll (or clip) those rows instead of
     just the textarea. The clamps live on the composer row (below), which is
     exactly the part the drag handle sizes. */
  overflow: visible;
}

/* Row assignment. */
/* The drag handle is absolutely positioned on the top edge (it takes no grid
   row). Everything else follows in document order: stage strip? → composer
   row → notices → attachment bar. */
.composer-box > .stage-row {
  grid-row: 1;
  grid-column: 1 / 3;
  margin: 0 var(--composer-gutter, 8px);
}
.composer-box:not(:has(> .stage-row)) > .composer-row {
  grid-row: 1;
}
.composer-box:has(> .stage-row) > .composer-row {
  grid-row: 2;
}
.composer-box > .composer-row {
  grid-column: 1 / 3;
}
.composer-box:not(:has(> .stage-row)) > .input-warning,
.composer-box:not(:has(> .stage-row)) > .upload-error {
  grid-row: 2;
}
.composer-box:has(> .stage-row) > .input-warning,
.composer-box:has(> .stage-row) > .upload-error {
  grid-row: 3;
}
.composer-box:not(:has(> .stage-row)) > .attachment-bar {
  grid-row: 3;
}
.composer-box:has(> .stage-row) > .attachment-bar {
  grid-row: 4;
}
.composer-box > .input-warning,
.composer-box > .upload-error,
.composer-box > .attachment-bar {
  grid-column: 1 / 3;
}

/* The composer row carries the horizontal gutter (the shell pads only the
   box's bottom, so the drag handle can sit ON the container's top edge).
   It is a grid item of the box (row 1 or 2, next to the stage strip). */
.composer-row {
  /* ── The composer row IS the clamp boundary ──
     Horizontal inset is a MARGIN on this row (the shell is full-bleed, so the
     drag handle can run the whole width). Vertically this row is the box's
     min-height / max-height box: the band inside is clamped to its limits and
     the row never grows past them, so the rows BELOW it (notices + attachment
     bar) can never push it taller — and the shell/box carry no padding of
     their own, so there is no empty band under the bar. */
  margin: 0 var(--composer-gutter, 8px);
  padding: 8px 0 0;
  min-width: 0;
  /* ── SINGLE HEIGHT AUTHORITY ──
     `--band-h` is bound INLINE from the `height` prop (already clamped in TS by
     `bandHeight`), so there is no CSS `clamp()` and no registered property to
     keep in sync: the row takes the px value and `.input-band` fills it with
     `height: 100%`. Two independent clamps on nested boxes used to drift by the
     row's 8px top padding — the band would end 8px below the row's clip edge
     and the bottom-anchored icon strip would sink into the shell's bottom
     padding at maximum drag. */
  height: var(--band-h, 70px);
  overflow: hidden;
}

/* ── The composer band: textarea (col 1) + floating strip (col 1) + 发送
   (col 2). Its height comes from the box's grid row above; when the box is
   squeezed below the band's natural size this band scrolls the textarea
   internally because the textarea has `min-height:0; overflow:auto`. ── */
.input-band {
  /* Fills the row's content box. It must NOT re-clamp: `height: var(--band-h)`
     would resolve to the row's max-height while the content box is smaller by
     the row's padding, so the band (and the icons at its bottom edge) would
     cross the clip boundary. */
  height: 100%;
  /* HARD GUARD: nothing inside the band may paint outside it. On Android the
     <textarea rows="2"> can keep its INTRINSIC height (~60px) while the band is
     driven below it, which used to spill the textarea's bottom edge into the
     shell's bottom padding. With the clip here, the worst case is a scrollable
     textarea, never a box escaping the band. */
  overflow: hidden;
  display: grid;
  grid-template-columns: 1fr auto;
  grid-template-rows: minmax(0, 1fr);
  align-items: start;
  gap: 8px;
}

/* The text field: the CONTAINING BLOCK for the floating icon strip.
   The textarea fills it; `.composer-box__actions` is positioned against its
   bottom-right corner. One writer for the strip's offset (the strip's own
   `right`/`bottom`), so no gutter has to be subtracted anywhere and the
   clearance cannot thin out at browser zoom. */
.input-field {
  position: relative;
  height: 100%;
  min-height: 0;
  min-width: 0;
  display: flex;
}

.composer-box__textarea {
  height: 100%;
  width: 100%;
  resize: none;
  border: 1px solid var(--border-input);
  border-radius: 6px;
  /* Symmetric side padding: the icon strip is an OVERLAY on top of the field
     (see `.input-field`), so reserving a right gutter here would be a second
     number for the same job — and it was the one that thinned out at zoom. */
  padding: 8px 12px;
  font-size: 14px;
  font-family: inherit;
  line-height: 1.5;
  outline: none;
  background: var(--bg-input-field);
  color: var(--text-primary);
  overflow-y: auto;
}
.composer-box__textarea:focus {
  border-color: var(--accent);
}

/* ── No scrollbar while the field is EMPTY ──
   A placeholder is painted by the field itself, but Chromium still counts its
   text in `scrollHeight`: a 62-character brief pushed `scrollHeight` from 60 to
   121 against a 60 px client box, so an untouched composer showed a scrollbar
   for text the user had not typed. With the box hidden while empty there is
   nothing to scroll to; the class only follows `props.text`, so real content
   restores the normal `overflow-y: auto` (and its keyboard scrolling) the
   moment the user types. No text is altered and no height is changed. */
.composer-box__textarea--empty {
  overflow-y: hidden;
}

/* ── The placeholder WRAPS, and still cannot grow the box ──
   While the agent works the composer echoes the latest brief, so the hint can be
   long. Placeholder text is painted by the field itself and never takes part in
   layout — its length cannot grow the textarea or the band — so letting it WRAP
   costs no geometry, and clipping it to one line would hide text the agent
   reported. Keep the default wrapping: no `nowrap`, no `overflow` override, no
   `text-overflow` (Chromium ignores the last one on `::placeholder` anyway).

   The one real limit is VERTICAL: the band is a fixed height, so text past the
   last visible row is painted outside the field and cut by the band's hard
   `overflow: hidden` (see `.input-band`). That cut must stay a last-resort
   effect, which is why the shell caps the string it sends (ChatInput.vue) —
   a bound on CONTENT, never on the box. */
.composer-box__textarea::placeholder {
  /* DEFAULT WRAPPING — do not change it. }
     The hint is a long brief, and a placeholder is painted text: it never lays
     out, never grows the field and never scrolls. With the field's normal soft
     wrap the hint flows into the rows that fit and everything past them is cut
     by the band's `overflow: hidden` (see `.input-band`), so a long brief costs
     no geometry. `pre-wrap` here was a regression: it kept the brief's own line
     breaks, painted several rows past the band and made the field look scrolled.
     `nowrap` is the other way to get this wrong — it hides the tail on one line.
     Neither the height nor the text needs help from any rule: leave the default,
     and never truncate the string in JS to compensate. */
  overflow-wrap: break-word;
}

/* ── Minimal scrollbar ──
   The composer is a text band, not a content pane: the scrollbar must signal
   "there is more text" without drawing a gutter. So: no track/background, no
   arrows — the thumb is a thin rounded pill, visible only while the textarea is
   hovered or focused.

   INVARIANT: the scrollbar OWNS a reserved column. `scrollbar-gutter: stable`
   keeps that column in the layout even while the text fits, and the icon strip
   is offset from the field's right edge by exactly `--scrollbar-w` + its own
   inset (`right` on `.composer-box__actions`). One number, one owner — the
   thumb can never share a pixel with the upload button, at any zoom level,
   because nothing here is a subtraction of two fixed widths.

   Two syntaxes, one appearance: standard properties (Firefox, and Chromium
   ≥121 where they win) plus the WebKit pseudo-elements (older Chromium/Safari,
   which ignore the standard ones). Keep both in sync when changing sizes;
   `scrollbar-width: thin` is the standard-property twin of the WebKit thumb
   and cannot be matched exactly (it is UA-defined). */
.composer-box__textarea {
  --scrollbar-w: 6px;
  scrollbar-width: thin;
  /* `stable` + `both-edges: no` — a right-hand column is always reserved. */
  scrollbar-gutter: stable;
  scrollbar-color: transparent transparent;
}
.composer-box__textarea:hover,
.composer-box__textarea:focus {
  scrollbar-color: color-mix(in srgb, var(--text-muted) 45%, transparent) transparent;
}
.composer-box__textarea::-webkit-scrollbar {
  width: var(--scrollbar-w);
  height: var(--scrollbar-w);
}
.composer-box__textarea::-webkit-scrollbar-track,
.composer-box__textarea::-webkit-scrollbar-corner {
  background: transparent;
}
.composer-box__textarea::-webkit-scrollbar-thumb {
  background: transparent;
  border-radius: 999px;
  transition: background 0.15s;
}
.composer-box__textarea:hover::-webkit-scrollbar-thumb,
.composer-box__textarea:focus::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--text-muted) 45%, transparent);
}
.composer-box__textarea::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--text-muted) 70%, transparent);
}
.composer-box__textarea::-webkit-scrollbar-button {
  display: none;
}

/* Overlay strip: absolutely positioned inside `.input-field`, anchored to its
   bottom-right corner. Being an OVERLAY (not a grid item in the textarea's
   cell) is what makes the clearance the declared offset itself. */
/* The strip's margin from the field's bottom-right corner — TWO declared
   offsets, valid for every viewport width (no breakpoint overrides them).
   It is NOT `gutter + inset`: the textarea reserves its scrollbar column with
   `scrollbar-gutter: stable`, and the column's width is UA-defined (12px with
   WebKit scrollbars, 0 with overlay scrollbars), so an offset derived from it
   would drift between platforms.

   `--strip-inset-x` = the visual margin from the field's right border.
   `--strip-inset-y` = the gap between the field's bottom edge and the strip's
   bottom edge. `-x` must stay above the textarea's 1px border so the strip
   never covers it; `-y` may sit ON the border line (the strip is opaque and
   overlays padding, not text — text clearance is the textarea's own bottom
   padding: `8px`, `48px` on narrow screens). */
.composer-box__actions {
  --strip-inset-x: 8px;
  --strip-inset-y: 4px;
  position: absolute;
  right: var(--strip-inset-x);
  bottom: var(--strip-inset-y);
  /* The button group paints ONE plate for all three buttons, and the plate is
     THEMED: a translucent scrim darkens whatever scrolls under it instead of
     replacing it with the field colour, but the same alpha does not read alike
     on both canvases — over the light field (#fff) a scrim looks far heavier
     than over the dark one (#0f3460). The light default is therefore lighter,
     and `:root.dark` (style.css, toggled on <html>) restores the deeper value.
     The buttons themselves are fully transparent (`--strip-fill` below) — a
     second translucent layer on top of the plate would double the tint and
     make the hover states drift from the plate. */
  --strip-plate: rgba(0, 0, 0, 0.08);
  --strip-fill: transparent;
  display: flex;
  align-items: center;
  gap: 4px;
  z-index: 2;
  /* The GROUP carries the opaque backing: one plate behind all three buttons so
     text scrolling under the strip never shows through the gaps between them.
     The buttons keep their translucent fill (`--strip-fill`) on top of it, so
     their hover tints still read as a change of tone rather than a hard swap. */
  background: var(--strip-plate);
  border-radius: 4px;
}
/* Dark theme: same scrim, deeper alpha. On the dark field a light scrim weight
   vanishes into the background; this value is the one that carried over from
   the single-value era and reads correctly there. Declared on the strip rather
   than on `:root` so the plate stays one variable with one consumer. */
:root.dark .composer-box__actions {
  --strip-plate: rgba(0, 0, 0, 0.22);
}
/* Shared icon-button base for the three toolbar buttons.
   The fill is 70% opaque over the field's own colour, so text scrolling under
   the strip stays readable through the button while the icon keeps contrast.
   One `--strip-fill` variable keeps the base and both hover states from
   drifting apart. */
.tool-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--strip-fill);
  color: var(--text-muted);
  border: none;
  border-radius: 4px;
  padding: 4px;
  width: 28px;
  height: 28px;
  cursor: pointer;
  transition:
    color 0.15s,
    background 0.15s;
}
.tool-btn:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}
.attach-btn:hover:not(:disabled),
.magic-btn:hover:not(:disabled) {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, var(--strip-fill));
}
.auto-btn:hover:not(:disabled) {
  color: #f59e0b;
  background: color-mix(in srgb, #f59e0b 12%, var(--strip-fill));
}
.auto-btn--on {
  color: #f59e0b;
}

/* Narrow screens: the strip still floats at the bottom-right, so keep it clear
   of the LAST line by reserving bottom padding only — text uses the full width
   instead of a 98px right gutter.
   48px = 28px button + 8px offset + 2px border (38px) + one full 14px/1.5 line
   box (21px) rounded up — otherwise the last line sits inside the strip.
   The strip's own inset is NOT overridden here: its margin is fixed at every
   width, so only the textarea's clearance (a text concern) is breakpointed. */
@media (max-width: 600px) {
  .composer-box__textarea {
    padding: 8px 12px 48px;
  }
}

/* ── Send column wrapper ──
   The 发送 button's grid cell, promoted to a real element so it can be styled
   and measured on its own. It OWNS the band's right column and stretches to
   the row's full height (i.e. exactly the textarea's height, since the band's
   single row is `minmax(0, 1fr)`). The button inside keeps its own 40px size,
   top-aligned, so the wrapper's extra height never inflates the button: the
   wrapper is the SEND COLUMN's box, not the button's box.

   NO `container-type` here: size containment would make the wrapper ignore
   its own contents and collapse to width 0 under `justify-self: end`,
   pushing the button out of the band. */
.send-wrap {
  grid-area: 1 / 2 / 2 / 3;
  align-self: stretch;
  justify-self: end;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
}

/* ── Mode text (NORMAL / PLAN), under 发送 ──
   Plain text, no capsule: no background, no border, no border-radius — just a
   small uppercase label centred under the button. It is state, not an
   action, so it stays muted; PLAN earns the amber accent. `margin-top` keeps
   it clear of the button's rounded corner. */
.mode-text {
  margin-top: 4px;
  align-self: center;
  font-size: 10px;
  line-height: 1.2;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-align: center;
  white-space: nowrap;
  color: var(--text-muted);
  user-select: none;
}
.mode-text--plan {
  color: #f59e0b;
}

.send-btn {
  /* Placement belongs to `.send-wrap`; the button is a flex child of it. */
  flex: 0 0 auto;
  background: var(--accent);
  color: var(--accent-text);
  border: none;
  padding: 8px 20px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 14px;
  height: 40px;
  font-weight: 500;
  /* CJK line-breaking allows a break between ANY two glyphs, and .send-btn is
     a shrinkable grid item: without nowrap the label "发送" wraps to 发/送 and
     the button collapses to ~1 glyph wide. */
  white-space: nowrap;
  transition: opacity 0.15s;
}
.send-btn:not(:disabled):hover {
  opacity: 0.85;
}
.send-btn:disabled {
  background: var(--accent-disabled);
  cursor: not-allowed;
}
</style>
