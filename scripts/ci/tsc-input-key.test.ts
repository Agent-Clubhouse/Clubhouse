import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestTempDirSync } from '../../test/temp-dir';
import { assessInputs, computeInputKey, incompleteReasons, INPUT_FILE, workflowJob } from './tsc-input-key.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

/** The id git gives this content. */
const blobOf = (content: string | Buffer) => {
  const bytes = typeof content === 'string' ? Buffer.from(content) : content;
  return createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');
};
const file = (p: string, content: string, mode = '100644') => ({ mode, blob: blobOf(content), path: p });

const LOCKFILE = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'fixture' },
    'node_modules/in-repo': { resolved: 'native/large-file-save', link: true },
    'node_modules/pinned': { resolved: 'git+ssh://git@github.com/o/r.git#06b29aafb7708acef8b3669835c8a7857ebc92d2' },
  },
});

const BASE = {
  tracked: [
    file('package-lock.json', LOCKFILE),
    file('tsconfig.json', '{"include":["src/**/*"]}'),
    file('src/a.ts', 'export const a: number = 1;\n'),
    file('src/b.ts', "import { a } from './a';\nexport const b = a;\n"),
    file('docs/ci.md', '# CI\n'),
    file('src/view.css', '.x {}\n'),
  ],
  untracked: [] as Array<{ path: string; content: string }>,
  typecheckJob: '\n  typecheck:\n    steps:\n      - run: npx tsc --noEmit\n',
  versions: { node: 'v22.23.4', npm: '10.9.0', typescript: '5.9.3' },
};
const key = (change: Partial<typeof BASE> = {}) => computeInputKey({ ...BASE, ...change });
const withTracked = (edit: (files: typeof BASE.tracked) => typeof BASE.tracked) => key({ tracked: edit([...BASE.tracked]) });

