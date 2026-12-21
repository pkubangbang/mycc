/**
 * types.ts - Shared type definitions for the coding agent
 */

import type { ChildProcess } from 'child_process';
import type { JSONSchema7 } from 'json-schema';
import type { ProviderMessage, ProviderToolCall, WebFetchResponse, WebSearchResult } from './engine/provider-types.js';
import type { Mindmap } from './mindmap/types.js';
import type { Condition } from './hook/conditions.js';
import type { ValidationResult } from './hook/condition-validator.js';
import type { AutoCommitEntry } from './loop/auto-state.js';
import type { CrossroadCardWire } from './loop/crossroad-card.js';
import type { VisionDescription } from './utils/vision-schema.js';
import type { VisionFrame } from './utils/vision-frame.js';

// ============================================================================
// Ollama Type Extensions
// ============================================================================

/**
 * Extended ToolCall with id property
 * Ollama returns tool calls with unique IDs that need to be echoed back in tool responses
 */
export interface ToolCall extends ProviderToolCall {
  id: string;
}

/**
 * Categories for system-generated notes added to the conversation.
 * These are injected by the agent system (not from the actual user) via
 * `triologue.note(category, message, hookName?, topic?)`, which stores them as
 * role:'user' messages with a `[CATEGORY]` prefix baked into the content.
 * Retention is NOT decided by the category: it is decided by `meta.topic` and
 * the COLLECT-owned registry (docs/loop/reminder-retention.md §3).
 *
 * NOTE — Hardcoded content prefixes (NOT NoteCategory values):
 * Several `[UPPERCASE]` prefixes appear in the conversation as string literals
 * baked directly into message content, bypassing note(). They are kept here as
 * a reference so readers don't mistake them for missing categories:
 *   - `[WRAP_UP]`   — triologue.beginWrapUp() (triologue.ts)
 *   - `[COMPACT]`   — compaction summary header
 *   - `[Hook: <name>]` — hook block messages (hook-executor.ts, sequence.ts)
 *   - `[Project Context - ...]`, `[Hooks Pending]`, `[System]`, `[DUMPED TOOL RESULT]`
 *                   — project-context injection + longtext dump headers (triologue.ts)
 * These intentionally stay as raw strings because they carry dynamic payload
 * (skill names, file paths, tool names) or live on role:'tool' messages,
 * neither of which fits the static note() category model.
 */
export type NoteCategory =
  /**
   * Periodic, content-recomputable nudges re-emitted by COLLECT: team snapshot,
   * todo nudge, brief nudge, worktree nudge. A later COLLECT reproduces an
   * equivalent note, so a stale one carries no information the model cannot
   * recover. This is the ONLY foldable category — see
   * docs/loop/note-taxonomy.md §3/§4 before adding a second or migrating a
   * producer into it.
   *
   * CAREFUL: the lead path uses NUDGE; teammate workers still use REMINDER for
   * their equivalent nudges (teammate-worker.ts). That split is the ONLY thing
   * keeping folding off the teammate path — the fold is not structurally
   * excluded there (§7). Migrating a teammate nudge to NUDGE turns folding on.
   */
  | 'NUDGE'
  /**
   * One-shot reminders on the lead path: user steering, uploaded files,
   * hand-over output, uploads from an interrupted run. NOT foldable — dropping
   * one loses user direction or a live file reference permanently.
   *
   * On the teammate path this also carries periodic nudges, which is a
   * historical accident, not a definition. They survive folding only because
   * of the category, so keep them here deliberately.
   */
  | 'REMINDER'
  /**
   * DEPRECATED — still in the union only so historical sessions, journals and
   * fixtures that contain a literal `[TODO_STATE]` row keep type-checking.
   * Nothing emits it any more: the live list is a `NUDGE` note with
   * `meta.topic === 'todo'`, retained by the COLLECT-owned sweep
   * (docs/loop/reminder-retention.md).
   */
  | 'TODO_STATE'
  /** Problem analysis hints generated during confusion */
  | 'HINT'
  /** Critical notifications requiring immediate attention (ESC interrupts) */
  | 'URGENT'
  /** System-level notifications: mode changes, errors, auto-claimed issues, team status, timeouts */
  | 'SYSTEM'
  /** Inter-agent mail messages */
  | 'MAIL';

/**
 * Extended Message with tool response fields
 * - tool_name: the function name (Ollama API field)
 * - tool_call_id: hidden ID from agent's chat response (for alignment tracking)
 * - hook_name: for user-role messages injected by hooks, the originating hook skill name
 *   (used by the minifier to emit ux[hook-name]| and attribute the note to its source)
 */
export interface Message extends ProviderMessage {
  reasoning_content?: string;
  tool_call_id?: string;
  hook_name?: string;
  /**
   * Infrastructure-injected message, not model-authored.
   *
   * Same idea as the `synthetic` flag agentIO.brief carries: it marks provenance
   * as a property OF THE MESSAGE, set by the producer that created it. It is
   * deliberately NOT a field inside `arguments` — arguments are model-authored
   * and this runtime never validates them against `input_schema`, so a model
   * echoing such a flag would disqualify its own brief as a checkpoint — and
   * it is not inferred from a call-id convention either, which would be an
   * invented string that drifts.
   *
   * Readers treat this on the assistant message carrying the `brief` call
   * (llm.ts empty-output recovery, hook.ts crossroad) as infrastructure noise,
   * not as the model's own checkpoint. The compaction resume brief is NOT
   * marked — it is genuine context and must stay readable.
   */
  synthetic?: boolean;
  /**
   * Retention identity of a system note, set ONLY by `triologue.note()`'s
   * `topic` argument. A `[CATEGORY] ` prefix says what a note IS; a topic says
   * what a note is ABOUT, which is what decides how long it may live —
   * `[NUDGE]` alone carries the todo list, the peer routing block, the brief
   * reminder, the worktree reminder and the team snapshot, and those five
   * lifetimes differ. See docs/loop/reminder-retention.md.
   *
   * IN-MEMORY ONLY. It is dropped on provider egress (PROVIDER_MESSAGE_KEYS is
   * an allow-list) and stripped at both persistence boundaries
   * (transcript writer, compaction snapshot), so a restored session carries no
   * topic and its rows are never swept. A note with no topic is `keep` by
   * construction.
   */
  meta?: { topic?: string };
}

// ============================================================================
// Tool Definitions
// ============================================================================

/**
 * Result of asking the user (or auto-replying) a question.
 *
 * `question` is the original query (self-describing), `answer` is the
 * resolved string (what callers used to get directly), `reason` explains
 * why this answer was given (e.g. "Auto mode: answered with onEsc default
 * ('n')"), and `source` is who produced the answer — currently `'user'`
 * (a human typed it) or `'auto'` (auto mode short-circuited the prompt).
 *
 * Consumers that need to distinguish a by-design auto-rejection from a real
 * user "No" check `source === 'auto'` instead of calling `ctx.core.getAuto()`,
 * so the detection travels with the answer itself.
 */
export interface AskResult {
  question: string;
  answer: string;
  reason: string;
  source: 'user' | 'auto';
}

/**
 * Tool definition format - tools export this interface
 * @see src/tools/bash.ts for example
 */
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: JSONSchema7;
  scope: string[]; // e.g., ['main', 'child', 'bg']
  /**
   * Third argument is the cancellation signal. It is REQUIRED, and every tool
   * must forward it to any long-running I/O it performs. An optional signal
   * made dropped wiring compile silently (a teammate path once passed
   * nothing and every web call became uncancellable), so the contract now
   * forces each execution host to supply one — the lead's ESC controller or
   * a child's process cancel token (src/loop/cancel-token.ts).
   */
  handler: (ctx: AgentContext, args: Record<string, unknown>, signal: AbortSignal) => string | Promise<string>;
}

/**
 * Tool definition for Ollama API
 * Matches the Ollama library's Tool interface
 */
export interface Tool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type?: string;
      $defs?: unknown;
      items?: unknown;
      required?: string[];
      properties?: Record<
        string,
        {
          type?: string | string[];
          items?: unknown;
          description?: string;
          enum?: unknown[];
        }
      >;
    };
  };
}

/**
 * Tool scope - different tools available in different contexts
 */
export type ToolScope = 'main' | 'child';

