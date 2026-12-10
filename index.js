/**
 * Host entry for `@local/dsh-timewindow-runner`.
 *
 * The TypeScript sources live in `src/`; the compiled JavaScript in `dist/`
 * is what the loader runs. Compiled output is committed to the repository
 * (regenerate with `npm run build`; `npm test` rebuilds it first) because an
 * installed bundle lives under the profile's `node_modules`, where Node
 * refuses type stripping (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).
 * Shipping `dist/` also means a git install needs no build permission.
 * The browser half is `src/web/client.js`.
 */
export { apply, inject, name } from './dist/host/index.js';
