/** Read-only review of ordinary agent storage. A plain folder is never interpreted via its enclosing repository. */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { orIfMissing } from '../util/missing-file';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import type { AgentFolderInventory, DurableAgentConfig } from '../../shared/types';
import { FolderInspectionRefusal, hasUnverifiedHelperTarget, INTERRUPTED_HELPER_TARGET } from './agent-errors';
import { getBaseDirPath } from './base-dir';
import { agentsDir } from './agent-worktree-plan';
import { getControllerHelperDir, getControllerHelperWorktreePath } from './dispatcher/dispatcher-paths';
import { findGitCommonDir } from './git-repo';
import { readDeliveredFiles, sha256 } from './clubhouse-delivered-files';
import { readOnlyWorktreeFile } from './read-only-worktree-file';

type FolderStat = fs.BigIntStats;
type FolderEntry = { name: string; kind: 'file' | 'folder' | 'checkout' | 'unsafe' | 'generated'; stat: FolderStat };
type FolderReview = { entries: FolderEntry[]; complete: boolean; bytes: number; root?: FolderStat; storage?: AgentStorage };
type FolderInspection = FolderReview & { outcome: 'complete' | 'limited' | 'unknown' };
const PLAIN_FOLDER_NEXT_STEP = 'Move or back up these items outside the agent folder and review again, or choose Leave files to keep the folder.';