/**
 * The scope the lead's own loop runs in. `AgentStateMachine` and
 * `getToolsForScope(LEAD_SCOPE)` must agree: when the tool list sent to the
 * provider and the scope the loop reports drift apart, the maintainer's fork
 * asks for a different schema set than the main request cached and silently
 * loses the prompt-cache hit. One constant so they cannot drift.
 */
export const LEAD_SCOPE: ToolScope = 'main';

/**
 * Result from cached image reading via readPictureCached.
 * Contains accumulated [focus, description] pairs and a cache token (M).
 * The cache token encodes the current state of the cache entry (which focuses
 * have been accumulated). Pass it back to readPictureCached to add a new focus.
 */
export interface PictureResult {
  /**
   * Accumulated focus pairs. `description` is the structured vision contract
   * (prose, confidence 0..10, disclaimer, annotations), so a cache hit carries
   * the same trust metadata as a fresh vision call.
   */
  pairs: Array<{ focus: string; description: VisionDescription }>;
  cacheToken: string;
  /**
   * Geometry of the image behind these descriptions (original vs the pixels
   * actually sent to the vision model), when the parent could measure it.
   *
   * Not cached with the pairs: it is a property of the file on disk, cheap to
   * recompute, and a cache entry written before this field existed must not
   * hand back a stale or absent frame.
   */
  frame?: VisionFrame;
}

// ============================================================================
// Mailbox
// ============================================================================

/**
 * Mailbox message
 */
export interface Mail {
  id: string;
  from: string;
  title: string;
  content: string;
  issueId?: number;
  timestamp: Date;
}

// ============================================================================
// Todo
// ============================================================================

/**
 * Todo item - temporary checklist
 */
export interface TodoItem {
  id: number; // Unique identifier (auto-assigned on creation)
  name: string;
  done: boolean;
  note?: string;
  hash: string; // SHA256(name|done|note), first 8 hex chars — integrity signature
  /**
   * Pinned todos are NOT dropped when they are completed: whereas a regular
   * (non-pinned) item is ruled out the moment it is marked done, a pinned one
   * persists as a long-term reminder. Set via `todo_pinning` tool.
   * The hash does NOT include this field — pinned/preventStop are managed
   * through `todo_pinning`, which itself requires the current hash, so the
   * anti-hallusion guarantee is preserved.
   */
  pinned?: boolean;
  /**
   * Natural-language STOP-GUARD condition for a pinned todo. While it holds,
   * the agent may not finish its turn: STOP evaluates every pending guard in
   * one batched `forkChat` and, when one holds, routes back to COLLECT with a
   * SYSTEM note instead of reaching PROMPT.
   *
   * The guard is a STATEMENT about the state the work must reach (e.g. "the
   * migration has been rolled back and verified"), not a reminder to be
   * reopened — that is why it replaced the old `reactivate` field: reopening a
   * todo changed nothing about whether the turn could end.
   */
  preventStop?: string;
  /**
   * Lineage ring of previous integrity hashes (cap 3, oldest dropped first).
   * Read-only metadata: every time a field in the hash signature (name|done|note)
   * changes and the hash is recomputed, the OLD hash is pushed here before the
   * new one is assigned. It lets `todo_update` resolve a stale hash the LLM still
   * holds to the CURRENT item and emit a warm hint with the current hash —
   * WITHOUT accepting the stale write (the integrity gate is unchanged; this
   * ring is observation-only).
   *
   * `pinTodo` does NOT recompute the hash, so it never pushes here.
   */
  previousHashes?: string[];
}

// ============================================================================
// Issue (Persisted Task)
// ============================================================================

/**
 * Issue status
 *
 * Lifecycle: draft → (pending | in_progress) → completed/failed/abandoned
 *
 * `draft` is the initial state after issue_create. A draft issue is NOT
 * visible to teammates for auto-claim (enterIdleState only claims `pending`).
 * The lead finalizes the issue during the draft phase (optionally adding
 * comments, blockages) and then either:
 *   - issue_claim(id, owner) → transitions directly to in_progress (assigned)
 *   - issue_publish(id)      → transitions to pending (open for auto-claim)
 */
export type IssueStatus = 'draft' | 'pending' | 'in_progress' | 'completed' | 'failed' | 'abandoned';

/**
 * Comment on an issue
 */
export interface IssueComment {
  poster: string; // 'system' for system messages, or agent name
  content: string;
  timestamp: Date;
}

/**
 * Issue - persisted task with blocking relationships
 */
export interface Issue {
  id: number;
  title: string;
  content: string;
  status: IssueStatus;
  owner?: string;
  blockedBy: number[]; // IDs of blocking issues
  blocks: number[]; // IDs of blocked issues
  comments: IssueComment[];
  createdAt: Date;
}

// ============================================================================
// Skill
// ============================================================================

/**
 * Skill - loaded from markdown files
 */
export interface Skill {
  name: string;
  description: string;
  keywords: string[];
  content: string;
  when?: string; // Natural language hook condition
  sourceFile?: string; // Source file path (relative to skills dir)
  /** Declares this skill CAN be run as a daemon service via `--daemon <name>`.
   *  Absent → not a service. */
  service?: boolean;
  /** Cron expression (e.g. "0/10 * * * *", slash-star-10) for scheduled
   *  self-nudge mail when running as a daemon. Absent with `service: true` →
   *  passive daemon (stays alive, triggered only by external mail_to). */
  service_cron?: string;
}

// ============================================================================
// Background Task
// ============================================================================

/**
 * Background task status
 */
export type BgTaskStatus = 'running' | 'completed' | 'failed' | 'killed';

/**
 * Background task - running bash command
 */
export interface BgTask {
  pid: number;
  command: string;
  startTime: Date;
  status: BgTaskStatus;
  output?: string;
  /**
   * True once the task's stdio streams have been finalized — i.e. the bounded
   * post-exit drain settled (whichever of the child's 'close' event, i.e. all
   * stdio streams closed, or the armExitDrain grace deadline after 'exit'
   * fired first), meaning no further stdout/stderr data can arrive and
   * `output` is complete.
   *
   * This is deliberately SEPARATE from `status`: `status` leaves 'running' as
   * soon as the PROCESS exits ('exit'), but a grandchild may still hold the
   * inherited stdio pipes open and emit trailing output after that. `bg_await`
   * must wait for `outputFinalized` before it can honestly promise the
   * "accumulated task output". For a task that was killed mid-flight, 'close'
   * may never fire, so `output` is whatever was captured at kill time.
   *
   * Optional so internally-seeded/test tasks without a real process are fine.
   */
  outputFinalized?: boolean;
}

// ============================================================================
// Worktree
// ============================================================================

/**
 * WorkTree - a git worktree found under `.worktrees/`
 *
 * Queried live from `git worktree list --porcelain` — there is no JSON
 * persistence and no agent identity attached. The `name` field is derived from
 * `path.basename(path)` and only labels the entry for the cleanup nudge.
 */
export interface WorkTree {
  name: string; // path basename; conventionally the teammate name
  path: string; // worktree path
  branch: string; // branch name
}

// ============================================================================
// Teammate
// ============================================================================

/**
 * Teammate status.
 *
 * `failed` is a CRASH (non-zero exit / process error), distinct from
 * `shutdown` (a clean exit). Without the distinction a crashed teammate is
 * reported to the user as "finished".
 */
export type TeammateStatus = 'working' | 'idle' | 'holding' | 'shutdown' | 'failed';

/**
 * Reason `awaitTeammates` stopped waiting.
 *
 * The unified wait primitive returns a typed reason instead of a bare
 * boolean, so callers (STOP, AWAIT, the `tm_await` tool) can pick the next
 * state machine node deterministically:
 *   - 'all done'  — target teammate(s) reached idle/shutdown (finished)
 *   - 'failed'    — a teammate CRASHED: it stopped without finishing. Checked
 *                   before 'all done' (both fire when nothing is working) so a
 *                   crash is never reported as completion.
 *   - 'holding'   — a teammate is blocked on a question for a human
 *   - 'mail'      — new mail arrived in the lead's mailbox (teammate OR peer)
 *   - 'steering'  — a WebUI steering note was queued by the user
 *   - 'esc'       — the user pressed ESC (neglected mode)
 *   - 'timeout'   — the max-wait safety valve fired
 *
 * Callers restrict which reasons break the wait via the `reasons` option
 * (default: all reasons, 'failed' included). This list describes TEAMMATE
 * EVENTS, not user interrupts: 'esc' breaks the wait regardless of the list,
 * because awaitTeammates polls isNeglectedMode() FIRST each tick and returns
 * 'esc' whenever neglected mode is set — the user-interrupt (停止) is a
 * preemptive, out-of-band signal, never a thing the caller can "not accept".
 * STOP passes the full teammate-event set with a short `timeoutMs` (a bounded
 * interactive wait); AWAIT excludes 'all done'/'timeout' (an unbounded wait
 * for new events) but keeps 'failed'. In AUTO mode STOP skips its own wait
 * entirely and lets AWAIT own the teammate-event wait.
 *
 * Asymmetry worth knowing: an UNSCOPED wait (no `name`) keeps blocking for the
 * full `timeoutMs` while ANY teammate is still working, so one crash is not
 * reported until the other teammates finish or the timeout fires. Scope the
 * wait with `name` to hear about that teammate's crash right away.
 */
