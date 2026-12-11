/**
 * agent-io.ts - I/O state management singleton for agent loop
 *
 * Manages LineEditor lifecycle and signal propagation.
 *
 * Note: stdin is handled by the Coordinator process via IPC, not by this module.
 * LineEditor receives key events via IPC and manipulates stdout directly.
 */

import { LineEditor } from '../utils/line-editor.js';
import type { KeyInfo } from '../utils/key-parser.js';
import { getWrapUpState } from './wrap-up-state.js';
import { tryDisplayWrapUp } from './esc-wrap-up.js';
import chalk from 'chalk';
import { isVerbose, shouldDaemon } from '../config.js';
import { getToolColor } from '../utils/tool-colors.js';
import { slashRegistry } from '../slashes/index.js';
import { tryGetServeHub, onServeHubReady, type ServeHubLike } from '../serve/serve-registry.js';
import { ServeDetachedExitError } from '../serve/serve-errors.js';
import type { AskKind, AskChoice } from './question-center.js';
import { autoState } from './auto-state.js';
import type { CrossroadCardWire } from './crossroad-card.js';
import type { DisplayNote } from './triologue/transcript.js';
import { stripInternalMarkup, setResultCallback } from '../utils/letter-box.js';
import { sendToParent } from '../utils/parent-ipc.js';
import { runExec } from './agent-exec.js';
import type { ExecOptions, ExecResult } from './agent-exec.js';
import type { PathScopeAsk } from './path-scope-ask.js';

/**
 * Error used to reject a blocked {@link AgentIO.ask} (terminal) or
 * {@link ServeHub.waitForInput} (serve) Promise when an external event —
 * currently a peer channel joining — must abort the PROMPT wait and
 * redirect the loop to AWAIT without prompting the user.
 *
 * Throwing (rejecting) rather than resolving with a sentinel keeps the
 * PROMPT state handler's listener as a plain `catch` block: it catches
 * this typed error and returns `AgentState.AWAIT`, re-throwing anything
 * else so genuine failures still surface. The class is exported so prompt.ts
 * can do an `instanceof` check.
 *
 * Named for its purpose (aborting the PROMPT wait) rather than its sole
 * current trigger (channel join), so future wake events can reuse it
 * without a misnamed error.
 */
export class PromptAbortError extends Error {
  constructor(message = 'PROMPT wait aborted by an external event') {
    super(message);
    this.name = 'PromptAbortError';
  }
}

/**
 * Output callback type — mirrors console output to the web UI (WebSocket).
 * Called by log/warn/error/brief when serve mode is active.
 * @param method - console method ('log' | 'warn' | 'error')
 * @param args - raw console args (may contain chalk/ANSI codes)
 * @param label - optional tool/module tag (e.g. 'bash', 'brief', 'question').
 *               brief() passes its `tool` arg so the web UI can show the same
 *               [HH:MM:SS] [tool] header as the terminal. Plain log/warn/error
 *               leave it undefined (treated as a raw verbose log line).
 */
type OutputCallback = (
  method: 'log' | 'warn' | 'error',
  args: unknown[],
  label?: string,
  detail?: string,
  synthetic?: boolean,
  crossroad?: CrossroadCardWire
) => void;

/**
 * Subcommand hints for slash commands.
 * Keyed by command name — displayed after the user types "<command> ".
 * Commands not listed here have no subcommand hints.
 */
const COMMAND_SUBCOMMANDS: Record<string, string[]> = {
  wiki: [
    'edit [date]',
    'rebuild',
    'delete <hash>',
    'domains [add|remove]',
    'export [--domain d] [file]',
    'import <file>'
  ],
  todos: ['add', 'clear', 'done', 'undone'],
  issues: ['[id]'],
  load: ['[id]'],
  compact: ['[focus]'],
  mode: ['plan', 'normal'],
  plan: ['on', 'off'],
  skills: ['build'],
  mindmap: ['compile', 'get', 'patch', 'validate'],
  serve: ['[port]', '--host (launch value)'],
  domain: ['add']
};

/**
 * Subprocess execution (filterCliXml, ReplayBuffer, ExecOptions/ExecResult,
 * and the spawn+timeout+kill logic) lives in `agent-exec.ts`. exec() below
 * delegates to runExec() there. The shell is selected once at startup by
 * `shell-detect.ts` — see the windows-shell-strategy skill for the rationale.
 */

/**
 * Answer delivered when a blocking ask card is ABANDONED — stop, `/clear`, the
 * last browser disconnecting, a hub restart that never re-attaches a client.
 *
 * It is a plain sentence, not a decision token, so an abandoned card can never
 * be read as a user verdict: `git_commit`'s yes/no gate, the bash grant and the
 * external-path prompt all receive text they cannot match, instead of the
 * `onEsc` default which would look exactly like a real "No". Auto mode keeps
 * its own settlement (`Core.question()` answers with `onEsc`), so this text
 * applies only where nobody answered.
 */
export const ASK_CARD_ABANDONED_ANSWER = 'The user is not present and cannot answer.';

/**
 * Options for ask()
 */
export interface AskOptions {
  /** If true, use query as the LineEditor prompt (single line format).
   *  If false (default), print query above and use '> ' as prompt. */
  useAsPrompt?: boolean;
  /** Pre-fill the input line with this content */
  initialContent?: string;
  /** Value to resolve with when ESC is pressed. If not set, ESC is ignored. */
  onEsc?: string;
  /** Value to resolve with when Enter pressed on empty input. If not set, returns ''. */
  onEnter?: string;
  /** Force the terminal LineEditor even while the WebUI server is running. */
  forceTerminal?: boolean;
  /** Id of a queued teammate question this terminal prompt is currently answering. */
  questionId?: number;
  /** If true, the serve-mode card renders as a 'notice' — an instruction
   *  plus a single OK button with NO free-text input. Used for prompts where
   *  the user performs an action outside the chat (e.g. editing the DOSQ
   *  file in /load) and only needs to acknowledge completion. In the
   *  terminal path this flag is inert (Enter-on-empty still resolves to
   *  onEnter or '' as usual); it only changes the webui card kind. */
  notice?: boolean;
  /** External-path permission ask: renders as a `pathscope` card carrying the
   *  requested path split into clickable chips (see path-scope-ask.ts). The
   *  caller keeps its own prompt text for the terminal path and for replay. */
  pathScope?: PathScopeAsk;
}

