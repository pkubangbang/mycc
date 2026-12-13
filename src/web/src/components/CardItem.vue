<script setup lang="ts">
import { computed, ref } from 'vue';
import type { CardPayload } from '../types';
import { chatApi } from '../main';
import { useChatStore } from '../stores/chat-store';
import { answerForChip, pathScopeOf, usePickerView, friendlyDecision } from '../path-scope';

// The decision for THIS card, rendered INSIDE the bubble (one card, one
// answer — no separate outer "user chooses X" label). With an old backend
// that never sends chat-flow frames the map is empty and nothing shows.
const store = useChatStore();
// Decisions are keyed by the chat-flow questionId; the card carries it so the
// answer renders back on the same card. Falls back to cardId for old servers.
// The decision may arrive keyed by questionId (live broadcast) while a
// history-projected row only carries cardId (or vice versa), so a single-key
// lookup misses after a remount and the answer vanishes from the card. Check
// both identities.
const decision = computed(
  () => store.decisionByQuestion[props.card.questionId ?? ''] ?? store.decisionByQuestion[props.card.cardId]
);
// The friendly decision needs the card's requested path: a `file` chip answer
// carries no path of its own, so `√ test.md` has to name the clicked terminal
// segment from the pathscope payload.
const decisionText = computed(() => (decision.value ? friendlyDecision(decision.value, pathScope?.requestedPath) : ''));

// Cards answered in THIS page lifetime, keyed by stable cardId. Component
// state (`responded`) dies on remount — and a /history 200 remounts every
// row (fresh ids → fresh v-for keys) — so an answered blocking ask would
// re-enable its buttons and invite a duplicate `card-response`. This set
// survives remounts AND a page reload: it is mirrored into localStorage, so a
// decision made before the reload still greys out the replayed card. The
// stored value is only a UI latch — a replayed card the server still expects
// an answer for is re-answerable by clearing site data; the latch never
// sends a second `card-response` on its own.
const ANSWERED_CARDS_KEY = 'mycc-answered-cards';

function loadAnsweredCards(): Set<string> {
  const set = new Set<string>();
  try {
    const raw = localStorage.getItem(ANSWERED_CARDS_KEY);
    if (raw) for (const id of JSON.parse(raw) as string[]) set.add(id);
  } catch {
    // Corrupt/unavailable storage: start empty rather than crash the card.
  }
  return set;
}

const answeredCards = loadAnsweredCards();

function persistAnsweredCards(): void {
  try {
    localStorage.setItem(ANSWERED_CARDS_KEY, JSON.stringify([...answeredCards]));
  } catch {
    // Storage full/blocked: the in-memory set still covers this page.
  }
}

const props = defineProps<{ card: CardPayload }>();

// Whether this card has already received a response. Once true, the card
// greys out and disables all interactive elements to prevent double-submit.
// Persisted per cardId in a module-level set (see answeredCards) so a
// /history replacement that remounts this component (fresh row ids → new
// v-for keys) cannot re-enable an ALREADY-ANSWERED card.
const responded = ref(answeredCards.has(props.card.cardId));

// Local model for the 'input' kind textarea.
const inputValue = ref(props.card.initialContent ?? '');

function submitInput(): void {
  if (responded.value) return;
  const value = inputValue.value.trim();
  if (!value) return;
  // Latch ONLY when the frame actually left the page: sendCardResponse
  // returns wsSend's result, and latching on a failed send greys out the
  // card with an undelivered answer (blocking ask stranded until re-broadcast).
  if (!chatApi.sendCardResponse(props.card.cardId, value)) return;
  answeredCards.add(props.card.cardId);
  persistAnsweredCards();
  responded.value = true;
}

function selectOption(value: string): void {
  if (responded.value) return;
  // Same latch-only-on-sent rule as submitInput.
  if (!chatApi.sendCardResponse(props.card.cardId, value)) return;
  answeredCards.add(props.card.cardId);
  persistAnsweredCards();
  responded.value = true;
}

// ── Refusal with a reason (split "No" button) ──
//
// The CLI accepts free text at a confirm prompt: anything that is not
// y/yes/n/no is treated as FEEDBACK ("User did not confirm … User's response:
// '…'") and handed back to the model, so the user can decline AND say why in
// one gesture. A bare button token cannot express that, so the negative option
// becomes a split button whose dropdown reveals a textarea.
const reasonOpen = ref(false);