export type TeammateWaitReason = 'all done' | 'failed' | 'holding' | 'mail' | 'steering' | 'esc' | 'timeout';

/**
 * Why a teammate stopped working, when it did so without crashing.
 *
 * `status = 'idle'` alone is AMBIGUOUS: a teammate goes idle both when its
 * phase finished and when it gave up (no-tool-call cap, empty-turn cap). The
 * lead's wait primitive reports the same `'all done'` for both, so without this
 * field a failed phase is reported as a completed one — a WRONG answer, which
 * the lead does not think to question, rather than a missing one.
 *
 * Written by the worker immediately before `enterIdleState()`, carried on the
 * teammate record, and consumed by `tm_await`'s receipt.
 */
export type TeammateTerminalReason = 'completed' | 'blocked' | 'gave_up';

/**
 * Whether the mail carrying the terminal report actually reached the lead's
 * mailbox — a SEPARATE dimension from {@link TeammateTerminalReason}.
 *
 * Execution outcome answers "what did the worker decide about its work";
 * delivery answers "did the lead receive the report". Collapsing them into one
 * field would lose one of the two: a phase can complete and still have its
 * report lost, and the lead must never read that as a delivered result.
 *
 * `'failed'` means `ctx.team.mailTo` threw while appending the mailbox file,
 * so nothing is on disk. A worker that never reported (crash, clean exit)
 * leaves this field absent.
 */
export type TeammateDelivery = 'delivered' | 'failed';

/**
 * Teammate - child process agent
 */
export interface Teammate {
  name: string;
  role: string;
  status: TeammateStatus;
  /** Set when the teammate reached a terminal state it can explain (see
   *  {@link TeammateTerminalReason}). Absent while working, or on a
   *  crash/clean-exit where `status` already says what happened. */
  terminalReason?: TeammateTerminalReason;
  /** Whether the report for that terminal state reached the lead (see
   *  {@link TeammateDelivery}). Travels with `terminalReason`: both describe
   *  the SAME phase and are cleared together. */
  terminalDelivery?: TeammateDelivery;
  process?: ChildProcess;
  prompt?: string;
  createdAt: Date;
}

/**
 * The row shape `TeamModule.getTeammate` / `listTeammates` return.
 *
 * A row carrying `status: 'idle'` together with `terminalReason` is a FINISHED
 * phase whose outcome is known; `'idle'` alone means the teammate is resting
 * between phases and nothing should be concluded from it.
 */
export interface TeammateRow {
  name: string;
  role: string;
  status: TeammateStatus;
  terminalReason?: TeammateTerminalReason;
  terminalDelivery?: TeammateDelivery;
}

/**
 * One phase END observed during a wait, as recorded by the parent at the
 * moment it arrived.
 *
 * `reason` is the full outcome, not just a completion: `completed`, `blocked`
 * and `gave_up` all END a phase, and a receipt that reported only completions
 * would hide the two failures the lead most needs to see.
 */
export interface WaitPhaseEnd {
  name: string;
  reason: TeammateTerminalReason;
  delivery: TeammateDelivery;
}

// ============================================================================
// AgentContext
// ============================================================================

/**
 * Core module interface
 */
