<script setup lang="ts">
import { ref, watch, nextTick, onMounted, onUnmounted, computed } from 'vue';
import type { ChatMessage, ChatState } from '../types';
import { chatApi, isMessageVisible } from '../main';
import { messageKey } from '../message-key';
import {
  INITIAL_VISIBLE,
  SCROLL_BATCH,
  MAX_VISIBLE,
  loadMore as reduceLoadMore,
  returnToTail as reduceReturnToTail,
  leaveTail as reduceLeaveTail,
  applyObservation
} from '../collapse-state';
import type { CollapseState, Observation } from '../collapse-state';
import MessageItem from './MessageItem.vue';
import CardItem from './CardItem.vue';
import SteeringReviewCard from './SteeringReviewCard.vue';
import RocketIcon from './RocketIcon.vue';
import MeteorField from './MeteorField.vue';

const props = defineProps<{ messages: ChatMessage[]; state: ChatState }>();

const scrollContainer = ref<HTMLElement | null>(null);
const showScrollButton = ref(false);

// ── Chatlog collapse + infinite scroll up (x / t / trackingTail scheme) ──
//
// To keep the first render cheap and the tail in view (especially on mobile,
// where a long history pushes the latest exchange below the fold and slows
// the initial paint), only a tail window of the filtered list renders at
// first. Older messages are collapsed; the user scrolls UP to reveal more.
//
// The window is governed by THREE pieces of local view state (NOT in the
// Pinia store — pure view state, does not survive a refresh, meaningless to
// other components):
//
//   x            — capacity. The steady-state size of the rendered window.
//                  Starts at INITIAL_VISIBLE. Grows when the user scrolls up
//                  to reveal older history (loadMore adds SCROLL_BATCH), and
//                  self-trims back toward INITIAL_VISIBLE as new messages
//                  arrive while the user is pinned to the tail (so a long
//                  idle-with-tail session does not render an ever-growing
//                  window). Floor: INITIAL_VISIBLE. Ceiling: MAX_VISIBLE.
//
//   t            — tail buffer. New messages that arrive WHILE the user is
//                  scrolled up (trackingTail = false) are buffered here
//                  instead of disturbing the viewed history. They are still
//                  RENDERED (the window is the last x+t), but they sit below
//                  the viewport, so the user does not see the list jump. When
//                  the user returns to the tail, t folds into x (x += t) and
//                  t clears — the window SIZE is unchanged across the fold
//                  (no visual jump), and the buffered tail is now in view.
//
//   trackingTail — whether the user is pinned to the live tail. True after
//                  mount / scroll-to-bottom / scrolling to the bottom; false
//                  once the user scrolls up. It decides whether a new message
//                  is buffered (t += 1) or folded-and-trimmed (x trims by 1).
//
// INVARIANT: the rendered window is ALWAYS the last (x + t) filtered
// messages — all.slice(len - (x + t)). x and t together define the window
// size; t is never a hidden offset, it is rendered tail overflow.
//
// Worked example (INITIAL_VISIBLE=10, SCROLL_BATCH=20):
//   start            x=10  t=0  tracking=false  → window = last 10
//   scroll up        x=30  t=0  tracking=false  → window = last 30 (more old)
//   new msg (away)   x=30  t=1  tracking=false  → window = last 31 (new msg
//                                                   rendered, below viewport —
//                                                   viewed history stable)
//   return to tail   x=31  t=0  tracking=true   → window = last 31 (SIZE
//                                                   unchanged; buffered tail
//                                                   now in view)
//   new msg (track)  x=30  t=0  tracking=true   → window = last 30 (new msg
//                                                   at bottom, oldest drops
//                                                   off top — "trades 2 old
//                                                   for 1 new" until x bottoms
//                                                   out at INITIAL_VISIBLE)
//
// MAX_VISIBLE is a hard ceiling on (x + t) mirroring the server's
// MAX_LOG_SIZE (1000) so the client never renders more than the server can
// send.
//
// The transition LOGIC (loadMore / returnToTail / leaveTail / onAppend /
// onShrink) lives in the PURE module ../collapse-state.ts so it is directly
// unit-testable in node (see collapse-state.test.ts). ChatLog only holds the
// reactive refs and applies the reducer results + the DOM/scroll
// side-effects the pure module can't do.
const capacity = ref(INITIAL_VISIBLE); // x
const tailBuffer = ref(0); // t
const trackingTail = ref(true); // pinned to the live tail?

// ── Keep the LIVE tail rendering, let history go lazy ──
//
// The collapse window above bounds how many rows EXIST (x + t, up to
// MAX_VISIBLE). This bounds how many of them the browser LAYS OUT and PAINTS:
// every row except the newest RECENT_ROWS carries off-screen style containment
// (see `.chat-msg-row:not(.is-recent)`), so scrolling back through a long
// history does not re-layout a thousand message components per frame.
//
// The live tail is exempt on purpose. Streamed agent output grows the newest
// row continuously; a skipped subtree (content-visibility) would report a
// stale box and make the tail-follow / scroll-button / "↑ prev" measurements
// read the previous frame's geometry.
const RECENT_ROWS = 8;

// Read the current collapse state as a plain object (for the pure reducer).
function collapseState(): CollapseState {
  return {
    capacity: capacity.value,
    tailBuffer: tailBuffer.value,
    trackingTail: trackingTail.value
  };
}
// Apply a reducer result back onto the reactive refs.
function applyCollapseState(s: CollapseState): void {
  capacity.value = s.capacity;
  tailBuffer.value = s.tailBuffer;
  trackingTail.value = s.trackingTail;
}

// The auto-mode stop button's "hyperspace jump" visuals (rocket + meteor
// starfield) now live in two dedicated components — RocketIcon and
// MeteorField — imported above. ChatLog only passes the `warping` prop
// (= state.isRunning) down; the animation-iteration listener, meteor
// randomization, and animation-play-state gating are encapsulated there
// (and paused when not warping), so ChatLog no longer holds warp-field
// refs or lifecycle hooks for them.

