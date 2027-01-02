/** Running git: reads that are asked for twice at once share one run, and a change drops what was read before it. */
import { execFile as nodeExecFile } from 'child_process';
import type { BranchChanges } from '../../shared/git-branch';
import { ATTR, type GitOp, type SpanName } from '../../shared/telemetry/attributes';
import { GitOpResult } from '../../shared/types';
import { isTelemetryActive, tel } from '../telemetry/facade';
import { classifyGitFailure, type GitFailure } from '../telemetry/workspace';
import { onAppEvent } from './app-event-bus';
import { onWatchedFileChange } from './file-watch-service';
import { MAX_SESSION_CONFIG_BYTES } from './clubhouse-session-config';
import { appLog } from './log-service';

// Local read handlers opt in to one running query plus one shared follow-up.
// A later caller never takes a snapshot started before it arrived. Settled
// output is never retained; parsing (including porcelain/CRLF) stays unchanged.
interface GitQueryEntry {
  promise: Promise<string>;
  queued?: Promise<string>;
}
const gitQueries = new Map<string, GitQueryEntry>();
export const branchInFlight = new Map<string, Promise<BranchChanges>>();
let gitMutations = 0;

/** Fence running/queued lookups so later calls cannot join pre-change work. */
export function invalidateGitQueryCache(): void {
  gitQueries.clear();
  branchInFlight.clear();
}

onWatchedFileChange(invalidateGitQueryCache);
onAppEvent(event => {
  if (event.type === 'git.commit' || event.type === 'git.branch_switched' || event.type === 'git.remote_updated') {
    // Shared refs can affect other worktrees and cwd aliases as well.
    invalidateGitQueryCache();
  }
});

function isReadOnlyGitQuery(args: string[]): boolean {
  switch (args[0]) {
    case 'rev-parse': case 'status': case 'log': case 'show': case 'diff': case 'diff-tree':
    case 'rev-list': case 'merge-base': case 'ls-files': case 'ls-tree': case 'cat-file':
      return true;
    case 'branch': return args.length === 2 && args[1] === '--no-color';
    case 'remote': return args.length === 1 || args[1] === 'get-url';
    case 'config': return args[1] === '--get';
    case 'symbolic-ref': return args[1] === '--quiet' && args[2] === '--short' && args.length === 4;
    case 'stash': return args.length === 2 && args[1] === 'list';
    case 'worktree': return args[1] === 'list';
    default: return false;
  }
}

function coalesceGitRead(
  args: string[], cwd: string, options: unknown[], coalesceReads: boolean, execute: () => Promise<string>,
): Promise<string> {
  if (!isReadOnlyGitQuery(args)) {
    invalidateGitQueryCache();
    gitMutations++;
    return execute().finally(() => {
      gitMutations--;
      invalidateGitQueryCache();
    });
  }
  // Remote/fence and effect preparation reads remain independent. A global
  // write guard also covers shared refs and cwd aliases without extra probes.
  if (!coalesceReads || gitMutations) return execute();
  const key = JSON.stringify([cwd, args, options]);
  const start = (): Promise<string> => {
    const entry: GitQueryEntry = { promise: Promise.resolve('') };
    entry.promise = execute().finally(() => {
      if (gitQueries.get(key) === entry && !entry.queued) gitQueries.delete(key);
    });
    gitQueries.set(key, entry);
    return entry.promise;
  };
  const running = gitQueries.get(key);
  if (!running) return start();
  if (!running.queued) {
    const followUp = () => gitQueries.get(key) === running && !gitMutations ? start() : execute();
    // Retry after errors too: the queued callers requested a fresh observation.
    running.queued = running.promise.then(followUp, followUp);
  }
  return running.queued;
}

const GIT_SUBPROCESS_ENV = {
  LC_ALL: 'C',
  LANGUAGE: 'C',
  GIT_TERMINAL_PROMPT: '0',
} as const;

/** A blob's raw bytes, up to just over the session config size limit. */
export function readBlobBytes(cwd: string, oid: string): Promise<Buffer> {
  const startMs = Date.now();
  return new Promise<Buffer>((resolve, reject) => {
    const opts = {
      cwd,
      encoding: 'buffer' as const,
      timeout: 10000,
      maxBuffer: MAX_SESSION_CONFIG_BYTES + 1024,
      windowsHide: true,
      env: { ...process.env, ...GIT_SUBPROCESS_ENV },
    };
    nodeExecFile('git', ['cat-file', 'blob', oid], opts, (error, stdout) => {
      if (isTelemetryActive()) tel.count('clubhouse.git.subprocess.duration', (Date.now() - startMs) / 1000, [ATTR.gitOp('diff')]);
      if (error) reject(error);
      else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
    });
  });
}