describe('typecheck input key (#5454)', () => {
  it('is a stable hash that does not depend on listing order', () => {
    expect(key()).toMatch(/^[0-9a-f]{64}$/);
    expect(key()).toBe(key());
    expect(withTracked((f) => f.reverse())).toBe(key());
  });

  it('changes when an input is edited, added, deleted, renamed or changes mode', () => {
    const base = key();
    const changed = [
      withTracked((f) => f.map((x) => (x.path === 'src/a.ts' ? file('src/a.ts', 'export const a: number = 2;\n') : x))),
      withTracked((f) => [...f, file('src/c.ts', '')]),
      withTracked((f) => f.filter((x) => x.path !== 'src/b.ts')),
      withTracked((f) => f.map((x) => (x.path === 'src/b.ts' ? { ...x, path: 'src/b2.ts' } : x))),
      withTracked((f) => f.map((x) => (x.path === 'src/a.ts' ? { ...x, mode: '100755' } : x))),
      withTracked((f) => f.map((x) => (x.path === 'tsconfig.json' ? file('tsconfig.json', '{"include":["src/**/*","test/**/*"]}') : x))),
      withTracked((f) => f.map((x) => (x.path === 'package-lock.json' ? file('package-lock.json', `${LOCKFILE}\n`) : x))),
    ];
    for (const k of changed) expect(k).not.toBe(base);
    expect(new Set(changed).size).toBe(changed.length);
  });

  it('changes with the toolchain and the typecheck job commands', () => {
    const base = key();
    expect(key({ versions: { ...BASE.versions, typescript: '5.9.4' } })).not.toBe(base);
    expect(key({ versions: { ...BASE.versions, node: 'v22.23.5' } })).not.toBe(base);
    expect(key({ versions: { ...BASE.versions, npm: '10.9.1' } })).not.toBe(base);
    expect(key({ typecheckJob: BASE.typecheckJob.replace('--noEmit', '--noEmit --strict') })).not.toBe(base);
  });

  it('hashes untracked or ignored inputs anywhere by content, and ignores other untracked files', () => {
    const base = key();
    const generated = key({ untracked: [{ path: 'build/generated.d.ts', content: 'export {};\n' }] });
    expect(generated).not.toBe(base);
    expect(key({ untracked: [{ path: 'build/generated.d.ts', content: 'export declare const x: 1;\n' }] })).not.toBe(generated);
    expect(key({ untracked: [{ path: 'src/notes.txt', content: 'x' }] })).toBe(base);
  });

  it('is reused when only non-inputs change: docs, styles, images, other workflow jobs', () => {
    const base = key();
    expect(withTracked((f) => f.map((x) => (x.path === 'docs/ci.md' ? file('docs/ci.md', '# CI, edited\n') : x)))).toBe(base);
    expect(withTracked((f) => f.map((x) => (x.path === 'src/view.css' ? file('src/view.css', '.y {}\n') : x)))).toBe(base);
    expect(withTracked((f) => [...f, file('assets/logo.png', 'png')])).toBe(base);
    const other = WORKFLOW.replace(/(\n {2}unit-and-component:\n)/, '$1    # edited\n');
    expect(other).not.toBe(WORKFLOW);
    expect(workflowJob(other, 'typecheck')).toBe(workflowJob(WORKFLOW, 'typecheck'));
  });

  it('counts every file kind tsc can read as an input, and nothing else', () => {
    for (const p of ['a.ts', 'a.tsx', 'a.d.ts', 'a.mts', 'a.cts', 'a.d.mts', 'a.js', 'a.jsx', 'a.mjs', 'a.cjs', 'a.json', 'tsconfig.tests.json']) {
      expect(INPUT_FILE.test(p), p).toBe(true);
    }
    for (const p of ['a.md', 'a.css', 'a.png', 'a.yml', 'a.html', 'a.txt', 'a.tsbuildinfo']) expect(INPUT_FILE.test(p), p).toBe(false);
  });

  it('runs cold when completeness cannot be shown: symlinks, outside links, unpinned git deps, dirty inputs', () => {
    const clean = { tracked: BASE.tracked, lockfile: LOCKFILE, dirty: [] as string[] };
    expect(incompleteReasons(clean)).toEqual([]);
    expect(assessInputs({ ...BASE, ...clean })).toEqual({ cacheable: true, key: key() });

    const lock = (packages: Record<string, unknown>) => JSON.stringify({ lockfileVersion: 3, packages });
    const cases: Array<[string, Partial<typeof clean>]> = [
      ['symlink', { tracked: [...BASE.tracked, { mode: '120000', blob: blobOf('../outside'), path: 'src/shared' }] }],
      ['outside link', { lockfile: lock({ 'node_modules/x': { resolved: '../sibling/x', link: true } }) }],
      ['absolute link', { lockfile: lock({ 'node_modules/x': { resolved: '/opt/x', link: true } }) }],
      ['unpinned git', { lockfile: lock({ 'node_modules/x': { resolved: 'git+ssh://git@github.com/o/r.git#main' } }) }],
      ['no lockfile', { lockfile: undefined }],
      ['dirty', { dirty: ['src/a.ts'] }],
    ];
    for (const [label, change] of cases) {
      const result = assessInputs({ ...BASE, ...clean, ...change });
      expect(result.cacheable, label).toBe(false);
      expect(result, label).not.toHaveProperty('key');
    }
  });

  it('reads the real typecheck job, which holds the tsc commands', () => {
    const job = workflowJob(WORKFLOW, 'typecheck');
    expect(job).toContain('npx tsc --noEmit --incremental --tsBuildInfoFile .cache/tsc/root.tsbuildinfo');
    expect(job).toContain('npm run typecheck:tests -- --tsbuildinfo .cache/tsc/tests.tsbuildinfo');
    expect(() => workflowJob(WORKFLOW, 'no-such-job')).toThrow('No no-such-job job');
  });
});

