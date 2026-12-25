/**
 * restoration.ts - Session restoration logic
 *
 * Handles summarizing triologues into a "pair" and generating DOSQ.
 * A "pair" is a 2-tuple: [user_message, assistant_message].
 *
 * Internal processing uses only Message[] — the pair concept appears
 * only as the final output, never mixed into intermediate buffers.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import chalk from 'chalk';
import { retryChat, getChatModel } from '../engine/chat-provider.js';
import type { Message } from '../types.js';
import type { Session } from './types.js';
import { getTokenThreshold } from '../config.js';
import { estimateTextTokens } from '../utils/token.js';
import { minifyMessages } from '../utils/llm-chat-minifier.js';
import { readTranscript, collateMessages } from '../loop/triologue/transcript.js';
import { OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING, OUTPUT_BEHAVIOR_DIGEST_MARKER } from '../loop/prompts/common.js';

/**
 * A summary pair: [user_message, assistant_message]
 */
export type SummaryPair = [Message, Message];

/** The transcript note categories the restoration readback skips. */
export const EXCLUDED_NOTE_CATEGORIES = ['NUDGE', 'REMINDER', 'HINT', 'STOP'] as const;

/**
 * The reminder categories a restored summary must NOT pay for.
 *
 * A session's backlog is mostly scaffolding: per-turn nags, event notices and
 * the `[NUDGE] Output Behavior (restated, no repeating):` tail ride every COLLECT round, and
 * they carry no information the re-understood starting context needs. Each one
 * costs the summarizer tokens AND attention, pushing the real work (what was
 * asked, what was decided, what changed) out of its focus.
 *
 * Dropped only when the row has the shape of an injected note: role `user`,
 * and the content opens with one of these `[CATEGORY] ` prefixes. That prefix
 * is the note's own identity — the collation core strips `user_origin` and the
 * retention topic is memory-only, so neither survives into the backlog. A user
 * who types text beginning with such a tag is the one false positive, which is
 * accepted to keep the filter a pure read-side content check.
 */
const NOTE_CATEGORIES: readonly string[] = EXCLUDED_NOTE_CATEGORIES;

/** True for a transcript row the /load (/--from) summarizer should skip. */
function isInfrastructureNote(raw: Message): boolean {
  if (raw.role !== 'user') return false;
  const content = typeof raw.content === 'string' ? raw.content : '';
  // The per-turn Output Behavior restatement is the one note whose retention is
  // `zero` — re-emitted every COLLECT. Two content checks, both literal:
  // the marker (the row as the emitter stores it, `[NUDGE] ` + the body
  // opening) and, LEGACY, the bare body opening, which still recognises rows
  // written when the category prefix was not part of the constant.
  if (content.startsWith(OUTPUT_BEHAVIOR_DIGEST_MARKER)) return true;
  if (content.startsWith(OUTPUT_BEHAVIOR_DIGEST_BODY_OPENING)) return true;
  if (!content.startsWith('[')) return false;
  const close = content.indexOf(']');
  if (close < 0) return false;
  return (NOTE_CATEGORIES as readonly string[]).includes(content.slice(1, close));
}

/**
 * Read messages from a JSONL triologue file.
 *
 * Delegates to the shared collation core (triologue/transcript.ts — the
 * {A, AB} fix): the file may be either
 *   - the NEW piece log (one flat record per appended message, stamped
 *     kind/user_origin/timestamp by JsonlTranscriptWriter), or
 *   - a LEGACY whole-snapshot transcript (lines without `kind`, which
 *     readTranscript passes through as 'new' plain Messages — zero
 *     migration; user_origin is absent there, so the note filter below falls
 *     back to the note's OWN prefix, same as for a restored note).
 *
 * collateMessages() replays the appends the livelog performed ('new' =>
 * push, 'merge' => fold content into the last message) and strips the
 * envelope keys + record timestamp, so the returned Message[] is
 * triologue-parity-equivalent to the livelog. Only the messages the SUMMARIZER
 * should read are returned: infrastructure notes (see
 * isInfrastructureNote) are dropped here, at the single read point shared by
 * the lead and every child triologue, so they cost the summarizer neither
 * tokens nor attention. That is a read-side skip only — the backlog file is
 * never modified.
 */
