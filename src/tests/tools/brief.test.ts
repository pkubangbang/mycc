/**
 * brief.test.ts - Tests for the brief tool
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { briefTool } from '../../tools/brief.js';

import type { AgentContext } from '../../types.js';
import { createMockContext, createTempDir, removeTempDir, runTool, testSignal } from './test-utils.js';
describe('briefTool', () => {
  let tempDir: string;
  let ctx: AgentContext;

  beforeEach(() => {
    tempDir = createTempDir();
    ctx = createMockContext(tempDir);
    vi.clearAllMocks();
  });

  afterEach(() => {
    removeTempDir(tempDir);
  });

  describe('happy path', () => {
    it('should send simple message and return the success result', () => {
      const result = runTool(briefTool, ctx, { message: 'Task completed', confidence: 10 }, testSignal);

      // The success line ends with a period: the loop may append the plan-scope
      // reflection to it in plan mode (see src/loop/plan-scope.ts).
      expect(result).toBe('OK.');
      expect(ctx.core.brief).toHaveBeenCalledWith('info', 'brief', 'Task completed', 'confidence: 100%');
    });

    it('should record the brief into the peer heartbeat via recordBrief', () => {
      runTool(briefTool, ctx, { message: 'Task completed', confidence: 10 }, testSignal);
      // The brief tool must forward message + confidence to the peer heartbeat
      // so the `peers` tool can surface this instance's progress.
      expect(ctx.peer.recordBrief).toHaveBeenCalledWith('Task completed', 10);
    });

    it('should not call recordBrief before validating inputs (empty message)', () => {
      runTool(briefTool, ctx, { message: '', confidence: 10 }, testSignal);
      expect(ctx.peer.recordBrief).not.toHaveBeenCalled();
    });
  });

  describe('edge cases', () => {
    it('should return error for empty string message', () => {
      const result = runTool(briefTool, ctx, { message: '' }, testSignal);

      expect(result).toBe('Error: message parameter is required and must be a string');
      expect(ctx.core.brief).not.toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('should return error for missing message parameter', () => {
      const result = runTool(briefTool, ctx, { confidence: 10 }, testSignal);

      expect(result).toBe('Error: message parameter is required and must be a string');
      expect(ctx.core.brief).not.toHaveBeenCalled();
    });

    it('should return error for missing confidence parameter', () => {
      const result = runTool(briefTool, ctx, { message: 'test' }, testSignal);

      expect(result).toContain('Error: confidence parameter is required and must be a number between 0 and 10');
      // The prescriptive tail tells the LLM how to repair the call in one retry.
      expect(result).toContain('brief(message="<status>", confidence=7)');
      expect(ctx.core.brief).not.toHaveBeenCalled();
    });
  });

  describe('tool metadata and integration', () => {
    it('should have correct tool name', () => {
      expect(briefTool.name).toBe('brief');
    });

    it('should have correct scope (main and child)', () => {
      expect(briefTool.scope).toEqual(['main', 'child']);
    });

    it('should require message parameter', () => {
      expect(briefTool.input_schema.required).toContain('message');
    });

    it('should require confidence parameter', () => {
      expect(briefTool.input_schema.required).toContain('confidence');
    });

    it('states the brief/todo boundary: undone work goes to the todo list', () => {
      // The description is the ONLY brief teaching a teammate receives (the
      // lead's `## Briefs` section is lead-only). It must name the todo tools a
      // CHILD can actually call: todo_pinning is main-only, todo_create and
      // todo_update are ['main', 'child'].
      expect(briefTool.description).toContain('todo_create');
      expect(briefTool.description).toContain('todo_update');
      expect(briefTool.description).not.toContain('todo_pinning');
    });

    it('should update confusion index based on confidence', () => {
      // High confidence (10) should reduce confusion (delta = 8 - 10 = -2)
      runTool(briefTool, ctx, { message: 'test', confidence: 10 }, testSignal);
      expect(ctx.core.increaseConfusionIndex).toHaveBeenCalledWith(-2);

      // Low confidence (5) should increase confusion (delta = 8 - 5 = 3)
      runTool(briefTool, ctx, { message: 'test', confidence: 5 }, testSignal);
      expect(ctx.core.increaseConfusionIndex).toHaveBeenCalledWith(3);
    });
  });
});