function sameSnapshot(a: FolderStat | undefined, b: FolderStat): boolean {
  return !!a && sameExactFileIdentity(a, b) && a.birthtimeNs === b.birthtimeNs
    && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

function sameSingleFile(a: FolderStat | undefined, b: FolderStat): boolean {
  return !!a?.isFile() && a.nlink === 1n && a.mode === b.mode && sameSnapshot(a, b);
}


type AgentStorage = {
  canonical: string;
  resolve(dir: string): string;
  read(dir: string): FolderStat | undefined;
};

const directoryStat = (dir: string) => fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
// Only text we supply here may leave this read-only inspection. Native
// errors can include the profile, repository or a private worktree path.
const untrusted = () => new FolderInspectionRefusal('Agent storage is not a trusted directory.');
function inspectionRefusal(error: unknown): Error {
  return error instanceof FolderInspectionRefusal ? error
    : new FolderInspectionRefusal('The agent folder could not be checked. Check folder access and try again, or choose Leave files.');
}
const sameDirectory = (a: FolderStat | undefined, b: FolderStat) =>
  sameExactFileIdentity(a, b) && a?.birthtimeNs === b.birthtimeNs;

function descendant(root: string, file: string): string | undefined {
  // Require an exact spelling at the boundary even on case-insensitive hosts.
  if (file === root) return '';
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return file.startsWith(prefix) ? file.slice(prefix.length) : undefined;
}

/** Only the selected root may be an alias. All observed descendants are pinned. */
export function pinAgentStorage(trustedRoot: string, createRoot?: () => void): AgentStorage {
  const selected = path.resolve(trustedRoot);
  if (createRoot && !directoryStat(selected)) createRoot();
  const alias = directoryStat(selected);
  if (!alias) throw untrusted();
  const canonical = fs.realpathSync.native(selected);
  const root = directoryStat(canonical);
  if (!root?.isDirectory() || !sameDirectory(root, root)) throw untrusted();
  const observed = new Map<string, FolderStat>();
  const relative = (dir: string) => {
    if (dir !== path.resolve(dir)) throw untrusted();
    const name = descendant(selected, dir) ?? descendant(canonical, dir);
    if (name === undefined) throw untrusted();
    return name;
  };
  const resolve = (dir: string) => path.join(canonical, relative(dir));
  const read = (dir: string) => {
    if (!sameDirectory(directoryStat(selected), alias) || fs.realpathSync.native(selected) !== canonical
      || !sameDirectory(directoryStat(canonical), root) || fs.realpathSync.native(canonical) !== canonical) throw untrusted();
    let current = canonical;
    let stat: FolderStat | undefined = root;
    for (const name of relative(dir).split(path.sep).filter(Boolean)) {
      current = path.join(current, name);
      stat = directoryStat(current);
      const before = observed.get(current);
      if (before && !sameDirectory(stat, before)) throw untrusted();
      if (!stat) return;
      if (!stat.isDirectory() || fs.realpathSync.native(current) !== current || !sameDirectory(stat, stat)) throw untrusted();
      observed.set(current, stat);
    }
    return stat;
  };
  read(selected);
  return { canonical, resolve, read };
}

function storageForFolder(dir: string): AgentStorage {
  const base = path.resolve(getBaseDirPath());
  if (descendant(path.join(base, 'dispatcher-helpers'), dir)) return pinAgentStorage(base);
  const parent = path.dirname(dir);
  const clubhouse = path.dirname(parent);
  if (path.basename(parent) === 'agents' && path.basename(clubhouse) === '.clubhouse') {
    return pinAgentStorage(path.dirname(clubhouse));
  }
  return pinAgentStorage(path.parse(dir).root);
}

const GIT_LINK_BYTES = 4096;
export const WORKTREE_CHANGED = 'The worktree changed during review.';
const changedWorktree = () => new FolderInspectionRefusal(WORKTREE_CHANGED);

function readGitPointer(file: string, expected: FolderStat): Buffer {
  if (!expected.isFile() || expected.size > BigInt(GIT_LINK_BYTES)) throw new FolderInspectionRefusal('Unsafe Git link');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameSnapshot(opened, expected)) throw new FolderInspectionRefusal('Unsafe Git link');
    const bytes = Buffer.alloc(GIT_LINK_BYTES + 1);
    const size = fs.readSync(fd, bytes);
    if (BigInt(size) !== opened.size || !sameSnapshot(fs.fstatSync(fd, { bigint: true }), opened)
      || !sameSnapshot(directoryStat(file), opened)) throw new FolderInspectionRefusal('Git link changed');
    return bytes.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

/** Windows contacts another computer just to look at a path like `\\server\share`. */
export const isNetworkPath = (file: string, platform: NodeJS.Platform = process.platform) => platform === 'win32' && /^[\\/]{2}/.test(file);

const gitLinkTarget = (text: string) => /^gitdir: ([^\r\n]+)\r?\n?$/.exec(text)?.[1] ?? '';

/**
 * The Git directory a folder's `.git` file names, read without following a link. It is only a claim: verify it before
 * use. A folder on this computer can't name one on another.
 */
export function claimedGitDir(folder: string): string | undefined {
  const marker = path.join(folder, '.git');
  try {
    const stat = directoryStat(marker);
    const target = stat?.isFile() && gitLinkTarget(readGitPointer(marker, stat).toString('utf8'));
    const claimed = target ? path.resolve(folder, target) : undefined;
    return claimed && isNetworkPath(claimed) && !isNetworkPath(folder) ? undefined : claimed;
  } catch {
    // telemetry-exempt: an unreadable link names nothing.
    return undefined;
  }
}

const gitPointerDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const directoryIdentity = (stat: FolderStat) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

export interface LinkedWorktreeWitness {
  /** A digest of the physical checkout and the metadata which connects it to the project. */
  readonly evidence: string;
  assertCurrent(): void;
  assertRepositoryCurrent(): void;
}

type GitLocationPin = { facts: string; assertCurrent(): void };

function pinGitDirectory(storage: AgentStorage, dir: string): GitLocationPin {
  const physical = storage.resolve(dir);
  const stat = storage.read(dir);
  const alias = dir === physical ? stat : directoryStat(dir);
  if (!stat || !alias || !sameDirectory(alias, alias)) throw changedWorktree();
  return {
    facts: JSON.stringify([physical, directoryIdentity(stat), directoryIdentity(alias)]),
    assertCurrent() {
      if (!sameDirectory(storage.read(dir), stat)) throw changedWorktree();
    },
  };
}

function pinGitPointer(file: string, stat = directoryStat(file), original?: Buffer): GitLocationPin & { bytes: Buffer } {
  if (!stat) throw changedWorktree();
  const bytes = original ?? readGitPointer(file, stat);
  return {
    bytes,
    facts: JSON.stringify([file, directoryIdentity(stat), String(stat.ctimeNs), String(stat.mtimeNs), sha256(bytes)]),
    assertCurrent() {
      if (!bytes.equals(readGitPointer(file, stat))) throw changedWorktree();
    },
  };
}

/** Pin the project's Git discovery before asking Git to confirm where it leads. */
function pinProjectRepository(repository: AgentStorage, repo: string): GitLocationPin & { common: string } {
  const absent: string[] = [];
  let top = repository.canonical;
  let marker = path.join(top, '.git');
  let markerStat = directoryStat(marker);
  while (!markerStat) {
    const parent = path.dirname(top);
    if (parent === top) throw changedWorktree();
    absent.push(marker);
    top = parent;
    marker = path.join(top, '.git');
    markerStat = directoryStat(marker);
  }
  // A selected project may be nested inside a linked checkout or use a separate Git directory.
  const pins = [pinGitDirectory(repository, repo), pinGitDirectory(pinAgentStorage(top), top)];
  let gitDir = marker;
  if (markerStat.isFile()) {
    const gitFile = pinGitPointer(marker, markerStat);
    const target = gitLinkTarget(gitPointerDecoder.decode(gitFile.bytes));
    if (!target) throw changedWorktree();
    gitDir = path.resolve(top, target);
    pins.push(gitFile);
  }
  const gitStorage = pinAgentStorage(gitDir);
  pins.push(pinGitDirectory(gitStorage, gitDir));
  const shared = path.join(gitStorage.canonical, 'commondir');
  const sharedStat = directoryStat(shared);
  let common = gitStorage.canonical;
  if (sharedStat) {
    const pointer = pinGitPointer(shared, sharedStat);
    const target = gitPointerDecoder.decode(pointer.bytes).replace(/\r?\n$/, '');
    if (!target || /[\r\n]/.test(target) || target.includes('\0')) throw changedWorktree();
    const commonPath = path.resolve(common, target);
    const commonStorage = pinAgentStorage(commonPath);
    common = commonStorage.canonical;
    pins.push(pointer, pinGitDirectory(commonStorage, commonPath));
  } else {
    absent.push(shared);
  }
  return {
    common,
    facts: JSON.stringify(pins.map(pin => pin.facts)),
    assertCurrent() {
      for (const pin of pins) pin.assertCurrent();
      if (absent.some(file => directoryStat(file))) throw changedWorktree();
    },
  };
}

// Loss inspection may need to read a linked checkout outside managed storage.
// Its Git metadata and backlink must still match. No removal uses this exception.
export async function agentFolderKind(
  projectPath: string, agent: DurableAgentConfig, purpose: 'managed' | 'inspect-linked' = 'managed',
  captureGit?: (witness: LinkedWorktreeWitness) => void,
): Promise<'missing' | 'plain' | 'git'> {
  if (hasUnverifiedHelperTarget(agent)) throw new FolderInspectionRefusal(INTERRUPTED_HELPER_TARGET);
  try {
    return await inspectFolderKind(projectPath, agent, purpose, captureGit);
  } catch (error) {
    throw inspectionRefusal(error);
  }
}

// Keep authority checks and their own refusal messages outside this filesystem inspection.
async function inspectFolderKind(
  projectPath: string, agent: DurableAgentConfig, purpose: 'managed' | 'inspect-linked',
  captureGit?: (witness: LinkedWorktreeWitness) => void,
): Promise<'missing' | 'plain' | 'git'> {
  const wt = agent.worktreePath;
  if (!wt) return 'missing';
  if (!path.isAbsolute(wt) || wt !== path.resolve(wt)) throw new FolderInspectionRefusal('The agent folder path is invalid.');
  const expectedControllerFolder = agent.controllerHelper
    ? path.resolve(agent.targetProjectPath ? getControllerHelperWorktreePath(agent.id) : getControllerHelperDir(agent.id))
    : undefined;
  if (expectedControllerFolder && wt !== expectedControllerFolder) throw new FolderInspectionRefusal('The controller helper folder is outside its expected storage.');
  const project = path.resolve(projectPath);
  const trustedRoot = expectedControllerFolder ? path.resolve(getBaseDirPath()) : project;
  if (!directoryStat(trustedRoot)) {
    if (descendant(trustedRoot, wt) !== undefined) return 'missing';
    throw untrusted();
  }
  const selected = pinAgentStorage(trustedRoot);
  const storage = descendant(trustedRoot, wt) !== undefined || descendant(selected.canonical, wt) !== undefined
    ? selected : pinAgentStorage(path.parse(wt).root);
  const folder = storage.read(wt);
  if (!folder) return 'missing';
  const plain = () => {
    if (!expectedControllerFolder && path.dirname(storage.resolve(wt)) !== selected.resolve(agentsDir(project))) throw new FolderInspectionRefusal('The plain agent folder is outside its expected storage.');
    return 'plain' as const;
  };
  if (!agent.branch) return plain();
  const physical = storage.resolve(wt);
  const marker = await orIfMissing(fsp.lstat(path.join(physical, '.git'), { bigint: true }), null);
  if (!marker && (agent.branchStartSha || agent.createdFromCommit) && !agent.creation?.cleanupPending) {
    throw new FolderInspectionRefusal('The recorded worktree is missing its Git link. Leave files to preserve it.');
  }
  if (!sameSnapshot(storage.read(wt), folder)) throw untrusted();
  if (!marker || marker.isDirectory()) return plain();
  if (!marker.isFile()) throw new FolderInspectionRefusal('The agent folder has an unsafe Git entry.');
  if (purpose === 'managed' && !expectedControllerFolder && path.dirname(physical) !== selected.resolve(agentsDir(project))) {
    throw new FolderInspectionRefusal('The linked checkout is outside this project’s agent folders. Choose Leave files to keep it.');
  }
  const gitFile = path.join(physical, '.git');
  const markerBytes = readGitPointer(gitFile, marker);
  const link = gitLinkTarget(captureGit ? gitPointerDecoder.decode(markerBytes) : markerBytes.toString('utf8'));
  const repo = agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
  const repository = pinAgentStorage(repo);
  const projectPin = captureGit && pinProjectRepository(repository, path.resolve(repo));
  const common = projectPin?.common ?? await findGitCommonDir(repository.canonical, true);
  const linkedDir = path.resolve(physical, link);
  const gitDir = descendant(path.resolve(repo), linkedDir) !== undefined ? repository.resolve(linkedDir) : linkedDir;
  const worktrees = common && path.join(common, 'worktrees');
  const metadata = common ? pinAgentStorage(path.parse(common).root) : undefined;
  if (!link || !worktrees || path.dirname(gitDir) !== worktrees || !metadata?.read(gitDir)) {
    throw new FolderInspectionRefusal('The folder’s Git link does not match a worktree of the project. Leave files to preserve it.');
  }
  // The backlink identifies the checkout. The second pointer determines
  // which repository Git will use when a command starts in that checkout.
  const files = ['gitdir', 'commondir'];
  const pointers = projectPin && files.map(file => pinGitPointer(path.join(gitDir, file)));
  const [back, shared] = pointers ? pointers.map(file => file.bytes) : await Promise.all(files.map(async file => {
    const read = await readOnlyWorktreeFile(worktrees, `${path.basename(gitDir)}/${file}`, GIT_LINK_BYTES, { strictMissing: true });
    return read.state === 'ok' ? read.bytes : undefined;
  }));
  const pointer = shared?.toString('utf8').replace(/\r?\n$/, '');
  if (pointer !== '../..' && pointer !== path.join('..', '..')) {
    throw new FolderInspectionRefusal('The folder’s Git link could not be verified. Leave files to preserve it.');
  }
  const backText = back && (captureGit ? gitPointerDecoder.decode(back).replace(/[ \t\r\n]+$/, '') : back.toString('utf8').trimEnd());
  const backlink = backText && path.resolve(gitDir, backText);
  const repoRelative = descendant(repository.canonical, physical);
  const selectedBacklink = repoRelative === undefined ? '' : path.join(path.resolve(repo), repoRelative, '.git');
  if (!backlink || (backlink !== path.join(wt, '.git') && backlink !== path.join(physical, '.git')
      && backlink !== selectedBacklink)
    || !repository.read(path.resolve(repo)) || !metadata.read(gitDir)
    || !sameSnapshot(storage.read(wt), folder)
    || !sameSnapshot(directoryStat(gitFile), marker)) {
    throw new FolderInspectionRefusal('The folder’s Git link could not be verified. Leave files to preserve it.');
  }
  const assertUnlocked = () => {
    if (directoryStat(path.join(gitDir, 'locked'))) {
      throw new FolderInspectionRefusal('This worktree is locked in Git, so it was preserved. Check why, then run "git worktree unlock" with its folder and try again, or choose Leave files.');
    }
  };
  assertUnlocked();
  if (captureGit && projectPin && pointers) {
    const pins = [pinGitDirectory(storage, wt), pinGitPointer(gitFile, marker, markerBytes),
      projectPin, pinGitDirectory(metadata, gitDir), ...pointers];
    const witness: LinkedWorktreeWitness = {
      evidence: sha256(JSON.stringify(pins.map(pin => pin.facts))),
      assertCurrent() {
        try {
          for (const pin of pins) pin.assertCurrent();
          assertUnlocked();
        } catch {
          // telemetry-exempt: filesystem errors name private paths.
          throw changedWorktree();
        }
      },
      assertRepositoryCurrent() {
        try {
          projectPin.assertCurrent();
        } catch {
          throw new FolderInspectionRefusal('The project repository changed. Check the project and its branch before retrying.');
        }
      },
    };
    if (await findGitCommonDir(repository.canonical, true) !== common) throw changedWorktree();
    witness.assertCurrent();
    captureGit(witness);
  }
  return 'git';
}

function folderWalkBudget(remaining = 5000, until = Date.now() + 4000) {
  return { remaining, until };
}

async function inspectAgentFolder(root: string, budget = folderWalkBudget(), includeGitMetadata = false, descend = true, storage?: AgentStorage): Promise<FolderInspection> {
  const entries: FolderEntry[] = [];
  const scan: { outcome: FolderInspection['outcome'] } = { outcome: 'complete' };
  let bytes = 0;
  let initial: FolderStat | undefined;
  const read = (dir: string) => storage!.read(dir);
  async function walk(dir: string, prefix: string, depth: number, device: bigint): Promise<void> {
    const snapshot = read(dir);
    if (!snapshot || snapshot.dev !== device) throw new Error('Folder changed or crosses a filesystem boundary');
    const stream = await fsp.opendir(storage!.resolve(dir));
    try {
      for (;;) {
        if (!sameSnapshot(read(dir), snapshot)) {
          scan.outcome = 'unknown';
          break;
        }
        if (budget.remaining-- <= 0 || Date.now() > budget.until || depth > 32) {
          if (scan.outcome === 'complete') scan.outcome = 'limited';
          break;
        }
        const entry = await stream.read();
        if (!entry) break;
        const name = prefix + entry.name;
        const full = path.join(storage!.resolve(dir), entry.name);
        const stat = await fsp.lstat(full, { bigint: true });
        if (!descend && stat.isSymbolicLink()) {
          // Listed by itself. Nothing behind it is looked at, so it leaves nothing unknown.
          entries.push({ name, kind: 'unsafe', stat });
          continue;
        }
        if (stat.dev !== device || stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
          entries.push({ name, kind: 'unsafe', stat });
          scan.outcome = 'unknown';
          continue;
        }
        if (entry.name.toLowerCase() === '.git' && !includeGitMetadata) {
          // Preserve the entire checkout, including refs, reflogs, detached
          // HEAD and ignored files. Never run Git or interpret its paths here.
          entries.push({ name, kind: 'checkout', stat });
        } else if (stat.isDirectory()) {
          entries.push({ name, kind: 'folder', stat });
          if (descend) await walk(full, name + '/', depth + 1, device);
        } else {
          bytes += Number(stat.size);
          entries.push({ name, kind: 'file', stat });
        }
      }
      if (!sameSnapshot(read(dir), snapshot)) scan.outcome = 'unknown';
    } finally {
      await stream.close();
    }
  }
  try {
    storage ??= storageForFolder(root);
    initial = read(root);
    if (initial) await walk(root, '', 0, initial.dev);
  } catch {
    // telemetry-exempt: I/O or identity failure is returned as scan outcome unknown, which preserves every item
    // I/O or identity failures cannot support a size, even when some entries were read.
    scan.outcome = 'unknown';
  }
  return { entries, complete: scan.outcome === 'complete', outcome: scan.outcome, bytes, root: initial, storage };
}

export async function reviewPlainAgentFolder(folder: string): Promise<FolderReview> {
  const review = await inspectAgentFolder(folder);
  if (!review.root) review.complete = false;
  // A receipt proves only the delivered bytes in this particular directory.
  // A similar filename, deleted receipt, mode change or linked file proves nothing.
  if (!review.complete || !review.entries.some(entry => entry.kind === 'file')
    || review.entries.some(entry => entry.name.toLowerCase() === '.git')) return review;
  try {
    if (!sameSnapshot(review.storage!.read(folder), review.root!)) throw untrusted();
    const physical = review.storage!.resolve(folder);
    const receipts = await readDeliveredFiles(physical);
    for (const entry of review.entries) {
      const receipt = receipts.get(entry.name);
      if (entry.kind !== 'file' || entry.stat.nlink !== 1n || !receipt || receipt.sha256 === null) continue;
      const digest = receipt.kind === 'exact' ? receipt.sha256 : receipt.wholeFile?.sha256;
      if (!digest || (receipt.wholeFile && Number(entry.stat.mode & 0o7777n) !== receipt.wholeFile.mode)) continue;
      const file = await readOnlyWorktreeFile(physical, entry.name, undefined, { strictMissing: true });
      const now = fs.lstatSync(path.join(physical, entry.name), { bigint: true, throwIfNoEntry: false });
      if (file.state !== 'ok' || !sameSingleFile(now, entry.stat)) review.complete = false;
      else if (file.mode === '100644' && sha256(file.bytes) === digest) entry.kind = 'generated';
    }
    if (!review.root || !sameSnapshot(review.storage!.read(folder), review.root)) review.complete = false;
  } catch {
    // telemetry-exempt: missing receipt is returned as review.complete=false, which preserves every item
    // Without the receipt we still preserve every item.
    review.complete = false;
  }
  return review;
}

// Parents and paired clients see these examples too. Only shorten and clean
// the display copy. Any action must use the exact name the walk witnessed.
export function plainFolderDisplayName(name: string): string {
  const chars = Array.from(name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '\uFFFD'));
  return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : chars.join('');
}

