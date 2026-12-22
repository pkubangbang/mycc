/**
 * tool.ts - TOOL state handler
 *
 * Executes tool calls from the hook result sequentially.
 * Handles ESC interruption, hook blocking, sequence tracking,
 * ResultTooLargeError, confusion scoring, and deferred messages.
 */

import { AgentState } from '../state-machine.js';
import type { MachineEnv, TurnVars, ChatData, HandlerResult } from '../state-machine.js';
import { agentIO } from '../agent-io.js';
import { ResultTooLargeError } from '../../types.js';
import { loader } from '../../context/shared/loader.js';
import { isVerbose } from '../../config.js';
import { loopEvents } from '../loop-events.js';
import { stampBriefResult } from '../triologue/recap-note.js';
import { isCancellation } from '../cancellation.js';
import { splitReadAnchor } from '../../utils/path.js';
import { triggerTitleArchive } from '../title-archive-trigger.js';
import { parseIntent, isReadOnlyVerb } from '../../context/grant/intent-parser.js';

// Tools that are purely exploratory (information gathering)
const EXPLORATION_TOOLS = new Set([
  'read_file',
  'web_search',
  'web_fetch',
  'brief',
  'issue_list',
  'bg_print',
  'tm_print',
  'question',
  'recall'
]);

/**
 * Upper bound on paths TOOL remembers per round. COLLECT only consumes the
 * newest `PITFALL_MAX_FILES` (3), but the extra headroom is deliberate: the
 * list is a ring of "recently read", and a round that reads many files should
 * not lose the ordering that decides which three win.
 */
const MAX_READ_FILES_TRACKED = 10;

/**
 * Whether this tool call is pure information gathering, and therefore must
 * not charge confusion.
 *
 * `EXPLORATION_TOOLS` alone is a NAME set, so `bash` never matched it and three
 * similar `rg` / `Get-Content` rounds charged +3 each — exploration alone could
 * open the hint gate. A bash call is classified by its INTENT verb instead
 * (the same `parseIntent` / `isReadOnlyVerb` pair the teammate worker uses),
 * which is platform-agnostic: a PowerShell read is recognised where the old
 * name-based test could not be.
 *
 * Unparseable or absent intent keeps the pre-existing behaviour (counts as
 * mutating), so this can only LOWER charges, never raise them.
 */
function isExplorationCall(toolName: string, args: unknown): boolean {
  if (EXPLORATION_TOOLS.has(toolName)) return true;
  if (toolName !== 'bash') return false;
  const rawIntent = (args as Record<string, unknown> | null)?.['intent'];
  if (typeof rawIntent !== 'string') return false;
  const parsed = parseIntent(rawIntent);
  return parsed ? isReadOnlyVerb(parsed.verb) : false;
}

/**
 * Check if a tool call indicates an error
 */
function isErrorResult(result: string): boolean {
  if (!result) return false;
  const lower = result.toLowerCase();
  // Common error prefixes
  if (lower.startsWith('error:') || lower.startsWith('error ') || lower.startsWith('fatal:')) return true;
  // Shell exit codes
  if (/command failed with exit code \d+/.test(lower)) return true;
  // Node.js error patterns
  if (lower.includes('eacces') || lower.includes('enoent') || lower.includes('eperm')) return true;
  // Permission denied
  if (lower.includes('permission denied')) return true;
  // Not found / does not exist
  if (lower.includes('not found') || lower.includes('does not exist') || lower.includes('no such file')) return true;
  return false;
}