/** The negative option: the last one, or whichever matches n/no/[N]. */
function isNegativeOption(value: string, label: string): boolean {
  return /^(n|no)$/i.test(value.trim()) || /^no$/i.test(label.trim());
}

/**
 * Whether a card offers the split "No ▾" refusal textarea.
 *
 * ONLY `git_commit` carries free-text feedback that the tool hands back to the
 * model ("User did not confirm … User's response: '…'"). Every other y/N prompt
 * (plan_off, grants, /load confirmations) reads the answer as a bare token or
 * discards the text, so a reason box there would collect text nobody reads —
 * and for plan_off it falsely implies you can attach a path or condition to a
 * refusal. Those prompts keep the plain buttons.
 */
function allowsReason(): boolean {
  return /^Commit with message:|^Amend commit with message:/.test(props.card.query);
}

function toggleReason(): void {
  if (responded.value) return;
  reasonOpen.value = !reasonOpen.value;
}

/** Submit the refusal text as the card's response (the tool reads it as
 *  feedback, exactly like the CLI's "n: <reason>" style free text). */
function submitReason(): void {
  if (responded.value) return;
  const reason = inputValue.value.trim();
  if (!reason) return;
  // Latch-only-on-sent (see submitInput).
  if (!chatApi.sendCardResponse(props.card.cardId, reason)) return;
  answeredCards.add(props.card.cardId);
  persistAnsweredCards();
  responded.value = true;
  reasonOpen.value = false;
}

function onKeydown(event: KeyboardEvent): void {
  // IME guard: Enter during CJK composition confirms the candidate — do not
  // submit the half-composed value (the responded latch makes it irreversible).
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitInput();
  }
}

/** Same rule for the refusal reason: Enter submits, Shift+Enter adds a line. */
function onReasonKeydown(event: KeyboardEvent): void {
  // IME guard — see onKeydown.
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitReason();
  }
}

// ── pathscope kind: nested path picker ──
//
// The external-path permission ask arrives as DATA (card.pathscope): the
// requested path split into chips. Hovering a chip highlights the whole chain
// up to it and previews the path a click would grant; clicking a directory
// chip grants it plus every subdirectory, clicking the final (file) chip grants
// that file only, and DENY answers `n`. The answer is the encoded path-scope
// document the server decodes (src/loop/path-scope-ask.ts).
//
// The picker is the ONLY way to answer: there is no free-text path box, so the
// browser card offers strictly fewer choices than the CLI prompt.
const pathScope = pathScopeOf(props.card);
// Null when nothing is hovered/focused: no chip is highlighted. The preview is
// then BLANK — the request sentence above already states the exact same path,
// so a resting preview would only print it a third time.
const hoverIndex = ref<number | null>(null);
// The chip the user CLICKED, latched so the ancestor streak stays lit after
// the pointer leaves and the card shows what was granted.
const pickedIndex = ref<number | null>(null);
// The rendered chips, the preview and the overflow flag, derived once per hover
// change (see usePickerView). CardItem is presentation only: it writes the
// effective index (hover wins over the latched pick) and renders `picker`.
const picker = usePickerView(
  pathScope,
  computed(() => hoverIndex.value ?? pickedIndex.value)
);

/**
 * `picker` is the whole derived view: `picker.chips` is the compact row, and
 * `picker.preview` is the hover hint — what the pointed chip would GRANT. It is
 * `scopeHint` rather than the prefix because the prefix repeats text already on
 * the chip row, while the hint is the only place the card says the CONSEQUENCE
 * ("allows this directory and its subdirectories" / "this file only" / deny).
 *
 * Hover (or keyboard focus) selects a chip and lights up its ancestors.
 */
function focusChip(index: number): void {
  if (responded.value) return;
  hoverIndex.value = index;
}

function clearChip(): void {
  hoverIndex.value = null;
}

function pickChip(index: number): void {
  // The compact row's index is the FULL chip index (see compactChips): look the
  // chip up in the rendered row, never in the uncompacted list.
  const state = picker.value.chips.find((c) => c.index === index);
  if (!state) return;
  // The `…` run is not a choice: a click there must not answer `n`.
  if (state.collapsed) return;
  // A click queued in the same tick as the latch (Enter/Space auto-repeat) must
  // not send a second answer for an already-answered card.
  if (responded.value) return;
  // Latch-only-on-sent, same as every other card answer.
  if (!chatApi.sendCardResponse(props.card.cardId, answerForChip(state))) return;
  answeredCards.add(props.card.cardId);
  persistAnsweredCards();
  responded.value = true;
  pickedIndex.value = index;
}
</script>

