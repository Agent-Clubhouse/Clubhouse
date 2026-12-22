import { existsSync, readFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import {
  createProviderIdComparisonRule,
  loadProviderIdComparisonBaseline,
  parseProviderIdComparisonBaseline,
} from '../eslint-rules/no-provider-id-comparison.mjs';
import { removeTestTempDir } from './temp-dir';

const fixtureRoot = path.resolve('/provider-id-ratchet-fixture');
const repoRoot = path.resolve(__dirname, '..');
const ruleId = 'clubhouse-providers/no-provider-id-comparison';
const tsParser = tseslint.parser as unknown as Linter.Parser;

/** One comparison per line, starting on line 1. */
const planted = (count: number) => [
  ...Array.from({ length: count }, (_, i) => `export const m${i} = (id: string) => id === 'codex-cli';`),
  'export const done = true;',
].join('\n');

function lintWithRule(
  code: string,
  baseline: Record<string, number> = {},
  filename = 'src/main/planted.ts',
): Linter.LintMessage[] {
  const linter = new Linter({ cwd: fixtureRoot });
  const messages = linter.verify(
    code,
    [{
      files: ['src/**/*.{ts,tsx}'],
      languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module', parserOptions: { ecmaFeatures: { jsx: true } } },
      plugins: {
        'clubhouse-providers': {
          rules: { 'no-provider-id-comparison': createProviderIdComparisonRule({ root: fixtureRoot }) },
        },
      },
      rules: { [ruleId]: ['error', { baseline }] },
    }],
    { filename: path.join(fixtureRoot, filename) },
  );
  expect(messages.filter(message => message.fatal)).toEqual([]);
  return messages;
}

describe('clubhouse-providers/no-provider-id-comparison rule', () => {
  it.each([
    // Each equality operator, with the id on either side.
    "id === 'claude-code';",
    "id !== 'codex-cli';",
    "id == 'copilot-cli';",
    "id != 'antigravity-cli';",
    "'claude-code' === id;",
    "'codex-cli' !== id;",
    'id === `copilot-cli`;',
    'id === ANTIGRAVITY_PROVIDER_ID;',
    'ANTIGRAVITY_PROVIDER_ID !== id;',
    // Casts and optional access do not hide either side.
    "agent?.orchestrator === ('codex-cli' as const);",
    'id === ANTIGRAVITY_PROVIDER_ID!;',
    "id === ('codex-cli' satisfies string);",
    "id === 'codex-cli' ? 1 : 2;",
  ])('rejects: %s', code => {
    expect(lintWithRule(code)).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed' }),
    ]);
  });

  it.each([
    "const id = 'claude-code';",
    "const ids = ['codex-cli', ANTIGRAVITY_PROVIDER_ID];",
    "const row = { 'copilot-cli': 1, id: 'antigravity-cli' };",
    "import type { X } from 'claude-code';",
    "// id === 'claude-code'",
    'const text = "id === \'codex-cli\'";',
    'id === `${prefix}-cli`;',
    "id === 'claude';",
    'id === other.ANTIGRAVITY_PROVIDER_ID;',
    "(id ?? 'codex-cli') === other;",
    "id < 'codex-cli';",
    // Documented gaps, left to follow-up work.
    "switch (id) { case 'codex-cli': break; }",
    "['codex-cli'].includes(id);",
  ])('allows: %s', code => {
    expect(lintWithRule(code)).toEqual([]);
  });

  it('counts a comparison inside JSX and not an id in an attribute', () => {
    const code = "export const A = ({ id }: { id: string }) => <p data-cli=\"codex-cli\">{id === 'codex-cli' && 'codex-cli'}</p>;";
    expect(lintWithRule(code, {}, 'src/renderer/planted.tsx')).toHaveLength(1);
  });

  it('enforces exact per-file counts: growth, new files and stale allowances fail', () => {
    const baseline = { 'src/main/existing.ts': 2 };
    const lint = (count: number, file = 'src/main/existing.ts') => lintWithRule(planted(count), baseline, file);
    const failure = (messageId: string, line?: number) => (
      expect.objectContaining({ ruleId, severity: 2, messageId, ...(line ? { line } : {}) })
    );

    expect(lint(2)).toEqual([]);
    expect(lint(3)).toEqual([failure('exceeded', 3)]);
    expect(lint(4)).toEqual([failure('exceeded', 3), failure('exceeded', 4)]);
    expect(lint(1, 'src/main/new-file.ts')).toEqual([failure('disallowed', 1)]);
    expect(lint(1)).toEqual([failure('stale')]);
    expect(lint(0)).toEqual([failure('stale')]);
  });

  it.each([
    ['[]', /JSON object/],
    ['{"version":2,"files":{}}', /version/],
    ['{"version":1,"files":[]}', /"files" object/],
    ['{"version":1,"files":{"test/a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/../a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src\\\\main\\\\a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/orchestrators/a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/shared/providers/a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/a.test.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/testing/a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/a.ts":0}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/main/a.ts":1.5}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/main/a.ts":"1"}}', /Invalid.*count/],
  ] as const)('rejects malformed baseline JSON: %s', (raw, pattern) => {
    expect(() => parseProviderIdComparisonBaseline(raw)).toThrow(pattern);
  });
});

