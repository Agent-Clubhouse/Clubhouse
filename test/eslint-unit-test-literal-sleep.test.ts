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
    expect(total).toBeLessThanOrEqual(172);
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

describe('ESLint content cache invalidation', () => {
  it('does not false-pass a warm content cache after baseline budget edits and reuses unaffected files', async () => {
    const owned = await fs.mkdtemp(path.join(os.tmpdir(), 'unit-sleep-ratchet-cache-'));
    try {
      const root = await fs.realpath(owned);
      const srcDir = path.join(root, 'src');
      await fs.mkdir(path.join(srcDir, 'dir'), { recursive: true });
      const baselinePath = path.join(root, 'unit-test-literal-sleep-baseline.json');
      // Literal glob-character names (valid on every platform): a changed row, a stable row, and unlisted files
      // that a wildcard scope or a glob-interpreted `[a]` pattern would have matched. Plain files cover the exact-string scopes.
      const changed = 'src/[a].test.ts';
      const stableGlob = 'src/[b].test.ts';
      const stablePlain = 'src/stable.test.ts';
      const colliding = 'src/(a).test.ts';
      const unlistedPlain = 'src/a.test.ts';
      const aliasRow = 'src/dir/[g].test.ts';
      // On POSIX a backslash is a filename character, not a separator: this unlisted file must not alias the row above.
      const alias = process.platform === 'win32' ? undefined : 'src/dir\\[g].test.ts';
      const all = [changed, stableGlob, stablePlain, colliding, unlistedPlain, aliasRow, ...(alias ? [alias] : [])];
      for (const file of all) await fs.writeFile(path.join(root, file), makePlantedSleepCode(1), 'utf8');
      const writeBaseline = (files: Record<string, number>) =>
        fs.writeFile(baselinePath, JSON.stringify({ version: 1, files }, null, 2) + '\n', 'utf8');
      const rows = (overrides: Record<string, number | undefined> = {}) => {
        const files: Record<string, number> = { [changed]: 1, [stableGlob]: 1, [stablePlain]: 1, [aliasRow]: 1 };
        for (const [file, count] of Object.entries(overrides)) {
          if (count === undefined) delete files[file]; else files[file] = count;
        }
        return files;
      };
      const posix = (file: string) => file.split(path.sep).join('/');

      // The rule's create() runs only when a file is actually linted, so it records which files were not served from cache.
      let linted: string[] = [];
      const runPhase = async (cache: boolean, shape: 'scoped' | 'whole' = 'scoped') => {
        const rule = createUnitTestLiteralSleepRule({ root });
        const counted: Rule.RuleModule = {
          ...rule,
          create(context) {
            linted.push(posix(path.relative(root, context.filename)));
            return rule.create(context);
          },
        };
        const baseline = loadUnitTestLiteralSleepBaseline(baselinePath);
        const entries = [{
          files: unitTestGlobs,
          languageOptions: { parser: tsParser },
          plugins: { 'clubhouse-unit-sleeps': { rules: { 'no-literal-promise-sleep': counted } } },
          rules: { [ruleId]: ['error', { baseline: shape === 'whole' ? baseline : {} }] },
        }, ...(shape === 'scoped' ? unitTestLiteralSleepBaselineScopes(baseline, { root }).map(({ files, baseline: scoped }) => ({
          files,
          rules: { [ruleId]: ['error', { baseline: scoped }] },
        })) : [])];
        const eslint = new ESLint({
          cwd: root,
          cache,
          cacheStrategy: 'content',
          // ESLint deletes the cache file it is given when cache is false, so the cold lint must never share the warm file.
          cacheLocation: path.join(root, !cache ? '.eslintcache-cold' : shape === 'scoped' ? '.eslintcache' : '.eslintcache-whole'),
          overrideConfigFile: true,
          // The real config is built with tseslint.config; the whole shape is the previous wiring, kept only to
          // prove this fixture can see a needless relint.
          overrideConfig: tseslint.config(...(entries as never[])) as Linter.Config[],
        });
        // A directory pattern enumerates the bracketed names as literal files rather than reading them as globs.
        const results = await eslint.lintFiles([srcDir]);
        const byFile: Record<string, Linter.LintMessage[]> = {};
        for (const result of results) {
          expect(result.fatalErrorCount).toBe(0);
          byFile[posix(path.relative(root, result.filePath))] = result.messages;
        }
        return byFile;
      };
      const takeLinted = () => { const files = [...linted].sort(); linted = []; return files; };
      const only = (...files: string[]) => [...files].sort();
      const disallowed = [expect.objectContaining({ ruleId, messageId: 'disallowed', severity: 2 })];
      const stale = [expect.objectContaining({ ruleId, messageId: 'stale', severity: 2 })];
      // Every unlisted file always has one finding; listed files default to none unless overridden.
      const expected = (overrides: Record<string, unknown> = {}) => ({
        [changed]: [], [stableGlob]: [], [stablePlain]: [], [aliasRow]: [],
        [colliding]: disallowed, [unlistedPlain]: disallowed, ...(alias ? { [alias]: disallowed } : {}),
        ...overrides,
      });

      // Warm the content cache at exact budgets. A repeat reuses everything, then a strictly cold run uses its own cache file.
      await writeBaseline(rows());
      expect(await runPhase(true)).toEqual(expected());
      expect(existsSync(path.join(root, '.eslintcache'))).toBe(true);
      expect(takeLinted()).toEqual(only(...all));
      expect(await runPhase(true)).toEqual(expected());
      expect(takeLinted()).toEqual([]);

      // Remove only one glob-named row without touching any file: only that file is re-linted; the other glob row,
      // the plain row, the alias row and every unlisted name (including a.test.ts) are reused. Warm results equal cold.
      await writeBaseline(rows({ [changed]: undefined }));
      const warmTightened = await runPhase(true);
      expect(takeLinted()).toEqual(only(changed));
      const coldTightened = await runPhase(false);
      expect(takeLinted()).toEqual(only(...all));
      expect(warmTightened).toEqual(coldTightened);
      expect(warmTightened).toEqual(expected({ [changed]: disallowed }));
      expect(existsSync(path.join(root, '.eslintcache'))).toBe(true);

      // Re-warm at budget 1, then raise that row to 2 (stale): again only that file is re-linted.
      await writeBaseline(rows());
      await runPhase(true);
      expect(takeLinted()).toEqual(only(changed));
      await writeBaseline(rows({ [changed]: 2 }));
      const warmStale = await runPhase(true);
      expect(takeLinted()).toEqual(only(changed));
      const coldStale = await runPhase(false);
      takeLinted();
      expect(warmStale).toEqual(coldStale);
      expect(warmStale).toEqual(expected({ [changed]: stale }));

      // Editing the other glob row and a plain row each re-lints only their own file.
      await writeBaseline(rows({ [stableGlob]: 2 }));
      await runPhase(true);
      expect(takeLinted()).toEqual(only(changed, stableGlob));
      await writeBaseline(rows({ [stableGlob]: 2, [stablePlain]: 2 }));
      expect(await runPhase(true)).toEqual(expected({ [stableGlob]: stale, [stablePlain]: stale }));
      expect(takeLinted()).toEqual(only(stablePlain));

      // Adding a row for a previously unlisted colliding name re-lints only that file; a.test.ts stays reused and flagged.
      await writeBaseline({ ...rows({ [stableGlob]: 2, [stablePlain]: 2 }), [colliding]: 1 });
      const warmAdded = await runPhase(true);
      expect(takeLinted()).toEqual(only(colliding));
      expect(warmAdded[colliding]).toEqual([]);
      expect(warmAdded[unlistedPlain]).toEqual(disallowed);

      // Control: the previous whole-baseline option relints every file when only one row changes.
      await writeBaseline(rows());
      await runPhase(true, 'whole');
      takeLinted();
      await writeBaseline(rows({ [changed]: 2 }));
      await runPhase(true, 'whole');
      expect(takeLinted()).toEqual(only(...all));
    } finally {
      await removeTestTempDir(owned);
    }
  });
});
