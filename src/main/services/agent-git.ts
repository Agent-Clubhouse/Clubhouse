/** How agents' records and folders reach Git and disk: only while whoever asked may still change them. */
import { assertRemoteManagementAuthority } from './remote-management-authority';
import { assertHandoffControlAuthority } from './handoff-control-authority';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { DurableAgentConfig } from '../../shared/types';
import { projectGitEnv } from './project-git-env';
import { findGitCommonDir, probeGitRepo } from './git-repo';
import { orIfMissing } from '../util/missing-file';
import { appLog } from './log-service';
import { AsyncLocalStorage } from 'node:async_hooks';

interface DurableCreationGit {
  active?: boolean;
  assertCurrent(): Promise<void>;
  assertConsent(): void;
  assertFilesystem(recordsOnly?: boolean): void;
  operation: NonNullable<DurableAgentConfig['repositoryImportCreation']>;
  run(args: string[], cwd: string, signal?: AbortSignal): Promise<string>;
  preserveOnFailure: true;
}

const creationGit = new AsyncLocalStorage<DurableCreationGit>();

export function currentCreationGit(): DurableCreationGit | undefined {
  const scope = creationGit.getStore();
  return scope?.active === false ? undefined : scope;
}

/** Main-private import composition: reuse creation, without admitting repository hooks/filters or PATH executables. */
export async function withDurableCreationGit<T>(git: DurableCreationGit, operation: () => Promise<T>): Promise<T> {
  const scope = { ...git, active: true };
  try { return await creationGit.run(scope, operation); }
  finally { scope.active = false; }
}

export function durableCreationPrecondition(): { prepare(): Promise<void>; check(): void } | undefined {
  const scope = currentCreationGit();
  return scope && {
    prepare: () => scope.assertCurrent(),
    check: () => { scope.assertConsent(); scope.assertFilesystem(); },
  };
}

export function ensureCreationDirectory(dir: string): Promise<void> {
  assertAgentMutationAuthority();
  const scope = currentCreationGit();
  if (!scope) return ensureDir(dir);
  scope.assertConsent();
  scope.assertFilesystem();
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) fs.mkdirSync(dir);
  else if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Imported agent storage changed; existing content was preserved.');
  scope.assertFilesystem();
  return Promise.resolve();
}

async function hasRepositoryMarker(projectPath: string): Promise<boolean> {
  // Git discovers both .git directories and gitfiles in ancestors. A broken
  // marker is evidence that this is not a safe plain-folder fallback.
  let dir = await fsp.realpath(projectPath);
  for (;;) {
    if (await orIfMissing(fsp.lstat(path.join(dir, '.git')), null)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

interface GitProbeMessages {
  refusalPrefix: string;
  logMessage: string;
}

const CREATION_PROBE_MESSAGES: GitProbeMessages = {
  refusalPrefix: 'Could not create the agent worktree.',
  logMessage: 'Git worktree probe failed during agent creation',
};

const REPOSITORY_PROBE_MESSAGES: GitProbeMessages = {
  refusalPrefix: 'Could not verify the project with Git.',
  logMessage: 'Git repository probe failed',
};

async function probeInsideGitRepo(
  projectPath: string,
  expectGit: boolean,
  signal: AbortSignal | undefined,
  messages: GitProbeMessages,
): Promise<boolean> {
  const git = currentCreationGit();
  if (!git) {
    let known = expectGit;
    const marker = async () => {
      try {
        known = await hasRepositoryMarker(projectPath) || known;
        return true;
      } catch {
        // telemetry-exempt: marker read failure falls through to the Git probe, which diagnoses and reports the real cause
        // The probe still gets a chance to diagnose a missing cwd or Git failure.
        return false;
      }
    };
    let readable = await marker();
    let reason = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const probe = await probeGitRepo(projectPath, false, true);
      if ('inside' in probe && probe.inside) return true;
      if ('error' in probe) {
        reason = probe.detail?.startsWith('Git could not start')
          ? (readable ? 'The project folder is present, but Git could not be started. Check the Git installation.'
            : 'The project folder is missing or unreadable, and Git could not start there.')
          : probe.detail ?? `Git could not check the project (${probe.error.errorType.replace(/_/g, ' ')}${probe.error.exitCode === undefined ? '' : `, exit ${probe.error.exitCode}`}).`;
      } else if (probe.outsideWorktree) {
        known = true;
        reason = 'Git found a repository but the project is outside its worktree. Check for a bare repository or a changed core.bare setting.';
      } else if (await marker() && !known) {
        return false;
      } else {
        reason = 'Git could not find the expected checkout. Check that the project and its Git metadata are still available.';
      }
      appLog('core:agent-config', 'warn', messages.logMessage, { meta: { attempt: attempt + 1, reason, ...('error' in probe && { failure: probe.error }) } });
      if (attempt === 0) readable = await marker();
    }
    throw new Error(`${messages.refusalPrefix} ${reason} Restore the checkout or Git access, then try again.`);
  }
  if ((await git.run(['rev-parse', '--is-inside-work-tree'], projectPath)).trim() !== 'true') {
    throw new Error('The imported project is no longer a verified Git checkout. No plain-folder fallback is permitted.');
  }
  return true;
}

export async function creationInsideGitRepo(projectPath: string, expectGit = false, signal?: AbortSignal): Promise<boolean> {
  return probeInsideGitRepo(projectPath, expectGit, signal, CREATION_PROBE_MESSAGES);
}

/**
 * The shared Git folder of the project in `dir`, or null only when it really is outside Git.
 * `findGitCommonDir` also answers null when Git could not run, so a null is checked with the
 * retry-once repository probe, which logs and throws on failure (#6810).
 */
export async function gitCommonDirOrNone(dir: string): Promise<string | null> {
  const common = await findGitCommonDir(dir);
  if (common) return common;
  if (!await probeInsideGitRepo(dir, false, undefined, REPOSITORY_PROBE_MESSAGES)) return null;
  const again = await findGitCommonDir(dir);
  if (!again) throw new Error('Git could not report where the repository is. Restore the checkout or Git access, then try again.');
  return again;
}

/**
 * Non-blocking git command execution. Prevents UI freezes in large repos.
 * Always an argument list, never a shell string: names that reach git here
 * can come from another agent (#2221). `env` adds to the environment.
 */
export function execGitFileAsync(
  args: string[], cwd: string, maxBuffer?: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv,
): Promise<string> {
  assertAgentMutationAuthority();
  const git = currentCreationGit();
  if (git) return git.run(args, cwd, signal);
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: { ...projectGitEnv(), ...env, LC_ALL: 'C', LANGUAGE: 'C', GIT_TERMINAL_PROMPT: '0' },
        encoding: 'utf-8',
        maxBuffer,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }));
        else resolve(stdout);
      },
    );
  });
}

async function ensureDir(dir: string): Promise<void> {
  assertAgentMutationAuthority();
  await fsp.mkdir(dir, { recursive: true });
}

export function assertAgentMutationAuthority(): void {
  assertHandoffControlAuthority();
  assertRemoteManagementAuthority();
}

/**
 * Whether deleting this agent may delete its branch: only a branch Clubhouse
 * created. Records from before #2226 have no `branchOwned`; their branch counts
 * as owned only when it is the default `<folder>/standby`.
 */
export function ownsAgentBranch(agent: Pick<DurableAgentConfig, 'branch' | 'branchOwned' | 'worktreePath'>): boolean {
  if (!agent.branch) return false;
  if (agent.branchOwned !== undefined) return agent.branchOwned;
  return !!agent.worktreePath && agent.branch === `${path.basename(agent.worktreePath)}/standby`;
}
