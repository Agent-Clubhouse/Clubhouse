import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createSourceReadRule, approvedSourceReadBaseline, loadSourceReadBaseline } from '../../eslint-rules/no-production-source-read.mjs';

const fixtureRoot = path.resolve('/source-read-rule-fixture');
const repoRoot = path.resolve(__dirname, '../..');
const ruleId = 'clubhouse-tests/no-production-source-read';
const planted = 'src/main/planted.test.ts';
const production = 'src/main/production.ts';
const files = new Set([production, 'src/renderer/Panel.tsx', 'src/main/__fixtures__/production.ts', 'src/main/production.test.ts']);
function lint(code: string, baseline: Record<string, Record<string, number>> = {}, filename = planted) {
  return new Linter({ cwd: fixtureRoot }).verify(code, [{
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
    plugins: { 'clubhouse-tests': { rules: { 'no-production-source-read': createSourceReadRule({ root: fixtureRoot, productionFiles: files }) } } },
    rules: { [ruleId]: ['error', { baseline }] },
  }], { filename: path.join(fixtureRoot, filename) });
}

it.each([
  `import fs from 'node:fs'; fs.readFileSync('src/main/production.ts');`,
  `import * as disk from 'fs'; disk['readFileSync']('src/main/production.ts');`,
  `import { readFileSync as read } from 'node:fs'; read('src/main/production.ts');`,
  `import { readFile as read } from 'fs/promises'; await read('src/main/production.ts');`,
  `import fsp from 'node:fs/promises'; await fsp.readFile('src/main/production.ts');`,
  `import fs from 'fs'; await fs.promises.readFile('src/main/production.ts');`,
  `import { promises as disk } from 'fs'; await disk.readFile('src/main/production.ts');`,
  `const disk = require('node:fs'); disk.readFileSync('src/main/production.ts');`,
  `const { readFileSync: read } = require('fs'); read('src/main/production.ts');`,
  `import fs from 'fs'; const read = fs.readFileSync; read('src/main/production.ts');`,
  `import fs from 'fs'; import path from 'node:path'; fs.readFileSync(path.join(__dirname, 'production.ts'));`,
  `import { readFileSync } from 'fs'; import { resolve as locate } from 'path'; const file = locate(__dirname, 'production.ts'); readFileSync(file);`,
  `import fs from 'fs'; import path from 'path'; fs.readFileSync(path.resolve(process.cwd(), 'src', 'main', 'production.ts'));`,
  `import { readFileSync } from 'fs'; readFileSync(new URL('./production.ts', import.meta.url));`,
  `import { readFileSync } from 'fs'; import { fileURLToPath as native } from 'url'; readFileSync(native(new URL('./production.ts', import.meta.url)));`,
])('rejects an identifiable production source read (%s)', code => {
  const messages = lint(code);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ ruleId, severity: 2, messageId: 'sourceRead' });
  expect(messages[0].message).toContain(production);
});

it.each([
  `import fs from 'fs'; import path from 'path'; const root = fs.mkdtempSync('owned-'); fs.readFileSync(path.join(root, 'production.ts'));`,
  `import fs from 'fs'; fs.writeFileSync('/tmp/production.ts', 'owned'); fs.readFileSync('/tmp/production.ts');`,
  `import fs from 'fs'; fs.readFileSync('src/main/__fixtures__/production.ts');`,
  `import fs from 'fs'; fs.readFileSync('src/main/production.test.ts');`,
  `import fs from 'fs'; fs.readFileSync('src/main/not-tracked.ts');`,
  `const fs = { readFileSync: () => '' }; fs.readFileSync('src/main/production.ts');`,
  `import fs from 'fs'; function run(fs: { readFileSync(path: string): string }) { fs.readFileSync('src/main/production.ts'); }`,
  `import { readFileSync as read } from 'fs'; function run(read: (path: string) => string) { read('src/main/production.ts'); }`,
  `import fs from 'fs'; import path from 'path'; function run(path: { join(...parts: string[]): string }) { fs.readFileSync(path.join(__dirname, 'production.ts')); }`,
  `import fs from 'fs'; import { join as locate } from 'path'; function run(locate: (...parts: string[]) => string) { fs.readFileSync(locate(__dirname, 'production.ts')); }`,
  `import fs from 'fs'; const require = (_name: string) => ({ readFileSync: (_file: string) => '' }); require('fs').readFileSync('src/main/production.ts');`,
])('allows temporary, fixture, unknown and shadowed reads (%s)', code => {
  expect(lint(code)).toEqual([]);
});

