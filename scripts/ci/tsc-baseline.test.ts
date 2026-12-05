import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkBaseline, parseDiagnostics } from './tsc-baseline.mjs';

let cwd: string;
let printed: string[];
beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-baseline-')); printed = []; });
afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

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

// eslint-disable-next-line no-restricted-syntax -- reads the file the script wrote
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
});