/**
 * Parse the default token from a trailing [?/?] bracket suffix in a query,
 * following the CLI convention that the UPPERCASE token marks the default
 * (e.g. [y/N] -> 'n', [Y/n] -> 'y', [1/2/3/4] -> '4'). Returns the lowercase
 * default token, or undefined if the query has no such bracket or no
 * uppercase (default-marked) token.
 *
 * This mirrors the serve-mode card classification logic in ask() so that the
 * terminal path honors the same Enter-on-empty convention: when the user
 * presses Enter on an empty input, the question resolves to the bracket's
 * default rather than a bare '' - keeping terminal and serve behavior in
 * sync and removing the need for every caller to patch its own "empty
 * means default" check (the bug that caused git_commit's "User responded:
 * "" when Enter meant No").
 *
 * A trailing CLI prompt marker ("> " or ">") is stripped before matching,
 * so hand_over's "Save tmux session? [y/N] > " still yields 'n'.
 */
function parseBracketDefault(query: string): string | undefined {
  const querySansMarker = query.replace(/\s*>\s*$/, '');
  const bracketMatch = querySansMarker.match(/\[([^\]]+)\]$/);
  if (!bracketMatch) return undefined;
  const tokens = bracketMatch[1].split('/');
  for (const tok of tokens) {
    // An uppercase letter marks the default token (tok !== tok.toLowerCase()).
    if (tok !== tok.toLowerCase()) {
      return tok.toLowerCase();
    }
  }
  return undefined;
}

/**
 * Classify an ask for the webui answer surface, mirroring the terminal's own
 * acceptance rules so both surfaces offer the same answers.
 *
 * Precedence: `notice` (an instruction + one OK button, answer normally '')
 * beats a trailing bracket (button per token) beats a bare `onEnter` (a
 * single Continue button) beats free text. Whether an empty answer is
 * acceptable is the surface's rule, not this classifier's: the dock reads
 * `onEnter === ''` (QuestionDock.vue) and the card renders per `kind`.
 */
function classifyAsk(
  query: string,
  options?: { onEnter?: string; onEsc?: string; notice?: boolean; pathScope?: PathScopeAsk }
): { kind: AskKind; choices?: AskChoice[] } {
  const labelFor = (tok: string): string => {
    const lower = tok.toLowerCase();
    if (lower === 'y') return 'Yes';
    if (lower === 'n') return 'No';
    if (lower === 'q') return 'Quit';
    return tok;
  };

  if (options?.pathScope) {
    return {
      kind: 'pathscope',
      choices: [{ label: 'Deny', value: 'n', isDefault: true }]
    };
  }

  if (options?.notice) {
    return {
      kind: 'notice',
      choices: [{ label: 'OK', value: options.onEnter ?? '', isDefault: true }]
    };
  }

  const querySansMarker = query.replace(/\s*>\s*$/, '');
  const bracketMatch = querySansMarker.match(/\[([^\]]+)\]$/);
  if (bracketMatch) {
    const choices = bracketMatch[1].split('/').map((tok) => ({
      label: labelFor(tok),
      value: tok.toLowerCase(),
      isDefault: tok !== tok.toLowerCase()
    }));
    return { kind: 'choice', choices };
  }

  if (options?.onEnter !== undefined) {
    return {
      kind: 'confirm',
      choices: [
        { label: 'Continue', value: options.onEnter, isDefault: true },
        { label: 'Cancel', value: options.onEsc ?? '' }
      ]
    };
  }

  return { kind: 'input' };
}

/**
 * AgentIO - Singleton for managing I/O state
 */
class AgentIO {
  private isMainProcessFlag = false;
  private llmAbortController: AbortController | null = null;

  // Ignore repeated ESC frames while graceful serve shutdown is still in flight.
  private serveEscShutdownInProgress = false;

  // Neglected mode tracking (ESC was pressed this round)
  private neglectedModeFlag = false;

  // Neglected callbacks - called when ESC is pressed
  private onNeglectedCallbacks: Set<() => void> = new Set();

  // LineEditor management
  private activeLineEditor: LineEditor | null = null;
  // Default history with common slash commands for easy access
  private lineHistory: string[] = [
    '/mindmap compile MYCC.md',
    '/mode plan',
    'show me all the tools and skills that you can use'
  ];

  // Double Ctrl+L detection (clear conversation history)
  private static readonly CTRL_L_DOUBLE_PRESS_MS = 3000; // 3 seconds for double press
  private lastCtrlLTime: number | null = null;
  private onDoubleCtrlLCallback: (() => void) | null = null;
  private onConditionReloadCallback: (() => Promise<void>) | null = null;
  private whisperTimeout: ReturnType<typeof setTimeout> | null = null;

  // Buffer for output during user interaction (prompt displayed or wrapping up)
  private outputBuffer: Array<{
    method: 'log' | 'warn' | 'error';
    args: unknown[];
    /** WebUI mirror state at emit time. 'sent' = already delivered;
     *  'no-sink' = no callback yet (serve started later) → replay on flush;
     *  'suppressed' = deliberately held back because brief() will mirror the
     *  clean message itself → NEVER replay, or the browser gets a second,
     *  chalk-formatted copy of the same line. */
    mirror: 'sent' | 'no-sink' | 'suppressed';
  }> = [];

  // Output callback — mirrors console output to the web UI (WebSocket).
  // Set when serve mode is active, cleared on exit.
  private outputCallback: OutputCallback | null = null;

  /**
   * Display-note journal sink — the triologue transcript writer's `note()`.
   *
   * Wired once at boot by agent-repl (the owner of the writer), NOT by serve:
   * a note must be recorded even when the WebUI never runs, so /history can
   * replay the line the terminal printed. Typed structurally (the writer is not
   * imported here) so agent-io keeps its position below both the loop and the
   * serve layers.
   */
  private displayNoteSink: ((note: DisplayNote) => boolean) | null = null;

  // Flag set while brief() is executing. When true, log/warn/error suppress
  // their own outputCallback call so brief() can fire it once with the
  // clean (non-chalk-formatted) message.
  private briefDepth = 0;
  /** True while any brief() is mid-flight (see briefDepth). */
  private get inBrief(): boolean {
    return this.briefDepth > 0;
  }

