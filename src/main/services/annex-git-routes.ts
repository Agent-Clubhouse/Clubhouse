/**
 * The git reads a controller may ask for by name: what each takes from the address, and what is said
 * when git fails. `annex-server.ts` checks access, finds the project and folder, and checks access again
 * before any answer from here is sent.
 */
import * as os from 'node:os';
import { createDiagRedactor } from '../telemetry/diag-redaction';
import { answered, answerWith, refuse } from './annex-parity-access';
import * as gitRead from './annex-git-read';

type Reply = gitRead.GitReadReply;

export interface GitReadTarget {
  /** The folder the caller selected, already confined to the project's repository. */
  cwd: string;
  projectPath: string;
  query: URLSearchParams;
}

const required = (query: URLSearchParams, name: string, error: string): string => query.get(name) || answerWith(refuse(400, error));
const count = (query: URLSearchParams, name: string, fallback: string): number => parseInt(query.get(name) || fallback, 10);
const baseOf = (query: URLSearchParams): string | undefined => query.get('base') || undefined;

function readDiff({ cwd, projectPath, query }: GitReadTarget): Promise<Reply> {
  const file = required(query, 'file', 'file_required');
  const staged = query.get('staged') === 'true';
  const base = query.get('base');
  const scope = query.get('pathScope') ?? (base === null ? 'repo' : 'cwd');
  if (scope !== 'repo' && scope !== 'cwd') return answerWith(refuse(400, 'invalid_path_scope'));
  return base === null
    ? gitRead.readDiff(cwd, file, staged, scope, projectPath)
    : gitRead.readDiffSinceCommit(cwd, file, staged, base, scope, projectPath);
}

/** Every read, and the error it answers when git fails without saying why. */
const GIT_READS = {
  info: { failure: 'git_info_failed', read: ({ cwd, projectPath }) => gitRead.readInfo(cwd, projectPath) },
  log: {
    failure: 'git_log_failed',
    read: ({ cwd, projectPath, query }) => gitRead.readLog(cwd, count(query, 'limit', '50'), count(query, 'offset', '0'), projectPath),
  },
  diff: { failure: 'git_diff_failed', read: readDiff },
  'show-commit': {
    failure: 'git_show_commit_failed',
    read: ({ cwd, projectPath, query }) => gitRead.readShowCommit(cwd, required(query, 'hash', 'hash_required'), projectPath),
  },
  'commit-diff': {
    failure: 'git_commit_diff_failed',
    read: ({ cwd, projectPath, query }) => {
      const named = (name: string) => required(query, name, 'hash_and_file_required');
      return gitRead.readCommitDiff(cwd, named('hash'), named('file'), projectPath);
    },
  },
  'branch-changes': {
    failure: 'git_read_failed',
    read: ({ cwd, projectPath, query }) => gitRead.readBranchChanges(cwd, baseOf(query), query.get('counts') === 'true', projectPath),
  },
  'branch-log': { failure: 'git_read_failed', read: ({ cwd, projectPath, query }) => gitRead.readBranchLog(cwd, baseOf(query), projectPath) },
  'branch-file-patch': {
    failure: 'git_read_failed',
    read: ({ cwd, projectPath, query }) => gitRead.readBranchFilePatch(cwd, required(query, 'file', 'file_required'), baseOf(query), projectPath),
  },
  'pull-request-info': { failure: 'git_read_failed', read: ({ cwd, projectPath }) => gitRead.readPullRequestInfo(cwd, projectPath) },
  'diff-numstat': { failure: 'git_read_failed', read: ({ cwd, projectPath, query }) => gitRead.readNumstat(cwd, query.get('base'), projectPath) },
  'head-sha': { failure: 'git_read_failed', read: ({ cwd, projectPath }) => gitRead.readHeadSha(cwd, projectPath) },
  'github-repo': { failure: 'git_read_failed', read: ({ cwd }) => gitRead.readGithubRepo(cwd) },
} satisfies Record<string, { failure: string; read: (at: GitReadTarget) => Promise<Reply> }>;

