import { existsSync, readFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import {
  createUnitTestTimeoutReasonRule,
  loadUnitTestTimeoutReasonBaseline,
  parseUnitTestTimeoutReasonBaseline,
} from '../eslint-rules/require-unit-test-timeout-reason.mjs';
import { removeTestTempDir } from './temp-dir';

const fixtureRoot = path.resolve('/unit-timeout-reason-fixture');
const repoRoot = path.resolve(__dirname, '..');
const ruleId = 'clubhouse-unit-timeouts/require-timeout-reason';
const tsParser = tseslint.parser as unknown as Linter.Parser;
const unitTestGlobs = ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts', 'test/**/*.test.ts'];

function makePlantedTimeoutCode(count: number): string {
  if (count === 0) return 'export {};\n';
  return Array.from({ length: count }, (_, index) => `it('case ${index}', () => {}, 30_000);\n`).join('');
}

function lintWithRule(
  code: string,
  baseline: Record<string, number> = {},
  filename = 'src/planted.test.ts',
): Linter.LintMessage[] {
  const linter = new Linter({ cwd: fixtureRoot });
  const messages = linter.verify(
    code,
    [{
      files: unitTestGlobs,
      languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' },
      plugins: {
        'clubhouse-unit-timeouts': {
          rules: { 'require-timeout-reason': createUnitTestTimeoutReasonRule({ root: fixtureRoot }) },
        },
      },
      rules: { [ruleId]: ['error', { baseline }] },
    }],
    { filename: path.join(fixtureRoot, filename) },
  );
  expect(messages.some(message => message.fatal)).toBe(false);
  // Directive fixtures also draw ESLint's own unused-directive notices.
  return messages.filter(message => message.ruleId === ruleId);
}

const disallowed = [expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed' })];

describe('clubhouse-unit-timeouts/require-timeout-reason rule', () => {
  it.each([
    // Globals, imports and any numeric value.
    "it('a', () => {}, 30_000);",
    "test('a', async () => {}, 5);",
    "it('a', body, 15000);",
    "import { it } from 'vitest'; it('a', () => {}, 1);",
    "import { test as check } from 'vitest'; check('a', () => {}, 1);",
    // Modifiers and conditions.
    "it.only('a', () => {}, 1);",
    "it.skip('a', () => {}, 1);",
    "it.fails('a', () => {}, 1);",
    "test.concurrent.skip('a', () => {}, 1);",
    "it.skipIf(process.platform === 'win32')('a', () => {}, 1);",
    "it.runIf(true)('a', () => {}, 1);",
    // Tables.
    "it.each([1, 2])('a %s', () => {}, 1);",
    "it.only.each([1])('a %s', () => {}, 1);",
    "it.skipIf(false).each([1])('a %s', () => {}, 1);",
    "it.for([1])('a %s', () => {}, 1);",
    "it.each`\n  value\n  ${1}\n`('a $value', () => {}, 1);",
    // Aliases.
    "const nativeIt = process.platform === 'win32' ? it.skip : it; nativeIt('a', () => {}, 1);",
    "const posixIt = it.skipIf(true); posixIt('a', () => {}, 1);",
    "const slow = test.extend({}); slow('a', () => {}, 1);",
    "const first = it; const second = first.only; second('a', () => {}, 1);",
    // The repository's ownership wrapper.
    [
      "import { it as rawIt } from 'vitest';",
      "import { ownedRegistration } from '../test/dispatcher-work-owner';",
      'const it = ownedRegistration(rawIt, 1, () => {});',
      "it('a', () => {}, 1);",
    ].join('\n'),
  ])('rejects an unexplained numeric timeout: %s', code => {
    expect(lintWithRule(code)).toEqual(disallowed);
  });

  it.each([
    "it('a', () => {}, 30_000); // real Git on Windows",
    "it('a', () => {}, 30_000); /* real Git on Windows */",
    "it('a', () => {}, /* real Git on Windows */ 30_000);",
    "it('a', () => {},\n  // real Git on Windows\n  30_000);",
    "it(\n  'a',\n  () => {},\n  30_000, // real Git on Windows\n);",
    "it.each([1])('a %s', () => {}, 30_000); // real Git on Windows",
    // Ordinary prose that starts like a directive.
    "it('a', () => {}, 1); // global state reset is slow",
    "it('a', () => {}, 1); // ESLint cold-loads its rules",
  ])('accepts an explanation beside the number: %s', code => {
    expect(lintWithRule(code)).toEqual([]);
  });

  it.each([
    // Not beside the number, or part of the callback.
    "// real Git on Windows\nit('a', () => {}, 1);",
    "it('a', () => {\n  // real Git on Windows\n}, 1);",
    "it('a', () => {}, 1);\n// real Git on Windows",
    "it('a', () => {}, 1); void 0; // about the next statement",
    "it(/* real Git on Windows */ 'a', () => {}, 1);",
    // Empty or wordless.
    "it('a', () => {}, 1); //",
    "it('a', () => {}, 1); /* */",
    "it('a', () => {}, 1); // -----",
    // Directives.
    "it('a', () => {}, 1); // eslint-disable-line no-console -- unrelated rule",
    "it('a', () => {}, /* eslint no-console: off */ 1);",
    "it('a', () => {}, /* global fixture */ 1);",
    "it('a', () => {}, 1); // prettier-ignore",
    "it('a', () => {}, /* v8 ignore next */ 1);",
    "it('a', () => {},\n  // @ts-expect-error wrong type\n  1);",
  ])('does not accept it as an explanation: %s', code => {
    expect(lintWithRule(code)).toEqual(disallowed);
  });

  it.each([
    // Outside this increment: no literal third argument.
    "it('a', () => {});",
    "const BUDGET = 30_000; it('a', () => {}, BUDGET);",
    "it('a', () => {}, 30 * 1000);",
    "it('a', { timeout: 30_000 }, () => {});",
    "describe('a', () => {}, 30_000);",
    "beforeEach(() => {}, 30_000);",
    // Factory calls and unrelated three-argument calls.
    'it.each([1], 2, 3);',
    'it.skipIf(false, 2, 3);',
    'JSON.stringify({}, null, 2);',
    "matcher.test('a', null, 3);",
    "suite.it('a', () => {}, 3);",
    // Shadowed or unrelated bindings.
    "function it(a: string, b: number, c: number) { return [a, b, c]; } it('a', 1, 2);",
    "function run(it: (a: string, b: number, c: number) => void) { it('a', 1, 2); } run(() => {});",
    "const test = (...values: unknown[]) => values; test('a', 0, 3);",
    "const it = items[0]; it('a', 0, 3);",
    "const { test } = entry; test('a', 0, 3);",
    "let check = it; check = other; check('a', 0, 3);",
    "import { it } from './helpers'; it('a', () => {}, 3);",
    "import { test } from 'node:test'; test('a', () => {}, 3);",
    "const maybe = flag ? it : run; maybe('a', () => {}, 3);",
    // A wrapper of the same name from elsewhere.
    "import { ownedRegistration } from './other'; const wrapped = ownedRegistration(it, 1); wrapped('a', () => {}, 3);",
    // Comments and strings.
    "// it('a', () => {}, 1);",
    'const source = "it(\'a\', () => {}, 1)";',
  ])('ignores code outside its scope: %s', code => {
    expect(lintWithRule(code)).toEqual([]);
  });

  it('enforces exact per-file budgets, rejects net growth/new files, and flags stale allowances', () => {
    const baseline = { 'src/existing.test.ts': 2, 'src/services/a/b.test.ts': 1 };
    const oneTimeout = makePlantedTimeoutCode(1);
    expect(lintWithRule(oneTimeout, baseline, 'src/services/a/b.test.ts')).toEqual([]);
    if (path.sep !== '\\') {
      expect(lintWithRule(oneTimeout, baseline, 'src/services/a\\b.test.ts')).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed', line: 1 }),
      ]);
    }

    expect(lintWithRule(makePlantedTimeoutCode(2), baseline, 'src/existing.test.ts')).toEqual([]);
    expect(lintWithRule(makePlantedTimeoutCode(4), baseline, 'src/existing.test.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: 3 }),
      expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: 4 }),
    ]);
    expect(lintWithRule(makePlantedTimeoutCode(1), baseline, 'src/new-file.test.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed', line: 1 }),
    ]);
    for (const count of [1, 0]) {
      expect(lintWithRule(makePlantedTimeoutCode(count), baseline, 'src/existing.test.ts')).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
      ]);
    }
    // An explained timeout needs no allowance, so explaining a counted one lowers the budget.
    const explained = "it('b', () => {}, 1); // why\n";
    expect(lintWithRule(makePlantedTimeoutCode(2) + explained, baseline, 'src/existing.test.ts')).toEqual([]);
    expect(lintWithRule(makePlantedTimeoutCode(1) + explained, baseline, 'src/existing.test.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
    ]);
  });

  it.each([
    ['[]', /JSON object/],
    ['{"version":2,"files":{}}', /version/],
    ['{"version":1,"files":[]}', /"files" object/],
    ['{"version":1,"files":{"e2e/nav.spec.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/index.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/../e2e/a.test.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/a.test.ts":0}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/a.test.ts":1.5}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/a.test.ts":"1"}}', /Invalid.*count/],
  ] as const)('rejects malformed baseline JSON: %s', (raw, pattern) => {
    expect(() => parseUnitTestTimeoutReasonBaseline(raw)).toThrow(pattern);
  });
});