  // ESC-during-ask() cancellation support
  private askResolver: ((value: string) => void) | null = null;
  private askOnEsc: string | null = null;
  // Rejecter for the currently-blocked ask() Promise. Paired with askResolver
  // so an external wake event (e.g. a peer channel join) can REJECT the
  // blocked ask() with a PromptAbortError instead of resolving it with a
  // sentinel value — the rejection propagates as a thrown exception through
  // getInput() to a catch block in prompt.ts. Nulled alongside askResolver
  // on every completion path (onDone, ESC cancel, catch, abortAsk).
  private askRejecter: ((reason: unknown) => void) | null = null;
  /** Active Stage-B question id, if this LineEditor is answering a teammate question. */
  private activeQuestionPromptId: number | null = null;
  /** The LineEditor's normal completion path, exposed for an answer from the WebUI dock. */
  private activeAskSubmit: ((value: string) => void) | null = null;
  /**
   * True while a webui blocking card is the active ask transport. Part of the
   * ask() re-entrancy guard: a card ask has no `askResolver`, so without this
   * a second ask would open a second card against one composer.
   */
  private askCardPending = false;
  /** Monotonic suffix keeping card ids unique within a millisecond. */
  private askCardSeq = 0;

  // Re-entrancy guard: queue concurrent ask() calls so the singleton
  // askResolver/askOnEsc/activeLineEditor fields are never
  // overwritten while a previous ask() is still pending.
  //
  // Without this guard, two IPC handlers that both call ask() (e.g.
  // external_path_access from two teammates reading files outside their
  // worktree simultaneously) run concurrently via fire-and-forget
  // handleChildMessage() calls. The second ask() overwrites the first's
  // askResolver, so the first ask()'s Promise never resolves — the first
  // teammate is permanently blocked.
  private askQueue: Array<() => void> = [];

  // Lifecycle

  /**
   * Initialize for main process
   * Sets up IPC message handlers for key events and resize
   */
  initMain(): void {
    this.isMainProcessFlag = true;

    // Register the auto-mode flag getter with the serve hub so a new WS
    // connection can read the current state (without this module and the
    // hub importing each other — the hub imports nothing from agentIO, and
    // agentIO keeps its serve-registry import, breaking the cycle at the
    // callback boundary). Safe to call even when serve isn't running yet:
    // the provider is simply stored and consulted on the next connect.
    //
    // LAZY: register via onServeHubReady, NOT getServeHub(). In a plain
    // terminal boot the hub was never loaded, so there is nothing to register
    // a provider with — and calling getServeHub() would throw, crashing boot.
    // onServeHubReady runs the registration immediately if the hub already
    // exists, and otherwise queues it until the serve layer materializes — so
    // a serve session (--serve activates BEFORE the loop, but /serve can also
    // activate mid-session) still registers the provider the moment the hub
    // boots, while a non-serving session parks it harmlessly.
    onServeHubReady((hub) => hub.setAutoStateProvider(() => autoState.getAuto()));

    // Handle IPC messages from coordinator
    process.on('message', (msg: { type: string; key?: KeyInfo; keys?: KeyInfo[]; columns?: number }) => {
      if (msg.type === 'neglection') {
        // ESC during ask(): cancel the question if onEsc was provided
        if (this.activeLineEditor) {
          // Terminal asks ONLY: this branch owns the LineEditor surface, and
          // the ask-card transport never sets `activeLineEditor` — an ESC
          // during an ask card routes through abortAskCards()/neglection
          // instead. So the drain below can never release a waiter while an
          // ask card owns the answer surface.
          const resolver = this.askResolver;
          const onEscValue = this.askOnEsc;
          this.askResolver = null;
          this.askOnEsc = null;
          this.askRejecter = null;
          this.activeQuestionPromptId = null;
          this.activeAskSubmit = null;
          if (onEscValue !== null) {
            // ESC cancels the question with the specified value
            this.activeLineEditor.close();
            this.activeLineEditor = null;
            this.flushOutput();
            if (resolver) resolver(onEscValue);
            // Wake the next queued ask() so it can proceed
            this.drainAskQueue();
          }
          // If onEsc not provided, ESC is ignored (main prompt no-op)
          return;
        }

        // Serve mode: the first ESC starts a graceful warm exit without
        // aborting the LLM. Ignore further ESC until shutdown settles, because
        // isRunning() can become false before gracefulShutdown() has finished.
        if (this.serveEscShutdownInProgress) return;

        const hub = tryGetServeHub();
        if (hub?.isRunning()) {
          this.serveEscShutdownInProgress = true;
          void hub
            .gracefulShutdown()
            .catch((err) => {
              agentIO.verbose('serve', `ESC shutdown error: ${String(err)}`);
            })
            .finally(() => {
              this.serveEscShutdownInProgress = false;
            });
          return; // skip standard neglection — do NOT set neglectedMode
        }

        // ESC pressed - set neglected mode and abort LLM call if running.
        // Only process if not already in neglected mode (avoid duplicate messages).
        if (!this.isNeglectedMode()) {
          this.triggerNeglection();
        }
      } else if (msg.type === 'key' && msg.key) {
        // Forward key event to active LineEditor
        this.handleKeyEvent(msg.key);
      } else if (msg.type === 'key-batch' && Array.isArray(msg.keys)) {
        // Batch key events from paste — insert atomically without submitting
        this.handleKeyBatch(msg.keys);
      } else if (msg.type === 'resize' && msg.columns) {
        // Forward resize event to active LineEditor
        this.handleResize(msg.columns);
      } else if (msg.type === 'condition_reload') {
        // skill_compile updated conditions.json — reload runtime registry
        if (this.onConditionReloadCallback) {
          this.onConditionReloadCallback().catch(() => {});
        }
      } else if (msg.type === 'serve_shutdown') {
        // Coordinator asked us to shut down serve before killing us
        // (Ctrl+C with active serve, or /load restart). This prevents
        // Vite orphan on Windows where lead.kill('SIGTERM') calls
        // TerminateProcess — the SIGTERM handler never runs.
        (async () => {
          const hub = tryGetServeHub();
          try {
            if (hub?.isRunning()) await hub.stop();
          } catch {
            /* best effort */
          }
          this.setOutputCallback(null);
          setResultCallback(null);
          sendToParent({ type: 'serve_shutdown_done' });
        })().catch(() => {
          // Even if shutdown fails, tell the Coordinator we tried
          sendToParent({ type: 'serve_shutdown_done' });
        });
      }
    });
  }

  // Type check

  /**
   * Check if running in main process
   */
  isMainProcess(): boolean {
    return this.isMainProcessFlag;
  }

  // Neglected mode (ESC pressed - quick wrap-up)

  /**
   * Check if in neglected mode (ESC was pressed this round)
   */
  isNeglectedMode(): boolean {
    return this.neglectedModeFlag;
  }

