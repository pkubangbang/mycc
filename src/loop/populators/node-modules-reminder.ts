/**
 * node-modules-reminder.ts - Project-context populator warning that
 * node_modules/ exists and must be excluded from listings and searches.
 *
 * There is NO dedicated search tool: searching happens through `bash`, which
 * does not exclude node_modules by itself — and the LLM frequently uses
 * `ls` / `Get-ChildItem` / `rg` via bash to explore the working directory,
 * which would dump thousands of node_modules entries.
 *
 * The existence check runs at registration time and at every rebuild
 * (compact/clear boundary), not on every LLM call — so the prompt-cache
 * prefix stays stable between rebuilds. Returns an empty array when
 * node_modules/ does not exist, so no messages are injected for non-Node.js
 * projects (a zero-cost no-op).
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Message } from '../../types.js';

/**
 * Build the node_modules exclusion reminder as a projectContext deliverable.
 */
export function buildNodeModulesReminderMessages(): Message[] {
  const nodeModulesPath = path.join(process.cwd(), 'node_modules');
  if (!fs.existsSync(nodeModulesPath)) return [];

  const content =
    `[System - node_modules detected]\n\n` +
    `A "node_modules" directory exists in the project root. This directory ` +
    `contains thousands of installed dependency files and should NEVER be ` +
    `listed or searched directly.\n\n` +
    `When using the bash tool for ls/directory listing:\n` +
    `- Exclude node_modules from recursive listings. On Unix: ` +
    `\`ls --ignore=node_modules\` or \`find . -not -path '*/node_modules/*'\`. ` +
    `On Windows PowerShell: \`Get-ChildItem -Recurse | Where-Object { $_.FullName -notmatch 'node_modules' }\`.\n\n` +
    `When searching with rg / grep (the search path is always bash — there is ` +
    `no dedicated search tool): always exclude it — ` +
    `\`rg -n --glob "!**/node_modules/**" pattern\` on every platform, or ` +
    `\`--exclude-dir=node_modules\` for GNU grep, or pipe Get-ChildItem ` +
    `through \`Where-Object { $_ -notmatch 'node_modules' }\` before ` +
    `\`Select-String \`(Windows PowerShell).`;

  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content:
        'Understood. I will exclude node_modules from ls and search commands ' +
        'to avoid listing or searching installed dependencies.'
    }
  ];
}
