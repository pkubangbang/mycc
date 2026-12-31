/**
 * triologue/store.ts - Message storage layer for the Triologue facade
 *
 * Owns the conversation history array, token accounting, project context
 * populators, and the defensive sparse-hole filter that guards all message
 * access (DeepSeek provider crashes on undefined entries; Ollama's native
 * binding never reads .role from JS so it masks the issue).
 *
 * Extracted from triologue.ts (Phase 2 of the layered refactor).
 * Behavior is byte-identical: the facade delegates to this class.
 */

import type { Message, ToolCall } from '../../types.js';
import type { Role } from './types.js';
import { estimateTokens, estimateTokensForMessages } from '../../utils/token.js';
import { agentIO } from '../agent-io.js';

/**
 * The marker left in place of a reminder's content once the retention policy
 * drops it (docs/loop/reminder-retention.md §4).
 *
 * It is a self-closing XML-ish tag, NOT prose: the model reads it as a shape,
 * not as a sentence to parse, so a placeholder can never be misread as an
 * instruction (an earlier prose wording was one). The lead prompt teaches the
 * exact same literal in buildOutputBehaviorSection() — keep the two spellings
 * identical, including the space before `/>`.
 */
export const VOID_PLACEHOLDER = '<void />';

/**
 * Message storage layer.
 *
 * Provenance of an infrastructure-injected `brief`: some `brief` round-trips
 * are not the model talking to itself — two producers inject one purely to
 * give it a thinking step: `llm.ts` (empty-output recovery) and `hook.ts`
 * (crossroad). Their `message` is boilerplate ("Let me see what to do next."),
 * so a reader must never treat one as the model's own checkpoint.
 *
 * HOW THE DISTINCTION IS MADE: a property of the MESSAGE. See
 * `Message.synthetic` (types.ts). It is stripped on egress (getFullMessages)
 * so it never reaches a provider or comes back as model output.
 */
export class MessageStore {
  private messages: Message[] = [];
  private tokens: number = 0;
  private sysPrompt: string | null = null;

  // Project context files (in-memory only, not persisted)
  private projectContext: Message[] = [];

  /**
   * Populator registry: functions that produce project-context Message[] pairs.
   * Callers (agent-repl, hook-bootstrap) register closures ONCE at startup.
   * rebuildProjectContext() clears projectContext and re-invokes all populators
   * in registration order, so compact() and clear() can refresh dynamic content
   * (README, mindmap instruction, hook info) without external rebuild calls.
   * Each populator returns a Message[] (typically a user/assistant context pair).
   */
  private populators: Array<() => Message[]> = [];

  /**
   * The last real user query (not system notes).
   * Tracked to preserve user intent during auto-compaction.
   */
  private lastQuery: string = '';

  // === Conversation array access ===

  get length(): number {
    return this.messages.length;
  }

  at(index: number): Message | undefined {
    return this.messages[index];
  }

