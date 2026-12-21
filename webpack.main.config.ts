import { createAsciiOptimization } from './webpack.optimization';
import type { Configuration } from 'webpack';
import CopyWebpackPlugin from 'copy-webpack-plugin';
import { DefinePlugin } from 'webpack';
import path from 'path';

import { rules } from './webpack.rules';
import { createTypecheckPlugins } from './webpack.plugins';
import { resolveBuildSha } from './scripts/build-sha';
import { createBundleFactsPlugins } from './scripts/main-bundle-facts';

export const mainConfig: Configuration = {
  optimization: createAsciiOptimization(),
  entry: {
    index: './src/main/index.ts',
    // A separate minimal sandbox preload, without the app renderer/HMR bootstrap.
    'agent-artifact-data': './src/preload/agent-artifact-data.ts',
  },
  module: {
    rules,
  },
  plugins: [
    ...createTypecheckPlugins(),
    // The build commit for feedback reports (src/main/build-info.ts, #2098).
    new DefinePlugin({ __CLUBHOUSE_BUILD_SHA__: JSON.stringify(resolveBuildSha()) }),
    new CopyWebpackPlugin({
      patterns: [
        {
          from: path.resolve(__dirname, 'src/main/services/clubhouse-mcp/bridge/clubhouse-mcp-bridge.js'),
          to: 'bridge/clubhouse-mcp-bridge.js',
        },
        {
          from: path.resolve(__dirname, 'src/main/services/cli/clubhouse-cli.js'),
          to: 'cli/clubhouse-cli.js',
        },
        {
          from: path.resolve(__dirname, 'assets/icon.png'),
          to: 'icon.png',
        },
      ],
    }),
    // CI only: what the chunk guards check, from the build that is tested (#5453).
    ...createBundleFactsPlugins(),
  ],
  resolve: {
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.css', '.json'],
    alias: {
      // Native FFI for the Copilot SDK's in-process transport, which we don't use.
      // Left alone, it emits koffi.node into the bundle (docs/copilot-sdk-driver.md).
      koffi: false,
      // v2 defaults to native hosting. This app explicitly attaches over TCP;
      // exclude the unused FFI host implementation as well as its dependency.
      [path.resolve(__dirname, 'node_modules/@microsoft/copilot-sdk/dist/ffiRuntimeHost.js')]: false,
    },
  },
  externals: [
    { 'node-pty': 'commonjs node-pty', 'clubhouse-file-save-native': 'commonjs clubhouse-file-save-native' },
    // Runtime artifacts are resolved only by SDK-owned hosts, never by our TCP
    // attachment. Keep both package generations out of the app's bundle.
    ({ request }, callback) => {
      if (request && /^@(?:microsoft|github)\/copilot-sdk-/.test(request)) return callback(null, `commonjs ${request}`);
      callback();
    },
  ],
};
