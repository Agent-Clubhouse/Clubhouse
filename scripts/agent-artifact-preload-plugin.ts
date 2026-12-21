import webpack, { type Compilation, type Compiler } from 'webpack';
import { rules } from '../webpack.rules';
import { createAsciiOptimization } from '../webpack.optimization';

const NAME = 'AgentArtifactPreloadPlugin';
const ASSET = 'agent-artifact-data.js';

/** A separate compiler emits one asset into the parent, never an entry/chunk in groups.main.
 * In particular it does not inherit Forge's fixed main output filename or renderer HMR client. */
export class AgentArtifactPreloadPlugin {
  apply(compiler: Compiler): void {
    compiler.hooks.thisCompilation.tap(NAME, compilation => {
      compilation.hooks.processAssets.tapPromise({ name: NAME, stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => this.emit(compiler, compilation));
    });
  }

  private emit(parent: Compiler, compilation: Compilation): Promise<void> {
    const secondary = webpack({
      context: parent.context,
      mode: parent.options.mode,
      target: 'electron-preload',
      entry: './src/preload/agent-artifact-data.ts',
      output: { path: parent.options.output.path, filename: ASSET },
      devtool: false,
      cache: false,
      module: { rules },
      resolve: { extensions: ['.js', '.ts'] },
      optimization: { ...createAsciiOptimization(), splitChunks: false, runtimeChunk: false },
    })!;
    // Keep all secondary output in memory. Only the checked asset below reaches app.asar.
    secondary.hooks.shouldEmit.tap(NAME, () => false);
    return new Promise<void>((resolve, reject) => {
      secondary.run((error, stats) => {
        let failure: Error | undefined = error ?? undefined;
        try {
          if (!failure) {
            if (!stats || stats.hasErrors()) throw new Error('Agent artifact preload compilation failed');
            const child = stats.compilation, assets = child.getAssets();
            if (assets.length !== 1 || assets[0].name !== ASSET) throw new Error('Agent artifact preload emitted unexpected assets');
            compilation.emitAsset(ASSET, new webpack.sources.RawSource(assets[0].source.buffer()));
            // Propagate watch dependencies without adding the secondary module/chunk graph.
            for (const file of child.fileDependencies) compilation.fileDependencies.add(file);
            for (const directory of child.contextDependencies) compilation.contextDependencies.add(directory);
            for (const file of child.missingDependencies) compilation.missingDependencies.add(file);
            for (const file of child.buildDependencies) compilation.buildDependencies.add(file);
          }
        } catch (cause) {
          failure = cause instanceof Error ? cause : new Error('Agent artifact preload emission failed');
        }
        secondary.close(closeError => {
          if (failure || closeError) reject(failure ?? closeError);
          else resolve();
        });
      });
    });
  }
}
