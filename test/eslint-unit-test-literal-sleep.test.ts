import { existsSync, readFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ESLint, Linter, type Rule } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import {
  createUnitTestLiteralSleepRule,
  loadUnitTestLiteralSleepBaseline,
  parseUnitTestLiteralSleepBaseline,
  unitTestLiteralSleepBaselineScopes,
} from '../eslint-rules/no-unit-test-literal-sleep.mjs';
import { removeTestTempDir } from './temp-dir';

const fixtureRoot = path.resolve('/unit-sleep-ratchet-fixture');
const repoRoot = path.resolve(__dirname, '..');
const ruleId = 'clubhouse-unit-sleeps/no-literal-promise-sleep';
const tsParser = tseslint.parser as unknown as Linter.Parser;
const unitTestGlobs = ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts', 'test/**/*.test.ts'];

function makePlantedSleepCode(count: number): string {
  if (count === 0) {
    return 'export async function probe() {\n  return true;\n}\n';
  }
  const calls = Array.from({ length: count }, () => '  await new Promise<void>(resolve => setTimeout(resolve, 100));').join('\n');
  return `export async function probe() {\n${calls}\n}\n`;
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
        'clubhouse-unit-sleeps': {
          rules: { 'no-literal-promise-sleep': createUnitTestLiteralSleepRule({ root: fixtureRoot }) },
        },
      },
      rules: { [ruleId]: ['error', { baseline }] },
    }],
    { filename: path.join(fixtureRoot, filename) },
  );
  expect(messages.some(message => message.fatal)).toBe(false);
  return messages;
}