export function plainFolderReviewMessage(review: FolderReview): string | undefined {
  if (review.complete && review.entries.every(entry => entry.kind === 'generated' || entry.kind === 'folder')) return;
  const priority: Record<FolderEntry['kind'], number> = { checkout: 0, unsafe: 1, file: 2, folder: 3, generated: 4 };
  const examples = [...review.entries].sort((a, b) => priority[a.kind] - priority[b.kind]).slice(0, 12).map(({ name, kind }) =>
    JSON.stringify(plainFolderDisplayName(name)) + (kind === 'checkout' ? ' (Git checkout metadata)'
      : kind === 'unsafe' ? ' (item could not be verified)'
      : kind === 'generated' ? ' (verified Clubhouse delivery)' : '')).join(', ');
  return `${review.complete ? 'The agent folder contains items that would be lost.' : 'The agent folder review is incomplete.'}${examples ? ` Untrusted file and folder names: ${examples}${review.entries.length > 12 ? ', …' : ''}.` : ''} ${PLAIN_FOLDER_NEXT_STEP}`;
}

/** Recheck only directory entries the bounded walk already observed. */
async function observedDirectoriesStillCurrent(root: string, directories: readonly FolderEntry[], until: number): Promise<boolean> {
  try {
    for (const directory of directories) {
      if (Date.now() > until) return false;
      const current = await fsp.lstat(path.join(root, directory.name), { bigint: true });
      if (!current.isDirectory() || !sameSnapshot(current, directory.stat)) return false;
    }
    return true;
  } catch {
    // telemetry-exempt: unverifiable directory is reported as not current (false), so callers refuse deletion
    return false;
  }
}

