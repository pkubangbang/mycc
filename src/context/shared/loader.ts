/**
 * loader.ts - Dynamic tool and skill loader with hot-reload
 */

import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';
import { watch as chokidarWatch, type FSWatcher as ChokidarWatcher } from 'chokidar';
import { createRequire } from 'node:module';
import matter from 'gray-matter';
import { agentIO } from '../../loop/agent-io.js';
import { isCancellation } from '../../loop/cancellation.js';
import { resolveToSkillPath, type SkillLayer } from '../../utils/skill-path-resolver.js';
import { builtInTools } from './registry.js';
import { ConditionRegistry, type Condition } from '../../hook/conditions.js';
import type { ValidationResult } from '../../hook/condition-validator.js';

/**
 * Invalidate a module from the ESM cache by its file path.
 * Uses Node.js internal module cache to remove stale entries,
 * avoiding the memory leak caused by cache-busting with ?t= query strings.
 *
 * After invalidation, the next import() of the same file will load a fresh copy.
 */
function invalidateEsmCache(filepath: string): void {
  // Access the CJS module cache — removing from this cache also affects
  // ESM dynamic imports when the file is a CommonJS or transpiled module.
  // Use createRequire (imported from node:module) which works in ESM.
  const builtinRequire = createRequire(import.meta.url);
  const Module = builtinRequire('node:module') as {
    _cache: Record<string, unknown>;
  };
  const key = pathToFileURL(path.resolve(filepath)).href;
  delete Module._cache[key];
}

/**
 * Debounce helper: returns a function that wraps the callback,
 * ensuring it only fires once within `delay` ms for the same key.
 */
function debounce<T extends (...args: Parameters<T>) => void>(
  fn: T,
  delay: number
): (key: string, ...args: Parameters<T>) => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return (key: string, ...args: Parameters<T>) => {
    const existing = timers.get(key);
    if (existing) clearTimeout(existing);
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        fn(...args);
      }, delay)
    );
  };
}

// Package root: resolve up from this file (src/context/shared/loader.ts or dist/context/shared/loader.js)
const packageRoot = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..');
import type {
  DynamicLoader,
  ToolDefinition,
  Skill,
  Tool,
  ToolScope,
  AgentContext,
  SkillModule,
  WikiDocument,
  SkillIndexEntry
} from '../../types.js';
import { getToolsDir, getSkillsDir, getUserToolsDir, getUserSkillsDir, ensureDirs } from '../../config.js';
import { sendToParent } from '../../utils/parent-ipc.js';
import * as crypto from 'crypto';

/**
 * Dynamic loader implementation
 * Implements: DynamicLoader + ToolLoader + SkillModule
 */

type Layer = 'user' | 'project' | 'built-in';

interface ToolEntry {
  tool: ToolDefinition;
  layer: Layer;
}

interface SkillEntry {
  skill: Skill;
  layer: Layer;
}

export class Loader implements DynamicLoader, SkillModule {
  private tools: Map<string, ToolEntry> = new Map();
  private skills: Map<string, SkillEntry> = new Map();
  /** Project tools+skills hot-reload watcher (chokidar). */
  private hotWatcher: ChokidarWatcher | null = null;
  /** Debounced wiki re-index signal fired on a skill-file change. */
  private scheduleSkillReindex: (() => void) | null = null;
  private silent: boolean;
  private skillKeywords: string[] | null = null;
  /**
   * Runtime ConditionRegistry (lead process only).
   * Set via setConditionRegistry() so compileCondition() can update the
   * in-memory conditions directly instead of writing to disk and relying
   * on a broken IPC reload path. Children (silentLoader) leave this null
   * and fall back to disk + IPC.
   */
  private conditionRegistry: ConditionRegistry | null = null;

  constructor(silent: boolean = false) {
    this.silent = silent;
  }

  /**
   * Inject the runtime ConditionRegistry (lead process only).
   * Called once in agent-repl.ts after both the Loader and the runtime
   * ConditionRegistry are created. Enables compileCondition() to update
   * the in-memory condition registry directly.
   */
  setConditionRegistry(registry: ConditionRegistry): void {
    this.conditionRegistry = registry;
  }

