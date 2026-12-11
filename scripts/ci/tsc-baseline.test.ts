import { spawnSync } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestTempDirSync } from '../../test/temp-dir';
import { buildTscArgs, checkBaseline, counted, countsOf, parseCliArgs, parseDiagnostics, runTsc } from './tsc-baseline.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

function workflowJob(id: string): string {
  const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
  expect(start, id).toBeGreaterThan(-1);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
}

let cwd: string;
let printed: string[];
beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-baseline-')); printed = []; });
afterEach(() => { removeTestTempDirSync(cwd); });

const errors = (counts: Record<string, number>) => Object.entries(counts)
  .flatMap(([file, n]) => Array.from({ length: n }, (_, i) => `${file}(${i + 1},1): error TS2322: Type 'string' is not assignable to type 'number'.\n  Detail on a second line.`))
  .join('\n');

/** Runs the check against a `tsc` that reports these errors per file. */
function check(counts: Record<string, number>, update = false) {
  const output = errors(counts);
  return checkBaseline({
    project: 'tsconfig.tests.json', baselinePath: 'baseline.json', update, cwd,
    tsc: () => ({ status: output ? 2 : 0, output }), log: (line: string) => printed.push(line),
  });
}

// reads the file the script wrote
const written = () => fs.readFileSync(path.join(cwd, 'baseline.json'), 'utf8');
const baseline = () => JSON.parse(written());
const hold = (counts: Record<string, number>) => fs.writeFileSync(path.join(cwd, 'baseline.json'), JSON.stringify(counts));

