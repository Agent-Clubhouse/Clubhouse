/** Evidence for rolling back a linked checkout made by a still-active creation. */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { agentFolderIdentity, pinAgentStorage } from './agent-folder-review';
import { readOnlyWorktreeFile } from './read-only-worktree-file';

const MAX_GIT_OUTPUT = 8 * 1024 * 1024;
const MAX_FILES = 16_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CONTENT_BYTES = 256 * 1024 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
const refuse = () => new Error('The newly created checkout could not be verified for cleanup.');
const stat = (file: string) => fs.lstatSync(file, { bigint: true });
const exists = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });
type Stat = fs.BigIntStats;

function sameSnapshot(previous: Stat, current: Stat): boolean {
  return sameExactFileIdentity(previous, current) && previous.birthtimeNs === current.birthtimeNs
    && previous.ctimeNs === current.ctimeNs && previous.mtimeNs === current.mtimeNs
    && previous.mode === current.mode && previous.nlink === current.nlink && previous.size === current.size;
}

function regularFile(evidence: Stat): boolean {
  return evidence.isFile() && evidence.nlink === 1n && sameExactFileIdentity(evidence, evidence);
}

function readStableFile(file: string, limit: number): Buffer {
  const before = stat(file);
  if (!regularFile(before) || before.size > BigInt(limit)) throw refuse();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!sameSnapshot(before, fs.fstatSync(fd, { bigint: true }))) throw refuse();
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const size = fs.readSync(fd, bytes);
    if (BigInt(size) !== before.size || !sameSnapshot(before, stat(file))
      || !sameSnapshot(before, fs.fstatSync(fd, { bigint: true }))) throw refuse();
    return bytes.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

function readGitMetadata(file: string): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readStableFile(file, 4096)).replace(/\r?\n$/, '');
}

type Repository = {
  root: string; common: string; storage: ReturnType<typeof pinAgentStorage>; check(): void;
  /** Call only after Clubhouse's own branch deletion succeeded. */
  acceptBranchDeletion(): void;
};

/** Pin the actual Git directory before making the branch. Other layouts still have the empty-folder rollback. */
export function pinCreationRepository(root: string, storage: ReturnType<typeof pinAgentStorage>): Repository | undefined {
  try {
    const common = path.join(root, '.git');
    if (!storage.read(common)) return;
    const config = path.join(common, 'config');
    let pinned = stat(config);
    const content = readStableFile(config, MAX_CONFIG_BYTES);
    const check = () => {
      if (!storage.read(common) || !sameSnapshot(pinned, stat(config))) throw refuse();
    };
    check();
    return {
      root, common, storage, check,
      // `git branch -D` can replace the config file with no section to remove.
      // Accept that replacement only with the original bytes and mode.
      acceptBranchDeletion: () => {
        const next = stat(config);
        if (!storage.read(common) || next.mode !== pinned.mode || !readStableFile(config, MAX_CONFIG_BYTES).equals(content)) throw refuse();
        pinned = next;
        check();
      },
    };
  } catch {
    // telemetry-exempt: unavailable cleanup evidence is reported if cleanup is needed.
    return undefined;
  }
}

type Branch = { ref: string; start: string; check(): void };
type Checkout = Branch & { repo: Repository; dir: string; admin: string; checkFolder(): void; checkBranch(): void };

function gitPathName(value: string): string {
  return process.platform === 'win32' ? value.split('/').join(path.sep) : value;
}

export function captureCreationBranch(repo: Repository, branch: string, start: string): Branch {
  repo.check();
  const ref = `refs/heads/${branch}`;
  const branchFile = path.join(repo.common, ref);
  const branchParent = path.dirname(branchFile);
  if (!repo.storage.read(branchParent) || readGitMetadata(branchFile) !== start) throw refuse();
  const branchStat = stat(branchFile);
  const check = () => {
    repo.check();
    if (!repo.storage.read(branchParent) || !sameSnapshot(branchStat, stat(branchFile)) || readGitMetadata(branchFile) !== start) throw refuse();
    if (exists(`${branchFile}.lock`) || exists(path.join(repo.common, 'packed-refs.lock'))) throw refuse();
  };
  check();
  return { ref, start, check };
}

