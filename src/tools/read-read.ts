/**
 * read-read.ts - Summarize long content using two-turn rolling summary
 *
 * Scope: ['main', 'child'] - Not available to bg agents
 */

import * as fs from 'fs/promises';
import type { ToolDefinition, AgentContext } from '../types.js';
import { retryChat, getChatModel } from '../engine/chat-provider.js';
import { getTokenThreshold } from '../config.js';
import { isCancellation } from '../loop/cancellation.js';

export const readReadTool: ToolDefinition = {
  name: 'read_read',
  description:
    'Summarize long content from .mycc/longtext/ files. Use when tool results are too large for context. Requires file path and focus topic.',
  input_schema: {
    type: 'object',
    properties: {
      file: {
        type: 'string',
        description: 'Path to file in .mycc/longtext/ to summarize'
      },
      focus: {
        type: 'string',
        description: 'What to focus on during summarization'
      }
    },
    required: ['file', 'focus']
  },
  // MAIN-ONLY: longtext dumps are a lead-loop feature. The teammate facade
  // (loop/triologue-lite.ts) deliberately omits the result-threshold longtext
  // dump — teammates accept large tool results as-is — so a child never
  // produces .mycc/longtext entries and this tool could only ever miss.
  scope: ['main'],
  handler: async (ctx: AgentContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    const filePath = args.file as string;
    const focus = args.focus as string;

    // Early abort check
    if (signal?.aborted) {
      return 'Error: Interrupted by user.';
    }

    ctx.core.brief('info', 'read_read', filePath);

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const TOKEN_THRESHOLD = getTokenThreshold();

      // Two-turn rolling summary implementation
      const summary = await twoTurnSummary(content, focus, TOKEN_THRESHOLD, ctx, signal);
      return summary;
    } catch (error: unknown) {
      // Rethrow rather than return a string: the loop's single owner (TOOL via
      // isCancellation) turns this into STOP + wrap-up, whereas a returned
      // "Error: Interrupted by user." was a tool result the model could act on
      // (e.g. retry the read) after the user had already interrupted.
      if (isCancellation(error, signal)) throw error;
      return `Error: ${(error as Error).message}`;
    }
  }
};

async function twoTurnSummary(
  content: string,
  focus: string,
  TOKEN_THRESHOLD: number,
  ctx: AgentContext,
  signal?: AbortSignal
): Promise<string> {
  const contentLength = content.length;

  // Find N: smallest positive integer where (contentLength / N) < 60% of TOKEN_THRESHOLD
  const maxChunkSize = Math.floor(0.6 * TOKEN_THRESHOLD);
  const N = Math.ceil(contentLength / maxChunkSize);

  ctx.core.brief('info', 'read_read', `split into ${N} chunks, focus: ${focus}`);

  // Split content into N equal-sized consecutive chunks
  const chunkSize = Math.ceil(contentLength / N);
  const chunks: string[] = [];
  for (let i = 0; i < contentLength; i += chunkSize) {
    chunks.push(content.slice(i, Math.min(i + chunkSize, contentLength)));
  }

  const systemPrompt1 = `You are summarizing content. Be concise but preserve critical details. Focus on: ${focus}.`;
  const systemPrompt2 = `You are refining a summary. A total of ${N} chunks will be given to you, one chunk at a time. Focus on: ${focus}. Catch anything that is missing.`;

  let buffer: string = '';

  // First turn
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) {
      return 'Error: Interrupted by user.';
    }
    const messages = [
      { role: 'system', content: systemPrompt1 },
      { role: 'user', content: i === 0 ? chunks[0] : `Previous summary:\n${buffer}\n\nNext chunk:\n${chunks[i]}` }
    ];

    const response = await retryChat(
      { model: getChatModel(), messages: messages as Array<{ role: string; content: string }> },
      { signal }
    );
    buffer = response.message.content || '';
  }

  // Second turn
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) {
      return 'Error: Interrupted by user.';
    }
    const messages = [
      { role: 'system', content: systemPrompt2 },
      { role: 'user', content: `Previous summary:\n${buffer}\n\nCurrent chunk:\n${chunks[i]}` }
    ];

    const response = await retryChat(
      { model: getChatModel(), messages: messages as Array<{ role: string; content: string }> },
      { signal }
    );
    buffer = response.message.content || '';
  }

  return buffer;
}