// Visible messages: filtered by the 详细日志 toggle. When off, only
// user-facing lines (user/result/assistant/brief/question/prompt) show;
// when on, all logs are visible.
const filteredMessages = computed(() => props.messages.filter((m) => isMessageVisible(m, props.state.verboseLogs)));

// The collapse window: the LAST (capacity + tailBuffer) of the filtered
// list — see the INVARIANT above. Clamped to MAX_VISIBLE and to the list
// length (when the list is shorter than the window, all show — no collapse).
const visibleMessages = computed(() => {
  const all = filteredMessages.value;
  const count = Math.min(capacity.value + tailBuffer.value, MAX_VISIBLE, all.length);
  return all.slice(all.length - count);
});

// Whether older messages are collapsed (drives the "加载更多" affordance at
// the top). True only when there are filtered messages the window does NOT
// show.
const hasCollapsedAbove = computed(() => filteredMessages.value.length > visibleMessages.value.length);

// v-for key for each visible message: messageKey(msg, index). The helper is
// a PURE function extracted to ../message-key.ts so the strictly-unique-key
// invariant is unit-testable without importing a .vue SFC. The key shape is
// "<raw-timestamp> <label> #<index>" — the index is ALWAYS appended as a
// deterministic tiebreaker so two messages sharing the same ms + label
// (rare but possible) still get distinct keys. See message-key.ts.

function isAtBottom(): boolean {
  const el = scrollContainer.value;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 50;
}

// Near the TOP of the scroll container the next batch loads. A small
// threshold (px) loads it just before the user hits the very top, avoiding
// a visible "blank then pop" gap.
// user hits the very top, avoiding a visible "blank then pop" gap.
const TOP_LOAD_THRESHOLD = 60;

function isNearTop(): boolean {
  const el = scrollContainer.value;
  if (!el) return false;
  return el.scrollTop <= TOP_LOAD_THRESHOLD;
}

/**
 * Reveal one more batch of collapsed messages (infinite scroll up). Delegates
 * the capacity/tracking transition to the pure reducer; keeps the DOM
 * side-effect (scroll-anchoring) here. Scrolling up means the user is no
 * longer tracking the tail (the reducer flips trackingTail false). After the
 * window grows, the scroll position is adjusted so the user stays at roughly
 * the same visible spot (the newly prepended messages appear ABOVE the
 * current viewport, not pushing the user down). No-op if nothing is collapsed.
 *
 * SCROLL ANCHORING (#23): the anchor is the FIRST VISIBLE MESSAGE ELEMENT,
 * not total scrollHeight. The prior scrollHeight-delta approach
 * (scrollTop = prevTop + (scrollHeight - prevHeight)) was racy: a message
 * arriving while the nextTick is pending (buffered into tailBuffer since
 * loadMore sets trackingTail=false) grows scrollHeight, so the delta
 * included the new tail message's height and pushed the user DOWN —
 * violating the x/t goal that arrivals while reading older history do not
 * disturb the viewed position. Anchoring on a DOM message element (located
 * by its data-msg-key) makes the operation insensitive to concurrent
 * additions at the bottom AND to variable message heights: we record the
 * first visible message's viewport offset before the window grows, then
 * after the DOM update restore that same message to the same offset.
 */
function loadMore(): void {
  if (!hasCollapsedAbove.value) return;
  const el = scrollContainer.value;
  // The first visible message BEFORE the window grows — this is the anchor
  // we will restore to its current viewport offset after prepending older
  // messages above it. visibleMessages[0] is the oldest rendered message;
  // its data-msg-key lets us relocate it in the DOM after the re-render.
  const anchorMsg = visibleMessages.value[0];
  // The anchor is visibleMessages[0], so its v-for index is 0 at capture
  // time — messageKey(anchorMsg, 0) matches the DOM data-msg-key="#0" the
  // v-for emits for the first visible row. After the prepend this same
  // message moves to a higher v-for index k, so its DOM key changes — BUT
  // only for the id-LESS fallback key ("<ts> <label> #<index>"), which
  // embeds the window-relative index. For id-bearing messages the key is
  // "id:<id>" (index-independent), so the captured key still locates the
  // same element after the re-render. Both store entry paths
  // (fetchHistory + hydrateFromCache in main.ts) assign a nextId() to every
  // message, so id-less messages are unreachable in the rendered list and
  // the fallback path is dead at runtime — this anchor therefore relies on
  // that id guarantee (pinned by message-key.test.ts's
  // "anchor key stable across a loadMore window shift" regression). The
  // index argument is kept as 0 (the anchor's real capture-time index)
  // rather than a magic value so the call mirrors the v-for binding.
  const anchorKey = anchorMsg ? messageKey(anchorMsg, 0) : null;
  // Capture the anchor element's offset from the top of the scroll
  // container's viewport (its rect top minus the container's rect top).
  // This is the position we want to preserve for this message after older
  // messages are prepended above it.
  //
  // GEOMETRY (#24): the anchor element is a .chat-msg-row wrapper with
  // display:contents, which generates NO layout box — getBoundingClientRect
  // on it returns an empty rect, not the geometry of its child. So we
  // measure the wrapper's firstElementChild (the real .message-row /
  // CardItem root), which always has actual geometry. The data-msg-key
  // attribute survives display:contents (it's a DOM attribute, not a
  // layout property), so the querySelector lookup still works — only the
  // rect read must target the child.
  let anchorOffsetFromTop = 0;
  if (el && anchorKey !== null) {
    const anchorWrapper = el.querySelector(`[data-msg-key="${CSS.escape(anchorKey)}"]`);
    const anchorContent = anchorWrapper?.firstElementChild;
    if (anchorContent instanceof HTMLElement) {
      const elRect = el.getBoundingClientRect();
      anchorOffsetFromTop = anchorContent.getBoundingClientRect().top - elRect.top;
    }
  }
  applyCollapseState(reduceLoadMore(collapseState(), filteredMessages.value.length));
  // nextTick: wait for the DOM to reflect the larger window (older messages
  // prepended above the anchor), then restore the anchor message to its
  // prior viewport offset. The prepended messages push the anchor down by
  // their total height; we compensate by increasing scrollTop by that same
  // amount so the anchor stays at anchorOffsetFromTop. Because we anchor on
  // a specific element (not scrollHeight), a concurrent tail-buffer addition
  // below the anchor does NOT affect this offset (#23). The rect read again
  // targets the wrapper's firstElementChild, not the display:contents
  // wrapper itself (#24).
  nextTick(() => {
    if (!el || anchorKey === null) return;
    const anchorWrapper = el.querySelector(`[data-msg-key="${CSS.escape(anchorKey)}"]`);
    const anchorContent = anchorWrapper?.firstElementChild;
    if (!(anchorContent instanceof HTMLElement)) return;
    const elRect = el.getBoundingClientRect();
    const offsetAfter = anchorContent.getBoundingClientRect().top - elRect.top;
    // Shift scrollTop so the anchor returns to its captured offset. If the
    // anchor is now further down (offsetAfter > anchorOffsetFromTop, the
    // normal prepend case), increase scrollTop by the difference; if it
    // ended up higher (shouldn't happen on a pure prepend, but guards
    // against measurement jitter), decrease. This is exact, not heuristic.
    el.scrollTop += offsetAfter - anchorOffsetFromTop;
  });
}

