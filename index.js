/**
 * Host entry for `@local/dsh-timewindow-runner`.
 *
 * The runtime modules live in `src/host/*.ts` with their types inline; the
 * plugin loader resolves this `.js` entry and Node strips the annotations, so
 * the bundle needs no build step. The browser half is `src/web/client.js`.
 */
export { apply, inject, name } from './src/host/index.ts';