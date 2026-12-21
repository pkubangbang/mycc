/**
 * mock-context.ts - Comprehensive AgentContext mocking utilities
 *
 * This file provides standardized mock factories for AgentContext and its modules.
 * Use these utilities to create consistent, type-safe mocks across all test files.
 */

import { vi } from 'vite-plus/test';
import type {
  AgentContext,
  CoreModule,
  TodoModule,
  MailModule,
  SkillModule,
  IssueModule,
  BgModule,
  TeamModule,
  WikiModule,
  PeerModule
} from '../../types.js';
import { visionDescription } from './vision-fixtures.js';

// ============================================================================
// Mock Factories
// ============================================================================

/**
 * Create a mock CoreModule with optional overrides
 */
export function createMockCore(overrides: Partial<CoreModule> = {}): CoreModule {
  return {
    getWorkDir: vi.fn(() => process.cwd()),
    setWorkDir: vi.fn(),
    getName: vi.fn(() => 'test-agent'),
    brief: vi.fn(),
    verbose: vi.fn(),
    question: vi.fn(async () => ({ question: '', answer: 'test response', reason: '', source: 'user' as const })),
    webSearch: vi.fn(async () => []),
    webFetch: vi.fn(async () => ({ title: '', url: '', content: '', links: [] })),
    imgDescribe: vi.fn(async () => visionDescription('image description')),
    readPictureCached: vi.fn(async () => ({ pairs: [], cacheToken: 'token' })),
    requestGrant: vi.fn(async () => ({ approved: true })),
    requestExternalPathAccess: vi.fn(async (_tool, path) => ({ approved: true, resolvedPath: path })),
    addExternalAutoGrant: vi.fn(),
    getMode: vi.fn(() => 'normal' as const),
    getAuto: vi.fn(() => false),
    setAuto: vi.fn(),
    getAutoCommitBranches: vi.fn(() => [] as string[]),
    addAutoCommitBranches: vi.fn(() => []),
    removeAutoCommitBranches: vi.fn(() => []),
    clearAutoCommitBranches: vi.fn(() => []),
    effectiveAutoCommitBranches: vi.fn(() => [] as string[]),
    getMindmap: vi.fn(() => null),
    isPlainOutput: vi.fn(() => false),
    setMindmap: vi.fn(),
    getConfusionIndex: vi.fn(() => 0),
    increaseConfusionIndex: vi.fn(),
    resetConfusionIndex: vi.fn(),
    escAware: vi.fn() as unknown as CoreModule['escAware'],
    ...overrides
  };
}

/**
 * Create a mock TodoModule with optional overrides
 */
export function createMockTodo(overrides: Partial<TodoModule> = {}): TodoModule {
  return {
    createTodo: vi.fn(() => ({ id: 1, name: 'test', done: false, hash: 'abcdef01' })),
    updateTodo: vi.fn(() => ({ id: 1, name: 'test', done: true, hash: 'abcdef01' })),
    printTodoList: vi.fn(() => 'No todos.'),
    hasOpenTodo: vi.fn(() => false),
    clear: vi.fn(),
    getItems: vi.fn(() => []),
    pinTodo: vi.fn(() => null),
    findByPreviousHash: vi.fn(() => null),
    getPreventStopTodos: vi.fn(() => []),
    ...overrides
  };
}

/**
 * Create a mock MailModule with optional overrides
 */
export function createMockMail(overrides: Partial<MailModule> = {}): MailModule {
  return {
    hasNewMails: vi.fn(() => false),
    appendMail: vi.fn(),
    collectMails: vi.fn(() => []),
    listMails: vi.fn(() => []),
    peekMails: vi.fn(() => []),
    listReadMails: vi.fn(() => []),
    clearUnread: vi.fn(),
    ...overrides
  };
}

/**
 * Create a mock SkillModule with optional overrides
 */
export function createMockSkill(overrides: Partial<SkillModule> = {}): SkillModule {
  return {
    loadSkills: vi.fn(async () => {}),
    listSkills: vi.fn(() => []),
    getSkill: vi.fn(() => undefined),
    listAllTools: vi.fn(() => []),
    compileCondition: vi.fn(async () => ({})),
    replaceCondition: vi.fn(async () => ({ success: true })),
    buildSkillIndexEntry: vi.fn(() => null),
    buildAllSkillEntries: vi.fn(() => []),
    ...overrides
  };
}

/**
 * Create a mock IssueModule with optional overrides
 */
export function createMockIssue(overrides: Partial<IssueModule> = {}): IssueModule {
  return {
    createIssue: vi.fn(async () => 1),
    getIssue: vi.fn(async () => undefined),
    listIssues: vi.fn(async () => []),
    printIssues: vi.fn(async () => ''),
    printIssue: vi.fn(async () => ''),
    claimIssue: vi.fn(async () => true),
    closeIssue: vi.fn(async () => {}),
    addComment: vi.fn(async () => {}),
    createBlockage: vi.fn(async () => {}),
    removeBlockage: vi.fn(async () => {}),
    publishIssue: vi.fn(async () => true),
    releaseIssuesOwnedBy: vi.fn().mockResolvedValue([]),
    clearAll: vi.fn(),
    ...overrides
  };
}

/**
 * Create a mock BgModule with optional overrides
 */
export function createMockBg(overrides: Partial<BgModule> = {}): BgModule {
  return {
    runCommand: vi.fn(async () => 1),
    printBgTasks: vi.fn(async () => ''),
    hasRunningBgTasks: vi.fn(async () => false),
    killTask: vi.fn(async () => {}),
    killAllRunning: vi.fn(async () => {}),
    getTask: vi.fn(() => undefined),
    waitForTasks: vi.fn(async () => ({ reason: 'completed' as const })),
    ...overrides
  };
}

