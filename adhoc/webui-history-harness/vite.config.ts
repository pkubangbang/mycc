import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * The REUSE contract of this harness.
 *
 * Its whole value is that it does NOT re-implement the chat log: it imports the
 * real modules and components from `../../src/web/src` (relative paths, no
 * aliases, so a reader can see exactly which production files are on screen).
 * That is why `server.fs.allow` points one level up to the repo root — Vite's
 * dev server refuses to serve files outside the project root otherwise, and the
 * production sources genuinely live there.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5199,
    strictPort: true,
    fs: { allow: [repoRoot] }
  },
  resolve: {
    // One copy of Vue/Pinia: the harness and the imported production sources
    // must share the same runtime, or reactivity across the boundary breaks.
    dedupe: ['vue', 'pinia'],
    // CUT THE ENTRY MODULE. Production components import `chatApi` /
    // `isMessageVisible` from `../main`, which is the app ENTRY: it opens a
    // socket, creates a Pinia store and mounts the real shell at module scope.
    // Importing <ChatLog> would therefore mount the production app over this
    // harness (Vue: "already an app instance mounted"). Aliasing the specifier
    // to an inert shim keeps every component intact while removing the side
    // effect — the components themselves are NOT modified.
    alias: [{ find: /^(?:\.{1,2}\/)+main$/, replacement: path.resolve(here, 'src/main-shim.ts') }]
  }
});