describe('clubhouse-unit-sleeps/no-literal-promise-sleep rule', () => {
  it.each([
    'await new Promise(resolve => setTimeout(resolve, 500));',
    'await new Promise<void>(r => setTimeout(r, 1_000));',
    'await new Promise((res) => setTimeout(res, 80));',
    'await new Promise(done => setTimeout(done, 25));',
    'await new Promise(resolve => setTimeout(resolve, 0));',
    'await new Promise((resolve, reject) => { setTimeout(resolve, 10); });',
    'await new Promise(function (wake) { setTimeout(wake, 25); });',
    'await new Promise<void>((resolve: () => void) => setTimeout(resolve, 5));',
    'await new Promise(r => setTimeout(r as () => void, 5));',
    'await new Promise(r => { const timer = setTimeout(r, 5); void timer; });',
    'await new Promise(r => { queueMicrotask(() => setTimeout(r, 5)); });',
  ])('rejects a literal Promise sleep in an unlisted unit test: %s', code => {
    const messages = lintWithRule(code);
    expect(messages).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed' }),
    ]);
  });

  it.each([
    // Delayed callbacks that are not a Promise executor's resolve parameter.
    'const callback = () => {}; setTimeout(callback, 10);',
    'function run(r: () => void) { setTimeout(r, 5); } run(() => {});',
    'await new Promise(resolve => { const other = () => resolve(1); setTimeout(other, 10); });',
    // The executor's reject parameter, and a shadowing parameter in a nested function.
    'await new Promise((resolve, reject) => setTimeout(reject, 10)).catch(() => {});',
    'await new Promise(r => { function inner(r: () => void) { setTimeout(r, 5); } inner(r); });',
    // Non-literal delays, constants, helpers and extra arguments.
    'const ms = 10; await new Promise(r => setTimeout(r, ms));',
    'const SLEEP_MS = 10; await new Promise(r => setTimeout(r, SLEEP_MS));',
    'const sleep = (ms: number) => new Promise(r => setTimeout(r, ms)); await sleep(10);',
    'await new Promise(r => setTimeout(r));',
    'await new Promise(r => setTimeout(r, 10, "value"));',
    // Other timer APIs and fake-timer advancement.
    'await new Promise(r => setImmediate(r));',
    'await new Promise(r => setInterval(r, 10));',
    'await vi.advanceTimersByTimeAsync(100);',
    'vi.advanceTimersByTime(100);',
    // Known limitations: wrapped callbacks and qualified timers are not matched.
    'await new Promise(resolve => setTimeout(() => resolve(), 10));',
    'await new Promise(r => globalThis.setTimeout(r, 10));',
    // A lexically shadowed Promise is not the built-in.
    'class Promise { constructor(run: (r: () => void) => void) { run(() => {}); } } await new Promise(r => setTimeout(r, 5));',
    'function make(Promise: new (run: (r: () => void) => void) => unknown) { return new Promise(r => setTimeout(r, 5)); } make(Object as never);',
    // A local binding is not the global timer.
    'const setTimeout = (cb: () => void, _ms: number) => cb(); await new Promise(r => setTimeout(r, 5));',
    // Comments and strings.
    '// await new Promise(r => setTimeout(r, 100));',
    "const source = 'new Promise(r => setTimeout(r, 100))';",
  ])('allows code that is not a literal Promise sleep: %s', code => {
    expect(lintWithRule(code)).toEqual([]);
  });

  it('applies to the same sleep in .test.tsx, scripts/ and test/ unit-test files', () => {
    for (const filename of [
      'src/renderer/planted.test.tsx',
      'src/planted.test.ts',
      'scripts/ci/planted.test.ts',
      'scripts/planted.test.ts',
      'test/planted.test.ts',
      'test/annex-v2/planted.test.ts',
    ]) {
      expect(lintWithRule(makePlantedSleepCode(1), {}, filename)).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed', line: 2 }),
      ]);
    }
  });

  it('enforces exact per-file budgets, rejects net growth/new files, and flags stale allowances', () => {
    const baseline = { 'src/existing.test.ts': 2 };

    // Allowed: exact existing count.
    expect(lintWithRule(makePlantedSleepCode(2), baseline, 'src/existing.test.ts')).toEqual([]);

    // Violation: net growth reports only the excess calls.
    expect(lintWithRule(makePlantedSleepCode(3), baseline, 'src/existing.test.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: 4 }),
    ]);
    expect(lintWithRule(makePlantedSleepCode(4), baseline, 'src/existing.test.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: 4 }),
      expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: 5 }),
    ]);

    // Violation: new/unlisted file gets zero allowance.
    expect(lintWithRule(makePlantedSleepCode(1), baseline, 'src/new-file.test.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed', line: 2 }),
    ]);

    // Decrease: stale allowance requires ratcheting the baseline down.
    expect(lintWithRule(makePlantedSleepCode(1), baseline, 'src/existing.test.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
    ]);
    expect(lintWithRule(makePlantedSleepCode(0), baseline, 'src/existing.test.ts')).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
    ]);
  });

  it.each([
    ['[]', /JSON object/],
    ['{"version":2,"files":{}}', /version/],
    ['{"version":1,"files":[]}', /"files" object/],
    ['{"version":1,"files":{"e2e/nav.spec.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/index.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src\\\\main\\\\a.test.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/../e2e/a.test.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/a.test.ts":0}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/a.test.ts":-1}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/a.test.ts":1.5}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/a.test.ts":"1"}}', /Invalid.*count/],
  ] as const)('rejects malformed baseline JSON: %s', (raw, pattern) => {
    expect(() => parseUnitTestLiteralSleepBaseline(raw)).toThrow(pattern);
  });

  it('rejects invalid baseline rule options via schema validation', () => {
    expect(() => lintWithRule(makePlantedSleepCode(0), { 'src/planted.test.ts': 0 })).toThrow();
  });
});

describe('checked-in baseline integrity', () => {
  it('keeps sorted, existing unit-test paths with positive integer counts within the ratchet ceiling', () => {
    const baselinePath = path.join(repoRoot, 'eslint-rules/unit-test-literal-sleep-baseline.json');
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
      version: number;
      issue: string;
      sourceCommit: string;
      files: Record<string, number>;
    };
    const baseline = loadUnitTestLiteralSleepBaseline(baselinePath);
    const keys = Object.keys(baseline);

    expect(parsed.version).toBe(1);
    expect(parsed.issue).toBe('#4529');
    expect(parsed.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(keys).toEqual([...keys].sort());

    let total = 0;
    for (const [file, count] of Object.entries(baseline)) {
      expect(existsSync(path.join(repoRoot, file)), `Retired test file must be removed from baseline: ${file}`).toBe(true);
      expect(Number.isInteger(count) && count >= 1, `Invalid baseline count for ${file}`).toBe(true);
      total += count;
    }
    // Lower this ceiling whenever the baseline shrinks; it must never rise.
    expect(total).toBeLessThanOrEqual(179);
  });
});