/**
 * Jump to the PREVIOUS AWAIT hint (the "↑ prev" button on an AWAIT row).
 *
 * The target is chosen by DATA, marked in the DOM, and then scrolled to by the
 * browser. Three facts make this exact, and each replaces a guess the earlier
 * implementations had to make:
 *
 *   1. WHICH row? — the key of the previous AWAIT entry, held in
 *      `prevAwaitTargetKey`. The key comes from `messageKey`, the same function
 *      the v-for uses, so "the row with this key" is literally one row.
 *   2. WHEN is it rendered? — the template puts `is-prev-await-target` on THE
 *      row whose key matches the ref, so at most one row in the document
 *      carries that class. The loop expands the collapsed window until
 *      `querySelector('.is-prev-await-target')` returns a node; no index
 *      arithmetic, no key reconstruction, nothing to drift.
 *   3. WHERE does it land? — `scrollIntoView({ block: 'start' })`. The browser
 *      owns the stop position, honouring `scroll-margin-top` (the breathing
 *      room) and any scroll container between the row and the viewport.
 *
 * This is what fixes the in-range case too: when the target is already
 * rendered, no expansion runs at all — the ref is set, the row is marked, and
 * one `scrollIntoView` positions it. Nothing recomputes a scroll offset from a
 * rect measured in an earlier frame, which is what used to make the stop land
 * slightly wrong.
 */
/**
 * Breathing room between the landed hint and the viewport's bottom edge.
 *
 * 50px, not 8: the jump lands the hint NEAR the bottom rather than flush with
 * it, so the next user turn — which is what the reader is looking for — starts
 * visibly below the hint instead of needing a further scroll. The number is a
 * reading affordance (about two lines of ordinary message text), not a layout
 * measurement, which is why it is a constant here and not derived from a rect.
 */
const JUMP_BOTTOM_PAD = 50;
/** Eased-scroll duration: short enough to feel instant, long enough to show the
 *  direction of travel (a 30-screen jump in 0ms is disorienting). */
const JUMP_TWEEN_MS = 260;

let jumpCancelTween: (() => void) | null = null;
let finishTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Ease `el.scrollTop` to `dest` over {@link JUMP_TWEEN_MS}.
 *
 * The destination is computed by the caller from the CURRENT layout, so it is
 * exact; this only decides how the view travels there. Two properties the
 * native smooth scroll lacked, and both matter here:
 *   - CANCELLABLE: a second jump (or any new scroll request) aborts the first,
 *     so two animations never fight over scrollTop;
 *   - NO OVERSHOOT: every frame moves monotonically towards `dest` along a fixed
 *     ease-out curve, so a stale measurement cannot throw the view thousands of
 *     pixels past the target (measured with `behavior:'smooth'`: 42658 for a
 *     ~3300px target).
 * `prefers-reduced-motion` is honoured by jumping straight there.
 */
function tweenScroll(el: HTMLElement, dest: number): void {
  jumpCancelTween?.();
  const reduced =
    typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    el.scrollTop = dest;
    jumpCancelTween = null;
    return;
  }

  const from = el.scrollTop;
  const delta = dest - from;
  if (Math.abs(delta) < 1) {
    el.scrollTop = dest;
    jumpCancelTween = null;
    return;
  }

  const start = performance.now();
  let raf = 0;
  let cancelled = false;
  jumpCancelTween = () => {
    cancelled = true;
    if (raf) cancelAnimationFrame(raf);
  };

  const frame = (now: number): void => {
    if (cancelled) return;
    const t = Math.min(1, (now - start) / JUMP_TWEEN_MS);
    // easeOutCubic: fast start, gentle settle — reads as "arrived", not "drifted".
    const eased = 1 - Math.pow(1 - t, 3);
    el.scrollTop = from + delta * eased;
    if (t < 1) {
      raf = requestAnimationFrame(frame);
    } else {
      el.scrollTop = dest; // land exactly, never on a rounding remainder
      jumpCancelTween = null;
    }
  };
  raf = requestAnimationFrame(frame);
}