describe('checked-in baseline integrity', () => {
  it('keeps sorted, existing unit-test paths within the ratchet ceiling', () => {
    const baselinePath = path.join(repoRoot, 'eslint-rules/unit-test-timeout-reason-baseline.json');
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8')) as { issue: string; sourceCommit: string };
    const baseline = loadUnitTestTimeoutReasonBaseline(baselinePath);
    const keys = Object.keys(baseline);

    expect(parsed.issue).toBe('#4529');
    expect(parsed.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(keys).toEqual([...keys].sort());
    for (const file of keys) {
      expect(existsSync(path.join(repoRoot, file)), `Retired test file must be removed from baseline: ${file}`).toBe(true);
    }
    // Lower this ceiling whenever the baseline shrinks; it must never rise.
    expect(Object.values(baseline).reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(469);
  });
});

describe('actual flat config enforcement', () => {
  const eslint = new ESLint({
    cwd: repoRoot,
    overrideConfigFile: path.join(repoRoot, 'eslint.config.mjs'),
  });
  const baseline = loadUnitTestTimeoutReasonBaseline();

  async function lintActual(code: string, relativePath: string): Promise<Linter.LintMessage[]> {
    const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, relativePath) });
    expect(result.fatalErrorCount).toBe(0);
    return result.messages.filter(message => message.ruleId === ruleId);
  }

  it('enables the ratchet with the baseline option for unit-test files only', async () => {
    for (const unitTest of [
      'src/main/__planted_probe.test.ts',
      'src/renderer/__planted_probe.test.tsx',
      'scripts/ci/__planted_probe.test.ts',
      'test/annex-v2/__planted_probe.test.ts',
    ]) {
      const config = await eslint.calculateConfigForFile(path.join(repoRoot, unitTest));
      expect(config.rules[ruleId], unitTest).toEqual([2, { baseline }]);
      expect(await lintActual(makePlantedTimeoutCode(1), unitTest), unitTest).toEqual(disallowed);
    }

    for (const outside of [
      'e2e/__planted_probe.spec.ts',
      'src/shared/__planted_probe.ts',
      'test/__planted_helper.ts',
      'src/main/__planted_probe.qa.ts',
    ]) {
      const config = await eslint.calculateConfigForFile(path.join(repoRoot, outside));
      expect(config.rules[ruleId], outside).toBeUndefined();
    }
  });

  it('recognises the real ownership wrapper from a nested test', async () => {
    const code = [
      "import { it as rawIt } from 'vitest';",
      "import { ownedRegistration } from '../../../test/dispatcher-work-owner';",
      'const it = ownedRegistration(rawIt, 1, () => {});',
      "it('a', () => {}, 1);",
    ].join('\n');
    expect(existsSync(path.join(repoRoot, 'test/dispatcher-work-owner.ts'))).toBe(true);
    expect(await lintActual(code, 'src/main/services/__planted_owned.test.ts')).toEqual(disallowed);
  });

  it('holds sampled baselined files to their exact counts', async () => {
    const entries = Object.entries(baseline);
    const samples = new Map(
      [entries[0], entries[Math.floor(entries.length / 2)], entries[entries.length - 1]]
        .filter((entry): entry is [string, number] => entry !== undefined),
    );

    for (const [file, allowed] of samples) {
      expect(await lintActual(makePlantedTimeoutCode(allowed), file)).toEqual([]);
      expect(await lintActual(makePlantedTimeoutCode(allowed + 1), file)).toEqual([
        expect.objectContaining({ ruleId, messageId: 'exceeded', line: allowed + 1 }),
      ]);
      expect(await lintActual(makePlantedTimeoutCode(allowed - 1), file)).toEqual([
        expect.objectContaining({ ruleId, messageId: 'stale' }),
      ]);
      const [result] = await eslint.lintFiles([path.join(repoRoot, file)]);
      expect(result.messages.filter(message => message.ruleId === ruleId), file).toEqual([]);
    }
  });
});

