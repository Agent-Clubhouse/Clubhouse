/**
 * Looks in local git history for changes that may have fixed a helper's merged
 * work within 7 days (#5937, docs/helper-evals.md). What it finds are
 * candidates, never proof: most changes to the same files are planned work, and
 * many real fixes don't say so in their title.
 *
 * Runs only when someone asks for the roll-up. Reads the default branch as last
 * fetched: no fetch, no network, no model call, no timer, nothing written.
 */
import { execFile } from 'child_process';
import * as fsp from 'fs/promises';
import type {
  HelperLandedChange, HelperLaterFixCandidate, HelperLaterFixes, HelperLaterFixUnknown, HelperLifecycleEvalRecord,
} from '../../shared/helper-evals';
import { getGithubRepo } from './git-service';
import { appLog } from './log-service';
import { peekProjects } from './project-store';

export const LATER_FIX_WINDOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = LATER_FIX_WINDOW_DAYS * DAY_MS;

const MAX_COMMITS = 5_000;
const MAX_LOG_BYTES = 32 * 1024 * 1024;
const MAX_RECORDS = 1_000;
const MAX_PROJECTS = 20;
const GIT_TIMEOUT_MS = 10_000;
/** No further project is started once this much time has gone. */
const TOTAL_TIME_MS = 20_000;
const MAX_CANDIDATES = 5;

/** A file in more than this share of the commits read says nothing about who touched whose work. */
const COMMON_FILE_SHARE = 0.1;
const COMMON_FILE_MIN_COMMITS = 50;
const COMMON_FILES = new RegExp([
  // Lockfiles
  '(^|/)(package-lock\\.json|npm-shrinkwrap\\.json|yarn\\.lock|pnpm-lock\\.yaml|bun\\.lockb?|Cargo\\.lock|Gemfile\\.lock|composer\\.lock|poetry\\.lock|uv\\.lock|Pipfile\\.lock|Podfile\\.lock|Package\\.resolved|go\\.sum|flake\\.lock)$',
  // Version bumps
  '(^|/)(package\\.json|VERSION|version\\.txt|CHANGELOG(\\.\\w+)?)$',
  // Generated
  '(^|/)(dist|node_modules|vendor|__generated__|__snapshots__)/', '\\.(generated|gen|g|pb|min)\\.\\w+$', '\\.(snap|map)$',
].join('|'), 'i');

export interface MainlineCommit {
  sha: string;
  parents: string[];
  atMs: number;
  /** The pull request's title for a merge commit, else the subject. */
  title: string;
  /** What its message says it reverts. */
  revertedShas: string[];
  revertedPulls: { repo: string | null; number: number }[];
  pullRequest: number | null;
  files: { path: string; from?: string }[];
}

/** The default branch's own commits, oldest first. */
export interface MainlineHistory {
  commits: MainlineCommit[];
  /** The commit limit cut off the oldest ones. */
  truncated: boolean;
}