export type GitReadName = keyof typeof GIT_READS;

/** Runs `read`; `failed` hears about a failure before the caller is told, in words safe to send. */
export async function answerGitRead(failure: string, read: () => Promise<Reply>, failed: (err: unknown, failure: string) => void): Promise<Reply> {
  try {
    return await answered(read);
  } catch (err) {
    // telemetry-exempt: reported by `failed`.
    failed(err, failure);
    return formatGitFailure(err, failure);
  }
}

export const readGitByName = (name: GitReadName, at: GitReadTarget, failed: (err: unknown, failure: string) => void): Promise<Reply> => (
  answerGitRead(GIT_READS[name].failure, async () => GIT_READS[name].read(at), failed)
);

// ── What a controller is told when git fails ───────────────────────────────

const MAX_GIT_ERROR_REPLY_CHARS = 256;

function redactGitErrorMessage(raw: string): string {
  const redactor = createDiagRedactor({ homeDir: os.homedir() });
  const out = redactor.text(raw)
    // Quoted or backtick-wrapped absolute / home-anchored paths (may contain spaces).
    .replace(/'(?:<home>|\/|[A-Za-z]:[\\/]|\\\\)[^'\r\n]*'/gi, "'<path>'")
    .replace(/"(?:<home>|\/|[A-Za-z]:[\\/]|\\\\)[^"\r\n]*"/gi, '"<path>"')
    .replace(/`(?:<home>|\/|[A-Za-z]:[\\/]|\\\\)[^`\r\n]*`/gi, '`<path>`')
    // Unquoted paths: once matched, redact through to the next double-quote/backtick or end of line
    // (apostrophes stay part of the path so /Users/o'brien/repo never leaks its tail).
    .replace(/<home>[^"`\r\n]*/gi, '<path>')
    .replace(/\bfile:\/\/[^"`\r\n]*/gi, '<path>')
    .replace(/[A-Za-z]:\\[^"`\r\n]*/g, '<path>')
    .replace(/(?<![\w.])[A-Za-z]:\/[^"`\r\n]*/g, '<path>')
    .replace(/\\\\[^"`\r\n]*/g, '<path>')
    .replace(/(?<!:\/)\/(?:Users|home|Volumes|private|var|tmp|etc|opt|mnt|srv|root|data|media|Library|Applications|System|usr)\/[^"`\r\n]*/g, '<path>')
    .replace(/(?<![\w.:/])\/{1,2}[^"`\r\n]+/g, '<path>')
    // Sweep any tail left after a single-quoted path containing an interior apostrophe (e.g. '/Users/o'brien/x').
    .replace(/'<path>'[^\s"`]*/g, "'<path>'")
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > MAX_GIT_ERROR_REPLY_CHARS ? `${out.slice(0, MAX_GIT_ERROR_REPLY_CHARS)}…` : out;
}

/** The error a controller gets for a failed git command, with every path taken out of git's own words. */
export function formatGitFailure(err: unknown, fallback: string): Reply {
  const { code, killed } = (err && typeof err === 'object' ? err : {}) as { code?: unknown; killed?: unknown };
  const message = err instanceof Error ? err.message : '';
  const known: Array<[boolean, number, string]> = [
    [code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /stdout maxBuffer/i.test(message), 413, 'git_output_too_large'],
    [code === 'ETIMEDOUT' || killed === true, 504, 'git_timeout'],
    [code === 'EACCES' || code === 'EPERM', 403, 'git_permission_denied'],
    [/not a git repository/i.test(message), 409, 'not_git_repo'],
    [/index\.lock|Unable to create .*\.lock/i.test(message), 409, 'git_repo_locked'],
    [/unknown revision|bad revision|bad object|not a valid object name/i.test(message), 404, 'commit_not_found'],
    [/ambiguous argument/i.test(message), 400, 'invalid_ref'],
    [code === 'ENOENT', 500, 'git_not_available'],
  ];
  const [, status, error] = known.find(([matches]) => matches) ?? [true, 500, redactGitErrorMessage(message) || fallback];
  return refuse(status, error);
}