  /**
   * Set neglected mode (true = neglected, false = clear)
   */
  setNeglectedMode(value: boolean): void {
    this.neglectedModeFlag = value;
  }

  /**
   * Whether the lead is in autonomous (auto) mode. Orthogonal to plan/normal.
   * Set by the /auto slash command; cleared when ESC exits auto mode.
   * Tools that call agentIO.ask() directly (bypassing core.question()) check
   * this to avoid blocking on the user during autonomous operation.
   *
   * Delegates to the shared `autoState` singleton — the single source of
   * truth shared with Core (ctx.core). The webui mirror is handled by the
   * singleton's `onAutoChange` callback (registered in agent-repl), not here.
   */
  getAuto(): boolean {
    return autoState.getAuto();
  }

  /**
   * Enable or disable auto mode. Delegates to the `autoState` singleton,
   * which is idempotent (no-op on unchanged value), resets the streak when
   * leaving auto mode, and fires `onAutoChange` to broadcast to the webui.
   * @param value - true to enter auto mode, false to exit
   */
  setAuto(value: boolean): void {
    autoState.setAuto(value);
  }

  /**
   * Trigger neglection: set neglected mode, abort LLM call, fire callbacks.
   * Encapsulates the standard ESC-neglection logic so both the Coordinator
   * IPC 'neglection' handler and ServeHub's WS 'interrupt' message can use it.
   * No-op if already in neglected mode (caller must guard, or this method
   * silently returns when already neglected to avoid duplicate processing).
   */
  triggerNeglection(): void {
    if (this.isNeglectedMode()) {
      return; // already neglecting — avoid duplicate aborts/callbacks
    }
    // Set neglected mode (subsequent logs will be buffered)
    this.setNeglectedMode(true);
    // Lead asks are BLOCKING cards, never dock entries, so an interrupt must
    // cancel the outstanding card — otherwise the tool that raised the ask can
    // never return to STOP.
    tryGetServeHub()?.abortAskCards();

    const controller = this.getLlmAbortController();
    if (controller) {
      controller.abort();
    }
    // Notify all neglected listeners (e.g., exec to skip subprocess wait)
    for (const cb of this.onNeglectedCallbacks) {
      // Wrap each callback to prevent unhandled rejections from
      // async callbacks (e.g., escAware's onNeglectedHandler) and
      // sync throws from any listener.
      try {
        const maybePromise: unknown = cb();
        if (maybePromise && typeof (maybePromise as { catch?: unknown }).catch === 'function') {
          (maybePromise as Promise<unknown>).catch(() => {});
        }
      } catch {
        // Sync errors from neglected callbacks are swallowed
      }
    }
    this.onNeglectedCallbacks.clear();
  }

  /**
   * Register a callback to be called when ESC is pressed (neglected)
   * @returns Unsubscribe function to remove the callback
   */
  onNeglected(callback: () => void): () => void {
    this.onNeglectedCallbacks.add(callback);
    return () => {
      this.onNeglectedCallbacks.delete(callback);
    };
  }

  // Output buffering during user interaction

  /**
   * Check if we're in "interaction mode" (should buffer output)
   * Returns true if:
   * - Neglected mode is active (ESC pressed, wrapping up)
   * - LineEditor is active (prompt displayed, waiting for input)
   */
  isInteractionMode(): boolean {
    return this.neglectedModeFlag || this.activeLineEditor !== null;
  }

  /**
   * Console replacement: log (buffers if in interaction mode)
   */
  /**
   * Journal a plain log/warn/error line as a DISPLAY NOTE.
   *
   * The callback mirror above is serve-lifetime only, and /history is a
   * projection of the journal — so without this a raw console line reached the
   * socket and vanished on the next refresh (P1-5: brief lines were durable,
   * log/warn/error were not). Suppressed inside brief(): those inner calls are
   * the chalk body of a line brief() journals itself, so recording them here
   * would duplicate it as garbled ANSI (row lead-044) — the same reason the
   * mirror is suppressed.
   *
   * `synthetic` is deliberately NOT set: it means machine ORIGIN (hook engine,
   * debug bookkeeping) and the projection drops such rows from BOTH sinks. A raw
   * console line is real output the terminal shows, so hiding it after a reload
   * would be a parity break in the opposite direction.
   *
   * The `tool: 'console'` label is what makes these rows ALWAYS visible in the
   * WebUI (isMessageVisible shows every labelled row regardless of 详细日志), which
   * is intentional: the label is the visible marker that this is raw console
   * output rather than an agent statement, and hiding it behind the toggle would
   * make warn/error output silently missing. The toggle governs UNLABELLED rows.
   */

  log(...args: unknown[]): void {
    // Classify the WebUI mirror state so flushOutput() replays ONLY the lines
    // serve never received. "Inside brief()" and "no callback yet" are
    // different facts: brief() mirrors its own clean message, so replaying its
    // chalk-formatted body would duplicate it as garbled ANSI (row lead-044).
    const mirror: 'sent' | 'no-sink' | 'suppressed' = this.outputCallback
      ? this.inBrief
        ? 'suppressed'
        : 'sent'
      : 'no-sink';
    if (this.isInteractionMode()) {
      this.outputBuffer.push({ method: 'log', args, mirror });
    } else {
      console.log(...args);
    }
    if (this.outputCallback && !this.inBrief) {
      this.outputCallback('log', args, undefined);
    }
  }

  /**
   * Console replacement: warn (buffers if in interaction mode)
   */
  warn(...args: unknown[]): void {
    const mirror: 'sent' | 'no-sink' | 'suppressed' = this.outputCallback
      ? this.inBrief
        ? 'suppressed'
        : 'sent'
      : 'no-sink';
    if (this.isInteractionMode()) {
      this.outputBuffer.push({ method: 'warn', args, mirror });
    } else {
      console.warn(...args);
    }
    if (this.outputCallback && !this.inBrief) {
      this.outputCallback('warn', args, undefined);
    }
  }

  /**
   * Console replacement: error (buffers if in interaction mode)
   */
  error(...args: unknown[]): void {
    const mirror: 'sent' | 'no-sink' | 'suppressed' = this.outputCallback
      ? this.inBrief
        ? 'suppressed'
        : 'sent'
      : 'no-sink';
    if (this.isInteractionMode()) {
      this.outputBuffer.push({ method: 'error', args, mirror });
    } else {
      console.error(...args);
    }
    if (this.outputCallback && !this.inBrief) {
      this.outputCallback('error', args, undefined);
    }
  }