/** Capture the link and registration metadata before setup can touch the checkout. */
export function captureCreatedCheckout(repo: Repository, dir: string, folderIdentity: string, branch: Branch): Checkout {
  const { ref, start, check: checkBranch } = branch;
  const checkFolder = () => {
    if (agentFolderIdentity(dir) !== folderIdentity || fs.realpathSync.native(dir) !== dir) throw refuse();
  };
  checkBranch();
  checkFolder();
  const marker = path.join(dir, '.git');
  const link = readGitMetadata(marker);
  if (!link.startsWith('gitdir: ')) throw refuse();
  const admin = path.resolve(dir, gitPathName(link.slice(8)));
  const worktrees = path.join(repo.common, 'worktrees');
  if (path.dirname(admin) !== worktrees || !repo.storage.read(admin)) throw refuse();
  const expected = new Map<string, Stat>();
  expected.set(marker, stat(marker));
  for (const entry of fs.readdirSync(admin)) {
    const file = path.join(admin, entry);
    const evidence = stat(file);
    if (entry === 'logs') {
      if (!evidence.isDirectory() || fs.readdirSync(file).join('\0') !== 'HEAD') throw refuse();
      const log = path.join(file, 'HEAD');
      const logEvidence = stat(log);
      if (!regularFile(logEvidence)) throw refuse();
      const zero = '0'.repeat(start.length);
      if (readGitMetadata(log).split('\n').some(line => {
        const [old, next] = line.split(' ', 2);
        return (old !== zero && old !== start) || next !== start;
      })) throw refuse();
      expected.set(log, logEvidence);
    } else if (entry === 'refs') {
      // Git can leave an empty refs folder here. Anything inside is this checkout's own work.
      if (!evidence.isDirectory() || fs.readdirSync(file).length !== 0) throw refuse();
    } else if (!['HEAD', 'ORIG_HEAD', 'commondir', 'gitdir', 'index'].includes(entry) || !regularFile(evidence)) {
      throw refuse();
    }
    if (entry === 'ORIG_HEAD' && readGitMetadata(file) !== start) throw refuse();
    expected.set(file, evidence);
  }
  expected.set(admin, stat(admin));
  const resolveLink = (file: string) => path.resolve(admin, gitPathName(readGitMetadata(path.join(admin, file))));
  if (resolveLink('gitdir') !== marker || resolveLink('commondir') !== repo.common || readGitMetadata(path.join(admin, 'HEAD')) !== `ref: ${ref}`
    || !expected.has(path.join(admin, 'index'))) throw refuse();
  const check = () => {
    checkBranch();
    if (!repo.storage.read(admin)) throw refuse();
    checkFolder();
    for (const [file, prior] of expected) if (!sameSnapshot(prior, stat(file))) throw refuse();
  };
  check();
  return { repo, dir, admin, ref, start, check, checkBranch, checkFolder };
}

/** Cleanup commands have their own environment and never use filters, hooks or fsmonitor. */
function cleanupGit(dir: string, args: string[]): Promise<string> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:GIT_|DYLD_|LD_)/i.test(key)) delete env[key];
  Object.assign(env, {
    LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  });
  return new Promise((resolve, reject) => {
    execFile('git', [
      '--no-pager', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
      '-c', `core.hooksPath=${os.devNull}`, '-c', `core.attributesFile=${os.devNull}`, '-c', `core.excludesFile=${os.devNull}`,
      '-c', 'status.showUntrackedFiles=all', '-c', 'protocol.allow=never', ...args,
    ], {
      cwd: dir, env, encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT, timeout: 15_000, windowsHide: true,
    }, (error, output, stderr) => error || stderr ? reject(refuse()) : resolve(output));
  });
}

function nulFields(output: string): string[] {
  if (!output) return [];
  const fields = output.split('\0');
  if (fields.pop() !== '' || fields.some(field => !field || field.includes('\uFFFD'))) throw refuse();
  return fields;
}

function exactRegistration(output: string, { dir, ref, start }: Checkout): boolean {
  if (!output.endsWith('\0\0')) return false;
  const records = output.slice(0, -2).split('\0\0').map(nulRecord => nulFields(nulRecord + '\0'));
  const exact = `branch ${ref}`;
  const matches = records.filter(([entry, ...info]) => {
    if (!entry.startsWith('worktree ')) throw refuse();
    const registered = gitPathName(entry.slice(9));
    if (!path.isAbsolute(registered) || path.resolve(registered) !== registered) throw refuse();
    if (registered.startsWith(dir + path.sep)) throw refuse();
    return registered === dir || info.includes(exact);
  });
  return matches.length === 1 && records[0] !== matches[0] && matches[0].length === 3
    && gitPathName(matches[0][0].slice(9)) === dir
    && matches[0].includes(exact) && matches[0].includes(`HEAD ${start}`);
}