function jumpToPrevAwait(fromIndex: number): void {
  const el = scrollContainer.value;
  if (!el) return;
  // A new jump invalidates the previous jump's pending clear: cancel it on
  // entry (same contract as tweenScroll's jumpCancelTween cancellation). The
  // marker must be cleared too: if this jump bails before calling finish()
  // (no target found), the previous jump already lost its timer — an orphaned
  // prevAwaitTargetKey would leave a stuck is-prev-await-target highlight.
  if (finishTimer) {
    clearTimeout(finishTimer);
    finishTimer = null;
  }
  prevAwaitTargetKey.value = null;

  const JUMP_STEP_TIMEOUT_MS = 2000;
  const JUMP_MAX_EXPANSIONS = 60; // MAX_VISIBLE / SCROLL_BATCH, with headroom

  const isEntryHint = (m: ChatMessage): boolean =>
    m.label === 'await' && (m.content ?? '').includes('waiting for an event');

  // 1. Pick the target message (not a node): the nearest AWAIT entry above the
  //    clicked row, searched over the FULL filtered list so a collapsed target
  //    is still found. Its key is what the template compares against.
  let targetMsg: ChatMessage | null = null;
  for (let i = fromIndex - 1; i >= 0; i--) {
    const m = filteredMessages.value[i];
    if (m && isEntryHint(m)) {
      targetMsg = m;
      break;
    }
  }
  if (!targetMsg) {
    flashJumpNotice('上面没有更早的 AWAIT 提示了');
    return;
  }

  // messageKey is index-sensitive only for id-less messages; every live and
  // history-loaded message carries an id (main.ts assigns one), so the index
  // argument is irrelevant here and 0 keeps the call site simple.
  const targetKey = messageKey(targetMsg, 0);
  prevAwaitTargetKey.value = targetKey;
  showScrollButton.value = true;

  const findTarget = (): HTMLElement | null => el.querySelector<HTMLElement>('.is-prev-await-target');

  // Clear the marker + flash ONLY after the jump has finished with it. The
  // timer lives at MODULE scope (not per-closure): prevAwaitTargetKey is a
  // shared ref, so a second "↑ prev" click during jump A's 1200ms window
  // competes with A's pending timer — hoisting (like jumpCancelTween) lets
  // jump B cancel A's timer on entry instead of the marker vanishing
  // mid-jump-B (which would make findTarget() miss its target and flash the
  // false "太远" notice).
  const finish = (): void => {
    if (finishTimer) return;
    finishTimer = setTimeout(() => {
      finishTimer = null;
      prevAwaitTargetKey.value = null;
    }, 1200);
  };

  /**
   * Scroll the marked row to the top of the container.
   *
   * WHY THIS WAITS FOR GEOMETRY INSTEAD OF SCROLLING IMMEDIATELY: the marker
   * only exists once Vue has rendered it, but "rendered" is not "laid out where
   * it belongs". Right after an expansion the row can be measured at a
   * meaningless offset (observed: -39423px) because the prepend's viewport
   * restoration and the browser's scroll anchoring settle over the following
   * frame(s). `scrollIntoView` on such a row is a no-op-to-wrong jump.
   *
   * So we poll the row's position relative to the container and only scroll once
   * it is a sane position in the scrollable range; the number of polls is
   * bounded, then we scroll anyway rather than doing nothing.
   */
  const settle = (): void => {
    const row = findTarget();
    if (!row) {
      // The class was applied to a key that is not in the rendered window: the
      // window hit MAX_VISIBLE before reaching it.
      flashJumpNotice('上一条 AWAIT 太远，已超出可回看窗口');
      prevAwaitTargetKey.value = null;
      return;
    }

    // The row is `display: contents`: it has no box, so measure its first child.
    const box = (): HTMLElement | null => (row.firstElementChild instanceof HTMLElement ? row.firstElementChild : null);

    let polls = 0;
    const attempt = (): void => {
      const child = box();
      const ready = child !== null;
      const containerRect = el.getBoundingClientRect();
      const rowTop = child ? child.getBoundingClientRect().top - containerRect.top : NaN;
      // A sane row is somewhere within the whole scroll height (not a runaway
      // negative offset produced by a mid-layout measurement).
      const sane = ready && rowTop > -el.scrollHeight && rowTop < el.scrollHeight;

      if (!sane && polls++ < 30) {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(attempt);
        else setTimeout(attempt, 16);
        return;
      }

      // `row` is the `.chat-msg-row` wrapper: `display: contents` ⇒ NO box, and
      // scrollIntoView on it is a no-op. Scroll its first child (the real
      // `.message-row` / CardItem root), which is the element that carries the
      // `scroll-margin-top` breathing room from the scoped stylesheet.
      const target = row.firstElementChild instanceof HTMLElement ? row.firstElementChild : row;
      // Place the hint at the BOTTOM of the viewport, not the top: the jump is
      // meant to lead into the section that FOLLOWS it, so the user reads
      // downward from there rather than being dropped at the end of the
      // previous section.
      //
      // NOT `scrollIntoView({behavior:'smooth'})`. Measured: the native smooth
      // scroll overshoots (scrollTop reached 42658 for a ~3300 target) because
      // it interpolates from a start offset sampled once while the container's
      // layout is still settling, and it is not cancellable. So WE own both the
      // position and the motion: compute the exact destination, then ease
      // scrollTop towards it over a few frames with a rAF tween. The end point
      // is exact by construction; the easing is purely cosmetic.
      const dest = Math.max(
        0,
        el.scrollTop + (target.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom) + JUMP_BOTTOM_PAD
      );
      tweenScroll(el, dest);
      const hint = row.querySelector<HTMLElement>('[data-await-hint]');
      if (hint) {
        hint.classList.add('await-hint--landed');
        window.setTimeout(() => hint.classList.remove('await-hint--landed'), 1000);
      }
      finish();
    };
    attempt();
  };

  // 2. Expand until the marked row exists. Each round waits for the Vue flush
  //    plus one layout frame, with a timeout so a render that never arrives
  //    cannot wedge the handler.
  let expansions = 0;
  const step = (): void => {
    if (findTarget()) {
      settle();
      return;
    }

    const ceiling = !hasCollapsedAbove.value || capacity.value + tailBuffer.value >= MAX_VISIBLE;
    if (ceiling || expansions >= JUMP_MAX_EXPANSIONS) {
      settle();
      return;
    }

    expansions++;
    loadMore(); // grows the window; it restores the current anchor itself
    let settled = false;
    const next = (): void => {
      if (settled) return;
      settled = true;
      step();
    };
    nextTick(() => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(next);
      else setTimeout(next, 0);
    });
    setTimeout(next, JUMP_STEP_TIMEOUT_MS);
  };

  // The class only appears after Vue re-renders with the new ref value, so the
  // first check has to wait a tick; `step` does that implicitly by re-checking
  // after each expansion. Seed it through the same path for uniformity.
  nextTick(step);
}