it('distinguishes a same-named owned temp file from the known production target in one test', () => {
  const messages = lint(`import fs from 'fs'; import path from 'path';
    fs.writeFileSync('/tmp/production.ts', 'owned');
    fs.readFileSync('/tmp/production.ts');
    fs.readFileSync(path.join(__dirname, 'production.ts'));`);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ ruleId, messageId: 'sourceRead', line: 4 });
});

it('does not transfer an allowance to new files, targets or additional reads', () => {
  const baseline = { [planted]: { [production]: 1 } };
  const read = `import fs from 'fs'; fs.readFileSync('src/main/production.ts');`;
  expect(lint(read, baseline)).toEqual([]);
  expect(lint(read + `fs.readFileSync('src/main/production.ts');`, baseline)).toEqual([
    expect.objectContaining({ ruleId, messageId: 'sourceRead' }),
  ]);
  expect(lint(read, baseline, 'src/main/new.test.ts')).toEqual([
    expect.objectContaining({ ruleId, messageId: 'sourceRead' }),
  ]);
  expect(lint(read + `fs.readFileSync('src/renderer/Panel.tsx');`, baseline)).toEqual([
    expect.objectContaining({ ruleId, messageId: 'sourceRead' }),
  ]);
  expect(lint(`import fs from 'fs';`, baseline)).toEqual([
    expect.objectContaining({ ruleId, messageId: 'stale' }),
  ]);
});

it('refuses growth in the baseline data itself and preserves auditable existing exceptions', () => {
  const text = readFileSync(path.join(repoRoot, 'eslint-rules/test-source-read-baseline.json'), 'utf8').replace(/\r\n/g, '\n');
  const reviewed = loadSourceReadBaseline();
  expect(approvedSourceReadBaseline(text.replace(/\n/g, '\r\n'))).toEqual(reviewed);
  const data = JSON.parse(text);
  expect(data.version).toBe(1);
  expect(data.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
  expect(Object.keys(reviewed)).toHaveLength(32);
  expect(Object.values(reviewed).flatMap(targets => Object.values(targets)).reduce((sum, count) => sum + count, 0)).toBe(64);
  for (const [file, entry] of Object.entries(data.files)) {
    expect(existsSync(path.join(repoRoot, file)), `Retired test must be removed from baseline: ${file}`).toBe(true);
    expect(entry).toEqual({ reason: expect.stringContaining('#4530'), targets: reviewed[file] });
  }
  const increased = text.replace(/("src\/main\/index.ts": )1/, (_match, prefix) => `${prefix}2`);
  expect(increased).not.toBe(text);
  expect(() => approvedSourceReadBaseline(increased)).toThrow('baseline changed');
  data.files['src/main/new.test.ts'] = { reason: 'Planted growth', targets: { [production]: 1 } };
  expect(() => approvedSourceReadBaseline(JSON.stringify(data, null, 2) + '\n')).toThrow('baseline changed');
});

it('plants a src test through the actual flat config without losing existing JSX selectors', async () => {
  const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: path.join(repoRoot, 'eslint.config.mjs') });
  const [source] = await eslint.lintText(`// eslint-disable no-restricted-syntax
    import fs from 'fs'; fs.readFileSync('src/main/index.ts', 'utf8');`, {
    filePath: path.join(repoRoot, 'src/main/__planted_source_read.test.ts'),
  });
  expect(source.messages.filter(message => message.ruleId === ruleId)).toEqual([
    expect.objectContaining({ severity: 2, messageId: 'sourceRead' }),
  ]);
  const [temp] = await eslint.lintText(`import fs from 'fs';
    fs.writeFileSync('/tmp/production.ts', 'owned'); fs.readFileSync('/tmp/production.ts');`, {
    filePath: path.join(repoRoot, 'test/__planted_temp_read.test.ts'),
  });
  expect(temp.messages.filter(message => [ruleId, 'no-restricted-syntax'].includes(message.ruleId ?? ''))).toEqual([]);
  const [jsx] = await eslint.lintText(`export const Example = () => <div className="z-modal text-[10px]" />;`, {
    filePath: path.join(repoRoot, 'src/renderer/__planted_selectors.test.tsx'),
  });
  expect(jsx.messages.filter(message => message.ruleId === 'no-restricted-syntax')).toHaveLength(2);
});
