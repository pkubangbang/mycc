/**
 * env.d.ts — the harness's ambient module declarations.
 *
 * The harness compiles as its own TS project (`type: module`, no vue-tsc
 * include), so the two non-TS imports it makes need declarations here:
 *
 *   *.vue  — the SFCs it re-uses from src/web/src (a single .vue file is a
 *            component module; without this, `Cannot find module './App.vue'`).
 *   *.css  — the production stylesheet it imports for the design tokens.
 *
 * Both are deliberately loose (`any` / empty) : the harness is a test surface,
 * and the production sources keep their own typing.
 */
declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}

declare module '*.css';
