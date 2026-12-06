import { existsSync, readFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import {
  createE2eWaitForTimeoutRule,
  loadE2eWaitForTimeoutBaseline,
  parseE2eWaitForTimeoutBaseline,
} from '../eslint-rules/no-e2e-wait-for-timeout.mjs';
import { removeTestTempDir } from './temp-dir';

const fixtureRoot = path.resolve('/e2e-wait-ratchet-fixture');
const repoRoot = path.resolve(__dirname, '..');
const ruleId = 'clubhouse-e2e/no-wait-for-timeout';
const tsParser = tseslint.parser as unknown as Linter.Parser;

function makePlantedWaitCode(count: number): string {
  if (count === 0) {
    return 'export async function probe() {\n  return true;\n}\n';
  }
  const calls = Array.from({ length: count }, () => '  await window.waitForTimeout(100);').join('\n');
  return `export async function probe(window: { waitForTimeout(ms: number): Promise<void> }) {\n${calls}\n}\n`;
}

function lintWithRule(
  code: string,
  baseline: Record<string, number> = {},
  filename = 'e2e/planted.spec.ts',
): Linter.LintMessage[] {
  const linter = new Linter({ cwd: fixtureRoot });
  const messages = linter.verify(
    code,
    [{
      files: ['e2e/**/*.{js,cjs,mjs,jsx,ts,tsx,cts,mts}'],
      languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' },
      plugins: {
        'clubhouse-e2e': {
          rules: { 'no-wait-for-timeout': createE2eWaitForTimeoutRule({ root: fixtureRoot }) },
        },
      },
      rules: { [ruleId]: ['error', { baseline }] },
    }],
    { filename: path.join(fixtureRoot, filename) },
  );
  expect(messages.some(message => message.fatal)).toBe(false);
  return messages;
}

describe('clubhouse-e2e/no-wait-for-timeout rule', () => {
  it.each([
    'await window.waitForTimeout(500);',
    'await satellite.window.waitForTimeout(1_000);',
    'await window?.waitForTimeout(200);',
    'await window.waitForTimeout?.(200);',
    "await window['waitForTimeout'](200);",
    'await window[`waitForTimeout`](200);',
    'await window.waitForTimeout.call(window, 200);',
    'const { waitForTimeout } = window; await waitForTimeout(200);',
    "const { 'waitForTimeout': sleep } = window; await sleep(200);",
    "const { ['waitForTimeout']: sleep } = window; await sleep(200);",
  ])('rejects disallowed waitForTimeout usage in an unlisted e2e file: %s', code => {
    const messages = lintWithRule(code);
    expect(messages).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed' }),
    ]);
  });

  it.each([
    "await expect(window.locator('#root')).toBeVisible();",
    "await expect.poll(() => window.title()).toBe('Clubhouse');",
    '// await window.waitForTimeout(500);',
    "const label = 'waitForTimeout';",
    'const mock = { waitForTimeout: async () => {} };',
    'export type PageLike = { waitForTimeout(ms: number): Promise<void> };',
  ])('allows non-waitForTimeout code and comments: %s', code => {
    expect(lintWithRule(code)).toEqual([]);
  });

  it('enforces exact per-file budgets, rejects net growth/new files, and flags stale allowances', () => {
    const baseline = { 'e2e/existing.spec.ts': 2 };

    // Allowed: exact existing count.
    expect(lintWithRule(makePlantedWaitCode(2), baseline, 'e2e/existing.spec.ts')).toEqual([]);

    // Violation: net growth reports only the excess calls.
    expect(lintWithRule(makePlantedWaitCode(3), baseline, 'e2e/existing.spec.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: 4 }),
    ]);
    expect(lintWithRule(makePlantedWaitCode(4), baseline, 'e2e/existing.spec.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: 4 }),
      expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: 5 }),
    ]);

    // Violation: new/unlisted file gets zero allowance.
    expect(lintWithRule(makePlantedWaitCode(1), baseline, 'e2e/new-file.spec.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed', line: 2 }),
    ]);

    // Decrease: stale allowance requires ratcheting the baseline down.
    expect(lintWithRule(makePlantedWaitCode(1), baseline, 'e2e/existing.spec.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
    ]);
    expect(lintWithRule(makePlantedWaitCode(0), baseline, 'e2e/existing.spec.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
    ]);
  });

  it.each([
    ['[]', /JSON object/],
    ['{"version":2,"files":{}}', /version/],
    ['{"version":1,"files":[]}', /"files" object/],
    ['{"version":1,"files":{"src/main/index.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"e2e\\\\nav.spec.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"e2e/../src/a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"e2e/nav.spec.ts":0}}', /Invalid.*count/],
    ['{"version":1,"files":{"e2e/nav.spec.ts":-1}}', /Invalid.*count/],
    ['{"version":1,"files":{"e2e/nav.spec.ts":1.5}}', /Invalid.*count/],
    ['{"version":1,"files":{"e2e/nav.spec.ts":"1"}}', /Invalid.*count/],
  ] as const)('rejects malformed baseline JSON: %s', (raw, pattern) => {
    expect(() => parseE2eWaitForTimeoutBaseline(raw)).toThrow(pattern);
  });

  it('rejects invalid baseline rule options via schema validation', () => {
    expect(() => lintWithRule(makePlantedWaitCode(0), { 'e2e/planted.spec.ts': 0 })).toThrow();
  });
});