export interface CoreModule {
  getWorkDir(): string;
  setWorkDir(dir: string): void;
  getName(): string;
  brief(
    level: 'info' | 'warn' | 'error',
    tool: string,
    message: string,
    detail?: string,
    opts?: { synthetic?: boolean; crossroad?: CrossroadCardWire; echoOf?: 'message' }
  ): void;
  /**
   * Get current confusion index (0-20 range)
   */
  getConfusionIndex(): number;
  /**
   * Increase confusion index by delta (can be negative to decrease)
   */
  increaseConfusionIndex(delta: number): void;
  /**
   * Reset confusion index to 0
   */
  resetConfusionIndex(): void;
  /**
   * Verbose logging - only outputs when -v flag is set
   * @param tool - Tool/module name
   * @param message - Log message
   * @param data - Optional data to pretty-print as JSON
   */
  verbose(tool: string, message: string, data?: unknown): void;
  /**
   * Ask user a question and wait for response.
   * Used by tools to get user input during execution.
   *
   * Returns an {@link AskResult} object whose `answer` is the resolved string
   * (what callers previously got directly) and whose `source` is `'auto'`
   * when auto mode short-circuited the prompt (so consumers can detect a
   * by-design auto-rejection without calling `getAuto()`).
   *
   * @param query - The question to ask
   * @param asker - Optional name of who is asking (e.g., 'lead' or teammate name)
   * @param options - Optional: onEsc (value to resolve on ESC press), onEnter (value on empty Enter)
   */
  question(query: string, asker: string, options?: { onEsc?: string; onEnter?: string }): Promise<AskResult>;
  /**
   * Search the web for information
   * @param query - The search query
   */
  webSearch(query: string, signal?: AbortSignal): Promise<WebSearchResult[]>;
  /**
   * Fetch and parse content from a specific URL
   * @param url - The URL to fetch
   */
  webFetch(url: string, signal?: AbortSignal): Promise<WebFetchResponse>;
  /**
   * Describe an image using the vision model
   * @param image - Base64-encoded image string or file path
   * @param prompt - Optional custom prompt for the vision model
   * @param signal - Optional AbortSignal for ESC handling, threaded into the
   *   engine's imgDescribe (which routes through retryChat so a slow cloud
   *   vision model can neither hang the call nor escape ESC interrupt).
   * @param secondImage - Optional second image (base64) sent in the SAME vision
   *   call, ordered AFTER `image`. `screen` uses it for a pixel-difference
   *   frame. Appended as the last parameter so existing callers are unchanged.
   * @returns The structured vision result: prose description, a self-reported
   *   confidence on a 0..10 scale, a fixed disclaimer telling the reader not to
   *   trust it blindly, and zero-to-many annotation rectangles in original
   *   image pixels.
   */
  imgDescribe(image: string, prompt?: string, signal?: AbortSignal, secondImage?: string): Promise<VisionDescription>;
  /**
   * Read an image with multi-focus caching. Returns accumulated [focus, description]
   * pairs and a cache token (M). Pass the token back to add a new focus.
   *
   * The cache persists to `.mycc/imgcache/` on disk. Only the parent process touches
   * cache files; child processes delegate via IPC.
   *
   * @param imagePath - Absolute path to the image file
   * @param prompt - Optional prompt (becomes the focus label; defaults to "general description")
   * @param cacheToken - Optional M token from a previous read; authorizes adding a new focus.
   *                     Without it, a cache hit returns cached pairs with no vision call.
   * @returns PictureResult with accumulated pairs and the current cache token
   */
  readPictureCached(
    imagePath: string,
    prompt?: string,
    cacheToken?: string,
    signal?: AbortSignal
  ): Promise<PictureResult>;
  /**
   * Request grant for sensitive operations (write_file, edit_file, bash)
   * Parent's Core checks mode and project-directory containment internally.
   * Child's Core sends IPC to parent for evaluation.
   * @param tool - The tool requesting grant
   * @param args - Tool arguments (path for file ops, command and intent for bash)
   * @returns Grant result with approval status and optional reason
   */
  requestGrant(
    tool: 'write_file' | 'edit_file' | 'bash' | 'wiki_put' | 'wiki_prepare',
    args: {
      path?: string;
      command?: string;
      intent?: string;
    }
  ): Promise<{ approved: boolean; reason?: string }>;
  /**
   * Request access to a file/directory outside the workspace (cwd).
   *
   * When a tool needs to read/write/edit a path outside the project workspace,
   * this method asks the user for a session-scoped grant. The user can choose:
   *   1. Grant access to the folder (non-recursive)
   *   2. Grant access to the folder and all subdirectories
   *   3. Grant access to this file only
   *   4. Deny
   *
   * Grants are session-scoped and one-way open (never revoked).
   *
   * @param tool - The tool requesting external access
   * @param requestedPath - The resolved absolute path to check/request access for
   * @returns Result with approval status, resolved path, and optional reason
   */
  requestExternalPathAccess(
    tool: 'read_file' | 'write_file' | 'edit_file',
    requestedPath: string
  ): Promise<{ approved: boolean; resolvedPath: string; reason?: string }>;
  /**
   * Pre-grant external path access for a directory (session-scoped, no user prompt).
   * All files within this directory and subdirectories are auto-approved
   * when requestExternalPathAccess is called.
   *
   * @param dir - Absolute path of the directory to auto-grant
   * @param writable - When true, grant read+write (folder_recursive) instead of
   *   the default read-only (folder_recursive_readonly). Used for shared
   *   cross-instance directories that every mycc instance must freely read and
   *   write (e.g. the peer-discovery store ~/.mycc-store/discovery).
   */
  addExternalAutoGrant(dir: string, writable?: boolean): void;
  /**
   * Get current agent mode ('plan' or 'normal')
   * Used by hooks to prevent false positives during planning
   * @returns 'plan' if in plan mode, 'normal' otherwise
   */
  getMode(): 'plan' | 'normal';
  /**
   * Whether the lead agent is in autonomous ("auto") mode.
   *
   * Auto mode is orthogonal to plan/normal: it changes the agent loop so
   * the PROMPT stage is replaced by an AWAIT stage (block for mail/teammate/
   * steering events instead of prompting the user), and every interactive
   * question() auto-replies with its onEsc default so the loop never blocks.
   *
   * Plan/normal mode is preserved while auto is on — auto only controls
   * prompting, not grant behavior. Teammates never use auto mode (the
   * child-process Core.getAuto() always returns false).
   *
   * @returns true if the lead is in auto mode
   */
  getAuto(): boolean;
  /**
   * Enable or disable autonomous mode (lead only).
   * @param value - true to enter auto mode, false to exit
   */
  setAuto(value: boolean): void;
  /**
   * The LIVE branch allow-list for auto-mode commits, as encoded entries
   * (`branch` or `branch:autoAdd`).
   *
   * Seeded from the launch flag `--allow-auto-commit` and then edited by the
   * `/auto-commit` slash command (`on` adds, `off <branches>` removes,
   * `off --all` clears). Tools must consult THIS list rather than re-reading
   * the flag, which only ever holds the original launch value.
   *
   * Teammates (child processes) see an empty list: the grant is lead-only, so
   * a teammate's commit always falls through to the confirmation prompt.
   */
  getAutoCommitBranches(): string[];
  /**
   * Add branches to the auto-commit allow-list (the `/auto-commit on` path).
   *
   * Add-only and never downgrading: an existing plain entry is upgraded to
   * `autoAdd` when requested, but never the reverse.
   *
   * @param branches - branch names (an entry may already carry `:autoAdd`)
   * @param autoAdd - true when the branches must also skip the prompt OUTSIDE
   *   auto mode
   * @returns the entries newly added or upgraded (for reporting)
   */
  addAutoCommitBranches(branches: readonly string[], autoAdd: boolean): AutoCommitEntry[];
  /**
   * Remove branches from the auto-commit allow-list (`/auto-commit off <b>`).
   * Matching is on the branch name only; provenance is ignored.
   * @returns the branches actually removed
   */
  removeAutoCommitBranches(branches: readonly string[]): string[];
  /**
   * Clear the WHOLE auto-commit allow-list, launch-seeded entries included
   * (`/auto-commit off --all`).
   * @returns the entries that were cleared
   */
  clearAutoCommitBranches(): string[];
  /**
   * The branch names that authorize a commit under the given mode: `autoAdd`
   * entries always, plain entries only while auto mode is on.
   */
  effectiveAutoCommitBranches(autoMode: boolean): string[];
  /**
   * Get the loaded mindmap data
   * @returns Mindmap data or null if not loaded
   */
  getMindmap(): Mindmap | null;
  /**
   * Whether stdout decoration (spinner, progress bars, colour, title escapes)
   * must be suppressed because the output is plain — piped/redirected, or the
   * user forced it with `--debug-ansi`.
   *
   * Tools must consult THIS rather than a local `process.stdout.isTTY` check:
   * the Lead never owns a TTY (its stdio is piped through the Coordinator), so
   * an in-process isTTY gate is permanently false and silently disables the
   * feature it guards. The verdict is derived once in the Coordinator — the
   * only process that owns the real terminal — and delivered through the
   * environment (`MYCC_PLAIN`), which both the parent and child processes
   * inherit, so this is a cheap process-local read and never an IPC hop.
   */
  isPlainOutput(): boolean;
  /**
   * Set the mindmap data
   */
  setMindmap(mindmap: Mindmap | null): void;
  /**
   * Wrap a slow operation with ESC-aware quick return
   *
   * When ESC is pressed during a slow operation:
   * - The original promise continues in background
   * - onCleanUp is called immediately
   * - The result of onCleanUp is returned to caller
   *
   * If ESC is not pressed, returns the original promise result.
   *
   * @param operation - A function that receives an AbortController and returns the slow operation promise
   * @param onCleanUp - Called when ESC is pressed, must return the fallback result
   * @returns Original result if not interrupted, or onCleanUp result if ESC pressed
   */
  escAware<T>(operation: (abortController: AbortController) => Promise<T>, onCleanUp: () => T | Promise<T>): Promise<T>;
}

/**
 * Todo module interface
 */
export interface TodoModule {
  createTodo(name: string, note?: string): TodoItem;
  updateTodo(id: number, hash: string, name: string, done: boolean, note?: string): TodoItem | null;
  printTodoList(): string;
  hasOpenTodo(): boolean;
  clear(): void;
  getItems(): TodoItem[];
  /**
   * Pin or unpin a todo item, optionally setting a natural-language
   * STOP-GUARD condition. Requires the current hash (anti-hallusion).
   * The hash is NOT recomputed — pinned/preventStop are not part of the
   * integrity signature.
   * Returns null if id not found or hash mismatch.
   */
  pinTodo(id: number, hash: string, pinned: boolean, preventStop?: string): TodoItem | null;
  /**
   * Resolve a stale hash to the CURRENT item whose lineage ring contains it.
   * Returns null if no item's `previousHashes` includes the hash.
   *
   * Observation-only: used by `todo_update` to enrich a hash-mismatch error
   * with the current hash (a warm hint) when the stale hash was a PREVIOUS
   * hash of a live item. It never mutates state and never accepts a stale
   * write — the integrity gate in `updateTodo` is unchanged.
   */
  findByPreviousHash(hash: string): TodoItem | null;
  /**
   * Pinned todos carrying a STOP-GUARD condition — the only todos STOP must
   * evaluate before letting the turn finish.
   *
   * NOT filtered on `done`: a guard describes a state the work must reach, so
   * a guard attached to an already-completed todo is still meaningful (the
   * completion may have happened before the guarded state changed again).
   */
  getPreventStopTodos(): TodoItem[];
}

/**
 * Mail module interface
 */
export interface MailModule {
  hasNewMails(): boolean;
  appendMail(from: string, title: string, content: string, issueId?: number): void;
  collectMails(): Mail[];
  /** Read-only peek at the unread file (consume nothing). */
  listMails(): Mail[];
  /**
   * Read-only peek used while the turn will NOT answer mail (neglected/ESC):
   * same content as listMails(), but callers use it to render without moving
   * the batch to the backlog, so the next COLLECT still sees it as unread.
   */
  peekMails(): Mail[];
  /** Delivered-mail backlog (newest last), for /mail. */
  listReadMails(limit?: number): Mail[];
  clearUnread(): void;
}

// ============================================================================
// Peer Discovery (myccdp)
// ============================================================================

/**
 * Identity entry stored in ~/.mycc-store/discovery/identity.json
 */