describe('the Validate discard step (#5454)', () => {
  let cwd: string;
  beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-discard-')); });
  afterEach(() => { removeTestTempDirSync(cwd); });

  /** The step's own script, run with these outputs; returns which build info files remain. */
  const discard = (env: Record<string, string>) => {
    const job = workflowJob(WORKFLOW, 'typecheck');
    const step = job.slice(job.indexOf('- name: Discard fallback or scheduled tsbuildinfo so tsc runs cold'));
    const script = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length).split('\n')
      .filter((line, i, all) => all.slice(0, i + 1).every((l) => l.startsWith('          ') || l === ''))
      .map((line) => line.slice(10)).join('\n');
    fs.mkdirSync(path.join(cwd, '.cache/tsc'), { recursive: true });
    for (const f of ['root', 'tests']) fs.writeFileSync(path.join(cwd, `.cache/tsc/${f}.tsbuildinfo`), '{}');
    const blank = { EVENT_NAME: 'pull_request', CACHEABLE: 'true', ROOT_HIT: '', ROOT_MATCHED: '', ROOT_PRIMARY: '', TESTS_HIT: '', TESTS_MATCHED: '', TESTS_PRIMARY: '' };
    const res = spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8', env: { ...process.env, ...blank, ...env } });
    if (res.error) throw res.error;
    expect(res.status, res.stderr).toBe(0);
    return ['root', 'tests'].filter((f) => fs.existsSync(path.join(cwd, `.cache/tsc/${f}.tsbuildinfo`)));
  };
  const exact = (prefix: 'ROOT' | 'TESTS', key = `k-${prefix}`) => ({ [`${prefix}_HIT`]: 'true', [`${prefix}_MATCHED`]: key, [`${prefix}_PRIMARY`]: key });

  // The Typecheck job, and so this step, runs only on ubuntu-latest; Windows' `bash` may be WSL's.
  it.skipIf(process.platform === 'win32')('keeps build info only on an exact hit of a cacheable tree outside the schedule', () => {
    expect(discard({ ...exact('ROOT'), ...exact('TESTS') })).toEqual(['root', 'tests']);
    // Not cacheable: the restores were skipped, so nothing is matched, and any file on disk goes.
    expect(discard({ CACHEABLE: 'false' })).toEqual([]);
    expect(discard({ CACHEABLE: '' })).toEqual([]);
    expect(discard({ CACHEABLE: 'false', ...exact('ROOT'), ...exact('TESTS') })).toEqual([]);
    // The daily run is always cold.
    expect(discard({ EVENT_NAME: 'schedule', ...exact('ROOT'), ...exact('TESTS') })).toEqual([]);
    // An ordinary miss of a cacheable tree: the restore found nothing, so a file already on disk goes.
    expect(discard({ ROOT_HIT: 'false', ROOT_PRIMARY: 'k-ROOT', TESTS_HIT: 'false', TESTS_PRIMARY: 'k-TESTS' })).toEqual([]);
    expect(discard({})).toEqual([]);
    // A hit with no primary key, or reported without a matching key, isn't verified.
    expect(discard({ ROOT_HIT: 'true', TESTS_HIT: 'true' })).toEqual([]);
    expect(discard({ ...exact('ROOT'), TESTS_HIT: 'true', TESTS_MATCHED: '', TESTS_PRIMARY: 'k-TESTS' })).toEqual(['root']);
    // A restore that isn't the exact key is discarded.
    expect(discard({ ...exact('ROOT'), TESTS_HIT: 'false', TESTS_MATCHED: 'other', TESTS_PRIMARY: 'k-TESTS' })).toEqual(['root']);
  });
});

