import type { ModuleOptions } from 'webpack';

/** TypeScript keeps ES modules here so webpack can drop unused exports, join modules and split at import(). */
export function createRules(): Required<ModuleOptions>['rules'] {
  return [
    // Add support for native node modules
    {
      // We're specifying native_modules in the test because the asset relocator loader generates a
      // "fake" .node file which is really a cjs file.
      test: /native_modules[/\\].+\.node$/,
      use: 'node-loader',
    },
    {
      test: /[/\\]node_modules[/\\].+\.(m?js|node)$/,
      parser: { amd: false },
      use: {
        loader: '@vercel/webpack-asset-relocator-loader',
        options: {
          outputAssetBase: 'native_modules',
        },
      },
    },
    {
      test: /\.tsx?$/,
      exclude: /(node_modules|\.webpack)/,
      use: {
        loader: 'ts-loader',
        options: {
          transpileOnly: true,
          compilerOptions: { module: 'esnext' },
        },
      },
    },
    {
      test: /\.ttf$/,
      type: 'asset/resource',
    },
    {
      test: /\.md$/,
      type: 'asset/source',
    },
  ];
}

export const rules = createRules();
