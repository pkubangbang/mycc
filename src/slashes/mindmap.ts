/**
 * /mindmap command - Manage agent memory mindmap
 *
 * Usage:
 *   /mindmap compile [file] [output] - Compile markdown to mindmap JSON
 *   /mindmap get <path>              - Get node info by path
 *   /mindmap patch <path> <text>     - Update node text
 *   /mindmap validate                - Check mindmap validity
 *   Paths come from titles; duplicate sibling segments get -2, -3 suffixes in the ID only.
 */

import type { SlashCommand } from '../types.js';
import type { Node } from '../mindmap/types.js';
import {
  get_node,
  compile_mindmap,
  validate_mindmap,
  load_mindmap,
  get_default_mindmap_path,
  rebuildPatches,
  writePatches,
  getPatchPath,
  appendPatch,
  applyTextPatchLocally,
  canonicalPathOf,
  readAllPatches
} from '../mindmap/index.js';
import type { MindmapPatchAction } from '../mindmap/types.js';
import { loadMindmapWithPatches, consoleMindmapLog } from '../loop/mindmap-loader.js';
import { isSamePath } from '../utils/path.js';
import { Triologue } from '../loop/triologue.js';
import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Strip ONE layer of wrapping double quotes from a command's text argument.
 *
 * `/mindmap patch /setup-guide "new text"` reads as a quoted argument, but the
 * dispatch splits on whitespace and hands the remainder over verbatim, so the
 * quotes would land in the node text, the log, `recall` and the injected index.
 * Only `"` is notation here: `'` has real English shapes (`'tis`, `rock 'n' roll`)
 * and stays content. `""text""` keeps one layer, which is how a caller writes text
 * that genuinely begins and ends with a quote.
 */
function stripWrappingQuotes(text: string): string {
  if (text.length < 2) return text;
  const quote = text[0];
  if (quote !== '"' || text[text.length - 1] !== quote) return text;
  const inner = text.slice(1, -1);
  if (inner.startsWith(quote) || inner.endsWith(quote)) return text;
  return inner;
}

export const mindmapCommand: SlashCommand = {
  name: 'mindmap',
  description: 'Manage agent memory mindmap (/mindmap compile|get|patch|validate|rebuild-patches)',
  handler: async (context) => {
    const query = context.query;

    // Parse command manually to handle paths with spaces
    // Format: /mindmap <subcommand> [args...]
    const match = query.match(/^\/mindmap\s+([\w-]+)\s*(.*)$/);
    if (!match) {
      showHelp();
      return;
    }

    const subCommand = match[1];
    const remaining = match[2].trim();

    // Every branch below that installs a tree on the core changes what the
    // injected project context SHOULD say (the index block lists the top-level
    // nodes; the no-mindmap steering must vanish). A rebuild here is the ONLY
    // thing that makes the model's context agree with `recall`, which reads the
    // same files on its own — without it the agent is told recall "will not
    // work" while it does, for the rest of the session.
    const before = context.ctx.core.getMindmap();
    try {
      if (subCommand === 'compile') {
        await handleCompile(context, remaining || undefined);
      } else if (subCommand === 'get') {
        await handleGet(context, remaining || undefined);
      } else if (subCommand === 'patch') {
        // Format: /mindmap patch <path> <text>
        // Path ends at first double-space or we need another way to separate
        // For simplicity, require path and text separated by double space
        const patchMatch = remaining.match(/^(\S+)\s+(.+)$/);
        if (patchMatch) {
          await handlePatch(context, patchMatch[1], patchMatch[2]);
        } else {
          console.log(chalk.red('Usage: /mindmap patch <path> <text>'));
          console.log(chalk.gray('  Note: For paths with spaces, use underscores instead'));
        }
      } else if (subCommand === 'validate') {
        await handleValidate(context);
      } else if (subCommand === 'rebuild-patches') {
        await handleRebuildPatches(context);
      } else {
        showHelp();
      }
    } finally {
      // Rebuild ONLY when the handler actually installed a different tree: a
      // usage error or a not-found branch must never cost a project-context
      // prefill.
      if (context.ctx.core.getMindmap() !== before) {
        // Cast to the REAL class, then call a REQUIRED method: a rename of
        // `rebuildProjectContext` must break the build. An optional-chain cast from
        // `unknown` would instead compile and silently no-op — the exact failure
        // this block exists to repair. (Same shape as /clear and /compact.)
        (context.triologue as Triologue).rebuildProjectContext();
      }
    }
  }
};

