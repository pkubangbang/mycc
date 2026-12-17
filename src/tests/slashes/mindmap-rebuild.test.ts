/**
 * mindmap-rebuild.test.ts — the `/mindmap` command's post-handler index refresh.
 *
 * Every subcommand that INSTALLS a tree on the core changes what the injected
 * project context should say: the index lists the top-level nodes and the
 * no-mindmap steering must disappear. `recall` reads the same files on its own,
 * so without this rebuild the agent is told recall "has nothing to offer" while
 * it works — for the rest of the session.
 *
 * The guard matters as much as the refresh: a usage error or a not-found branch
 * installs nothing, and rebuilding there would cost a full project-context
 * prefill for no change.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../loop/agent-io.js', () => ({
  agentIO: { brief: vi.fn(), verbose: vi.fn(), log: vi.fn(), isNeglectedMode: () => false }
}));

// `patch_mindmap` re-summarizes through the explorer (a real TriologueLite +
// provider call). The slash command is what is under test, not the summarizer:
// without this mock each patch test waits on the network and times out.
vi.mock('../../mindmap/explorer-agent.js', () => ({
  summarizeWithExplorer: vi.fn(async () => ({ summary: 'fake summary', markedFiles: [], markedUrls: [], markedTerms: [] }))
}));

import { mindmapCommand } from '../../slashes/mindmap.js';
import { save_mindmap, load_mindmap, get_default_mindmap_path } from '../../mindmap/load.js';
import { rebuildPatches, writePatches, readAllPatches, getPatchPath } from '../../mindmap/patch-jsonl.js';
import { loadMindmapWithPatches, consoleMindmapLog } from '../../loop/mindmap-loader.js';
import type { AgentContext, SlashCommandContext } from '../../types.js';
import type { Mindmap, Node } from '../../mindmap/types.js';

function buildMindmap(): Mindmap {
  const root: Node = { id: '/', title: 'Root', text: 'root', summary: '', level: 0, children: [], links: [] };
  return { dir: '/tmp', source_file: 'MYCC.md', hash: 'H', compiled_at: '', updated_at: '', root };
}

function fakeContext(workDir: string, query: string) {
  let mindmap: Mindmap | null = null;
  const rebuildProjectContext = vi.fn();
  const ctx = {
    core: {
      getMindmap: () => mindmap,
      setMindmap: (m: Mindmap | null) => {
        mindmap = m;
      },
      getWorkDir: () => workDir,
      brief: vi.fn(),
      verbose: vi.fn()
    }
  } as unknown as AgentContext;
  const context = {
    query,
    args: query.split(/\s+/),
    ctx,
    triologue: { rebuildProjectContext },
    sessionFilePath: ''
  } as unknown as SlashCommandContext;
  return { context, rebuildProjectContext, install: (m: Mindmap) => (mindmap = m) };
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mindmap-slash-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('/mindmap — project-context rebuild', () => {
  it('rebuilds after a subcommand that INSTALLS a tree', async () => {
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const { context, rebuildProjectContext } = fakeContext(tmp, '/mindmap get');

    await mindmapCommand.handler(context);

    // `get` with no path prints the root, but only after loadMindmapWithPatches
    // installed the merged tree on the core — that identity change is what the
    // finally block observes.
    expect(rebuildProjectContext).toHaveBeenCalledTimes(1);
  });

  it('does NOT rebuild when the subcommand installed nothing (usage error)', async () => {
    // `/mindmap patch` without a path never reaches the loader: rebuilding here
    // would invalidate the prompt cache for no change at all.
    const { context, rebuildProjectContext } = fakeContext(tmp, '/mindmap patch');

    await mindmapCommand.handler(context);

    expect(rebuildProjectContext).not.toHaveBeenCalled();
  });

  it('does NOT rebuild when the tree was already on the core and is unchanged', async () => {
    // The identity guard, not a dirty flag: `get` on an ALREADY-loaded tree reads
    // it, prints, and leaves the object alone.
    const mindmap = buildMindmap();
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    const { context, rebuildProjectContext, install } = fakeContext(tmp, '/mindmap get');
    install(mindmap);

    await mindmapCommand.handler(context);

    expect(rebuildProjectContext).not.toHaveBeenCalled();
  });
});

describe('/mindmap patch — the edit survives a compile', () => {
  /** A tree with ONE is_mycc node whose id has drifted from its title chain. */
  function driftedTree(): Mindmap {
    const mindmap = buildMindmap();
    mindmap.root.children.push({
      id: '/old-drifted-id', // compiled under an earlier safeNodeId
      title: 'Setup Guide',
      text: 'original text',
      summary: 'original summary',
      level: 1,
      children: [],
      links: [],
      is_mycc: true,
      is_patch: false
    });
    return mindmap;
  }

  it('writes a REPLAYABLE canonical path and marks the node is_patch', async () => {
    const mindmap = driftedTree();
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    const { context, install } = fakeContext(tmp, '/mindmap patch /setup-guide "patched text"');
    install(mindmap);

    await mindmapCommand.handler(context);

    const patches = readAllPatches(getPatchPath(tmp));
    expect(patches).toHaveLength(1);
    // The canonical path — NOT `node.id`, which replay cannot resolve: get_node
    // matches each segment against `safeNodeId(title)`.
    expect(patches[0].action).toBe('update');
    expect(patches[0].path).toBe('/setup-guide');
    // One layer of WRAPPING double quotes is notation, not content: the user types
    // `/mindmap patch /setup-guide "patched text"` and the quotes must not become
    // part of the node's text (they would leak into the log, `recall` and the
    // injected index). Single quotes are left alone (`'tis`, `rock 'n' roll`), and
    // `""text""` keeps one layer as the way to write a genuinely quoted text.
    expect(patches[0].text).toBe('patched text');
    // The live node carries the flag rebuildPatches keys on.
    const live = mindmap.root.children[0];
    expect(live.is_patch).toBe(true);
    expect(live.text).toBe('patched text');
  });

  it('re-emits the edit through rebuildPatches and replays it after a reload', async () => {
    const mindmap = driftedTree();
    save_mindmap(mindmap, get_default_mindmap_path(tmp));
    const { context, install } = fakeContext(tmp, '/mindmap patch /setup-guide "patched text"');
    install(mindmap);

    await mindmapCommand.handler(context);

    // The compile-equivalent: install happens through a FULL load of the file,
    // which re-stamps `is_mycc = true, is_patch = false` on every node — so the
    // patched node's `is_patch` is lost exactly as a restart would lose it. What
    // must survive is the PATCH LOG: replay it onto that freshly loaded tree the
    // way `/mindmap compile` does, then re-derive the log from the merged result.
    const base = load_mindmap(get_default_mindmap_path(tmp));
    const merged = loadMindmapWithPatches(get_default_mindmap_path(tmp), tmp, consoleMindmapLog);
    expect(merged.root.children[0].text).toBe('patched text');

    const rebuilt = rebuildPatches(merged.root, base.root, base.hash);
    writePatches(rebuilt, getPatchPath(tmp));
    const update = rebuilt.find((a) => a.action === 'update' && a.path === '/setup-guide');
    expect(update).toBeDefined();
    expect(update?.text).toBe('patched text');
    // …and the rewritten log still replays onto the compiled tree.
    const reloaded = loadMindmapWithPatches(get_default_mindmap_path(tmp), tmp, consoleMindmapLog);
    expect(reloaded.root.children[0].text).toBe('patched text');
  });
});