/**
 * Create a mock TeamModule with optional overrides
 */
export function createMockTeam(overrides: Partial<TeamModule> = {}): TeamModule {
  return {
    createTeammate: vi.fn(async () => ''),
    getTeammate: vi.fn(() => undefined),
    listTeammates: vi.fn(() => []),
    getTeammateEtaDeadline: vi.fn(() => undefined),
    awaitTeammates: vi.fn(async () => 'all done' as const),
    printTeam: vi.fn(() => ''),
    removeTeammate: vi.fn(),
    dismissTeam: vi.fn(),
    mailTo: vi.fn(),
    broadcast: vi.fn(),
    beginWaitLedger: vi.fn(),
    endWaitInterval: vi.fn(),
    getWaitPhaseEnds: vi.fn(() => []),
    continueWaitInterval: vi.fn(() => 0),
    ownsWaitInterval: vi.fn(() => true),
    getLostHistory: vi.fn(() => []),
    handlePendingQuestions: vi.fn(async () => {}),
    ...overrides
  };
}

/**
 * Create a mock WikiModule with optional overrides
 */
export function createMockWiki(overrides: Partial<WikiModule> = {}): WikiModule {
  return {
    prepare: vi.fn(async () => ({ accepted: true, hash: 'test-hash' })),
    put: vi.fn(async () => ({ success: true, hash: 'test-hash' })),
    get: vi.fn(async () => []),
    getByDomain: vi.fn(async () => []),
    batchPut: vi.fn(async () => []),
    delete: vi.fn(async () => true),
    getWAL: vi.fn(async () => []),
    appendWAL: vi.fn(async () => {}),
    rebuild: vi.fn(async () => ({ success: true, documentsProcessed: 0, errors: [] })),
    listDomains: vi.fn(async () => []),
    getDomain: vi.fn(async () => undefined),
    registerDomain: vi.fn(async () => {}),
    indexSkills: vi.fn(async () => {}),
    ...overrides
  };
}

/**
 * Create a mock PeerModule with optional overrides.
 *
 * Defaults mirror the NoopPeerModule: no identities, no channels, never fresh,
 * no active channel. Tests that exercise peer-driven behavior (autofly gate,
 * todo nudge, /channel) override hasActiveChannel / listChannels / etc.
 */
export function createMockPeer(overrides: Partial<PeerModule> = {}): PeerModule {
  return {
    listIdentities: vi.fn(() => []),
    isFresh: vi.fn(() => false),
    listChannels: vi.fn(() => []),
    joinChannel: vi.fn(() => ({ joined: false })),
    sendMail: vi.fn(() => false),
    sendPeerMail: vi.fn(() => false),
    hasActiveChannel: vi.fn(() => false),
    hasChannelWith: vi.fn(() => false),
    getChannelJoinFailures: vi.fn(() => new Map()),
    start: vi.fn(),
    stop: vi.fn(),
    getSelfSessionId: vi.fn(() => ''),
    recordBrief: vi.fn(),
    getBriefs: vi.fn(() => []),
    getLatestHeartbeat: vi.fn(() => null),
    getPid: vi.fn(() => null),
    setOnChannelJoin: vi.fn(),
    setOnTombstone: vi.fn(),
    ...overrides
  };
}

// ============================================================================
// Full Context Mocks
// ============================================================================

/**
 * Options for creating a mock AgentContext
 */
export interface MockContextOptions {
  workdir?: string;
  core?: Partial<CoreModule>;
  todo?: Partial<TodoModule>;
  mail?: Partial<MailModule>;
  skill?: Partial<SkillModule>;
  issue?: Partial<IssueModule>;
  bg?: Partial<BgModule>;
  team?: Partial<TeamModule>;
  wiki?: Partial<WikiModule>;
  peer?: Partial<PeerModule>;
}

/**
 * Create a complete mock AgentContext with sensible defaults.
 *
 * @param options - Override specific module functions or provide custom workdir
 * @returns A fully typed AgentContext mock
 *
 * @example
 * // Basic usage
 * const ctx = createMockContext();
 *
 * @example
 * // With custom workdir
 * const ctx = createMockContext({ workdir: '/tmp/test-dir' });
 *
 * @example
 * // With custom core behavior
 * const ctx = createMockContext({
 *   core: {
 *     brief: vi.fn(() => 'Brief output'),
 *   }
 * });
 */
export function createMockContext(options: MockContextOptions = {}): AgentContext {
  const workdir = options.workdir ?? process.cwd();

  return {
    core: createMockCore({
      getWorkDir: () => workdir,
      ...options.core
    }),
    todo: createMockTodo(options.todo),
    mail: createMockMail(options.mail),
    skill: createMockSkill(options.skill),
    issue: createMockIssue(options.issue),
    bg: createMockBg(options.bg),
    team: createMockTeam(options.team),
    wiki: createMockWiki(options.wiki),
    peer: createMockPeer(options.peer)
  };
}

/**
 * Create a minimal mock AgentContext with only core module.
 * Useful for tests that don't need the full context.
 */
export function createMinimalMockContext(workdir?: string): AgentContext {
  return {
    core: createMockCore({ getWorkDir: () => workdir ?? process.cwd() }),
    todo: {} as TodoModule,
    mail: {} as MailModule,
    skill: {} as SkillModule,
    issue: {} as IssueModule,
    bg: {} as BgModule,
    team: {} as TeamModule,
    wiki: {} as WikiModule,
    peer: createMockPeer()
  };
}