/**
 * Key of the AWAIT row to mark as the jump destination (null = none). Declared
 * before `jumpToPrevAwait` uses it; kept as a ref so the template re-renders
 * the unique class when it changes.
 */
const prevAwaitTargetKey = ref<string | null>(null);

/**
 * One transient line for a jump that cannot happen — a silent no-op reads as a
 * dead button, and a modal for a navigation miss is disproportionate. Re-entry
 * clears the old timer so rapid clicks extend the notice.
 */
const jumpNotice = ref('');
let jumpNoticeTimer: ReturnType<typeof setTimeout> | null = null;
function flashJumpNotice(text: string): void {
  jumpNotice.value = text;
  if (jumpNoticeTimer) clearTimeout(jumpNoticeTimer);
  jumpNoticeTimer = setTimeout(() => {
    jumpNotice.value = '';
  }, 3000);
}
onUnmounted(() => {
  if (jumpNoticeTimer) clearTimeout(jumpNoticeTimer);
});

function scrollToBottom(): void {
  const el = scrollContainer.value;
  if (el) {
    el.scrollTop = el.scrollHeight;
  }
  showScrollButton.value = false;
  // Re-tracking the tail: fold the tail buffer into capacity and clear it
  // (size-preserving across the fold — no visual jump). The pure reducer
  // computes the new x; the DOM scroll happens above.
  applyCollapseState(reduceReturnToTail(collapseState()));
}

function onScroll(): void {
  if (isAtBottom()) {
    showScrollButton.value = false;
    // Scrolled to the bottom → re-tracking the tail (x += t, t = 0).
    applyCollapseState(reduceReturnToTail(collapseState()));
  } else {
    showScrollButton.value = true;
    // Scrolled away from the bottom → no longer tracking the tail; new
    // arrivals will buffer into t instead of disturbing the viewed history.
    applyCollapseState(reduceLeaveTail(collapseState()));
  }
  // Infinite scroll up: when the user scrolls near the top and older
  // messages are collapsed, reveal the next batch. This makes "scroll up
  // for more" work without an explicit button click, capped at MAX_VISIBLE.
  if (isNearTop() && hasCollapsedAbove.value) {
    loadMore();
  }
}

// Quote-into-input: invoked by MessageItem's 引用 button. Appends the quoted
// markdown block to the chat input box (state.inputText). If there's already
// text, a separator newline keeps the quote distinct from existing content.
// The watch in ChatInput.vue syncs state.inputText → its local textarea ref,
// so the inserted text appears immediately in the input box without needing
// to touch the textarea element directly.
function onQuote(quotedText: string): void {
  const existing = props.state.inputText;
  props.state.inputText = existing ? `${existing}\n${quotedText}` : quotedText;
}

// ── Steering review "继续…" card handlers ──
//
// When the agent reaches PROMPT (isWaiting) with steering notes still pending
// in state.pendingSteeringReview (populated by message-dispatch.ts at the
// 'prompt' message from notes the agent never consumed), SteeringReviewCard
// renders at the tail of the chat flow and emits the user's choice here.
//
// All three actions funnel into a single positive "boomerang" resolve: the
// client declares which note ids to SEND; every note NOT declared is
// implicitly discarded. The backend atomically drains the whole steering
// queue on 'steer-resolve', so no note is re-synthesized at the next PROMPT.
// Per-note "×" is a LOCAL unselect only (removes that id from the card);
// the authoritative send/discard happens when the user clicks 发送为查询 or
// 全部丢弃 (or when the last note is unselected → resolveSteering([])).
function onSendSteeringAsQuery(): void {
  const ids = props.state.pendingSteeringReview.map((n) => n.id);
  if (ids.length === 0) return;
  chatApi.resolveSteering(ids);
}

function onDiscardSteeringNote(id: number): void {
  // Local-only unselect: remove this note from the rendered card. If none
  // remain, immediately resolve with an empty selection (drain without send).
  const idx = props.state.pendingSteeringReview.findIndex((n) => n.id === id);
  if (idx >= 0) {
    props.state.pendingSteeringReview.splice(idx, 1);
  }
  if (props.state.pendingSteeringReview.length === 0) {
    chatApi.resolveSteering([]);
  }
}

function onDiscardAllSteering(): void {
  if (props.state.pendingSteeringReview.length === 0) return;
  chatApi.resolveSteering([]);
}