async function handleCompile(
  context: { ctx: import('../types.js').AgentContext; args: string[] },
  remaining: string | undefined
): Promise<void> {
  // Parse: /mindmap compile [--force] [source.md] [output.json]
  const parts = (remaining || '').trim().split(/\s+/).filter(Boolean);

  // Detect --force flag (must be first positional token)
  let force = false;
  let positional = parts;
  if (parts.length > 0 && parts[0] === '--force') {
    force = true;
    positional = parts.slice(1);
  }

  const sourceFile = positional[0] || 'MYCC.md';
  const outputFile = positional[1] || undefined; // undefined = default .mycc/mindmap.json

  const workDir = context.ctx.core.getWorkDir();
  const fullPath = path.resolve(workDir, sourceFile);

  if (!fs.existsSync(fullPath)) {
    console.log(chalk.red(`File not found: ${sourceFile}`));
    return;
  }

  try {
    console.log(chalk.cyan(`Compiling ${sourceFile}...${force ? ' (force)' : ''}`));
    const mindmap = await compile_mindmap(sourceFile, workDir, outputFile, force);

    const outPath = outputFile || '.mycc/mindmap.json';

    // ── Patch rebuild: BFS in-memory tree → clean jsonl ──
    // Takes the current in-memory merged tree (if any, with patches applied)
    // and emits a minimal, consistent patch set against the freshly compiled
    // mindmap.json. See docs/mindmap/mindmap-redesign.md Part 1.
    //
    // One project has ONE patch log, and every line in it is stamped with the hash of
    // the tree this command compiled — so the rebuild runs only when the compile did
    // write the default `.mycc/mindmap.json`. Two independent reasons:
    //   • no merged tree: a freshly COMPILED tree carries no `is_mycc` flag (it is
    //     stamped only on the load path), so feeding it to `rebuildPatches` would read
    //     every node as patch-added and emit one `add` per node — a hash-valid log of
    //     no-op lines. And `writePatches([])` TRUNCATES the file, so writing anyway
    //     would erase the `[P]` lines of a surviving log in exactly the case where the
    //     compile is the user's recovery step (a corrupt mindmap.json leaves the core
    //     empty while the log still holds them, and the recompile reproduces their
    //     hash).
    //   • a custom output: rewriting the shared log with the OTHER file's hash, which
    //     the next startup gates away against `.mycc/mindmap.json`'s own hash, makes
    //     the `[P]` memory vanish with no warning. Same reasoning as
    //     `/mindmap rebuild-patches` refusing a tree whose hash is not the default
    //     file's own.
    // The comparison is on PATHS, not on the user's verbatim token: `./.mycc/mindmap.json`,
    // an absolute path and a case-flipped drive letter all name the default file, and
    // treating any of them as "custom" would skip the rebuild for a compile that DID
    // write it. `isSamePath` is the repo's one canonical comparator (case-folds on
    // Windows, stays case-sensitive on POSIX).
    // …and the merged side must be THIS document's memory. A custom-output compile
    // installs its own tree on the core (`:187`), so a later default compile would
    // otherwise feed plan.json's nodes into `rebuildPatches` against MYCC.md's fresh
    // tree and stamp them hash-valid: another document's nodes would become permanent
    // `[P]` memory of this project. Hash cannot decide this (a plain recompile changes
    // the hash by construction); `source_file` carries the document (`compile.ts:397`,
    // copied by `load.ts:51`).
    const currentMerged = context.ctx.core.getMindmap();
    // `source_file` is the caller's verbatim token (`compile.ts:397` stores the argument,
    // `load.ts:51` copies it back), so `MYCC.md`, `./MYCC.md` and an absolute spelling of
    // one document must be COMPARED AS PATHS — the same reason the output check below uses
    // `isSamePath`. A raw `===` would refuse the same document's own compile, and a refused
    // rebuild leaves the log stamped with the previous hash for the next startup to gate away.
    const sameDocument =
      currentMerged !== null &&
      isSamePath(path.resolve(workDir, currentMerged.source_file), path.resolve(workDir, mindmap.source_file));
    const rebuilding = sameDocument && isSamePath(path.resolve(workDir, outPath), get_default_mindmap_path(workDir));
    const patchPath = getPatchPath(workDir);
    const cleanPatches = rebuilding ? rebuildPatches(currentMerged.root, mindmap.root, mindmap.hash) : [];
    if (rebuilding) writePatches(cleanPatches, patchPath);

    // The tree the command just COMPILED, never the default path: with an explicit
    // output file the two differ by hash, so replaying this compile's patches
    // against the default tree would hash-gate every one of them away and install
    // a stale index right after printing "✓ Compiled".
    const reloaded = loadMindmapWithPatches(path.resolve(workDir, outPath), workDir, consoleMindmapLog);
    context.ctx.core.setMindmap(reloaded);

    const patchSummary = rebuilding
      ? `${cleanPatches.length} patches rebuilt`
      : 'patch rebuild skipped: no merged tree loaded, a different source document, or a non-default output file';
    console.log(chalk.green(`\n✓ Compiled: ${countNodes(mindmap.root)} nodes, ${patchSummary}`));
    console.log(chalk.gray(`  Source: ${sourceFile}`));
    console.log(chalk.gray(`  Output: ${outPath}`));
    console.log(chalk.gray(`  Hash: ${mindmap.hash}`));
  } catch (err) {
    console.log(chalk.red(`Error: ${(err as Error).message}`));
  }
}