<template>
  <div class="card-row">
    <div class="card-bubble" :class="{ responded }">
      <!-- Every kind keeps its request sentence, pathscope included: the query
           is the ONLY line that says who wants to touch what, and the server
           sends the pathscope card a sentence the picker can honour (no y/yy/n
           legend — the chips ARE those choices). -->
      <div class="card-query">{{ card.query }}</div>
      <!-- The decision, INSIDE the same card: one question card shows its own
           answer (the paired decision from the chat-flow log), rendered as
           friendly prose rather than the raw answer string. For pathscope
           cards the decision renders BELOW the chip row instead (see that
           branch), so the request sentence stays on top. No separate bare
           "lead has a question" card and no outer "user chooses X" label —
           with an old backend this renders nothing. -->
      <div v-if="decision && card.kind !== 'pathscope'" class="card-decision">{{ decisionText }}</div>

      <!-- input kind: textarea + submit -->
      <template v-if="card.kind === 'input'">
        <textarea
          v-model="inputValue"
          class="card-input"
          :placeholder="card.placeholder ?? '输入内容…'"
          :disabled="responded"
          rows="3"
          @keydown="onKeydown"
        ></textarea>
        <button class="card-submit" :disabled="responded || !inputValue.trim()" @click="submitInput">提交</button>
      </template>

      <!-- notice kind: instruction + single OK button, NO free-text input.
           Used by /load & --from DOSQ confirmations where the user just
           needs to review/edit an external file then acknowledge — a
           textarea would be useless and misleading here. -->
      <template v-else-if="card.kind === 'notice'">
        <div class="card-options">
          <button
            v-for="opt in card.options"
            :key="opt.value"
            class="card-option-btn"
            :class="{ 'card-option-default': opt.isDefault }"
            :disabled="responded"
            @click="selectOption(opt.value)"
          >
            {{ opt.label }}
          </button>
        </div>
      </template>

      <!-- choice kind: option buttons ONLY, NO free-text input.
           choice cards come from queries with a trailing [?/?] bracket
           suffix (e.g. [1/2/3/4] for external-path-access grants, [y/N] for
           yes/no prompts). The backend only parses the bracket tokens — any
           free text falls through to a default/deny and is silently
           discarded, so offering a textarea here is misleading. The user
           must pick one of the buttons.
           EXCEPTION: for the git_commit prompt a NEGATIVE option is a SPLIT
           button — its caret reveals a reason textarea, because "No, because …"
           is meaningful feedback the tool acts on (see allowsReason). -->
      <template v-else-if="card.kind === 'choice'">
        <div class="card-options">
          <template v-for="opt in card.options" :key="opt.value">
            <div v-if="allowsReason() && isNegativeOption(opt.value, opt.label)" class="card-split">
              <button
                class="card-option-btn card-split-main"
                :class="{ 'card-option-default': opt.isDefault }"
                :disabled="responded"
                @click="selectOption(opt.value)"
              >
                {{ opt.label }}
              </button>
              <button
                class="card-option-btn card-split-caret"
                :class="{ 'card-option-default': opt.isDefault }"
                :disabled="responded"
                :aria-expanded="reasonOpen"
                :title="reasonOpen ? '收起理由' : '输入拒绝理由'"
                @click="toggleReason"
              >
                ▾
              </button>
            </div>
            <button
              v-else
              class="card-option-btn"
              :class="{ 'card-option-default': opt.isDefault }"
              :disabled="responded"
              @click="selectOption(opt.value)"
            >
              {{ opt.label }}
            </button>
          </template>
        </div>
        <div v-if="reasonOpen && !responded" class="card-reason">
          <textarea
            v-model="inputValue"
            class="card-input card-input-below"
            placeholder="写下拒绝的理由，Enter 提交，Shift+Enter 换行…"
            rows="2"
            @keydown="onReasonKeydown"
          ></textarea>
        </div>
      </template>

      <!-- pathscope kind: the external-path permission ask as a nested picker.
           Chips are the requested path split into segments; hovering one lights
           up every ancestor chip and previews the path the click would grant
           (`dev\` under `D:\` shows `D:\dev`). A directory chip grants that
           directory plus all subdirectories; the final (file) chip grants that
           file only; DENY answers `n`. The picker is the whole answer surface:
           there is no free-text path box on this card. -->
      <template v-else-if="card.kind === 'pathscope'">
        <!-- The chip box has a FIXED height (a two-row line block with the
             overflow clipped), so hovering a chip cannot resize the card. The
             block is also its own scroll container, which is what keeps a
             pathological path (hundreds of segments) from painting hundreds of
             buttons into a clipped overflow region. -->
        <div class="path-chip-box">
          <div class="path-chips" :class="{ 'is-deep': picker.deep }" @mouseleave="clearChip">
            <button
              v-for="chip in picker.chips"
              :key="chip.key"
              class="path-chip"
              :class="{
                'path-chip-active': chip.active,
                'path-chip-focused': chip.focused,
                'path-chip-terminal': chip.terminal,
                'path-chip-deny': chip.grants === 'none' && !chip.collapsed,
                'path-chip-collapsed': chip.collapsed
              }"
              :disabled="responded"
              :aria-hidden="chip.collapsed ? 'true' : undefined"
              :tabindex="chip.collapsed ? -1 : undefined"
              :title="chip.collapsed ? `${chip.label} 个中间目录已折叠（点击两端可授权）` : undefined"
              @mouseenter="focusChip(chip.index)"
              @focus="focusChip(chip.index)"
              @blur="clearChip"
              @click="pickChip(chip.index)"
            >
              {{ chip.label }}
            </button>
          </div>
        </div>
        <!-- Hover-only: says what the pointed chip GRANTS. At rest it is
             empty, because the request sentence above already names the path
             and the chips already spell it segment by segment. The line keeps
             a reserved min-height so showing/hiding it never reflows the card
             below. -->
        <div class="path-preview" :class="{ 'has-decision': !!decision }">{{ picker.preview }}</div>
        <!-- The decision for a pathscope card renders DIRECTLY below the chip
             row (no blank reserved line, no divider box), as friendly prose
             instead of the raw encoded answer. -->
        <div v-if="decision" class="card-decision card-decision--inline">{{ decisionText }}</div>
      </template>

      <!-- confirm kind: option buttons + free-text input.
           confirm cards have no [?/?] bracket — they use Continue/Cancel
           buttons but the free-text textarea is retained so the user can
           type a custom response (e.g. git_commit feedback, a custom file
           path for plan_on) instead of clicking a button.
           Only git_commit turns a plain No into the split "No ▾" (allowsReason). -->
      <template v-else>
        <div class="card-options">
          <template v-for="opt in card.options" :key="opt.value">
            <div v-if="allowsReason() && isNegativeOption(opt.value, opt.label)" class="card-split">
              <button
                class="card-option-btn card-split-main"
                :class="{ 'card-option-default': opt.isDefault }"
                :disabled="responded"
                @click="selectOption(opt.value)"
              >
                {{ opt.label }}
              </button>
              <button
                class="card-option-btn card-split-caret"
                :class="{ 'card-option-default': opt.isDefault }"
                :disabled="responded"
                :aria-expanded="reasonOpen"
                :title="reasonOpen ? '收起理由' : '输入拒绝理由'"
                @click="toggleReason"
              >
                ▾
              </button>
            </div>
            <button
              v-else
              class="card-option-btn"
              :class="{ 'card-option-default': opt.isDefault }"
              :disabled="responded"
              @click="selectOption(opt.value)"
            >
              {{ opt.label }}
            </button>
          </template>
        </div>
        <!-- The refusal reason takes over the free-text box: once the user asks
             for a reason, the textarea belongs to the "No, because …" path. -->
        <div v-if="reasonOpen && !responded" class="card-reason">
          <textarea
            v-model="inputValue"
            class="card-input card-input-below"
            placeholder="写下拒绝的理由，Enter 提交，Shift+Enter 换行…"
            rows="2"
            @keydown="onReasonKeydown"
          ></textarea>
        </div>
        <template v-else>
          <textarea
            v-model="inputValue"
            class="card-input card-input-below"
            :placeholder="card.placeholder ?? '或输入自定义内容…'"
            :disabled="responded"
            rows="2"
            @keydown="onKeydown"
          ></textarea>
          <button class="card-submit" :disabled="responded || !inputValue.trim()" @click="submitInput">提交</button>
        </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
.card-row {
  display: flex;
  justify-content: center;
  padding: 4px 16px;
  margin: 2px 0;
}
.card-bubble {
  max-width: 80%;
  padding: 12px 16px;
  border-radius: 10px;
  background: var(--bubble-prompt-bg);
  color: var(--bubble-prompt-text);
  border: 1px solid var(--bubble-prompt-border);
  transition:
    opacity 0.2s,
    filter 0.2s;
}
.card-bubble.responded {
  opacity: 0.55;
  filter: grayscale(0.6);
  pointer-events: none;
}
.card-query {
  font-size: 14px;
  line-height: 1.5;
  margin-bottom: 10px;
  white-space: pre-wrap;
  word-break: break-word;
}
/* The paired decision, rendered inside the same card bubble. */
.card-decision {
  margin-bottom: 10px;
  padding: 4px 10px;
  border-left: 2px solid var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  border-radius: 4px;
  font-size: 13px;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}
.card-input {
  width: 100%;
  resize: none;
  border: 1px solid var(--border-input);
  border-radius: 6px;
  padding: 8px 12px;
  font-size: 14px;
  font-family: inherit;
  line-height: 1.5;
  outline: none;
  background: var(--bg-input-field);
  color: var(--text-primary);
  box-sizing: border-box;
}
.card-input:focus {
  border-color: var(--accent);
}
.card-input:disabled {
  background: var(--bg-input-field-disabled);
  color: var(--text-input-disabled);
}
.card-submit {
  margin-top: 8px;
  background: var(--accent);
  color: var(--accent-text);
  border: none;
  padding: 6px 18px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
  transition: opacity 0.15s;
}
.card-submit:not(:disabled):hover {
  opacity: 0.85;
}
.card-submit:disabled {
  background: var(--accent-disabled);
  cursor: not-allowed;
}
.card-options {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.card-option-btn {
  background: var(--bg-input-field);
  color: var(--bubble-prompt-text);
  border: 1px solid var(--bubble-prompt-border);
  padding: 6px 20px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 14px;
  transition: background 0.15s;
}
.card-option-btn:not(:disabled):hover {
  background: var(--bubble-prompt-bg);
}
.card-option-btn:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}
/* Default option (uppercase letter in the bracket suffix, e.g. [y/N] → No):
   accent border + bold font so the safe/expected choice stands out. */
.card-option-btn.card-option-default {
  border-color: var(--accent);
  font-weight: 600;
}
/* Free-text input rendered below the option buttons (confirm cards only). */
.card-input.card-input-below {
  margin-top: 10px;
  font-size: 13px;
}
/* ── Split button (the negative option) ──
   Main half = the plain "No"; caret half reveals the reason textarea. The two
   halves share one rounded outline: the main button keeps the left corners,
   the caret the right ones, and the seam is a 1px divider instead of a gap. */
.card-split {
  display: inline-flex;
  align-items: stretch;
}
.card-split-main {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
.card-split-caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  padding: 6px 8px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  /* Overlap the main button's right border by 1px so the seam is one line. */
  margin-left: -1px;
  font-size: 11px;
  line-height: 1;
}
/* Reason box under the split button. Visually tied to the option row it
   belongs to (accent left rule) so it reads as "the reason for No". */
.card-reason {
  margin-top: 10px;
  padding-left: 10px;
  border-left: 2px solid var(--accent);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}
.card-reason .card-submit {
  margin-top: 8px;
}
/* ── pathscope card: nested path chips ──
   The chips read as ONE path: each keeps the separator the server baked into
   its label, so concatenation alone shows `D:\dev\mycc-test\.mycc\.env`. The
   hovered chain lights up progressively (ancestor = light, focused = strong)
   so the user sees exactly what a click would grant.

   HEIGHT IS FIXED. The card's height must not depend on what the pointer is
   over: `line1` is reserved for the always-present chip box (PICKER_ROWS chip
   lines) and `line2` for the always-present preview line. Both are
   single-source numbers here — nothing measures them in JS — and the chip box
   clips whatever wraps past the reserved rows, so a deep path can never grow
   the card either. */
.path-chip-box {
  --path-chip-line: calc(14px * 1.5 + 4px + 2px);
  --path-chip-row-gap: 6px;
  /* Auto height capped at the two reserved rows: a short path uses one row and
     the second row collapses instead of showing as an empty line, while a deep
     path still clips at the cap instead of growing the card. */
  max-height: calc(2 * var(--path-chip-line) + var(--path-chip-row-gap));
  /* The box is the overflow boundary of the fixed band: a path longer than the
     reserved rows is cut here instead of inflating the card. It is also a
     scroll container, so a deep list stays reachable (wheel / touch), and
     `contain: layout paint` keeps a re-style of any chip from dirtying layout
     outside it. */
  overflow: auto;
  contain: layout paint;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.path-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  /* Row gap separates the wrapped rows; the COLUMN gap is 0 because every
     chip's label already ends where the next begins (`D:\` `dev\`), so zero
     is what makes the row read as ONE path — and what lets the hover chain
     highlight as a single unbroken strip. */
  gap: var(--path-chip-row-gap) 0;
}
/* Long-list rendering: `picker.deep` (see compactChips) means the row was
   COLLAPSED — the expanded one would not fit the reserved rows. Skipping layout
   and paint for the chips scrolled out of the band keeps a path with hundreds of
   segments as cheap to render as the six chips actually drawn. */
.path-chips.is-deep {
  content-visibility: auto;
}
.path-chip {
  background: none;
  color: var(--text-secondary);
  border: none;
  /* A chip is shrinkable and clipped to ONE line: a pathological single
     segment (`a-very-long-folder-name…`, hundreds of chars) must wrap nothing
     and widen nothing — the box stays the same width before and after the
     pointer reaches it. `max-width: 100%` keeps a lone chip inside the row. */
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 2px 1px;
  font-size: 14px;
  font-family: inherit;
  line-height: 1.5;
  cursor: pointer;
  /* NO layout-affecting state on hover: weight, padding and border width are
     the same at rest and when focused (the focus ring is a background +
     underline colour, not a size), so pointing at a chip cannot re-wrap the
     row or move a neighbour. */
  font-weight: 400;
  border-bottom: 2px solid transparent;
  transition:
    color 0.12s,
    border-color 0.12s,
    background 0.12s;
}
.path-chip:not(:disabled):hover {
  color: var(--text-primary);
}
/* Ancestors of the hovered chip: the whole chain is what the click allows. */
.path-chip.path-chip-active {
  color: var(--accent);
  background: var(--bubble-prompt-hover, rgba(127, 127, 127, 0.12));
}
/* The hovered chip itself. Colour only — a weight change would re-measure the
   chip text and could re-wrap the row under the pointer (the card's height is
   fixed, so that reflow would show as a jump inside the band). */
.path-chip.path-chip-focused {
  color: var(--accent);
  background: var(--accent-disabled);
  border-bottom-color: var(--accent);
}
/* The final chip stands for the FILE, not its folder — dashed underline marks
   that a click grants one file instead of a subtree. */
.path-chip.path-chip-terminal {
  border-bottom-style: dashed;
}
.path-chip.path-chip-deny {
  /* DENY closes the row: `margin-left: auto` pins it to the RIGHT edge of the
     chip line regardless of how many path segments wrap onto it, so the
     refusal never sits mid-row next to a segment the user meant to grant.
     A plain outlined button (not `card-option-default`) — DENY is a choice,
     not a recommended default. */
  margin-left: auto;
  padding: 2px 10px;
  border: 1px solid var(--bubble-prompt-border);
  border-radius: 6px;
  border-bottom-width: 1px;
}
/* The `…` chip standing for a collapsed run of middle directories (see
   compactChips). It is NOT an answer: muted, not clickable, and it keeps the
   path's inline rhythm so the row still reads as one path. */
.path-chip.path-chip-collapsed {
  color: var(--text-secondary);
  opacity: 0.7;
  cursor: default;
  padding: 2px 4px;
  letter-spacing: 1px;
}
.path-preview {
  margin-top: 8px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-primary);
  word-break: break-all;
  /* Line 2 is RESERVED: the line exists at rest (empty) and while hovered, so
     the pointer moving between chips never adds or removes a row. The hint
     may WRAP past one line on a narrow screen — clipping it there dropped the
     tail of the granted path, so the full text must stay visible. */
  min-height: 1.5em;
}
/* Once a decision exists the reserved preview line collapses, so the decision
   sits directly under the chip row with no visible blank line between them. */
.path-preview.has-decision {
  margin-top: 0;
  min-height: 0;
}
/* Inline decision (pathscope): no box, no divider, no extra margins — just the
   `√ <path>` / `× DENIED` line itself. */
.card-decision--inline {
  margin-top: 0;
  margin-bottom: 0;
  padding: 0;
  border-left: none;
  background: none;
  border-radius: 0;
}
</style>