async function checkoutContents(checkout: Checkout, index: string, check: () => void): Promise<() => void> {
  const { dir, start } = checkout;
  const paths = new Map<string, Set<string>>([['', new Set(['.git'])]]);
  const files = new Map<string, { mode: string; oid: string }>();
  const rows = nulFields(index);
  if (rows.length > MAX_FILES) throw refuse();
  for (const row of rows) {
    // H is an ordinary cached entry. Hidden, sparse, conflicted, gitlink and symlink entries refuse.
    const entry = /^H (100644|100755) ([a-f0-9]+) 0\t([\s\S]+)$/.exec(row);
    if (!entry || entry[2].length !== start.length || files.has(entry[3])) throw refuse();
    const segments = entry[3].split('/');
    if (segments.some(segment => !segment || ['.', '..', '.git'].includes(segment.toLowerCase()) || segment.includes('\\') || segment.includes(':'))) throw refuse();
    files.set(entry[3], { mode: entry[1], oid: entry[2] });
    let parent = '';
    for (const segment of segments) {
      if (!paths.has(parent)) paths.set(parent, new Set());
      paths.get(parent)!.add(segment);
      parent = parent ? `${parent}/${segment}` : segment;
    }
    if (paths.size > MAX_FILES) throw refuse();
  }
  const observed = new Map<string, Stat>();
  const root = stat(dir);
  const deadline = Date.now() + 15_000;
  const withinBudget = () => { if (Date.now() > deadline) throw refuse(); };
  for (const [relative, names] of paths) {
    withinBudget();
    const full = path.join(dir, relative);
    const before = stat(full);
    if (!before.isDirectory() || before.dev !== root.dev || !sameExactFileIdentity(before, before)) throw refuse();
    // Never pass through an unchecked child, even when an ancestor was replaced during a wait.
    if (fs.realpathSync.native(full) !== full) throw refuse();
    let count = 0;
    for await (const entry of await fsp.opendir(full)) {
      withinBudget();
      if (!names.has(entry.name)) throw refuse();
      count++;
    }
    check();
    if (count !== names.size || !sameSnapshot(before, stat(full))) throw refuse();
    observed.set(full, before);
  }
  let remaining = MAX_CONTENT_BYTES;
  for (const [relative, expected] of files) {
    withinBudget();
    const full = path.join(dir, relative);
    const before = stat(full);
    if (!regularFile(before) || before.dev !== root.dev || before.size > BigInt(Math.min(remaining, MAX_FILE_BYTES))) throw refuse();
    const actual = await readOnlyWorktreeFile(dir, relative, Math.min(remaining, MAX_FILE_BYTES));
    check();
    if (actual.state !== 'ok' || actual.mode !== expected.mode || !sameSnapshot(before, stat(full))) throw refuse();
    remaining -= actual.bytes.length;
    const oid = createHash(start.length === 64 ? 'sha256' : 'sha1')
      .update(`blob ${actual.bytes.length}\0`).update(actual.bytes).digest('hex');
    if (oid !== expected.oid) throw refuse();
    observed.set(full, before);
  }
  return () => {
    for (const [file, prior] of observed) {
      withinBudget();
      if (!sameSnapshot(prior, stat(file))) throw refuse();
    }
  };
}

/** Return a guard for branch deletion only after Git removed the exact checkout and registration. */
export async function removeCreatedCheckout(checkout: Checkout, authorize: () => void): Promise<() => void> {
  const { repo, dir, admin, start } = checkout;
  const check = () => { authorize(); checkout.check(); };
  const read = async (cwd: string, args: string[]) => {
    check();
    const output = await cleanupGit(cwd, args);
    check();
    return output;
  };
  const config = nulFields(await read(repo.root, ['config', '--local', '--no-includes', '--name-only', '-z', '--list']));
  if (config.some(key => /^(?:include(?:if)?\.|filter\.|core\.worktree$|extensions\.(?!objectformat$)|remote\.[\s\S]*\.(?:promisor|partialclonefilter)$)/i.test(key))) throw refuse();
  const repository = await read(repo.root, ['rev-parse', '--show-toplevel', '--absolute-git-dir']);
  const linked = await read(dir, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir', 'HEAD']);
  const lines = (output: string) => output.replace(/\r?\n$/, '').split(/\r?\n/).map(gitPathName);
  if (lines(repository).join('\0') !== [repo.root, repo.common].join('\0')
    || lines(linked).join('\0') !== [dir, admin, repo.common, start].join('\0')) throw refuse();
  const index = await read(dir, ['ls-files', '--stage', '-v', '-z']);
  // Compare the stored index with the original commit. With both intent-to-add
  // modes, a placeholder cannot look like an unchanged empty tracked blob.
  for (const ita of ['--ita-visible-in-index', '--ita-invisible-in-index']) {
    await read(dir, ['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', ita, start, '--']);
  }
  const checkFiles = await checkoutContents(checkout, index, () => { authorize(); checkout.checkFolder(); });
  const registration = await read(repo.root, ['worktree', 'list', '--porcelain', '-z']);
  if (!exactRegistration(registration, checkout)) throw refuse();
  checkFiles();
  check();
  await cleanupGit(repo.root, ['worktree', 'remove', '--', dir]);
  const checkRemoved = () => {
    authorize();
    checkout.checkBranch();
    if (exists(dir) || exists(admin)) throw refuse();
  };
  checkRemoved();
  return checkRemoved;
}