export interface IdentityEntry {
  sessionId: string;
  /** OS process owning this entry, published at registration for name uniqueness checks. */
  pid?: number;
  workDir: string;
  mailbox: string;
  startedAt: number;
  /**
   * The redacted CLI flags this instance was launched with, exactly as
   * `getLaunchArgs()` renders them (secrets → `***`, unset flags omitted),
   * e.g. `--auto --skip-healthcheck --ollama-model glm-5:cloud`.
   *
   * Published so a mediator (`mycc-compose`) can tell whether a live peer was
   * started with the flags the topology spec asks for, and renew it only when
   * they differ. Parsed with the SAME table the launcher uses
   * (utils/arg-canonical.ts), so the two sides can never disagree on what a
   * flag means. Optional: entries written by older instances lack it.
   */
  args?: string;
  /** Daemon mode flag (true when started with --daemon). */
  daemon?: boolean;
  /**
   * Optional durable peer NAME (`<group>:<peer>`), launcher-injected via
   * `--name` (mycc-compose). A stable, human-readable identity for a peer
   * whose session id is minted fresh on every run — so peers can be addressed
   * by name across restarts. DATA-ONLY: it lives here (and in channel-file
   * ownership fields) and is NEVER used as a filename component. Absent for
   * non-compose instances. See arg-canonical.ts LAUNCHER_FLAGS.
   */
  name?: string;
  /** Optional role label: the skill name loaded by --daemon <skill-name>.
   *  Absent when --daemon is bare (no skill) or when not in daemon mode.
   *  Tags the instance so peers can discover it by role. */
  role?: string;
}

/**
 * Channel file stored at ~/.mycc-store/discovery/channels/[session-id]-[channel-id].json
 */
export interface ChannelFile {
  channelId: string;
  ownerSessionId: string;
  peerSessionId: string | null;
  title: string;
  firstQuery: string | null;
  joined: boolean;
  firstQuerySent: boolean;
  createdAt: number;
  /**
   * Optional DATA-ONLY ownership NAMES (`<group>:<peer>`), written by
   * mycc-compose at materialization time. They let compose attribute a channel
   * file to a topology peer by NAME (which is stable across the per-run
   * session-id churn) for stale-file cleanup, without reading any spec sid.
   * The runtime (ChannelManager) neither reads nor writes them — they must
   * simply SURVIVE the read-modify-write round-trip (readChannelFile returns
   * the parsed object; writeChannelFile re-serializes it whole). Absent on
   * pre-name-fielding files (legacy).
   */
  ownerName?: string;
  peerName?: string;
}

/**
 * Peer module interface — cross-instance discovery and messaging
 */
export interface PeerModule {
  /** Get all registered identities */
  listIdentities(): IdentityEntry[];
  /** Check freshness of a remote session (heartbeat within 90s window) */
  isFresh(sessionId: string): boolean;
  /** List all channels owned by this instance (with peer info populated) */
  listChannels(): ChannelFile[];
  /** Join a channel (sets joined=true, injects title+firstQuery as local mail).
   *  Does NOT read the peer's file — peer discovery is listChannels()'s job.
   *  Throws if channel file does not exist. */
  joinChannel(channelId: string): { joined: boolean; firstQuery?: string };
  /** Send mail to a remote session via its mailbox (gated by freshness).
   *  `topic` is an ad-hoc subject per message (distinct from the channel's static `title` theme). */
  sendMail(channelId: string, sessionId: string, topic: string, content: string): boolean;
  /** Send a channel-independent peer mail to a remote session by session-id.
   *  Freshness-gated; appends a JSONL line to the remote mailbox with from =
   *  the local identity string (sessionId/lead). Returns false if the peer is
   *  stale or not registered. Used by mail_to when `name` matches the
   *  session-id/lead identity pattern. */
  sendPeerMail(sessionId: string, title: string, content: string): boolean;
  /** True if this instance has at least one joined channel whose peer is fresh.
   *  Used by the PROMPT autofly gate: an active channel is equivalent to
   *  --debug-autofly for engaging auto mode. */
  hasActiveChannel(): boolean;
  /**
   * True if this instance owns a channel whose peer is the given session-id
   * (a channel file pair exists with this session and `sessionId` as the two
   * participants). Used by mail_to: peer mail is channel-independent and can
   * succeed with no backing channel, but without one the peer has no
   * channel-driven path to deliver a REPLY back — so a successful send with
   * `hasChannelWith(id) === false` is a silent dead-end worth warning about.
   * The child (NoopPeerModule) returns false (children do not use channels).
   */
  hasChannelWith(sessionId: string): boolean;
  /**
   * Auto-join failures recorded by the 5 s channel sweep, keyed by channel id:
   * `{ count, lastError, lastAttemptAt, nextAttemptAt }`. A channel whose file is
   * malformed or vanished fails every sweep; without this it looked identical to
   * a channel still waiting for its mediator, and the only signal was a
   * `console.warn` in a process whose stdio is piped away. `/channel list`
   * renders `join failed N× — <reason>` from it. Empty on the child
   * (NoopPeerModule) — children do not poll channels.
   */
  getChannelJoinFailures(): ReadonlyMap<
    string,
    {
      count: number;
      lastError: string;
      lastAttemptAt: number;
      nextAttemptAt: number;
    }
  >;
  /**
   * Register a callback fired when a channel is joined (joinChannel sets
   * joined=true and injects the firstQuery). The callback lets the agent loop
   * react to a channel joining MID-PROMPT — i.e. after the Layer A gate was
   * checked but while ask()/waitForInput() is blocked — by aborting the
   * blocked PROMPT wait so the loop redirects to AWAIT (see prompt.ts Layer B).
   *
   * Channels that joined before PROMPT is reached are caught by the Layer A
   * hasActiveChannel() gate; this callback covers the mid-flight case. The
   * peer module stays a pure file+mail layer — it owns no loop/autoState
   * imports; the callback is wired externally (agent-repl.ts) and is a no-op
   * on the child (NoopPeerModule). Overwrites any previously registered
   * callback (single listener).
   */
  setOnChannelJoin(callback: (channelId: string) => void): void;
  /**
   * Register the TOMBSTONE reaction (§6.7 of docs/peers/peer-topology.md). The
   * IdentityManager fires this callback ONCE when it detects a `tombstone`
   * stamped into THIS instance's own heartbeat file by a stopper (`mycc-stop` /
   * `mycc-compose down`) — i.e. a stop was requested but the OS signal path may
   * not have reached this process (Windows maps SIGTERM to TerminateProcess, so
   * no handler runs; a missed signal would otherwise leave the peer running).
   *
   * The callback runs the Lead's GRACEFUL teardown — the SAME path the SIGTERM
   * handler takes (dismiss team → kill bg tasks → peer.stop() → stop ServeHub →
   * exit). The peer module only DETECTS (it already reads its own heartbeat every
   * beat); the lifecycle owner decides to die, so ordered cleanup is preserved.
   * Fires at most once. No-op on the child (NoopPeerModule).
   */
  setOnTombstone(callback: (when: number) => void): void;
  /** Start the peer subsystem: register identity + begin heartbeat + start channel poll.
   *  Only the lead process calls this; the child (NoopPeerModule) is a no-op. */
  start(): void;
  /** Stop the peer subsystem: stop heartbeat + stop channel poll + unregister identity. */
  stop(): void;
  /**
   * Get the local instance's session id, so a tool can mark "self" when
   * listing online peers (the `peers` tool). Returns '' on the child
   * (NoopPeerModule), which never participates in peer discovery.
   */
  getSelfSessionId(): string;
  /**
   * Record a brief (status update) into THIS instance's heartbeat file so the
   * `peers` tool can surface what this instance is doing — not just that it
   * is alive. Called by the `brief` tool. No-op on the child
   * (NoopPeerModule). Content is truncated to 200 estimated tokens; only the last 3
   * briefs are kept. Best-effort — never throws.
   */
  recordBrief(message: string, confidence: number): void;
  /**
   * Read a remote session's recent brief entries (for the `peers` tool
   * display). Returns [] if the session has no heartbeat file or no briefs.
   * On the child (NoopPeerModule) returns [].
   */
  getBriefs(sessionId: string): Array<{ time: number; content: string; confidence: number }>;
  /**
   * Read a remote session's latest heartbeat timestamp (ms since epoch), or
   * null if it has no heartbeat file / no recorded beats. Used by the `peers`
   * tool to filter out long-stale peers (older than the listing cutoff) so the
   * listing doesn't grow unbounded with dead instances' briefs. On the child
   * (NoopPeerModule) returns null.
   */
  getLatestHeartbeat(sessionId: string): number | null;
  /**
   * Read a remote session's OS PID from its heartbeat file, or null if the
   * session has no heartbeat file or the file predates the `pid` field.
   * Used by the `peers` tool to surface a kill target — primarily for daemon
   * mode, where the Lead is a detached background process with no terminal
   * and no PID in identity.json. The cron timer croner runs lives inside the
   * Lead's event loop (and is `unref`'d), so killing this PID stops the cron
   * with no orphaned timer. Returns null on the child (NoopPeerModule).
   */
  getPid(sessionId: string): number | null;
}