  /**
   * Copy of the messages from `from` to the end, for a consumer that holds a
   * TRUE-array index (at(), length) and must slice there —
   * getRaw() would shift the index left by the number of sparse holes.
   *
   * Returns a COPY and filters holes, so the store never hands out its mutable
   * backing array: a caller slicing the live array could observe (or hold) a
   * reference that later pushes/truncation mutate underneath it. Out-of-range
   * `from` yields an empty array, so callers need no `Math.min` clamp.
   */
  sliceFrom(from: number): Message[] {
    const result: Message[] = [];
    for (let i = Math.max(0, from); i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m && typeof m === 'object' && m.role) result.push(m);
    }
    return result;
  }

  /**
   * Copy of `[from, to)` in TRUE-array index space, holes filtered — the
   * slice counterpart for a consumer that derived `from`/`to` from at()/length
   * and must NOT re-index through getRaw() (which shifts left by the hole
   * count). Both bounds are clamped; an inverted range yields [].
   */
  sliceRange(from: number, to: number): Message[] {
    const start = Math.max(0, from);
    const end = Math.min(to, this.messages.length);
    const result: Message[] = [];
    for (let i = start; i < end; i++) {
      const m = this.messages[i];
      if (m && typeof m === 'object' && m.role) result.push(m);
    }
    return result;
  }

  /** Last element or undefined (defensive: skips sparse holes) */
  last(): Message | undefined {
    return this.messages[this.messages.length - 1];
  }

  /**
   * Last VALID role, skipping trailing sparse holes (undefined/null/non-object).
   * Defensive walk backwards so a corrupted array tail (e.g. from
   * length-manipulation or restore) cannot crash with
   * "Cannot read properties of undefined (reading 'role')".
   */
  lastRole(): Role | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m && typeof m === 'object' && m.role) return m.role as Role;
    }
    return null;
  }

  /**
   * Defensive raw copy: drops any undefined / null / non-object entry that
   * slipped into `messages` (e.g. via sparse-array length manipulation from
   * wrap-up rollback, TP auto-fixer injection, or session restoration).
   * slicing). Single chokepoint for ALL message access — unguarded raw
   * consumers (hint-round, minifier) that read `.role` /
   * `.content` directly would otherwise throw "Cannot read properties of
   * undefined (reading 'role'/'content')".
   */
  getRaw(): Message[] {
    const result: Message[] = [];
    for (const m of this.messages) {
      if (m && typeof m === 'object' && m.role) result.push(m);
    }
    return result;
  }

  /**
   * Index of the tool result answering call `id` (and optionally `toolName`),
   * searching from `fromIndex`; -1 when none.
   *
   * A provider call id is unique only WITHIN one assistant turn, so an id-only
   * search can bind a call to another tool's result after a replay/reuse.
   * Callers that REWRITE or truncate on the answer must
   * pass the name too and compare against the result's `tool_name`.
   *
   * `fromIndex` is INCLUSIVE: the search starts AT that index. A caller that
   * truncates to `resultIndex + 1` and then rewrites the surviving result must
   * pass `resultIndex` (not `resultIndex + 1`) — after that truncation nothing
   * follows it, so an off-by-one matches nothing and loses the write.
   */
  findToolResultIndex(id: string | undefined, fromIndex = 0, toolName?: string): number {
    if (!id) return -1;
    for (let i = Math.max(0, fromIndex); i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m && m.role === 'tool' && m.tool_call_id === id && (!toolName || m.tool_name === toolName)) return i;
    }
    return -1;
  }

  /** First index strictly after `index` that holds a valid message, or length. */
  firstMessageIndexAfter(index: number): number {
    for (let i = index + 1; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m && typeof m === 'object' && m.role) return i;
    }
    return this.messages.length;
  }

  /**
   * TRUE-array end indices of every COMPLETE batched round-trip containing a
   * `mycc_title` call, in message order — the title anchors used by segment
   * archiving. Pure live-store derivation: never cached, so it stays correct
   * across any number of swaps/replacements (the no-index-drift rule).
   *
   * A batch is 1 assistant message with N tool_calls (one named mycc_title)
   * followed by its N tool results; the anchor is the LAST tool result's index.
   * A batch whose results have NOT all landed is INCOMPLETE and contributes no
   * anchor — an incomplete batch cannot bound a segment, and publishing its
   * assistant index as an "end" is indistinguishable from a real end (the
   * defect peer review flagged).
   */
  titleAnchorEnds(): number[] {
    const result: number[] = [];
    for (let i = 0; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
      const calls = m.tool_calls as ToolCall[];
      if (!calls.some((tc) => tc.function?.name === 'mycc_title')) continue;
      const announced = new Set(calls.map((tc) => tc.id).filter(Boolean));
      const answered = new Set<string>();
      let end = i;
      // Walk the batch's OWN results: a following batch's results may be
      // adjacent (role 'tool' too), so membership by call id — not role — is
      // what stops the walk.
      for (let j = i + 1; j < this.messages.length; j++) {
        const r = this.messages[j];
        if (!r || r.role !== 'tool' || !r.tool_call_id || !announced.has(r.tool_call_id)) break;
        answered.add(r.tool_call_id);
        end = j;
      }
      if (announced.size > 0 && answered.size === announced.size) result.push(end);
    }
    return result;
  }

  /**
   * Role-parity violations of a WHOLE conversation array, as human-readable
   * reasons (empty = parity holds). Static because the array being checked is
   * not necessarily this store's contents:
   *
   *  - an entry that is not a message;
   *  - a `tool` result whose call id no assistant announced (dangling result);
   *  - an assistant call id with no result (a batch cut mid-flight);
   *  - an array not ending on `tool` (the resume invariant: the next real turn
   *    must be a natural tool → assistant transition);
   *  - an empty array.
   *
   * Used for the FULL-replacement path (the summary triple installed alone) —
   * that array must satisfy the provider's batch contract end to end.
   *
   * A SEGMENT splice is NOT checked with this predicate: its tail is a legal
   * conversation SUFFIX by construction (the splice point is the end of a
   * complete batch), and a suffix may legitimately carry an OPEN batch, which
   * this array-level rule reports as "unanswered". See headViolations().
   *
   * Answers are consumed POSITIONALLY per assistant row via a per-row pending
   * set, not one flat id set: a restored/replayed session carries call ids that
   * repeat across turns, so a flat set would let a mid-batch tail pass.
   */
  static parityViolations(messages: Message[]): string[] {
    const reasons: string[] = [];
    let pending: Set<string> | undefined;
    for (const m of messages) {
      if (!m || typeof m !== 'object' || typeof m.role !== 'string') {
        reasons.push('entry is not a message');
        continue;
      }
      if (m.role === 'assistant') {
        // New assistant row: the previous row's calls are final.
        if (pending !== undefined && pending.size > 0) {
          for (const id of pending) reasons.push(`unanswered tool call ${id}`);
        }
        pending = new Set<string>();
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls as ToolCall[]) {
            if (tc.id) pending.add(tc.id);
          }
        }
      } else if (m.role === 'tool') {
        const id = m.tool_call_id;
        if (!id || pending === undefined || !pending.has(id)) {
          reasons.push(`dangling tool result ${id ?? '(no id)'}`);
        } else {
          pending.delete(id);
        }
      } else if (pending !== undefined && pending.size > 0) {
        // A user/system row interposed inside a batch: same violation as above.
        for (const row of pending) reasons.push(`unanswered tool call ${row}`);
        pending = undefined;
      }
    }
    if (pending !== undefined && pending.size > 0) {
      for (const id of pending) reasons.push(`unanswered tool call ${id}`);
    }
    if (messages.length === 0) reasons.push('empty candidate');
    const last = messages[messages.length - 1];
    if (messages.length > 0 && last?.role !== 'tool') {
      reasons.push(`last role is '${last?.role}', expected 'tool'`);
    }
    return reasons;
  }

  /**
   * Role-parity violations of a REPLACEMENT HEAD — the summary triple that will
   * be prepended to the live tail by a segment splice.
   *
   * The head stands alone: it must be a complete round-trip ending on `tool`
   * (so the next real turn is a natural tool → anything transition), with every
   * announced call answered INSIDE the head and no answer to a call announced
   * outside it. The tail is deliberately NOT inspected — it is a legal suffix
   * by construction, and it may carry an open batch by design.
   */
  static headViolations(head: Message[]): string[] {
    return MessageStore.parityViolations(head);
  }

  /**
   * The anchor to archive up to for a title call whose assistant message sits
   * at `currentTitleAssistantIndex`: the last COMPLETE title batch that ends
   * strictly before that index. A skip is never permanent — the next trigger
   * still finds the previous anchor, not the newest title.
   */
  previousTitleAnchorEnd(currentTitleAssistantIndex: number): number | undefined {
    const ends = this.titleAnchorEnds();
    for (let k = ends.length - 1; k >= 0; k--) {
      if (ends[k] < currentTitleAssistantIndex) return ends[k];
    }
    return undefined;
  }

  /**
   * REWRITE (in place) the tool result answering call `id` to `content`.
   *
   * Used to rewrite a brief result in place (e.g. a section appended to it),
   * not appended as a new message. In place, because the assistant→tool pairing
   * must not change — position, `tool_call_id` and `tool_name` stay as the
   * provider saw them. Returns false (modifying nothing) when no result exists.
   *
   * `fromIndex` matters: a call id is unique only within one assistant turn, so
   * a restored or replayed history can carry the SAME id on two `brief` calls.
   * A search from 0 would then find the OLDER result and write the note into it.
   * Callers that already resolved the target pass its index, so the write lands
   * on the occurrence they resolved and on nothing else.
   */
  rewriteToolResult(id: string | undefined, content: string, fromIndex = 0): boolean {
    const i = this.findToolResultIndex(id, fromIndex);
    if (i < 0) return false;
    this.messages[i].content = content;
    return true;
  }

  push(message: Message): void {
    this.messages.push(message);
  }

  /** Direct array-length truncation (wrap-up rollback). Instant and race-free. */
  truncateTo(mark: number): void {
    this.messages.length = mark;
  }

  replaceAll(messages: Message[]): void {
    this.messages = messages;
  }

  // === Token accounting ===

  get tokenCount(): number {
    return this.tokens;
  }

  incrementTokenCount(message: Message): void {
    const increment = estimateTokens(message);
    this.tokens += increment;
    agentIO.verbose('triologue', `Token count: ${this.tokens} (+${increment} from ${message.role})`);
  }

  recomputeTokenCount(): void {
    // Measure the HOLE-FILTERED view: `messages` can hold `undefined` entries
    // after a wrap-up rollback (see the sparse-hole note above), and
    // estimateTokens dereferences `message.content`.
    this.tokens = estimateTokensForMessages(this.getRaw());
  }

  /**
   * Blank the CONTENT of every note whose `meta.topic` is `topic`, keeping the
   * newest `keepNewest` rows (0 = blank them all). Called by the COLLECT-owned
   * retention sweep (docs/loop/reminder-retention.md §4).
   *
   * Two hard rules, both enforced by construction here:
   *
   * 1. MUTATE `content` IN PLACE — never replace a row. The segment archiver
   *    fingerprints the boundary MESSAGE OBJECT and aborts an archive when
   *    `messageAt(anchorEnd) !== fingerprint.msg`, so a fresh object per
   *    blanked row would silently turn the next queued archive into "store
   *    changed during summarization".
   * 2. Walk the TRUE array (`this.messages`) and this array ONLY. The provider
   *    view aliases project-context rows when no extra keys are present, so
   *    sweeping `getFullMessages()` would rewrite the cache-stable prefix.
   *
   * The placeholder keeps the original `[CATEGORY] ` prefix: hint-round's
   * analyzer filters on it, and a blanked row must never look like model text.
   * Everything after that prefix is `VOID_PLACEHOLDER` — the topic is NOT
   * echoed, so a blanked row carries no name a reader could mistake for a
   * live subject (and the text is identical for every policy).
   *
   * @returns the number of rows blanked (0 = no-op, caller may skip recompute).
   */
  blankNotesByTopic(topic: string, keepNewest: number): number {
    const candidates: Message[] = [];
    for (const m of this.messages) {
      if (m && typeof m === 'object' && m.role === 'user' && m.meta?.topic === topic) candidates.push(m);
    }
    // `keepNewest` newest survive; everything older is blanked. For a
    // state-triggered producer this is exactly "the newest copy is current".
    const toBlank = keepNewest > 0 ? candidates.slice(0, Math.max(0, candidates.length - keepNewest)) : candidates;
    let blanked = 0;
    for (const m of toBlank) {
      if (this.blankAt(this.messages.indexOf(m))) blanked++;
    }
    return blanked;
  }

  /**
   * EVICT the stale copies of `topic`, keeping the newest `keepNewest`.
   * This is the `zero` retention primitive: the stale row stops being carried
   * at all, instead of being carried as a tombstone. Called by the
   * COLLECT-owned retention sweep (docs/loop/reminder-retention.md §4).
   *
   * WHY A HOLE AND NOT `splice()`: every consumer that can outlive a pass
   * (wrap-up rollback marks, title anchors, compaction cursors, segment-archive
   * fingerprints) holds a TRUE-array index. A splice shifts every later index
   * and silently retargets those anchors; `messages[i] = undefined` keeps the
   * length and all surviving indices exactly where they were, and the read
   * paths (getRaw/sliceFrom/sliceRange/lastRole/at) already filter holes.
   *
   * NEIGHBOUR GUARD: removing a row can leave two `assistant` messages adjacent,
   * which strict providers reject and tp-fix "recovers" by injecting fake tool
   * results. When the nearest live neighbours on BOTH sides are `assistant`,
   * the row is BLANKED (in place) instead of evicted — eviction is only taken
   * when it is structurally invisible.
   *
   * @returns counts of rows evicted vs blanked by the fallback (0/0 = no-op).
   */
  evictNotesByTopic(topic: string, keepNewest: number): { evicted: number; blanked: number } {
    const candidates: number[] = [];
    for (let i = 0; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m && typeof m === 'object' && m.role === 'user' && m.meta?.topic === topic) candidates.push(i);
    }
    const stale = keepNewest > 0 ? candidates.slice(0, Math.max(0, candidates.length - keepNewest)) : candidates;
    let evicted = 0;
    let blanked = 0;
    for (const idx of stale) {
      const m = this.messages[idx];
      if (!m) continue;
      const before = this.neighbourRole(idx, -1);
      const after = this.neighbourRole(idx, 1);
      if (before === 'assistant' && after === 'assistant') {
        if (this.blankAt(idx)) blanked++;
        continue;
      }
      // Sparse hole, not splice: length and every surviving TRUE index stay
      // put (wrap-up marks, title anchors, compaction cursors, archive
      // fingerprints), and all read paths already filter holes. An assignment
      // (not `delete`) because the array is typed `Message[]`; the hole-filter
      // paths treat an `undefined` slot exactly like a missing one.
      this.messages[idx] = undefined as unknown as Message;
      evicted++;
    }
    return { evicted, blanked };
  }

  /** Role of the nearest live (non-hole) message in `dir` from `index`. */
  private neighbourRole(index: number, dir: -1 | 1): Role | null {
    for (let i = index + dir; i >= 0 && i < this.messages.length; i += dir) {
      const m = this.messages[i];
      if (m && typeof m === 'object' && m.role) return m.role as Role;
    }
    return null;
  }

  /**
   * In-place tombstone of the row at `index`; true when it actually changed.
   *
   * The ONLY writer of the blanked shape: `[CATEGORY] <void />`, built from
   * the row's own prefix so a prefix-reading consumer (hint-round's analyzer,
   * restoration's readback) still classifies it. Idempotent — a row already
   * carrying the placeholder reports no change, so a second sweep in the same
   * round reclaims nothing and skips the token recount.
   */
  private blankAt(index: number): boolean {
    const m = this.messages[index];
    if (!m) return false;
    const content = typeof m.content === 'string' ? m.content : '';
    const prefix =
      content.startsWith('[') && content.indexOf('] ') > 0 ? content.slice(0, content.indexOf('] ') + 2) : '';
    const placeholder = `${prefix}${VOID_PLACEHOLDER}`;
    if (m.content === placeholder) return false;
    m.content = placeholder;
    return true;
  }

  resetTokenCount(): void {
    this.tokens = 0;
  }

  // === System prompt ===

  setSystemPrompt(prompt: string): void {
    this.sysPrompt = prompt;
  }

  get systemPrompt(): string | null {
    return this.sysPrompt;
  }

  // === Last user query ===

  setLastUserQuery(content: string): void {
    this.lastQuery = content;
  }

  get lastUserQuery(): string {
    return this.lastQuery;
  }

  // === Project context populators ===

  registerPopulator(fn: () => Message[]): () => void {
    this.populators.push(fn);
    return () => {
      const idx = this.populators.indexOf(fn);
      if (idx !== -1) this.populators.splice(idx, 1);
    };
  }

  rebuildProjectContext(): void {
    this.projectContext = [];
    for (const populator of this.populators) {
      try {
        const produced = populator();
        if (Array.isArray(produced)) {
          for (const m of produced) {
            if (m && typeof m === 'object' && m.role) this.projectContext.push(m);
          }
        }
      } catch (err) {
        agentIO.brief('error', 'triologue', `project-context populator failed: ${(err as Error).message}`);
      }
    }
  }

  /**
   * The system-prompt contributor to the full request, as a one-element array
   * (empty when no system prompt is set). Used by token-budget accounting so
   * the system prompt can be measured independently of the conversation.
   */
  getSystemMessages(): Message[] {
    return this.sysPrompt ? [{ role: 'system', content: this.sysPrompt }] : [];
  }

  /**
   * The OUTBOUND conversation segment: what the provider sees of the
   * conversation, minus system prompt and project context.
   *
   * It is now plain `getRaw()`: stale notes are no longer projected away at
   * read time — the COLLECT-owned retention sweep blanks their content in
   * place, so the true text IS what the provider sees
   * (docs/loop/reminder-retention.md). The method is kept because /token
   * accounts through it and because it names the distinction in one place if
   * a read-time projection ever returns.
   */
  getConversationForProvider(): Message[] {
    return this.getRaw();
  }

  /**
   * The project-context contributor to the full request (README, mindmap
   * instructions, platform/calendar, hook info, …), filtered defensively.
   * Used by token-budget accounting so projectContext can be measured apart
   * from the system prompt and the conversation.
   */
  getProjectContextMessages(): Message[] {
    const result: Message[] = [];
    for (const m of this.projectContext) {
      if (m && typeof m === 'object' && m.role) result.push(m);
    }
    return result;
  }

  /**
   * Full message view for LLM calls: system prompt + project context +
   * filtered conversation. Same defensive filtering as getRaw().
   *
   * This is the OUTBOUND path (llm.ts retryChat, explorer-agent, esc-wrap-up),
   * so every message is passed through {@link toProviderMessage}, which keeps
   * ONLY the provider-visible fields (PROVIDER_MESSAGE_KEYS) and drops
   * everything else — including the in-memory-only `synthetic` marker
   * (types.ts). Filtering on egress rather than on ingress keeps the mark
   * readable while guaranteeing it never reaches a provider — and so can never
   * be echoed back as model output. It is an ALLOW-list, not a deny-list: a
   * future internal field is excluded by default instead of having to be
   * remembered here.
   */
  getFullMessages(): Message[] {
    const result: Message[] = [];

    if (this.sysPrompt) {
      result.push({ role: 'system', content: this.sysPrompt });
    }

    // Inject project context (README, mindmap instructions, etc.)
    for (const m of this.projectContext) {
      if (m && typeof m === 'object' && m.role) result.push(toProviderMessage(m));
    }

    // Conversation history. No read-time projection here: the retention sweep
    // already blanked stale notes in place, so this is a straight allow-list
    // pass (docs/loop/reminder-retention.md §4.1).
    for (const m of this.messages) {
      if (m && typeof m === 'object' && m.role) result.push(toProviderMessage(m));
    }

    return result;
  }
}