  /**
   * Brief log — always visible, timestamped, color-coded.
   * Used for user-facing status updates (tool execution, milestones, errors).
   * Identical format to Core.brief() but available without ctx.
   * @param level - 'info' | 'warn' | 'error'
   * @param tool - Tool/module name (used for color selection)
   * @param message - Main message text
   * @param detail - Optional greyed detail shown after the tool tag
   */
  brief(
    level: 'info' | 'warn' | 'error',
    tool: string,
    message: string,
    detail?: string,
    opts?: { synthetic?: boolean; crossroad?: CrossroadCardWire; echoOf?: 'message' }
  ): void {
    const now = new Date();
    const timestamp = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    const colorFn = getToolColor(tool);
    const prefix = `${chalk.gray(`[${timestamp}]`)} ${colorFn(`[${tool}]`)}`;
    const detailPart = detail ? ` ${chalk.gray(detail)}` : '';
    const header = `${prefix}${detailPart}`;

    // Suppress outputCallback inside log/warn/error during brief() — the
    // chalk-formatted header would render as garbled ANSI codes in the WebUI.
    // Instead, brief() fires outputCallback once below with the clean message.
    // Refcount (row lead-044): a nested brief()/verbose() inside this one must
    // not clear the suppression early, or the inner chalk line is mirrored as
    // garbled ANSI before brief() fires its clean callback.
    this.briefDepth++;
    switch (level) {
      case 'error':
        this.error(`${header}\n${chalk.red(message)}`);
        break;
      case 'warn':
        this.warn(`${header}\n${chalk.yellow(message)}`);
        break;
      default:
        this.log(`${header}\n${message}`);
    }
    this.briefDepth = Math.max(0, this.briefDepth - 1);

    // Journal a DISPLAY NOTE — the durable record BOTH surfaces replay.
    //
    // Placed HERE, after the nested log/warn/error call, because those inner
    // calls are the chalk-formatted body of this same line: recording them
    // separately would journal one printed line twice (the `mirror` tri-state
    // exists for exactly that reason). One brief() call = one note record =
    // one terminal line = one /history row.
    //
    // Not conditioned on serve: a terminal-only run must record it too, or the
    // first page load after `/serve` starts would miss everything printed
    // before it. Append failure is the sink's problem to report; the line is
    // already on screen either way.
    if (this.displayNoteSink) {
      try {
        this.displayNoteSink({
          level,
          tool,
          // Verbatim: the journal note, the terminal echo and the WebUI row all
          // carry the model's text as written. The WebUI renders a CLOSING end
          // keyword as a capsule tag; nothing is deleted anywhere.
          text: stripInternalMarkup(message),
          at: timestamp,
          ...(detail ? { detail: stripInternalMarkup(detail) } : {}),
          ...(opts?.synthetic ? { synthetic: true } : {}),
          ...(opts?.crossroad ? { crossroad: opts.crossroad as unknown as Record<string, unknown> } : {}),
          // A terminal ECHO of prose already journaled as its own message
          // record: the row comes from that message, so the display projection
          // drops this note (see DisplayNote.echoOf). Without it the WebUI drew
          // the same assistant paragraph twice — once as the message row (with
          // actions) and once as an unlabeled-action copy from the echo.
          ...(opts?.echoOf ? { echoOf: opts.echoOf } : {})
        });
      } catch {
        // A journal failure must never break the printed line.
      }
    }

    // NO second mirror to the WebUI happens here.
    //
    // The note record above is the ONLY copy of this line, and the live socket
    // is fed from that same record (JsonlTranscriptWriter.setDisplayObserver →
    // the hub's fan-out), so the browser is a projection of the journal rather
    // than a parallel push. Mirroring here as well is exactly what shipped one
    // line twice — once live, once replayed from /history.
  }

  /**
   * Verbose log — only outputs when -v flag is set.
   * Used for operational detail (tool args, results, load events).
   * Identical format to Core.verbose() but available without ctx.
   * @param tool - Tool/module name for the verbose tag
   * @param message - Log message
   * @param data - Optional data to pretty-print as JSON
   */
  verbose(tool: string, message: string, data?: unknown): void {
    if (!isVerbose()) return;

    const timestamp = new Date().toISOString();
    const prefix = chalk.gray(`[${timestamp}]`) + chalk.magenta(`[verbose][${tool}]`);

    // Terminal-only by construction: log() journals nothing, so a `-v` line
    // cannot drift into the durable chat log and no suppression flag has to be
    // held across these calls.
    if (data !== undefined) {
      this.log(`${prefix} ${message}`);
      this.log(chalk.gray(JSON.stringify(data, null, 2)));
    } else {
      this.log(`${prefix} ${message}`);
    }
  }

  /**
   * Flush buffered output to console
   * Called after user interaction completes (prompt submitted or wrap-up done)
   */
  flushOutput(): void {
    const buffer = [...this.outputBuffer];
    this.outputBuffer = [];

    for (const { method, args, mirror } of buffer) {
      // Replay ONLY what serve never received: a line emitted before the
      // output callback existed. 'suppressed' lines were mirrored by brief()
      // itself (clean text, tool label) — replaying them would send a second,
      // chalk-formatted copy. Order is preserved so the browser transcript
      // matches the terminal one (row lead-044).
      if (mirror === 'no-sink' && this.outputCallback) {
        this.outputCallback(method, args, undefined);
      }
      switch (method) {
        case 'log':
          console.log(...args);
          break;
        case 'warn':
          console.warn(...args);
          break;
        case 'error':
          console.error(...args);
          break;
      }
    }
  }

  /**
   * Set callback for double Ctrl+L (clear conversation history)
   * Called from the prompt state handler when Triologue is available
   */
  setDoubleCtrlLCallback(callback: (() => void) | null): void {
    this.onDoubleCtrlLCallback = callback;
  }

  /**
   * Set callback for condition reload (triggered by skill_compile via IPC)
   * Called from agent-repl.ts after creating the ConditionRegistry
   */
  setConditionReloadCallback(callback: (() => Promise<void>) | null): void {
    this.onConditionReloadCallback = callback;
  }

  /**
   * Set the output callback for serve mode (web UI mirroring).
   * When set, log/warn/error/brief also forward to this callback (WebSocket).
   * Pass null to clear (on serve exit).
   */
  setOutputCallback(cb: OutputCallback | null): void {
    this.outputCallback = cb;
  }

