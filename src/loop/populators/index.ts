/**
 * project-context populators — one file per populator.
 *
 * Each module here exports a single `build*Messages()` function that returns a
 * user/assistant pair to be registered through
 * `triologue.registerProjectContextPopulator()`. They are rebuilt only at
 * compact/clear boundaries, so their content must stay byte-identical between
 * rebuilds (the prompt cache holds the projectContext prefix).
 *
 * This barrel exists so registration sites outside `loop/` keep one import
 * specifier. The builders live in their own files — never add one here.
 */

export { buildPlatformCalendarMessages } from './platform-calendar.js';
export { buildNodeModulesReminderMessages } from './node-modules-reminder.js';
export { buildWikiDomainsMessages } from './wiki-domains.js';
export { buildSkillJargonMessages } from './skill-jargon.js';
export {
  buildMindmapIndexMessages,
  MAX_INDEX_NODES,
  MAX_INDEX_DEPTH,
  MAX_TITLE_CHARS,
  MAX_ID_CHARS
} from './mindmap-index.js';
export { buildCollaborationMessages } from './collaboration.js';
export {
  buildProjectDocMessages,
  resolveProjectDoc,
  CANONICAL_PROJECT_DOC,
  LEGACY_PROJECT_DOC
} from './project-doc.js';
export type { DocPopulatorLogger, ProjectDocOptions } from './project-doc.js';
export { buildToolAlternativesMessages, probeSearchTools, describeBestSearchTool } from './search-detection.js';
export type { SearchTools } from './search-detection.js';