describe('the #5232 regression through the cache, with the real compiler (#5454)', () => {
  let cwd: string;
  beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-input-key-')); });
  afterEach(() => { removeTestTempDirSync(cwd); });

  it('a known-green cache never reaches the TS7011 tree, which fails cold; the corrected tree reuses it', () => {
    const tscBin = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    const buildInfoRel = '.cache/tsc/root.tsbuildinfo';
    const sim = 'src/sim.ts';
    const write = (rel: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
      fs.writeFileSync(path.join(cwd, rel), content);
    };
    // The repository's settings that decide TS7011: noImplicitAny without strictNullChecks.
    write('tsconfig.json', JSON.stringify({
      compilerOptions: { target: 'ES2020', module: 'commonjs', types: [], skipLibCheck: true, noImplicitAny: true },
      include: ['src/**/*'],
    }));
    write('package-lock.json', LOCKFILE);
    // 1a69b094e group-project-copy-tools-sim.ts:319, and #5229's fix.
    const failing = "export async function broken(read: () => Promise<string>) {\n  const before = await read().catch(() => undefined);\n  return before;\n}\n";
    const fixed = "export async function broken(read: () => Promise<string>) {\n  const before = await read().catch((): undefined => undefined);\n  return before;\n}\n";

    /** The tree as git would list it after a fresh checkout. */
    const listTracked = () => {
      const out: Array<{ mode: string; blob: string; path: string }> = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(path.join(cwd, dir), { withFileTypes: true })) {
          const rel = dir ? `${dir}/${entry.name}` : entry.name;
          if (rel === '.cache') continue;
          if (entry.isDirectory()) walk(rel);
          else out.push({ mode: '100644', blob: blobOf(fs.readFileSync(path.join(cwd, rel))), path: rel });
        }
      };
      walk('');
      return out;
    };
    const cache = new Map<string, Buffer>();
    /** One Typecheck job: key, exact restore onto a fresh checkout, tsc, save only after a passing cold run. */
    const job = () => {
      const assessed = assessInputs({
        tracked: listTracked(), untracked: [], typecheckJob: workflowJob(WORKFLOW, 'typecheck'),
        versions: { node: process.version, npm: 'fixture', typescript: 'fixture' }, lockfile: LOCKFILE, dirty: [],
      });
      if (!assessed.cacheable) throw new Error(assessed.reasons.join('; '));
      fs.rmSync(path.join(cwd, '.cache'), { recursive: true, force: true });
      const restored = cache.get(assessed.key);
      if (restored) write(buildInfoRel, restored.toString('utf8'));
      const res = spawnSync(process.execPath, [tscBin, '--noEmit', '--pretty', 'false', '--incremental', '--tsBuildInfoFile', buildInfoRel], { cwd, encoding: 'utf8' });
      if (res.error) throw res.error;
      if (res.status === 0 && !restored) cache.set(assessed.key, fs.readFileSync(path.join(cwd, buildInfoRel)));
      return { key: assessed.key, hit: Boolean(restored), status: res.status, output: `${res.stdout}${res.stderr}` };
    };
    const cold = () => {
      const res = spawnSync(process.execPath, [tscBin, '--noEmit', '--pretty', 'false'], { cwd, encoding: 'utf8' });
      return { status: res.status, output: `${res.stdout}${res.stderr}` };
    };

    // Known green: cold, passes, and saves.
    write(sim, fixed);
    const green = job();
    expect(green).toMatchObject({ hit: false, status: 0 });
    expect(cache.size).toBe(1);
    // A change to no input reuses it, and still passes.
    write('docs/notes.md', '# notes\n');
    expect(job()).toMatchObject({ key: green.key, hit: true, status: 0 });

    // The regression: a different key, so a miss; tsc runs cold and fails with TS7011, as a cold tsc does.
    write(sim, failing);
    const regressed = job();
    expect(regressed.key).not.toBe(green.key);
    expect(regressed.hit).toBe(false);
    expect(regressed.status).not.toBe(0);
    expect(regressed.output).toContain(`${sim}(2,`);
    expect(regressed.output).toContain('error TS7011');
    const coldRegressed = cold();
    expect(coldRegressed.status).toBe(regressed.status);
    expect(coldRegressed.output.trim()).toBe(regressed.output.trim());
    // A failing tree saves nothing.
    expect(cache.size).toBe(1);

    // The correction is the green tree again: the same key, a warm hit, and a pass.
    write(sim, fixed);
    expect(job()).toMatchObject({ key: green.key, hit: true, status: 0 });
    expect(cold().status).toBe(0);
  }, 60_000); // Several real tsc runs, each a separate Node process, on busy Windows runners too.
});

