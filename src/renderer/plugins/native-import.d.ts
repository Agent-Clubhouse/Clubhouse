import type { PluginModule } from '../../shared/plugin-types';

/**
 * Perform a genuine native ESM dynamic `import()` of `specifier`.
 *
 * Implemented in plain JavaScript (native-import.js) so no TypeScript module
 * setting can turn the `import()` into a `require()`. See that file's header.
 */
export function nativeDynamicImport(specifier: string): Promise<PluginModule>;