function readTriologue(filePath: string): Message[] {
  const { records } = readTranscript(filePath);
  const collated = collateMessages(records);
  const messages: Message[] = [];

  for (const raw of collated) {
    // `user_origin` is consumed by the collation core (it decides whether a
    // journal record folds), so it is NOT on the collated row. The note filter
    // therefore keys on the emitted content: an injected note carries its
    // `[CATEGORY] ` prefix, a genuine user submission never does.
    if (isInfrastructureNote(raw as Message)) continue;
    // Whitelist Message-defined fields only — drop any stray extras so
    // they don't leak into LLM summarization.
    const msg: Message = { role: raw.role as Message['role'], content: raw.content as Message['content'] };
    if (raw.tool_calls !== undefined) msg.tool_calls = raw.tool_calls as Message['tool_calls'];
    if (raw.tool_name !== undefined) (msg as Message & { tool_name?: string }).tool_name = raw.tool_name as string;
    if (raw.reasoning_content !== undefined) msg.reasoning_content = raw.reasoning_content as string;
    if (raw.tool_call_id !== undefined) msg.tool_call_id = raw.tool_call_id as string;
    if (raw.hook_name !== undefined) msg.hook_name = raw.hook_name as string;
    // Carry the provenance marker (types.ts Message.synthetic). collateMessages
    // already preserved it on the spread; dropping it here would silently turn a
    // restored infrastructure brief back into the model's own checkpoint.
    if (raw.synthetic !== undefined) msg.synthetic = raw.synthetic as boolean;
    messages.push(msg);
  }

  return messages;
}

/**
 * Detect and fix orphaned tool calls in a triologue.
 *
 * Orphaned tool calls happen when a session is interrupted mid-execution:
 * - Last message is assistant with tool_calls
 * - No corresponding tool results follow
 *
 * This function:
 * 1. Tracks pending tool calls through the message sequence
 * 2. Detects remaining pending calls at the end
 * 3. Injects synthetic "interrupted" tool results for them
 *
 * @param messages - Messages from triologue
 * @returns Messages with orphaned tool calls fixed
 */
function fixOrphanedToolCalls(messages: Message[]): Message[] {
  if (messages.length === 0) return messages;

  // Track pending tool calls: id -> {id, function: {name, arguments}}
  // Note: ollama's ToolCall type doesn't have 'id', but runtime data does
  type ToolCallWithId = { id: string; function: { name: string; arguments: Record<string, unknown> } };
  const pendingCalls = new Map<string, ToolCallWithId>();

  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.tool_calls) {
      // Add new tool calls to pending (cast to include id)
      for (const tc of msg.tool_calls as ToolCallWithId[]) {
        if (tc.id) {
          pendingCalls.set(tc.id, tc);
        }
      }
    } else if (msg.role === 'tool') {
      // Remove from pending when we see a result
      if (msg.tool_call_id) {
        pendingCalls.delete(msg.tool_call_id);
      }
    }
  }

  // If no pending calls remain, no fix needed
  if (pendingCalls.size === 0) {
    return messages;
  }

  // Found orphaned tool calls - inject synthetic results
  const fixed = [...messages];
  console.log(
    chalk.yellow(`[restoration] Found ${pendingCalls.size} orphaned tool call(s) - adding interrupt markers`)
  );

  for (const [id, tc] of pendingCalls) {
    const toolName = tc.function.name;
    const args = tc.function.arguments ?? {};
    const command = args.command ?? args.path ?? args.name ?? '';

    console.log(
      chalk.gray(
        `  - ${toolName}${command ? `: ${String(typeof command === 'string' ? command : JSON.stringify(command)).slice(0, 50)}` : ''}`
      )
    );

    fixed.push({
      role: 'tool',
      tool_name: toolName,
      tool_call_id: id,
      content: `[INTERRUPTED] This tool call was interrupted before completion. The session was likely terminated during execution. Consider retrying if needed.`
    });
  }

  // Add assistant acknowledgment
  fixed.push({
    role: 'assistant',
    content:
      'I was interrupted during tool execution. The interrupted tool call(s) have been marked. How would you like to proceed?'
  });

  return fixed;
}

/**
 * Extract the teammate name from a child triologue file path.
 *
 * Filenames follow `triologue-{name}-{timestamp}.jsonl`, where `{name}` may
 * itself contain hyphens and `{timestamp}` is a unix-seconds number. The
 * regex anchors on the trailing `-{digits}.jsonl` so the greedy `.+`
 * captures the full name regardless of internal hyphens/digits.
 */
function extractTeammateFromPath(summaryPath: string): string {
  const normalizedPath = summaryPath.replace(/\\/g, '/');
  const basename = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1);
  const match = basename.match(/^triologue-(.+)-(\d+)\.jsonl$/);
  if (match) return match[1];
  const noExt = basename.replace(/\.jsonl$/, '');
  return noExt.startsWith('triologue-') ? noExt.slice('triologue-'.length) : basename;
}

