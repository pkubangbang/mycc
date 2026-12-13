/**
 * read.ts - Read file contents with file type detection
 *
 * Scope: ['main', 'child'] - Available to lead and teammate agents
 *
 * Features:
 * - Detects file type (text vs binary)
 * - For files with extremely long lines (e.g., minified JS): shows head+tail preview
 *   of each long line rather than truncating at a random byte offset
 * - Hard-coded limit of 1000 lines (~1/8 of context window)
 * - Shows read progress (chars/lines read vs total)
 * - Suggests follow-up tools for large files
 */

import * as fs from 'fs';
import * as path from 'path';
import { filetypeinfo } from '../utils/magic-bytes.js';
import type { ToolDefinition, AgentContext } from '../types.js';
import { getTokenThreshold, isVerbose } from '../config.js';
import { resolvePath, isInsideWorkspace, splitReadAnchor, formatReadAnchor } from '../utils/path.js';
import { stripBom, countReplacementChars } from '../utils/encoding.js';

/** Hard-coded line limit to prevent context overflow */
const LINE_LIMIT = 1000;

/**
 * Get character limit based on token threshold (half of it, ~1/8 of context)
 * This ensures the read content doesn't overwhelm the context window.
 */
function getCharLimit(): number {
  return Math.floor(getTokenThreshold() / 2);
}

/**
 * Detect if file is text or binary using magic bytes and extension
 */
function detectFileType(filePath: string, buffer: Buffer): { isText: boolean; mime?: string; extension?: string } {
  // Check magic bytes for known binary formats
  const magicInfo = filetypeinfo(buffer.slice(0, 300));

  if (magicInfo.length > 0) {
    const info = magicInfo[0];
    // Known binary types
    const binaryMimes = [
      'application/pdf',
      'application/zip',
      'application/x-tar',
      'application/x-gzip',
      'application/x-rar',
      'image/',
      'video/',
      'audio/',
      'application/vnd.',
      'application/octet-stream'
    ];

    const isBinary = binaryMimes.some((m) => info.mime?.startsWith(m));
    if (isBinary) {
      return { isText: false, mime: info.mime, extension: info.extension };
    }
  }

  // Check extension for common binary formats
  const ext = path.extname(filePath).toLowerCase();
  const binaryExtensions = [
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.bmp',
    '.ico',
    '.webp',
    '.pdf',
    '.zip',
    '.tar',
    '.gz',
    '.rar',
    '.7z',
    '.mp3',
    '.mp4',
    '.wav',
    '.avi',
    '.mov',
    '.mkv',
    '.exe',
    '.dll',
    '.so',
    '.dylib',
    '.sqlite',
    '.db'
  ];

  if (binaryExtensions.includes(ext)) {
    return { isText: false, extension: ext };
  }

  // Check for null bytes (common indicator of binary content)
  const hasNullBytes = buffer.slice(0, 8000).includes(0x00);
  if (hasNullBytes) {
    return { isText: false };
  }

  // Default to text
  return { isText: true, mime: 'text/plain', extension: ext };
}

