// Native ESM dynamic import, deliberately isolated in a plain `.js` module.
//
// tsconfig.json sets `module: "commonjs"`. Compiled that way, TypeScript turns
// `import(x)` into `require(x)` and drops the `webpackIgnore` comment, so every
// community plugin fails to load with `Cannot find module 'clubhouse-plugin://…'`
// (it did from v0.40). webpack.rules.ts now overrides the setting to ES
// modules, but plugin loading shouldn't depend on that override.
//
// webpack parses a `.js` file directly, honors `webpackIgnore` and emits a real
// `import()`. That is safe under the production CSP (no `eval`/`new Function`),
// and Chromium sends the `clubhouse-plugin:` URL to the protocol handler.
// native-import.test.ts guards this.
export function nativeDynamicImport(specifier) {
  return import(/* webpackIgnore: true */ specifier);
}