describe('actual flat config enforcement', () => {
  const eslint = new ESLint({
    cwd: repoRoot,
    overrideConfigFile: path.join(repoRoot, 'eslint.config.mjs'),
  });
  const baseline = loadUnitTestLiteralSleepBaseline();

  async function lintActual(code: string, relativePath: string): Promise<Linter.LintMessage[]> {
    const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, relativePath) });
    expect(result.fatalErrorCount).toBe(0);
    return result.messages.filter(message => message.ruleId === ruleId);
  }

  it('enables the ratchet with only each file\'s own baseline row for unit-test files only', async () => {
    for (const unitTest of [
      'src/__planted_probe.test.ts',
      'src/main/__planted_probe.test.ts',
      'src/renderer/__planted_probe.test.tsx',
      'scripts/__planted_probe.test.ts',
      'scripts/ci/__planted_probe.test.ts',
      'test/__planted_probe.test.ts',
      'test/annex-v2/__planted_probe.test.ts',
    ]) {
      const config = await eslint.calculateConfigForFile(path.join(repoRoot, unitTest));
      expect(config.rules[ruleId], unitTest).toEqual([2, { baseline: {} }]);
    }

    // A baselined file's resolved option holds that row alone, never the whole baseline.
    for (const [file, allowed] of Object.entries(baseline).slice(0, 5)) {
      const config = await eslint.calculateConfigForFile(path.join(repoRoot, file));
      expect(config.rules[ruleId], file).toEqual([2, { baseline: { [file]: allowed } }]);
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

  it('enforces planted allowed, violation, and decrease controls through eslint.config.mjs', async () => {
    // Allowed controls: clean unit test, and the same sleep outside unit tests.
    expect(await lintActual(makePlantedSleepCode(0), 'src/main/__planted_clean.test.ts')).toEqual([]);
    expect(await lintActual(makePlantedSleepCode(1), 'e2e/__planted_outside.spec.ts')).toEqual([]);
    expect(await lintActual(makePlantedSleepCode(1), 'src/main/__planted_helper.ts')).toEqual([]);

    // Violation controls: new unit tests in each covered tree.
    for (const file of [
      'src/main/__planted_new_sleep.test.ts',
      'src/renderer/__planted_new_sleep.test.tsx',
      'scripts/__planted_new_sleep.test.ts',
      'scripts/ci/__planted_new_sleep.test.ts',
      'test/__planted_new_sleep.test.ts',
      'test/annex-v2/__planted_new_sleep.test.ts',
    ]) {
      expect(await lintActual(makePlantedSleepCode(1), file), file).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed', line: 2 }),
      ]);
    }

    // Baselined file controls, chosen from whatever entries remain as the baseline
    // shrinks (possibly none): first, middle, last and any depth-one entry. Exact
    // budget allowed, growth rejected, decrease flagged as stale. Planted baselines
    // in the Linter-based tests above cover the multi-count and single-count cases.
    const entries = Object.entries(baseline);
    const depthOne = entries.filter(([file]) => /^(?:src|scripts|test)\/[^/]+$/.test(file));
    const sampleEntries = [...new Map(
      [entries[0], entries[Math.floor(entries.length / 2)], entries[entries.length - 1], ...depthOne.slice(0, 2)]
        .filter((entry): entry is [string, number] => entry !== undefined),
    ).entries()];

    for (const [file, allowed] of sampleEntries) {
      expect(await lintActual(makePlantedSleepCode(allowed), file)).toEqual([]);
      expect(await lintActual(makePlantedSleepCode(allowed + 1), file)).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'exceeded', line: allowed + 2 }),
      ]);
      expect(await lintActual(makePlantedSleepCode(allowed - 1), file)).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
      ]);
      if (allowed > 1) {
        expect(await lintActual(makePlantedSleepCode(0), file)).toEqual([
          expect.objectContaining({ ruleId, severity: 2, messageId: 'stale' }),
        ]);
      }
    }

    // Existing on-disk files pass under the actual config at their current budget,
    // whatever it is: the sampled entries, and the depth-one test/e2e-cleanup.test.ts
    // (which has had literal sleeps and may reach a zero budget with no entry).
    const onDisk = [...new Set([...sampleEntries.map(([file]) => file), 'test/e2e-cleanup.test.ts'])];
    for (const file of onDisk) {
      const [result] = await eslint.lintFiles([path.join(repoRoot, file)]);
      expect(result.fatalErrorCount).toBe(0);
      expect(result.messages.filter(message => message.ruleId === ruleId), file).toEqual([]);
    }
  });
});

