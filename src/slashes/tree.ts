/**
 * /tree command - inspect the stop-guard decision tree
 *
 * Usage:
 *   /tree                  - Print the newest well-formed tree in this session
 *   /tree list             - List every tree file in this session
 *
 * READ-ONLY. The file is the source of truth (see
 * docs/loop/stop-guard-mental-model.md), so this command only reads and
 * renders it: it never creates, rewrites or repairs a tree. That is exactly
 * how a human inspects the strategy and decides which branch to prune.
 *
 * The numbers shown are recomputed from the persisted tree the same way the
 * STOP path recomputes them (crowdDistance + evaluateGuard), so what a user
 * reads here is what the gate will use on the next STOP.
 */

import type { SlashCommand } from '../types.js';
import chalk from 'chalk';
import fs from 'node:fs';
import path from 'node:path';
import { getSessionDir, getSessionContext } from '../config.js';
import {
  MalformedTreeError,
  crowdDistance,
  evaluateGuard,
  readTreeFile,
  type DecisionTree,
  type TreeNode
} from '../loop/states/stop-guard-tree.js';

/** Every tree file in the session dir, oldest (creation ts) first. */
function listTreeFiles(sessionDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(sessionDir);
  } catch {
    return [];
  }
  return names
    .filter((f) => /^stop-guard-tree_\d+\.json$/.test(f))
    .sort((a, b) => Number(a.match(/_(\d+)\.json$/)![1]) - Number(b.match(/_(\d+)\.json$/)![1]))
    .map((f) => path.join(sessionDir, f));
}

function indent(n: TreeNode): string {
  const bits = [`d=${n.distance}`];
  if (n.status) bits.push(n.status);
  if (n.updatedRound !== undefined) bits.push(`r${n.updatedRound}`);
  if (n.artifacts?.length) bits.push(`${n.artifacts.length} artifact(s)`);
  return `[${bits.join(' ')}]`;
}

/** Print one node line; `prefix` carries the box-drawing so nesting is visible. */
function printNode(n: TreeNode, prefix: string, isPick: boolean): void {
  const label = n.goal ?? n.approach ?? '(no description)';
  const marker = isPick ? chalk.green('*') : ' ';
  console.log(`${prefix}${marker} ${n.hash} ${indent(n)} ${label}`);
}

function renderTree(file: string, tree: DecisionTree): void {
  const result = evaluateGuard(tree);
  const crowd = crowdDistance(tree);
  console.log(chalk.cyan(`\n=== Stop-guard tree: ${path.basename(file)} ===\n`));
  console.log(`round:         ${tree.round}`);
  console.log(`crowdDistance: ${crowd}${crowd === 0 ? chalk.green('  (reached: the guard releases)') : ''}`);
  console.log(`pick:          ${result.pick ? `${result.pick.hash} (ed-ranked)` : 'none'}`);
  if (result.pickTies.length > 1) console.log(`ties:          ${result.pickTies.map((n) => n.hash).join(', ')}`);
  if (result.selfCheckFlags.length) {
    console.log(chalk.yellow(`self-check:    ${result.selfCheckFlags.join('; ')}`));
  }
  console.log('');
  printNode(tree.root, '', result.pick?.hash === tree.root.hash);
  const byParent = new Map<string, TreeNode[]>();
  for (const n of tree.nodes) {
    const arr = byParent.get(n.parentHash ?? '') ?? [];
    arr.push(n);
    byParent.set(n.parentHash ?? '', arr);
  }
  const walk = (hash: string, prefix: string): void => {
    const kids = byParent.get(hash) ?? [];
    kids.forEach((kid, i) => {
      const last = i === kids.length - 1;
      printNode(kid, `${prefix}${last ? '└─' : '├─'}`, result.pick?.hash === kid.hash);
      walk(kid.hash, `${prefix}${last ? '   ' : '│  '}`);
    });
  };
  walk(tree.root.hash, '');
  // A node whose parentHash resolves must have been printed above; anything
  // left is unreachable from the root and is shown so a hand edit cannot hide.
  const printed = new Set<string>([tree.root.hash]);
  const mark = (hash: string): void => {
    printed.add(hash);
    for (const c of byParent.get(hash) ?? []) mark(c.hash);
  };
  mark(tree.root.hash);
  const orphans = tree.nodes.filter((n) => !printed.has(n.hash));
  if (orphans.length) {
    console.log(chalk.yellow(`\nUnreachable from the root: ${orphans.map((n) => n.hash).join(', ')}`));
  }
  console.log(chalk.gray('\n(* = the branch the gate would pick. The JSON is the source of truth —'));
  console.log(chalk.gray(' hand-edit it between turns; the next STOP reads it back.)\n'));
}

export const treeCommand: SlashCommand = {
  name: 'tree',
  description: 'Inspect the stop-guard decision tree (/tree [list])',
  handler: (context) => {
    const sessionDir = getSessionDir(getSessionContext());
    const files = listTreeFiles(sessionDir);
    if (files.length === 0) {
      console.log(chalk.gray('No stop-guard tree in this session yet.'));
      console.log(chalk.gray('A tree is created on the first STOP with a pinned preventStop guard.'));
      return;
    }
    if (context.args[1] === 'list') {
      console.log(chalk.cyan('\n=== Stop-guard tree files ===\n'));
      for (const f of files) console.log(`  ${path.basename(f)}`);
      console.log('');
      return;
    }
    // Newest well-formed first; a malformed file is named loudly and skipped,
    // exactly like the STOP path treats it — never silently repaired here.
    for (let i = files.length - 1; i >= 0; i--) {
      try {
        renderTree(files[i], readTreeFile(files[i]));
        return;
      } catch (err) {
        if (err instanceof MalformedTreeError) {
          console.log(chalk.red(`Malformed ${path.basename(files[i])}: ${err.message}`));
          continue;
        }
        throw err;
      }
    }
    console.log(chalk.red('No well-formed stop-guard tree in this session.'));
  }
};