describe('typecheck baseline (#4508)', () => {
  it('passes at the baseline', () => {
    hold({ 'src/a.test.ts': 2 });
    expect(check({ 'src/a.test.ts': 2 })).toBe(0);
  });

  it('fails when a file’s count rose, and lists its errors', () => {
    hold({ 'src/a.test.ts': 2, 'src/b.test.ts': 5 });
    expect(check({ 'src/a.test.ts': 3, 'src/b.test.ts': 1 })).toBe(1);
    expect(printed.join('\n')).toContain('src/a.test.ts: 3 type errors, 2 allowed');
    expect(printed.join('\n')).toContain('src/a.test.ts(3,1): error TS2322');
  });

  // Only counts are kept, so the new error can be anywhere in the file.
  it('lists every error of a file whose count rose', () => {
    hold({ 'src/a.test.ts': 40 });
    expect(check({ 'src/a.test.ts': 41 })).toBe(1);
    expect(printed.join('\n')).toContain('src/a.test.ts(41,1): error TS2322');
  });

  it('fails when a file outside the baseline has errors', () => {
    hold({ 'src/a.test.ts': 2 });
    expect(check({ 'src/a.test.ts': 2, 'src/new.test.ts': 1 })).toBe(1);
    expect(printed.join('\n')).toContain('src/new.test.ts: 1 type errors, 0 allowed');
  });

  it('passes with fewer errors, and says how to lock that in', () => {
    hold({ 'src/a.test.ts': 2 });
    expect(check({})).toBe(0);
    expect(printed.join('\n')).toContain('--update');
    expect(baseline()).toEqual({ 'src/a.test.ts': 2 });
  });

  it('--update lowers and drops entries', () => {
    hold({ 'src/a.test.ts': 2, 'src/b.test.ts': 5 });
    expect(check({ 'src/b.test.ts': 4 }, true)).toBe(0);
    expect(baseline()).toEqual({ 'src/b.test.ts': 4 });
  });

  it.each(['TS7011', 'TS7018'])('doesn’t count %s, alone or beside errors that do', (code) => {
    hold({ 'src/a.test.ts': 1 });
    const widened = (file: string) => `${file}(9,9): error ${code}: implicitly has an 'any' type.`;
    const run = (output: string) => checkBaseline({ project: 'p.json', baselinePath: 'baseline.json', update: true, cwd, tsc: () => ({ status: 2, output }), log: () => {} });
    expect(run(`${errors({ 'src/a.test.ts': 1 })}\n${widened('src/a.test.ts')}\n${widened('src/new.test.ts')}`)).toBe(0);
    expect(baseline()).toEqual({ 'src/a.test.ts': 1 });
    // A check that found nothing else still completed.
    expect(run(widened('src/new.test.ts'))).toBe(0);
    expect(baseline()).toEqual({});
  });

  it('still counts the other implicit-any errors', () => {
    hold({});
    const output = 'src/a.test.ts(1,1): error TS7006: Parameter \'x\' implicitly has an \'any\' type.';
    expect(checkBaseline({ project: 'p.json', baselinePath: 'baseline.json', cwd, tsc: () => ({ status: 2, output }), log: () => {} })).toBe(1);
  });

  it.each([
    ['raise a count', { 'src/a.test.ts': 3 }],
    ['add a file', { 'src/a.test.ts': 1, 'src/new.test.ts': 1 }],
  ])('--update refuses to %s, and writes nothing', (_name, counts) => {
    hold({ 'src/a.test.ts': 2 });
    expect(check(counts, true)).toBe(1);
    expect(baseline()).toEqual({ 'src/a.test.ts': 2 });
  });

  it('creates a missing baseline only with --update, one sorted entry per line', () => {
    expect(check({ 'src/b.test.ts': 1 })).toBe(1);
    expect(check({ 'src/b.test.ts': 1, 'src/a.test.ts': 2 }, true)).toBe(0);
    expect(written()).toBe('{\n  "src/a.test.ts": 2,\n  "src/b.test.ts": 1\n}\n');
  });

  it.each([
    ['was killed', null, errors({ 'src/a.test.ts': 1 })],
    ['ran out of memory', 134, 'FATAL ERROR: JavaScript heap out of memory'],
    ['failed without a diagnostic', 2, ''],
    ['couldn’t read the project', 1, 'error TS5058: The specified path does not exist.'],
  ])('fails, and keeps the baseline, when tsc %s', (_name, status, output) => {
    hold({ 'src/a.test.ts': 2 });
    const code = checkBaseline({ project: 'p.json', baselinePath: 'baseline.json', update: true, cwd, tsc: () => ({ status, output }), log: () => {} });
    expect(code).toBe(1);
    expect(baseline()).toEqual({ 'src/a.test.ts': 2 });
  });

  it('reads Windows line endings and separators', () => {
    const { byFile } = parseDiagnostics('src\\a.test.ts(1,2): error TS2304: Cannot find name \'x\'.\r\n');
    expect([...byFile.keys()]).toEqual(['src/a.test.ts']);
  });

  // The real compiler, so a change to what it prints shows here.
  it('counts the errors the installed tsc reports', { timeout: 60_000 }, () => {
    fs.writeFileSync(path.join(cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions: { types: [], noImplicitAny: true, strictNullChecks: false }, files: ['a.ts'] }));
    // The last line raises TS7018 and TS7011, which aren't counted.
    fs.writeFileSync(path.join(cwd, 'a.ts'), 'const n: number = "one";\nconst s: string = 2;\nexport { n, s };\nexport const quiet = { error: null, none: () => undefined };\n');
    expect(checkBaseline({ project: 'tsconfig.json', baselinePath: 'baseline.json', update: true, cwd, log: () => {} })).toBe(0);
    expect(baseline()).toEqual({ 'a.ts': 2 });
  });

  describe('incremental tsBuildInfo support (#4714)', () => {
    it('parses optional --tsbuildinfo flags and rejects malformed CLI invocations', () => {
      expect(parseCliArgs(['tsconfig.tests.json', 'tsconfig.tests.baseline.json'])).toEqual({
        project: 'tsconfig.tests.json',
        baselinePath: 'tsconfig.tests.baseline.json',
        update: false,
        tsBuildInfoFile: undefined,
      });
      expect(parseCliArgs(['tsconfig.tests.json', 'tsconfig.tests.baseline.json', '--tsbuildinfo', '.cache/tsc/tests.tsbuildinfo'])).toEqual({
        project: 'tsconfig.tests.json',
        baselinePath: 'tsconfig.tests.baseline.json',
        update: false,
        tsBuildInfoFile: '.cache/tsc/tests.tsbuildinfo',
      });
      expect(parseCliArgs(['tsconfig.tests.json', 'tsconfig.tests.baseline.json', '--update', '--tsbuildinfo=.cache/tsc/tests.tsbuildinfo'])).toEqual({
        project: 'tsconfig.tests.json',
        baselinePath: 'tsconfig.tests.baseline.json',
        update: true,
        tsBuildInfoFile: '.cache/tsc/tests.tsbuildinfo',
      });

      for (const badArgs of [
        [],
        ['tsconfig.tests.json'],
        ['a', 'b', 'c'],
        ['a', 'b', '--unknown'],
        ['a', 'b', '--tsbuildinfo'],
        ['a', 'b', '--tsbuildinfo', '--update'],
        ['a', 'b', '--tsbuildinfo='],
        ['a', 'b', '--tsbuildinfo', 'one.tsbuildinfo', '--tsbuildinfo', 'two.tsbuildinfo'],
      ]) {
        expect(() => parseCliArgs(badArgs), badArgs.join(' ')).toThrow('usage:');
      }
    });

    it('adds --incremental and --tsBuildInfoFile only when tsBuildInfoFile is requested', () => {
      const withoutCache = buildTscArgs('tsconfig.tests.json', cwd);
      expect(withoutCache).not.toContain('--incremental');
      expect(withoutCache).not.toContain('--tsBuildInfoFile');

      const withCache = buildTscArgs('tsconfig.tests.json', cwd, { tsBuildInfoFile: '.cache/tsc/tests.tsbuildinfo' });
      expect(withCache).toContain('--incremental');
      expect(withCache).toContain('--tsBuildInfoFile');
      expect(withCache[withCache.indexOf('--tsBuildInfoFile') + 1]).toBe(path.resolve(cwd, '.cache/tsc/tests.tsbuildinfo'));
    });

    it('keeps real-compiler cold and warm baseline parity across transitive errors, ambient errors, fixes, and corrupt build info', { timeout: 60_000 }, () => {
      const write = (rel: string, content: string) => fs.writeFileSync(path.join(cwd, rel), content);
      const buildInfoRel = '.cache/tsc/tests.tsbuildinfo';
      const buildInfoAbs = path.join(cwd, buildInfoRel);

      write('tsconfig.json', JSON.stringify({
        compilerOptions: {
          target: 'ES2020',
          module: 'commonjs',
          types: [],
          skipLibCheck: true,
          noImplicitAny: true,
          strictNullChecks: false,
          outDir: 'dist',
        },
        include: ['**/*.ts'],
      }));
      write('dep.ts', 'export interface Config { count: number; }\nexport function makeConfig(): Config { return { count: 1 }; }\n');
      write('consumer.ts', "import { makeConfig } from './dep';\nexport const n: number = makeConfig().count;\n");
      write('globals.d.ts', 'declare const GLOBAL_FLAG: string;\n');
      write('ambient-user.ts', 'export const flag: string = GLOBAL_FLAG;\n');
      // 1 counted error + ignored TS7018/TS7011 so tsc exits 2 just like tsconfig.tests.json.
      write('baseline-err.ts', 'export const existing: number = "still-broken";\nexport const quiet = { error: null, none: () => undefined };\n');
      hold({ 'baseline-err.ts': 1 });

      const nonIncrementalCounts = () => countsOf(counted(parseDiagnostics(runTsc('tsconfig.json', cwd).output).byFile));
      const runIncremental = () => {
        const logs: string[] = [];
        const code = checkBaseline({
          project: 'tsconfig.json',
          baselinePath: 'baseline.json',
          tsBuildInfoFile: buildInfoRel,
          cwd,
          log: (line: string) => logs.push(line),
        });
        return { code, output: logs.join('\n') };
      };

      // 1. Cold incremental run creates buildinfo (even on exit 2), emits no dist/ JS, and matches cold non-incremental counts.
      const cold = runIncremental();
      expect(cold.code).toBe(0);
      expect(cold.output).toContain('1 errors in 1 files');
      expect(fs.existsSync(buildInfoAbs)).toBe(true);
      expect(fs.existsSync(path.join(cwd, 'dist'))).toBe(false);
      expect(nonIncrementalCounts()).toEqual({ 'baseline-err.ts': 1 });

      // 2. Warm unchanged run re-emits cached baseline diagnostics identically.
      const warm = runIncremental();
      expect(warm.code).toBe(0);
      expect(warm.output).toContain('1 errors in 1 files');

      // 3. Newly introduced transitive error (dep.ts changes, consumer.ts untouched) fails warm check with cold parity.
      write('dep.ts', 'export interface Config { count: string; }\nexport function makeConfig(): Config { return { count: "bad" }; }\n');
      const warmTransitiveFail = runIncremental();
      expect(warmTransitiveFail.code).toBe(1);
      expect(warmTransitiveFail.output).toContain('consumer.ts: 1 type errors, 0 allowed');
      expect(nonIncrementalCounts()).toEqual({ 'baseline-err.ts': 1, 'consumer.ts': 1 });

      // 4. Fixing dep.ts resolves the transitive error cleanly on the next warm run.
      write('dep.ts', 'export interface Config { count: number; }\nexport function makeConfig(): Config { return { count: 1 }; }\n');
      const warmTransitiveFixed = runIncremental();
      expect(warmTransitiveFixed.code).toBe(0);
      expect(warmTransitiveFixed.output).toContain('1 errors in 1 files');

      // 5. Newly introduced ambient error (globals.d.ts changes, ambient-user.ts untouched) fails warm check with cold parity.
      write('globals.d.ts', 'declare const GLOBAL_FLAG: number;\n');
      const warmAmbientFail = runIncremental();
      expect(warmAmbientFail.code).toBe(1);
      expect(warmAmbientFail.output).toContain('ambient-user.ts: 1 type errors, 0 allowed');
      expect(nonIncrementalCounts()).toEqual({ 'ambient-user.ts': 1, 'baseline-err.ts': 1 });

      // 6. Fixing globals.d.ts resolves the ambient error cleanly on the next warm run.
      write('globals.d.ts', 'declare const GLOBAL_FLAG: string;\n');
      const warmAmbientFixed = runIncremental();
      expect(warmAmbientFixed.code).toBe(0);
      expect(warmAmbientFixed.output).toContain('1 errors in 1 files');

      // 7. Corrupt buildinfo falls back cleanly without breaking the baseline check.
      write(buildInfoRel, '{not-valid-json');
      const recovered = runIncremental();
      expect(recovered.code).toBe(0);
      expect(recovered.output).toContain('1 errors in 1 files');
    });

    it('keeps real-compiler cold and warm parity for root tsc --noEmit --incremental', { timeout: 60_000 }, () => {
      const write = (rel: string, content: string) => fs.writeFileSync(path.join(cwd, rel), content);
      const tscBin = createRequire(import.meta.url).resolve('typescript/bin/tsc');
      const buildInfoRel = '.cache/tsc/root.tsbuildinfo';

      write('tsconfig.json', JSON.stringify({
        compilerOptions: {
          target: 'ES2020',
          module: 'commonjs',
          types: [],
          skipLibCheck: true,
          noImplicitAny: true,
          outDir: 'dist',
        },
        include: ['**/*.ts'],
      }));
      write('dep.ts', 'export function answer(): number { return 42; }\n');
      write('consumer.ts', "import { answer } from './dep';\nexport const value: number = answer();\n");
      write('globals.d.ts', 'declare const APP_VERSION: string;\n');
      write('ambient-user.ts', 'export const ver: string = APP_VERSION;\n');

      const invokeRootTsc = (incremental: boolean) => {
        const args = [tscBin, '--noEmit', '--pretty', 'false'];
        if (incremental) args.push('--incremental', '--tsBuildInfoFile', buildInfoRel);
        const res = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
        if (res.error) throw res.error;
        return { status: res.status, output: `${res.stdout}${res.stderr}` };
      };

      // Cold run creates nested .cache/tsc/root.tsbuildinfo directly without emitting dist/.
      expect(invokeRootTsc(true).status).toBe(0);
      expect(fs.existsSync(path.join(cwd, buildInfoRel))).toBe(true);
      expect(fs.existsSync(path.join(cwd, 'dist'))).toBe(false);

      // Warm unchanged run passes.
      expect(invokeRootTsc(true).status).toBe(0);

      // Transitive error in untouched consumer.ts matches cold tsc.
      write('dep.ts', 'export function answer(): string { return "42"; }\n');
      const warmTransitive = invokeRootTsc(true);
      const coldTransitive = invokeRootTsc(false);
      expect(warmTransitive.status).toBe(coldTransitive.status);
      expect(countsOf(parseDiagnostics(warmTransitive.output).byFile)).toEqual({ 'consumer.ts': 1 });
      expect(countsOf(parseDiagnostics(warmTransitive.output).byFile)).toEqual(countsOf(parseDiagnostics(coldTransitive.output).byFile));

      // Ambient error in untouched ambient-user.ts matches cold tsc.
      write('globals.d.ts', 'declare const APP_VERSION: number;\n');
      const warmAmbient = invokeRootTsc(true);
      const coldAmbient = invokeRootTsc(false);
      expect(warmAmbient.status).toBe(coldAmbient.status);
      expect(countsOf(parseDiagnostics(warmAmbient.output).byFile)).toEqual({ 'ambient-user.ts': 1, 'consumer.ts': 1 });
      expect(countsOf(parseDiagnostics(warmAmbient.output).byFile)).toEqual(countsOf(parseDiagnostics(coldAmbient.output).byFile));

      // Fixing both restores clean exit 0 on warm run.
      write('dep.ts', 'export function answer(): number { return 42; }\n');
      write('globals.d.ts', 'declare const APP_VERSION: string;\n');
      expect(invokeRootTsc(true).status).toBe(0);
    });

    it('keeps Validate typecheck caches separate, keyed exactly on the TS version and every typecheck input, cold on the schedule, an incomplete tree or a non-exact restore, main-only save, and preserves every gate', () => {
      const job = workflowJob('typecheck');

      // TypeScript version and the complete typecheck input key feed both keys (#5232, #5454).
      expect(job).toContain('id: tsc-meta');
      expect(job).toContain("require('typescript/package.json').version");
      expect(job).toContain('node scripts/ci/tsc-input-key.mjs >> "$GITHUB_OUTPUT"');

      // Separate restore caches keyed on OS + TS version + every typecheck input, skipped on daily schedule.
      // Exact keys only: no restore-keys, no commit SHA, and no partial hashFiles key that a
      // source change could leave equal.
      const keyOf = (kind: string) => `key: tsc-${kind}-v3-\${{ runner.os }}-ts\${{ steps.tsc-meta.outputs.ts_version }}-\${{ steps.tsc-meta.outputs.input_key }}\n`;
      expect(job).toContain('uses: actions/cache/restore@v6');
      // Restores are skipped on the daily schedule, and when the inputs can't be shown complete.
      expect(job.match(/if: \$\{\{ github\.event_name != 'schedule' && steps\.tsc-meta\.outputs\.cacheable == 'true' \}\}/g)).toHaveLength(2);
      expect(job).toContain('path: .cache/tsc/root.tsbuildinfo');
      expect(job).toContain(keyOf('root'));
      expect(job).toContain('path: .cache/tsc/tests.tsbuildinfo');
      expect(job).toContain(keyOf('tests'));
      expect(job).not.toContain('restore-keys');
      expect(job).not.toContain('github.sha');
      expect(job).not.toContain('hashFiles(');
      // An incomplete tree neither restores nor saves.
      expect(job.match(/&& steps\.tsc-meta\.outputs\.cacheable == 'true' \}\}/g)).toHaveLength(4);
      // Build info on disk is kept only for a verified exact hit of a cacheable tree outside the
      // daily run; a miss, a skipped restore or a non-exact match removes it.
      expect(job).toContain('CACHEABLE: ${{ steps.tsc-meta.outputs.cacheable }}');
      for (const kind of ['ROOT', 'TESTS']) {
        expect(job).toContain(`if ! { [ "$EVENT_NAME" != "schedule" ] && [ "$CACHEABLE" = "true" ] && [ "$${kind}_HIT" = "true" ] && [ -n "$${kind}_PRIMARY" ] && [ "$${kind}_MATCHED" = "$${kind}_PRIMARY" ]; }; then`);
      }

      // Any non-exact restore and daily scheduled runs discard tsbuildinfo before tsc so only exact input-key hits stay warm.
      const discardIdx = job.indexOf('Discard fallback or scheduled tsbuildinfo so tsc runs cold');
      const rootTscIdx = job.indexOf('npx tsc --noEmit --incremental --tsBuildInfoFile .cache/tsc/root.tsbuildinfo');
      const testsTscIdx = job.indexOf('npm run typecheck:tests -- --tsbuildinfo .cache/tsc/tests.tsbuildinfo');
      expect(discardIdx).toBeGreaterThan(-1);
      expect(rootTscIdx).toBeGreaterThan(discardIdx);
      expect(testsTscIdx).toBeGreaterThan(discardIdx);
      expect(job).toContain('steps.tsc-root-cache.outputs.cache-matched-key');
      expect(job).toContain('steps.tsc-root-cache.outputs.cache-primary-key');
      expect(job).toContain('steps.tsc-tests-cache.outputs.cache-matched-key');
      expect(job).toContain('steps.tsc-tests-cache.outputs.cache-primary-key');
      expect(job).toContain('rm -f .cache/tsc/root.tsbuildinfo');
      expect(job).toContain('rm -f .cache/tsc/tests.tsbuildinfo');

      // Every existing typecheck / API-surface gate remains intact.
      expect(job).toContain('npm run typecheck:test-matchers');
      expect(job).toContain('npm run typecheck:test-setup');
      expect(job).toContain('npm run check:test-marker-ratchet');
      expect(job).toContain('npx vitest run --project renderer plugin-api-version-contracts');
      expect(job).toContain('Check plugin-types changes');

      // Save steps run ONLY after all gates succeed, strictly on trusted main pushes.
      const saveIdx = job.indexOf('uses: actions/cache/save@v6');
      const contractsIdx = job.indexOf('plugin-api-version-contracts');
      expect(saveIdx).toBeGreaterThan(contractsIdx);
      expect(job).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.tsc-root-cache.outputs.cache-hit != 'true'");
      expect(job).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.tsc-tests-cache.outputs.cache-hit != 'true'");
      expect(job).not.toMatch(/Save (root|tests) tsc incremental cache[\s\S]{0,200}always\(\)/);
    });
  });
});
