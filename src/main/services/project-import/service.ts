import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { DurableAgentConfig, Project } from '../../../shared/types';
import type { ImportStatus, ImportRetirementReview, ImportRetirement } from '../../../shared/project-import';
import { checkProjectFolder, registerProjectFolder } from '../project-add';
import * as projectStore from '../project-store';
import { getOriginUrl } from '../git-service';
import { appLog } from '../log-service';
import { createImportGit, type ImportGit } from './git';
import { checkoutFingerprint, protectedRuntimeName } from './checkout';
import { ImportStore, IMPORT_HISTORY_MAX, compactRetiredReceipts, isLiveReceipt } from './store';
import {
  ACTIVE_PHASES, IMPORT_EFFECTS, ImportAgentReceiptError, ImportError, compareDirectoryIdentity, containsControlCharacters, directoryIdentity, matchesDirectoryIdentity, validateGithubUrl, validateImportBranch,
  type ImportInput, type ImportPlan, type ImportReceipt,
} from './types';

const PLAN_TTL_MS = 10 * 60_000;

interface GitSeal {
  directoryIdentity: string;
  config: string;
  core: string;
  origin: boolean;
  directories: Map<string, string>;
  files: Map<string, string>;
}

function controlFiles(destination: string, branch: string): Map<string, string> {
  const files = new Map<string, string>();
  const references = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  for (const relative of ['config', 'HEAD', 'index', 'shallow', 'packed-refs', 'FETCH_HEAD', 'ORIG_HEAD', 'logs/HEAD', ...references, ...references.map((ref) => `logs/${ref}`)]) {
    const stat = fs.lstatSync(path.join(destination, '.git', relative), { throwIfNoEntry: false, bigint: true });
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
      throw new ImportError('owned_directory_changed', 'A Git control file is not a singly linked regular file. No further Git command was attempted; inspect the preserved state.');
    }
    files.set(relative, `${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
  }
  return files;
}

function readControlFile(file: string, limit: number): Buffer {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BigInt(limit)) {
    throw new ImportError('checkout_changed', 'Import Git control files changed. No further writes were attempted; inspect the preserved state.');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || directoryIdentity(opened) !== directoryIdentity(stat)) {
      throw new ImportError('checkout_changed', 'An import Git control file was replaced. Inspect the preserved state.');
    }
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length > limit || BigInt(length) !== opened.size) throw new ImportError('checkout_changed', 'Import Git control files changed while being inspected. Inspect the preserved state.');
    return buffer.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function inspectConfig(destination: string, url?: string): { config: string; core: string } {
  // Inspect bytes before Git can interpret includes, rewrites or executable configuration.
  const bytes = readControlFile(path.join(destination, '.git', 'config'), 16 * 1024);
  const values = new Map<string, string>();
  let section = '';
  for (const byte of bytes) {
    if (![9, 10, 13].includes(byte) && (byte < 32 || byte > 126)) {
      throw new ImportError('checkout_changed', 'Import Git configuration changed. Inspect it before explicitly reusing this checkout.');
    }
  }
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line === '[core]') section = 'core';
    else if (url && line === '[remote "origin"]') section = 'origin';
    else {
      const entry = /^[ \t]+([a-z]+)[ \t]*=[ \t]*(.*)$/.exec(line);
      const key = `${section}.${entry?.[1]}`;
      const value = entry?.[2];
      const valid = value !== undefined && (
        (section === 'core' && (
          (entry[1] === 'repositoryformatversion' && value === '0')
          || (entry[1] === 'bare' && value === 'false')
          || (['filemode', 'logallrefupdates', 'ignorecase', 'precomposeunicode', 'symlinks'].includes(entry[1]) && ['true', 'false'].includes(value))
        ))
        || (section === 'origin' && (
          (entry[1] === 'url' && value === url)
          || (entry[1] === 'fetch' && value === '+refs/heads/*:refs/remotes/origin/*')
        ))
      );
      if (!valid || values.has(key)) throw new ImportError('checkout_changed', 'Import Git configuration or repository identity changed. It was preserved; inspect it before explicitly reusing this checkout.');
      values.set(key, value);
    }
  }
  if (values.get('core.repositoryformatversion') !== '0' || values.get('core.bare') !== 'false'
    || (url && (values.get('origin.url') !== url || !values.has('origin.fetch')))) {
    throw new ImportError('checkout_changed', 'Import Git configuration is incomplete or changed. Inspect the preserved state before reusing it.');
  }
  return {
    config: createHash('sha256').update(bytes).digest('hex'),
    core: JSON.stringify([...values].filter(([key]) => key.startsWith('core.')).sort()),
  };
}

export type ImportAuthorization = (scope: Readonly<ImportPlan>) => Promise<
  { kind: 'approved'; assertCurrent: () => Promise<void> } | { kind: 'asked'; text: string }
>;

interface Dependencies {
  store: ImportStore;
  git: ImportGit;
  now: () => number;
  listProjects: () => Promise<Project[]>;
  origin: (folder: string) => Promise<string | null>;
  register: typeof registerProjectFolder;
  reserveMembership: typeof projectStore.reserveRepositoryImport;
}

/** A stopped (or interrupted) attempt that never got past initialization, with no project or agent outcome. */
function retirementEligible(r: ImportReceipt): boolean {
  return !r.cloneCompleted && !r.projectId && !r.agentCreation
    && (['reserved', 'initializing'].includes(r.phase)
      || (['failed', 'cancelled', 'interrupted'].includes(r.phase) && ['reserved', 'initializing'].includes(r.failedAt ?? '')));
}

/** How the registry may keep an import's provenance (#4523): only a finished one can leave projects.json. */
function importOutcome(r: ImportReceipt): projectStore.RepositoryImportOutcome {
  if (r.retirement?.phase === 'completed') return 'finished';
  if (r.retirement || retirementEligible(r)) return 'retirable';
  return isLiveReceipt(r) ? 'live' : 'finished';
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function lstatOrMissing(folder: string): Promise<Awaited<ReturnType<typeof fsp.lstat>> | undefined> {
  try {
    return await fsp.lstat(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ImportError('placement_unavailable', 'The destination cannot be inspected safely. Check folder permissions and preview again.');
  }
}

export class ProjectImportService {
  private readonly deps: Dependencies;
  private readonly running = new Map<string, { controller: AbortController; receipt: ImportReceipt }>();
  private starting = false;
  private readonly retirementReviews = new Map<string, { review: ImportRetirementReview; receipt: string; expiresAt: number }>();
  private readonly creatingAgents = new Map<string, { key: string; operation: Promise<DurableAgentConfig> }>();
  /** Terminal in-memory failures stay visible even if the last ledger write failed. */
  private readonly terminal = new Map<string, ImportReceipt>();

  constructor(deps: Partial<Dependencies> = {}) {
    this.deps = {
      store: new ImportStore(), git: createImportGit(), now: Date.now,
      listProjects: projectStore.list, origin: getOriginUrl, register: registerProjectFolder,
      reserveMembership: projectStore.reserveRepositoryImport,
      ...deps,
    };
  }

  private async placement(input: string): Promise<{ destination: string; parent: string; parentIdentity: string }> {
    if (!path.isAbsolute(input) || input.length > 4096 || containsControlCharacters(input)) {
      throw new ImportError('invalid_destination', 'Choose an explicit absolute destination, with an existing parent folder. Clubhouse does not choose a hidden import root.');
    }
    const resolved = path.resolve(input);
    if (resolved === path.parse(resolved).root || /(?:^|[\\/])\.clubhouse(?:-dev)?(?:[\\/]|$)/i.test(resolved)) {
      throw new ImportError('unsafe_destination', 'Choose a new project folder outside Clubhouse internal folders and agent worktrees.');
    }
    const parentCheck = await checkProjectFolder(path.dirname(resolved));
    if ('reason' in parentCheck) throw new ImportError('unsafe_destination', parentCheck.message);
    const parent = await fsp.realpath(parentCheck.path);
    const parentStat = await fsp.stat(parent, { bigint: true });
    const destination = path.join(parent, path.basename(resolved));
    return { destination, parent, parentIdentity: directoryIdentity(parentStat) };
  }

  private async existingProject(url: string, destination: string): Promise<Project | undefined> {
    const projects = await this.deps.listProjects();
    for (const project of projects) {
      const canonical = await projectStore.canonicalProjectPath(project.path);
      if (projectStore.projectPathKey(canonical) === projectStore.projectPathKey(destination)) return project;
      if (inside(destination, canonical) || inside(canonical, destination)) {
        throw new ImportError('project_overlap', 'The chosen destination overlaps a registered project. Reuse that project or choose a separate new location.');
      }
      const origin = await this.deps.origin(project.path);
      if (origin && origin.toLowerCase().replace(/\.git$/, '') === url.toLowerCase().replace(/\.git$/, '')) return project;
    }
    return undefined;
  }

  async preview(agentId: string, input: ImportInput) {
    const url = validateGithubUrl(input.url);
    const requested = input.branch === undefined ? undefined : validateImportBranch(input.branch);
    const placement = await this.placement(input.destination);
    const existing = await this.existingProject(url, placement.destination);
    if (existing) {
      return {
        status: 'existing_project' as const, projectId: existing.id, destination: existing.path,
        message: 'A project already uses this repository or destination. Open/reuse it explicitly; no checkout, registration or agent change was made.',
        agentCreated: false, agentStarted: false,
      };
    }
    const state = await this.deps.store.get();
    const prior = state.receipts.find((r) => !r.retirement && projectStore.projectPathKey(r.plan.destination) === projectStore.projectPathKey(placement.destination));
    if (prior) return { status: 'existing_import' as const, receipt: await this.status(agentId, prior.id) };
    if (await lstatOrMissing(placement.destination)) {
      throw new ImportError('destination_exists', 'The destination already exists, even if it is empty. Nothing was changed. Inspect and explicitly reuse it with add_project, or choose another new destination; imports never overwrite or delete it.');
    }
    const remote = await this.deps.git.remote(url, requested);
    const now = this.deps.now();
    let plan: ImportPlan = {
      ...remote, ...placement, id: randomUUID(), agentId,
      createdAt: now, expiresAt: now + PLAN_TTL_MS, effects: IMPORT_EFFECTS,
    };
    await this.deps.store.update((current) => {
      // A finished receipt keeps its own copy of its plan, so only unused previews and live imports' plans stay.
      current.plans = current.plans.filter((p) => !current.receipts.some((r) => r.plan.id === p.id && !isLiveReceipt(r))
        && (p.expiresAt > now || current.receipts.some((r) => r.plan.id === p.id)));
      const same = current.plans.find((p) => p.agentId === agentId && p.url === plan.url && p.destination === plan.destination
        && p.parentIdentity === plan.parentIdentity && p.branch === plan.branch && p.commit === plan.commit
        && p.defaultBranch === plan.defaultBranch && p.headCommit === plan.headCommit && p.expiresAt > now);
      if (same) { plan = same; return; }
      if (current.plans.length >= IMPORT_HISTORY_MAX) throw new ImportError('history_limit', 'Too many imports are previewed or running at once. Nothing was cloned; wait for running imports to finish or unused previews to expire (10 minutes), then try again.');
      current.plans.push(plan);
      compactRetiredReceipts(current);
    });
    return {
      status: 'ready' as const, plan,
      message: 'Preview only. The import needs exact current human approval in Needs you, including when project.add is set to Allow. No repository files or agents were created.',
      agentCreated: false, agentStarted: false,
    };
  }

  private async validateRemote(plan: ImportPlan, signal?: AbortSignal): Promise<void> {
    const remote = await this.deps.git.remote(plan.url, plan.branch, signal);
    if (remote.url !== plan.url || remote.branch !== plan.branch || remote.commit !== plan.commit
      || remote.defaultBranch !== plan.defaultBranch || remote.headCommit !== plan.headCommit) {
      throw new ImportError('remote_changed', 'Repository access, default branch or selected commit changed after preview. Preview again and obtain fresh human approval.');
    }
  }

  private async validate(plan: ImportPlan): Promise<void> {
    if (this.deps.now() >= plan.expiresAt) throw new ImportError('plan_expired', 'The preview expired. Preview again and obtain fresh approval; nothing was created.');
    if (validateGithubUrl(plan.url) !== plan.url) throw new ImportError('plan_changed', 'Repository identity changed. Preview and approve again.');
    const placement = await this.placement(plan.destination);
    if (placement.destination !== plan.destination || placement.parent !== plan.parent || placement.parentIdentity !== plan.parentIdentity) {
      throw new ImportError('placement_changed', 'The destination parent changed after preview. Preview and approve the new placement before importing.');
    }
    if (await this.existingProject(plan.url, plan.destination)) throw new ImportError('project_changed', 'A matching project appeared after preview. Open/reuse it instead; no import was started.');
    if (await lstatOrMissing(plan.destination)) throw new ImportError('destination_exists', 'The destination appeared after preview. Nothing was overwritten; inspect/reuse it or preview a different new location.');
    await this.validateRemote(plan);
  }

  private async assertPlanCurrent(plan: ImportPlan): Promise<void> {
    const state = await this.deps.store.get();
    const current = state.plans.find((p) => p.id === plan.id && p.agentId === plan.agentId);
    if (!current || JSON.stringify(current) !== JSON.stringify(plan)
      || state.receipts.some((r) => r.plan.id === plan.id && JSON.stringify(r.plan) !== JSON.stringify(plan))) {
      throw new ImportError('plan_changed', 'The immutable main-process plan changed since review. Preview again and obtain new human approval; nothing further was attempted.');
    }
    if (this.deps.now() >= plan.expiresAt) throw new ImportError('plan_expired', 'The reviewed import expired. Inspect any preserved partial state before choosing a new preview.');
  }

  async start(agentId: string, planId: string, destination: string, authorize: ImportAuthorization) {
    if (this.starting) throw new ImportError('import_busy', 'Another import is being validated. Wait for its result; no second checkout was started.');
    this.starting = true;
    try {
      const state = await this.deps.store.get();
      const prior = state.receipts.find((r) => r.plan.id === planId && r.plan.agentId === agentId);
      if (prior) return { status: 'existing_import' as const, receipt: await this.status(agentId, prior.id) };
      const plan = state.plans.find((p) => p.id === planId && p.agentId === agentId);
      if (!plan || plan.destination !== destination) throw new ImportError('plan_mismatch', 'Use your current preview id and its exact canonical destination. Changed inputs require a new preview and human approval.');
      if (this.running.size) throw new ImportError('import_busy', 'One bounded import is already running. Check or cancel it before starting another.');
      await this.validate(plan);
      const decision = await authorize(structuredClone(plan));
      if (decision.kind !== 'approved') return { status: 'approval_required' as const, message: decision.text };
      // Approval never substitutes for current filesystem, access and remote-identity checks.
      await this.validate(plan);
      await this.assertPlanCurrent(plan);
      await decision.assertCurrent();
      const receipt: ImportReceipt = {
        id: randomUUID(), plan, phase: 'reserved', updatedAt: this.deps.now(), cloneCompleted: false,
        agentCreated: false, agentStarted: false,
      };
      const reserved = await this.deps.store.update((current) => {
        if (JSON.stringify(current.plans.find((p) => p.id === plan.id)) !== JSON.stringify(plan)) throw new ImportError('plan_changed', 'The reviewed plan changed before reservation. Preview and approve again.');
        if (current.receipts.some((r) => r.plan.destination === destination)) throw new ImportError('destination_reserved', 'This destination already has an import receipt. Inspect/reuse that import; no duplicate checkout was started.');
        if (current.receipts.filter(isLiveReceipt).length >= IMPORT_HISTORY_MAX) throw new ImportError('history_limit', 'Too many imports are in progress. Existing receipts and checkouts were preserved; no new checkout was started.');
        current.receipts.push(receipt);
        compactRetiredReceipts(current);
      });
      const outcomes = new Map(reserved.receipts.map((r) => [r.id, importOutcome(r)]));
      // Undefined for an import the ledger doesn't know; the registry decides what that means (#4523).
      await this.deps.reserveMembership(destination, receipt.id, agentId, (importId) => outcomes.get(importId));
      const controller = new AbortController();
      this.running.set(receipt.id, { controller, receipt });
      const assertCurrent = async () => { await this.assertPlanCurrent(plan); await decision.assertCurrent(); };
      void this.perform(receipt, controller, assertCurrent).catch(() => {
        // telemetry-exempt: raw diagnostics stay private; status retains an honest terminal outcome.
        receipt.failedAt = receipt.phase;
        receipt.reason = 'operation_failed';
        receipt.phase = receipt.cloneCompleted || receipt.projectId ? 'partial' : 'failed';
        this.terminal.set(receipt.id, structuredClone(receipt));
        appLog('core:project', 'warn', 'Import stopped outside its receipt boundary', { meta: { importId: receipt.id } });
      }).finally(() => {
        if (receipt.reason === 'history_unavailable') this.terminal.set(receipt.id, structuredClone(receipt));
        this.running.delete(receipt.id);
      });
      return { status: 'started' as const, receipt, message: 'Import is running. Read status for bounded progress or cancel this import id. Agent creation and start remain separate approvals.' };
    } finally {
      this.starting = false;
    }
  }

  private async save(receipt: ImportReceipt, phase: ImportReceipt['phase']): Promise<void> {
    receipt.phase = phase;
    receipt.updatedAt = this.deps.now();
    await this.deps.store.update((state) => {
      const index = state.receipts.findIndex((r) => r.id === receipt.id);
      if (index < 0) throw new ImportError('history_corrupt', 'The import receipt disappeared. Files were preserved; inspect before retrying.');
      state.receipts[index] = structuredClone(receipt);
    });
  }

  private verifyParent(plan: ImportPlan): void {
    const parent = fs.realpathSync.native(plan.parent);
    if (parent !== plan.parent || !matchesDirectoryIdentity(fs.statSync(parent, { bigint: true }), plan.parentIdentity)) {
      throw new ImportError('placement_changed', 'The approved parent changed before an import effect. Nothing further was created; inspect the preserved state.');
    }
  }

  private verifyOwnedDirectory(receipt: ImportReceipt): void {
    this.verifyParent(receipt.plan);
    const target = fs.lstatSync(receipt.plan.destination, { bigint: true });
    if (target.isSymbolicLink() || !target.isDirectory() || !matchesDirectoryIdentity(target, receipt.directoryIdentity)) {
      throw new ImportError('owned_directory_changed', 'The import directory or its parent was replaced. No further writes were attempted. Inspect the preserved state before reusing it.');
    }
  }

  private verifyOwned(receipt: ImportReceipt, initialized: boolean, seal?: GitSeal, expectedWrites?: ReadonlySet<string>): void {
    this.verifyOwnedDirectory(receipt);
    const gitPath = path.join(receipt.plan.destination, '.git');
    const gitDir = fs.lstatSync(gitPath, { throwIfNoEntry: false, bigint: true });
    if ((!initialized && gitDir) || (initialized && (!gitDir || !gitDir.isDirectory() || gitDir.isSymbolicLink()))
      || (seal && gitDir && directoryIdentity(gitDir) !== seal.directoryIdentity)) {
      throw new ImportError('owned_directory_changed', 'The import Git directory/configuration was replaced. No further writes were attempted; inspect the preserved state.');
    }
    if (!initialized && fs.readdirSync(receipt.plan.destination).length) {
      throw new ImportError('checkout_changed', 'Content appeared before Git initialization. It was preserved; inspect it before reusing this location.');
    }
    if (seal) {
      const directories = new Set(['info', 'objects', 'objects/info', 'objects/pack', 'refs', 'refs/heads', 'refs/tags', 'logs']);
      for (const reference of [`refs/heads/${receipt.plan.branch}`, `refs/remotes/origin/${receipt.plan.branch}`]) {
        const parts = reference.split('/');
        for (let count = 1; count < parts.length; count++) {
          directories.add(parts.slice(0, count).join('/'));
          directories.add(`logs/${parts.slice(0, count).join('/')}`);
        }
      }
      for (const relative of directories) {
        const stat = fs.lstatSync(path.join(gitPath, relative), { throwIfNoEntry: false, bigint: true });
        const prior = seal.directories.get(relative);
        if ((stat && (!stat.isDirectory() || stat.isSymbolicLink() || (prior && directoryIdentity(stat) !== prior))) || (!stat && prior)) {
          throw new ImportError('owned_directory_changed', 'Import Git control directories were replaced. No further Git command was attempted; inspect the preserved state.');
        }
        if (stat && !prior) seal.directories.set(relative, directoryIdentity(stat));
      }
      for (const relative of ['commondir', 'objects/info/alternates', 'info/grafts', 'refs/replace', 'config.worktree']) {
        if (fs.lstatSync(path.join(gitPath, relative), { throwIfNoEntry: false })) {
          throw new ImportError('checkout_changed', 'Import Git indirection appeared. No further Git command was attempted; inspect the preserved state.');
        }
      }
      const current = inspectConfig(receipt.plan.destination, seal.origin ? receipt.plan.url : undefined);
      if (current.config !== seal.config || current.core !== seal.core) {
        throw new ImportError('checkout_changed', 'Import Git configuration changed. No further Git command or registration was attempted; inspect the preserved state.');
      }
      const files = controlFiles(receipt.plan.destination, receipt.plan.branch);
      for (const file of new Set([...seal.files.keys(), ...files.keys()])) {
        if (seal.files.get(file) !== files.get(file) && !expectedWrites?.has(file)) {
          throw new ImportError('checkout_changed', 'A Git control file changed outside the current owned Git operation. Inspect the preserved state before reusing it.');
        }
      }
      if (expectedWrites) seal.files = files;
    }
  }

  private verifyCheckout(receipt: ImportReceipt, seal: GitSeal): void {
    this.verifyOwned(receipt, true, seal);
    const { destination, branch, commit } = receipt.plan;
    const gitDir = path.join(destination, '.git');
    for (const reference of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
      if (readControlFile(path.join(gitDir, reference), 128).toString('utf8') !== `${commit}\n`) {
        throw new ImportError('checkout_changed', 'The imported branch or commit changed before registration. Inspect the preserved checkout before registering it.');
      }
    }
    if (readControlFile(path.join(gitDir, 'HEAD'), 4096).toString('utf8') !== `ref: refs/heads/${branch}\n`) {
      throw new ImportError('checkout_changed', 'The imported HEAD changed before registration. Inspect the preserved checkout before registering it.');
    }
    const ignore = fs.lstatSync(path.join(destination, '.gitignore'), { throwIfNoEntry: false });
    if (ignore && (!ignore.isFile() || ignore.isSymbolicLink())) throw new ImportError('unsafe_gitignore', 'Checkout finished, but .gitignore is not a regular file. It was not changed; inspect it before explicit local registration.');
    if (ignore && ignore.size > 1024 * 1024) throw new ImportError('gitignore_limit', 'Checkout finished, but .gitignore is too large for bounded registration. Inspect it before explicit local registration.');
  }

  private async perform(receipt: ImportReceipt, controller: AbortController, assertCurrent: () => Promise<void>): Promise<void> {
    const { destination, url, branch, commit } = receipt.plan;
    const signal = controller.signal;
    let initialized = false;
    let seal: GitSeal | undefined;
    const checkpoint = async () => {
      signal.throwIfAborted();
      await assertCurrent();
      signal.throwIfAborted();
      this.verifyOwned(receipt, initialized, seal);
    };
    const run = async (args: string[]) => {
      const result = await this.deps.git.run(args, {
        cwd: destination, signal, assertCurrent,
        beforeSpawn: () => { signal.throwIfAborted(); this.verifyOwned(receipt, initialized, seal); },
        onProgress: (progress) => { receipt.progress = progress; },
      });
      if (args[0] === 'checkout') receipt.cloneCompleted = true;
      signal.throwIfAborted();
      if (seal) {
        let writes: string[] = [];
        if (args[0] === 'remote' && args[1] === 'add') {
          this.verifyOwned(receipt, initialized);
          const configured = inspectConfig(destination, url);
          if (configured.core !== seal.core) throw new ImportError('checkout_changed', 'Git core configuration changed while adding the approved origin. Inspect the preserved state.');
          seal = { ...seal, ...configured, origin: true };
          writes = ['config'];
        } else if (args[0] === 'fetch') {
          writes = ['FETCH_HEAD', 'shallow', `refs/remotes/origin/${branch}`, `logs/refs/remotes/origin/${branch}`];
        } else if (args[0] === 'checkout') {
          writes = ['HEAD', 'index', 'ORIG_HEAD', 'logs/HEAD', `refs/heads/${branch}`, `logs/refs/heads/${branch}`];
        }
        this.verifyOwned(receipt, initialized, seal, new Set(writes));
      }
      return result;
    };
    try {
      signal.throwIfAborted();
      const currentPlacement = await this.placement(destination);
      if (currentPlacement.parentIdentity !== receipt.plan.parentIdentity || currentPlacement.destination !== destination) {
        throw new ImportError('placement_changed', 'The approved parent changed before directory creation. No checkout was started.');
      }
      await this.validateRemote(receipt.plan, signal);
      await assertCurrent();
      signal.throwIfAborted();
      // No await separates the final canonical-parent check and exclusive creation.
      this.verifyParent(receipt.plan);
      fs.mkdirSync(destination);
      receipt.directoryIdentity = directoryIdentity(fs.lstatSync(destination, { bigint: true }));
      await this.save(receipt, 'initializing');
      await checkpoint();
      if ((await fsp.readdir(destination)).length) throw new ImportError('checkout_changed', 'Content appeared in the new import directory before initialization. It was preserved; inspect it before reusing this location.');
      await run(['init', '--quiet', '--template=', '--', '.']);
      initialized = true;
      this.verifyOwned(receipt, initialized);
      seal = {
        directoryIdentity: directoryIdentity(fs.lstatSync(path.join(destination, '.git'), { bigint: true })),
        ...inspectConfig(destination), origin: false, directories: new Map(), files: controlFiles(destination, branch),
      };
      await checkpoint();
      await run(['remote', 'add', '--', 'origin', url]);
      await this.save(receipt, 'fetching');
      await checkpoint();
      await run(['fetch', '--progress', '--no-tags', '--no-recurse-submodules', '--depth=1', '--', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
      await checkpoint();
      const downloaded = (await run(['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`])).trim();
      if (downloaded !== commit) throw new ImportError('remote_changed', 'The branch changed while downloading. Objects were preserved but no checkout or registration was performed; preview again after inspecting the partial import.');
      await this.validateRemote(receipt.plan, signal);
      const rootNames = (await run(['ls-tree', '-z', '--name-only', commit])).split('\0');
      if (rootNames.some(protectedRuntimeName)) {
        throw new ImportError('repository_app_state', 'The repository contains Clubhouse runtime state. Downloaded objects are preserved but were not checked out or registered; inspect and remove repository-provided runtime state before importing.');
      }
      await this.save(receipt, 'checking_out');
      await checkpoint();
      await run(['checkout', '--no-recurse-submodules', '--no-track', '-b', branch, commit, '--']);
      await checkpoint();
      await this.save(receipt, 'cloned');
      // Registration appends to .gitignore. Never follow a user-replaced symlink or special file.
      const ignore = await lstatOrMissing(path.join(destination, '.gitignore'));
      if (ignore && (!ignore.isFile() || ignore.isSymbolicLink())) throw new ImportError('unsafe_gitignore', 'Checkout finished, but .gitignore is not a regular file. It was not changed; inspect it before explicitly registering this checkout.');
      if (ignore && ignore.size > 1024 * 1024) throw new ImportError('gitignore_limit', 'Checkout finished, but .gitignore is too large for bounded registration. It was not changed; inspect it before explicit local registration.');
      const fingerprint = checkoutFingerprint(destination);
      if ((await run(['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'])).trim()) {
        throw new ImportError('checkout_changed', 'Checkout finished, but local files changed before registration. They were preserved; inspect the checkout and explicitly register it with add_project.');
      }
      await this.save(receipt, 'registering');
      await checkpoint();
      await this.validateRemote(receipt.plan, signal);
      await checkpoint();
      const registrationSeal = seal;
      const assertSafe = () => {
        signal.throwIfAborted();
        this.verifyCheckout(receipt, registrationSeal);
        if (checkoutFingerprint(destination) !== fingerprint) {
          throw new ImportError('checkout_changed', 'Checkout content changed across registration checks. Files were preserved; inspect and explicitly register this checkout.');
        }
      };
      assertSafe();
      const result = await this.deps.register(destination, {
        beforeGitignore: async () => { await checkpoint(); assertSafe(); },
        assertSafe,
      });
      receipt.projectId = result.project.id;
      receipt.gitignore = result.gitignore;
      if (signal.aborted) receipt.reason = 'cancelled';
      else if (result.gitignore === 'failed') receipt.reason = 'gitignore_failed';
      if (signal.aborted || result.gitignore === 'failed') receipt.failedAt = 'registering';
      await this.save(receipt, signal.aborted || result.gitignore === 'failed' ? 'partial' : 'completed');
    } catch (error) {
      // telemetry-exempt: raw Git/credential/filesystem errors never leave this boundary.
      receipt.failedAt = receipt.phase;
      receipt.reason = signal.aborted ? 'cancelled' : error instanceof ImportError ? error.reason : 'operation_failed';
      const phase = signal.aborted ? 'cancelled' : receipt.cloneCompleted || receipt.projectId ? 'partial' : 'failed';
      appLog('core:project', 'warn', 'Bounded repository import did not fully complete', { meta: { importId: receipt.id, phase, reason: receipt.reason } });
      try {
        await this.save(receipt, phase);
      } catch {
        // telemetry-exempt: preserve the last durable stage; status reconciles registered projects after restart.
        receipt.reason = 'history_unavailable';
        receipt.phase = phase;
        appLog('core:project', 'warn', 'Import receipt could not be saved; preserved checkout must be inspected', { meta: { importId: receipt.id } });
      }
    }
  }

  async status(agentId: string, importId: string): Promise<ImportStatus> {
    const active = this.running.get(importId);
    let stored = active?.receipt ?? this.terminal.get(importId);
    if (!active) {
      // A committed retirement intent takes precedence even after a postcommit-close error.
      // Status can still report an in-memory terminal failure when history is unavailable.
      const durable = stored
        ? await this.deps.store.get().then(state => state.receipts.find(r => r.id === importId)).catch((): undefined => undefined)
        : (await this.deps.store.get()).receipts.find(r => r.id === importId);
      if (!stored || durable?.retirement) stored = durable;
    }
    if (!stored || stored.plan.agentId !== agentId) throw new ImportError('import_not_found', 'No import with that id belongs to this caller.');
    return this.presentReceipt(stored, active !== undefined);
  }

  /** Formats one already-resolved receipt; performs no history read, so a committed outcome can be presented without a second one. */
  private async presentReceipt(stored: ImportReceipt, active: boolean): Promise<ImportStatus> {
    const receipt = structuredClone(stored);
    if (!active && !receipt.retirement && ACTIVE_PHASES.has(receipt.phase)) {
      receipt.failedAt = receipt.phase;
      receipt.phase = 'interrupted';
      receipt.reason = 'app_interrupted';
      const project = (await this.deps.listProjects()).find((p) => projectStore.projectPathKey(p.path) === projectStore.projectPathKey(receipt.plan.destination));
      if (project && !['reserved', 'initializing'].includes(stored.phase)) {
        receipt.projectId = project.id;
        receipt.reason = 'registration_receipt_interrupted';
        receipt.phase = 'partial';
      }
    }
    const unfinished = receipt.reason && receipt.reason !== 'git_failed'
      ? `Import stopped at ${receipt.failedAt ?? receipt.phase} (${receipt.reason}). No unfinished operation was silently retried.`
      : undefined;
    return {
      ...receipt,
      ...(receipt.agentCreation && { agentRecovery: receipt.agentCreation.receiptSaved === false
        ? `Agent ${receipt.agentCreation.agentId} was created, but its separate receipt save failed. Its durable association is retained. Reuse it; retry only receipt reconciliation, never creation or connection restoration.`
        : receipt.agentCreation.phase === 'completed'
        ? 'Reuse the existing agent id. Connections remain user-owned; creation retry never restores one. Starting is a separate requested and authorized wake, whose actual result comes from wake_agent/get_status.'
        : 'Agent creation was reserved or failed. Inspect the project agents and preserved worktree/branch. Do not repeat creation, reset or delete user-modified files as recovery; any additional agent is an explicit user operation.' }),
      ...(unfinished && { message: unfinished }),
      ...(receipt.reason === 'history_unavailable' && {
        message: 'The import receipt could not be saved at the reported stage. Completed files and project registration are preserved. Inspect and reuse them; no unfinished step was silently retried.',
      }),
      ...(receipt.reason === 'git_failed' && {
        message: 'Restore existing authorized GitHub/Git credential-helper access outside agent messages and check connectivity/repository access. Never send tokens or passwords here.',
      }),
      recovery: receipt.retirement
        ? receipt.retirement.phase === 'pending'
          ? 'Retirement is pending reconciliation. Provenance may still be reserved. Review this exact retirement again; original history is retained and no operation is replayed.'
          : 'Import claim retired. Original history is retained. Registration/reuse, agent creation, connection and wake each remain separate explicit operations.'
        : receipt.phase === 'completed'
        ? 'Open/reuse projectId. If requested, choose a managed-agent template/settings and obtain separate creation approval; wake it only under a separately approved start.'
        : active && ACTIVE_PHASES.has(receipt.phase)
          ? 'Read status or cancel only this import id. Cancellation preserves everything already created.'
          : receipt.projectId
            ? 'The project is registered: reuse projectId, do not clone again. Inspect the reported unfinished step. No agent was created or started.'
            : receipt.cloneCompleted
              ? 'The checkout is preserved. Inspect it, then explicitly register the same destination with add_project. Do not clone again, reset or delete it.'
              : 'Any partially created directory is preserved. Inspect it before explicitly reusing/registering it, or preview a different new destination. Never overwrite/delete it as incidental recovery.',
    };
  }

  async cancel(agentId: string, importId: string, destination: string) {
    const receipt = await this.status(agentId, importId);
    if (receipt.plan.destination !== destination) throw new ImportError('plan_mismatch', 'Cancellation must name the exact destination of your own import receipt.');
    const active = this.running.get(importId);
    if (!active || !ACTIVE_PHASES.has(active.receipt.phase)) return { status: 'not_running' as const, receipt };
    active.controller.abort();
    return { status: 'cancellation_requested' as const, receipt, message: 'Cancellation targets only this import\'s tracked Git child. Read status for the final outcome; files and completed project registration are preserved.' };
  }

  async listForUser(): Promise<ImportStatus[]> {
    const state = await this.deps.store.get();
    return Promise.all(state.receipts.map((receipt) => this.status(receipt.plan.agentId, receipt.id)));
  }

  async cancelForUser(importId: string, destination: string) {
    const receipt = (await this.deps.store.get()).receipts.find((r) => r.id === importId);
    if (!receipt) throw new ImportError('import_not_found', 'The import receipt is no longer available. Inspect the preserved destination before trying again.');
    return this.cancel(receipt.plan.agentId, importId, destination);
  }

  private retirementDirectoryStat(receipt: ImportReceipt): fs.BigIntStats | undefined {
    this.verifyParent(receipt.plan);
    const stat = fs.lstatSync(receipt.plan.destination, { throwIfNoEntry: false, bigint: true });
    if (!stat) return undefined;
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(receipt.plan.destination) !== receipt.plan.destination) {
      throw new ImportError('retirement_unsafe', 'The destination identity cannot be reviewed safely. No files or provenance were changed.');
    }
    return stat;
  }

  private async retirementReceipt(agentId: string, importId: string, destination: string): Promise<ImportReceipt> {
    if (this.running.has(importId) || this.creatingAgents.has(importId)) throw new ImportError('import_busy', 'Wait until this import and its agent work have fully stopped.');
    const receipt = (await this.deps.store.get()).receipts.find((r) => r.id === importId && r.plan.agentId === agentId);
    if (!receipt || receipt.plan.destination !== destination) throw new ImportError('plan_mismatch', 'Retirement requires the exact caller, import id and canonical destination.');
    const observed = this.terminal.get(importId) ?? receipt;
    if (!retirementEligible(receipt) || !retirementEligible(observed)) throw new ImportError('retirement_ineligible', 'Only a stopped pre-clone attempt without any project or agent outcome can be retired. Existing import outcomes were preserved.');
    return receipt;
  }

  /** User-only two-step review. Tokens never represent import, creation, connection or wake approval. */
  async reviewRetirementForUser(agentId: string, importId: string, destination: string): Promise<ImportRetirementReview> {
    if (this.starting) throw new ImportError('import_busy', 'Wait for the current import validation to finish.');
    const receipt = await this.retirementReceipt(agentId, importId, destination);
    const registry = await projectStore.reviewRepositoryImportRetirement({ importId, agentId, destination });
    const stat = this.retirementDirectoryStat(receipt);
    const identity = stat && directoryIdentity(stat);
    if (registry.project && !stat) throw new ImportError('retirement_unsafe', 'The registered independent project is missing. Inspect it before retiring provenance.');
    const recordedIdentity = (this.terminal.get(importId) ?? receipt).directoryIdentity;
    if (!receipt.retirement && stat && recordedIdentity !== undefined) {
      const match = compareDirectoryIdentity(stat, recordedIdentity);
      if (!match.valid || match.matches) {
        appLog('core:project', 'warn', 'Import retirement refused: destination matches recorded directory identity', {
          meta: {
            markerPresent: match.markerPresent,
            exactEqual: match.exactEqual,
            numberEqual: match.numberEqual,
          },
        });
        throw new ImportError('retirement_ineligible', 'This is still the import-created directory. Retirement cannot adopt it as an independently acquired project.');
      }
    }
    if (registry.membership.retiredBy && registry.membership.retiredBy !== receipt.retirement?.id) throw new ImportError('retirement_changed', 'The retirement journal and provenance do not match.');
    const observed = this.terminal.get(importId) ?? receipt;
    const review: ImportRetirementReview = receipt.retirement
      ? { id: receipt.retirement.id, importId, agentId, destination, directoryIdentity: receipt.retirement.directoryIdentity,
        project: receipt.retirement.project, outcome: receipt.retirement.outcome }
      : { id: randomUUID(), importId, agentId, destination, directoryIdentity: identity, project: registry.project,
        outcome: { phase: ACTIVE_PHASES.has(observed.phase) ? 'interrupted' : observed.phase,
          reason: ACTIVE_PHASES.has(observed.phase) ? 'app_interrupted' : observed.reason,
          failedAt: ACTIVE_PHASES.has(observed.phase) ? observed.phase : observed.failedAt } };
    if (this.retirementReviews.size >= IMPORT_HISTORY_MAX) this.retirementReviews.delete(this.retirementReviews.keys().next().value!);
    this.retirementReviews.set(review.id, { review: structuredClone(review), receipt: JSON.stringify(receipt), expiresAt: this.deps.now() + PLAN_TTL_MS });
    return review;
  }

  async retireForUser(
    reviewId: string,
    hooks?: { precondition?: () => void; onCommitted?: () => void },
  ): Promise<ImportStatus> {
    if (this.starting) throw new ImportError('import_busy', 'Wait for the current import validation to finish.');
    this.starting = true;
    let committed = false;
    try {
      hooks?.precondition?.();
      const approved = this.retirementReviews.get(reviewId);
      if (!approved || approved.expiresAt <= this.deps.now()) throw new ImportError('retirement_review_required', 'Review this exact retirement in Repository imports again.');
      const { review } = approved;
      const receipt = await this.retirementReceipt(review.agentId, review.importId, review.destination);
      hooks?.precondition?.();
      if (JSON.stringify(receipt) !== approved.receipt) throw new ImportError('retirement_changed', 'Import history changed since review. Review the exact outcome again.');
      const assertCurrent = () => {
        if (!committed) hooks?.precondition?.();
        const current = this.retirementDirectoryStat(receipt);
        const same = review.directoryIdentity === undefined
          ? current === undefined
          : current !== undefined && matchesDirectoryIdentity(current, review.directoryIdentity);
        if (!same) throw new ImportError('retirement_changed', 'The reviewed destination identity changed. No project was adopted.');
      };
      const storeHooks = hooks
        ? {
            precondition: () => { if (!committed) hooks.precondition?.(); },
            onCommitted: () => { committed = true; hooks.onCommitted?.(); },
          }
        : undefined;
      const retirement: ImportRetirement = receipt.retirement ?? { ...review, reviewedAt: this.deps.now(), phase: 'pending' };
      await projectStore.retireRepositoryImport(review, async () => {
        const update = (state: import('./types').ImportState) => {
          const current = state.receipts.find((r) => r.id === receipt.id);
          if (!current || JSON.stringify(current) !== approved.receipt) throw new ImportError('retirement_changed', 'History changed before the retirement journal committed.');
          current.retirement = retirement;
        };
        const committedState = storeHooks
          ? await this.deps.store.update(update, storeHooks)
          : await this.deps.store.update(update);
        this.terminal.delete(receipt.id);
        return this.deps.store.retirementCommitWitness(committedState);
      }, assertCurrent);
      const finalize = (state: import('./types').ImportState) => {
        const current = state.receipts.find((r) => r.id === receipt.id);
        if (!current?.retirement || current.retirement.id !== review.id) throw new ImportError('retirement_changed', 'The durable retirement journal is unavailable.');
        current.retirement.phase = 'completed';
      };
      const finalState = storeHooks && !committed
        ? await this.deps.store.update(finalize, storeHooks)
        : await this.deps.store.update(finalize);
      this.terminal.delete(receipt.id);
      this.retirementReviews.delete(reviewId);
      // The retirement is durably complete. Present the committed receipt itself: a fresh history
      // read here could fail and turn a finished retirement into a reported failure (#5878).
      const finalized = finalState.receipts.find((r) => r.id === receipt.id);
      if (!finalized) throw new ImportError('retirement_changed', 'The durable retirement journal is unavailable.');
      return await this.presentReceipt(finalized, false);
    } catch (error) {
      // telemetry-exempt: registry/filesystem details stay private; the durable journal guides reconciliation.
      if (error instanceof ImportError) throw error;
      throw new ImportError('retirement_unavailable', 'Retirement could not complete safely. Review this exact recorded outcome again to reconcile; no checkout operation was replayed.');
    } finally { this.starting = false; }
  }

  /** The builder uses a real registered project, not a model-provided project id or path. */
  async importForProject(agentId: string, project: Project): Promise<string | undefined> {
    const membership = await projectStore.projectImportMembership(project);
    if (membership === 'ordinary') return undefined;
    if (membership) {
      if (membership.agentId !== agentId) throw new ImportError('import_owner_changed', 'This registered project belongs to another caller’s import workflow. Ask the user to inspect its existing outcomes.');
      const receipt = (await this.deps.store.get()).receipts.find((r) => r.id === membership.importId && r.plan.agentId === agentId
        && projectStore.projectPathKey(r.plan.destination) === projectStore.projectPathKey(membership.destination));
      if (!receipt) throw new ImportError('import_not_found', 'Registered import membership has no readable matching receipt. Inspect app storage; ordinary creation cannot bypass its import review.');
      return receipt.id;
    }
    const receipt = (await this.deps.store.get()).receipts.find((r) => !r.retirement && (r.projectId === project.id
      || projectStore.projectPathKey(r.plan.destination) === projectStore.projectPathKey(project.path)));
    if (!receipt) return undefined;
    if (receipt.plan.agentId !== agentId) throw new ImportError('import_owner_changed', 'This project belongs to another caller’s import workflow. Ask the user to inspect/reuse its existing project and agent outcomes.');
    return receipt.id;
  }

  async projectForAgent(agentId: string, importId: string): Promise<Project> {
    const receipt = await this.status(agentId, importId);
    if (receipt.retirement) throw new ImportError('import_retired', 'This import claim was retired. Its original approval cannot authorize project or agent operations. Explicitly reuse the independent project without this import id.');
    if (!receipt.projectId || ACTIVE_PHASES.has(receipt.phase)) {
      throw new ImportError('project_not_registered', 'Import registration has not completed. Read its status; agent creation and start are separate and have not happened.');
    }
    const project = (await this.deps.listProjects()).find((p) => p.id === receipt.projectId);
    if (!project || projectStore.projectPathKey(await projectStore.canonicalProjectPath(project.path))
      !== projectStore.projectPathKey(receipt.plan.destination)) {
      throw new ImportError('project_changed', 'The registered import project changed or was removed. Reuse/inspect it explicitly; no agent was created.');
    }
    this.verifyAgentFilesystem(receipt, project);
    return project;
  }

  async agentFilesystemGuard(agentId: string, importId: string): Promise<(recordsOnly?: boolean) => void> {
    const receipt = await this.status(agentId, importId);
    const project = await this.projectForAgent(agentId, importId);
    const directories = new Map<string, string>();
    return (recordsOnly = false) => {
      this.verifyAgentFilesystem(receipt, project, recordsOnly);
      for (const relative of recordsOnly ? ['.clubhouse'] : ['.clubhouse', '.clubhouse/agents']) {
        const stat = fs.lstatSync(path.join(project.path, relative), { throwIfNoEntry: false, bigint: true });
        const identity = stat && directoryIdentity(stat);
        const previous = directories.get(relative);
        if (previous && identity !== previous) throw new ImportError('agent_directory_changed', 'Owned Clubhouse agent storage was replaced. No further writes were attempted; inspect the preserved state.');
        if (identity) directories.set(relative, identity);
      }
    };
  }

  private verifyAgentFilesystem(receipt: ImportReceipt, project: Project, recordsOnly = false): void {
    this.verifyParent(receipt.plan);
    if (recordsOnly) this.verifyOwnedDirectory(receipt);
    else this.verifyOwned(receipt, true);
    if (!recordsOnly) inspectConfig(receipt.plan.destination, receipt.plan.url);
    for (const directory of recordsOnly ? ['.clubhouse'] : ['.clubhouse', '.clubhouse/agents']) {
      const stat = fs.lstatSync(path.join(project.path, directory), { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new ImportError('agent_directory_changed', 'Clubhouse agent storage is not an ordinary directory. Existing content was preserved; inspect it before creating an agent.');
    }
    const config = fs.lstatSync(path.join(project.path, '.clubhouse', 'agents.json'), { throwIfNoEntry: false });
    if (config && (!config.isFile() || config.isSymbolicLink() || config.nlink !== 1)) {
      throw new ImportError('agent_config_changed', 'The imported agent record is not a singly linked regular file. Existing content was preserved; inspect it before continuing.');
    }
    if (recordsOnly) return;
    const ignore = fs.lstatSync(path.join(project.path, '.gitignore'), { throwIfNoEntry: false });
    if (ignore && (!ignore.isFile() || ignore.isSymbolicLink() || ignore.nlink !== 1 || ignore.size > 1024 * 1024)) {
      throw new ImportError('unsafe_gitignore', 'The imported .gitignore cannot be safely inspected for agent creation. It was preserved; inspect it before continuing.');
    }
  }

  /** Keep the existing builder's Git commands under the importer's native pin and inert configuration. */
  async runAgentGit(agentId: string, importId: string, args: string[], cwd: string, signal: AbortSignal | undefined, assertCurrent: () => Promise<void>): Promise<string> {
    const project = await this.projectForAgent(agentId, importId);
    const receipt = await this.status(agentId, importId);
    if (cwd !== project.path) throw new ImportError('agent_git_scope', 'Imported-agent Git is confined to the registered project. No command was started.');
    const config = inspectConfig(project.path, receipt.plan.url).config;
    return this.deps.git.run(args, {
      cwd, signal, assertCurrent,
      beforeSpawn: () => {
        signal?.throwIfAborted();
        this.verifyOwned(receipt, true);
        if (inspectConfig(project.path, receipt.plan.url).config !== config) throw new ImportError('checkout_changed', 'Imported Git configuration changed before agent creation. Inspect it before proceeding.');
      },
    });
  }

  async agentCreationFor(agentId: string, importId: string, key: string, listAgents: (projectPath: string) => Promise<DurableAgentConfig[]>): Promise<DurableAgentConfig | undefined> {
    const project = await this.projectForAgent(agentId, importId);
    const creation = (await this.status(agentId, importId)).agentCreation;
    if (!creation) return undefined;
    if (creation.key !== key) throw new ImportError('agent_choice_changed', 'This import already has an agent creation outcome with different choices. Inspect/reuse it; another agent requires a separate explicit request.');
    const existing = (await listAgents(project.path)).find((a) => a.id === creation.agentId
      || a.creation?.requestId === creation.requestId
      || (a.repositoryImportCreation?.importId === importId && a.repositoryImportCreation.requestId === creation.requestId
        && a.repositoryImportCreation.key === key));
    const association = existing?.repositoryImportCreation;
    if (existing && !existing.creation && association?.importId === importId && association.requestId === creation.requestId
      && association.key === key && association.state === 'completed') {
      if (creation.phase !== 'completed' || creation.receiptSaved === false) {
        try {
          await this.saveAgentLink(agentId, importId, key, creation.requestId, existing.id);
          this.terminal.delete(importId);
        } catch {
          throw new ImportAgentReceiptError(importId, project.id, existing);
        }
      }
      return existing;
    }
    if (creation.phase === 'completed' && creation.receiptSaved === undefined && existing && !existing.creation && existing.id === creation.agentId) return existing;
    throw new ImportError('agent_creation_interrupted', 'This creation was reserved, interrupted, failed or its agent was removed. Nothing was recreated. Inspect the project agents and preserved worktree; reuse any existing agent. Request another agent only explicitly.');
  }

  private async saveAgentLink(agentId: string, importId: string, key: string, requestId: string, createdAgentId: string): Promise<void> {
    await this.deps.store.update((state) => {
      const receipt = state.receipts.find((r) => r.id === importId && r.plan.agentId === agentId);
      if (!receipt?.agentCreation || receipt.agentCreation.requestId !== requestId || receipt.agentCreation.key !== key) {
        throw new ImportError('history_corrupt', 'Agent creation finished but its receipt changed. Inspect the existing project agent; do not recreate it.');
      }
      receipt.agentCreation = { key, requestId, phase: 'completed', agentId: createdAgentId };
    });
  }

  /** Persistent link to the existing managed builder. An interrupted/failed creation is never replayed. */
  async createAgentOnce(
    agentId: string, importId: string, key: string,
    listAgents: (projectPath: string) => Promise<DurableAgentConfig[]>,
    create: (project: Project, creationRequestId: string) => Promise<DurableAgentConfig>,
  ): Promise<DurableAgentConfig> {
    const project = await this.projectForAgent(agentId, importId);
    const pending = this.creatingAgents.get(importId);
    if (pending) {
      if (pending.key !== key) throw new ImportError('agent_choice_changed', 'This import already has a different agent creation request. Inspect/reuse it; nothing was duplicated.');
      return pending.operation;
    }
    const run = async () => {
      const creation = (await this.deps.store.get()).receipts.find((r) => r.id === importId)?.agentCreation;
      if (creation) {
        const existing = await this.agentCreationFor(agentId, importId, key, listAgents);
        if (existing) return existing;
        throw new ImportError('agent_creation_interrupted', 'This creation was reserved, interrupted, failed or its agent was removed. Nothing was recreated. Inspect the project agents and preserved worktree; reuse any existing agent. Request a different additional agent only explicitly.');
      }
      const requestId = randomUUID();
      let reserved: ImportReceipt | undefined;
      await this.deps.store.update((state) => {
        const receipt = state.receipts.find((r) => r.id === importId && r.plan.agentId === agentId);
        if (!receipt || receipt.agentCreation) throw new ImportError('agent_creation_reserved', 'Agent creation already has a receipt. Inspect it instead of repeating creation.');
        receipt.agentCreation = { key, requestId, phase: 'reserved' };
        reserved = structuredClone(receipt);
      });
      this.terminal.delete(importId);
      let config: DurableAgentConfig | undefined;
      try {
        config = await create(project, requestId);
        await this.saveAgentLink(agentId, importId, key, requestId, config.id);
        return config;
      } catch (error) {
        if (config && reserved) {
          const completed = { key, requestId, phase: 'completed' as const, agentId: config.id, receiptSaved: false as const };
          this.terminal.set(importId, { ...reserved, agentCreation: completed });
          try {
            await this.deps.store.update((state) => {
              const receipt = state.receipts.find((r) => r.id === importId && r.plan.agentId === agentId);
              if (!receipt?.agentCreation || receipt.agentCreation.requestId !== requestId || receipt.agentCreation.key !== key) {
                throw new ImportError('history_corrupt', 'The existing agent link changed; no receipt was replaced.');
              }
              receipt.agentCreation = completed;
            });
          } catch {
            // telemetry-exempt: known creation/id stays visible; raw receipt diagnostics remain private.
            appLog('core:project', 'warn', 'Created imported agent retained its durable operation association; receipt reconciliation is required', { meta: { importId, agentId: config.id } });
          }
          throw new ImportAgentReceiptError(importId, project.id, config);
        }
        // telemetry-exempt: the reserved receipt remains a no-replay barrier if its final write fails.
        try {
          await this.deps.store.update((state) => {
            const receipt = state.receipts.find((r) => r.id === importId);
            if (receipt?.agentCreation?.requestId === requestId) receipt.agentCreation.phase = 'failed';
          });
        } catch {
          // telemetry-exempt: sanitized warning below; the reserved receipt still prevents replay.
          appLog('core:project', 'warn', 'Imported agent creation receipt could not be completed; no replay is allowed', { meta: { importId } });
        }
        if (error instanceof ImportError) throw error;
        throw new ImportError('agent_creation_failed', 'Project import succeeded, but managed-agent creation did not finish. Inspect its agent/worktree state before recovery. No import or creation is silently retried; nothing was started.');
      }
    };
    const operation = run();
    this.creatingAgents.set(importId, { key, operation });
    try { return await operation; } finally { this.creatingAgents.delete(importId); }
  }
}

export const projectImportService = new ProjectImportService();