/** `git log` output in the format `readMainline` asks for: NUL can't occur in a message or a path. */
export function parseMainline(raw: string, limit = MAX_COMMITS): MainlineHistory {
  const parts = raw.split('\0');
  const commits: MainlineCommit[] = [];
  for (let i = 1; i + 4 < parts.length; i += 5) {
    const [sha, parents, seconds, message, files] = parts.slice(i, i + 5);
    const [subject = '', ...rest] = message.trim().split('\n');
    const merge = /^Merge pull request #(\d+) from /.exec(subject);
    const title = (merge && rest.find((line) => line.trim())?.trim()) || subject;
    const number = merge?.[1] ?? /\(#(\d+)\)\s*$/.exec(subject)?.[1];
    commits.push({
      sha,
      parents: parents.split(' ').filter(Boolean),
      atMs: Number(seconds) * 1000,
      title,
      revertedShas: [...message.matchAll(/This reverts commit ([0-9a-f]{7,64})/g)].map((match) => match[1]),
      revertedPulls: [...message.matchAll(/^Reverts (?:([\w.-]+\/[\w.-]+))?#(\d+)/gm)].map((match) => ({ repo: match[1]?.toLowerCase() ?? null, number: Number(match[2]) })),
      pullRequest: number ? Number(number) : null,
      files: files.split('\n').flatMap((line) => {
        const [status, first, second] = line.split('\t');
        if (!status || !first) return [];
        return [second ? { path: second, ...(status.startsWith('R') ? { from: first } : {}) } : { path: first }];
      }),
    });
  }
  return { commits: commits.reverse(), truncated: commits.length >= limit };
}

/** Why a title reads like a fix, or null. A stated type (`feat:`, `docs:`) is taken at its word. */
export function fixTitleWord(title: string): string | null {
  const type = /^(\w+)(?:\([^)]*\))?!?:/.exec(title)?.[1].toLowerCase();
  if (type && /^(fix|hotfix|bugfix|revert)$/.test(type)) return type;
  if (type && /^(feat|feature|docs?|test|tests|chore|refactor|style|ci|build|perf|release)$/.test(type)) return null;
  return /\b(fix(?:es|ed|ing)?|hotfix|bugfix|regressions?|repair(?:s|ed)?|reverts?|crash(?:es|ed|ing)?|broken|restores?)\b/i.exec(title)?.[1].toLowerCase() ?? null;
}

const withoutNumber = (title: string) => title.replace(/\s*\(#\d+\)\s*$/, '').trim();

/** Whether a commit undoes `landed`, undoes something else it names, or neither. */
function revertOf(commit: MainlineCommit, landed: MainlineCommit, repo: string | null): 'this' | 'other' | null {
  if (commit.revertedShas.some((sha) => landed.sha.startsWith(sha))) return 'this';
  if (!/^revert/i.test(commit.title)) return null;
  const numbers = new Set(commit.revertedPulls.filter((pull) => !pull.repo || pull.repo === repo?.toLowerCase()).map((pull) => pull.number));
  const own = withoutNumber(commit.title);
  const quoted = /^Revert "(.*)"$/i.exec(own)?.[1];
  const inTitle = quoted !== undefined ? /\(#(\d+)\)\s*$/.exec(quoted) : /#(\d+)/.exec(own);
  if (inTitle) numbers.add(Number(inTitle[1]));
  if (landed.pullRequest !== null && numbers.has(landed.pullRequest)) return 'this';
  if (quoted !== undefined && !inTitle && withoutNumber(landed.title) === quoted.trim()) return 'this';
  return numbers.size > 0 || quoted !== undefined ? 'other' : null;
}

function commonFiles(commits: readonly MainlineCommit[]): (file: string) => boolean {
  const touched = new Map<string, number>();
  for (const commit of commits) for (const { path } of commit.files) touched.set(path, (touched.get(path) ?? 0) + 1);
  const most = commits.length >= COMMON_FILE_MIN_COMMITS ? commits.length * COMMON_FILE_SHARE : Infinity;
  return (file) => COMMON_FILES.test(file) || (touched.get(file) ?? 0) > most;
}

/** The later changes that may have fixed the one at `index`, following its files through renames. */
function candidatesFor(
  history: MainlineHistory, index: number, isCommon: (file: string) => boolean, repo: string | null,
): { candidates: HelperLaterFixCandidate[]; onlyCommonFiles: boolean } {
  const landed = history.commits[index];
  const endMs = landed.atMs + WINDOW_MS;
  const tracked = new Set(landed.files.map((file) => file.path).filter((file) => !isCommon(file)));
  const onlyCommonFiles = tracked.size === 0;
  const candidates: HelperLaterFixCandidate[] = [];
  for (const commit of history.commits.slice(index + 1)) {
    // Commit dates can be a little out of order, so read a day past the end.
    if (commit.atMs > endMs + DAY_MS) break;
    const shared = commit.files.filter((file) => tracked.has(file.path) || (file.from !== undefined && tracked.has(file.from)));
    for (const { path, from } of shared) {
      if (from === undefined) continue;
      tracked.delete(from);
      tracked.add(path);
    }
    if (commit.atMs > endMs) continue;
    const reverts = revertOf(commit, landed, repo);
    if (reverts === 'other') continue;
    const titleWord = shared.length > 0 ? fixTitleWord(commit.title) : null;
    if (!reverts && !titleWord) continue;
    candidates.push({
      commit: commit.sha,
      pullRequest: commit.pullRequest,
      mergedAtMs: commit.atMs,
      follows: landed.sha,
      reasons: [...(reverts ? ['reverts_it' as const] : []), ...(titleWord ? ['same_files_and_fix_title' as const] : [])],
      ...(titleWord ? { titleWord } : {}),
      sharedFiles: shared.length,
    });
  }
  return { candidates, onlyCommonFiles };
}

const unknown = (unknownReason: HelperLaterFixUnknown): HelperLaterFixes => ({ status: 'unknown', unknownReason, changes: [], candidates: [], candidatesOmitted: 0 });

/** The GitHub pull requests a record names. */
function namedChanges(record: HelperLifecycleEvalRecord): { repo: string; number: number }[] {
  const named = new Map<string, { repo: string; number: number }>();
  for (const { kind, ref } of record.outcome.artifacts ?? []) {
    const match = kind === 'pr' ? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i.exec(ref) : null;
    if (match) named.set(`${match[1].toLowerCase()}#${match[2]}`, { repo: match[1].toLowerCase(), number: Number(match[2]) });
  }
  return [...named.values()];
}

/** Judge records against one repository's history. Pure. */
export function laterFixesIn(
  records: readonly HelperLifecycleEvalRecord[], history: MainlineHistory, repo: string | null, now: number,
): Map<string, HelperLaterFixes> {
  const { commits } = history;
  const isCommon = commonFiles(commits);
  const found = new Map<number, ReturnType<typeof candidatesFor>>();
  const missing: HelperLaterFixUnknown = history.truncated ? 'over_limit' : 'merge_not_found';
  // The newest date at or after each commit: whether the history reaches past a window's end.
  const newestFrom = commits.map((commit) => commit.atMs);
  for (let i = newestFrom.length - 2; i >= 0; i--) newestFrom[i] = Math.max(newestFrom[i], newestFrom[i + 1]);

  const results = new Map<string, HelperLaterFixes>();
  for (const record of records) {
    // A change from before the helper existed isn't its work, and a commit without a parent is where a shallow clone was cut.
    const find = (matches: (commit: MainlineCommit) => boolean) =>
      commits.findIndex((commit) => commit.atMs + 1000 > record.execution.createdAtMs && commit.parents.length > 0 && matches(commit));
    const landed = new Set<number>();
    let reason: HelperLaterFixUnknown | undefined;
    for (const named of namedChanges(record)) {
      if (named.repo !== repo?.toLowerCase()) { reason ??= 'other_repository'; continue; }
      const index = find((commit) => commit.pullRequest === named.number);
      if (index < 0) reason ??= missing;
      else landed.add(index);
    }
    const { landingCommit, headSha } = record.outcome.handoff ?? {};
    if (landingCommit) {
      const index = find((commit) => commit.sha.startsWith(landingCommit));
      if (index >= 0) landed.add(index);
    }
    // The helper's HEAD counts only as the side a merge commit brought in: as a main line commit it is just where the helper stood.
    if (headSha && landed.size === 0) {
      const index = find((commit) => commit.parents.slice(1).includes(headSha));
      if (index >= 0) landed.add(index);
    }
    if (landed.size === 0) { results.set(record.evalId, unknown(reason ?? missing)); continue; }

    const own = [...landed].sort((a, b) => a - b);
    const ownShas = new Set(own.map((index) => commits[index].sha));
    const candidates = new Map<string, HelperLaterFixCandidate>();
    let pending = false;
    for (const index of own) {
      let result = found.get(index);
      if (!result) found.set(index, result = candidatesFor(history, index, isCommon, repo));
      for (const candidate of result.candidates) {
        if (!candidates.has(candidate.commit)) candidates.set(candidate.commit, { ...candidate, ...(ownShas.has(candidate.commit) ? { sameHelper: true as const } : {}) });
      }
      const endMs = commits[index].atMs + WINDOW_MS;
      if (now < endMs) pending = true;
      else if (newestFrom[index] < endMs) reason ??= 'history_behind';
      if (result.onlyCommonFiles) reason ??= 'only_common_files';
    }
    const list = [...candidates.values()].sort((a, b) => a.mergedAtMs - b.mergedAtMs);
    results.set(record.evalId, {
      status: reason ? 'unknown' : pending ? 'pending' : 'checked',
      ...(reason ? { unknownReason: reason } : {}),
      changes: own.map((index): HelperLandedChange => ({ commit: commits[index].sha, pullRequest: commits[index].pullRequest, mergedAtMs: commits[index].atMs })),
      candidates: list.slice(0, MAX_CANDIDATES),
      candidatesOmitted: Math.max(0, list.length - MAX_CANDIDATES),
    });
  }
  return results;
}

/** Local reads only: a partial clone must not fetch what rename detection misses, and nothing may prompt. */
function git(cwd: string, args: string[], maxBuffer = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS, maxBuffer, windowsHide: true,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout) => { if (error) reject(error); else resolve(stdout); });
  });
}

/** The default branch as last fetched, else the local one. */
async function defaultBranchRef(dir: string): Promise<string | null> {
  const originHead = await git(dir, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).then((out) => out.trim(), () => '');
  for (const ref of [originHead, 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']) {
    if (ref && await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(() => true, () => false)) return ref;
  }
  return null;
}

/** The default branch's own line since `sinceMs`, or why it couldn't be read. */
export async function readMainline(dir: string, sinceMs: number, limit = MAX_COMMITS): Promise<MainlineHistory | HelperLaterFixUnknown> {
  if (!await fsp.stat(dir).then((stat) => stat.isDirectory(), () => false)) return 'no_repository';
  const ref = await defaultBranchRef(dir);
  if (!ref) return 'no_repository';
  try {
    return parseMainline(await git(dir, [
      // The user's own git settings must not change the output.
      '-c', 'core.quotePath=false', '-c', 'log.showSignature=false', '-c', 'log.diffMerges=separate', '-c', 'log.showRoot=true',
      '-c', 'diff.relative=false', '-c', 'i18n.logOutputEncoding=UTF-8',
      'log', '--first-parent', '-m', '--name-status', '-M', '--no-color', '-n', String(limit), `--since=${new Date(sinceMs).toISOString()}`,
      '--format=%x00%H%x00%P%x00%ct%x00%B%x00', ref, '--',
    ], MAX_LOG_BYTES), limit);
  } catch (err) {
    const { code, killed } = err as { code?: unknown; killed?: boolean };
    const overLimit = killed || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    appLog('core:orchestration', 'warn', 'Git history could not be read for later fixes', { meta: { handled: true, overLimit } });
    return overLimit ? 'over_limit' : 'git_failed';
  }
}

/** Look for later fixes to each record's merged work. Never throws; what can't be told is `unknown`. */
export async function findLaterFixes(
  records: readonly HelperLifecycleEvalRecord[],
  options: { now: number; projectPaths?: ReadonlyMap<string, string>; maxCommits?: number },
): Promise<Map<string, HelperLaterFixes>> {
  const results = new Map<string, HelperLaterFixes>();
  const byProject = new Map<string, HelperLifecycleEvalRecord[]>();
  let looked = 0;
  for (const record of [...records].sort((a, b) => b.execution.createdAtMs - a.execution.createdAtMs)) {
    const { evalId, projectId, mission, outcome } = record;
    // A reviewer's note names the pull request it read, not one it wrote.
    if (mission.taskProfile === 'review') results.set(evalId, { status: 'not_applicable', changes: [], candidates: [], candidatesOmitted: 0 });
    else if (namedChanges(record).length === 0 && !outcome.handoff?.landingCommit && !outcome.handoff?.headSha) results.set(evalId, unknown('no_pull_request'));
    else if (!projectId) results.set(evalId, unknown('no_repository'));
    else if (looked >= MAX_RECORDS || (!byProject.has(projectId) && byProject.size >= MAX_PROJECTS)) results.set(evalId, unknown('over_limit'));
    else {
      looked++;
      byProject.set(projectId, [...(byProject.get(projectId) ?? []), record]);
    }
  }
  if (byProject.size === 0) return results;

  const paths = options.projectPaths ?? new Map((await peekProjects()).map((project) => [project.id, project.path]));
  const startedAt = Date.now();
  for (const [projectId, group] of byProject) {
    const setAll = (reason: HelperLaterFixUnknown) => { for (const record of group) results.set(record.evalId, unknown(reason)); };
    const dir = paths.get(projectId);
    if (!dir) { setAll('no_repository'); continue; }
    if (Date.now() - startedAt > TOTAL_TIME_MS) { setAll('over_limit'); continue; }
    try {
      const since = Math.min(...group.map((record) => record.execution.createdAtMs)) - DAY_MS;
      const history = await readMainline(dir, since, options.maxCommits);
      if (typeof history === 'string') { setAll(history); continue; }
      const repo = await getGithubRepo(dir);
      for (const [evalId, result] of laterFixesIn(group, history, repo, options.now)) results.set(evalId, result);
    } catch {
      appLog('core:orchestration', 'warn', 'Later fixes could not be worked out', { meta: { handled: true } });
      setAll('git_failed');
    }
  }
  return results;
}