async function handleGet(
  context: { ctx: import('../types.js').AgentContext; args: string[] },
  nodePath: string | undefined
): Promise<void> {
  // Load mindmap if not already loaded
  let mindmap = context.ctx.core.getMindmap();
  if (!mindmap) {
    const workDir = context.ctx.core.getWorkDir();
    const mindmapPath = get_default_mindmap_path(workDir);
    if (!fs.existsSync(mindmapPath)) {
      console.log(chalk.yellow('No mindmap found. Use /mindmap compile <file> first.'));
      return;
    }
    // The MERGED tree, not the compiled one alone: recall and the injected index
    // both read through loadMindmapWithPatches, so installing a compiled-only tree
    // here would drop every [P] node the maintainer added — and the rebuild after
    // this handler would then push that loss straight into the model's index.
    mindmap = loadMindmapWithPatches(mindmapPath, workDir, consoleMindmapLog);
    context.ctx.core.setMindmap(mindmap);
  }

  if (!nodePath) {
    // Show root if no path specified
    printNode(mindmap.root, 0);
    return;
  }

  // Try exact match first, then try replacing underscores with spaces
  let node = get_node(mindmap, nodePath);
  if (!node) {
    // Try replacing underscores with spaces for paths like /MYCC_md/Setup/Unit_Test
    const pathWithSpaces = nodePath.replace(/_/g, ' ');
    node = get_node(mindmap, pathWithSpaces);
  }

  if (!node) {
    console.log(chalk.red(`Node not found: ${nodePath}`));
    console.log(chalk.gray('  Tip: Use underscores for spaces in paths (e.g., /path/Unit_Test)'));
    return;
  }

  printNodeDetails(node);
}

