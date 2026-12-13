/* Build-time constants for the test run. `vite.config.ts` injects these through `define`, but Vitest
 * never loads that file and its SSR transform does not apply `define` to them, hence a setup file. */
declare global {
  var __NC_WEB_COMMIT__: string | null;
}

globalThis.__NC_WEB_COMMIT__ = '0123456789abcdef0123456789abcdef01234567';

export {};
