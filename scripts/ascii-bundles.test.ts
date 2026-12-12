import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import webpack from 'webpack';
import { afterAll, expect, it } from 'vitest';
import { removeTestTempDir } from '../test/temp-dir';
import { createAsciiOptimization } from '../webpack.optimization';

let output: string;
afterAll(async () => { if (output) await removeTestTempDir(output); });

it('emits ASCII JavaScript while preserving Unicode strings and regexes', async () => {
  output = mkdtempSync(path.join(os.tmpdir(), 'clubhouse-ascii-bundle-'));
  const text = 'Hello 😀 → ⌘ café 日本語';
  const source = `globalThis.result = [${JSON.stringify(text)}, /日本語/u.test(${JSON.stringify(text)})];`;
  const compiler = webpack({
    mode: 'production',
    target: 'web',
    devtool: false,
    entry: `data:text/javascript,${encodeURIComponent(source)}`,
    output: { path: output, filename: 'index.js' },
    optimization: createAsciiOptimization(),
  })!;
  await new Promise<void>((resolve, reject) => {
    compiler.run((error, stats) => {
      compiler.close(closeError => {
        if (error || closeError || stats?.hasErrors()) reject(error ?? closeError ?? new Error(stats?.toString()));
        else resolve();
      });
    });
  });
  const bundle = readFileSync(path.join(output, 'index.js'), 'utf8');
  expect([...bundle].every(char => char.charCodeAt(0) < 128)).toBe(true);
  const context = { result: undefined };
  runInNewContext(bundle, context);
  expect(context.result).toEqual([text, true]);
});