describe('checked-in provider id comparison baseline', () => {
  it('lists existing files in order, within the ratchet ceiling', () => {
    const baselinePath = path.join(repoRoot, 'eslint-rules/provider-id-comparison-baseline.json');
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8')) as { issue: string; sourceCommit: string };
    const baseline = loadProviderIdComparisonBaseline(baselinePath);
    const keys = Object.keys(baseline);

    expect(parsed.issue).toBe('#5489');
    expect(parsed.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(keys).toEqual([...keys].sort());
    for (const file of keys) {
      expect(existsSync(path.join(repoRoot, file)), `Remove the retired file from the baseline: ${file}`).toBe(true);
    }
    // Lower these ceilings whenever the baseline shrinks; they must never rise.
    expect(keys.length).toBeLessThanOrEqual(60);
    expect(Object.values(baseline).reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(122);
  });
});

describe('provider id comparison guard through the actual flat config', () => {
  const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: path.join(repoRoot, 'eslint.config.mjs') });
  const baseline = loadProviderIdComparisonBaseline();
  const configFor = (file: string) => eslint.calculateConfigForFile(path.join(repoRoot, file));

  async function lintActual(code: string, file: string): Promise<Linter.LintMessage[]> {
    const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, file) });
    expect(result.fatalErrorCount).toBe(0);
    return result.messages.filter(message => message.ruleId === ruleId);
  }

  it('is an error across src production files outside the provider folders', async () => {
    for (const file of ['src/main/__probe.ts', 'src/shared/__probe.ts', 'src/renderer/__probe.tsx', 'src/preload/__probe.ts']) {
      expect((await configFor(file)).rules?.[ruleId], file).toEqual([2, { baseline }]);
      expect(await lintActual(planted(1), file), file).toEqual([
        expect.objectContaining({ severity: 2, messageId: 'disallowed', line: 1 }),
      ]);
    }
    for (const file of [
      'src/main/orchestrators/__probe.ts',
      'src/shared/providers/__probe.ts',
      'src/main/__probe.test.ts',
      'src/renderer/__probe.test.tsx',
      'src/main/__probe.spec.ts',
      'src/main/__fixtures__/probe.ts',
      'src/main/__tests__/probe.ts',
      'src/main/testing/probe.ts',
      'test/__probe.ts',
    ]) {
      expect((await configFor(file)).rules?.[ruleId], file).toBeUndefined();
    }
  });

  // `npm run lint` holds every entry to its count; this samples the first, last and largest.
  it('applies the checked-in count to baselined files', async () => {
    const entries = Object.entries(baseline);
    const largest = [...entries].sort((a, b) => b[1] - a[1])[0];
    const sample = new Map([entries[0], entries[entries.length - 1], largest].filter(entry => entry !== undefined));
    for (const [file] of sample) {
      const [result] = await eslint.lintFiles([path.join(repoRoot, file)]);
      expect(result.fatalErrorCount, file).toBe(0);
      expect(result.messages.filter(message => message.ruleId === ruleId), file).toEqual([]);
    }
  }, 60_000); // The first real-config lint loads the parser and every plugin.
});

describe('ESLint content cache invalidation', () => {
  it('does not reuse a warm result after a count changes', async () => {
    const owned = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-id-cache-'));
    try {
      const root = await fs.realpath(owned);
      const probe = path.join(root, 'src/main/probe.ts');
      await fs.mkdir(path.dirname(probe), { recursive: true });
      await fs.writeFile(probe, planted(1), 'utf8');

      const run = async (baseline: Record<string, number>): Promise<string[]> => {
        const eslint = new ESLint({
          cwd: root,
          cache: true,
          cacheStrategy: 'content',
          cacheLocation: path.join(root, '.eslintcache'),
          overrideConfigFile: true,
          overrideConfig: [{
            files: ['src/**/*.ts'],
            languageOptions: { parser: tsParser },
            plugins: {
              'clubhouse-providers': { rules: { 'no-provider-id-comparison': createProviderIdComparisonRule({ root }) } },
            },
            rules: { [ruleId]: ['error', { baseline }] },
          }],
        });
        const [result] = await eslint.lintFiles([probe]);
        expect(result.fatalErrorCount).toBe(0);
        return result.messages.map(message => message.messageId ?? message.message);
      };

      expect(await run({ 'src/main/probe.ts': 1 })).toEqual([]);
      expect(await run({})).toEqual(['disallowed']);
      expect(await run({ 'src/main/probe.ts': 1 })).toEqual([]);
      expect(await run({ 'src/main/probe.ts': 2 })).toEqual(['stale']);
    } finally {
      await removeTestTempDir(owned);
    }
  });
});