/**
 * A "ready" event parsed from the lead transcript: a teammate reported its
 * triologue file path via a `[READY] triologue file: <path>` mail note.
 */
interface ReadyEvent {
  /** Teammate name (from the `name:` line, falling back to the filename). */
  name: string;
  /** Absolute path to the teammate's triologue JSONL. */
  triologuePath: string;
}

/**
 * Regex for the ready marker line. The teammate sends a mail whose body is:
 *   [READY] triologue file: <path>\nname: <name>
 * After collect.ts wraps it as a [MAIL] note, the content still contains the
 * `[READY] triologue file:` substring, so a single regex over message content
 * recovers the path. The `name:` line is optional (parsed separately).
 */
const READY_PATH_REGEX = /\[READY\] triologue file:\s*(.+)/;
const READY_NAME_REGEX = /^name:\s*(.+)/m;

/**
 * Scan lead messages for teammate "ready" events.
 *
 * Each ready event is a mail note (role 'user', content starting with `[MAIL]`)
 * containing a `[READY] triologue file: <path>` marker, emitted by the
 * teammate right after it becomes ready (see teammate-worker.ts).
 *
 * Returns events in transcript order. If a teammate reported ready more than
 * once (re-spawn), every occurrence is returned so the caller can decide how
 * to merge them.
 */
function scanReadyEvents(messages: Message[]): ReadyEvent[] {
  const events: ReadyEvent[] = [];
  for (const m of messages) {
    // Only user-role messages carry genuine [MAIL] notes containing READY
    // events. Tool results (role='tool') may contain source code that
    // coincidentally includes the `[READY] triologue file:` literal (e.g.
    // a read_file of teammate-worker.ts), producing false-positive matches
    // with garbage paths. Filter by role to eliminate them.
    if (m.role !== 'user') continue;
    if (typeof m.content !== 'string') continue;
    const pathMatch = m.content.match(READY_PATH_REGEX);
    if (!pathMatch) continue;
    const triologuePath = pathMatch[1].trim();
    const nameMatch = m.content.match(READY_NAME_REGEX);
    const name = nameMatch ? nameMatch[1].trim() : extractTeammateFromPath(triologuePath);
    events.push({ name, triologuePath });
  }
  return events;
}

/**
 * Convert messages to compact text for LLM summarization.
 *
 * Uses the pipe-delimited minifyMessages format (ux/ax/ti/to) instead of
 * JSON.stringify — far more token-efficient, consistent with auto-compact
 * (triologue.ts) and hint-round.ts. Child summaries woven into the buffer
 * by summarizeLeadTriologue are user-role Messages, so they render as
 * `ux|[name summary]...` lines, naturally interleaved with lead messages.
 *
 * Restoration summarizes potentially long conversations, so we raise the
 * content/args caps above the minifier defaults (500/200) to preserve more
 * detail for the summarizer, while still being far cheaper than JSON.
 */
function messagesToText(messages: Message[]): string {
  return minifyMessages(messages, {
    maxContentLength: 1000,
    maxArgsLength: 300,
    truncateToolOutput: true
  });
}

const SUMMARY_PROMPT_PREFIX =
  `Summarize this conversation for continuity. Include:\n` +
  `1) What was discussed or accomplished\n` +
  `2) Key decisions or findings\n` +
  `3) Current state and next steps\n\n` +
  `Be concise but preserve critical details.\n\n`;

/**
 * Summarize a single text chunk into a summary string via LLM.
 *
 * Optionally prepended with prior-context (the previous batch's summary,
 * for iterative fold-forward).
 */
async function summarizeText(chunkText: string, priorContext?: string): Promise<string> {
  const text = priorContext ? `${priorContext}\n\n--- Continued ---\n\n${chunkText}` : chunkText;
  const response = await retryChat({
    model: getChatModel(),
    messages: [{ role: 'user', content: `${SUMMARY_PROMPT_PREFIX}${text}` }]
  });
  return response.message.content || '(no summary)';
}

