/**
 * wiki-domains.ts - Project-context populator publishing the project's
 * registered wiki-domain names.
 *
 * The wiki_get tool requires a valid `domain` argument, but the domain set is
 * per-project state (registered via /wiki domains add, written via wiki_put). Without this
 * block the agent has no list to choose from and invents domains, wasting a
 * tool round-trip on a failed lookup. The caller passes the list loaded
 * through loadDomains() at registration time and at every rebuild
 * (compact/clear boundary) — NOT on every LLM call — so the prompt-cache prefix
 * stays byte-stable between rebuilds.
 */

import type { Message } from '../../types.js';

/**
 * Build the live wiki-domain list as a projectContext deliverable.
 *
 * Returns an empty array when there are no domains, so nothing is injected for
 * a project that has not registered any wiki domain yet (a zero-cost no-op).
 */
export function buildWikiDomainsMessages(domains: Array<{ domain_name: string; description?: string }>): Message[] {
  if (domains.length === 0) return [];

  const lines = domains.map((d) => {
    const description = d.description ?? '';
    return description.length > 0 ? `- ${d.domain_name}: ${description}` : `- ${d.domain_name}`;
  });

  const content =
    `[System - Wiki Domains]\n\n` +
    `The following wiki domains are registered for this project. When calling ` +
    `wiki_get, you MUST pass the \`domain\` param as one of these exact names — ` +
    `never invent a domain.\n\n` +
    `${lines.join('\n')}`;

  return [
    { role: 'user', content },
    {
      role: 'assistant',
      content: 'Understood. I will only query wiki_get with one of these registered domains.'
    }
  ];
}