/** The kernel refuses a directory with entries, including content added after preview. */
export function agentFolderIdentity(dir: string): string | undefined {
  try {
    const folder = storageForFolder(dir).read(dir);
    if (folder && sameExactFileIdentity(folder, folder)) return `${folder.dev}:${folder.ino}:${folder.birthtimeNs}`;
  } catch (error) {
    throw inspectionRefusal(error);
  }
}

export function removeEmptyAgentFolder(dir: string, authorize: () => void): void {
  const storage = storageForFolder(dir);
  const before = storage.read(dir);
  if (!before) return;
  authorize();
  if (!sameSnapshot(storage.read(dir), before)) throw new Error('The agent folder changed during removal. Review it again.');
  fs.rmdirSync(storage.resolve(dir));
}

/**
 * Only exact reviewed deliveries may go to the recoverable OS Trash. Remove
 * directories bottom-up with rmdir so new items still prevent removal.
 */
export async function removeReviewedPlainAgentFolder(
  folder: string, review: FolderReview, authorize: () => void, trash: (file: string) => Promise<void>,
): Promise<void> {
  const problem = plainFolderReviewMessage(review);
  if (problem) throw new Error(problem);
  const changed = () => new Error('The agent folder changed during removal. Review it again or choose Leave files.');
  const storage = review.storage;
  if (!storage) throw changed();
  const requireFolder = (dir: string, before: FolderStat) => {
    const now = storage.read(dir);
    if (!sameDirectory(now, before)) throw changed();
  };
  const root = review.root;
  const observedDirectories = review.entries.filter(entry => entry.kind === 'folder');
  if (!root || !sameSnapshot(storage.read(folder), root)
    || !await observedDirectoriesStillCurrent(storage.resolve(folder), observedDirectories, Date.now() + 4000)
    || !sameSnapshot(storage.read(folder), root)) throw changed();
  const directories = new Map(observedDirectories.map(entry => [entry.name, entry.stat]));
  for (const entry of review.entries.filter(item => item.kind === 'generated')) {
    const file = path.join(storage.resolve(folder), entry.name);
    authorize();
    requireFolder(folder, root);
    let parent = path.dirname(entry.name);
    while (parent !== '.') {
      const before = directories.get(parent.split(path.sep).join('/'));
      if (!before) throw changed();
      requireFolder(path.join(folder, parent), before);
      parent = path.dirname(parent);
    }
    if (!sameSingleFile(fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }), entry.stat)) throw changed();
    // No await between the final authority/identity checks and submitting this
    // single file to the OS. The Trash keeps its bytes recoverable.
    await trash(file);
  }
  for (const [name, before] of [...directories].reverse()) {
    const dir = path.join(folder, name);
    authorize();
    requireFolder(dir, before);
    fs.rmdirSync(storage.resolve(dir));
  }
  authorize();
  requireFolder(folder, root);
  fs.rmdirSync(storage.resolve(folder));
}

