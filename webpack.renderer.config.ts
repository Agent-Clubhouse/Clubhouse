import { createAsciiOptimization } from './webpack.optimization';
import type { Configuration } from 'webpack';
import CopyWebpackPlugin from 'copy-webpack-plugin';

import { createRules } from './webpack.rules';

const rendererRules = createRules('esnext');
import { createRendererPlugins } from './webpack.plugins';

// Monaco editor ships its own CSS — use a simpler loader without PostCSS
rendererRules.push({
  test: /\.css$/,
  include: /node_modules[/\\]monaco-editor/,
  use: [
    { loader: 'style-loader' },
    { loader: 'css-loader' },
  ],
});

// Application CSS with PostCSS (Tailwind, etc.)
rendererRules.push({
  test: /\.css$/,
  exclude: /node_modules[/\\]monaco-editor/,
  use: [
    { loader: 'style-loader' },
    { loader: 'css-loader' },
    { loader: 'postcss-loader' },
  ],
});

// Preload has always copied these shims too; share only the copy plugin,
// not renderer-only Monaco hooks, with its configuration.
export const rendererAssetPlugins = [
  new CopyWebpackPlugin({ patterns: [{ from: 'src/renderer/shims', to: 'shims' }] }),
];

export const rendererConfig: Configuration = {
  optimization: createAsciiOptimization(),
  module: {
    rules: rendererRules,
  },
  plugins: [
    ...createRendererPlugins(),
    ...rendererAssetPlugins,
  ],
  resolve: {
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.css'],
    alias: {
      'monaco-editor': 'monaco-editor/esm/vs/editor/editor.api',
    },
  },
};