  /**
   * Register the display-note journal sink (the transcript writer's `note()`).
   *
   * Called once at boot by agent-repl — NOT by serve. The note must be journaled
   * whether or not a browser ever connects, which is why the owner of the writer
   * wires it and the serve layer only later observes the resulting records.
   * Pass null to detach (tests).
   */
  setDisplayNoteSink(sink: ((note: DisplayNote) => boolean) | null): void {
    this.displayNoteSink = sink;
  }

  /**
   * Clear whisper line and reset Ctrl+L timing state
   */
  private clearCtrlLState(): void {
    this.lastCtrlLTime = null;
    if (this.whisperTimeout) {
      clearTimeout(this.whisperTimeout);
      this.whisperTimeout = null;
    }
    if (this.activeLineEditor) {
      this.activeLineEditor.setWhisper(null);
    }
  }

  // Key event handling (for LineEditor)

  /**
   * Handle a batch of key events from Coordinator (via IPC)
   * Used for paste — all keys from a single stdin data event are
   * processed atomically. The combined text is inserted into the
   * active LineEditor without submitting.
   */
  handleKeyBatch(keys: KeyInfo[]): void {
    if (!this.activeLineEditor) return;

    // Join all key sequences into a single string.
    // Return/enter keys are mapped to \n (line feed) for insertion
    // into the editor content, so pasted multi-line text renders
    // correctly with visible line breaks.
    const text = keys.map((k) => (k.name === 'return' || k.name === 'enter' ? '\n' : k.sequence)).join('');
    if (text.length === 0) return;

    // Insert at current cursor position in the line editor
    this.activeLineEditor.insertAtCursor(text);
  }

  /**
   * Handle a key event from Coordinator (via IPC)
   * Intercepts Ctrl+L for double-press detection and whisper line management
   * Forwards other keys to active LineEditor
   */
  handleKeyEvent(key: KeyInfo): void {
    if (!this.activeLineEditor) {
      return;
    }

    // Intercept Ctrl+L for double-press detection
    if (key.ctrl && key.name === 'l') {
      const now = Date.now();
      const timeSinceLast = this.lastCtrlLTime ? now - this.lastCtrlLTime : Infinity;

      // Double Ctrl+L within 3s: clear screen, clear whisper, execute callback
      if (timeSinceLast < AgentIO.CTRL_L_DOUBLE_PRESS_MS && this.onDoubleCtrlLCallback) {
        this.clearCtrlLState();
        this.activeLineEditor.clearScreen();
        try {
          this.onDoubleCtrlLCallback();
        } catch {
          // Ignore callback errors
        }
        this.activeLineEditor.setWhisper(chalk.green('Conversation cleared. Starting fresh.'));
        return;
      }

      // First Ctrl+L: clear screen, show whisper line, track time
      this.lastCtrlLTime = now;
      this.activeLineEditor.clearScreen();

      // Show whisper line with 3s auto-clear
      this.activeLineEditor.setWhisper('Press Ctrl+L again to clear history', AgentIO.CTRL_L_DOUBLE_PRESS_MS);

      // Clear timing state when whisper auto-clears
      this.whisperTimeout = setTimeout(() => {
        this.lastCtrlLTime = null;
        this.whisperTimeout = null;
      }, AgentIO.CTRL_L_DOUBLE_PRESS_MS);

      return;
    }

    // Forward other keys to LineEditor
    this.activeLineEditor.handleKey(key);
  }

  /**
   * Handle terminal resize event from Coordinator
   * Forwards to active LineEditor if one exists and updates COLUMNS env var
   * so subprocesses spawned later inherit the correct terminal width.
   */
  handleResize(columns: number): void {
    process.env.COLUMNS = String(columns);
    if (this.activeLineEditor) {
      this.activeLineEditor.resize(columns);
    }
  }

  // Question (main process only)

  /**
   * Wake the next queued ask() call (if any) so it can proceed now that
   * the current ask() has resolved. Called from every ask() completion
   * path (onDone, ESC cancel, catch, abortAsk).
   */
  private drainAskQueue(): void {
    const next = this.askQueue.shift();
    if (next) next();
  }

  /**
   * Whether a PROMPT wait is currently blocked — i.e. the loop is in the
   * PROMPT state waiting for user input, either via a terminal ask() or a
   * serve waitForInput(). Used by the channel-join callback (agent-repl.ts)
   * to guard setAuto(true)/abortAsk/rejectInput so they only fire when a
   * PROMPT wait is actually blocked, not unconditionally mid-pass (which
   * would flip auto mode while the loop is in COLLECT/LLM/HOOK/TOOL).
   *
   * Terminal path: a blocked ask() has askRejecter set.
   * Serve path: ServeHub.waitForInput has inputRejecter set.
   * Returns false in all other states (COLLECT, LLM, HOOK, TOOL, STOP, AWAIT).
   */
  isPromptBlocked(): boolean {
    // Terminal: askRejecter is set only while a terminal ask() is blocked.
    if (this.askRejecter !== null) return true;
    // Serve: delegate to ServeHub when the serve layer has loaded (per-card
    // resolvers are NOT a PROMPT wait; only the top-level waitForInput
    // rejecter counts). A null hub means serve never started → not blocked.
    if (tryGetServeHub()?.isInputBlocked()) return true;
    return false;
  }

  /**
   * Reject a blocked terminal `ask()` when an external event (currently a
   * peer channel joining) must abort the PROMPT wait and redirect the loop
   * to AWAIT. Rejects the pending ask() Promise with a {@link PromptAbortError}
   * so the rejection propagates as a thrown exception through
   * `UserInputProvider.getInput()` to a `catch` block in prompt.ts, which
   * returns `AgentState.AWAIT`.
   *
   * Mirrors the ESC-during-ask() cancel path (agent-io.ts neglection handler):
   * capture the rejecter, close the LineEditor, null the singleton fields,
   * flush buffered output, reject, then wake the next queued ask(). No-op
   * when no ask() is blocked (askRejecter null) — e.g. not in PROMPT, or in
   * serve mode (which uses per-card resolvers and is handled by
   * ServeHub.rejectInput). Safe to call unconditionally from the channel-join
   * callback.
   */
  abortAsk(): void {
    const rejecter = this.askRejecter;
    const lineEditor = this.activeLineEditor;
    if (rejecter === null || lineEditor === null) {
      // No blocked terminal ask() to wake (not in PROMPT, or serve mode which
      // uses per-card resolvers). Nothing to do.
      return;
    }
    // Clear the singleton cancellation state first so a concurrent key event
    // can't double-resolve/reject.
    this.askResolver = null;
    this.askOnEsc = null;
    this.askRejecter = null;
    this.activeQuestionPromptId = null;
    this.activeAskSubmit = null;
    lineEditor.close();
    this.activeLineEditor = null; // clear FIRST so isInteractionMode() returns false
    this.flushOutput();
    rejecter(new PromptAbortError());
    // Wake the next queued ask() so it can proceed.
    this.drainAskQueue();
  }