async function handlePatch(
  context: { ctx: import('../types.js').AgentContext; args: string[] },
  nodePath: string | undefined,
  text: string | undefined
): Promise<void> {
  if (!nodePath || !text) {
    console.log(chalk.red('Usage: /mindmap patch <path> <text>'));
    console.log(chalk.gray("  Update a node's text (its summary is cleared until the patch line leaves the log)"));
    return;
  }

  const workDir = context.ctx.core.getWorkDir();

  // Load mindmap if not already loaded. The tree is NOT installed on the core here:
  // a refused edit must not cost a project-context prefill, so `setMindmap` runs on
  // the SUCCESS path only (see the end of this function).
  const wasLoaded = context.ctx.core.getMindmap();
  let mindmap = wasLoaded;
  if (!mindmap) {
    const mindmapPath = get_default_mindmap_path(workDir);
    if (!fs.existsSync(mindmapPath)) {
      console.log(chalk.yellow('No mindmap found. Use /mindmap compile <file> first.'));
      return;
    }
    // The MERGED tree, not the compiled one alone — see handleGet: recall and the
    // injected index both read through loadMindmapWithPatches.
    mindmap = loadMindmapWithPatches(mindmapPath, workDir, consoleMindmapLog);
  }

  try {
    // Resolve the node and its addressable path BEFORE any mutation. `patch_mindmap`
    // rewrites the target's text and re-summarizes its whole ancestry, so a refusal
    // taken after it would leave the session showing an edit that carries no log
    // line and no `is_patch` — the next `/mindmap compile` drops it without a word.
    // Try the exact path first, then the underscored spelling.
    let node = get_node(mindmap, nodePath);
    let resolvedPath = nodePath;
    if (!node) {
      const pathWithSpaces = nodePath.replace(/_/g, ' ');
      node = get_node(mindmap, pathWithSpaces);
      resolvedPath = pathWithSpaces;
    }

    if (!node) {
      console.log(chalk.red(`Node not found: ${nodePath}`));
      return;
    }

    // The node's id may have DRIFTED from its title chain (a node compiled under an
    // older normalization). Writing that id into the log is worse than useless:
    // replay resolves each segment against a parent's siblings (`siblingSegments`,
    // whose base is `nodeSegment(title)`) while a drifted id cannot be resolved at
    // all, so the edit would look applied for the rest of the session and silently
    // vanish after a restart. `canonicalPathOf` re-resolves the chain with exactly
    // that rule, so both writers speak one vocabulary.
    // It returns null when no such chain exists — a node with no addressable path —
    // and that is exactly the refusal this command must make, taken BEFORE any
    // mutation: nothing is written that points somewhere else.
    const canonicalPath = canonicalPathOf(mindmap.root, node.id, node);
    if (!canonicalPath) {
      console.log(
        chalk.red(`Refusing to patch: ${node.title} has no path replay could resolve, so no log line can point at it.`)
      );
      return;
    }

    // One layer of WRAPPING double quotes is notation, not content: the user types
    // `/mindmap patch /x "new text"`, and storing the quotes would leak into the
    // node text, the log, `recall` and the injected index. Single quotes are left
    // alone (`'tis`, `rock 'n' roll`), and `""text""` keeps one layer as the escape.
    const patchedText = stripWrappingQuotes(text);

    // NEVER write the MERGED tree back: `mindmap` already carries the maintainer's
    // [P] nodes, and persisting them into mindmap.json makes the next load stamp
    // `is_mycc = true` on every one of them — replay then treats the add as
    // idempotent and skips it, so a chapter-invented node comes back as [M] and
    // the legend tells the agent it is the source document's own text. The edit
    // goes through the write path instead: one patch line, then the SAME live
    // apply the maintainer uses.
    //
    // The live apply is not optional. A text-only edit that does not mark the node
    // as patched reads, at the next `/mindmap compile`, as "pure MYCC.md, never
    // patched": `rebuildPatches` does not re-emit it and `writePatches` truncates
    // the log — the user's edit disappears under a green "✓ Compiled".
    // `applyTextPatchLocally` sets exactly what replay of this line sets (text,
    // summary cleared, is_patch), so the live tree and a reload agree by
    // construction, and no explorer summary is generated only to be discarded.
    const action: MindmapPatchAction = {
      action: 'update',
      path: canonicalPath,
      text: patchedText,
      reason: '/mindmap patch',
      timestamp: new Date().toISOString(),
      mindmap_hash: mindmap.hash
    };
    // The log line is stamped with the hash of the tree THIS session holds. A
    // compile in another process — or this session's own `compile <file> <output>`,
    // which installs a tree backed by a NON-default file — replaces the hash the
    // next startup will load, and every line stamped against the old one is
    // skipped there without a word (`mindmap-loader.ts`, the hash gate). The edit
    // would look applied for the rest of this session and vanish after a restart,
    // so the loss is reported HERE, before the line exists. `null` on disk means
    // no default tree at all, and then the live tree is the only authority.
    const diskPath = get_default_mindmap_path(workDir);
    const disk = fs.existsSync(diskPath) ? load_mindmap(diskPath) : null;
    if (disk && disk.hash !== mindmap.hash) {
      console.log(
        chalk.yellow(
          `The compiled memory changed on disk (this session's tree: ${mindmap.hash}, on disk: ${disk.hash}). ` +
            `Re-run /mindmap compile before editing, or the line would be dropped at the next load.`
        )
      );
      return;
    }
    // The log line is the durable record: a live-only edit survives until the
    // process exits and is then silently reverted. A refused line is therefore a
    // FAILED edit, and the successful line below must not be printed for it.
    if (!appendPatch(action, getPatchPath(workDir))) {
      console.log(chalk.yellow(`Patch rejected by the jsonl gate: no line was written, ${resolvedPath} is unchanged.`));
      return;
    }
    if (!applyTextPatchLocally(mindmap, node, patchedText)) {
      console.log(
        chalk.yellow(
          `Could not apply the patch live — the log line is written and replays correctly at the next load, but this session still shows the old text of ${resolvedPath}.`
        )
      );
      return;
    }
    console.log(chalk.green(`\n✓ Updated node: ${resolvedPath}`));
    console.log(chalk.gray(`  Text updated; summary cleared until the patch line leaves the log.`));
    // SUCCESS path: install the lazily loaded merged tree so the injected index and
    // `recall` see the edit. A refused or failed edit returned above, so it never
    // costs a project-context rebuild it did not earn.
    if (!wasLoaded) context.ctx.core.setMindmap(mindmap);
  } catch (err) {
    console.log(chalk.red(`Error: ${(err as Error).message}`));
  }
}

