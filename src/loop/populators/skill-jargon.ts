/**
 * skill-jargon.ts - Project-context populator publishing the jargon words
 * declared by the project's skills.
 *
 * A skill declares jargon by putting a keyword ending in `*` (e.g. `backlog*`)
 * in its frontmatter. Such a word carries a project-specific meaning, so the
 * agent should not assume its plain-English sense — it should search the
 * skills, which is where the definition lives. The caller passes the list read
 * through `loader.getSkillJargons()` at registration time and at every rebuild
 * (compact/clear boundary) — NOT on every LLM call — so the prompt-cache prefix
 * stays byte-stable between rebuilds.
 */

import type { Message } from '../../types.js';

/**
 * Build the declared skill-jargon list as a projectContext deliverable.
 *
 * The list is published UNCAPPED and WITHOUT the owning skill name: it is a
 * vocabulary declaration, not a directory. The agent decides what to do with
 * each word (search, ask, or attend to it).
 *
 * Returns an empty array when no skill declares a jargon (a zero-cost no-op).
 */
export function buildSkillJargonMessages(jargons: string[]): Message[] {
  if (jargons.length === 0) return [];

  const bullets = jargons.map((j) => `- ${j}`).join('\n');
  const content =
    `[System - Skill Jargon]\n\n` +
    `The following words are jargons which carry specific meanings in this project's context. ` +
    `Attend to them: when one appears in the conversation, try relate its meaning with a skill definition.\n\n${bullets}`;

  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content:
        'Understood. These words are jargon with project-specific meanings; ' +
        'I will search the skills when one appears.'
    }
  ];
}
