/**
 * index.test.ts
 *
 * Contract tests for the project-context populators under src/loop/populators/,
 * imported through that directory's barrel (index.ts) — the specifier every
 * registration site uses.
 *
 * The buildPlatformCalendarMessages cases pin the ## Platform / ## Calendar
 * contract: those two sections used to be inlined into the system prompt
 * (prompts/common.ts buildCommonSections and the lead.ts plan-mode base prompt)
 * and rebuilt on every LLM call, so the volatile content (date, PIDs)
 * invalidated the prompt-cache prefix every turn. They now live in a
 * projectContext populator registered at startup and rebuilt only at
 * compact/clear boundaries, keeping the system prompt byte-stable — and the
 * info still reaches the LLM in full via projectContext.
 */

import { describe, it, expect } from 'vite-plus/test';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  buildPlatformCalendarMessages,
  buildNodeModulesReminderMessages,
  buildWikiDomainsMessages,
  buildCollaborationMessages,
  buildSkillJargonMessages,
  buildProjectDocMessages,
  buildMindmapIndexMessages,
  MAX_INDEX_NODES,
  MAX_INDEX_DEPTH,
  MAX_TITLE_CHARS,
  MAX_ID_CHARS,
  resolveProjectDoc
} from '../../../loop/populators/index.js';
import type { Mindmap, Node } from '../../../mindmap/types.js';

describe('buildPlatformCalendarMessages', () => {
  it('returns a user + assistant message pair', () => {
    const messages = buildPlatformCalendarMessages();
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('assistant');
  });

  it('emits the ## Platform section in the user content', () => {
    const [user] = buildPlatformCalendarMessages();
    expect(user.content).toContain('## Platform');
    expect(user.content).toContain('Platform:');
    expect(user.content).toContain('Shell:');
    expect(user.content).toContain('### Shell Commands');
    expect(user.content).toContain('### Escaping');
    expect(user.content).toContain('### Process PIDs');
  });

  it('emits the ## Calendar section with the current date in the user content', () => {
    const [user] = buildPlatformCalendarMessages();
    const today = new Date().toISOString().split('T')[0];
    expect(user.content).toContain('## Calendar');
    expect(user.content).toContain(`Current date: ${today}`);
  });

  it('keeps the Platform section before the Calendar section (matches old inline order)', () => {
    const [user] = buildPlatformCalendarMessages();
    const platformIdx = user.content.indexOf('## Platform');
    const calendarIdx = user.content.indexOf('## Calendar');
    expect(platformIdx).toBeGreaterThanOrEqual(0);
    expect(calendarIdx).toBeGreaterThan(platformIdx);
  });
});

