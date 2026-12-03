/**
 * worktree-store.ts - Query git worktrees via `git worktree list --porcelain`
 *
 * Worktrees are plain git state: they are never persisted, never assigned to
 * an agent, and never used to decide authorization. They are queried live from
 * git, which is the single source of truth. The only consumer is the COLLECT
 * cleanup nudge, which lists worktrees under `.worktrees/` so the agent can
 * remove the ones it no longer needs.
 */

import { exec } from 'child_process';
import * as path from 'path';
import type { WorkTree } from '../types.js';

/**
 * Raw info parsed from `git worktree list --porcelain`
 */
interface GitWorktreeInfo {
  path: string;
  commit: string;
  branch: string | null;
}

/**
 * Parse `git worktree list --porcelain` output into structured records.
 */
function parseGitWorktreeList(output: string): GitWorktreeInfo[] {
  const worktrees: GitWorktreeInfo[] = [];
  const lines = output.split('\n');
  let current: Partial<GitWorktreeInfo> | null = null;

  for (const line of lines) {
    if (line.startsWith('worktree ')) {
      if (current && current.path) {
        worktrees.push(current as GitWorktreeInfo);
      }
      current = { path: line.substring(9) };
    } else if (line.startsWith('HEAD ')) {
      if (current) current.commit = line.substring(5);
    } else if (line.startsWith('branch ')) {
      if (current) current.branch = line.substring(7);
    }
  }

  // Add last worktree
  if (current && current.path) {
    worktrees.push(current as GitWorktreeInfo);
  }

  return worktrees;
}

/**
 * Run `git worktree list --porcelain` in the given directory.
 * Returns the raw stdout string, or empty string on failure.
 */
function execGitWorktreeList(workDir: string): Promise<string> {
  return new Promise((resolve) => {
    exec('git worktree list --porcelain', { cwd: workDir, encoding: 'utf-8' }, (err, stdout) => {
      if (err) {
        // Git not available, not a repo, or no worktrees — return empty
        resolve('');
      } else {
        resolve(stdout || '');
      }
    });
  });
}

/**
 * List all git worktrees (excluding the main worktree).
 *
 * Only worktrees whose path contains `.worktrees` are tracked — this is the
 * mycc convention for parallel branch work. User-created worktrees outside
 * `.worktrees/` are ignored.
 *
 * The `name` field is derived from `path.basename(worktree.path)`.
 *
 * @param workDir - The project working directory (defaults to process.cwd())
 * @returns Array of worktree records (empty if none or git unavailable)
 */
export async function listWorktrees(workDir?: string): Promise<WorkTree[]> {
  const cwd = workDir || process.cwd();
  const output = await execGitWorktreeList(cwd);
  if (!output) return [];

  const gitWorktrees = parseGitWorktreeList(output);
  const result: WorkTree[] = [];

  for (const wt of gitWorktrees) {
    // Whole-segment comparison: porcelain emits forward slashes even on
    // Windows while a cwd may carry backslashes, so normalize both sides
    // before comparing.
    if (path.resolve(wt.path) === path.resolve(cwd)) continue;

    // Skip worktrees outside a `.worktrees` directory segment (user-created,
    // not tracked). A bare substring test would also match `my-worktrees-old`.
    if (!/[/\\]\.worktrees[/\\]/.test(wt.path)) continue;

    const name = path.basename(wt.path);
    const branch = wt.branch ? wt.branch.replace(/^refs\/heads\//, '') : 'detached';

    result.push({
      name,
      path: wt.path,
      branch
    });
  }

  return result;
}