  /**
   * Load all tools and skills from directories
   * Order: user → project → built-in (later overrides earlier)
   */
  async loadAll(): Promise<void> {
    this.skillKeywords = null; // reset keyword cache
    this.skills.clear(); // reset skills map for clean re-load
    ensureDirs();

    // Load in order: user → project → built-in
    // Later loads can shadow earlier ones (built-in has highest priority)
    await this.loadUserTools();
    await this.loadDynamicTools(); // project tools
    this.loadBuiltInTools();

    this.loadUserSkills();
    this.loadProjectSkills();
    this.loadBuiltInSkills();
  }

  /**
   * Load user tools from ~/.mycc-store/tools/
   */
  private async loadUserTools(): Promise<void> {
    const userToolsDir = getUserToolsDir();
    if (!fs.existsSync(userToolsDir)) {
      return;
    }

    const files = fs.readdirSync(userToolsDir);
    for (const file of files) {
      if (file.endsWith('.ts') || file.endsWith('.js')) {
        const filepath = path.join(userToolsDir, file);
        await this.loadUserTool(filepath, 'user');
      }
    }
  }

  /**
   * Load a single user tool file using async import
   */
  private async loadUserTool(filepath: string, layer: Layer): Promise<void> {
    try {
      const modulePath = pathToFileURL(filepath).href;
      invalidateEsmCache(filepath);
      const module = await import(modulePath);
      const tool = module.default as ToolDefinition;

      if (!tool || !tool.name) {
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Invalid tool definition: ${filepath}`);
        }
        return;
      }

      const existing = this.tools.get(tool.name);
      if (existing && existing.layer === 'built-in') {
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Warning: user tool '${tool.name}' cannot shadow built-in tool`);
        }
        return;
      }