describe('buildNodeModulesReminderMessages', () => {
  // Helper: run a callback with cwd set to a temp dir, restoring cwd after.
  function withTempCwd<T>(fn: () => T): T {
    const originalCwd = process.cwd();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycc-populator-test-'));
    process.chdir(tmpDir);
    try {
      return fn();
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('returns an empty array when node_modules does not exist', () => {
    withTempCwd(() => {
      const messages = buildNodeModulesReminderMessages();
      expect(messages).toEqual([]);
    });
  });

  it('returns a user + assistant pair when node_modules exists', () => {
    withTempCwd(() => {
      fs.mkdirSync(path.join(process.cwd(), 'node_modules'));
      const messages = buildNodeModulesReminderMessages();
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe('user');
      expect(messages[1].role).toBe('assistant');
    });
  });

  it('emits the node_modules exclusion reminder in the user content', () => {
    withTempCwd(() => {
      fs.mkdirSync(path.join(process.cwd(), 'node_modules'));
      const [user] = buildNodeModulesReminderMessages();
      expect(user.content).toContain('node_modules');
      expect(user.content).toContain('exclude');
      // Cross-platform guidance for both Unix and PowerShell should be present.
      expect(user.content).toContain('--exclude-dir=node_modules');
      expect(user.content).toContain('notmatch');
    });
  });

  it('names the bash search alternatives with an explicit node_modules exclusion', () => {
    withTempCwd(() => {
      fs.mkdirSync(path.join(process.cwd(), 'node_modules'));
      const [user] = buildNodeModulesReminderMessages();
      expect(user.content).toContain('no dedicated search tool');
      expect(user.content).toContain('!**/node_modules/**');
      expect(user.content).not.toContain('the grep tool already auto-excludes');
    });
  });
});

describe('buildWikiDomainsMessages', () => {
  it('returns an empty array when there are no domains', () => {
    const messages = buildWikiDomainsMessages([]);
    expect(messages).toEqual([]);
  });

  it('returns a user + assistant pair listing every domain name and description', () => {
    const messages = buildWikiDomainsMessages([
      { domain_name: 'pitfall', description: 'known traps and how to avoid them' },
      { domain_name: 'routine', description: 'repeatable procedures' }
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('assistant');

    const [user] = messages;
    expect(user.content).toContain('[System - Wiki Domains]');
    expect(user.content).toContain('pitfall');
    expect(user.content).toContain('known traps and how to avoid them');
    expect(user.content).toContain('routine');
    expect(user.content).toContain('repeatable procedures');
  });

  it('emits no trailing colon for a domain with an empty description', () => {
    const [user] = buildWikiDomainsMessages([
      { domain_name: 'bare', description: '' },
      { domain_name: 'described', description: 'has a description' }
    ]);
    expect(user.content).toContain('- bare\n');
    expect(user.content).not.toContain('- bare:');
    expect(user.content).toContain('- described: has a description');
  });
});

describe('buildProjectDocMessages', () => {
  // Run a callback with cwd set to a scratch temp dir (restored afterwards).
  function inTempDir<T>(fn: (dir: string) => T): T {
    const originalCwd = process.cwd();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycc-doc-populator-test-'));
    process.chdir(tmpDir);
    try {
      return fn(tmpDir);
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('returns an empty array when the doc is absent', () => {
    inTempDir(() => {
      expect(buildProjectDocMessages({ fileName: 'AGENTS.md' })).toEqual([]);
    });
  });

  it('resolves AGENTS.md, the STANDARD spelling', () => {
    inTempDir((dir) => {
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Rulebook\n\n## Output Behavior\nbe brief\n');
      const resolved = resolveProjectDoc(dir, 'AGENTS.md');
      expect(resolved).toEqual({ path: path.join(dir, 'AGENTS.md'), legacy: false });
    });
  });

  it('reads AGENT.md as a DEPRECATED FALLBACK with a warning', () => {
    inTempDir((dir) => {
      fs.writeFileSync(path.join(dir, 'AGENT.md'), '# Rulebook\n\n## Output Behavior\nbe brief\n');
      const briefs: [string, string, string][] = [];
      const [user] = buildProjectDocMessages({
        fileName: 'AGENTS.md',
        log: { brief: (level, tool, message) => briefs.push([level, tool, message]) }
      });
      // It still loads — a project on the old spelling is not broken…
      expect(user.content).toContain('[Project Context - AGENT.md from project root, FYI]');
      // …but it is never silent: the reader is told to rename it.
      expect(briefs).toHaveLength(1);
      expect(briefs[0][0]).toBe('warn');
      expect(briefs[0][2]).toContain('DEPRECATED');
    });
  });

  it('prefers the STANDARD name when BOTH spellings exist, and ignores the legacy one', () => {
    inTempDir((dir) => {
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Standard\n');
      fs.writeFileSync(path.join(dir, 'AGENT.md'), '# Legacy\n');
      const [user] = buildProjectDocMessages({
        fileName: 'AGENTS.md',
        log: { brief: () => expect.unreachable('no warning expected') }
      });
      expect(user.content).toContain('[Project Context - AGENTS.md from project root, FYI]');
      expect(user.content).toContain('# Standard');
      expect(user.content).not.toContain('# Legacy');
    });
  });

  it('emits NO warning when the standard file is the only one', () => {
    inTempDir((dir) => {
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Standard\n');
      const briefs: unknown[] = [];
      buildProjectDocMessages({ fileName: 'AGENTS.md', log: { brief: (...a) => briefs.push(a) } });
      expect(briefs).toEqual([]);
    });
  });

  it('resolves case-insensitively (agents.md request → the AGENTS.md file)', () => {
    inTempDir((dir) => {
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Rulebook\n');
      expect(resolveProjectDoc(dir, 'agents.md')).toEqual({ path: path.join(dir, 'agents.md'), legacy: false });
    });
  });

  it('returns null when no spelling of the doc exists', () => {
    inTempDir((dir) => {
      expect(resolveProjectDoc(dir, 'AGENTS.md')).toBeNull();
    });
  });

  it('labels the injected context with the RESOLVED file name, not the requested one', () => {
    inTempDir((dir) => {
      fs.writeFileSync(path.join(dir, 'Agent.md'), '# Rulebook\n');
      const [user] = buildProjectDocMessages({ fileName: 'AGENTS.md', log: { brief: () => {} } });
      expect(user.content).toContain('Agent.md');
    });
  });
});

describe('buildCollaborationMessages', () => {
  it('returns a user + assistant message pair', () => {
    const messages = buildCollaborationMessages();
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('assistant');
  });

  it('names all four collaboration mechanisms in the user content', () => {
    const [user] = buildCollaborationMessages();
    expect(user.content).toContain('Teammate');
    expect(user.content).toContain('Peer');
    expect(user.content).toContain('Remote');
    expect(user.content).toContain('Compose');
  });

  it('references the governing skill for each mechanism', () => {
    const [user] = buildCollaborationMessages();
    expect(user.content).toContain('coordination');
    expect(user.content).toContain('mediator');
    expect(user.content).toContain('mycc-compose');
  });

  it('identifies teammate spawn and peer/remote/compose tools', () => {
    const [user] = buildCollaborationMessages();
    expect(user.content).toContain('tm_create');
    expect(user.content).toContain('peer_connect');
    expect(user.content).toContain('peer_list');
    expect(user.content).toContain('mail_to');
  });

  it('is byte-stable across invocations (no dynamic content)', () => {
    expect(buildCollaborationMessages()).toEqual(buildCollaborationMessages());
  });
});

describe('buildSkillJargonMessages', () => {
  const jargons = ['backlog*', 'crossroad*', 'letterbox*'];

  it('returns no messages when no skill declares a jargon', () => {
    expect(buildSkillJargonMessages([])).toEqual([]);
  });

  it('returns exactly one user + one assistant message', () => {
    const messages = buildSkillJargonMessages(jargons);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('assistant');
  });

  it('labels the block and prints each jargon verbatim', () => {
    const [user] = buildSkillJargonMessages(jargons);
    expect(user.content).toContain('[System - Skill Jargon]');
    for (const j of jargons) expect(user.content).toContain(j);
  });

  it('carries the instruction to relate each jargon to a skill definition', () => {
    const [user] = buildSkillJargonMessages(jargons);
    expect(user.content).toContain('relate its meaning with a skill definition');
    expect(buildSkillJargonMessages(jargons)[1].content).toContain('search the skills');
  });

  it('names no owning skill', () => {
    const [user] = buildSkillJargonMessages(jargons);
    expect(user.content).not.toContain('SKILL.md');
  });

  it('does not truncate a long list (100 entries → 100 bullets)', () => {
    const many = Array.from({ length: 100 }, (_, i) => `word${i}*`);
    const [user] = buildSkillJargonMessages(many);
    for (const j of many) expect(user.content).toContain(`- ${j}`);
  });

  it('is byte-stable across invocations (no dynamic content)', () => {
    expect(buildSkillJargonMessages(jargons)).toEqual(buildSkillJargonMessages(jargons));
  });
});

describe('buildMindmapIndexMessages', () => {
  const node = (over: Partial<Node> & { id: string; title: string }): Node => ({
    text: '',
    summary: '',
    level: 1,
    children: [],
    links: [],
    is_mycc: true,
    ...over
  });

  const tree = (children: Node[]): Mindmap => ({
    dir: '/tmp/mindmap',
    source_file: 'MYCC.md',
    hash: 'h',
    compiled_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    root: node({ id: '/', title: 'root', level: 0, children })
  });

  it('returns [] when there is no mindmap', () => {
    expect(buildMindmapIndexMessages(null)).toEqual([]);
  });

  it('returns [] when the root has no children', () => {
    expect(buildMindmapIndexMessages(tree([]))).toEqual([]);
  });

  it('renders the first three levels as an ID tree — no titles, no [M]/[P] marker', () => {
    const messages = buildMindmapIndexMessages(
      tree([node({ id: '/alpha', title: 'Alpha' }), node({ id: '/beta', title: 'Beta', is_mycc: false })])
    );
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('assistant');
    const content = messages[0].content ?? '';
    expect(content).toContain('[System - Mindmap: your permanent memory for this project]');
    expect(content).toContain('2 node(s) of the first 3 levels');
    expect(content).toContain('\n/alpha\n/beta\n');
    // A line is an address, not a label: the title (and any provenance marker)
    // would have to be normalized again before it became a callable path.
    expect(content).not.toContain('Alpha\n');
    expect(content).not.toContain('[M]');
    expect(content).not.toContain('[P]');
    // Tree form, not a markdown list: level 1 starts at column 0, never a bullet.
    expect(content).not.toMatch(/^- /m);
  });

  it('REPEATS NO PATH SEGMENT PER LINE — a child line adds only its own segment', () => {
    // The cost of the preview is the reason this format exists: a per-line full
    // path repeats every ancestor segment on every descendant line, so a depth-3
    // entry pays its ancestors three times over.
    const [user] = buildMindmapIndexMessages(
      tree([
        node({
          id: '/alpha',
          title: 'Alpha',
          children: [node({ id: '/alpha/deep', title: 'Deep', children: [node({ id: '/alpha/deep/deeper', title: 'Deeper' })] })]
        })
      ])
    );
    const content = user.content ?? '';
    // Each id is spelled out at level 1, then extended one segment at a time.
    expect(content).toContain('\n/alpha\n  /deep\n    /deeper\n');
    // The join rule is stated once, with a worked example taken from the tree.
    expect(content).toContain('Read a line as one more segment of the path above it');
    expect(content).toContain('recall(path="/alpha")');
    expect(content).toContain('recall(path="/alpha<that line>")');
  });

  it('never leaks node summaries or text — and keeps level-2/3 titles, dropping level 4', () => {
    const messages = buildMindmapIndexMessages(
      tree([
        node({
          id: '/alpha',
          title: 'Alpha',
          summary: 'SENTINEL_SUMMARY',
          text: 'SENTINEL_TEXT',
          children: [
            node({
              id: '/alpha/deep',
              title: 'Deep',
              summary: 'SENTINEL_CHILD_SUMMARY',
              children: [
                node({
                  id: '/alpha/deep/deeper',
                  title: 'Deeper',
                  children: [node({ id: '/alpha/deep/deeper/deepest', title: 'Deepest' })]
                })
              ]
            })
          ]
        })
      ])
    );
    const all = messages.map((m) => m.content ?? '').join('\n');
    // Content never crosses the boundary, at ANY level.
    expect(all).not.toContain('SENTINEL_SUMMARY');
    expect(all).not.toContain('SENTINEL_TEXT');
    expect(all).not.toContain('SENTINEL_CHILD_SUMMARY');
    // Level 1, 2 and 3 are previewed, each one indented under its parent.
    expect(all).toContain('\n/alpha\n');
    expect(all).toContain('\n  /deep\n');
    expect(all).toContain('\n    /deeper\n');
    // Level 4 is past the preview depth: only its existence is counted, and the
    // count is a DEPTH count (deeper, not unlisted) because the route out is
    // "recall a node you can see".
    expect(all).not.toContain('Deepest');
    expect(all).toContain(`plus 1 deeper node(s) below level ${MAX_INDEX_DEPTH}`);
    expect(all).not.toContain('not listed at all');
  });

  it('caps the number of listed nodes and reports the remainder', () => {
    const many = Array.from({ length: MAX_INDEX_NODES + 5 }, (_, i) => node({ id: `/n${i}`, title: `N${i}` }));
    const [user] = buildMindmapIndexMessages(tree(many));
    const content = user.content ?? '';
    expect(content).toContain(`5 node(s) not listed at all (the preview is capped at ${MAX_INDEX_NODES} line(s))`);
    expect(content).not.toContain(`\n/n${MAX_INDEX_NODES}\n`);
    expect(content).toContain('call recall(path="/") to list every top-level node');
  });

  it('states the before-work duty next to the index, with the axis\u2019s scope', () => {
    const [user] = buildMindmapIndexMessages(tree([node({ id: '/alpha', title: 'Alpha' })]));
    const content = user.content ?? '';
    // The duty must be SCOPED exactly like the system prompt's knowledge axis:
    // one umbrella clause, no enumeration of its own, so the two can never
    // contradict each other about which questions the memory answers.
    expect(content).toContain('Before anything that touches this project, search this memory first');
    expect(content).toContain('search this memory first');
  });

  it('keeps the maintenance mechanism out of the agent-visible text', () => {
    // The memory is refreshed by a fork the main loop must not know about: no
    // patch file, no fork, no maintainer, no "rebuilt from" wording may reach
    // the context. The read half IS allowed — it says the memory is refreshed
    // by background tasks, out of the agent's hands (it IS rewritten in the
    // live context when a patch lands, so "outside your context" would be
    // false).
    const messages = buildMindmapIndexMessages(tree([node({ id: '/alpha', title: 'Alpha' })]));
    const all = messages.map((m) => m.content ?? '').join('\n');
    expect(all).toContain('refreshed by background tasks');
    expect(all).not.toMatch(/jsonl|\bpatch\b|mindmap_patch|appendPatch|\bfork\b|rebuilt from|maintainer|MINDMAP MEMORY/i);
  });

  it('DROPS an over-long id and counts it in the remainder, never clips it', () => {
    // A clipped path (`recall(path="/abc…")`) resolves to nothing: the entry
    // would look navigable and fail at the call. The id must roll into the
    // remainder count instead.
    const longId = `/${'a'.repeat(MAX_ID_CHARS + 5)}`;
    const [user] = buildMindmapIndexMessages(tree([node({ id: longId, title: 'Too long' }), node({ id: '/ok', title: 'Ok' })]));
    const content = user.content ?? '';
    expect(content).not.toContain('a'.repeat(10));
    expect(content).not.toContain('Too long');
    expect(content).toContain('\n/ok\n');
    expect(content).toContain('1 node(s) of the first 3 levels');
    expect(content).toContain('1 node(s) not listed at all — call recall(path="/") to list every top-level node');
  });

  it('prints ONLY the id — a long title is not part of the preview at all', () => {
    // Titles are no longer rendered (an id is the address recall accepts), so
    // MAX_TITLE_CHARS cannot be reached from here; it stays exported because
    // the maintainer clips its own title anchors with it.
    const longTitle = 'T'.repeat(MAX_TITLE_CHARS + 20);
    const [user] = buildMindmapIndexMessages(tree([node({ id: '/long', title: longTitle })]));
    expect(user.content).toContain('\n/long\n');
    expect(user.content).not.toContain(longTitle);
  });

  it('DEDUPES a colliding sibling id before slicing, and still accounts for every child', () => {
    // Two siblings carrying the SAME id. Rendering both would print one title
    // twice, and only the first resolves — the second line is a dead end the
    // memory itself advertised. The duplicate leaves the LINES but stays in the
    // remainder count, so `shown + hidden` still accounts for every node.
    const [user] = buildMindmapIndexMessages(
      tree([
        node({ id: '/setup', title: 'Setup' }),
        node({ id: '/setup', title: 'SETUP' }),
        node({ id: `/${'x'.repeat(MAX_ID_CHARS + 1)}`, title: 'Too long' }),
        node({ id: '/ok', title: 'Ok' })
      ])
    );
    const content = user.content ?? '';
    expect(content.match(/\n\/setup\n/g)).toHaveLength(1);
    expect(content).not.toContain('SETUP');
    expect(content).toContain('2 node(s) of the first 3 levels');
    // The too-long id and the duplicate still sit behind the headline: the
    // preview cannot print two lines for the same id while claiming to show
    // every entry it could open.
    expect(content).not.toContain('Too long');
    expect(content).toContain('2 node(s) not listed at all — call recall(path="/") to list every top-level node');
  });
});
