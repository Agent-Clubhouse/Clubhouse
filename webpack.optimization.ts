import type { Configuration } from 'webpack';
import MinimizerPlugin from 'minimizer-webpack-plugin';

/** Keep V8 bundle sources in one-byte strings, preserving Unicode at runtime.
 * Preload inherits renderer optimization; webpack still only minifies production.
 */
export function createAsciiOptimization(): Configuration['optimization'] {
  return {
    minimizer: [new MinimizerPlugin({
      terserOptions: { format: { ascii_only: true } },
    })],
  };
}
