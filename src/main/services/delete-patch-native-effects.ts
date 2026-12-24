/** The git writes of a delete that saves a patch first: the caller's last checks run right before each one. */
import { execFile } from 'node:child_process';
import * as os from 'node:os';
import { cleanInheritedEnv, cleanSpawnEnv } from '../util/shell';
import { stepUnderFlow } from '../telemetry/workspace';
import { noteDeleteReviewEffect } from './delete-review-guard';

export function removePatchWorktree(target: Readonly<{ projectPath: string; path: string }>, beforeEffect: () => void): Promise<void> {
  return stepUnderFlow('clubhouse.git.worktree_remove', () => runPatchGit(target.projectPath, ['worktree', 'remove', '--force', '--', target.path], beforeEffect));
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