/**
 * Iteratively summarize minified text with fold-forward.
 *
 * Splits at `ux|` boundaries into self-contained batches. Each batch is
 * summarized; its summary seeds the next batch as prior context. The final
 * summary is wrapped into a (ux, ax) pair.
 *
 * Cutting at ux| ensures every batch starts with a user turn (the natural
 * conversational unit boundary) — no batch begins with an orphaned tool
 * result (to|) or tool call (ti|). Child narratives (ux|[name summary]...)
 * and their ready-notes (ux|[MAIL] [READY]...) are both ux-prefixed, so the
 * splitter keeps each as the start of a new batch, preserving their pairing.
 *
 * Token estimation operates on the already-minified text, so the chunker
 * sees exactly what the LLM will receive — no overflow risk.
 */
async function summarizeTextIterative(text: string): Promise<SummaryPair> {
  if (!text.trim()) {
    return [
      { role: 'user', content: '[Empty conversation]' },
      { role: 'assistant', content: 'Understood.' }
    ];
  }

  const totalTokens = estimateTextTokens(text);
  if (totalTokens <= getTokenThreshold()) {
    const summary = await summarizeText(text);
    return [
      { role: 'user', content: `[Context from previous conversation]\n\n${summary}` },
      { role: 'assistant', content: 'Understood. I have the context from the summary.' }
    ];
  }

  // Split body at ux| boundaries, respecting token limit per batch.
  const lines = text.split('\n');
  const headerLines = lines.filter((l) => l.startsWith('>'));
  const bodyLines = lines.filter((l) => !l.startsWith('>'));
  const headerStr = headerLines.join('\n');
  const threshold = getTokenThreshold();

  const batches: string[] = [];
  let current: string[] = [];
  let currentTokens = 0;
  for (const line of bodyLines) {
    const lineTokens = estimateTextTokens(line);
    if (line.startsWith('ux|') && current.length > 0 && currentTokens + lineTokens > threshold) {
      batches.push(current.join('\n'));
      current = [line];
      currentTokens = lineTokens;
    } else {
      current.push(line);
      currentTokens += lineTokens;
    }
  }
  if (current.length > 0) batches.push(current.join('\n'));

  // Iterative fold-forward: each summary seeds the next batch.
  let priorSummary: string | undefined;
  for (let i = 0; i < batches.length; i++) {
    const batchText = `${i === 0 ? `${headerStr}\n` : ''}${batches[i]}`;
    priorSummary = await summarizeText(batchText, priorSummary);
  }

  return [
    { role: 'user', content: `[Context from previous conversation]\n\n${priorSummary}` },
    { role: 'assistant', content: 'Understood. I have the context from the summary.' }
  ];
}

/**
 * Summarize a child triologue into a summary string.
 *
 * Minifies the child's messages to text, then iteratively summarizes with
 * fold-forward. Returns just the summary string (no ax stub) — the caller
 * weaves it into the lead's minified text.
 */
async function summarizeChildTriologue(messages: Message[]): Promise<string> {
  if (messages.length === 0) return '[Empty conversation]';
  const minified = messagesToText(messages);
  const pair = await summarizeTextIterative(minified);
  // Strip the "[Context from previous conversation]\n\n" prefix — the weave
  // function adds its own `ux|` prefix and the [name summary] label is
  // applied by summarizeChildByPath.
  return pair[0].content.replace(/^\[Context from previous conversation\]\n\n/, '');
}

/**
 * Summarize a single child triologue by path, with graceful degradation.
 * Returns the labeled summary string for weaving into the lead text.
 *
 * - Missing file → placeholder summary (warn, don't throw).
 * - Empty/unreadable file → empty-conversation summary.
 *
 * @param name - Teammate name (for the narrative label).
 * @param triologuePath - Path to the child's triologue JSONL.
 * @returns Labeled summary string: `[name summary]\n<summary>`.
 */
async function summarizeChildByPath(name: string, triologuePath: string): Promise<string> {
  if (!fs.existsSync(triologuePath)) {
    console.warn(
      chalk.yellow(`[restoration] Child triologue not found for ${name}, injecting placeholder: ${triologuePath}`)
    );
    return `[${name} summary]\n[Teammate triologue file was missing or unreadable. No conversation summary available.]`;
  }
  const triologue = readTriologue(triologuePath);
  const fixedTriologue = fixOrphanedToolCalls(triologue);
  const summary = await summarizeChildTriologue(fixedTriologue);
  // Re-label the narrative with the teammate name so the lead can attribute it.
  return `[${name} summary]\n${summary}`;
}