      if (existing && existing.layer === 'project') {
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Warning: user tool '${tool.name}' shadowed by project tool`);
        }
        return;
      }

      this.tools.set(tool.name, { tool, layer });
      agentIO.verbose('loader', `Loaded ${layer} tool: ${tool.name}`);
    } catch (err) {
      if (!this.silent) {
        agentIO.brief('error', 'loader', `Failed to load user tool ${filepath}`, (err as Error).message);
      }
    }
  }

  /**
   * Load built-in tools (highest priority)
   * Only logs in verbose mode since these are always loaded.
   */
  private loadBuiltInTools(): void {
    for (const tool of builtInTools) {
      this.tools.set(tool.name, { tool, layer: 'built-in' });
      agentIO.verbose('loader', `Loaded built-in tool: ${tool.name}`);
    }
  }

  /**
   * Load dynamic tools from .mycc/tools/ (project level)
   */
  private async loadDynamicTools(): Promise<void> {
    const toolsDir = getToolsDir();

    if (!fs.existsSync(toolsDir)) {
      fs.mkdirSync(toolsDir, { recursive: true });
      return;
    }

    const files = fs.readdirSync(toolsDir);
    for (const file of files) {
      if (file.endsWith('.ts') || file.endsWith('.js')) {
        await this.reloadTool(path.join(toolsDir, file), true); // isInitialLoad = true
      }
    }
  }

  /**
   * Reload a single tool file (dynamic tools only - project level)
   *
   * @param filepath - Path to the tool file
   * @param isInitialLoad - If true, only log in verbose mode; if false, always log (hot-reload)
   */
  private async reloadTool(filepath: string, isInitialLoad: boolean = false): Promise<void> {
    try {
      // Invalidate ESM cache before re-importing to get fresh module
      // without relying on cache-busting query strings which leak memory
      invalidateEsmCache(filepath);
      const modulePath = path.isAbsolute(filepath)
        ? pathToFileURL(filepath).href
        : pathToFileURL(path.resolve(filepath)).href;

      const module = await import(modulePath);
      const tool = module.default as ToolDefinition;

      if (!tool || !tool.name) {
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Invalid tool definition: ${filepath}`);
        }
        return;
      }

      const existing = this.tools.get(tool.name);
      if (existing && existing.layer === 'user') {
        // Project shadows user - show warning
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Warning: project tool '${tool.name}' shadows user tool`);
        }
      }

      // Don't override built-in
      if (existing && existing.layer === 'built-in') {
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Warning: project tool '${tool.name}' cannot shadow built-in tool`);
        }
        return;
      }

      this.tools.set(tool.name, { tool, layer: 'project' });
      // Only show initial load logs in verbose mode; always show hot-reload logs
      if (!isInitialLoad) {
        agentIO.brief('info', 'loader', `Loaded tool: ${tool.name}`);
      } else {
        agentIO.verbose('loader', `Loaded tool: ${tool.name}`);
      }
    } catch (err) {
      if (!this.silent) {
        agentIO.brief('error', 'loader', `Failed to load tool ${filepath}`, (err as Error).message);
      }
    }
  }

  /**
   * Load user skills from ~/.mycc-store/skills/
   */
  private loadUserSkills(): void {
    const userSkillsDir = getUserSkillsDir();
    if (!fs.existsSync(userSkillsDir)) {
      return;
    }
    this.loadSkillsFromDir(userSkillsDir, 'user');
  }

  /**
   * Load project skills from .mycc/skills/
   */
  private loadProjectSkills(): void {
    ensureDirs();
    const myccSkillsDir = getSkillsDir();
    this.loadSkillsFromDir(myccSkillsDir, 'project');
  }

  /**
   * Load built-in skills from skills/
   */
  private loadBuiltInSkills(): void {
    const builtInSkillsDir = path.join(packageRoot, 'skills');
    this.loadSkillsFromDir(builtInSkillsDir, 'built-in');
  }

  /**
   * Load all skills from both project skills/ and .mycc/skills/
   * @deprecated Use loadUserSkills(), loadProjectSkills(), loadBuiltInSkills() instead
   */
  loadSkills(): Promise<void> {
    this.skillKeywords = null; // reset keyword cache
    this.skills.clear(); // reset skills map for clean re-load
    this.loadUserSkills();
    this.loadProjectSkills();
    this.loadBuiltInSkills();
    return Promise.resolve();
  }

  /**
   * Load skills from a specific directory (including subdirectories)
   * Valid entrypoints:
   * - ${dir}/*.md - single file skills at root level
   * - ${dir}/${name}/SKILL.md - skill in folder structure
   */
  private loadSkillsFromDir(dir: string, layer: Layer): void {
    if (!fs.existsSync(dir)) {
      return;
    }

    const findSkillFiles = (currentDir: string, isRoot: boolean): string[] => {
      const files: string[] = [];
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          files.push(...findSkillFiles(fullPath, false));
        } else if (isRoot && entry.name.endsWith('.md')) {
          // At root level: any .md file is a valid skill
          files.push(fullPath);
        } else if (!isRoot && entry.name === 'SKILL.md') {
          // In subdirectories: only SKILL.md is a valid entrypoint
          files.push(fullPath);
        }
      }
      return files;
    };

    const skillFiles = findSkillFiles(dir, true);
    for (const file of skillFiles) {
      this.reloadSkill(file, layer);
    }
  }

  /**
   * Reload a single skill file
   */
  private reloadSkill(filepath: string, layer: Layer): void {
    try {
      const content = fs.readFileSync(filepath, 'utf-8');
      const { data, content: body } = matter(content);

      if (!data.name) {
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Missing 'name' in frontmatter: ${filepath}`);
        }
        return;
      }

      // Convert layer to SkillLayer type for resolver
      const skillLayer: SkillLayer = layer === 'built-in' ? 'built-in' : layer;

      // Resolve to skill path notation using the utility
      const sourceFile = resolveToSkillPath(filepath, skillLayer);
      if (!sourceFile) {
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Invalid skill path format: ${filepath}`);
        }
        return;
      }

      // Normalize keywords: YAML can parse "tag1, tag2" as string, not array
      let keywords: string[];
      if (Array.isArray(data.keywords)) {
        keywords = data.keywords.map((k: unknown) => String(k).trim());
      } else if (typeof data.keywords === 'string' && data.keywords.trim()) {
        keywords = data.keywords
          .split(',')
          .map((k: string) => k.trim())
          .filter(Boolean);
      } else {
        keywords = [];
      }

      const skill: Skill = {
        name: data.name,
        description: data.description || '',
        keywords,
        content: body.trim(),
        when: data.when, // Hook condition (natural language)
        sourceFile, // Track source file for orphan detection (format: "layer:path")
        service: data.service,
        service_cron: data.service_cron
      };

      const existing = this.skills.get(skill.name);
      if (existing && existing.layer === 'user' && layer === 'project') {
        // Project shadows user - show warning
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Warning: project skill '${skill.name}' shadows user skill`);
        }
      }

      // Don't override built-in
      if (existing && existing.layer === 'built-in') {
        if (!this.silent) {
          agentIO.brief('warn', 'loader', `Warning: ${layer} skill '${skill.name}' cannot shadow built-in skill`);
        }
        return;
      }

      this.skills.set(skill.name, { skill, layer });
      if (!this.silent) {
        agentIO.verbose('loader', `Loaded ${layer} skill: ${skill.name}`);
      }
    } catch (err) {
      if (!this.silent) {
        agentIO.brief('error', 'loader', `Failed to load skill ${filepath}`, (err as Error).message);
      }
    }
  }

  /**
   * Watch directories for changes (only project directories need watching)
   * - .mycc/tools/ - project tools (hot-reloadable)
   * - .mycc/skills/ - project skills (hot-reloadable)
   * Built-in tools/skills and user tools/skills are static and don't need watching.
   *
   * Backed by chokidar, not raw `fs.watch`. The hand-rolled watcher lost the
   * exact events an editor produces: a truncate-and-rewrite of identical size
   * emitted nothing, an atomic save (tmp + rename) looked like an unrelated
   * pair of events, and a DELETED tool/skill stayed registered forever (the
   * old callback only ever reloaded). chokidar normalizes both backends to
   * add/change/unlink and gives us the removal events we can act on.
   *
   * Re-entry safe: closes any existing watcher before creating a new one.
   */
  watchDirectories(): void {
    // Close any existing watcher first (re-entry safe). chokidar's close() is
    // async; fire-and-forget is safe because every listener is replaced by the
    // new watcher below.
    this.stopWatching();

    const toolsDir = getToolsDir();
    const skillsDir = getSkillsDir();

    // Debounce tool reloads — one save may surface as add + change.
    // The debounce keys by path, so pass it through: a burst of events on one
    // file coalesces, edits to two different files each still reload.
    const reloadToolNow = debounce((filepath: string) => {
      void this.reloadTool(filepath);
    }, 300);
    const debouncedReloadTool = (filepath: string) => reloadToolNow(filepath, filepath);

    // Debounce skill reloads
    const reloadSkillNow = debounce((filepath: string) => {
      this.reloadSkill(filepath, 'project');
    }, 300);
    const debouncedReloadSkill = (filepath: string) => reloadSkillNow(filepath, filepath);

    // Debounced wiki re-index signal — a SEPARATE, longer debounce (2 min) so
    // a burst of skill-file edits across MULTIPLE LLM turns (e.g. an edit_file
    // then a write_file to a sibling, or two consecutive turns refining a
    // skill) coalesces into ONE re-index. A shorter interval (e.g. 2s) would
    // let the gap between two turns each trigger a separate reindex, which is
    // unwanted. The loader emits a generic IPC signal ('skill_reindex') with
    // NO wiki reference; the wiki module's owner (ParentContext) listens for
    // it and re-indexes. This keeps the loader decoupled from the wiki
    // module. Guarded on process.send so processes without IPC (e.g. tests)
    // no-op.
    const debouncedReindex = debounce(() => {
      agentIO.verbose(
        'loader',
        'Skill rebuild scheduled: wiki re-index queued (skill file changed under .mycc/skills/)'
      );
      sendToParent({ type: 'skill_reindex' });
    }, 120000);
    this.scheduleSkillReindex = () => debouncedReindex('__skill_change__');

    // chokidar wants existing paths; a missing dir just means "nothing to
    // watch yet" (ensureDirs creates them at startup, tests may not).
    const roots = [toolsDir, skillsDir].filter((d) => fs.existsSync(d));
    if (!roots.length) return;

    this.hotWatcher = chokidarWatch(roots, {
      // loadAll() already performed the initial load — the watcher is for
      // changes only. Firing add() for every existing file would re-import
      // the whole tools dir on every re-entry.
      ignoreInitial: true,
      // Tools are flat; skills are `<name>.md` or `<name>/SKILL.md`, so one
      // level below the root is the whole valid namespace. Deeper files are
      // not entrypoints (and would otherwise trigger dead reloads).
      depth: 1,
      // Let an editor's tmp+rename settle before we import the file, and give
      // up on a file that keeps being written (a log-ish name is not a tool).
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
      // Swap/scratch files are not entrypoints.
      ignored: (p: string) => /(^|[\\/])(\.#|.#|.*\.tmp$)/.test(p)
    });

    // `add` and `change` go through ONE handler: chokidar reports both for a
    // single write (and a burst of writes on one path collapses in the
    // debounce, which is keyed by path).
    const reload = (abs: string) =>
      this.onHotFile(abs, toolsDir, skillsDir, 'added', debouncedReloadTool, debouncedReloadSkill);
    this.hotWatcher.on('add', reload);
    this.hotWatcher.on('change', reload);
    this.hotWatcher.on('unlink', (abs: string) =>
      this.onHotFile(abs, toolsDir, skillsDir, 'removed', debouncedReloadTool, debouncedReloadSkill)
    );
    // A removed skill DIRECTORY never emits `unlink` for the SKILL.md inside
    // it — chokidar reports the directory. Skills are the only thing nested,
    // so a directory removal is always "the skills under it are gone".
    this.hotWatcher.on('unlinkDir', (abs: string) => {
      for (const entry of this.skills.values()) {
        if (entry.layer !== 'project') continue;
        const file = entry.skill.sourceFile;
        if (!file?.startsWith('project:')) continue;
        const abs2 = path.join(skillsDir, file.slice('project:'.length));
        if (abs2 === abs || abs2.startsWith(abs + path.sep)) this.forgetSkill(abs2);
      }
    });
    this.hotWatcher.on('error', (err: unknown) => {
      agentIO.verbose('loader', `Hot-reload watcher error: ${String(err)}`);
    });
  }

  /**
   * One watcher event → the right reload/removal. `abs` is what chokidar
   * reports (absolute when the watched roots are absolute); a non-entrypoint
   * (wrong extension, deep file, non-SKILL.md in a skill subdir) is ignored,
   * exactly as the old per-event filename filter did.
   */
  private onHotFile(
    abs: string,
    toolsDir: string,
    skillsDir: string,
    verb: 'added' | 'changed' | 'removed',
    reloadTool: (filepath: string) => void,
    reloadSkill: (filepath: string) => void
  ): void {
    const rel = path.relative(toolsDir, abs).replace(/\\/g, '/');
    const inTools = !rel.startsWith('..') && !path.isAbsolute(rel);
    if (inTools) {
      if (!rel || rel.includes('/')) return; // flat dir only
      if (!rel.endsWith('.ts') && !rel.endsWith('.js')) return;
      if (verb === 'removed') {
        this.forgetTool(abs);
        return;
      }
      if (!this.silent) agentIO.verbose('loader', `Reloading tool: ${rel}`);
      reloadTool(abs);
      return;
    }

    const srel = path.relative(skillsDir, abs).replace(/\\/g, '/');
    if (srel.startsWith('..') || path.isAbsolute(srel) || !srel.endsWith('.md')) return;
    // Only load valid entrypoints: root-level *.md, or <subdir>/SKILL.md.
    const isRootLevel = !srel.includes('/');
    const isSkillEntrypoint = srel.endsWith('/SKILL.md');
    if (!isRootLevel && !isSkillEntrypoint) return;
    if (verb === 'removed') {
      this.forgetSkill(abs);
      return;
    }
    if (!this.silent) agentIO.verbose('loader', `Reloading skill: ${srel}`);
    reloadSkill(abs);
    // Schedule a debounced wiki re-index signal so the skills domain stays in
    // sync with disk (catches merges/deletes that the per-skill skill_load
    // re-index path can't, since that path only re-indexes the one skill it
    // was asked to load — no orphan sweep). The 2 min debounce coalesces edits
    // across multiple LLM turns into one signal.
    this.scheduleSkillReindex?.();
  }

  /** Drop a project tool whose file was deleted. A tool that also exists at
   *  the user layer stays: the project copy was the shadowing one, so the
   *  next load falls back to the user definition (re-import from there). */
  private forgetTool(abs: string): void {
    for (const [name, entry] of this.tools) {
      // Project tools are keyed by name; identify by re-importing would cost a
      // module load, so match on the file the tool was loaded from when the
      // definition records it, else fall back to a name/file-stem match.
      if (entry.layer !== 'project') continue;
      if (this.toolSourceMatches(name, abs)) {
        this.tools.delete(name);
        agentIO.brief('info', 'loader', `Removed tool: ${name} (file deleted)`);
        return;
      }
      void entry;
      void name;
    }
  }

  /** Whether a project tool entry was loaded from `abs` (the tool file name
   *  stem is the module file, and the definition's `name` is conventionally
   *  the kebab-case stem). */
  private toolSourceMatches(name: string, abs: string): boolean {
    const stem = path.basename(abs).replace(/\.(ts|js)$/, '');
    return stem === name;
  }

  /** Drop a project skill whose file was deleted. Skills carry their source
   *  path notation (`project:<rel>`), so the match is exact — no name guess. */
  private forgetSkill(abs: string): void {
    const sourceFile = resolveToSkillPath(abs, 'project');
    if (!sourceFile) return;
    for (const [name, entry] of this.skills) {
      if (entry.layer !== 'project' || entry.skill.sourceFile !== sourceFile) continue;
      this.skills.delete(name);
      agentIO.brief('info', 'loader', `Removed skill: ${name} (file deleted)`);
      this.scheduleSkillReindex?.();
      return;
    }
  }

  /**
   * Stop watching directories
   */
  stopWatching(): void {
    // chokidar's close() is async and returns a promise; the handlers are
    // detached synchronously, so a later resolution cannot resurrect anything.
    void this.hotWatcher?.close().catch(() => {
      /* already closed */
    });
    this.hotWatcher = null;
    this.scheduleSkillReindex = null;
  }

  /**
   * Get a skill by name
   */
  getSkill(name: string): Skill | undefined {
    const entry = this.skills.get(name);
    return entry?.skill;
  }

  /**
   * List all skills (without content)
   * From SkillModule interface
   *
   * @deprecated the return values should NOT be used by llm directly
   * because it may overflow the ctx.
   */
  listSkills(): Skill[] {
    return Array.from(this.skills.values()).map((entry) => ({
      name: entry.skill.name,
      description: entry.skill.description,
      keywords: entry.skill.keywords,
      when: entry.skill.when,
      content: '' // Exclude content
    }));
  }

  /**
   * Get deduplicated, sorted list of all skill keywords.
   * Result is cached per load cycle — reset when loadAll() is called.
   */
  getSkillKeywords(): string[] {
    if (this.skillKeywords === null) {
      const allKeywords = new Set<string>();
      for (const [, entry] of this.skills) {
        for (const kw of entry.skill.keywords) {
          allKeywords.add(kw);
        }
      }
      this.skillKeywords = [...allKeywords].sort();
    }
    return this.skillKeywords;
  }

  /**
   * Get the JARGON keywords declared by the loaded skills.
   *
   * A jargon is a keyword whose whole value ends with `*` (e.g. `backlog*`):
   * it declares vocabulary that carries a project-specific meaning. Jargons
   * are published to the agent as a word list by the `[System - Skill Jargon]`
   * projectContext populator; the scorer still compares keywords literally, so
   * a jargon is a declaration, not a matching rule.
   *
   * Deduplicated and sorted: the caller runs this at projectContext rebuild
   * boundaries, and an unstable order would churn the prompt-cache prefix for
   * no benefit. Not cached — the rebuild cadence makes recomputation cheaper
   * than owning a cache and its invalidation points.
   *
   * @returns the distinct jargon strings, sorted ascending.
   */
  getSkillJargons(): string[] {
    const jargons = new Set<string>();
    for (const [, entry] of this.skills) {
      for (const kw of entry.skill.keywords) {
        if (/.+\*$/.test(kw)) jargons.add(kw);
      }
    }
    return [...jargons].sort();
  }

  /**
   * Get tools formatted for Ollama API, filtered by scope
   * From merged ToolLoader interface
   */
  getToolsForScope(scope: ToolScope): Tool[] {
    return Array.from(this.tools.values())
      .filter((entry) => entry.tool.scope.includes(scope))
      .map((entry) => ({
        type: 'function' as const,
        function: {
          name: entry.tool.name,
          description: entry.tool.description,
          parameters: entry.tool.input_schema
        }
      })) as Tool[];
  }

  /**
   * Execute a tool by name.
   * The signal is REQUIRED: every execution host must supply one (the lead's
   * ESC controller, a child's process cancel token, or the process token held
   * by a non-interactive caller such as a hook action). Making it optional is
   * what allowed a call site to drop cancellation without any compile error.
   */
  async execute(name: string, ctx: AgentContext, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const entry = this.tools.get(name);
    if (!entry) {
      return `Unknown tool: ${name}`;
    }

    try {
      const result = await entry.tool.handler(ctx, args, signal);
      return result;
    } catch (err) {
      // Cancellation must NOT become a tool result. Stringifying it here used
      // to turn "the user pressed ESC" / "the teammate is shutting down" into
      // `Error executing web_fetch: The operation was aborted`, which the loop
      // fed back to the model as an ordinary failure — inviting a retry of the
      // very tool that was cancelled — and raised the confusion index for
      // correct behaviour. Rethrowing lets the single owner (TOOL state via
      // isCancellationError) route it to STOP/wrap-up.
      //
      // The test is on the CALLER's signal plus the error's identity: a
      // transport-level abort that our own retry loop gave up on is still a
      // real failure, and must keep its string result.
      if (isCancellation(err, signal)) throw err;
      return `Error executing ${name}: ${(err as Error).message}`;
    }
  }

  /**
   * List all available tools with name and description
   * Used for condition compilation to validate trigger tool names
   */
  listAllTools(): Array<{ name: string; description: string }> {
    return Array.from(this.tools.values()).map((entry) => ({
      name: entry.tool.name,
      description: entry.tool.description
    }));
  }

  /**
   * Compile a skill's "when" condition into a structured hook and update the
   * runtime condition registry so the hook system picks it up immediately.
   *
   * Lineage: conditions are the compiled form of a skill's "when" field, so
   * the Loader (skill manager) owns condition compilation. This replaces
   * the old approach where skill_compile created a throwaway
   * ConditionRegistry and sent a broken IPC message that the Coordinator
   * silently dropped.
   *
   * Lead process: compiles directly on the runtime ConditionRegistry, which
   * atomically calls .set() (in-memory update) and .save() (disk persist).
   * No IPC, no restart needed.
   *
   * Child process (silentLoader, conditionRegistry === null): compiles to a
   * temporary registry that persists to disk, then sends a 'condition_replace'
   * IPC message to the Lead so its runtime registry reloads from disk.
   *
   * @returns The compile result (condition + validation + error), mirroring
   *          ConditionRegistry.compile()'s return shape.
   */
  async compileCondition(
    skillName: string,
    feedback?: string
  ): Promise<{ condition?: Condition; validation?: ValidationResult; error?: string }> {
    const skill = this.getSkill(skillName);
    if (!skill) {
      return { error: `Skill '${skillName}' not found.` };
    }
    if (!skill.when) {
      // Caller (skill_compile tool) handles the "no when field" case with a
      // lookup of any existing compiled condition. We only report the missing
      // field so the caller can present the existing condition if present.
      return { error: `Skill '${skillName}' has no "when" field. Only skills with "when" conditions can be compiled.` };
    }

    const availableTools = this.listAllTools();
    const sourceFile = skill.sourceFile;

    // Build skill content for the compiler. When feedback is provided
    // (refinement of an existing condition), fold it into the content so
    // the LLM sees the user's correction guidance during compilation.
    const compileContent = feedback ? `${skill.content}\n\n--- Refinement feedback ---\n${feedback}` : skill.content;

    // Lead process: compile directly on the runtime registry. compile()
    // atomically calls .set() (in-memory update) and .save() (disk persist),
    // so the hook system picks up the new condition immediately — no IPC,
    // no restart needed.
    if (this.conditionRegistry) {
      const existing = this.conditionRegistry.get(skillName);
      return await this.conditionRegistry.compile(
        skill.when,
        skillName,
        compileContent,
        existing,
        sourceFile,
        availableTools
      );
    }

    // Child process: compile to a temporary registry that persists to disk,
    // then send a 'condition_replace' IPC message so the Lead reloads its
    // runtime registry from disk. The Coordinator forwards this message
    // type to the Lead (handled by ParentContext.initializeIpcHandlers()).
    const tempRegistry = new ConditionRegistry();
    const loadResult = await tempRegistry.load();
    for (const error of loadResult.errors) {
      agentIO.brief('error', 'loader', `Condition load error: ${error}`);
    }
    for (const warning of loadResult.warnings) {
      agentIO.brief('warn', 'loader', `Condition load warning: ${warning}`);
    }
    const existing = tempRegistry.get(skillName);
    const result = await tempRegistry.compile(
      skill.when,
      skillName,
      compileContent,
      existing,
      sourceFile,
      availableTools
    );

    // Persist succeeded → ask the Lead to reload its runtime registry from disk
    if (!result.error) {
      sendToParent({ type: 'condition_replace', skillName });
    }
    return result;
  }

  /**
   * Reload the compiled condition for a skill from disk into the runtime
   * ConditionRegistry. Used by the 'condition_replace' IPC handler so that
   * a teammate's compileCondition() (which writes to disk in the child) is
   * picked up by the Lead's in-memory registry without a restart.
   *
   * No-op (returns error) when conditionRegistry is null (child process).
   */
  async replaceCondition(skillName: string): Promise<{ success: boolean; error?: string }> {
    if (!this.conditionRegistry) {
      return { success: false, error: 'Condition registry not available (child process)' };
    }
    // Reload all conditions from disk — load() validates and atomically
    // replaces the in-memory map from conditions.json, which the child
    // already wrote to via its temporary registry.
    const loadResult = await this.conditionRegistry.load();
    if (loadResult.errors.length > 0) {
      return { success: false, error: loadResult.errors.join('; ') };
    }
    if (!this.conditionRegistry.get(skillName)) {
      return { success: false, error: `Condition '${skillName}' not found after reload` };
    }
    return { success: true };
  }

  /**
   * Get scope for a skill based on its layer
   * - 'user' layer → '[user]'
   * - 'project' layer → project name (from cwd)
   * - 'built-in' layer → '[built-in]'
   */
  private getSkillScope(layer: Layer): string {
    if (layer === 'user') return '[user]';
    if (layer === 'built-in') return '[built-in]';
    // For project skills, use the project name (directory name of cwd)
    return path.basename(process.cwd());
  }

  /**
   * Compute a stable short hash for a skill's wiki content string.
   * Used as the cache value (content→hash) so we can compare without
   * storing full content blobs in the cache file. The wiki module's
   * indexSkills() consumes this as the SkillIndexEntry.contentHash.
   */
  private hashSkillContent(content: string): string {
    return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
  }

  /**
   * Build the {@link WikiDocument} that represents a skill in the wiki
   * "skills" domain. The content (Scope + Name + Description + Keywords) is
   * what gets embedded. This is a PURE DATA value — it carries no wiki
   * module reference; the caller passes it (wrapped in a SkillIndexEntry)
   * to {@link WikiModule.indexSkills}.
   */
  private buildSkillDocument(skill: Skill, layer: Layer): WikiDocument {
    const scope = this.getSkillScope(layer);
    const keywordsStr = skill.keywords.length > 0 ? ` Keywords: ${skill.keywords.join(', ')}` : '';
    const content = `Scope: ${scope}\nName: ${skill.name}\nDescription: ${skill.description}${keywordsStr}`;
    return {
      domain: 'skills',
      title: `${scope}:${skill.name}`,
      content,
      references: []
    };
  }

  /**
   * Build the {@link SkillIndexEntry} for a single skill, or null if the
   * skill is not loaded. The entry is PURE DATA — it carries no wiki
   * reference; the caller passes it to {@link WikiModule.indexSkills},
   * which owns the wiki-DB re-index (cache check, batch diff, embeddings,
   * reindex lock).
   *
   * Replaces the old `indexSkillToWiki(skill, wiki, layer)` which took a
   * WikiModule and directly called wiki.get/prepare/put. That direct call
   * coupled the loader (skill-loading layer) to the wiki module (RAG
   * layer); this pure-data return keeps them decoupled.
   */
  buildSkillIndexEntry(name: string, layer: Layer): SkillIndexEntry | null {
    const skillEntry = this.skills.get(name);
    if (!skillEntry) return null;
    const document = this.buildSkillDocument(skillEntry.skill, layer);
    return { document, contentHash: this.hashSkillContent(document.content) };
  }

  /**
   * Build {@link SkillIndexEntry} entries for ALL currently loaded skills.
   * Pure data — no wiki reference. The caller (agent-repl at startup,
   * /skills build, or the 'skill_reindex' IPC handler in ParentContext)
   * passes the array to {@link WikiModule.indexSkills}, which performs the
   * wiki-DB re-index and holds the reindex lock internally.
   *
   * The loader owns skill discovery + scoping (getSkillScope) + content
   * hashing; the wiki module owns the DB re-index + lock + cache. This
   * split keeps the wiki-DB read-modify-write — and its concurrency lock
   * — entirely inside the wiki module, so the loader never imports or
   * references WikiModule.
   */
  buildAllSkillEntries(): SkillIndexEntry[] {
    const entries: SkillIndexEntry[] = [];
    for (const [, skillEntry] of this.skills) {
      const document = this.buildSkillDocument(skillEntry.skill, skillEntry.layer);
      entries.push({
        document,
        contentHash: this.hashSkillContent(document.content)
      });
    }
    return entries;
  }

  /**
   * Get the layer (user/project/built-in) for a skill
   */
  getSkillLayer(name: string): 'user' | 'project' | 'built-in' | undefined {
    const entry = this.skills.get(name);
    return entry?.layer;
  }
}

/** Main process loader singleton */
export const loader = new Loader();
