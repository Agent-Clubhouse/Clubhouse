import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpack from 'webpack';
import { afterAll, expect, it } from 'vitest';
import { removeTestTempDir } from '../test/temp-dir';
import { rules } from '../webpack.rules';
import { rendererConfig } from '../webpack.renderer.config';

const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs) await removeTestTempDir(dir); });

it.each(['renderer', 'main/preload'] as const)('keeps the correct dynamic import behavior for %s', async target => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clubhouse-renderer-split-'));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'commonjs', target: 'ES2020' }, include: ['src'] }));
  mkdirSync(path.join(dir, 'node_modules/monaco-editor'), { recursive: true });
  writeFileSync(path.join(dir, 'node_modules/monaco-editor/index.js'), 'export const marker = "MONACO_LAZY_SENTINEL";');
  writeFileSync(path.join(dir, 'src/index.ts'), 'globalThis.loadFeature = () => import("monaco-editor");');
  const chunks = await new Promise<number>((resolve, reject) => {
    const compiler = webpack({
      context: dir,
      mode: 'production',
      target: target === 'renderer' ? 'web' : 'node',
      entry: './src/index.ts',
      output: { path: path.join(dir, 'out'), filename: 'index.js' },
      resolve: { alias: { 'monaco-editor': path.join(dir, 'node_modules/monaco-editor/index.js') }, extensions: ['.ts', '.js'], modules: [path.resolve(__dirname, '../node_modules')] },
      resolveLoader: { modules: [path.resolve(__dirname, '../node_modules')] },
      module: { rules: target === 'renderer' ? rendererConfig.module!.rules : rules },
    })!;
    compiler.run((error, stats) => {
      compiler.close(closeError => {
        if (error || closeError || stats?.hasErrors()) reject(error ?? closeError ?? new Error(stats?.toString()));
        else resolve(stats!.compilation.chunks.size);
      });
    });
  });
  expect(chunks).toBe(target === 'renderer' ? 2 : 1);
  expect(readFileSync(path.join(dir, 'out/index.js'), 'utf8').includes('MONACO_LAZY_SENTINEL')).toBe(target !== 'renderer');
});