/**
 * Weave child summary strings into the lead's minified text.
 *
 * Walks the lead's minified lines. At each `ux|` line containing a
 * `[READY] triologue file: <path>` marker, inserts the corresponding child
 * summary as a `ux|<summary>` line BEFORE the marker line. Only `ux|`
 * lines are checked — tool results (to|) or assistant text (ax|) that
 * happen to contain the [READY] literal are skipped (same filter as
 * scanReadyEvents: only user-role [MAIL] notes carry genuine ready events).
 *
 * @param leadMinified - The lead triologue's minified text.
 * @param summaryByPath - Map from triologue file path to child summary string.
 * @returns Woven minified text with child summaries interleaved.
 */
function weave(leadMinified: string, summaryByPath: Map<string, string>): string {
  const lines = leadMinified.split('\n');
  const woven: string[] = [];
  for (const line of lines) {
    if (line.startsWith('ux|')) {
      const pathMatch = line.match(READY_PATH_REGEX);
      if (pathMatch) {
        const p = pathMatch[1].trim();
        const summary = summaryByPath.get(p);
        if (summary) {
          woven.push(`ux|${summary}`);
        }
      }
    }
    woven.push(line);
  }
  return woven.join('\n');
}

/**
 * Summarize the lead triologue, weaving child summaries into the minified
 * lead text at "ready" event positions.
 *
 * Child summaries are discovered via `[READY] triologue file: <path>` mail
 * notes (emitted by each teammate right after it becomes ready). The
 * pipeline is:
 *
 * 1. Pre-summarize each child triologue: minify → summarize → summary string
 *    (the child's messages are minified first, then summarized; only the
 *    summary string is kept — no ax stub).
 * 2. Minify the full lead triologue to text.
 * 3. weave() inserts each child summary as a `ux|<summary>` line BEFORE its
 *    `[READY]` marker line in the lead's minified text — text-level weaving,
 *    not Message[]-level.
 * 4. summarizeTextIterative() folds the woven text into a final (ux, ax)
 *    pair: splits at `ux|` boundaries, each batch's summary seeds the next
 *    as prior context (iterative fold-forward).
 *
 * tm_create tool results are treated as ordinary messages: no positional
 * queue, no "missing summary" throw. A missing/empty child triologue
 * degrades to a placeholder for that one teammate only. Sessions recorded
 * before the ready-mail mechanism existed have no ready events and thus no
 * child summaries injected — by design.
 */
async function summarizeLeadTriologue(messages: Message[]) {
  if (messages.length === 0) {
    return [
      { role: 'user', content: '[Empty conversation]' },
      { role: 'assistant', content: 'OK' }
    ] as SummaryPair;
  }

  // Pre-scan ready events so we can summarize children up front and report
  // progress. Re-spawns of the same name produce one entry per ready event.
  const readyEvents = scanReadyEvents(messages);
  if (readyEvents.length > 0) {
    console.log(chalk.gray(`  Found ${readyEvents.length} teammate ready event(s) in lead transcript`));
  }

  // 1. Pre-summarize each child triologue → summary string, keyed by path.
  //    The child's messages are minified first, then summarized to a string
  //    (no ax stub) — ready to weave into the lead's minified text.
  const summaryByPath = new Map<string, string>();
  for (const ev of readyEvents) {
    const summary = await summarizeChildByPath(ev.name, ev.triologuePath);
    summaryByPath.set(ev.triologuePath, summary);
  }

  // 2. Minify the full lead triologue to text.
  const leadMinified = messagesToText(messages);

  // 3. Weave child summaries into lead text at [READY] positions.
  const woven = weave(leadMinified, summaryByPath);

  // 4. Iteratively summarize the woven text with fold-forward.
  return summarizeTextIterative(woven);
}

/**
 * Generate DOSQ markdown content from a single summary pair.
 *
 * The DOSQ wraps all session context in an HTML comment block, leaving only
 * the query area visible for editing. This ensures the LLM doesn't see the
 * metadata/summary unless the user explicitly modifies it.
 *
 * Format:
 * <!--
 *   [Session metadata and summary - ignored during parsing]
 * -->
 * [User's query - extracted after stripping HTML comments]
 */