/**
 * The `/mindmap compile` patch rebuild is CONDITIONAL, and both branches matter:
 * with a merged tree loaded the rebuild carries patch-added knowledge across the
 * recompile, and with none loaded it must skip BOTH the rebuild and the write —
 * `writePatches([])` truncates the file, so an unconditional write would erase a
 * surviving log in exactly the case where the compile is the user's recovery step.
 */
describe('/mindmap compile — the rebuild is conditional', () => {
  function loadedTree(): Mindmap {
    const mindmap = buildMindmap();
    mindmap.root.children.push({
      id: '/added',
      title: 'Added',
      text: 'patch-added knowledge',
      summary: '',
      level: 1,
      children: [],
      links: [],
      is_mycc: false,
      is_patch: true
    });
    // A node the fresh compile ALSO contains: `rebuildPatches` emits nothing for a pure
    // MYCC.md node (`patch-jsonl.ts:297`), so the merged tree holds 2 children while the
    // rebuilt log holds 1 line. Without it every count in the fixture reads 1, and an
    // assertion on the emitted total could not tell `cleanPatches` from the merged tree's
    // own children.
    mindmap.root.children.push({
      id: '/kept',
      title: 'Kept',
      text: 'present in the source too',
      summary: '',
      level: 1,
      children: [],
      links: [],
      is_mycc: true,
      is_patch: false
    });
    return mindmap;
  }

  /**
   * One patch-added node and nothing else: the fixture every case below shares, whose counts
   * (1 merged child, 1 emitted line) stay exact because `rebuildPatches` emits exactly one
   * `add` for it.
   */
  function loadedTreeOnly(): Mindmap {
    const mindmap = buildMindmap();
    mindmap.root.children.push({
      id: '/added',
      title: 'Added',
      text: 'patch-added knowledge',
      summary: '',
      level: 1,
      children: [],
      links: [],
      is_mycc: false,
      is_patch: true
    });
    return mindmap;
  }

  it('carries the LOADED merged tree through a compile instead of dropping the log', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const { context, install } = fakeContext(tmp, '/mindmap compile');
    install(loadedTreeOnly()); // what startup installed on the core

    await mindmapCommand.handler(context);

    // The rebuild must carry the LOADED tree (which holds the patch-added node),
    // not the freshly compiled one: the compiled tree carries no `is_mycc`, so
    // feeding it as the "merged" side emits `add / Root` instead of `add / Added`.
    const log = readAllPatches(getPatchPath(tmp));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'add', path: '/', title: 'Added' });
  });

  it('does NOT wipe a surviving patch log when no tree is loaded', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    // mindmap.json absent (core null) but the log still on disk — e.g. after a
    // corrupt compile: `loadProjectMindmap` swallows the throw and installs nothing.
    writePatches(
      [
        {
          action: 'add',
          path: '/',
          title: 'Kept',
          text: 'x',
          timestamp: '',
          reason: 'r',
          mindmap_hash: 'H'
        }
      ],
      getPatchPath(tmp)
    );
    const { context } = fakeContext(tmp, '/mindmap compile');

    await mindmapCommand.handler(context);

    // The compile must have actually run and installed its tree, or "log untouched"
    // is indistinguishable from "nothing happened" — the handler swallows throws.
    expect(context.ctx.core.getMindmap()).not.toBeNull();
    expect(readAllPatches(getPatchPath(tmp))).toHaveLength(1);
  });

  it('does NOT wipe a surviving patch log when the output is not the default file', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    writePatches(
      [
        {
          action: 'add',
          path: '/',
          title: 'Kept',
          text: 'x',
          timestamp: '',
          reason: 'r',
          mindmap_hash: 'H'
        }
      ],
      getPatchPath(tmp)
    );
    const { context, install } = fakeContext(tmp, '/mindmap compile MYCC.md other.json');
    install(loadedTree());

    await mindmapCommand.handler(context);

    // One project has ONE log, stamped with the hash of the tree it was rebuilt
    // against. Rebuilding it from `other.json` would gate-drop every `[P]` line
    // at the next startup, so the log must survive this compile byte-identical —
    // `mindmap_hash` above all, since a log carrying `other.json`'s hash still
    // replays fine here and only fails at the next startup.
    expect(context.ctx.core.getMindmap()).not.toBeNull();
    const log = readAllPatches(getPatchPath(tmp));
    expect(log).toHaveLength(1);
    expect(log[0].title).toBe('Kept');
    expect(log[0].mindmap_hash).toBe('H');
  });

  it('still rebuilds when the output is spelled as the equivalent default path', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const { context, install } = fakeContext(tmp, '/mindmap compile MYCC.md ./.mycc/mindmap.json');
    install(loadedTreeOnly());

    await mindmapCommand.handler(context);

    // The guard compares PATHS, not argv tokens: `./.mycc/mindmap.json` names the
    // same file as the default, so skipping the rebuild here would leave the log
    // stale for a compile that really did overwrite the tree.
    const log = readAllPatches(getPatchPath(tmp));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'add', path: '/', title: 'Added' });
  });

  it('says WHY the rebuild was skipped instead of printing a zero count', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const { context } = fakeContext(tmp, '/mindmap compile');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await mindmapCommand.handler(context);
      const output = log.mock.calls.map((call) => String(call[0])).join('\n');
      expect(output).toContain('patch rebuild skipped');
      expect(output).not.toContain('0 patches rebuilt');
    } finally {
      log.mockRestore();
    }
  });

  it('prints the POSITIVE rebuild count on the compile path, not only the skip message', async () => {
    // The fresh compile contains `## kept`, so `rebuildPatches` emits `add / Added` (the
    // patch node) plus nothing for `kept`… except that this fixture's MYCC.md is a NEW
    // file whose hash differs, so `kept` is a pure MYCC.md node that DOES resolve: 2 merged
    // children, 2 emitted lines (`Added`, `Kept`). One is the patch node, one the surviving
    // source node — either way the merged count and the emitted count are both 2, so this
    // case pins the POSITIVE branch's presence.
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n\n## Kept\n\nkept\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const { context, install } = fakeContext(tmp, '/mindmap compile');
    install(loadedTree());
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await mindmapCommand.handler(context);
      const output = log.mock.calls.map((call) => String(call[0])).join('\n');
      // The skip side is pinned by the case above; this asserts the other half of the same
      // ternary really prints a COUNT (not `0 patches rebuilt`, which the skip case forbids).
      expect(output).toContain('2 patches rebuilt');
      expect(output).not.toContain('patch rebuild skipped');
    } finally {
      log.mockRestore();
    }
  });

  it('still rebuilds when the source is spelled as the equivalent path to the same document', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    const { context, install } = fakeContext(tmp, '/mindmap compile ./MYCC.md');
    install(loadedTreeOnly());

    await mindmapCommand.handler(context);

    // `source_file` holds the caller's verbatim token, so `./MYCC.md` reaches the guard
    // as a different string than the `MYCC.md` this tree was compiled from. Both name
    // one document, so the rebuild must run — a refusal here would leave the log stamped
    // with the previous hash for the next startup to gate away.
    const log = readAllPatches(getPatchPath(tmp));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'add', path: '/', title: 'Added' });
  });

  it('does NOT rebuild from a merged tree of a DIFFERENT document', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    // The DEFAULT output: the path conjunct of `rebuilding` is TRUE, so provenance is the
    // only guard that can stop the rebuild. With a custom output the case would pass even
    // if `sameDocument` were short-circuited to `true`, because that conjunct is already
    // false — the message would still name all three causes.
    const { context, install } = fakeContext(tmp, '/mindmap compile');
    const other = loadedTree();
    other.source_file = 'PLAN.md';
    install(other);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await mindmapCommand.handler(context);

      // A custom-output compile installs ITS document's tree on the core. Folding that
      // tree into this project's log would make PLAN.md's nodes permanent `[P]` memory
      // of MYCC.md — hash cannot object, since a plain recompile changes it by construction.
      // Short-circuited, this becomes ['/ Added'].
      expect(readAllPatches(getPatchPath(tmp))).toHaveLength(0);
      // The compile must have actually RUN, or "no lines" is indistinguishable from a
      // swallowed throw — the handler catches and prints.
      expect(context.ctx.core.getMindmap()).not.toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it('refuses to rebuild with no tree loaded instead of throwing out of the handler', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    // The BARE spelling — the exact input that the pre-R35 dispatch regex (`\w+`) could
    // not reach: it parsed as sub=`rebuild`, so this handler never ran and this early
    // return had no falsifier.
    const { context } = fakeContext(tmp, '/mindmap rebuild-patches');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await mindmapCommand.handler(context);
      const output = log.mock.calls.map((call) => String(call[0])).join('\n');
      // Without this early return, `mindmap.root` below throws out of the slash command:
      // the dispatch opens a `try` with a `finally` and NO `catch`.
      expect(output).toContain('No mindmap loaded');
    } finally {
      log.mockRestore();
    }
  });

  it('refuses to rebuild with no default mindmap.json instead of throwing out of the handler', async () => {
    // A core tree but NO default file — the state a custom-output compile leaves behind.
    const { context, install } = fakeContext(tmp, '/mindmap rebuild-patches now');
    install(buildMindmap());
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await mindmapCommand.handler(context);
      const output = log.mock.calls.map((call) => String(call[0])).join('\n');
      // `load_mindmap` on an absent path throws, and nothing here catches it.
      expect(output).toContain('No mindmap.json found');
    } finally {
      log.mockRestore();
    }
  });

  it('refuses to rebuild the shared log from a tree that is not the default file', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n');
    // The default file still holds the OLD tree (hash 'H'), while the core carries what
    // a custom-output compile installed. Rebuilding would stamp that other document's
    // nodes with the default hash and truncate every genuine line on the way.
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    writePatches(
      [
        {
          action: 'add',
          path: '/',
          title: 'Kept',
          text: 'x',
          timestamp: '',
          reason: 'r',
          mindmap_hash: 'H'
        }
      ],
      getPatchPath(tmp)
    );
    const { context, install } = fakeContext(tmp, '/mindmap rebuild-patches');
    // ONE patch-added child, so a rebuild that wrongly ran emits a line of its own —
    // `add /added`, hash 'H', its own title. Length and hash alone cannot tell that
    // from the seeded line, so the TITLE is what the case must assert.
    const custom = loadedTree();
    custom.hash = 'OTHER';
    install(custom);

    await mindmapCommand.handler(context);

    const log = readAllPatches(getPatchPath(tmp));
    expect(log).toHaveLength(1);
    expect(log[0].mindmap_hash).toBe('H');
    // A rebuild that wrongly ran would have replaced the seeded line with `add /added`:
    // same length, same hash ('H' is the rebuild's own hash argument), different title.
    expect(log[0].title).toBe('Kept');
  });

  it('writes the rebuilt log when the tree and the default file DO agree', async () => {
    fs.writeFileSync(path.join(tmp, 'MYCC.md'), '# Root\n\nbody\n\n## Kept\n\nkept\n');
    save_mindmap(buildMindmap(), get_default_mindmap_path(tmp));
    // Same hash on both sides, and the core tree carries `kept`, a node this MYCC.md really
    // contains — the SUCCESS path of this handler, which every refusal case above returns
    // before. Swapping `rebuildPatches`'s two arguments, or dropping the `writePatches` call,
    // leaves all three refusals green.
    const { context, install } = fakeContext(tmp, '/mindmap rebuild-patches');
    install(loadedTree());
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await mindmapCommand.handler(context);

      // `beforeCount` is read BEFORE the overwrite, so the summary carries the emitted count.
      const output = log.mock.calls.map((call) => String(call[0])).join('\n');
      expect(output).toContain('Rebuilt patches: 0 →');
      expect(output).not.toContain('does not match');
      const rebuilt = readAllPatches(getPatchPath(tmp));
      expect(rebuilt.length).toBeGreaterThan(0);
      expect(rebuilt.map((line) => line.title)).toContain('Added');
    } finally {
      log.mockRestore();
    }
  });
});