type TrackedInventoryFolders = {
  paths: Map<string, string | undefined>;
  identities: Set<string>;
  root: FolderStat | undefined;
};

function sameInventoryRoot(before: FolderStat | undefined, now: FolderStat | undefined): boolean {
  return before ? sameSnapshot(now, before) : !now;
}

function readTrackedInventoryFolders(
  storage: AgentStorage, root: string, tracked: ReadonlySet<string>, until: number,
): TrackedInventoryFolders | null {
  try {
    const physical = storage.resolve(root);
    const before = storage.read(root);
    const paths = new Map<string, string | undefined>();
    const identities = new Set<string>();
    for (const folder of tracked) {
      const parent = path.dirname(folder);
      if (Date.now() > until || folder !== path.resolve(folder) || (parent !== root && parent !== physical)) return null;
      const name = path.basename(folder);
      if (process.platform === 'win32' && (name.includes(':') || /[. ]$/.test(name))) return null;
      // The pinned parent permits a no-follow lookup of this spelling. A link
      // or a path with an unverified parent could name any candidate.
      const stat = before && directoryStat(path.toNamespacedPath(path.join(physical, name)));
      if (stat && (!stat.isDirectory() || !sameDirectory(stat, stat))) return null;
      const identity = stat && directoryIdentity(stat);
      paths.set(folder, identity);
      if (identity) identities.add(identity);
    }
    if (!sameInventoryRoot(before, storage.read(root))) return null;
    return { paths, identities, root: before };
  } catch {
    // telemetry-exempt: filesystem errors can contain private paths.
    return null;
  }
}