describe('the key script itself, on a real git repository (#5454)', () => {
  let cwd: string;
  // The real path: the script only runs as a command when its own path and argv[1] agree.
  beforeEach(() => { cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-input-cli-'))); });
  afterEach(() => { removeTestTempDirSync(cwd); });

  // The script finds its inputs with git (readInputs), so a list that came back empty or
  // narrowed would keep the key equal across source changes and restore build info onto
  // them: the #5232 hazard. This runs the script file unchanged, from a copy at the same
  // place in a small repository, so its root is that repository.
  it('changes the key for committed and ignored generated inputs, not node_modules, and runs cold when dirty', () => {
    // No inherited repository, and none of the runner's own git settings (line endings, hooks, signing).
    const emptyConfig = path.join(cwd, '.fixture-gitconfig');
    fs.writeFileSync(emptyConfig, '');
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
      GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    };
    const write = (rel: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
      fs.writeFileSync(path.join(cwd, rel), content);
    };
    const git = (...args: string[]) => {
      const res = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
        cwd, encoding: 'utf8',
        env: { ...env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
      });
      if (res.error) throw res.error;
      expect(res.status, res.stderr).toBe(0);
      return res.stdout;
    };
    /** The script's output, as the tsc-meta step appends it to $GITHUB_OUTPUT. */
    const run = () => {
      const res = spawnSync(process.execPath, [path.join(cwd, 'scripts/ci/tsc-input-key.mjs')], { cwd, encoding: 'utf8', env });
      if (res.error) throw res.error;
      expect(res.status, res.stderr).toBe(0);
      const out = Object.fromEntries(res.stdout.split(/\r?\n/).filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
      return { out, stderr: res.stderr };
    };
    const key = () => {
      const { out, stderr } = run();
      expect(out.cacheable, stderr).toBe('true');
      expect(out.input_key).toMatch(/^[0-9a-f]{64}$/);
      return out.input_key;
    };

    write('scripts/ci/tsc-input-key.mjs', readFileSync(path.join(ROOT, 'scripts/ci/tsc-input-key.mjs'), 'utf8'));
    write('.github/workflows/validate.yml', WORKFLOW);
    write('package-lock.json', LOCKFILE);
    write('tsconfig.json', '{"include":["src/**/*","generated/**/*"]}\n');
    write('src/a.ts', 'export const a: number = 1;\n');
    write('.gitignore', '/node_modules/\ngenerated/\n.fixture-gitconfig\n');
    write('node_modules/typescript/package.json', '{"name":"typescript","version":"0.0.0-fixture"}\n');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'fixture');
    const committed = key();
    expect(key()).toBe(committed);

    // A committed source edit changes the key, and the tree is still cacheable.
    write('src/a.ts', 'export const a: number = 2;\n');
    git('commit', '-q', '-am', 'edit');
    const edited = key();
    expect(edited).not.toBe(committed);

    // An ignored generated declaration is an input: adding it, then editing it, changes the key.
    write('generated/types.d.ts', 'export type Id = string;\n');
    expect(git('check-ignore', 'generated/types.d.ts').trim()).toBe('generated/types.d.ts');
    const generated = key();
    expect(generated).not.toBe(edited);
    write('generated/types.d.ts', 'export type Id = number;\n');
    const regenerated = key();
    expect(regenerated).not.toBe(generated);

    // node_modules follows from the lockfile: noise there leaves the key alone, both in the ignored
    // root one and in a nested one that nothing ignores.
    write('node_modules/some-package/index.d.ts', 'export declare const x: number;\n');
    write('node_modules/some-package/package.json', '{"name":"some-package"}\n');
    write('packages/inner/node_modules/other/index.js', 'module.exports = 1;\n');
    expect(key()).toBe(regenerated);

    // A tracked input that differs from HEAD runs cold: no key, and it names the file.
    write('src/a.ts', 'export const a: number = 3;\n');
    const dirty = run();
    expect(dirty.out).toEqual({ cacheable: 'false' });
    expect(dirty.stderr).toContain('src/a.ts');
  }, 60_000); // Each step runs git and the script (which runs npm) as separate processes, on busy Windows runners too.
});