/**
 * Skill module interface
 */
export interface SkillModule {
  loadSkills(): Promise<void>;
  listSkills(): Skill[];
  getSkill(name: string): Skill | undefined;
  /**
   * List all available tools with name and description
   * Used for condition compilation to validate trigger tool names
   */
  listAllTools(): Array<{ name: string; description: string }>;
  /**
   * Compile a skill's "when" condition into a structured hook and update the
   * runtime condition registry so the hook system picks it up immediately.
   *
   * Lead process: compiles directly on the runtime ConditionRegistry (in-memory
   * update + disk persist, no restart needed).
   * Child process: compiles to disk via a temporary registry, then sends a
   * 'condition_replace' IPC message so the Lead reloads from disk.
   *
   * @param skillName - Name of the skill whose "when" field to compile
   * @param feedback - Optional refinement feedback to fold into the compile prompt
   * @returns The compile result (condition + validation + error)
   */
  compileCondition(
    skillName: string,
    feedback?: string
  ): Promise<{ condition?: Condition; validation?: ValidationResult; error?: string }>;
  /**
   * Reload the compiled condition for a skill from disk into the runtime
   * ConditionRegistry. Used by the 'condition_replace' IPC handler so that a
   * teammate's compileCondition() (which writes to disk in the child) is
   * picked up by the Lead's in-memory registry without a restart.
   *
   * No-op (returns error) when no runtime registry is available (child process).
   */
  replaceCondition(skillName: string): Promise<{ success: boolean; error?: string }>;
  /**
   * Build the {@link SkillIndexEntry} for ONE skill, or null if the skill
   * is not loaded. The entry is pure data — the scope-prefixed title, the
   * Scope/Name/Description/Keywords embedding content, and a short content
   * hash — with NO wiki reference. The CALLER hands the entry (or an array
   * of them via {@link buildAllSkillEntries}) to {@link WikiModule.indexSkills},
   * which owns the wiki-DB re-index, embeddings, and the reindex lock.
   *
   * This keeps the loader (skill-loading layer) fully decoupled from the
   * wiki module (RAG layer): the loader never imports or references
   * WikiModule.
   */
  buildSkillIndexEntry(name: string, layer: 'user' | 'project' | 'built-in'): SkillIndexEntry | null;
  /**
   * Build {@link SkillIndexEntry} entries for ALL currently loaded skills.
   * Pure data — no wiki reference. The CALLER passes the array to
   * {@link WikiModule.indexSkills} to perform the wiki-DB re-index.
   *
   * The loader owns skill discovery + scoping + content hashing; the wiki
   * module owns the DB re-index + lock + cache.
   */
  buildAllSkillEntries(): SkillIndexEntry[];
}

/**
 * Issue module interface
 * All methods are async for consistency between main and child contexts
 */
export interface IssueModule {
  createIssue(title: string, content: string, blockedBy?: number[]): Promise<number>;
  getIssue(id: number): Promise<Issue | undefined>;
  listIssues(): Promise<Issue[]>;
  printIssues(): Promise<string>;
  printIssue(id: number): Promise<string>;
  claimIssue(id: number, owner: string): Promise<boolean>;
  /**
   * Publish a draft issue — transitions status from 'draft' to 'pending',
   * making it visible to idle teammates for auto-claim. Returns false if the
   * issue does not exist or is not in 'draft' status.
   */
  publishIssue(id: number): Promise<boolean>;
  /**
   * Release every issue held by a departing owner (teammate removed or
   * crashed): status → pending, owner cleared, so the issue becomes
   * claimable again instead of staying in_progress with a dead owner.
   */
  releaseIssuesOwnedBy(owner: string, reason: string): Promise<number[]>;
  closeIssue(
    id: number,
    status: 'completed' | 'failed' | 'abandoned',
    comment?: string,
    poster?: string
  ): Promise<void>;
  addComment(id: number, comment: string, poster?: string): Promise<void>;
  createBlockage(blocker: number, blocked: number): Promise<void>;
  removeBlockage(blocker: number, blocked: number): Promise<void>;
  clearAll(): void;
}

/**
 * Background task module interface
 * All methods are async for consistency between main and child contexts
 */
export interface BgModule {
  runCommand(cmd: string): Promise<number>;
  /**
   * Print background tasks. If pid is provided and the task exists,
   * returns a detailed view including accumulated output (tail-capped).
   * If pid is provided but not found, returns a not-found message.
   * If pid is omitted, returns a compact status list of all tasks.
   */
  printBgTasks(pid?: number): Promise<string>;
  hasRunningBgTasks(): Promise<boolean>;
  killTask(pid: number): Promise<void>;
  /**
   * Kill every still-running background task.
   *
   * Called from the shutdown signal handlers (SIGINT/SIGTERM) so that bg
   * tasks — which are spawned with unref() and otherwise outlive the parent
   * — are tree-killed before the Lead exits. Without this, any bg task still
   * 'running' when mycc quits becomes an orphan process holding its PID
   * indefinitely. Best-effort: a kill failure is logged but does not abort
   * the remaining kills or the caller's teardown.
   */
  killAllRunning(): Promise<void>;
  /** Get task by pid (for status checking in bg_await) */
  getTask(pid: number): { pid: number; command: string; status: string; output?: string } | undefined;
  /**
   * Block until the target background task(s) finish, the wait times out, ESC
   * is pressed, or a WebUI steering note is queued.
   *
   * This is the bg module's unified wait primitive (the analogue of
   * {@link TeamModule.awaitTeammates}): the module owns the polling loop AND
   * the ESC/steering watch, so the `bg_await` tool stays a thin wrapper and
   * never imports the serve layer. Steering notes are PEEKED (non-consuming) —
   * the single consumption point remains COLLECT's 2c drain — so a queued
   * mid-task direction breaks the wait and lets the loop reach COLLECT to
   * honor it.
   *
   * Single-pid waits also wait for the task's OUTPUT to be finalized
   * (`task.outputFinalized`, set when the armExitDrain grace window settles —
   * 'close' or the deadline after 'exit') before returning
   * `output`, so the transcript is complete rather than racing a grandchild
   * that still holds the inherited stdio pipes. That wait is bounded by the
   * same loop guards (timeout / ESC / steering): a lingering grandchild can
   * delay completion, never wedge the wait. The all-tasks wait (no pid)
   * returns as soon as none are running and carries no output.
   *
   * @param opts.pid - Wait for a single task by pid; omit to wait for ALL tasks.
   * @param opts.timeoutMs - Max-wait safety valve in ms (default 60000).
   * @returns The wait outcome (see {@link BgWaitResult}).
   */
  waitForTasks(opts?: { pid?: number; timeoutMs?: number }): Promise<BgWaitResult>;
}

/**
 * Outcome of {@link BgModule.waitForTasks}.
 *
 * The reason is typed (rather than a bare string) so the `bg_await` tool can
 * render the right message deterministically:
 *   - 'completed' — the target task(s) finished (running → completed/failed/killed)
 *   - 'steering'  — a WebUI steering note was queued (wait broke early; note
 *                   is left unconsumed for COLLECT's drain)
 *   - 'esc'       — the user pressed ESC
 *   - 'timeout'   — the max-wait safety valve fired
 */
export type BgWaitReason = 'completed' | 'steering' | 'esc' | 'timeout';

/**
 * Result of {@link BgModule.waitForTasks}.
 *
 * `reason` is the typed outcome; `pid`/`status`/`output` describe the finished
 * task when waiting on a single pid (undefined for the all-tasks wait);
 * `notes` carries the peeked steering notes (only set when reason==='steering').
 */
export interface BgWaitResult {
  reason: BgWaitReason;
  pid?: number;
  status?: BgTaskStatus;
  output?: string;
  notes?: string[];
}

// ============================================================================
// IPC Handler Registry
// ============================================================================