// Keep the collapse window in sync with the filtered list. This is the core
// of the x / t / trackingTail scheme: it reacts to filtered-list GROWTH
// (new messages arriving), SHRINKAGE (a 200 replace on reconnect resets the
// store), and FILTER CHANGES (toggling 详细日志 changes which messages
// isMessageVisible() admits). The transition LOGIC is in the pure reducer
// (../collapse-state.ts); this watcher only applies the result + the DOM
// scroll side-effect.
//
// SINGLE-WATCHER + PURE-TRANSITION DESIGN (#15 / #16 / #19 / #20 / #21):
// the watcher is a THIN CALLER over the pure `applyObservation` transition
// in collapse-state.ts. It uses Vue's (newValue, oldValue) callback
// signature — Vue evaluates the watched source at setup time and supplies
// the previous tuple on every change, so:
//   - the append `delta` is nextLen - prevLen with the REAL prev value
//     (round-8 #19: the prior manual ref was advanced before delta was
//     computed, making every append delta=0 → onAppend no-op'd);
//   - the FIRST real change gets a real prev observation, NOT undefined
//     (round-8 #20: the prior manual refs started undefined + the lazy
//     watcher meant the first change classified as 'none' and was dropped).
// There are NO manual prev refs to advance — Vue owns the previous value —
// so neither bug can recur. The whole state transition (classify → dispatch
// to onAppend/onShrink/onFilterChange → shouldScrollToTail signal, including
// the wasTrackingTail-before-reset capture for #16) lives in the pure
// `applyObservation` function and is unit-tested directly
// (collapse-state.test.ts), which is what lets this class of bug be caught
// in tests instead of only at runtime.
//
// RE-SCROLL CORRECTNESS (#9): applyObservation's 'append' branch returns
// shouldScrollToTail=true whenever trackingTail is true and messages
// arrived — EVEN when the rendered length stayed constant (the floor-swap
// case: x=10, one old leaves + one new enters → length unchanged, but the
// new tail message must still be scrolled into view).
//
// HISTORY-REVISION SIGNAL (#22): the watched tuple ALSO includes
// props.state.historyRevision, a monotonic counter bumped on every
// authoritative /history replacement (a 200 that splices the chat arrays)
// and on a session-change clear. A replacement can leave the filtered
// length UNCHANGED (e.g. the server's 1000-entry cap: old entries leave +
// new entries enter → count stays 1000), so the length/verbose classifier
// would call it 'none' and keep a now-invalid window position. The revision
// change makes the replacement boundary explicit: when prevRevision !==
// nextRevision, applyObservation short-circuits to onHistoryReplace()
// (reset + re-scroll to the new tail) regardless of the classifyChange
// result. This separates "the list was replaced" from "the list grew /
// shrank / was filtered" — cardinality alone cannot carry both meanings.
watch(
  () => [props.state.verboseLogs, filteredMessages.value.length, props.state.historyRevision] as const,
  ([nextVerbose, nextFilteredLen, nextRevision], prev) => {
    // prev is the tuple Vue captured at setup / the last change. On the very
    // first change it is the setup-time value (NOT undefined), so the first
    // real append/filter transition is processed (round-8 #20).
    const prevObs: Observation | undefined =
      prev === undefined ? undefined : { verbose: prev[0], filteredLength: prev[1] };
    const nextObs: Observation = { verbose: nextVerbose, filteredLength: nextFilteredLen };
    // #22: a history-revision change means the store was authoritatively
    // replaced (a /history 200 or session-clear splice). This is independent
    // of length/verbose — pass it to applyObservation as the replacement
    // signal. prev may be undefined on the true first run; in that case the
    // revision is treated as unchanged (the initial load's 0→1 bump is
    // observed as a real prev→next pair once the watcher has fired once,
    // which is correct: the first 200 IS an authoritative replacement).
    const prevRevision = prev?.[2];
    const historyReplaced = prevRevision !== undefined && prevRevision !== nextRevision;
    const { state, shouldScrollToTail } = applyObservation(prevObs, nextObs, collapseState(), historyReplaced);
    applyCollapseState(state);
    if (shouldScrollToTail) {
      nextTick(() => scrollToBottom());
    }
  }
);

// Re-scroll to bottom when the interrupt/rocket row appears or disappears.
// The row is rendered at the TAIL of the scroll content (document-relative,
// not sticky), gated on isRunning/isAutoMode. Its presence changes
// scrollHeight but NOT visibleMessages.length, so the message-count watcher
// above does not fire when it toggles. The critical case is a page refresh
// in auto mode: fetchHistory() populates messages with isAutoMode still
// false (the /history payload carries isRunning, not the auto flag), so
// onMounted's scrollToBottom() runs BEFORE the rocket row exists; the auto
// flag only flips later via the WS 'auto' broadcast from onWsConnection,
// which grows scrollHeight with no re-scroll — leaving the rocket below the
// fold. Watching the flags and re-scrolling (only when the user hasn't
// pinned up) keeps the tail — and thus the rocket — in view.
//
// The same applies to the transient SteeringReviewCard at the tail: it
// appears/disappears when isWaiting toggles or pendingSteeringReview empties,
// changing scrollHeight without touching visibleMessages.length. Adding
// those to the watched tuple keeps the card in view when it surfaces at
// PROMPT.
watch(
  () =>
    [
      props.state.isAutoMode,
      props.state.isRunning,
      props.state.isWaiting,
      props.state.pendingSteeringReview.length
    ] as const,
  () => {
    if (trackingTail.value) {
      nextTick(() => scrollToBottom());
    }
  }
);

onMounted(() => {
  scrollToBottom();
  // The meteor starfield's animationiteration listener + birth-position
  // seeding now live inside MeteorField.vue (self-managed, gated on its
  // `warping` prop), so there is nothing warp-related to wire up here.
});
</script>

