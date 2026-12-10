/**
 * main-shim.ts — the harness's stand-in for the production `src/web/src/main.ts`.
 *
 * WHY IT IS NEEDED. Several production components (ChatLog.vue, ChatInput.vue,
 * CardItem.vue, QuestionDock.vue, StatusBar.vue) import `chatApi` (and
 * `isMessageVisible`) straight from `../main`. `main.ts` is the app ENTRY: at
 * module scope it opens a socket, builds a Pinia store and calls
 * `createApp(App).mount('#app')`. Re-using a component therefore drags the whole
 * live app in, and its bootstrap mounts the production shell OVER the harness
 * root (Vue: "There is already an app instance mounted on the host container").
 *
 * The harness only needs the two symbols, and it must NOT talk to a server, so
 * `vite.config.ts` aliases '../main' → this file. Every method is a no-op: a
 * scenario is replayed locally, never sent.
 */
import type { ChatMessage } from '../../../src/web/src/types';

/** Same surface callers use; every call is inert in the harness. */
export const chatApi = {
  sendInput: (): void => {},
  sendSteer: (): void => {},
  sendCardResponse: (): void => {},
  sendAuto: (): void => {},
  sendMagicQuery: (): void => {},
  requestAutoCommitList: (): void => {},
  expireSubmitted: (): void => {},
  sendRetry: (): void => {},
  resolveSteering: (): void => {},
  exit: (): void => {},
  restartWebui: (): void => {}
};

/**
 * Visibility rule, mirroring the production one (labelled rows and user-facing
 * content always show; unlabelled raw logs only in verbose mode). Copied HERE
 * rather than imported so the harness never pulls main.ts back in — and it is
 * the only piece of production logic this shim restates.
 */
export function isMessageVisible(msg: ChatMessage, verboseLogs: boolean): boolean {
  if (verboseLogs) return true;
  if (msg.type === 'user' || msg.type === 'prompt') return true;
  if (msg.type === 'card') return true;
  if (msg.label) return true;
  if (msg.type === 'result') return true;
  return false;
}
