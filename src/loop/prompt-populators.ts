/**
 * prompt-populators.ts - DEPRECATED import path, kept as a thin re-export.
 *
 * The populators used to live in this one 692-line module. They now each have
 * a file under `src/loop/populators/` (see `./populators/index.js`, which is
 * the real barrel). This file remains only so any older import specifier keeps
 * resolving; new code should import from `./populators/index.js` directly.
 */

export * from './populators/index.js';
