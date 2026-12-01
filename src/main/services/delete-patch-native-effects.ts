/** Opt-in native adapter; final original-target checks run at the actual effect call. */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { cleanInheritedEnv, cleanSpawnEnv } from '../util/shell';
import { stepUnderFlow } from '../telemetry/workspace';
import { assertDeleteReview, noteDeleteReviewEffect } from './delete-review-guard';
import type { PatchRemovalEffects } from './delete-patch-removal';

export function patchRemovalEffects(hasGit: boolean): PatchRemovalEffects {
  return {
    exists: async target => {
      try { await fs.lstat(target.path); return true; }
      catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false; throw error; }
    },
    ...(hasGit && { gitRemove: (target, beforeEffect) => stepUnderFlow('clubhouse.git.worktree_remove', () => runPatchGit(target.projectPath, ['worktree', 'remove', '--force', '--', target.path], beforeEffect)) }),
    removeFolder: async (target, beforeEffect) => {
      await assertDeleteReview(target.projectPath, target.agentId);
      noteDeleteReviewEffect();
      beforeEffect();
      await fs.rm(target.path, { recursive: true, force: true });
    },
  };
}

/** Used only by the opt-in local #2226 branch disposition, after its recorded-tip check. */
export function runPatchBranchDeletion(projectPath: string, args: string[], beforeEffect: () => void): Promise<void> {
  return runPatchGit(projectPath, args, beforeEffect);
}
function runPatchGit(projectPath: string, operation: string[], beforeEffect: () => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const env = cleanInheritedEnv({ ...process.env });
    for (const name of Object.keys(env)) if (/^(GIT_|DYLD_|LD_)/i.test(name) || /^(SSH_ASKPASS|SSH_AUTH_SOCK|ASKPASS)$/i.test(name)) delete env[name];
    Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_PROTOCOL_FROM_USER: '0' });
    const options = { cwd: projectPath, env: cleanSpawnEnv(env), timeout: 10000, maxBuffer: 65536, windowsHide: true };
    const args = ['--no-pager', '--no-lazy-fetch', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`,
      '-c', 'credential.helper=', '-c', 'protocol.allow=never', ...operation];
    noteDeleteReviewEffect(); beforeEffect();
    execFile('git', args, options, error => error ? reject(error) : resolve());
  });
}