  /**
   * Complete the active terminal Stage-B prompt with an answer submitted
   * through the WebUI dock. Reuse the LineEditor's regular completion callback
   * so its cleanup/default/journal continuation remains exactly one path.
   */
  resolveQuestionPrompt(id: number, answer: string): boolean {
    if (this.activeQuestionPromptId !== id || !this.activeAskSubmit) return false;
    this.activeAskSubmit(answer);
    return true;
  }

  /**
   * Ask user a question via line editor
   * Only available in main process
   *
   * Creates a LineEditor instance and waits for input via IPC key events
   * While waiting, polls for wrap-up completion and displays it above the prompt
   *
   * @param query - The question to display, or the prompt text if useAsPrompt is true
   * @param options - Optional settings: useAsPrompt, initialContent, onEsc, onEnter
   */
  /**
   * Ask via a webui BLOCKING card and park the ask() re-entrancy flag for the
   * duration. Returns the answer string; a card cancelled by stop()/`/clear`/
   * last-browser-disconnect (waitForCardResponse → null) resolves to
   * `ASK_CARD_ABANDONED_ANSWER`, never to the `onEsc` default — an abandoned
   * card must not be mistaken for a user "No". A headless daemon exits rather
   * than hanging on a card nobody can see.
   */
  private async askViaCard(hub: ServeHubLike, query: string, options?: AskOptions): Promise<string> {
    const classified = classifyAsk(query, options);
    this.askCardPending = true;
    try {
      const cardId = `ask-${Date.now()}-${++this.askCardSeq}`;
      hub.broadcastCard({
        type: 'card',
        cardId,
        query,
        kind: classified.kind,
        options: classified.choices,
        initialContent: options?.initialContent,
        pathscope: options?.pathScope
      });
      const answer = await hub.waitForCardResponse(cardId, { askCard: true });
      if (!hub.isRunning()) {
        // A restart in progress keeps the same resolver alive on the same
        // port — re-await it. A headless daemon must exit, not hang. The
        // re-await re-registers the card as cancellable: the resolver's own
        // `askCardIds.delete` ran when the first await settled.
        if (hub.isRestarting()) {
          const reAnswer = await hub.waitForCardResponse(cardId, { askCard: true });
          if (hub.isRestarting()) return ASK_CARD_ABANDONED_ANSWER;
          if (shouldDaemon() && !hub.isRunning()) throw new ServeDetachedExitError();
          return reAnswer ?? ASK_CARD_ABANDONED_ANSWER;
        }
        if (shouldDaemon()) throw new ServeDetachedExitError();
      }
      return answer ?? ASK_CARD_ABANDONED_ANSWER;
    } finally {
      this.askCardPending = false;
      this.drainAskQueue();
    }
  }