/**
 * The fields a provider may see — an ALLOW-LIST, not a deny-list.
 *
 * The payload is rebuilt from these keys only, so any runtime-only field is
 * dropped BY DEFAULT, including ones added later: `synthetic` (infrastructure
 * provenance, types.ts), `hook_name` (minifier attribution), `imageMime`
 * (multimodal hint), transcript envelope fields (`kind`, `user_origin`,
 * `timestamp`), and the extended `Message.tool_call_id` / `reasoning_content`
 * … which DO belong to the wire and are listed here explicitly.
 *
 * A deny-list was the earlier shape (strip `synthetic`, spread the rest). It
 * is strictly weaker: every new internal field silently starts reaching the
 * model unless someone remembers to exclude it, and a leaked marker can be
 * imitated as model output — the same forgery hazard that ruled out a flag
 * inside `arguments`. With an allow-list a forgotten field is merely absent
 * from the payload, which is observable, rather than leaking.
 *
 * Keys cover BOTH provider shapes this runtime talks to:
 *   - ollama: role, content, thinking, images, tool_calls, tool_name
 *   - deepseek (engine/deepseek.ts normalizeMessage): + tool_call_id,
 *     reasoning_content, imageMime (data-URL media type for `images[]`)
 */
const PROVIDER_MESSAGE_KEYS = [
  'role',
  'content',
  'thinking',
  'images',
  'tool_calls',
  'tool_name',
  'tool_call_id',
  'reasoning_content',
  'imageMime'
] as const;

const PROVIDER_MESSAGE_KEY_SET: ReadonlySet<string> = new Set<string>(PROVIDER_MESSAGE_KEYS);

/**
 * Project a message onto the provider-visible fields, dropping everything
 * else.
 *
 * Returns the SAME object when it carries no extra key, so the common case
 * allocates nothing (this runs per message on every LLM call).
 */
function toProviderMessage(m: Message): Message {
  const hasExtra = Object.keys(m).some((k) => !PROVIDER_MESSAGE_KEY_SET.has(k));
  if (!hasExtra) return m;
  const out: Record<string, unknown> = {};
  for (const key of PROVIDER_MESSAGE_KEYS) {
    const value = (m as unknown as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = value;
  }
  return out as unknown as Message;
}