/**
 * Send response callback for IPC handlers
 * @param responseType - The response type (e.g., 'db_result', 'wt_result')
 * @param success - Whether the operation succeeded
 * @param data - Response data on success
 * @param error - Error message on failure
 */
export type SendResponseCallback = (responseType: string, success: boolean, data?: unknown, error?: string) => void;

/**
 * IPC message handler function type
 * @param sender - Name of the child process that sent the message
 * @param payload - The message payload (excluding type discriminator)
 * @param ctx - AgentContext for accessing modules
 * @param sendResponse - Callback to send response back to child
 */
export type IpcMessageHandler = (
  sender: string,
  payload: Record<string, unknown>,
  ctx: AgentContext,
  sendResponse: SendResponseCallback
) => void | Promise<void>;

/**
 * Handler registration entry
 */
export interface IpcHandlerRegistration {
  messageType: string;
  handler: IpcMessageHandler;
  module: string; // For debugging/logging: 'issue', 'mail', 'team', etc.
}

/**
 * Team module interface
 */
export interface TeamModule {
  createTeammate(name: string, role: string, prompt: string): Promise<string>;
  getTeammate(name: string): Teammate | undefined;
  listTeammates(): TeammateRow[];
  /**
   * Begin a fresh wait: drop the previous wait's recorded phase ends, narrow
   * the ledger to `name` when the wait is NAMED, and OPEN the recording
   * interval.
   */
  beginWaitLedger(name?: string): number;
  /**
   * Close the recording interval once the receipt is built. Recorded entries
   * are preserved until the next `beginWaitLedger`. A token belonging to a wait
   * that no longer owns the ledger is ignored — an aborted wait keeps running
   * in the background and must not close the interval a later wait opened.
   */
  endWaitInterval(token?: number): void;
  /**
   * The teammates that ENDED a phase since the current wait began, each with
   * the outcome observed then. Non-consuming: the entries survive until the
   * next `beginWaitLedger`.
   */
  getWaitPhaseEnds(): WaitPhaseEnd[];

  /**
   * Begin a fresh wait WITHOUT clearing what `getWaitPhaseEnds` already holds.
   *
   * The same interval semantics as `beginWaitLedger` (roster snapshot, named
   * scope, fresh token, recording open), minus the reset. It exists because a
   * wait is often driven in SLICES (`tm_await` re-derives the declared ETA
   * between them): a slice that reset the ledger would drop every outcome the
   * previous slice already observed, and the final receipt would report only
   * whatever happened to land in the last minute.
   */
  continueWaitInterval(name?: string, token?: number): number;
  /**
   * TRUE while `token` is the interval this side currently owns AND that
   * interval is still accepting events.
   *
   * A caller that drives ONE wait in slices uses this to notice it has been
   * superseded — a later `beginWaitLedger` stamps a new owner, and an
   * `endWaitInterval` of its own interval (the tool returned, or ESC raced it)
   * closes recording. Either way the interval is no longer that call's to
   * serve, so it stops polling instead of running out its whole bound.
   */
  ownsWaitInterval(token: number): boolean;

  /**
   * Teammates whose state ring told this wait that history BELOW its cursor was
   * overwritten — records that were never delivered and can no longer be
   * replayed.
   *
   * The fact has to reach the receipt: an empty suffix from such a teammate is
   * "unobserved", not "nothing happened", and only the caller that knows the
   * difference can say so instead of presenting silence as a clean finish.
   */
  getLostHistory(): string[];
  /**
   * Absolute deadline (epoch ms) declared by `mail_to(eta=…)`, or undefined
   * when the teammate never declared a budget. A display/wait hint, NOT a
   * promise: the teammate keeps running past it.
   */
  getTeammateEtaDeadline(name: string): number | undefined;
  awaitTeammates(opts?: {
    /** Wait for a single teammate by name; if omitted, wait for all. */
    name?: string;
    /** Max-wait safety valve in ms. Default 10min. Set to a short value and
     *  handle 'timeout' by re-calling when you want periodic re-checks. */
    timeoutMs?: number;
    /** Restrict which reasons break the wait. Default: all reasons. This
     *  list describes TEAMMATE EVENTS — 'esc' (the user interrupt / 停止) is
     *  NOT subject to it: awaitTeammates checks isNeglectedMode() first every
     *  tick and returns 'esc' whenever the user has interrupted, regardless of
     *  the list. STOP passes the full teammate-event set with a short
     *  `timeoutMs` (bounded interactive wait); AWAIT passes the event reasons
     *  and excludes 'all done'/'timeout' (unbounded wait for new events). */
    reasons?: TeammateWaitReason[];
    /**
     * Token of the wait interval this call runs INSIDE.
     *
     * A caller that drives ONE wait in several slices (`tm_await` re-reads the
     * declared ETA between them) opens the interval once and hands the same
     * token to every slice. The first slice CONTINUES the interval — it does
     * not reset the ledger, so outcomes observed by an earlier slice survive
     * into the receipt. Omit it for a caller that opens its own interval with
     * `beginWaitLedger` (STOP / AWAIT).
     */
    waitToken?: number;
  }): Promise<TeammateWaitReason>;
  printTeam(): string | Promise<string>;
  removeTeammate(name: string, force?: boolean): void;
  dismissTeam(force?: boolean): void;
  mailTo(name: string, title: string, content: string, from?: string, eta?: number): void;
  broadcast(title: string, content: string): void;
  // Pending questions from children
  handlePendingQuestions(): Promise<void>;
}

// ============================================================================
// Wiki (Persistent Memory)
// ============================================================================

/**
 * Document to store in the knowledge base
 */
export interface WikiDocument {
  domain: string;
  title: string;
  content: string;
  references: string[];
}

/**
 * A skill entry prepared by the loader for wiki indexing.
 *
 * The loader owns skill discovery and scoping (it builds the {@link WikiDocument}
 * — scope-prefixed title + Scope/Name/Description/Keywords content — and the
 * content hash). The wiki module owns the actual DB re-index
 * ({@link WikiModule.indexSkills}): cache check, batch diff, embeddings,
 * insert/delete, and the reindex lock. This split keeps the wiki-DB
 * read-modify-write — and its concurrency lock — entirely inside the wiki
 * module, so no caller needs to know about the lock.
 */
export interface SkillIndexEntry {
  document: WikiDocument;
  contentHash: string;
}

/**
 * Domain metadata stored in domains.json
 */
export interface WikiDomain {
  domain_name: string;
  description: string;
  created_at: string;
  project_folder: string;
}

/**
 * Result from wiki_prepare
 */
export interface PrepareResult {
  accepted: boolean;
  hash?: string;
  reason?: string;
}

/**
 * Result from wiki_put
 *
 * `alreadyExisted` is set to true ONLY when put() found an exact copy of the
 * document already in the store — the full document matches: domain, title,
 * content, AND references. The wiki hash (sha256 of domain:title:content,
 * truncated to 16 hex) is only a fast lookup key; it does not cover references
 * and can in principle collide, so the full-document comparison is what
 * decides "already present". A hash collision between two genuinely
 * different documents does NOT set this flag — the distinct document is
 * stored as a new record instead. When alreadyExisted is true, put() wrote
 * nothing (no LanceDB row, no WAL line) — the import summary counts these
 * separately from newly-stored docs.
 */
export interface PutResult {
  success: boolean;
  hash: string;
  error?: string;
  alreadyExisted?: boolean;
}

/**
 * Options for wiki_get
 */
export interface GetOptions {
  domain?: string;
  topK?: number;
  threshold?: number;
}

/**
 * Search result from wiki_get
 */
export interface SearchResult {
  document: WikiDocument;
  similarity: number;
  hash: string;
}

/**
 * WAL entry for audit/replay
 */
export interface WALEntry {
  timestamp: string;
  hash: string;
  document: WikiDocument;
  approved: boolean;
  persistent?: boolean;
  deleted?: boolean; // Marks entry as deleted from vector store
  /** RAG provider namespace (the configured model name, e.g. 'nomic-embed-text', 'embeddinggemma') for rebuild filtering */
  namespace?: string;
  /**
   * Per-write transaction identity — a UUID minted per stored row and shared
   * between the DB row (`rowId` column) and this WAL entry. It keys the
   * PENDING → LIVE flip so an operation solidifies exactly the row it wrote,
   * never a peer that merely shares the content `hash`. Optional: legacy
   * entries (and rebuild-written rows) carry no id.
   */
  id?: string;
}