function generateDosq(session: Session, pair: SummaryPair): string {
  const lines: string[] = [
    '<!--',
    `# Source Session: ${session.id.slice(0, 7)}`,
    '',
    `**Created:** ${session.create_time}`,
    `**Project:** ${session.project_dir}`,
    `**Teammates:** ${session.teammates.length > 0 ? session.teammates.join(', ') : 'none'}`,
    '',
    '---',
    '',
    '## Session Summary',
    '',
    '**Context:**',
    pair[0].content,
    '',
    '---',
    '',
    'INSTRUCTIONS',
    '============',
    'The session context above is wrapped in an HTML comment block.',
    'It will be included when the session is restored.',
    'Edit it if you need to add or modify context.',
    'Write your first query below (after the HTML comment ends).',
    '',
    '---',
    '',
    'NOTE: This is a NEW session derived from the source above.',
    'The source session is SEALED (read-only) — it will never be written to again.',
    'Your new work is saved under a fresh session id shown in the startup banner.',
    'Loading the same source id again would produce a DIFFERENT new session',
    '(the LLM re-understands the transcript; results vary) — use this to branch',
    'and explore alternatives.',
    'Teammates from the source appear only as context narratives below; they do',
    'NOT carry over as live processes in this new session.',
    '-->',
    ''
  ];

  return lines.join('\n');
}

/**
 * Write DOSQ to temporary file and return path
 */
export function writeDosq(content: string): string {
  const tempDir = path.join(os.tmpdir(), 'mycc');
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const dosqPath = path.join(tempDir, `dosq-${timestamp}.md`);
  fs.writeFileSync(dosqPath, content, 'utf-8');

  return dosqPath;
}

/**
 * Read DOSQ from file after user edits
 */
export function readDosq(filePath: string): string {
  return fs.readFileSync(filePath, 'utf-8');
}

/**
 * Extract first query from DOSQ content.
 *
 * Parsing rules:
 * 1. Strip all HTML comments (the summary context is for user reference only)
 * 2. Return trimmed remaining content or default continuation prompt
 *
 * Note: The session context is already loaded via triologue.loadRestoration(pair).
 * The DOSQ summary in comments is for user reference/editing. If user edits the
 * summary, they should include relevant changes in their query area.
 */
export function extractFirstQuery(dosqContent: string): string {
  // Remove all HTML comments (summary is already loaded in pair)
  const contentWithoutComments = dosqContent.replace(/<!--[\s\S]*?-->/g, '');

  // Return remaining content (user's query) or default
  const query = contentWithoutComments.trim();
  return query || 'Continue from where we left off.';
}

/**
 * Full session restoration workflow.
 * Returns a single summary pair and DOSQ path.
 *
 * Degradation policy:
 * - Missing lead triologue → warn and return an empty-context pair. We do NOT
 *   throw: the caller (restoreSession) still wants a DOSQ so the user can
 *   write a fresh query and continue. Old/corrupt sessions are allowed to
 *   fail soft rather than aborting the whole app via process.exit.
 * - Missing child triologues are handled inside summarizeLeadTriologue via
 *   the READY-event scan (each missing child becomes a placeholder narrative
 *   for that one teammate only). Sessions recorded before the ready-mail
 *   mechanism simply have no READY events and thus no child summaries — by
 *   design ("do not cater for old sessions").
 */
export async function prepareRestoration(session: Session): Promise<{ pair: SummaryPair; dosqPath: string }> {
  console.log(chalk.blue('Restoring session...'));
  console.log(chalk.gray(`  Lead triologue: ${session.lead_triologue}`));
  console.log(chalk.gray(`  Child triologues (registered): ${session.child_triologues.length}`));

  // Lead triologue is the primary record. If it is missing, degrade to an
  // empty-context pair instead of throwing — the user can still continue.
  let combined: SummaryPair;
  if (!fs.existsSync(session.lead_triologue)) {
    console.warn(
      chalk.yellow(`[restoration] Lead triologue not found, restoring with empty context: ${session.lead_triologue}`)
    );
    combined = [
      {
        role: 'user',
        content:
          '[Context from previous conversation]\n\nThe lead triologue file was missing or unreadable. No prior context could be restored.'
      },
      { role: 'assistant', content: 'Understood. Starting fresh since the prior session record is unavailable.' }
    ];
  } else {
    // Read lead triologue, fix orphaned tool calls. Child summaries are
    // discovered and injected via the READY-event scan inside
    // summarizeLeadTriologue — no separate child loop here.
    const rawLeadMessages = readTriologue(session.lead_triologue);
    const leadMessages = fixOrphanedToolCalls(rawLeadMessages);
    combined = await summarizeLeadTriologue(leadMessages);

    console.log(chalk.gray(`  Processed ${leadMessages.length} lead messages`));
  }

  // Generate DOSQ
  const dosqContent = generateDosq(session, combined);
  const dosqPath = writeDosq(dosqContent);

  console.log(chalk.gray(`  DOSQ written to: ${dosqPath}`));

  return { pair: combined, dosqPath };
}