describe('ESLint content cache invalidation', () => {
  it('does not false-pass a warm content cache after baseline budget edits', async () => {
    const owned = await fs.mkdtemp(path.join(os.tmpdir(), 'unit-timeout-reason-cache-'));
    try {
      const root = await fs.realpath(owned);
      await fs.mkdir(path.join(root, 'src'), { recursive: true });
      const probe = path.join(root, 'src', 'probe.test.ts');
      const baselinePath = path.join(root, 'unit-test-timeout-reason-baseline.json');
      const cacheLocation = path.join(root, '.eslintcache');

      await fs.writeFile(probe, makePlantedTimeoutCode(1), 'utf8');
      const writeBaseline = (files: Record<string, number>) =>
        fs.writeFile(baselinePath, JSON.stringify({ version: 1, files }, null, 2) + '\n', 'utf8');

      const run = async (): Promise<Linter.LintMessage[]> => {
        const eslint = new ESLint({
          cwd: root,
          cache: true,
          cacheStrategy: 'content',
          cacheLocation,
          overrideConfigFile: true,
          overrideConfig: [{
            files: unitTestGlobs,
            languageOptions: { parser: tsParser },
            plugins: {
              'clubhouse-unit-timeouts': {
                rules: { 'require-timeout-reason': createUnitTestTimeoutReasonRule({ root }) },
              },
            },
            rules: { [ruleId]: ['error', { baseline: loadUnitTestTimeoutReasonBaseline(baselinePath) }] },
          }],
        });
        const [result] = await eslint.lintFiles([probe]);
        expect(result.fatalErrorCount).toBe(0);
        return result.messages;
      };

      // Each budget edit leaves the probe unchanged, so only the options can invalidate the cache.
      await writeBaseline({ 'src/probe.test.ts': 1 });
      expect(await run()).toEqual([]);
      expect(existsSync(cacheLocation)).toBe(true);

      await writeBaseline({});
      expect(await run()).toEqual(disallowed);

      await writeBaseline({ 'src/probe.test.ts': 1 });
      expect(await run()).toEqual([]);

      await writeBaseline({ 'src/probe.test.ts': 2 });
      expect(await run()).toEqual([expect.objectContaining({ ruleId, messageId: 'stale' })]);
    } finally {
      await removeTestTempDir(owned);
    }
  });
});
