import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'child_process';
import { promisify } from 'node:util';
import { afterAll } from 'vitest';
import { removeTestTempDir } from './temp-dir';

/** Use the same object format for the seed and any remote or submodule that shares its objects. */
export const GIT_FIXTURE_FORMAT = '--object-format=sha1';

export interface GitFixture {
  files: Record<string, string | { contents: string | Uint8Array; executable?: boolean }>;
  message: string;
  origin?: string;
}
interface Entry { name: string; directory: boolean; mode: number }
interface Seed { root: string; original: Entry[] }
const seeds = new Map<string, Promise<Seed>>();
const ownedRoots = new Set<string>();
const exec = promisify(execFile);
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

function specification(input: GitFixture) {
  const invalid = (value: string) => value.includes('\0') || value.includes('\r') || value.includes('\n');
  if (!input.message || invalid(input.message) || input.origin !== undefined && (invalid(input.origin) || input.origin.includes('\t'))) {
    throw new Error('Invalid Git fixture metadata');
  }
  const files = Object.entries(input.files).map(([name, value]) => {
    const parts = name.replaceAll('\\', '/').split('/');
    if (path.posix.isAbsolute(name) || path.win32.isAbsolute(name) || parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') || name.includes('\0')) {
      throw new Error('Git fixture files must be relative paths outside .git');
    }
    const contents = typeof value === 'string' ? value : value.contents;
    const bytes = typeof contents === 'string' ? Buffer.from(contents, 'utf8') : Buffer.from(contents);
    return { name: parts.join('/'), data: bytes.toString('base64'), executable: typeof value !== 'string' && !!value.executable };
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (new Set(files.map(file => file.name)).size !== files.length) throw new Error('Duplicate Git fixture path');
  return { files, message: input.message, origin: input.origin };
}

async function entries(root: string, parent = ''): Promise<Entry[]> {
  const result: Entry[] = [];
  for (const name of (await fs.readdir(path.join(root, parent))).sort()) {
    const relative = parent ? `${parent}/${name}` : name;
    const full = path.join(root, relative);
    const stat = await fs.lstat(full);
    if (!stat.isDirectory() && !stat.isFile()) throw new Error('Git fixture seed contains a non-regular entry');
    result.push({ name: relative, directory: stat.isDirectory(), mode: stat.mode & 0o777 });
    if (stat.isDirectory()) result.push(...await entries(root, relative));
  }
  return result;
}

async function writable(root: string): Promise<void> {
  await fs.chmod(root, 0o700);
  for (const name of await fs.readdir(root)) {
    const full = path.join(root, name);
    const stat = await fs.lstat(full);
    if (stat.isDirectory()) await writable(full);
    else if (stat.isFile()) await fs.chmod(full, 0o600);
  }
}

afterAll(async () => {
  // Seed creation and all Git commands are awaited. Only these owned roots
  // are unsealed; private destinations remain their caller's responsibility.
  await Promise.allSettled(seeds.values());
  for (const root of ownedRoots) {
    await writable(root);
    await removeTestTempDir(root);
  }
  ownedRoots.clear();
  seeds.clear();
});

async function build(spec: ReturnType<typeof specification>): Promise<Seed> {
  const rawRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-'));
  ownedRoots.add(rawRoot);
  try {
    const root = await fs.realpath(rawRoot);
    const repository = path.join(root, 'r');
    await fs.mkdir(repository);
    const emptyConfig = path.join(root, 'empty-config');
    await fs.writeFile(emptyConfig, '');
    // Seed content cannot depend on the caller's Git configuration or hooks.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_SYSTEM: emptyConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      // Add these after filtering ambient GIT_* variables. XDG attributes
      // otherwise remain active even when system/global config is isolated.
      // Only these seed commands see maintenance.auto: after the seed's commit,
      // Git would otherwise start background maintenance that can still hold
      // objects/maintenance.lock while the walk below reads that directory.
      GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: emptyConfig,
      GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false',
    });
    const git = (...args: string[]) => exec('git', args, { cwd: repository, env, windowsHide: true, timeout: 30_000 });
    await git('init', '-b', 'main', '--template=', GIT_FIXTURE_FORMAT);
    // Append to Git's platform-specific core settings rather than replacing
    // filemode/ignorecase detection. Quoted values cannot inject config lines.
    await fs.writeFile(path.join(repository, '.git', 'fixture-attributes'), '');
    await fs.appendFile(path.join(repository, '.git', 'config'), '\n[user]\n\tname = Fixture\n\temail = test@example.invalid\n[core]\n\tautocrlf = false\n\thooksPath = .git/no-hooks\n\tattributesFile = .git/fixture-attributes\n'
      + (spec.origin === undefined ? '' : `\n[remote "origin"]\n\turl = ${JSON.stringify(spec.origin)}\n`));
    for (const file of spec.files) {
      const destination = path.join(repository, file.name);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, Buffer.from(file.data, 'base64'), { mode: file.executable ? 0o755 : 0o644 });
    }
    await git('add', '--all');
    const executable = spec.files.filter(file => file.executable).map(file => file.name);
    if (executable.length) await git('update-index', '--chmod=+x', '--', ...executable);
    await git('commit', '--allow-empty', '-qm', spec.message);
    const original = await entries(repository);
    for (const entry of [...original].reverse()) await fs.chmod(path.join(repository, entry.name), entry.mode & ~0o222);
    await fs.chmod(repository, 0o555);
    return { root: repository, original };
  } catch (error) {
    await writable(rawRoot);
    await removeTestTempDir(rawRoot);
    ownedRoots.delete(rawRoot);
    throw error;
  }
}

function seed(input: GitFixture): Promise<Seed> {
  const spec = specification(input);
  const key = digest(JSON.stringify(spec));
  let pending = seeds.get(key);
  if (!pending) { pending = build(spec); seeds.set(key, pending); }
  return pending;
}

/** Warm the immutable seed in beforeAll when a suite has a separate setup budget. */
export async function prepareGitFixture(input: GitFixture): Promise<void> {
  await seed(input);
}

/** Copy, never clone/link, the seed's exact worktree, index and one-commit history. */
export async function copyGitFixture(destination: string, input: GitFixture): Promise<void> {
  const source = await seed(input);
  await fs.mkdir(destination); // Refuse an existing destination, including symlinks.
  try {
    // Creating directories ourselves avoids inheriting their sealed modes
    // before children can be copied. No object alternates or hardlinks exist.
    for (const entry of source.original) {
      const target = path.join(destination, entry.name);
      if (entry.directory) await fs.mkdir(target, { mode: entry.mode | 0o700 });
      else {
        await fs.copyFile(path.join(source.root, entry.name), target, constants.COPYFILE_EXCL);
        await fs.chmod(target, entry.mode);
      }
    }
    for (const entry of [...source.original].reverse()) if (entry.directory) await fs.chmod(path.join(destination, entry.name), entry.mode);
  } catch (error) {
    await writable(destination);
    await removeTestTempDir(destination);
    throw error;
  }
}