export const readTool: ToolDefinition = {
  name: 'read_file',
  description: `Read file contents from the workspace or external paths. Paths use forward slashes and may be relative to workspace root, absolute, or use ~ for home. Reads the first 1000 lines or ~1/8 of context window, whichever is smaller. Reading outside the workspace requires a user grant (session-scoped). Use THIS tool to read files, not \`bash\` (\`cat\`/\`Get-Content\`): bash reads bypass the tool layer, so downstream features cannot tell which files you read (e.g. the pitfall-wiki injection is keyed on the files read in the previous round).`,
  input_schema: {
    type: 'object',
    properties: {
      /**
       * Deliberately undocumented here: a truncated result itself ends with a
       * `<path>::<line>` continuation anchor that this tool accepts back as
       * `path`. The LLM learns the form by reading that tail — it never has to
       * be told up front, and it never has to compute an offset. Spelling the
       * syntax out in this schema would advertise a capability the model must
       * remember to invoke, which is the form that goes unused.
       */
      path: {
        type: 'string',
        description: 'File path (forward slashes), relative to workspace root (e.g. "src/tools/bash.ts").'
      },
      limit: {
        type: 'number',
        description:
          'Optional maximum number of lines to return (default and hard cap: 1000). The header reports how many lines were shown and how many remain.'
      }
    },
    required: ['path']
  },
  scope: ['main', 'child'],
  handler: async (ctx: AgentContext, args: Record<string, unknown>): Promise<string> => {
    // `path` may carry a continuation anchor emitted by a previous truncated
    // read (`<path>::<line>`, 1-based). The anchor is presentation only: it is
    // stripped here, so every step below (resolvePath, the external-path
    // grant, existence/stat/magic-byte checks, headers) sees a pure filesystem
    // path.
    const { path: filePath, startLine } = splitReadAnchor(args.path as string);
    // Optional caller limit, clamped to the hard-coded cap. Non-positive /
    // non-numeric values fall back to the default (LINE_LIMIT).
    const requestedLimit =
      typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : LINE_LIMIT;
    const lineLimit = requestedLimit > 0 ? Math.min(requestedLimit, LINE_LIMIT) : LINE_LIMIT;

    try {
      const resolved = resolvePath(filePath, ctx.core.getWorkDir());

      // If path is outside workspace, request grant
      const isExternal = !isInsideWorkspace(resolved, ctx.core.getWorkDir());
      if (isExternal) {
        const access = await ctx.core.requestExternalPathAccess('read_file', resolved);
        if (!access.approved) {
          return `Error: ${access.reason || 'Access denied'}`;
        }
      }

      // Check if file exists
      if (!fs.existsSync(resolved)) {
        ctx.core.brief('error', 'read', `File not found: ${filePath}`);
        return `Error: File not found: ${filePath}`;
      }

      // Get file stats
      const stats = fs.statSync(resolved);

      // Read file as buffer first for type detection
      const buffer = fs.readFileSync(resolved);

      // Detect file type
      const typeInfo = detectFileType(resolved, buffer);
      // The 4th argument is the greyed detail shown after the tool tag, so the
      // window's start line rides there and an anchored read is distinguishable
      // from a first-page read at a glance.
      const startOffsetDetail = startLine > 1 ? `from line ${startLine}` : undefined;
      ctx.core.brief('info', 'read', `${filePath} (${typeInfo.isText ? 'text' : 'binary'})`, startOffsetDetail);

      // Handle binary files
      if (!typeInfo.isText) {
        const sizeKB = (stats.size / 1024).toFixed(1);
        const typeDesc = typeInfo.mime || typeInfo.extension || 'binary';
        return `Binary file detected: ${typeDesc}
Size: ${sizeKB} KB

This file cannot be displayed as text.
${
  typeInfo.extension === '.png' ||
  typeInfo.extension === '.jpg' ||
  typeInfo.extension === '.jpeg' ||
  typeInfo.extension === '.gif' ||
  typeInfo.extension === '.webp'
    ? 'Use read_picture tool to analyze this image.'
    : 'Use bash tool with appropriate program to process this file.'
}`;
      }

      // Handle text files
      // Strip BOM if present (e.g., from Windows Notepad-saved files)
      const content = stripBom(buffer.toString('utf-8'));

      const totalChars = content.length;
      const lines = content.split('\n');
      const totalLines = lines.length;

      // Detect encoding corruption: U+FFFD replacement characters indicate
      // the file was decoded as UTF-8 but originally encoded in a different
      // codepage (e.g. GBK/ANSI). Warn the LLM so it uses ASCII-only anchors
      // for edit_file, since old_text matching fails on corrupted lines.
      const replacementCount = countReplacementChars(content);
      const encodingWarning =
        replacementCount > 0
          ? `\n⚠ Encoding: ${replacementCount} replacement character${replacementCount > 1 ? 's' : ''} (U+FFFD) detected — this file has encoding corruption.\n  edit_file old_text matching may fail on lines containing these characters.\n  Use ASCII-only anchors for edits, or verify exact bytes with: [System.IO.File]::ReadAllBytes(...)`
          : '';

      // Detect minified / single-long-line files (e.g., minified JS).
      // A single enormous line passes LINE_LIMIT trivially, then gets brutally
      // truncated at charLimit, yielding useless fragments.
      // Show a head/tail preview of each long line so the LLM gets usable context.
      const MAX_LINE_LENGTH = 5000;
      const PREVIEW_CHARS = 2000; // chars to show from start + end of each long line
      let hasLongLines = false;
      for (const line of lines) {
        if (line.length > MAX_LINE_LENGTH) {
          hasLongLines = true;
          break;
        }
      }

      // Window the file to the requested start line. `startLine` is 1 for a
      // normal read and >1 only when the caller echoed a continuation anchor,
      // so a plain read keeps its previous output shape.
      const startIndex = Math.max(0, startLine - 1);

      // Build the result string. There are four mutually exclusive text paths:
      // long-lines preview, line-limit truncation, char-limit truncation, and
      // the full-file read. Each assigns `result` rather than returning.
      let result: string;
      if (hasLongLines) {
        // Build a preview: for each long line, show first + last N chars
        const previewParts: string[] = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line.length > MAX_LINE_LENGTH) {
            const head = line.slice(0, PREVIEW_CHARS);
            const tail = line.slice(-PREVIEW_CHARS);
            previewParts.push(
              `--- Line ${i + 1} (${line.length.toLocaleString()} chars, showing first + last ${PREVIEW_CHARS}) ---\n` +
                `${head}\n... [${(line.length - PREVIEW_CHARS * 2).toLocaleString()} chars omitted] ...\n${tail}`
            );
          } else {
            previewParts.push(line);
          }
        }

        const header = `File: ${filePath} | Chars: ${totalChars.toLocaleString()} | Lines: ${totalLines}${encodingWarning}`;

        const suggestions = `
⚠ Extremely long lines (likely minified). Shown: first + last ${PREVIEW_CHARS.toLocaleString()} chars of each long line.
To de-minify, run in bash: npx prettier --write ${filePath}  (for JS/TS/JSON/CSS)`;

        result = `${header}\n${previewParts.join('\n')}${suggestions}`;
      } else if (startIndex >= totalLines) {
        // The anchor points past the last line (file changed since the read,
        // or a hand-typed number). Say so instead of returning an empty body.
        const header = `File: ${filePath} | Chars: ${totalChars.toLocaleString()} | Lines: ${totalLines}${encodingWarning}`;
        result = `${header}\nNo content at line ${startLine} (window start): ${filePath} has only ${totalLines} lines.`;
      } else {
        // The window starts at the anchor's line (line 1 for a normal read) and
        // spans up to `lineLimit` lines.
        const endIndex = Math.min(startIndex + lineLimit, totalLines);
        const windowLines = lines.slice(startIndex, endIndex);
        const windowText = windowLines.join('\n');
        const shownLines = windowLines.length;
        const endLine = startIndex + shownLines;
        const remainingLines = totalLines - endIndex;
        const firstPage = startLine === 1;
        const rangeLabel = firstPage
          ? `Lines: ${shownLines}/${totalLines}`
          : `Lines: ${startLine}-${endLine}/${totalLines}`;

        if (remainingLines > 0) {
          // Apply the caller's limit (clamped to LINE_LIMIT above).
          const readChars = windowText.length;
          const nextLine = endLine + 1;

          // Build progress header
          const header = `File: ${filePath} | Read: ${readChars.toLocaleString()}/${totalChars.toLocaleString()} chars (${((readChars / totalChars) * 100).toFixed(1)}%) | ${rangeLabel} (${remainingLines} more below)${encodingWarning}`;

          // Build the continuation tail: a self-describing anchor the LLM can
          // pass straight back as `path`, so it never has to compute an offset.
          const suggestions = `
${remainingLines} more lines not shown — continue at line ${nextLine} by passing this anchor as \`path\`:
${formatReadAnchor(filePath, nextLine)}
  • search — no dedicated tool: rg -n <pattern> via bash (--glob "!**/node_modules/**"); rg --files to locate a file by path
  • read_read — summarize with a focus topic (if file in .mycc/longtext/)`;

          result = `${header}\n${windowText}${suggestions}`;
        } else {
          // The window reaches the end of the file; apply char-limit safety net if needed
          const charLimit = getCharLimit();
          if (windowText.length > charLimit) {
            // Truncate by chars as safety net
            const truncated = windowText.slice(0, charLimit);
            const shownTo = startLine + truncated.split('\n').length - 1;
            const nextLine = shownTo + 1;
            const header = `File: ${filePath} | Read: ${charLimit.toLocaleString()}/${(firstPage ? totalChars : windowText.length).toLocaleString()} chars (${((charLimit / totalChars) * 100).toFixed(1)}%) | ${rangeLabel}${encodingWarning}`;

            result =
              `${header}\n${truncated}\n... (${(windowText.length - charLimit).toLocaleString()} more chars not shown — continue at line ${nextLine} by passing this anchor as \`path\`:\n` +
              `${formatReadAnchor(filePath, nextLine)})`;
          } else {
            // Show the window with stats
            const header = firstPage
              ? `File: ${filePath} | Chars: ${totalChars.toLocaleString()} | Lines: ${totalLines}${encodingWarning}`
              : `File: ${filePath} | Chars: ${totalChars.toLocaleString()} | ${rangeLabel}${encodingWarning}`;

            // Verbose logging: show first 50 lines in verbose mode
            if (isVerbose()) {
              const previewLines = windowLines.slice(0, 50);
              ctx.core.verbose('read', `First 50 lines of ${filePath}:\n${previewLines.join('\n')}`);
            }

            result = `${header}\n${windowText}`;
          }
        }
      }

      return result;
    } catch (error: unknown) {
      const err = error as Error;
      ctx.core.brief('error', 'read', err.message);
      return `Error: ${err.message}`;
    }
  }
};
