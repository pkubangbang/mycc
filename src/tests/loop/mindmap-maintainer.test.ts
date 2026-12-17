/**
 * mindmap-maintainer.test.ts — Lock in the subconscious maintainer's contract.
 *
 * The maintainer is the ONLY writer of the project's permanent memory, and it
 * runs where no one is watching (a fork launched by a title-anchor archive).
 * Every test here binds the REAL module: `generateTreeOutline` and
 * `parsePatchResponse` are pure, so the prompt's ground truth (the outline the
 * model sees) and the two validation gates (structural + resolvable path) are
 * exercised exactly as production runs them.
 */

import { describe, it, expect } from 'vite-plus/test';
import { generateTreeOutline, parsePatchResponse, buildPatchPrompt } from '../../loop/mindmap-maintainer.js';
import { safeNodeId } from '../../utils/sanitize.js';
import type { Mindmap, Node } from '../../mindmap/types.js';

// ── Fixtures ───────────────────────────────────────────────────────────────

/**
 * A node whose id is built the way the COMPILER builds one (`safeNodeId` of
 * each ancestor title), so the fixture is addressable by the same paths
 * `get_node` resolves — a hand-written id would let the outline and the
 * validator silently disagree.
 */
function node(title: string, parentPath: string, level: number, is_mycc: boolean, children: Node[] = []): Node {
  const id = `${parentPath === '/' ? '' : parentPath}/${safeNodeId(title)}`;
  return { id, title, text: `${title} body`, summary: '', level, children, links: [], is_mycc };
}

function makeMindmap(hash = 'h1'): Mindmap {
  const loading = node('Skill Loading', '/skill', 2, true);
  const skill = node('Skill', '/', 1, true, [loading]);
  const decision = node('Decision', '/', 1, false);
  const root: Node = {
    id: '/',
    title: 'Root',
    text: 'root',
    summary: '',
    level: 0,
    children: [skill, decision],
    links: []
  };
  return { dir: '/tmp', source_file: 'MYCC.md', hash, compiled_at: '', updated_at: '', root };
}

// ── Outline ────────────────────────────────────────────────────────────────