describe('checked-in baseline integrity', () => {
  it('keeps sorted, existing e2e/ paths with positive integer counts within the ratchet ceiling', () => {
    const baselinePath = path.join(repoRoot, 'eslint-rules/e2e-wait-for-timeout-baseline.json');
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
      version: number;
      issue: string;
      sourceCommit: string;
      files: Record<string, number>;
    };
    const baseline = loadE2eWaitForTimeoutBaseline(baselinePath);
    const keys = Object.keys(baseline);

    expect(parsed.version).toBe(1);
    expect(parsed.issue).toBe('#4528');
    expect(parsed.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(keys).toEqual([...keys].sort());

    let total = 0;
    for (const [file, count] of Object.entries(baseline)) {
      expect(existsSync(path.join(repoRoot, file)), `Retired e2e file must be removed from baseline: ${file}`).toBe(true);
      expect(Number.isInteger(count) && count >= 1, `Invalid baseline count for ${file}`).toBe(true);
      total += count;
    }
    expect(total).toBeLessThanOrEqual(103);
  });
});

describe('actual flat config enforcement', () => {
  const eslint = new ESLint({
    cwd: repoRoot,
    overrideConfigFile: path.join(repoRoot, 'eslint.config.mjs'),
  });
  const baseline = loadE2eWaitForTimeoutBaseline();

  async function lintActual(code: string, relativePath: string): Promise<Linter.LintMessage[]> {
    const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, relativePath) });
    expect(result.fatalErrorCount).toBe(0);
    return result.messages.filter(message => message.ruleId === ruleId);
  }

  it('enables the ratchet with the baseline option across e2e/ specs and helpers without affecting other trees', async () => {
    const specConfig = await eslint.calculateConfigForFile(path.join(repoRoot, 'e2e/__planted_probe.spec.ts'));
    expect(specConfig.rules[ruleId]).toEqual([2, { baseline }]);
    expect(specConfig.rules['clubhouse-tests/no-production-source-read']).toBeDefined();

    const helperConfig = await eslint.calculateConfigForFile(path.join(repoRoot, 'e2e/annex-v2/__planted_helper.ts'));
    expect(helperConfig.rules[ruleId]).toEqual([2, { baseline }]);

    const testConfig = await eslint.calculateConfigForFile(path.join(repoRoot, 'test/__planted_probe.test.ts'));
    expect(testConfig.rules[ruleId]).toBeUndefined();

    const srcConfig = await eslint.calculateConfigForFile(path.join(repoRoot, 'src/shared/__planted_probe.ts'));
    expect(srcConfig.rules[ruleId]).toBeUndefined();
  });

  it('enforces planted allowed, violation, and decrease controls through eslint.config.mjs', async () => {
    // Allowed controls: clean unlisted e2e file and non-e2e file.
    expect(await lintActual(makePlantedWaitCode(0), 'e2e/__planted_clean.spec.ts')).toEqual([]);
    expect(await lintActual(makePlantedWaitCode(1), 'test/__planted_outside_e2e.test.ts')).toEqual([]);

    // Violation controls: new spec and nested helper under e2e/.
    expect(await lintActual(makePlantedWaitCode(1), 'e2e/__planted_new_sleep.spec.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed', line: 2 }),
    ]);
    expect(await lintActual(makePlantedWaitCode(1), 'e2e/annex-v2/__planted_helper_sleep.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed', line: 2 }),
    ]);

    // Baselined file controls: exact budget allowed, growth rejected, decrease flagged as stale.
    const multiEntry = Object.entries(baseline).find(([, count]) => count >= 2);
    const singleEntry = Object.entries(baseline).find(([, count]) => count === 1);
    const sampleEntries = [multiEntry, singleEntry].filter((entry): entry is [string, number] => entry !== undefined);

    for (const [file, allowed] of sampleEntries) {
      expect(await lintActual(makePlantedWaitCode(allowed), file)).toEqual([]);
      expect(await lintActual(makePlantedWaitCode(allowed + 1), file)).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: allowed + 2 }),
      ]);
      expect(await lintActual(makePlantedWaitCode(allowed - 1), file)).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
      ]);
      if (allowed > 1) {
        expect(await lintActual(makePlantedWaitCode(0), file)).toEqual([
          expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
        ]);
      }
    }

    // Existing on-disk baselined file passes under the actual config.
    if (sampleEntries.length > 0) {
      const [existingFile] = sampleEntries[0];
      const [result] = await eslint.lintFiles([path.join(repoRoot, existingFile)]);
      expect(result.fatalErrorCount).toBe(0);
      expect(result.messages.filter(message => message.ruleId === ruleId)).toEqual([]);
    }
  });
});