  async ask(query: string, options?: AskOptions): Promise<string> {
    if (!this.isMainProcessFlag) {
      throw new Error('question() only available in main process');
    }

    // Re-entrancy guard: only ONE ask may be outstanding at a time. Two
    // concurrent asks would fight over a single answer surface (the terminal
    // LineEditor singleton, or two webui cards against one composer), which
    // orphans the first caller's Promise and permanently blocks it (e.g. a
    // teammate waiting for an external_path_access or grant_request response).
    // It must sit ABOVE the transport branch so it covers every transport.
    if (this.askResolver !== null || this.askCardPending) {
      await new Promise<void>((release) => {
        this.askQueue.push(release);
      });
    }

    // Re-read the hub AFTER the wait: a queued ask may be arriving long after
    // this call started, and the transport decision must reflect the current
    // client state.
    const hub = tryGetServeHub();

    // Webui transport: a BLOCKING card. A lead-side ask stops the loop, so it
    // must look like a stop — it never rides the browsable question dock
    // (docs/question-dock-prototype.md §3.4: teammate questions go to the
    // dock, lead asks are blocking or invalidated). The composer locks while
    // the card is outstanding, exactly like the Retry confirm.
    //
    // Broadcasting to zero clients would strand this await forever, so the
    // card path requires a live attached browser; forceTerminal pins a prior
    // prompt-stage transport decision across a browser-connect race.
    if (!options?.forceTerminal && hub?.isRunning() && hub.hasWebClient()) {
      return this.askViaCard(hub, query, options);
    }

    const useAsPrompt = options?.useAsPrompt ?? false;
    const initialContent = options?.initialContent;

    // Clear any pending neglected mode before entering ask()
    // This handles the race condition where ESC is pressed while ask() is waiting:
    // 1. User presses ESC while ask() is waiting
    // 2. Coordinator sends neglection IPC message
    // 3. IPC message is queued but not yet processed
    // 4. User presses Enter to submit answer
    // 5. ask() resolves, activeLineEditor becomes null
    // 6. IPC message is processed - but neglectedModeFlag was already cleared here
    this.neglectedModeFlag = false;
    this.flushOutput();

    const prompt = useAsPrompt ? query : '> ';
    if (!useAsPrompt) {
      // Display query text separately (for questions from children)
      console.log(query);
    }

    return new Promise((resolve, reject) => {
      // Store resolver/rejecter and ESC/Enter options for cancellation support.
      // The rejecter lets abortAsk() reject this Promise with a PromptAbortError
      // when an external event (channel join) aborts the PROMPT wait.
      this.askResolver = resolve;
      this.askRejecter = reject;
      this.askOnEsc = options?.onEsc ?? null;

      // Wrap-up polling timer
      let wrapUpPollTimer: ReturnType<typeof setInterval> | null = null;

      const stopPolling = () => {
        if (wrapUpPollTimer) {
          clearInterval(wrapUpPollTimer);
          wrapUpPollTimer = null;
        }
      };

      // Poll for wrap-up completion and display it above the prompt
      const pollWrapUp = () => {
        if (wrapUpPollTimer) return;

        const timer = setInterval(() => {
          if (tryDisplayWrapUp(this.activeLineEditor)) {
            stopPolling();
          }
        }, 100);

        wrapUpPollTimer = timer;
      };

      // Start polling if there's a pending wrap-up
      if (getWrapUpState().promise) {
        console.log('Mycc is wrapping up...');
        pollWrapUp();
      }

      try {
        const onDone = (value: string) => {
          // Stop wrap-up polling
          stopPolling();

          // Save history
          this.lineHistory = this.activeLineEditor?.getHistory() || [];
          this.activeLineEditor?.close();
          this.activeLineEditor = null; // Clear FIRST - so isInteractionMode() returns false

          // Clear ask cancellation state
          this.askResolver = null;
          this.askOnEsc = null;
          this.askRejecter = null;
          this.activeQuestionPromptId = null;
          this.activeAskSubmit = null;

          // Flush buffered output (after clearing activeLineEditor)
          this.flushOutput();

          // On empty input (Enter with no text), resolve to a sensible
          // default so the bracket convention is honored even in the
          // terminal path: 1) explicit onEnter option (caller-provided
          // default), else 2) the [?/?] bracket default token parsed from
          // the query (e.g. [y/N]->'n', [Y/n]->'y', [1/2/3/4]->'4'),
          // else 3) the bare empty string. This keeps terminal behavior in
          // sync with the serve-mode card classification above and removes
          // the need for every caller to patch its own "empty means default"
          // check (the bug that caused git_commit's "User responded: "" when
          // Enter meant No).
          let finalValue = value;
          if (value === '') {
            finalValue = options?.onEnter !== undefined ? options.onEnter : (parseBracketDefault(query) ?? value);
          }
          resolve(finalValue);

          // Wake the next queued ask() so it can proceed
          this.drainAskQueue();
        };
        this.activeQuestionPromptId = options?.questionId ?? null;
        this.activeAskSubmit = options?.questionId !== undefined ? onDone : null;
        this.activeLineEditor = new LineEditor({
          prompt,
          stdout: process.stdout,
          onDone,
          history: this.lineHistory,
          onContentChange: (content: string) => {
            if (content.startsWith('/')) {
              const trimmed = content.slice(1);
              const spaceIdx = trimmed.indexOf(' ');

              if (trimmed.length === 0) {
                // State 1: just "/"
                this.activeLineEditor?.setWhisper('slash command: get help by /help');
              } else if (spaceIdx >= 0) {
                // State 4/5/6: command + space + optional subcommand
                const cmdName = trimmed.slice(0, spaceIdx);
                const cmd = slashRegistry.get(cmdName);
                const resolvedName = cmd ? cmd.name : cmdName;
                const subs = COMMAND_SUBCOMMANDS[resolvedName];

                if (subs) {
                  const afterSpace = trimmed.slice(spaceIdx + 1);
                  if (afterSpace.length === 0) {
                    // State 4: just "/wiki " — show all subcommands
                    this.activeLineEditor?.setWhisper(`/${resolvedName} → ${subs.join(', ')}`);
                  } else {
                    // State 5/6: user typing subcommand — filter by prefix
                    const matching = subs.filter((s) => s.startsWith(afterSpace));
                    if (matching.length > 0) {
                      // State 5: partial subcommand match
                      this.activeLineEditor?.setWhisper(`/${resolvedName} → ${matching.join(', ')}`);
                    } else if (cmd) {
                      // State 6: no subcommand match — fallback to description
                      this.activeLineEditor?.setWhisper(cmd.description);
                    }
                  }
                } else if (cmd) {
                  // Command has no subcommands, just show description
                  this.activeLineEditor?.setWhisper(cmd.description);
                }
              } else {
                // State 2/3: typing command name (no space yet)
                const cmd = slashRegistry.get(trimmed);
                if (cmd) {
                  // Exact match — show description (with subcommand hint if available)
                  const subs = COMMAND_SUBCOMMANDS[cmd.name];
                  const hint = subs ? `${cmd.description} → ${subs.join(', ')}` : cmd.description;
                  this.activeLineEditor?.setWhisper(hint);
                } else {
                  // Partial match — filter command names by prefix
                  const all = slashRegistry.list();
                  const matches = all.filter((n) => n.startsWith(trimmed));
                  if (matches.length > 0) {
                    this.activeLineEditor?.setWhisper(`/${matches.join(', /')}`);
                  }
                }
              }
            } else if (content.startsWith('!')) {
              this.activeLineEditor?.setWhisper('run command in another terminal');
            } else {
              // Clear whisper when leaving / or ! prefix
              this.activeLineEditor?.setWhisper(null);
            }
          }
        });

        // Pre-fill content if provided
        if (initialContent) {
          this.activeLineEditor.setContent(initialContent);
        }

        // Check if wrap-up already completed while LineEditor was starting
        if (tryDisplayWrapUp(this.activeLineEditor)) {
          stopPolling();
        }
      } catch (e) {
        stopPolling();
        this.askResolver = null;
        this.askOnEsc = null;
        this.askRejecter = null;
        this.activeQuestionPromptId = null;
        this.activeAskSubmit = null;
        // Wake the next queued ask() so it can proceed
        this.drainAskQueue();
        throw e;
      }
    });
  }

  // LLM Abort handling

  /**
   * Create an AbortController for LLM calls
   * The caller should store the signal and pass it to retryChat
   */
  createLlmAbortController(): AbortController {
    const controller = new AbortController();
    this.llmAbortController = controller;
    return controller;
  }

  /**
   * Clear the LLM abort controller after call completes
   */
  clearLlmAbortController(): void {
    this.llmAbortController = null;
  }

  /**
   * Get the current LLM abort controller (if any)
   * Used for inlining abort logic
   */
  getLlmAbortController(): AbortController | null {
    return this.llmAbortController;
  }

  /**
   * Execute a command in a subprocess (the bash tool). Delegates the spawn +
   * timeout + process-kill logic to runExec() in agent-exec.ts; the only
   * state coupling is the ESC (neglected) callback, which lets an ESC press
   * resolve the wait early with the partial output collected so far (the
   * subprocess keeps running in the background).
   *
   * The shell is selected once at startup by shell-detect.ts; runExec()
   * commits to that choice and does not fall back. See agent-exec.ts and the
   * windows-shell-strategy skill.
   */
  async exec(options: ExecOptions): Promise<ExecResult> {
    return runExec(options, (cb) => this.onNeglected(cb));
  }
}

// Simple singleton - just export a new instance
export const agentIO = new AgentIO();
