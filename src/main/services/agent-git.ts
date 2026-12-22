/** How agents' records and folders reach Git and disk: only while whoever asked may still change them. */
import { assertRemoteManagementAuthority } from './remote-management-authority';
import { assertHandoffControlAuthority } from './handoff-control-authority';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { DurableAgentConfig } from '../../shared/types';
import { isInsideGitRepo } from './git-service';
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

export async function creationInsideGitRepo(projectPath: string): Promise<boolean> {
  const git = currentCreationGit();
  if (!git) return isInsideGitRepo(projectPath);
  if ((await git.run(['rev-parse', '--is-inside-work-tree'], projectPath)).trim() !== 'true') {
    throw new Error('The imported project is no longer a verified Git checkout. No plain-folder fallback is permitted.');
  }
  return true;
}

/**
 * Non-blocking git command execution. Prevents UI freezes in large repos.
 * Always an argument list, never a shell string: names that reach git here
 * can come from another agent (#2221).
 */
export function execGitFileAsync(args: string[], cwd: string, maxBuffer?: number, signal?: AbortSignal): Promise<string> {
  assertAgentMutationAuthority();
  const git = currentCreationGit();
  if (git) return git.run(args, cwd, signal);
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf-8', maxBuffer, ...(signal ? { signal } : {}) }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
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