describe('ESLint content cache invalidation', () => {
  it('does not false-pass a warm content cache after baseline budget edits', async () => {
    const owned = await fs.mkdtemp(path.join(os.tmpdir(), 'e2e-wait-ratchet-cache-'));
    try {
      const root = await fs.realpath(owned);
      const e2eDir = path.join(root, 'e2e');
      await fs.mkdir(e2eDir, { recursive: true });
      const probe = path.join(e2eDir, 'probe.spec.ts');
      const baselinePath = path.join(root, 'e2e-wait-for-timeout-baseline.json');
      const cacheLocation = path.join(root, '.eslintcache');

      await fs.writeFile(probe, makePlantedWaitCode(1), 'utf8');
      const writeBaseline = (files: Record<string, number>) =>
        fs.writeFile(baselinePath, JSON.stringify({ version: 1, files }, null, 2) + '\n', 'utf8');

      const runPhase = async (cache: boolean): Promise<Linter.LintMessage[]> => {
        const eslint = new ESLint({
          cwd: root,
          cache,
          cacheStrategy: 'content',
          cacheLocation,
          overrideConfigFile: true,
          overrideConfig: [{
            files: ['e2e/**/*.{js,cjs,mjs,jsx,ts,tsx,cts,mts}'],
            languageOptions: { parser: tsParser },
            plugins: {
              'clubhouse-e2e': {
                rules: { 'no-wait-for-timeout': createE2eWaitForTimeoutRule({ root }) },
              },
            },
            rules: {
              [ruleId]: ['error', { baseline: loadE2eWaitForTimeoutBaseline(baselinePath) }],
            },
          }],
        });
        const [result] = await eslint.lintFiles([probe]);
        expect(result.fatalErrorCount).toBe(0);
        return result.messages;
      };

      // Warm the content cache with a passing file at exact budget (1/1).
      await writeBaseline({ 'e2e/probe.spec.ts': 1 });
      expect(await runPhase(true)).toEqual([]);
      expect(existsSync(cacheLocation)).toBe(true);
      expect(await runPhase(true)).toEqual([]);

      // Lower the budget to 0 without modifying e2e/probe.spec.ts.
      await writeBaseline({});
      const warmTightened = await runPhase(true);
      const coldTightened = await runPhase(false);
      expect(warmTightened).toEqual(coldTightened);
      expect(warmTightened).toEqual([
        expect.objectContaining({ ruleId, messageId: 'disallowed', severity: 2 }),
      ]);

      // Re-warm a passing cache at budget 1, then raise budget to 2 (stale) without touching e2e/probe.spec.ts.
      await writeBaseline({ 'e2e/probe.spec.ts': 1 });
      expect(await runPhase(true)).toEqual([]);

      await writeBaseline({ 'e2e/probe.spec.ts': 2 });
      const warmStale = await runPhase(true);
      const coldStale = await runPhase(false);
      expect(warmStale).toEqual(coldStale);
      expect(warmStale).toEqual([
        expect.objectContaining({ ruleId, messageId: 'stale', severity: 2 }),
      ]);
    } finally {
      await removeTestTempDir(owned);
    }
  });
});
