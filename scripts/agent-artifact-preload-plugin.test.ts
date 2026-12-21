import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Compilation, Compiler, Configuration } from 'webpack';
const f = vi.hoisted(() => ({ webpack: vi.fn(), run: vi.fn(), close: vi.fn(), shouldEmit: vi.fn(), stats: { hasErrors: vi.fn(), compilation: {
  getAssets: vi.fn(), fileDependencies: new Set<string>(), contextDependencies: new Set<string>(), missingDependencies: new Set<string>(), buildDependencies: new Set<string>(),
} } }));
vi.mock('webpack', () => ({ default: Object.assign(f.webpack, {
  Compilation: { PROCESS_ASSETS_STAGE_ADDITIONAL: 0 }, sources: { RawSource: class { constructor(readonly bytes: Buffer) {} } },
}) }));
vi.mock('../webpack.optimization', () => ({ createAsciiOptimization: () => ({ minimizer: ['ascii-test'] }) }));
import { AgentArtifactPreloadPlugin } from './agent-artifact-preload-plugin';
let emit: () => Promise<void>;
let parent: Compiler;
let compilation: Compilation;
beforeEach(() => {
  f.webpack.mockReturnValue({ hooks: { shouldEmit: { tap: f.shouldEmit } }, run: f.run, close: f.close });
  f.stats.hasErrors.mockReturnValue(false); f.stats.compilation.getAssets.mockReturnValue([{ name: 'agent-artifact-data.js', source: { buffer: () => Buffer.from('guest-only') } }]);
  f.stats.compilation.fileDependencies = new Set(['guest.ts']); f.stats.compilation.contextDependencies.clear(); f.stats.compilation.missingDependencies.clear(); f.stats.compilation.buildDependencies.clear();
  f.run.mockImplementation((callback: (error: Error | null, stats: typeof f.stats) => void) => callback(null, f.stats));
  f.close.mockImplementation((callback: (error?: Error) => void) => callback());
  compilation = { hooks: { processAssets: { tapPromise: (_options: unknown, callback: () => Promise<void>) => { emit = callback; } } },
    emitAsset: vi.fn(), fileDependencies: new Set(), contextDependencies: new Set(), missingDependencies: new Set(), buildDependencies: new Set(),
  } as unknown as Compilation;
  parent = { context: '/checkout', options: { mode: 'production', entry: { main: { import: ['./src/main/index.ts'] } }, output: { path: '/bundle', filename: 'index.js' } },
    hooks: { thisCompilation: { tap: (_name: string, callback: (value: Compilation) => void) => callback(compilation) } },
  } as unknown as Compiler;
});
describe('standalone artifact preload asset', () => {
  it('uses a separate preload compiler and leaves the main entry/output/graph alone', async () => {
    const before = JSON.stringify(parent.options);
    new AgentArtifactPreloadPlugin().apply(parent); await emit();
    const options = f.webpack.mock.calls[0][0] as Configuration;
    expect(options.target).toBe('electron-preload'); expect(options.entry).toBe('./src/preload/agent-artifact-data.ts');
    expect(options.output).toEqual({ path: '/bundle', filename: 'agent-artifact-data.js' });
    expect(options.optimization).toEqual({ minimizer: ['ascii-test'], splitChunks: false, runtimeChunk: false });
    expect(f.shouldEmit.mock.calls[0][1]()).toBe(false);
    expect(compilation.emitAsset).toHaveBeenCalledExactlyOnceWith('agent-artifact-data.js', expect.objectContaining({ bytes: Buffer.from('guest-only') }));
    expect(JSON.stringify(parent.options)).toBe(before); expect(compilation.fileDependencies.has('guest.ts')).toBe(true); expect(f.close).toHaveBeenCalledTimes(1);
  });
  it('fails closed on secondary errors or extra output and always closes the compiler', async () => {
    f.stats.compilation.getAssets.mockReturnValue([{ name: 'index.js', source: { buffer: () => Buffer.from('wrong') } }]);
    new AgentArtifactPreloadPlugin().apply(parent);
    await expect(emit()).rejects.toThrow('unexpected assets'); expect(compilation.emitAsset).not.toHaveBeenCalled(); expect(f.close).toHaveBeenCalledTimes(1);
  });
});