/**
 * Result from wiki_rebuild
 */
export interface RebuildResult {
  success: boolean;
  documentsProcessed: number;
  errors: string[];
}

/**
 * Incremental progress signal emitted by WikiModule.rebuild() once per embed
 * batch. `processed` counts entries fully inserted so far; `total` is the
 * deduplicated entry count for the whole rebuild. `batchSize` is the number
 * of entries embedded in the batch just completed (0 during the merge/filter
 * phase). Terminal UIs render a bar from processed/total.
 */
export interface RebuildProgress {
  processed: number;
  total: number;
  batchSize: number;
  /** 1-based index of the batch just completed. */
  batchIndex: number;
  /** Total number of batches this rebuild will run. */
  batchCount: number;
}

/**
 * Wiki module interface for persistent memory
 */
export interface WikiModule {
  prepare(document: WikiDocument, skipDuplicateCheck?: boolean): Promise<PrepareResult>;
  put(hash: string, document: WikiDocument): Promise<PutResult>;
  get(query: string, options?: GetOptions): Promise<SearchResult[]>;
  /**
   * Retrieve all documents in a domain in a single table scan (no embedding).
   * Used for batch re-indexing where a full domain listing is needed without
   * the per-query embedding cost of {@link get}.
   */
  getByDomain(domain: string): Promise<SearchResult[]>;
  /**
   * Batch-insert pre-embedded documents in a single table.add() call.
   * Each entry pairs a document with its precomputed embedding vector,
   * skipping the per-record findRecordByHash scan and embedding generation that
   * {@link put} performs. Callers must compute hashes via the same scheme
   * as prepare()/put() (sha256 of `${domain}:${title}:${content}`, first 16 hex).
   */
  batchPut(entries: Array<{ document: WikiDocument; embedding: number[] }>): Promise<PutResult[]>;
  delete(hash: string): Promise<boolean>;
  getWAL(date?: string): Promise<WALEntry[]>;
  appendWAL(entry: WALEntry): Promise<void>;
  /**
   * Rebuild the vector store from all WAL files.
   *
   * @param onProgress - Optional progress callback, invoked once per embed
   *   batch with the running/most-recent batch counts so a terminal UI can
   *   render a progress bar. Purely informational — the result is identical
   *   whether or not it is supplied.
   */
  rebuild(onProgress?: (progress: RebuildProgress) => void): Promise<RebuildResult>;
  // Domain management
  listDomains(): Promise<WikiDomain[]>;
  getDomain(name: string): Promise<WikiDomain | undefined>;
  registerDomain(name: string, description?: string): Promise<void>;
  /**
   * Re-index a set of skills into the wiki "skills" domain.
   *
   * The caller (loader) builds the {@link SkillIndexEntry} array — it owns
   * skill discovery and scoping. This method owns the wiki-DB re-index:
   * cache check, batch diff (getByDomain → delete stale → batchPut new),
   * one batched embedding call, cache write, and the wiki-DB-level reindex
   * lock that serializes concurrent runs across all mycc instances sharing
   * the (user-level) wiki DB. The lock is acquired and released INSIDE this
   * method, so no caller needs to know about it.
   *
   * Options:
   *  - `skipOrphanSweep`: when true, do NOT delete existing own-scope
   *    records whose title is absent from `entries`. Use this for a
   *    PARTIAL re-index (e.g. skill_load re-indexing just the one skill it
   *    loaded), where `entries` is a subset of all loaded skills and the
   *    orphan sweep would wrongly delete every unmentioned sibling. The
   *    full-set callers (startup, /skills build, the skill_reindex IPC
   *    handler) leave this false so genuine orphans (deleted skills) are
   *    still cleaned up. The changed/new upsert path always runs regardless.
   */
  indexSkills(entries: SkillIndexEntry[], options?: { skipOrphanSweep?: boolean }): Promise<void>;
}

/**
 * AgentContext - main context object for tools
 */
export interface AgentContext {
  core: CoreModule;
  todo: TodoModule;
  mail: MailModule;
  skill: SkillModule;
  issue: IssueModule;
  bg: BgModule;
  team: TeamModule;
  wiki: WikiModule;
  peer: PeerModule;
}

// ============================================================================
// Slash Commands
// ============================================================================

/**
 * Context passed to slash command handlers
 */
export interface SlashCommandContext {
  query: string; // Full user input (e.g., '/issues 123')
  args: string[]; // Parsed arguments (e.g., ['/issues', '123'])
  ctx: AgentContext; // Main agent context
  triologue: unknown; // Triologue instance (use 'any' to avoid circular import)
  sessionFilePath: string; // Current session file path
  /**
   * Optional output: if set by a command, this becomes the next query to process.
   * Used by /load to inject the restored session's first query.
   */
  nextQuery?: string;
  /** Sequence tracker — compactReset() on /compact (preserves turn events),
   *  fullClear() on /clear or double Ctrl+L (wipes everything). */
  sequence?: { compactReset(): void; fullClear(): void };
  /**
   * Hook executor — its per-turn dedup state (stopDisturbance) must be reset
   * alongside sequence.compactReset()/fullClear() so that a stop+replace hook
   * suppressed by the dedup cap re-fires after /clear or /compact (otherwise
   * the cap persists even though the session.* counters it was deduping
   * against have reset).
   */
  hookExecutor?: { resetTurn(): void };
  /**
   * The live TurnVars for the current turn (handed over by the SLASH handler).
   * /clear needs it to invalidate the stale composite sources (lastUserQuery /
   * lastBriefMessage / lastHintFocus) so a clear is a real fresh-session
   * boundary for skill discovery — see beginFreshSession(). Omitted by
   * commands that don't touch turn state.
   */
  turn?: { lastUserQuery: string; lastBriefMessage: string; lastHintFocus: string };
  /**
   * The webui's `/clear` display step, owned by agent-repl (the ONE clear body).
   *
   * `clearDisplayedHistory()` empties the serve-lifetime log, resets the live
   * timestamp cursor, drains card resolvers and broadcasts the content-less
   * `clear-history` frame — the only thing that makes an OPEN page drop the
   * conversation it just cleared. It CANNOT live in the slash handler (which
   * must not reach the serve layer), so the loop binds it here and
   * `/clear` calls it right after `triologue.clear()`. A no-op in a terminal
   * session and in tests.
   */
  clearDisplayedHistory?: () => void;
  /**
   * The live MachineEnv (handed over by the SLASH handler). Commands that must
   * perform a loop-owned operation — `/compact` resetting the same state the
   * automatic compact resets — go through this rather than re-implementing a
   * subset of it (row lead-036). Absent when a command runs outside the state
   * machine (tests, /serve-time handlers).
   */
  env?: {
    requestEmbeddingTracker: { clear(): void };
    crossroadOccurred: boolean;
    scope: ToolScope;
  };
}

/**
 * Slash command definition
 */
export interface SlashCommand {
  name: string; // Command name without slash (e.g., 'team')
  description: string; // Short description for help
  aliases?: string[]; // Alternative names (e.g., ['todo'] for 'todos' command)
  handler: (context: SlashCommandContext) => Promise<void> | void;
}

// ============================================================================
// Errors
// ============================================================================

/**
 * Error thrown when a tool result exceeds the size threshold
 * The result is dumped to a file for later retrieval
 */
export class ResultTooLargeError extends Error {
  constructor(
    public readonly toolName: string,
    public readonly filePath: string, // Path in .mycc/longtext/
    public readonly size: number,
    public readonly threshold: number,
    public readonly preview: string // First N chars for preview
  ) {
    super(`Tool result too large: ${toolName} returned ${size} chars (threshold: ${threshold})`);
    this.name = 'ResultTooLargeError';
  }
}

// ============================================================================
// Dynamic Loader
// ============================================================================

/**
 * Dynamic loader interface
 * Merged: DynamicLoader + ToolLoader + SkillModule
 */
export interface DynamicLoader {
  loadAll(): Promise<void>;
  getSkill(name: string): Skill | undefined;
  watchDirectories(): void;
  stopWatching(): void;
  // ToolLoader methods (merged)
  getToolsForScope(scope: ToolScope): Tool[];
  execute(name: string, ctx: AgentContext, args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  // SkillModule methods (merged)
  loadSkills(): Promise<void>;
  listSkills(): Skill[];
}