export async function handleTool(env: MachineEnv, turn: TurnVars, chat: ChatData): Promise<HandlerResult> {
  const { triologue, ctx, sequence } = env;
  const hookResult = chat.hookResult;
  if (!hookResult) return AgentState.COLLECT;

  // Execute each tool call sequentially
  for (const toolCall of hookResult.calls) {
    // ESC: abort current tool and return to STOP for centralized wrap-up
    if (agentIO.isNeglectedMode()) {
      // Observability: emit esc_interrupt (silent when no listeners)
      loopEvents.emit('esc_interrupt', { state: 'tool' });
      // Skip any remaining pending tool calls to maintain triologue parity
      // (tool responses must follow assistant tool_calls)
      triologue.skipPendingTools(
        'Tool use interrupted - user pressed ESC.',
        'Tool use skipped due to ESC interruption.'
      );
      // Return STOP for centralized wrap-up (stop.ts handles startWrapUp +
      // auto-off + setNeglectedMode). Neglected mode is NOT cleared here.
      return AgentState.STOP;
    }

    const toolCallId = toolCall.id;
    const toolName = toolCall.function.name;
    // Declared at loop-body scope (not inside the try) so the catch below can
    // read the signal this call actually ran with.
    let toolSignal: AbortSignal | undefined;

    // Hook-blocked call: register rejection, continue to next
    if (hookResult.blockedCalls.has(toolCallId)) {
      triologue.tool(toolName, hookResult.blockedCalls.get(toolCallId)!, toolCallId);
      agentIO.verbose('hook', `blocked ${toolName}: ${hookResult.blockedCalls.get(toolCallId)}`);
      continue;
    }

    if (isVerbose()) {
      agentIO.verbose('tool', `Executing: ${toolName}`);
      agentIO.verbose('tool', `Args: ${JSON.stringify(toolCall.function.arguments).slice(0, 200)}`);
    }

    try {
      // Use escAware for ESC-interruptible tool execution. The controller is
      // exposed to the catch below via `toolSignal` so it can ask "was THIS
      // call cancelled?" using the signal it actually ran with — a handler that
      // re-wraps the abort into a new Error would otherwise look like an
      // ordinary tool failure.
      const output = await ctx.core.escAware(
        async (abortController) => {
          toolSignal = abortController.signal;
          return await loader.execute(
            toolName,
            ctx,
            toolCall.function.arguments as Record<string, unknown>,
            abortController.signal
          );
        },
        () => 'Tool interrupted by user.'
      );

      if (isVerbose()) {
        agentIO.verbose('tool', `Result: ${toolName}`, { outputLength: output.length });
      }

      // A brief's success result is stamped with its HASH — `[<hash>] OK`
      // — here, and only here: the handler receives no call id, so the loop is
      // the one place that can render it. The hash is `briefHash(callId)`, the
      // token a reader can cite, so a brief is addressable the moment it lands.
      // Only the pristine "OK…" result is stamped: an error or a plan-scope-less
      // variant is never relabelled as one. See recap-note.ts stampBriefResult.
      const resultContent = toolName === 'brief' ? stampBriefResult(output, toolCallId) : output;

      // Observability: emit tool_executed (silent when no listeners)
      loopEvents.emit('tool_executed', { tool: toolName, outputLength: output.length });

      sequence.add({
        tool: toolName,
        args: toolCall.function.arguments as Record<string, unknown>,
        result: resultContent,
        timestamp: Date.now()
      });

      triologue.tool(toolName, resultContent, toolCallId);

      // Title-anchor archiving trigger: when a mycc_title result lands, enqueue
      // a fire-and-forget segment archive of everything up to the PREVIOUS
      // title anchor. The observed assistant index of THIS batch is found by
      // scanning the true array for the assistant message carrying this call id.
      if (toolName === 'mycc_title') {
        triggerTitleArchive(triologue, triologue.indexAssistantWithToolCall(toolCallId));
      }

      // Track this tool call for semantic duplication detection
      await env.requestEmbeddingTracker.addEntry(toolName, toolCall.function.arguments as Record<string, unknown>);

      // NOTE: Context-overflow auto-compact no longer runs here. It has been
      // relocated to the top of the LLM stage (llm.ts), where
      // loader.getToolsForScope(scope) is in scope and triologue.getMessages()
      // is the exact cache prefix the next LLM call will use — so the forkChat
      // inside compact() is a guaranteed cache hit. If a tool result pushes us
      // over the threshold here, the next LLM stage entry catches it (at most
      // one extra tool result over threshold, which is harmless: the model's
      // context window is larger than TOKEN_THRESHOLD).

      // Semantic duplication detection via embedding similarity.
      // Replaces the old "same tool name in last 5 calls" heuristic.
      // Exploration calls (read-only tools, and a bash whose intent verb is
      // READ/FIND/TEST) don't affect confusion — see isExplorationCall().
      if (!isExplorationCall(toolName, toolCall.function.arguments)) {
        const maxSim = env.requestEmbeddingTracker.getMaxSimilarity();
        const delta = env.requestEmbeddingTracker.similarityToDelta(maxSim);
        if (delta > 0) {
          ctx.core.increaseConfusionIndex(delta);
        } else {
          // No semantic duplication — progress is being made
          ctx.core.increaseConfusionIndex(-1);
        }
      }

      // Check for error results
      if (isErrorResult(output)) {
        ctx.core.increaseConfusionIndex(2);
      }

      // Step 3: "ball" for the pitfall-wiki injection — remember which files
      // `read_file` touched in this round. COLLECT drains and clears the list.
      // No content-based success test here: `read_file` reports failure by
      // THROWING, so reaching this block already means the read succeeded.
      // `isErrorResult(output)` is a text heuristic ("not found", "ENOENT", …)
      // and would drop a perfectly good read of any file that merely mentions
      // an error string — i.e. exactly the error-handling code that carries the
      // pitfalls worth recalling.
      if (toolName === 'read_file') {
        try {
          const readArgs =
            typeof toolCall.function.arguments === 'string'
              ? JSON.parse(toolCall.function.arguments)
              : (toolCall.function.arguments as Record<string, unknown>);
          const readPath = readArgs?.path;
          if (readPath && typeof readPath === 'string') {
            // A `path::line` continuation anchor names the same file as its base
            // path, so remember the base — downstream lookups resolve real files.
            const basePath = splitReadAnchor(readPath).path;
            const list = (turn.lastReadFiles ??= []);
            if (!list.includes(basePath) && list.length < MAX_READ_FILES_TRACKED) list.push(basePath);
          }
        } catch {
          // Swallow — read-path capture is best-effort.
        }
      }

      // Reset brief nudge only when brief tool is used
      if (toolName === 'brief') {
        turn.nextBriefNudge = 5;

        // Store the brief message for the COLLECT skill-discovery composite
        // (X source). Keyword extraction itself has moved to COLLECT, which
        // composes X (this brief) + Y (user query / steering note) + Z
        // (hint round focus_on). See docs/misc/plan-composite-keyword-extraction.md.
        try {
          const briefArgs =
            typeof toolCall.function.arguments === 'string'
              ? JSON.parse(toolCall.function.arguments)
              : (toolCall.function.arguments as Record<string, unknown>);
          const briefMessage = briefArgs?.message as string;
          if (briefMessage && typeof briefMessage === 'string') {
            turn.lastBriefMessage = briefMessage;
          }
        } catch {
          // Swallow — brief message capture is best-effort.
        }
      }
    } catch (err) {
      if (err instanceof ResultTooLargeError) {
        const truncatedOutput =
          `[Result too large: ${err.size} chars]\n` +
          `Full content saved to: ${err.filePath}\n` +
          `Use read tool to summarize, or bash with head/tail to read.\n\n` +
          `--- Preview (first 1000 chars) ---\n${err.preview}`;
        triologue.tool(toolName, truncatedOutput, toolCallId);

        // Observability: emit tool_error (silent when no listeners)
        loopEvents.emit('tool_error', { tool: toolName, error: err.message, kind: 'result_too_large' });

        // NOTE: Context-overflow auto-compact no longer runs here (relocated
        // to the LLM stage — see the note above). The next LLM stage entry
        // will catch any threshold breach.

        // Error increases confusion
        ctx.core.increaseConfusionIndex(2);
      } else if (isCancellation(err, toolSignal)) {
        // Cancellation is NOT a tool failure. Reporting it as "Error: aborted"
        // would (a) push the model to retry a tool the user just cancelled,
        // (b) count +2 on the confusion index for the agent's own correct
        // behaviour, and (c) break triologue parity, because the assistant
        // message still carries this call id. Mirror the ESC path instead:
        // skip the remaining calls, then go to STOP for centralized wrap-up.
        loopEvents.emit('esc_interrupt', { state: 'tool' });
        triologue.skipPendingTools(
          'Tool execution cancelled (process shutting down or operation aborted).',
          'Tool use skipped after cancellation.'
        );
        return AgentState.STOP;
      } else {
        // Catch any other tool error, log as tool result, and continue
        // This prevents tool failures from killing the agent
        const errorMsg = err instanceof Error ? err.message : String(err);
        triologue.tool(toolName, `Error: ${errorMsg}`, toolCallId);
        agentIO.brief('error', 'tool', `${toolName} failed: ${errorMsg}`);

        // Observability: emit tool_error (silent when no listeners)
        loopEvents.emit('tool_error', { tool: toolName, error: errorMsg, kind: 'generic' });

        ctx.core.increaseConfusionIndex(2);
        // Continue to next tool call in the loop
      }
    }
  }

  // Deferred hook messages were already injected by HOOK (the single owner,
  // before the calls/STOP decision) — the round that reaches TOOL got them on
  // entry. Re-injecting here would deliver every deferred message twice.

  return AgentState.COLLECT;
}
