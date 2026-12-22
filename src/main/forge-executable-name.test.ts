import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Compiler, Configuration } from 'webpack';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import { createTypeScriptWorkerConfig } from 'fork-ts-checker-webpack-plugin/lib/typescript/type-script-worker-config';

import forgeConfig, { packagerExecutableName } from '../../forge.config';
import { mainConfig } from '../../webpack.main.config';
import { rendererConfig, rendererAssetPlugins } from '../../webpack.renderer.config';
import { createRendererPlugins, createTypecheckPlugins, FORK_TS_CHECKER_OPTIONS } from '../../webpack.plugins';

/**
 * Regression coverage for #1833: `executableName` doubles as
 * `CFBundleDisplayName` on macOS and overrode the explicit "Clubhouse" display
 * name, leaving Finder showing a lowercase "clubhouse" while the menu bar
 * (driven by `CFBundleName`) showed "Clubhouse". The lowercase binary name is
 * only required by Linux `.deb`/`.rpm` packaging.
 */
describe('packagerExecutableName', () => {
  it('emits the lowercase binary name on Linux, where .deb/.rpm require it', () => {
    expect(packagerExecutableName('linux')).toEqual({ executableName: 'clubhouse' });
  });

  it('leaves executableName unset on macOS so CFBundleDisplayName stays "Clubhouse"', () => {
    expect(packagerExecutableName('darwin')).toEqual({});
    expect(packagerExecutableName('darwin')).not.toHaveProperty('executableName');
  });

  it('leaves executableName unset on Windows', () => {
    expect(packagerExecutableName('win32')).toEqual({});
    expect(packagerExecutableName('win32')).not.toHaveProperty('executableName');
  });
});

describe('forge packagerConfig branding', () => {
  const packagerConfig = forgeConfig.packagerConfig;

  it('brands the bundle "Clubhouse" via both CFBundleName and CFBundleDisplayName', () => {
    // packagerConfig.name becomes CFBundleName (the menu bar); extendInfo
    // supplies CFBundleDisplayName (Finder, Get Info, the Dock).
    expect(packagerConfig.name).toBe('Clubhouse');
    expect(packagerConfig.extendInfo).toMatchObject({ CFBundleDisplayName: 'Clubhouse' });
  });

  it('derives executableName from the build platform', () => {
    expect(packagerConfig.executableName).toBe(
      packagerExecutableName(process.platform).executableName,
    );
  });
});

describe('webpack target plugins and the standalone typecheck gate', () => {
  const names = (plugins: Configuration['plugins']) => (plugins ?? []).map(plugin => plugin?.constructor.name);

  it.each([
    {},
    { CI: 'true' }, // Dispatch-only stable-candidate stays unmarked.
    { CLUBHOUSE_STANDALONE_TYPECHECK: '1' }, // A local start keeps feedback.
    { CI: 'false', CLUBHOUSE_STANDALONE_TYPECHECK: '1' },
    { CI: 'true', CLUBHOUSE_STANDALONE_TYPECHECK: '0' },
  ])('retains developer/typecheck feedback without both explicit CI signals: %j', env => {
    expect(names(createTypecheckPlugins(env))).toEqual(['ForkTsCheckerWebpackPlugin']);
    expect(names(createRendererPlugins(env))).toEqual(['ForkTsCheckerWebpackPlugin', 'MonacoEditorWebpackPlugin']);
  });

  it('skips only the redundant checker in marked CI, retaining Monaco in the renderer', () => {
    const env = { CI: 'true', CLUBHOUSE_STANDALONE_TYPECHECK: '1' };
    expect(createTypecheckPlugins(env)).toEqual([]);
    expect(names(createRendererPlugins(env))).toEqual(['MonacoEditorWebpackPlugin']);
  });

  it('keeps Monaco renderer-only and preserves the preload copy and hot-emitter plugins', () => {
    const plugin = forgeConfig.plugins?.find(candidate => candidate instanceof WebpackPlugin);
    if (!(plugin instanceof WebpackPlugin)) throw new Error('Forge webpack plugin missing');
    const renderer = plugin.config.renderer;
    if (Array.isArray(renderer)) throw new Error('Expected the single renderer webpack config');
    expect(renderer.config).toBe(rendererConfig);
    const entry = renderer.entryPoints.find(candidate => candidate.name === 'main_window');
    if (!entry || !('preload' in entry) || !entry.preload?.config) throw new Error('Main window preload webpack config missing');
    const preload = entry.preload.config;
    if (typeof preload !== 'object' || preload === null || Array.isArray(preload)) throw new Error('Expected the inline preload webpack config');
    expect(names(mainConfig.plugins)).not.toContain('MonacoEditorWebpackPlugin');
    expect(names(rendererConfig.plugins)).toContain('MonacoEditorWebpackPlugin');
    expect(names(preload.plugins)).not.toContain('MonacoEditorWebpackPlugin');
    expect(names(preload.plugins)).toContain('NormalModuleReplacementPlugin');
    for (const assetPlugin of rendererAssetPlugins) {
      expect(rendererConfig.plugins).toContain(assetPlugin);
      expect(preload.plugins).toContain(assetPlugin);
    }
  });

  it('uses the same project tsconfig and semantic diagnostics as the standalone tsc gate', () => {
    const root = path.resolve(__dirname, '../..');
    const checker = createTypeScriptWorkerConfig({ options: { context: root } } as Compiler, FORK_TS_CHECKER_OPTIONS.typescript);
    expect(checker.memoryLimit).toBe(4096);
    expect(checker.configFile).toBe(path.join(root, 'tsconfig.json'));
    expect(checker.context).toBe(root);
    expect(checker.configOverwrite).toEqual({});
    expect(checker.diagnosticOptions).toEqual({ semantic: true, syntactic: false, declaration: false, global: false });
    // Standalone tsc checks syntax/global errors too. The checker's implicit
    // skipLibCheck already matches the project; disabling source maps changes
    // emit only, while the standalone command uses --noEmit.
    expect(JSON.parse(readFileSync(checker.configFile, 'utf8')).compilerOptions.skipLibCheck).toBe(true);
    const validate = readFileSync(path.join(root, '.github/workflows/validate.yml'), 'utf8');
    expect(validate).toContain("CLUBHOUSE_STANDALONE_TYPECHECK: '1'");
    expect(validate).toContain("if: ${{ !cancelled() && needs.changes.result == 'success' }}");
    expect(validate).toContain('- run: npx tsc --noEmit');
    const release = readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
    expect(release).toContain("CLUBHOUSE_STANDALONE_TYPECHECK: '1'");
    expect(release).toContain('NODE_OPTIONS: --max-old-space-size=4096');
    expect(release).toContain('run: npm run typecheck');
    expect(release).toContain('needs: [verify-tag, typecheck, validate-update-scripts-macos]');
    expect(release).toContain('needs: [verify-tag, typecheck, validate-update-scripts-windows]');
    expect(release).toContain('needs: [verify-tag, typecheck]');
    expect(readFileSync(path.join(root, '.github/workflows/stable-candidate.yml'), 'utf8')).not.toContain('CLUBHOUSE_STANDALONE_TYPECHECK');
  });
});