/** The file walk never leaves the selected project's ordinary agent storage. */
export async function reviewUntrackedAgentFolders(
  projectPath: string, trackedPaths: () => Promise<ReadonlySet<string> | null>,
  limits: { folderSizeEntries?: number; totalSizeEntries?: number } = {},
): Promise<AgentFolderInventory> {
  const rows: AgentFolderInventory['rows'] = [];
  const root = path.resolve(agentsDir(projectPath));
  // Refuse redirected configuration storage before reading records.
  let storage: AgentStorage;
  try {
    storage = pinAgentStorage(projectPath);
    storage.read(root);
  } catch {
    // telemetry-exempt: redirected or unreadable storage is returned as an incomplete inventory (typed refusal)
    return { rows, complete: false };
  }
  const physicalRoot = storage.resolve(root);
  const isTracked = (tracked: TrackedInventoryFolders, name: string, stat: FolderStat) =>
    tracked.paths.has(path.join(root, name)) || tracked.paths.has(path.join(physicalRoot, name))
    || tracked.identities.has(directoryIdentity(stat));
  const originalPaths = await trackedPaths();
  if (!originalPaths) return { rows, complete: false };
  const original = new Set(originalPaths);
  const children = await inspectAgentFolder(root, folderWalkBudget(2000), true, false, storage);
  const tracked = readTrackedInventoryFolders(storage, root, original, Date.now() + 4000);
  if (!tracked) return { rows, complete: false };
  let complete = children.complete && sameInventoryRoot(children.root, tracked.root);
  const candidates = children.entries.filter(entry => entry.kind === 'folder' && !isTracked(tracked, entry.name, entry.stat));
  candidates.sort((a, b) => a.name.localeCompare(b.name));
  const sizeBudget = folderWalkBudget(limits.totalSizeEntries ?? 80_000, Date.now() + 6000);
  const measuredDirectories = new Map<string, FolderEntry[]>();
  for (const candidate of candidates) {
    const row: AgentFolderInventory['rows'][number] = { name: candidate.name, bytes: null };
    if (sizeBudget.remaining > 0 && Date.now() < sizeBudget.until) {
      const allowance = Math.min(sizeBudget.remaining, limits.folderSizeEntries ?? 20_000);
      const budget = folderWalkBudget(allowance, sizeBudget.until);
      const stats = await inspectAgentFolder(path.join(root, candidate.name), budget, true, true, storage);
      sizeBudget.remaining -= allowance - Math.max(0, budget.remaining);
      if (sameSnapshot(stats.root, candidate.stat) && Number.isSafeInteger(stats.bytes)) {
        if (stats.outcome === 'complete') row.bytes = stats.bytes;
        else if (stats.outcome === 'limited' && stats.entries.some(entry => entry.kind === 'file')) {
          row.bytes = stats.bytes;
          row.partial = true;
        }
        if (row.bytes !== null) measuredDirectories.set(row.name, stats.entries.filter(entry => entry.kind === 'folder'));
      }
    }
    if (row.bytes === null || row.partial) complete = false;
    rows.push(row);
  }
  const afterSizing = await trackedPaths();
  if (!afterSizing) return { rows: [], complete: false };
  try {
    storage.read(root);
  } catch {
    // telemetry-exempt: storage that changed mid-scan is returned as an incomplete inventory (typed refusal)
    return { rows: [], complete: false };
  }
  if (afterSizing.size !== original.size || [...afterSizing].some(folder => !original.has(folder))) complete = false;
  // A nested directory can change without changing the candidate root's timestamps.
  const verifyUntil = Date.now() + 4000;
  for (const row of rows) {
    const directories = measuredDirectories.get(row.name);
    if (directories && !await observedDirectoriesStillCurrent(path.join(physicalRoot, row.name), directories, verifyUntil)) {
      row.bytes = null;
      delete row.partial;
      complete = false;
    }
  }
  const previouslyRead = new Map(candidates.map(entry => [entry.name, entry]));
  const after = await inspectAgentFolder(root, folderWalkBudget(2000), true, false, storage);
  if (!after.complete || !sameInventoryRoot(children.root, after.root) || after.entries.length !== children.entries.length) complete = false;
  const currentDirectories = new Map(after.entries.filter(entry => entry.kind === 'folder').map(entry => [entry.name, entry]));
  // Reading records can wait on I/O too. Check the final set and the directory
  // identities together after the last await, before returning any rows.
  const latestPaths = await trackedPaths();
  if (!latestPaths) return { rows: [], complete: false };
  const until = Date.now() + 4000;
  const latest = readTrackedInventoryFolders(storage, root, latestPaths, until);
  if (!latest) return { rows: [], complete: false };
  if (!sameInventoryRoot(after.root, latest.root) || latest.paths.size !== tracked.paths.size
    || [...latest.paths].some(([folder, identity]) => !tracked.paths.has(folder) || tracked.paths.get(folder) !== identity)) complete = false;

  const verified: AgentFolderInventory['rows'] = [];
  try {
    for (const row of rows) {
      if (Date.now() > until) {
        complete = false;
        break;
      }
      const before = previouslyRead.get(row.name)!;
      const observed = currentDirectories.get(row.name);
      const current = latest.root && directoryStat(path.join(physicalRoot, row.name));
      if (!current?.isDirectory() || !sameDirectory(current, before.stat)) {
        complete = false;
        continue;
      }
      if (isTracked(latest, row.name, current)) continue;
      if (!sameSnapshot(observed?.stat, before.stat) || !sameSnapshot(current, before.stat)) {
        row.bytes = null;
        delete row.partial;
        complete = false;
      }
      verified.push(row);
    }
    // A link where an agent's folder was. No agent uses the name, or reading the tracked folders would have failed.
    for (const { name, stat } of after.entries) {
      const used = [root, physicalRoot].some(parent => latest.paths.has(path.join(parent, name)));
      if (stat.isSymbolicLink() && !used) verified.push({ name, bytes: null, link: true });
    }
    if (!sameInventoryRoot(latest.root, storage.read(root))) {
      return { rows: [], complete: false };
    }
  } catch {
    // telemetry-exempt: a failed metadata lookup makes the inventory incomplete.
    return { rows: [], complete: false };
  }
  return { rows: verified, complete };
}