async function handleValidate(context: { ctx: import('../types.js').AgentContext }): Promise<void> {
  // Load mindmap if not already loaded
  let mindmap = context.ctx.core.getMindmap();
  if (!mindmap) {
    const workDir = context.ctx.core.getWorkDir();
    const mindmapPath = get_default_mindmap_path(workDir);
    if (!fs.existsSync(mindmapPath)) {
      console.log(chalk.yellow('No mindmap found. Use /mindmap compile <file> first.'));
      return;
    }
    // The MERGED tree — see handleGet.
    mindmap = loadMindmapWithPatches(mindmapPath, workDir, consoleMindmapLog);
    context.ctx.core.setMindmap(mindmap);
  }

  // Find the source markdown file
  const workDir = context.ctx.core.getWorkDir();
  const claudeMd = path.join(workDir, 'MYCC.md');

  if (!fs.existsSync(claudeMd)) {
    console.log(chalk.yellow('\n⚠ Cannot validate: MYCC.md not found'));
    return;
  }

  const valid = validate_mindmap(mindmap, claudeMd);
  if (valid) {
    console.log(chalk.green('\n✓ Mindmap is valid'));
  } else {
    console.log(chalk.yellow('\n⚠ Mindmap validation failed'));
    console.log(chalk.gray('  The source markdown may have changed. Re-run /mindmap compile'));
  }
}

/**
 * /mindmap rebuild-patches — standalone patch rebuild without recompiling.
 * Takes the current in-memory merged tree, does BFS, rewrites mindmap-patch.jsonl.
 * Useful if the jsonl has grown large or is suspected stale.
 */
async function handleRebuildPatches(context: { ctx: import('../types.js').AgentContext }): Promise<void> {
  const mindmap = context.ctx.core.getMindmap();
  if (!mindmap) {
    console.log(chalk.yellow('No mindmap loaded. Use /mindmap compile first.'));
    return;
  }

  const workDir = context.ctx.core.getWorkDir();
  const patchPath = getPatchPath(workDir);

  // Load a fresh base tree (mindmap.json) for the rebuild comparison
  const mindmapPath = get_default_mindmap_path(workDir);
  if (!fs.existsSync(mindmapPath)) {
    console.log(chalk.yellow('No mindmap.json found. Use /mindmap compile first.'));
    return;
  }
  const baseTree = load_mindmap(mindmapPath);

  const beforeCount = readAllPatches(patchPath).length;
  // The tree on the core must be the one this log belongs to: one project has ONE log,
  // and every line is stamped with the hash of the tree the rebuild derives against.
  // A custom-output compile installs ITS tree on the core (`:186`), so rebuilding here
  // would stamp another document's nodes with the DEFAULT hash and truncate every
  // genuine `[P]` line on the way. `/mindmap patch` and the maintainer archive both
  // refuse on exactly this comparison; this writer is the third one.
  if (baseTree.hash !== mindmap.hash) {
    console.log(chalk.yellow('The loaded tree does not match .mycc/mindmap.json.'));
    console.log(chalk.gray(`  Loaded tree hash: ${mindmap.hash}`));
    console.log(chalk.gray(`  Default file hash: ${baseTree.hash}`));
    console.log(chalk.gray('  Re-run /mindmap compile (default output) before rebuilding the shared patch log.'));
    return;
  }
  const cleanPatches = rebuildPatches(mindmap.root, baseTree.root, baseTree.hash);
  writePatches(cleanPatches, patchPath);

  console.log(chalk.green(`\n✓ Rebuilt patches: ${beforeCount} → ${cleanPatches.length} actions`));
  console.log(chalk.gray(`  Path: ${patchPath}`));
}