describe('generateTreeOutline', () => {
  it('marks provenance with [M]/[P] and includes titles so ADD does not duplicate', () => {
    const outline = generateTreeOutline(makeMindmap().root);
    expect(outline).toContain('[M] /skill — Skill');
    expect(outline).toContain('  [M] /skill/skill-loading — Skill Loading');
    expect(outline).toContain('[P] /decision — Decision');
  });

  it('never includes node bodies — only paths and titles', () => {
    const outline = generateTreeOutline(makeMindmap().root);
    expect(outline).not.toContain('body');
  });

  it('clips a long title at 72 characters with an ellipsis, and keeps a 72-char title intact', () => {
    // The outline is prompt text: an unbounded title would let one heading spend
    // the whole evidence budget. 71 chars + "…" is the widest printed title.
    const exact = node('B'.repeat(72), '/', 1, true);
    const long = node('A'.repeat(300), '/', 1, true);
    const root: Node = { id: '/', title: 'Root', text: 'root', summary: '', level: 0, children: [long, exact], links: [] };
    const lines = generateTreeOutline(root).split('\n');

    const longLine = lines.find((l) => l.includes('A'.repeat(10)))!;
    expect(longLine).toContain('…');
    expect(longLine).toContain('A'.repeat(71));
    expect(longLine).not.toContain('A'.repeat(72));

    const exactLine = lines.find((l) => l.includes('B'.repeat(10)))!;
    expect(exactLine).toContain('B'.repeat(72));
    expect(exactLine).not.toContain('…');
  });

  it('derives paths from the ancestry, never from the stored node id', () => {
    // outline: the model would be handed a path get_node cannot resolve, and
    // every answer would be rejected.
    const drifted: Node = { id: '/stale/garbage', title: 'Skill Loading', text: '', summary: '', level: 2, children: [], links: [], is_mycc: true };
    const skill: Node = { id: '/skill', title: 'Skill', text: '', summary: '', level: 1, children: [drifted], links: [], is_mycc: true };
    const root: Node = { id: '/', title: 'Root', text: '', summary: '', level: 0, children: [skill], links: [] };
    const outline = generateTreeOutline(root);

    expect(outline).toContain('/skill/skill-loading');
    expect(outline).not.toContain('/stale/garbage');
    // And the derived path is the one the validator accepts.
    const mindmap: Mindmap = { dir: '/', source_file: 'MYCC.md', hash: 'h', compiled_at: '', updated_at: '', root };
    expect(parsePatchResponse('{"action":"update","path":"/skill/skill-loading","text":"x"}', mindmap).error).toBeUndefined();
    expect(parsePatchResponse('{"action":"update","path":"/stale/garbage","text":"x"}', mindmap).error).toContain('no node exists');
  });

  it('prints BOTH same-base siblings, and the validator resolves each one', () => {
    // The outline composes paths with `siblingSegments`, so two titles that normalize
    // alike get `/setup` and `/setup-2`. Composed from the title alone instead, one
    // path would be printed twice: the model would rewrite the first sibling forever
    // while the second could never be named.
    const a = node('Setup', '/', 1, true);
    const b = node('SETUP', '/', 1, true);
    const root: Node = { id: '/', title: 'Root', text: 'root', summary: '', level: 0, children: [a, b], links: [] };
    const outline = generateTreeOutline(root);
    expect(outline).toContain('/setup —');
    expect(outline).toContain('/setup-2 —');
    const mindmap: Mindmap = { dir: '/', source_file: 'MYCC.md', hash: 'h', compiled_at: '', updated_at: '', root };
    expect(parsePatchResponse('{"action":"update","path":"/setup-2","text":"x"}', mindmap).error).toBeUndefined();
  });

  it('announces omitted deeper nodes when the tree is large', () => {
    // > OUTLINE_FULL_MAX_NODES (200) nodes: the outline is capped at level 3,
    // so the level-4 leaves must be reported as omitted, never silently lost.
    const leaves: Node[] = [];
    for (let i = 0; i < 4; i++) leaves.push(node(`leaf ${i}`, '/big/mid', 4, true));
    const mid = node('Mid', '/big', 3, true, leaves);
    const big = node('Big', '/', 1, true, [mid]);
    const root: Node = { id: '/', title: 'Root', text: 'root', summary: '', level: 0, children: [big], links: [] };
    // Pad the tree past the full-outline cap without adding deep nodes.
    for (let i = 0; i < 205; i++) root.children.push(node(`pad ${i}`, '/', 1, true));
    const mindmap: Mindmap = {
      dir: '/',
      source_file: 'MYCC.md',
      hash: 'h',
      compiled_at: '',
      updated_at: '',
      root
    };
    const outline = generateTreeOutline(mindmap.root);
    expect(outline).not.toContain('leaf 0');
    // The COUNT, not just the phrase: it comes from a second traversal (`count(root)
    // - shown`), so a mis-walked count would tell the model a tree size that does not
    // exist. The identity below holds whatever the walk prints.
    const notice = outline.match(/\((\d+) deeper node\(s\) omitted/);
    expect(notice).not.toBeNull();
    const printed = outline.split('\n').filter((l) => l.trim().length > 0).length;
    expect(Number(notice![1])).toBe(212 - (printed - 1)); // minus the notice line itself
  });
});

// ── Parsing and the two gates ───────────────────────────────────────────────

describe('parsePatchResponse', () => {
  it('treats none (any prose after it) as a valid decision', () => {
    const mindmap = makeMindmap();
    expect(parsePatchResponse('none', mindmap)).toEqual({ patch: null });
    expect(parsePatchResponse('  NONE  ', mindmap)).toEqual({ patch: null });
    // Prose after the keyword is still a "none": only an exact word would make
    // "None — nothing new" burn two extra forks before giving up.
    expect(parsePatchResponse('None — nothing new this chapter', mindmap)).toEqual({ patch: null });
  });

  it('does NOT accept a "none …" preamble that continues into an object', () => {
    const mindmap = makeMindmap();
    // The regex is `/^none\b[^\n{]*$/i`: the trailing `{` is what keeps a PREAMBLE
    // from parsing as a decision. Relax it to `/^none/i` and this answer becomes a
    // silent "none" — no retry, no warn, the patch dropped forever, and the only
    // symptom is a memory that stops growing.
    const answer = 'none of these; here is the change: {"action":"update","path":"/decision","text":"x"}';
    const parsed = parsePatchResponse(answer, mindmap);
    expect(parsed.patch).toBeNull();
    expect(parsed.error).toBeDefined();
  });

  it('reports an EMPTY answer as an error, never as a decision', () => {
    // forkChat returns `content || ''`, so an empty string means the provider
    // said nothing (reasoning-only answer, ignored tool_choice). Mapping it to
    // "none" would disable maintenance forever with no log line.
    const parsed = parsePatchResponse('   ', makeMindmap());
    expect(parsed.patch).toBeNull();
    expect(parsed.error).toContain('empty');
  });

  it('accepts an update of an existing node and stamps hash + timestamp', () => {
    const mindmap = makeMindmap('abc');
    const parsed = parsePatchResponse(
      JSON.stringify({
        action: 'update',
        path: '/skill/skill-loading',
        text: 'Skills hot-reload on save.',
        reason: 'the chapter proved it'
      }),
      mindmap
    );
    expect(parsed.error).toBeUndefined();
    expect(parsed.patch).toMatchObject({
      action: 'update',
      path: '/skill/skill-loading',
      text: 'Skills hot-reload on save.',
      reason: 'the chapter proved it',
      mindmap_hash: 'abc'
    });
    expect(parsed.patch?.timestamp).toBeTruthy();
  });

  it('accepts an add under an existing parent and keeps the title', () => {
    const parsed = parsePatchResponse(
      JSON.stringify({
        action: 'add',
        path: '/skill',
        title: 'Skill Matching',
        text: 'Embedding similarity picks a skill.',
        reason: 'new module'
      }),
      makeMindmap()
    );
    expect(parsed.patch).toMatchObject({ action: 'add', path: '/skill', title: 'Skill Matching' });
  });

  it('tolerates a fenced JSON answer', () => {
    const parsed = parsePatchResponse(
      '```json\n{"action":"update","path":"/decision","text":"x","reason":"y"}\n```',
      makeMindmap()
    );
    expect(parsed.patch?.action).toBe('update');
  });

  it('stamps the hash on a delete so a stale-hash delete can never replay', () => {
    // Delete never passes through the apply path used by add/update in tests,
    // so the parse gate's stamping is the only place this is proven.
    const parsed = parsePatchResponse('{"action":"delete","path":"/decision","reason":"proved false"}', makeMindmap('abc'));
    expect(parsed.error).toBeUndefined();
    expect(parsed.patch).toMatchObject({ action: 'delete', path: '/decision', mindmap_hash: 'abc' });
    expect(parsed.patch?.timestamp).toBeTruthy();
  });

  it('accepts an add whose title has no safeNodeId form — nodeSegment keeps it addressable', () => {
    // `✔` strips to '' under `safeNodeId`, but `nodeSegment` gives it a stable
    // segment, so the id it produces is a REAL path the replay resolver rebuilds.
    // Refusing the add would discard knowledge for no reason.
    const parsed = parsePatchResponse('{"action":"add","path":"/skill","title":"✔","text":"x"}', makeMindmap());
    expect(parsed.error).toBeUndefined();
    expect(parsed.patch).toMatchObject({ action: 'add', path: '/skill', title: '✔' });
  });

  it('refuses an add whose title is BLANK — no segment, nothing to address', () => {
    const parsed = parsePatchResponse('{"action":"add","path":"/skill","title":"   ","text":"x"}', makeMindmap());
    expect(parsed.patch).toBeNull();
    expect(parsed.error).toContain('blank');
  });

  it('caps the outline at OUTLINE_MAX_LINES lines', () => {
    // 300 shallow children would print 301 lines; the model must never receive
    // a truncated-by-provider outline, so the walk stops at the cap.
    const children = Array.from({ length: 300 }, (_, i) => node(`node ${i}`, '/', 1, true));
    const root: Node = { id: '/', title: 'Root', text: '', summary: '', level: 0, children, links: [] };
    const outline = generateTreeOutline(root);
    expect(outline.split('\n').length).toBeLessThanOrEqual(241);
  });

  it('refuses, with a reason, every answer the jsonl would reject anyway', () => {
    const mindmap = makeMindmap();
    expect(parsePatchResponse('not json', mindmap).error).toContain('not valid JSON');
    expect(parsePatchResponse('{"action":"move","path":"/skill"}', mindmap).error).toContain('action');
    expect(parsePatchResponse('{"action":"update","path":"/ghost","text":"x"}', mindmap).error).toContain(
      'no node exists'
    );
    expect(parsePatchResponse('{"action":"update","path":"/","text":"x"}', mindmap).error).toContain('root');
    // Structurally incomplete: `update` without text, `add` without title/text.
    expect(parsePatchResponse('{"action":"update","path":"/skill"}', mindmap).error).toContain('structurally');
    expect(parsePatchResponse('{"action":"add","path":"/skill","text":"x"}', mindmap).error).toContain('structurally');
    // The root is a legal add PARENT (refused only as a TARGET), so reordering the
    // two checks must not make a top-level add unparseable.
    expect(parsePatchResponse('{"action":"add","path":"/","title":"Top","text":"x"}', mindmap).error).toBeUndefined();
  });
});

// ── The prompt is a contract ────────────────────────────────────────────────

describe('buildPatchPrompt', () => {
  it('carries the chapter label, the outline and the evidence', () => {
    const prompt = buildPatchPrompt('refactor the loop', '- [M] /skill — Skills', 'chapter summary text', '');
    expect(prompt).toContain('refactor the loop');
    expect(prompt).toContain('- [M] /skill — Skills');
    expect(prompt).toContain('chapter summary text');
  });

  it('states both the evidence bar and the none-is-correct escape', () => {
    const prompt = buildPatchPrompt('label', 'outline', 'evidence', '');
    expect(prompt).toContain('What counts as evidence');
    expect(prompt).toContain('answer "none"');
    expect(prompt).toContain('UPDATE the node that already covers this topic');
  });

  it('appends retry feedback when the previous answer was rejected', () => {
    const prompt = buildPatchPrompt('label', 'outline', 'evidence', '\n\nYour previous response was rejected: bad');
    expect(prompt).toContain('Your previous response was rejected: bad');
  });
});