<template>
  <div class="chat-log" ref="scrollContainer" @scroll="onScroll">
    <!-- Collapse affordance: when older messages are hidden behind the
         window, show a "加载更多" button at the top. Clicking reveals one
         batch (SCROLL_BATCH); scrolling to the top also triggers it via
         onScroll's isNearTop() check. The count tells the user how many
         collapsed messages remain above. -->
    <div v-if="hasCollapsedAbove" class="load-more-row">
      <button class="load-more-btn" @click="loadMore" title="向上滚动或点击加载更早的消息">加载更多…</button>
    </div>
    <div
      v-for="(msg, index) in visibleMessages"
      :key="messageKey(msg, index)"
      :data-msg-key="messageKey(msg, index)"
      class="chat-msg-row"
      :class="{
        'is-prev-await-target': prevAwaitTargetKey !== null && prevAwaitTargetKey === messageKey(msg, index),
        'is-recent': index >= visibleMessages.length - RECENT_ROWS
      }"
    >
      <CardItem v-if="msg.type === 'card' && msg.card" :card="msg.card" />
      <!-- Card row whose payload was lost (server snapshot without card data /
           historical message truncated): render a stub, not the raw MessageItem
           renderer — msg has no text content and it would collapse to a blank
           row. -->
      <div v-else-if="msg.type === 'card'" class="card-fallback">⚠ 此消息的卡片内容已不可用</div>
      <MessageItem
        v-else
        :message="msg"
        :on-quote="onQuote"
        @jump-prev-await="jumpToPrevAwait(filteredMessages.length - visibleMessages.length + index)"
      />
    </div>
    <!-- Temporary "继续…" card: surfaces flushed steering notes for the user
         to send as a query or discard when the agent reaches PROMPT. Rendered
         at the tail of the chat flow (same visual spot as other cards) but
         NOT stored in messages — purely transient, auto-hides when
         pendingSteeringReview empties or isWaiting flips false. -->
    <SteeringReviewCard
      v-if="state.isWaiting && state.pendingSteeringReview.length > 0"
      :notes="state.pendingSteeringReview"
      @send-as-query="onSendSteeringAsQuery"
      @discard-note="onDiscardSteeringNote"
      @discard-all="onDiscardAllSteering"
    />
    <div v-if="jumpNotice" class="jump-notice">{{ jumpNotice }}</div>
    <!-- ESC / interrupt button — at the bottom of the chat history
         (document-relative, scrolls with content). Two variants share the
         same interrupt handler but differ in look:
           • RUNNING (not auto): the classic red button + spinning circle,
             signalling an in-progress task the user can stop.
           • AUTO mode: a sky-blue button with a line-art rocket. When the
             agent is actively processing (isRunning), a "hyperspace jump"
             warp background appears behind the rocket and the exhaust
             flames animate; when idle (AWAIT), the background fades out and
             the rocket sits still, signalling the lead is autonomously
             waiting and can be taken back over.
         Both stop a running task / exit auto mode (the interrupt triggers
         neglection, which the AWAIT/STOP handlers catch to clear auto and
         resume the prompt). Distinct from the viewport-sticky
         scroll-to-bottom button below. -->
    <div v-if="state.isRunning && !state.isAutoMode" class="interrupt-row">
      <button
        class="interrupt-btn interrupt-btn--running"
        :disabled="state.connectionStatus !== 'connected'"
        title="停止当前任务 (相当于按 ESC)"
        @click="chatApi.sendInterrupt"
      >
        <span class="interrupt-spinner" aria-hidden="true"></span>
        停止
      </button>
    </div>
    <div
      v-else-if="state.isAutoMode"
      class="interrupt-row interrupt-row--auto"
      :class="{ 'is-warping': state.isRunning }"
    >
      <button
        class="interrupt-btn interrupt-btn--auto"
        :class="{ 'is-warping': state.isRunning }"
        :disabled="state.connectionStatus !== 'connected'"
        :title="state.isRunning ? '停止当前任务 (相当于按 ESC)' : '退出自动模式 (相当于按 ESC)'"
        @click="chatApi.sendInterrupt"
      >
        <!-- The "warp jump" scene is now split into two dedicated
             components, both driven by the `warping` prop (= isRunning):
               • <MeteorField> — the clipped meteor starfield. It pauses its
                 CSS animations + detaches its animationiteration listener
                 when not warping, so AWAIT (idle auto) costs nothing.
               • <RocketIcon> — the line-art rocket + exhaust. The
                 high-energy (faster) exhaust variant is gated on warping.
             The button itself stays the clip frame (overflow:hidden).

             GEOMETRY NOTE: <MeteorField> is a child component, so its root
             <span> is a flex item of this inline-flex button — unlike the
             original bare <span class="warp-field"> which was a direct,
             position:absolute child taken out of flex flow. To preserve
             the original full-button width we wrap <MeteorField> in a
             .warp-stage span that is positioned:absolute;inset:0 HERE (in
             ChatLog's own scoped tree, where the rule is guaranteed to
             apply), taking the component root out of flex flow. MeteorField
             itself then fills this stage (position:static; inset:auto) —
             see MeteorField.vue. -->
        <span class="warp-stage" aria-hidden="true">
          <MeteorField :warping="state.isRunning" />
        </span>
        <RocketIcon :warping="state.isRunning" />
        停止
      </button>
    </div>
    <button v-if="showScrollButton" class="scroll-bottom-btn" @click="scrollToBottom" title="滚动到底部">
      <svg
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        stroke-width="2.5"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <polyline points="6 9 12 15 18 9" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
/* Outcome line for a prev-AWAIT jump that could not complete: a system remark
   about navigation, never a bubble. */
.jump-notice {
  padding: 2px 16px 6px;
  font-size: 12px;
  font-style: italic;
  text-align: center;
  color: var(--text-muted);
  user-select: none;
}
/* Fallback row for a card message whose payload was lost: muted hint, never
   an empty/collapsed row. */
