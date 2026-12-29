// Injected at build time by vite.config.ts (`define`).
declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string;

/** major.minor from package.json, patch = git commit count: goes up with every commit. */
export const APP_VERSION: string = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev';
/** Short hash of the commit the app was built from ('' when unknown). */
export const APP_COMMIT: string = typeof __APP_COMMIT__ !== 'undefined' ? __APP_COMMIT__ : '';
