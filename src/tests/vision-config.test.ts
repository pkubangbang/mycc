/**
 * vision-config.test.ts - Tests for the provider-aware vision configuration
 *
 * Covers isVisionEnabled() / getVisionModel() resolving the vision model from
 * the correct env var per API provider:
 *   - ollama   → OLLAMA_VISION_MODEL
 *   - deepseek → DEEPSEEK_VISION_MODEL
 *
 * The invariant is the same for both providers: an unset key means vision is
 * OFF. There is no built-in fallback — a vision model exists only because
 * configuration named one. Explicit "none" is the same state as unset.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import { isVisionEnabled, getVisionModel } from '../config.js';

describe('vision config (provider-aware)', () => {
  const saved = {
    provider: process.env.API_PROVIDER,
    ollamaVision: process.env.OLLAMA_VISION_MODEL,
    deepseekVision: process.env.DEEPSEEK_VISION_MODEL
  };

  afterEach(() => {
    // Restore the exact prior environment (including unset).
    restore('API_PROVIDER', saved.provider);
    restore('OLLAMA_VISION_MODEL', saved.ollamaVision);
    restore('DEEPSEEK_VISION_MODEL', saved.deepseekVision);
  });

  function restore(key: string, value: string | undefined): void {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  describe('ollama provider', () => {
    beforeEach(() => {
      process.env.API_PROVIDER = 'ollama';
      delete process.env.DEEPSEEK_VISION_MODEL;
    });

    it('is disabled when OLLAMA_VISION_MODEL is unset (no default)', () => {
      delete process.env.OLLAMA_VISION_MODEL;
      expect(isVisionEnabled()).toBe(false);
    });

    it('is disabled when OLLAMA_VISION_MODEL=none', () => {
      process.env.OLLAMA_VISION_MODEL = 'none';
      expect(isVisionEnabled()).toBe(false);
    });

    it('is enabled when OLLAMA_VISION_MODEL names a model', () => {
      process.env.OLLAMA_VISION_MODEL = 'gemma4:31b-cloud';
      expect(isVisionEnabled()).toBe(true);
      expect(getVisionModel()).toBe('gemma4:31b-cloud');
    });

    it('getVisionModel throws when unset', () => {
      delete process.env.OLLAMA_VISION_MODEL;
      expect(() => getVisionModel()).toThrow(/OLLAMA_VISION_MODEL is not set/);
    });

    it('getVisionModel throws when none', () => {
      process.env.OLLAMA_VISION_MODEL = 'none';
      expect(() => getVisionModel()).toThrow(/OLLAMA_VISION_MODEL=none/);
    });

    it('ignores DEEPSEEK_VISION_MODEL', () => {
      delete process.env.OLLAMA_VISION_MODEL;
      process.env.DEEPSEEK_VISION_MODEL = 'some-vision';
      expect(isVisionEnabled()).toBe(false);
    });
  });

  describe('deepseek provider', () => {
    beforeEach(() => {
      process.env.API_PROVIDER = 'deepseek';
      delete process.env.OLLAMA_VISION_MODEL;
    });

    it('is disabled when DEEPSEEK_VISION_MODEL is unset (no default)', () => {
      delete process.env.DEEPSEEK_VISION_MODEL;
      expect(isVisionEnabled()).toBe(false);
      expect(() => getVisionModel()).toThrow(/DEEPSEEK_VISION_MODEL is not set/);
    });

    it('is disabled when DEEPSEEK_VISION_MODEL=none', () => {
      process.env.DEEPSEEK_VISION_MODEL = 'none';
      expect(isVisionEnabled()).toBe(false);
      expect(() => getVisionModel()).toThrow(/DEEPSEEK_VISION_MODEL=none/);
    });

    it('honours an explicit DEEPSEEK_VISION_MODEL', () => {
      process.env.DEEPSEEK_VISION_MODEL = 'a-deepseek-vision-model';
      expect(isVisionEnabled()).toBe(true);
      expect(getVisionModel()).toBe('a-deepseek-vision-model');
    });

    it('does not fall back to an OLLAMA_VISION_MODEL set in the environment', () => {
      // Isolation intent: the DeepSeek path must read ONLY its own key, so a
      // stale Ollama value in the same process must not enable vision.
      process.env.OLLAMA_VISION_MODEL = 'gemma4:31b-cloud';
      delete process.env.DEEPSEEK_VISION_MODEL;
      expect(isVisionEnabled()).toBe(false);
      expect(() => getVisionModel()).toThrow(/DEEPSEEK_VISION_MODEL is not set/);
    });
  });
});