.card-fallback {
  padding: 2px 16px 6px;
  font-size: 12px;
  font-style: italic;
  text-align: center;
  color: var(--text-muted);
  user-select: none;
}
.chat-log {
  flex: 1;
  overflow-y: auto;
  padding: 12px 0;
  position: relative;
}
/* Wrapper around each visible message row (v-for). `display:contents` makes
   the wrapper generate NO box, so MessageItem's `.message-row` (display:flex)
   and CardItem's root render exactly as they did under the bare <template>
   v-for — no extra block, no margin collapse change, no layout shift. The
   wrapper exists ONLY to carry `data-msg-key` so loadMore() can locate a
   specific message element by key for scroll anchoring (#23). The attribute
   survives display:contents (it's a DOM attribute, not a layout property),
   and the wrapper's firstElementChild (the real .message-row) provides the
   geometry getBoundingClientRect needs. */
.chat-msg-row {
  display: contents;
}
/* Chatlog rendering performance: every row OUTSIDE the live tail skips layout
   and paint until it comes near the viewport. An off-screen row then reports
   its ESTIMATE (contain-intrinsic-size) instead of a measured box — that is
   fine for the scroller as a whole, and the one operation that needs a real
   measurement (loadMore's scroll anchoring) reads an element that is on screen
   by construction. `contain-intrinsic-size: auto <estimate>` remembers each
   row's last rendered height, so a row that scrolls back into view does not
   resize the list. The scroll-margin rule below still applies to the tail
   (`is-prev-await-target` sits on a recent row), and the skip only ever
   changes WHEN a box is computed, never the document it produces. */
.chat-msg-row:not(.is-recent) > * {
  content-visibility: auto;
  contain-intrinsic-size: auto 72px;
}
/* The "↑ prev" jump destination (ChatLog.jumpToPrevAwait). The row whose message
   key the handler stored carries this class, so at most ONE row has it; the
   handler then calls scrollIntoView({ block: 'start' }).
   The row is `display: contents` and generates no box, so the breathing room
   must be set on its CHILD, which is the element the browser actually scrolls.
   Keeping the offset in CSS means the scroller owns the final position instead
   of the handler computing one from a rect that may be stale when applied. */
.chat-msg-row.is-prev-await-target > * {
  scroll-margin-bottom: 8px;
}
/* Collapse affordance at the top of the chat log. Rendered only when older
   messages are hidden behind the collapse window (hasCollapsedAbove). The
   button also fires when the user scrolls to the top (onScroll's isNearTop
   path), so this is a secondary, explicit trigger. */
.load-more-row {
  display: flex;
  justify-content: center;
  padding: 4px 0 8px;
}
.load-more-btn {
  background: var(--bg-scroll-btn);
  border: 1px solid var(--border-scroll);
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 12px;
  padding: 4px 14px;
  border-radius: 12px;
  box-shadow: var(--scroll-shadow);
  transition:
    background 0.15s,
    transform 0.15s;
  backdrop-filter: blur(4px);
}
.load-more-btn:hover {
  background: var(--bg-scroll-btn-hover);
  transform: scale(1.04);
}
.scroll-bottom-btn {
  position: sticky;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  width: 38px;
  height: 38px;
  border-radius: 50%;
  background: var(--bg-scroll-btn);
  border: 1px solid var(--border-scroll);
  color: var(--text-secondary);
  cursor: pointer;
  box-shadow: var(--scroll-shadow);
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0 auto;
  transition:
    background 0.15s,
    transform 0.15s;
  backdrop-filter: blur(4px);
}
.scroll-bottom-btn:hover {
  background: var(--bg-scroll-btn-hover);
  transform: translateX(-50%) scale(1.08);
}
.interrupt-row {
  display: flex;
  justify-content: center;
  padding: 12px 16px 8px;
}
.interrupt-btn {
  color: #fff;
  border: none;
  padding: 6px 20px;
  border-radius: 16px;
  cursor: pointer;
  font-size: 13px;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.12);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.interrupt-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
/* RUNNING variant — classic red button + spinning circle, signalling an
   in-progress task the user can stop. */
.interrupt-btn--running {
  background: #ff7875;
}
.interrupt-btn--running:hover:not(:disabled) {
  background: #ff4d4f;
}
.interrupt-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid rgba(255, 255, 255, 0.45);
  border-top-color: #fff;
  border-radius: 50%;
  animation: interrupt-spin 0.8s linear infinite;
  flex-shrink: 0;
}
@keyframes interrupt-spin {
  to {
    transform: rotate(360deg);
  }
}
/* AUTO variant — sky-blue button framing a small "warp jump" scene clipped
   inside it. The button itself is just the clip frame (overflow:hidden); the
   actual effect now lives in two child components:
     • <MeteorField> — the meteor starfield (moves top-right → bottom-left,
       opposite the rocket's flight direction); pauses + detaches its
       listener when not warping.
     • <RocketIcon> — the rocket SVG + exhaust; high-energy exhaust is gated
       on the `warping` prop.
   The button never uses a background-image texture for the effect. */
.interrupt-btn--auto {
  background-color: #38bde8;
  position: relative;
  /* overflow:hidden turns the button into the clip frame for the
     MeteorField and any rocket bob, so meteors/streaks never bleed outside
     the pill. */
  overflow: hidden;
  transition: background-color 0.4s ease;
}
.interrupt-btn--auto:hover:not(:disabled) {
  background-color: #0ea5e9;
}
.interrupt-btn--auto.is-warping {
  background-color: #1e8ab5;
}
/* The absolute-positioned stage that carries <MeteorField>. This lives in
   ChatLog's own scoped tree (not MeteorField's) so the position:absolute;
   inset:0 is guaranteed to apply to this direct child of the button —
   reproducing the original geometry where .warp-field was a bare,
   out-of-flow span filling the whole button. z-index:0 keeps it behind the
   rocket (z-index:1, set in RocketIcon.vue). */
.warp-stage {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
}
</style>
