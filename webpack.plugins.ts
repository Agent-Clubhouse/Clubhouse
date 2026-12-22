import type IForkTsCheckerWebpackPlugin from 'fork-ts-checker-webpack-plugin';
import type IMonacoWebpackPlugin from 'monaco-editor-webpack-plugin';

/**
 * Raise the worker heap above the 2048 MB default so local and dispatch-only
 * webpack builds don't OOM as the TypeScript program grows.
 */
export const FORK_TS_CHECKER_OPTIONS = {
  logger: 'webpack-infrastructure' as const,
  typescript: {
    memoryLimit: 4096,
  },
};

/** Only an explicitly gated CI workflow can replace the in-build checker. */
export function createTypecheckPlugins(env: NodeJS.ProcessEnv = process.env) {
  if (env.CI === 'true' && env.CLUBHOUSE_STANDALONE_TYPECHECK === '1') return [];
  const ForkTsCheckerWebpackPlugin: typeof IForkTsCheckerWebpackPlugin = require('fork-ts-checker-webpack-plugin');
  return [new ForkTsCheckerWebpackPlugin(FORK_TS_CHECKER_OPTIONS)];
}

export function createRendererPlugins(env: NodeJS.ProcessEnv = process.env) {
  // Main and preload never need Monaco's worker generation or module hooks.
  const MonacoWebpackPlugin: typeof IMonacoWebpackPlugin = require('monaco-editor-webpack-plugin');
  return [
    ...createTypecheckPlugins(env),
    new MonacoWebpackPlugin({
      languages: [
        'typescript', 'javascript', 'markdown', 'json', 'html', 'css',
        'python', 'go', 'rust', 'java', 'kotlin', 'swift', 'csharp',
        'yaml', 'xml', 'shell', 'sql', 'cpp',
      ],
      features: [
        'bracketMatching', 'find', 'folding', 'clipboard', 'multicursor',
        'wordHighlighter', 'hover', 'suggest', 'comment', 'indentation',
        'wordOperations', 'cursorUndo', 'smartSelect',
      ],
    }),
  ];
}
