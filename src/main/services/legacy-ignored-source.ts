/** Main-private original Git ignore classification. Never reads ignored file contents or traverses collapsed folders. */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cleanInheritedEnv, cleanSpawnEnv } from '../util/shell';
import { readOnlyRepositoryRoot } from './read-only-repository-changes';
import { LegacyIgnoredList, LegacyIgnoredListError } from './legacy-ignored-list';
import { LEGACY_IGNORED_LIST_LIMITS as LIMITS } from '../../shared/legacy-patch-export';

const fail = (): never => { throw new LegacyIgnoredListError(); };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const stamp = (s: fs.BigIntStats, leaf: boolean) => `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.mode}:${s.uid}:${s.gid}:${leaf ? `${s.size}:${s.mtimeNs}:${s.ctimeNs}` : ''}`;
const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const nul = (bytes: Buffer) => { const values = decode(bytes).split('\0'); if (values.pop() !== '') fail(); return values; };
const gitEnv = () => {
  const env = cleanInheritedEnv({ ...process.env }); for (const key of Object.keys(env)) if (/^(GIT_|DYLD_|LD_)/i.test(key) || /^(SSH_ASKPASS|SSH_AUTH_SOCK|ASKPASS)$/i.test(key)) delete env[key];
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_PROTOCOL_FROM_USER: '0', LC_ALL: 'C' }); return cleanSpawnEnv(env);
};
const gitArgs = (root: string, args: string[]) => ['--no-pager', '--no-lazy-fetch', '--no-replace-objects', `--work-tree=${root}`, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`, '-c', 'credential.helper=', '-c', 'protocol.allow=never', ...args];
/** Same bounded control-query buffer as readOnlyGit; the ignored listing itself is streamed separately. */
async function controlGit(root: string, args: string[], deadline: number) {
  if (performance.now() >= deadline) fail();
  const child = spawn('git', gitArgs(root, args), { cwd: root, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let expired = false;
  const completion = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', code => code === 0 && !expired ? resolve() : reject(new LegacyIgnoredListError())); });
  void completion.catch(() => {}); // telemetry-exempt: only bounded sanitized failure is returned.
  const timer = setTimeout(() => { expired = true; child.kill('SIGKILL'); child.stdout.destroy(); }, Math.max(1, deadline - performance.now()));
  try {
    const chunks: Buffer[] = []; let total = 0;
    for await (const bytes of child.stdout) { total += bytes.length; if (total > 2 * 1024 ** 2 || performance.now() >= deadline) fail(); chunks.push(Buffer.from(bytes)); }
    await completion; if (expired || performance.now() >= deadline) fail(); return Buffer.concat(chunks);
  } catch { child.kill('SIGKILL'); child.stdout.destroy(); await completion.catch(() => {}); return fail(); }
  finally { clearTimeout(timer); }
}

/** Namespace, absence, descriptor/type and digest witnesses. Rule bytes/names never cross IPC. */
class Rules {
  private readonly paths = new Map<string, { value: string | null; leaf: boolean; link?: string }>();
  private readonly contents = new Map<string, string>();
  constructor(private readonly current: () => void, private readonly now: () => number) {}
  private check(deadline: number) { this.current(); if (this.now() >= deadline) fail(); }
  private sample(name: string, leaf: boolean) {
    let stat: fs.BigIntStats | undefined;
    try { stat = fs.lstatSync(name, { bigint: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const value = stat ? stamp(stat, leaf) : null, link = stat?.isSymbolicLink() ? fs.readlinkSync(name) : undefined;
    const old = this.paths.get(name);
    if (old && (old.value !== value || old.link !== link)) fail();
    this.paths.set(name, { value, leaf, ...(link !== undefined && { link }) }); return stat;
  }
  private chain(name: string) {
    if (!path.isAbsolute(name)) fail(); const parts = path.resolve(name).split(path.sep), root = path.parse(name).root;
    let prefix = root;
    this.sample(root, false);
    for (const part of parts.filter(Boolean)) { prefix = path.join(prefix, part); const stat = this.sample(prefix, prefix === path.resolve(name)); if (!stat) return false; }
    return true;
  }
  private digest(file: string, deadline: number) {
    this.check(deadline); const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const before = fs.fstatSync(fd, { bigint: true }); if (!before.isFile() || stamp(before, true) !== this.paths.get(file)?.value
        || stamp(fs.lstatSync(file, { bigint: true }), true) !== stamp(before, true)) fail();
      const h = createHash('sha256'), chunk = Buffer.alloc(64 * 1024); let offset = 0;
      while (true) { this.check(deadline); const n = fs.readSync(fd, chunk, 0, chunk.length, offset); if (!n) break; h.update(chunk.subarray(0, n)); offset += n; }
      if (BigInt(offset) !== before.size || stamp(fs.fstatSync(fd, { bigint: true }), true) !== stamp(before, true)
        || stamp(fs.lstatSync(file, { bigint: true }), true) !== stamp(before, true)) fail(); return h.digest('hex');
    } finally { fs.closeSync(fd); }
  }
  async add(name: string, deadline: number) {
    this.check(deadline); if (!this.chain(name)) return;
    const canonical = await fsp.realpath(name); this.check(deadline); if (!this.chain(canonical)) fail();
    const stat = this.sample(canonical, true); if (!stat?.isFile()) fail();
    const value = this.digest(canonical, deadline), old = this.contents.get(canonical); if (old && old !== value) fail(); this.contents.set(canonical, value);
  }
  assertCurrentSync() {
    const deadline = this.now() + LIMITS.wallMs; this.check(deadline);
    for (const [name, expected] of this.paths) {
      let actual: fs.BigIntStats | undefined;
      try { actual = fs.lstatSync(name, { bigint: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if ((actual ? stamp(actual, expected.leaf) : null) !== expected.value || (actual?.isSymbolicLink() ? fs.readlinkSync(name) : undefined) !== expected.link) fail(); this.check(deadline);
    }
    for (const [name, expected] of this.contents) if (this.digest(name, deadline) !== expected) fail();
    this.current();
  }
}

/** Capture all applicable/default config sources, including absent defaults and include targets. */
async function captureRules(root: string, current: () => void, now: () => number, deadline: number) {
  const configArgs = ['config', '--null', '--show-origin', '--name-only', '--list'];
  const rules = new Rules(current, now), config = await controlGit(root, configArgs, deadline); current();
  const fields = nul(config); if (fields.length % 2) fail();
  const defaults: Buffer[] = []; for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) { defaults.push(await controlGit(root, ['var', key], deadline)); current(); }
  const names = new Set<string>();
  for (const bytes of defaults) for (const name of decode(bytes).trimEnd().split('\n')) { if (!path.isAbsolute(name)) fail(); names.add(name); }
  const global = decode(defaults[0]).trimEnd().split('\n').find(name => name.endsWith(`${path.sep}git${path.sep}config`));
  names.add(global ? path.join(path.dirname(global), 'ignore') : path.join(os.homedir(), '.config/git/ignore'));
  const expanded = new Map<string, string[]>();
  const queries = new Map<string, { args: string[]; digest: string }>();
  const configPaths = async (origin: string, key: string, base: string) => {
    if (!origin.startsWith('file:')) fail();
    const file = path.resolve(root, origin.slice(5)), cacheKey = JSON.stringify([file, key]);
    let values = expanded.get(cacheKey);
    if (!values) {
      const args = ['config', '--file', file, '--no-includes', '--null', '--path', '--get-all', key], bytes = await controlGit(root, args, deadline);
      values = nul(bytes); current(); expanded.set(cacheKey, values); queries.set(cacheKey, { args, digest: hash(bytes) });
    }
    return values.filter(Boolean).map(value => {
      // Ask the same Git binary to expand ~ and %(prefix). A value it cannot
      // resolve cannot become an exclusion capability.
      if (value.startsWith('~') || value.includes('%(')) fail(); return path.resolve(base, value);
    });
  };
  let excludes: string | undefined;
  for (let i = 0; i < fields.length; i += 2) {
    const origin = fields[i], pair = fields[i + 1], split = pair.indexOf('\n'); if (!pair || split === 0) fail();
    const rawKey = split < 0 ? pair : pair.slice(0, split), key = rawKey.toLowerCase();
    if (origin.startsWith('file:')) names.add(path.resolve(root, origin.slice(5)));
    else if (origin !== 'command line:') fail();
    if (key === 'include.path' || key.startsWith('includeif.') && key.endsWith('.path')) {
      for (const name of await configPaths(origin, rawKey, path.dirname(path.resolve(root, origin.slice(5))))) names.add(name);
    }
    if (key === 'core.excludesfile') { const paths = await configPaths(origin, rawKey, root); excludes = paths[paths.length - 1]; }
  }
  if (excludes) names.add(excludes);
  const common = decode(await controlGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], deadline)).trim(); current();
  if (!path.isAbsolute(common)) fail(); names.add(path.join(common, 'info/exclude'));
  names.add(path.join(root, '.gitignore'));
  for (const name of names) await rules.add(name, deadline);
  // Re-reading after capture refuses config changes during discovery, rather than adopting new origins.
  if (hash(await controlGit(root, configArgs, deadline)) !== hash(config)) fail();
  for (const query of queries.values()) if (hash(await controlGit(root, query.args, deadline)) !== query.digest) fail();
  rules.assertCurrentSync(); return rules;
}

async function capture(worktree: string, originalCurrent: () => void) {
  const now = () => performance.now(), deadline = now() + LIMITS.wallMs;
  const root = await readOnlyRepositoryRoot(worktree); originalCurrent(); if (!root || root !== await fsp.realpath(worktree)) fail();
  const originalEnv = [process.env.HOME, process.env.XDG_CONFIG_HOME];
  const rootStat = fs.lstatSync(root, { bigint: true }), rootIdentity = stamp(rootStat, false);
  const markerPath = path.join(root, '.git'), marker = fs.lstatSync(markerPath, { bigint: true }), markerIdentity = stamp(marker, marker.isFile());
  const current = () => { originalCurrent(); if ([process.env.HOME, process.env.XDG_CONFIG_HOME].some((value, i) => value !== originalEnv[i])
    || stamp(fs.lstatSync(root, { bigint: true }), false) !== rootIdentity || stamp(fs.lstatSync(markerPath, { bigint: true }), marker.isFile()) !== markerIdentity) fail(); };
  const rules = await captureRules(root, current, now, deadline);
  const entries = new Map<string, string>();
  const list = new LegacyIgnoredList({ current, now, inspect: async name => {
    current(); const absolute = path.join(root, name), stat = await fsp.lstat(absolute, { bigint: true }); current();
    entries.set(absolute, stamp(stat, true)); return { folder: stat.isDirectory() && !stat.isSymbolicLink(), size: stat.size };
  } });
  const child = spawn('git', gitArgs(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']), {
    cwd: root, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  let expired = false;
  const completion = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', code => code === 0 && !expired ? resolve() : reject(new LegacyIgnoredListError())); });
  void completion.catch(() => {}); // telemetry-exempt: bounded producer failure is returned below without raw diagnostics.
  const timer = setTimeout(() => { expired = true; child.kill('SIGKILL'); child.stdout.destroy(); }, Math.max(1, deadline - now()));
  try {
    for await (const bytes of child.stdout) { if (now() >= deadline) fail(); await list.push(bytes); }
    await completion; current(); if (expired || now() >= deadline) fail();
    const selected = list.finish(); rules.assertCurrentSync();
    const assertCurrentSync = () => {
      current(); rules.assertCurrentSync(); const end = now() + LIMITS.wallMs;
      for (const [name, expected] of entries) { if (now() >= end || stamp(fs.lstatSync(name, { bigint: true }), true) !== expected) fail(); }
      current();
    };
    assertCurrentSync(); if (now() >= deadline) fail();
    return { root, summary: selected.summary, digest: selected.digest, excludes: selected.excludes, assertCurrentSync,
      /** Called for each nonignored source directory, without entering collapsed ignored folders. */
      async observeDirectory(directory: string) {
        const relative = path.relative(root, directory); if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail();
        await rules.add(path.join(directory, '.gitignore'), now() + LIMITS.wallMs); current();
      },
      /** Each preparation re-lists under the original witnesses; it cannot silently adopt changed exclusions. */
      async recheck() {
        assertCurrentSync(); const fresh = await captureLegacyIgnoredSource(root, current); assertCurrentSync();
        if (fresh.digest !== selected.digest) fail(); fresh.assertCurrentSync();
      },
    };
  } catch (error) {
    child.kill('SIGKILL'); child.stdout.destroy(); await completion.catch(() => {}); // telemetry-exempt: only our owned read subprocess is terminated.
    if (error instanceof LegacyIgnoredListError) throw error;
    originalCurrent(); throw new LegacyIgnoredListError();
  } finally { clearTimeout(timer); }
}

/** Private rule names and native diagnostics never become renderer error text. */
export async function captureLegacyIgnoredSource(worktree: string, originalCurrent: () => void) {
  const refuse = (): never => { originalCurrent(); return fail(); };
  try {
    const result = await capture(worktree, originalCurrent);
    return { ...result,
      assertCurrentSync() { try { result.assertCurrentSync(); } catch { refuse(); } },
      async observeDirectory(directory: string) { try { await result.observeDirectory(directory); } catch { refuse(); } },
      async recheck() { try { await result.recheck(); } catch { refuse(); } },
    };
  } catch { refuse(); }
}

/** Stream base metadata as well: a collapsed ignored folder can contain many
 * historical paths, which must never consume the nonignored file/byte budgets. */
export async function streamLegacyBaseTree(root: string, base: string, current: () => void, accept: (record: string) => void) {
  current(); if (!/^[a-f0-9]{40}$/.test(base)) fail();
  const child = spawn('git', gitArgs(root, ['ls-tree', '-rz', '--full-tree', base]), { cwd: root, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let expired = false;
  const completion = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', code => code === 0 && !expired ? resolve() : reject(new LegacyIgnoredListError())); });
  void completion.catch(() => {}); // telemetry-exempt: sanitized refusal only.
  const timer = setTimeout(() => { expired = true; child.kill('SIGKILL'); child.stdout.destroy(); }, LIMITS.wallMs);
  try {
    let pending = Buffer.alloc(0);
    for await (const chunk of child.stdout) {
      current(); if (expired) fail(); pending = Buffer.concat([pending, chunk]);
      let offset = 0, end: number;
      while ((end = pending.indexOf(0, offset)) >= 0) { current(); accept(decode(pending.subarray(offset, end))); offset = end + 1; }
      pending = Buffer.from(pending.subarray(offset));
      // A single path cannot be an unbounded buffer; this exceeds Git's own
      // filesystem path bounds without imposing a whole-tree/list byte cap.
      if (pending.length > 1024 * 1024) fail();
    }
    await completion; current(); if (expired || pending.length) fail();
  } catch (error) { child.kill('SIGKILL'); child.stdout.destroy(); await completion.catch(() => {}); throw error; }
  finally { clearTimeout(timer); }
}