describe('baseline option scopes', () => {
  const baselineFor = (files: Record<string, number>) => parseUnitTestLiteralSleepBaseline(JSON.stringify({ version: 1, files }));
  const configFor = (baseline: Record<string, number>, rule: Rule.RuleModule = createUnitTestLiteralSleepRule({ root: fixtureRoot })) => [
    {
      files: unitTestGlobs,
      languageOptions: { parser: tsParser },
      plugins: { 'clubhouse-unit-sleeps': { rules: { 'no-literal-promise-sleep': rule } } },
      rules: { [ruleId]: ['error', { baseline: {} }] },
    },
    ...unitTestLiteralSleepBaselineScopes(baseline).map(({ files, baseline: scoped }) => ({
      files,
      rules: { [ruleId]: ['error', { baseline: scoped }] },
    })),
  ] as Linter.Config[];

  it('keeps literal filenames with glob characters exact and gives every other file a zero default', async () => {
    const owned = await fs.mkdtemp(path.join(os.tmpdir(), 'unit-sleep-ratchet-scope-'));
    try {
      const root = await fs.realpath(owned);
      const globFile = 'src/[id]/(group)/a{b}!c+d@e*f?.test.ts';
      const baseline = baselineFor({ [globFile]: 2, 'src/plain.test.ts': 1 });
      const eslint = new ESLint({
        cwd: root,
        overrideConfigFile: true,
        overrideConfig: configFor(baseline, createUnitTestLiteralSleepRule({ root })),
      });
      const lint = async (file: string, count: number) => {
        const [result] = await eslint.lintText(makePlantedSleepCode(count), { filePath: path.join(root, file) });
        expect(result.fatalErrorCount).toBe(0);
        return result.messages.filter(message => message.ruleId === ruleId);
      };

      // Own-property lookup of the literal path: exact budget, growth and decrease.
      expect(await lint(globFile, 2)).toEqual([]);
      expect(await lint(globFile, 3)).toEqual([expect.objectContaining({ messageId: 'exceeded' })]);
      expect(await lint(globFile, 1)).toEqual([expect.objectContaining({ messageId: 'stale' })]);
      // A sibling that merely matches the wildcard pattern has no row, so its allowance is zero.
      const sibling = 'src/(id)/[group]/a{b}!c+d@e*f?.test.ts';
      expect(await lint(sibling, 0)).toEqual([]);
      expect(await lint(sibling, 1)).toEqual([expect.objectContaining({ messageId: 'disallowed' })]);
      // An ordinary row and an unlisted file are unaffected by the glob-character scope.
      expect(await lint('src/plain.test.ts', 1)).toEqual([]);
      expect(await lint('src/plain.test.ts', 2)).toEqual([expect.objectContaining({ messageId: 'exceeded' })]);
      expect(await lint('src/unlisted.test.ts', 1)).toEqual([expect.objectContaining({ messageId: 'disallowed' })]);
    } finally {
      await removeTestTempDir(owned);
    }
  });

  it('keeps rejecting backslash paths and routes ordinary rows to exact single-row scopes', () => {
    expect(() => parseUnitTestLiteralSleepBaseline('{"version":1,"files":{"src\\\\a.test.ts":1}}')).toThrow(/Invalid.*path/);
    expect(unitTestLiteralSleepBaselineScopes(baselineFor({ 'src/a.test.ts': 1, 'test/b.test.ts': 3 }))).toEqual([
      { files: ['src/a.test.ts'], baseline: { 'src/a.test.ts': 1 } },
      { files: ['test/b.test.ts'], baseline: { 'test/b.test.ts': 3 } },
    ]);
    expect(unitTestLiteralSleepBaselineScopes({})).toEqual([]);
  });
});

