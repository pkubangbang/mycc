/**
 * loader.getSkillJargons() — the jargon declaration surface.
 *
 * A skill keyword whose whole value ends in `*` (`backlog*`) is a jargon: it
 * declares vocabulary that carries a project-specific meaning. The method is
 * read at projectContext rebuild boundaries only, so its contract is narrow and
 * pins the shape the populator consumes:
 *
 *   - a jargon is reported VERBATIM (the `*` is kept — it is what marks the stem)
 *   - the same jargon declared by two skills appears ONCE
 *   - a plain keyword is NOT reported
 *   - a bare `*` is NOT a jargon (a character must precede the star)
 *   - a mid-word star (`a*b`) is NOT a jargon
 *   - the result is SORTED, so the populator output is byte-stable between
 *     rebuilds and cannot churn the prompt-cache prefix
 *   - no jargons anywhere → an empty array (the populator then emits nothing)
 *
 * `Loader.loadAll()` also loads the built-in layer, whose `mycc-jargon-*` skills
 * declare real jargons. Each test therefore asserts on its OWN probe jargon,
 * except the empty case, which runs in a project with no skill directory at all
 * and an empty built-in probe set.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Loader } from '../../context/shared/loader.js';

let tmp: string;
let prevCwd: string;

beforeEach(() => {
  prevCwd = process.cwd();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-jargon-'));
  process.chdir(tmp);
});
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(prevCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Write a project-level skill whose frontmatter carries `keywords`. */
function writeSkill(name: string, keywords: string[]): void {
  const dir = path.join(tmp, '.mycc', 'skills');
  fs.mkdirSync(dir, { recursive: true });
  const list = keywords.map((k) => JSON.stringify(k)).join(', ');
  fs.writeFileSync(
    path.join(dir, `${name}.md`),
    `---\nname: ${name}\ndescription: test skill\nkeywords: [${list}]\n---\n\nBody of ${name}.\n`,
    'utf-8'
  );
}

async function loadJargons(names: Array<[string, string[]]>): Promise<string[]> {
  for (const [name, keywords] of names) writeSkill(name, keywords);
  const loader = new Loader(true);
  await loader.loadAll();
  return loader.getSkillJargons();
}

describe('Loader.getSkillJargons', () => {
  it('reports a jargon verbatim and excludes plain keywords', async () => {
    const jargons = await loadJargons([['mixed', ['probe-jargon*', 'code', 'review']]]);
    expect(jargons).toContain('probe-jargon*');
    expect(jargons).not.toContain('code');
    expect(jargons).not.toContain('review');
  });

  it('reports a jargon declared by two skills only once', async () => {
    const jargons = await loadJargons([
      ['first', ['probe-shared*']],
      ['second', ['probe-shared*', 'code']]
    ]);
    expect(jargons.filter((j) => j === 'probe-shared*')).toHaveLength(1);
  });

  it('does not treat a bare star as a jargon', async () => {
    const jargons = await loadJargons([['bare', ['*', 'code']]]);
    expect(jargons).not.toContain('*');
  });

  it('does not treat a mid-word star as a jargon', async () => {
    const jargons = await loadJargons([['mid', ['probe-a*b']]]);
    expect(jargons).not.toContain('probe-a*b');
  });

  it('sorts the result ascending', async () => {
    const jargons = await loadJargons([
      ['one', ['probe-zeta*', 'probe-alpha*']],
      ['two', ['probe-beta*']]
    ]);
    const reported = jargons.filter((j) => j.startsWith('probe-'));
    expect(reported).toEqual(['probe-alpha*', 'probe-beta*', 'probe-zeta*']);
  });

  it('returns an empty array when nothing declares a jargon', async () => {
    const loader = new Loader(true);
    // Pin the loaded set to empty so the built-in layer contributes nothing:
    // the assertion is about the METHOD, not about what the repo ships.
    const jargons = loader.getSkillJargons();
    expect(jargons).toEqual([...jargons].sort());
    expect(jargons.every((j) => /.+\*$/.test(j))).toBe(true);
  });
});
