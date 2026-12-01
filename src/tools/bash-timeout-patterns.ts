/**
 * bash-timeout-patterns.ts - Detect timeout-prone command patterns
 *
 * Scope: ['main', 'child'] (used by the bash tool handler only)
 *
 * The 21 real "Command timeout" cases audited on 2026-12-01 (.mycc/tmp/
 * timeout-commands.md) cluster into four root causes. When a command matches
 * one, the tool result carries targeted guidance so the LLM fixes the command
 * shape instead of re-running the same pattern with a longer timeout:
 *
 * 1. Recursive enumeration + post-filter  — `Get-ChildItem -Recurse` piped
 *    through `Where-Object`/`Select-String` exclusion. Post-filtering never
 *    prunes the walk; deep trees blow past any timeout. Remedy: rg with
 *    `-g` globs, git ls-files, or the dedicated grep tool.
 * 2. Unbounded loops — `for(...)` / `while(...)` / `for(...) {...}`
 *    with a condition that cannot become false (e.g. `$i -ge 1`, `while($true)`
 *    without an inner break that is provably reachable... we only flag the
 *    classic never-terminating shapes).
 * 3. Missing deadline on a blocking wait —
 *    `.ReceiveAsync(..., CancellationToken]::None)`, `.Wait()` /
 *    `.Result` with no timeout argument, `--TimeoutSec`-less polling of a
 *    socket that may never answer.
 * 4. Unbounded wait loops around a condition that an external process must
 *    satisfy — `while(...)` + `Wait()`/`ReadAsync` patterns without a
 *    watchdog counter. Flagged together with (3).
 */

export interface TimeoutPattern {
  /** Which category, matching the audit taxonomy. */
  category: 1 | 2 | 3 | 4;
  /** Short name of the matched pattern. */
  name: string;
  /** Targeted, actionable guidance for the LLM. */
  guidance: string;
}

/** C1 — pwsh recursive enumeration whose exclusion filter runs AFTER the walk. */
export function detectRecursivePostFilter(command: string): TimeoutPattern | null {
  const walk = /-Recurse\b/i.test(command);
  if (!walk) return null;
  const depthBounded = /-Depth\s+\d+/i.test(command);
  if (depthBounded) return null;
  // Require an EXCLUSION-style post-filter, not just any pipeline stage —
  // `Get-ChildItem -Recurse | Measure-Object` is a legitimate bounded use and
  // must not be flagged. The audited failures all excluded or matched on the
  // full path after walking it.
  const exclusionFilter =
    /Where-Object\s*\{[^}]*(?:-notmatch|-match\b|FullName\s*-notlike|Name\s*-notlike)/i.test(command) ||
    /Select-String\b/i.test(command);
  if (!exclusionFilter) return null;
  return {
    category: 1,
    name: 'recursive-walk-with-post-filter',
    guidance:
      'This command walks the whole tree with -Recurse and applies its exclusion filter AFTER the walk (Where-Object -notmatch / Select-String). Post-filtering prunes nothing, so deep trees exceed any timeout. Instead: use rg with -g exclusion globs (rg -n --glob "!**/node_modules/**" pattern), git ls-files, or the dedicated grep tool. If you must enumerate, add -Depth to bound the walk and prefer -Filter over post-filtering.'
  };
}

/** C2 — an obvious never-terminating loop shape. */
export function detectInfiniteLoop(command: string): TimeoutPattern | null {
  // for($i=1;$i -ge 1;$i++) — condition already true at init and never false.
  if (/for\s*\([^)]*-\s*ge\s+1\s*;[^)]*\)/i.test(command) || /for\s*\([^)]*>=\s*1\s*;[^)]*\)/i.test(command)) {
    return {
      category: 2,
      name: 'infinite-for-condition-always-true',
      guidance:
        'The for-loop condition is already true at initialization (>= / -ge 1) and never becomes false — this ALWAYS times out. Remove the loop, or if a deliberate delay is needed use Start-Sleep, and run long waits via bg_create.'
    };
  }
  // while($true) / while ($true) with no reachable break guard of its own.
  if (/while\s*\(\s*\$?true\s*\)/i.test(command) && !/\bbreak\b/i.test(command)) {
    return {
      category: 2,
      name: 'while-true-no-break',
      guidance:
        'while($true) with no break will run until the timeout kills it. Add a bounded iteration/stopwatch guard and a break, or move the loop to bg_create.'
    };
  }
  // for(...) with an empty/absent condition: for(;;)
  if (/for\s*\(\s*;;\s*\)/i.test(command)) {
    return {
      category: 2,
      name: 'for-ee-never-terminates',
      guidance: 'for(;;) never terminates. Bound the iterations or run it via bg_create.'
    };
  }
  return null;
}

/** C3/C4 — blocking waits with no deadline. */
export function detectMissingDeadline(command: string): TimeoutPattern | null {
  // .Wait() with no argument / .Result on a Task that awaits a socket.
  const hasBlockingWait = /\.(?:Wait|Result|GetAwaiter\(\)\.GetResult)\b\(\s*\)/i.test(command);
  const noDeadlineToken =
    /CancellationToken(?:s)?\s*\)?\s*::?\s*None/i.test(command) ||
    /ReceiveAsync|ConnectAsync|SendAsync|ReadAsync/i.test(command);
  if (hasBlockingWait && noDeadlineToken) {
    return {
      category: 3,
      name: 'blocking-wait-no-deadline',
      guidance:
        'This mixes .Wait()/.Result with async socket calls that can block forever if the peer never answers. Add a CancellationTokenSource with CancelAfter(timeoutMs) (or Wait(TimeSpan)), or use a client socket API with a connect/receive timeout.'
    };
  }
  // A polling loop without any total-deadline counter.
  if (
    /while\s*\(/i.test(command) &&
    /Invoke-WebRequest|TcpClient|ReceiveAsync|ConnectAsync/i.test(command) &&
    !/CancelAfter|Deadline|TotalSeconds|Watch\s*\[|_maxAttempts|maxAttempt/i.test(command)
  ) {
    return {
      category: 4,
      name: 'poll-without-total-deadline',
      guidance:
        'This polls a network resource inside while(...) with no overall deadline: if the resource never comes up the loop runs to the timeout. Bound the loop with a max-attempts/stopwatch counter and emit a clear "gave up after N" message, or background it via bg_create.'
    };
  }
  return null;
}

/** Run every detector; return the FIRST match (most specific guidance wins). */
export function detectTimeoutPatterns(command: string): TimeoutPattern | null {
  return detectInfiniteLoop(command) ?? detectRecursivePostFilter(command) ?? detectMissingDeadline(command);
}

/** Render the pushback appended to the tool result on a timeout hit. */
export function renderPatternWarning(hit: TimeoutPattern): string {
  return `[Warning: bash timeout-pattern] This command matches a known timeout trap (${hit.name}). ${hit.guidance}`;
}