describe('ESLint content cache invalidation', () => {
  it('does not false-pass a warm content cache after baseline budget edits and reuses unaffected files', async () => {
    const owned = await fs.mkdtemp(path.join(os.tmpdir(), 'unit-sleep-ratchet-cache-'));
    try {
      const root = await fs.realpath(owned);
      const srcDir = path.join(root, 'src');
      await fs.mkdir(srcDir, { recursive: true });
      const probe = path.join(srcDir, 'probe.test.ts');
      const stable = path.join(srcDir, 'stable.test.ts');
      const baselinePath = path.join(root, 'unit-test-literal-sleep-baseline.json');

      await fs.writeFile(probe, makePlantedSleepCode(1), 'utf8');
      await fs.writeFile(stable, makePlantedSleepCode(1), 'utf8');
      const writeBaseline = (files: Record<string, number>) =>
        fs.writeFile(baselinePath, JSON.stringify({ version: 1, files }, null, 2) + '\n', 'utf8');

      // The rule's create() runs only when a file is actually linted, so it records which files were not served from cache.
      let linted: string[] = [];
      const runPhase = async (cache: boolean, shape: 'scoped' | 'whole' = 'scoped') => {
        const rule = createUnitTestLiteralSleepRule({ root });
        const counted: Rule.RuleModule = {
          ...rule,
          create(context) {
            linted.push(path.relative(root, context.filename).replace(/\\/g, '/'));
            return rule.create(context);
          },
        };
        const baseline = loadUnitTestLiteralSleepBaseline(baselinePath);
        const eslint = new ESLint({
          cwd: root,
          cache,
          cacheStrategy: 'content',
          cacheLocation: path.join(root, shape === 'scoped' ? '.eslintcache' : '.eslintcache-whole'),
          overrideConfigFile: true,
          // The whole shape is the previous wiring; it exists only to prove this fixture can see a needless relint.
          overrideConfig: shape === 'scoped'
            ? configFor(baseline, counted)
            : [{
              files: unitTestGlobs,
              languageOptions: { parser: tsParser },
              plugins: { 'clubhouse-unit-sleeps': { rules: { 'no-literal-promise-sleep': counted } } },
              rules: { [ruleId]: ['error', { baseline }] },
            }] as Linter.Config[],
        });
        const results = await eslint.lintFiles([probe, stable]);
        for (const result of results) expect(result.fatalErrorCount).toBe(0);
        return [...results].sort((a, b) => a.filePath.localeCompare(b.filePath)).map(result => result.messages);
      };
      const takeLinted = () => { const files = [...linted].sort(); linted = []; return files; };

      // Warm the content cache with both files at exact budget (1/1), then prove a repeat reuses both.
      await writeBaseline({ 'src/probe.test.ts': 1, 'src/stable.test.ts': 1 });
      expect(await runPhase(true)).toEqual([[], []]);
      expect(existsSync(path.join(root, '.eslintcache'))).toBe(true);
      expect(takeLinted()).toEqual(['src/probe.test.ts', 'src/stable.test.ts']);
      expect(await runPhase(true)).toEqual([[], []]);
      expect(takeLinted()).toEqual([]);

      // Remove only the probe's row without modifying either file: probe must be re-linted, stable must be reused.
      await writeBaseline({ 'src/stable.test.ts': 1 });
      const warmTightened = await runPhase(true);
      expect(takeLinted()).toEqual(['src/probe.test.ts']);
      const coldTightened = await runPhase(false);
      takeLinted();
      expect(warmTightened).toEqual(coldTightened);
      expect(warmTightened).toEqual([
        [expect.objectContaining({ ruleId, messageId: 'disallowed', severity: 2 })],
        [],
      ]);

      // Re-warm at budget 1, then raise the probe to 2 (stale) without touching either file.
      await writeBaseline({ 'src/probe.test.ts': 1, 'src/stable.test.ts': 1 });
      expect(await runPhase(true)).toEqual([[], []]);
      takeLinted();
      await writeBaseline({ 'src/probe.test.ts': 2, 'src/stable.test.ts': 1 });
      const warmStale = await runPhase(true);
      expect(takeLinted()).toEqual(['src/probe.test.ts']);
      const coldStale = await runPhase(false);
      takeLinted();
      expect(warmStale).toEqual(coldStale);
      expect(warmStale).toEqual([
        [expect.objectContaining({ ruleId, messageId: 'stale', severity: 2 })],
        [],
      ]);

      // Adding a row for a previously unlisted file also re-lints only that file (stable stays reused).
      await writeBaseline({ 'src/probe.test.ts': 1 });
      expect(await runPhase(true)).toEqual([[], [expect.objectContaining({ ruleId, messageId: 'disallowed' })]]);
      takeLinted();
      await writeBaseline({ 'src/probe.test.ts': 1, 'src/stable.test.ts': 1 });
      const warmAdded = await runPhase(true);
      expect(takeLinted()).toEqual(['src/stable.test.ts']);
      expect(warmAdded).toEqual([[], []]);

      // Control: the previous whole-baseline option relints the stable file when only the probe row changes.
      await writeBaseline({ 'src/probe.test.ts': 1, 'src/stable.test.ts': 1 });
      await runPhase(true, 'whole');
      takeLinted();
      await writeBaseline({ 'src/probe.test.ts': 2, 'src/stable.test.ts': 1 });
      await runPhase(true, 'whole');
      expect(takeLinted()).toEqual(['src/probe.test.ts', 'src/stable.test.ts']);
    } finally {
      await removeTestTempDir(owned);
    }
  });
});