export function gitExec(
  args: string[],
  cwd: string,
  timeout = 10000,
  op: GitOp = 'other',
  maxBuffer?: number,
  literalPathspecs = false,
  coalesceReads = false,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const startMs = Date.now();
  return coalesceGitRead(args, cwd, [timeout, maxBuffer, literalPathspecs, 'utf-8'], coalesceReads && !env, () => new Promise<string>((resolve, reject) => {
    const opts = {
      cwd,
      encoding: 'utf-8' as const,
      timeout,
      windowsHide: true,
      ...(maxBuffer ? { maxBuffer } : {}),
      env: {
        ...(env ?? process.env),
        ...GIT_SUBPROCESS_ENV,
        ...(literalPathspecs ? { GIT_LITERAL_PATHSPECS: '1' } : {}),
      },
    };
    nodeExecFile('git', args, opts, (error, stdout, stderr) => {
      if (isTelemetryActive()) tel.count('clubhouse.git.subprocess.duration', (Date.now() - startMs) / 1000, [ATTR.gitOp(op)]);
      if (error) {
        (error as NodeJS.ErrnoException & { stderr?: Buffer | string }).stderr = stderr;
        reject(error);
      } else {
        resolve(stdout as string);
      }
    });
  }));
}

/** Extract a human-readable error message from a git command failure. */
export function extractGitError(err: unknown): string {
  const e = err as any;
  return (e?.stderr?.toString?.() || e?.message || 'Unknown error').trim();
}

/** Format the command prefix used in log messages (e.g. "git rev-parse --abbrev-ref"). */
function formatCmd(args: string[]): string {
  return `git ${args.slice(0, 2).join(' ')}`;
}

/** A git result plus, on failure, its local classification for telemetry. */
export interface Attempt<T> {
  value: T;
  failure?: GitFailure;
}

export async function runResultDetailed(
  args: string[],
  cwd: string,
  timeout = 30000,
  op: GitOp = 'other',
  preserveWhitespace = false,
  maxBuffer?: number,
  literalPathspecs = false,
  coalesceReads = false,
): Promise<Attempt<GitOpResult>> {
  try {
    const output = await gitExec(args, cwd, timeout, op, maxBuffer, literalPathspecs, coalesceReads);
    return { value: { ok: true, message: preserveWhitespace ? output : output.trim() } };
  } catch (err: unknown) {
    // telemetry-exempt: logged and returned as a classified failure; the gitOp span records it
    const msg = extractGitError(err);
    appLog('core:git', 'warn', 'Git operation failed', {
      meta: { cmd: formatCmd(args), cwd, error: msg },
    });
    return { value: { ok: false, message: msg }, failure: classifyGitFailure(err) };
  }
}

export async function run(args: string[], cwd: string, op: GitOp = 'other', literalPathspecs = false, coalesceReads = false): Promise<string> {
  const { value } = await runResultDetailed(args, cwd, undefined, op, false, undefined, literalPathspecs, coalesceReads);
  return value.ok ? value.message : '';
}

/**
 * A user-initiated git operation as a `clubhouse.git.<op>` span (spec §4.8).
 * Failures returned as values are classified from the attempt; thrown errors
 * (validation, spawn failures) are classified, recorded and rethrown
 * unchanged, so callers see exactly what they saw before.
 */
export async function gitOp<T>(op: GitOp, fn: () => Promise<Attempt<T>>): Promise<T> {
  let failure: GitFailure | undefined;
  let threw = false;
  let thrown: unknown;
  const value = await tel.flow(`clubhouse.git.${op}` as SpanName, { attrs: [ATTR.gitOp(op)] }, async (span) => {
    try {
      const attempt = await fn();
      failure = attempt.failure;
      return attempt.value;
    } catch (err) {
      // telemetry-exempt: recorded on the enclosing tel.flow span and rethrown after it closes
      threw = true;
      thrown = err;
      failure = err instanceof Error && /^Invalid (branch name|file path|commit hash)/.test(err.message)
        ? { errorType: 'validation', timedOut: false }
        : classifyGitFailure(err);
      return undefined as T;
    } finally {
      if (failure) {
        span.set(ATTR.gitTimedOut(failure.timedOut));
        if (failure.exitCode !== undefined) span.set(ATTR.exitCode(failure.exitCode));
      }
    }
  }, { classify: () => (failure ? { error: failure.errorType } : 'ok') });
  if (threw) throw thrown;
  return value;
}

export function opRun(op: GitOp, args: string[], cwd: string): Promise<GitOpResult> {
  return gitOp(op, () => runResultDetailed(args, cwd, undefined, op));
}

/** An operation that failed without a git command failing. */
export const refused = (message: string, errorType: GitFailure['errorType'] = 'validation'): Attempt<GitOpResult> => ({
  value: { ok: false, message },
  failure: { errorType, timedOut: false },
});
/** numstat and ls-files output in a big repo can pass execFile's 1 MB default. */
export const NUMSTAT_MAX_BUFFER = 16 * 1024 * 1024;

export async function tryGitExec(args: string[], cwd: string, op: GitOp, literalPathspecs = false, coalesceReads = false, env?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    return (await gitExec(args, cwd, undefined, op, undefined, literalPathspecs, coalesceReads, env)).trim();
  } catch {
    // telemetry-exempt: a probe (a ref, a merge base); failing just means it isn't there.
    return null;
  }
}