function showHelp(): void {
  console.log(chalk.cyan('\n/mindmap - Manage agent memory mindmap\n'));
  console.log('Usage:');
  console.log(
    chalk.white('  /mindmap compile [--force] [file] [output]') + chalk.gray(' - Compile markdown to mindmap')
  );
  console.log(chalk.white('  /mindmap get <path>') + chalk.gray('           - Get node info'));
  console.log(chalk.white('  /mindmap patch <path> <text>') + chalk.gray('   - Update node text'));
  console.log(chalk.white('  /mindmap validate') + chalk.gray('                 - Check mindmap validity'));
  console.log(
    chalk.white('  /mindmap rebuild-patches') +
      chalk.gray('       - Re-derive the memory extension log from the current tree (maintenance)')
  );
  console.log();
  console.log(chalk.gray('Examples:'));
  console.log(chalk.gray('  /mindmap compile                    # MYCC.md → .mycc/mindmap.json'));
  console.log(chalk.gray('  /mindmap compile --force            # Force recompile from scratch'));
  console.log(chalk.gray('  /mindmap compile README.md          # README.md → .mycc/mindmap.json'));
  console.log(chalk.gray('  /mindmap compile PLAN.md plan.json  # PLAN.md → plan.json'));
  console.log();
  console.log(chalk.gray('Note: a path segment is the title lowercased with spaces and slashes turned into -'));
  console.log(chalk.gray('      (e.g. /mycc-md/setup/unit-test); copy paths from recall instead of composing them'));
  console.log(
    chalk.gray(
      'Note: paths come from titles; duplicate sibling titles get -2, -3 suffixes in the path — the title itself is unchanged'
    )
  );
}

function printNode(node: Node, indent: number): void {
  const prefix = '  '.repeat(indent);
  const levelIcon = node.level === 0 ? '📦' : node.level === 1 ? '📁' : '📄';

  console.log(`${prefix}${levelIcon} ${chalk.cyan(node.title)}`);
  console.log(`${prefix}  ${chalk.gray(node.summary.slice(0, 80))}${node.summary.length > 80 ? '...' : ''}`);

  for (const child of node.children) {
    printNode(child, indent + 1);
  }
}

function printNodeDetails(node: Node): void {
  console.log(chalk.cyan(`\n=== ${node.title} ===\n`));
  console.log(chalk.white('Path:'), chalk.yellow(node.id));
  console.log(chalk.white('Level:'), node.level);
  console.log();

  console.log(chalk.white('Summary:'));
  console.log(chalk.gray(node.summary));
  console.log();

  console.log(chalk.white('Text:'));
  console.log(chalk.gray(node.text.slice(0, 500)) + (node.text.length > 500 ? '...' : ''));
  console.log();

  if (node.children.length > 0) {
    console.log(chalk.white('Children:'));
    for (const child of node.children) {
      console.log(chalk.gray(`  - ${child.title}`));
    }
  }

  if (node.links.length > 0) {
    console.log(chalk.white('Links:'));
    for (const link of node.links) {
      const target = link.node_id || link.file_path || link.url;
      console.log(chalk.gray(`  → ${link.target_type}: ${target}`));
    }
  }
}

function countNodes(node: Node): number {
  let count = 1;
  for (const child of node.children) {
    count += countNodes(child);
  }
  return count;
}
