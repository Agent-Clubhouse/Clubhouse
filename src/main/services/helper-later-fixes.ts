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
import { githubRepoOf } from './git-service';
import { appLog } from './log-service';
import { peekProjects } from './project-store';

export const LATER_FIX_WINDOW_DAYS = 7;
/** Goes with every result, so a count isn't taken for a defect rate. */
export const LATER_FIX_NOTE = 'Candidates are not confirmed defects: nobody has checked them. '
  + 'Roughly 4 to 5 in 10 ordinary merged pull requests have one (measured in the Clubhouse repository). Reverts are the stronger signal.';
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = LATER_FIX_WINDOW_DAYS * DAY_MS;

const MAX_COMMITS = 5_000;
const MAX_LOG_BYTES = 32 * 1024 * 1024;
const MAX_RECORDS = 1_000;
const MAX_PROJECTS = 20;
const GIT_TIMEOUT_MS = 10_000;
/** For all git calls of one roll-up together. */
const TOTAL_TIME_MS = 20_000;
const MAX_CANDIDATES = 5;
const MAX_TITLE_CHARS = 500;
/** Git's own default. */
const RENAME_LIMIT = 1_000;
/** A commit dated further ahead of this device's clock than this has a date that can't be used. */
const CLOCK_SKEW_MS = 10 * 60 * 1000;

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
    const title = ((merge && rest.find((line) => line.trim())?.trim()) || subject).slice(0, MAX_TITLE_CHARS);
    const number = merge?.[1] ?? /\(#(\d+)\)\s*$/.exec(subject.slice(-MAX_TITLE_CHARS))?.[1];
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

const isRevert = (commit: MainlineCommit) => /^revert/i.test(commit.title);

/**
 * The commits next to the one at `index` that carry its pull request number: a
 * rebase puts them on the main line together. One further on only mentions it.
 */
function samePull(commits: readonly MainlineCommit[], index: number): { first: number; last: number } {
  const { pullRequest } = commits[index];
  const same = (at: number) => pullRequest !== null && commits[at]?.pullRequest === pullRequest && !isRevert(commits[at]);
  let first = index;
  let last = index;
  while (same(first - 1)) first--;
  while (same(last + 1)) last++;
  return { first, last };
}

/** Whether a commit undoes `landed`, undoes something else it names, or neither. */
function revertOf(commit: MainlineCommit, landed: MainlineCommit, repo: string | null): 'this' | 'other' | null {
  if (commit.revertedShas.some((sha) => landed.sha.startsWith(sha))) return 'this';
  if (!isRevert(commit)) return null;
  // Pushed without a pull request of its own, so the number is the one it reverts.
  if (landed.pullRequest !== null && commit.pullRequest === landed.pullRequest) return 'this';
  const numbers = new Set(commit.revertedPulls.filter((pull) => !pull.repo || pull.repo === repo?.toLowerCase()).map((pull) => pull.number));
  const own = withoutNumber(commit.title);
  const quoted = /^Revert "(.*)"$/i.exec(own)?.[1];
  const inTitle = quoted !== undefined ? /\(#(\d+)\)\s*$/.exec(quoted) : /#(\d+)/.exec(own);
  if (inTitle) numbers.add(Number(inTitle[1]));
  if (landed.pullRequest !== null && numbers.has(landed.pullRequest)) return 'this';
  if (quoted !== undefined && !inTitle && withoutNumber(landed.title) === quoted.trim()) return 'this';
  return numbers.size > 0 || quoted !== undefined ? 'other' : null;
}

/** Files that say nothing about whose work was touched: `common` by name, `busy` by how many commits touch them. */
function commonFiles(commits: readonly MainlineCommit[]): (file: string) => 'common' | 'busy' | null {
  const touched = new Map<string, number>();
  for (const commit of commits) for (const { path } of commit.files) touched.set(path, (touched.get(path) ?? 0) + 1);
  const most = commits.length >= COMMON_FILE_MIN_COMMITS ? commits.length * COMMON_FILE_SHARE : Infinity;
  return (file) => (COMMON_FILES.test(file) ? 'common' : (touched.get(file) ?? 0) > most ? 'busy' : null);
}

/** A commit can't have been made after now. */
const usableDate = (atMs: number, now: number): boolean => atMs <= now + CLOCK_SKEW_MS;

interface FoundLater {
  candidates: HelperLaterFixCandidate[];
  onlyCommonFiles: boolean;
  busyFiles: string[];
  /** A change that would match has a date that contradicts its place, so it may or may not be within the 7 days. */
  badDates: boolean;
}

/** The later changes that may have fixed the one at `index`, following its files through renames. */
function candidatesFor(
  history: MainlineHistory, index: number, earliestFrom: readonly number[], isCommon: ReturnType<typeof commonFiles>, repo: string | null, now: number,
): FoundLater {
  const { commits } = history;
  const landed = commits[index];
  const endMs = landed.atMs + WINDOW_MS;
  const touched = [...new Set(landed.files.map((file) => file.path))];
  const tracked = new Set(touched.filter((file) => !isCommon(file)));
  const found: FoundLater = { candidates: [], onlyCommonFiles: tracked.size === 0, busyFiles: touched.filter((file) => isCommon(file) === 'busy'), badDates: false };
  const { last } = samePull(commits, index);
  for (let i = index + 1; i < commits.length; i++) {
    const commit = commits[i];
    // Dates can be out of order, so only stop where nothing further on is dated within the 7 days.
    if (now > endMs && usableDate(commit.atMs, now) && earliestFrom[i] > endMs) break;
    const shared = commit.files.filter((file) => tracked.has(file.path) || (file.from !== undefined && tracked.has(file.from)));
    for (const { path, from } of shared) {
      if (from === undefined) continue;
      tracked.delete(from);
      tracked.add(path);
    }
    const reverts = revertOf(commit, landed, repo);
    // Up to `last` it is the same work, not a fix to it.
    if (reverts === 'other' || i <= last) continue;
    const titleWord = shared.length > 0 ? fixTitleWord(commit.title) : null;
    if (!reverts && !titleWord) continue;
    // Its date says it is too late, but its place in the history doesn't. (Before the 7 days are over, anything here is in time.)
    if (commit.atMs > endMs && now > endMs) { found.badDates = true; continue; }
    found.candidates.push({
      commit: commit.sha,
      pullRequest: commit.pullRequest,
      mergedAtMs: commit.atMs,
      follows: landed.sha,
      reasons: [...(reverts ? ['reverts_it' as const] : []), ...(titleWord ? ['same_files_and_fix_title' as const] : [])],
      ...(titleWord ? { titleWord } : {}),
      sharedFiles: shared.length,
    });
  }
  return found;
}

const NOTHING_FOUND: Omit<HelperLaterFixes, 'status' | 'unknownReason'> = { changes: [], candidates: [], candidatesOmitted: 0, candidateCount: 0, revertCount: 0, busyFiles: 0 };
const unknown = (unknownReason: HelperLaterFixUnknown): HelperLaterFixes => ({ ...NOTHING_FOUND, status: 'unknown', unknownReason });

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
  /** The earliest usable date at or after each commit. */
  const earliestFrom = commits.map((commit) => (usableDate(commit.atMs, now) ? commit.atMs : Infinity));
  for (let i = earliestFrom.length - 2; i >= 0; i--) earliestFrom[i] = Math.min(earliestFrom[i], earliestFrom[i + 1]);
  // How far the history reaches. Only the branch's tip says so: a date in the middle can be wrong.
  const tipMs = commits[commits.length - 1]?.atMs ?? 0;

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
    // A rebase or a fast-forward puts several commits on the main line, and nothing says which besides this one.
    let onlyLast = false;
    const { landingCommit, headSha } = record.outcome.handoff ?? {};
    if (landingCommit) {
      const index = find((commit) => commit.sha.startsWith(landingCommit));
      if (index >= 0) {
        landed.add(index);
        onlyLast = commits[index].pullRequest === null && commits[index].parents.length === 1;
      }
    }
    // The helper's HEAD counts only as the side a merge commit brought in: as a main line commit it is just where the helper stood.
    if (headSha && landed.size === 0) {
      const index = find((commit) => commit.parents.slice(1).includes(headSha));
      if (index >= 0) landed.add(index);
    }
    if (landed.size === 0) { results.set(record.evalId, unknown(reason ?? missing)); continue; }

    for (const index of [...landed]) {
      const { first, last } = samePull(commits, index);
      for (let i = first; i <= last; i++) landed.add(i);
    }
    if (onlyLast) reason ??= 'single_commit';
    const own = [...landed].sort((a, b) => a - b);
    const ownShas = new Set(own.map((index) => commits[index].sha));
    const candidates = new Map<string, HelperLaterFixCandidate>();
    const busyFiles = new Set<string>();
    let pending = false;
    for (const index of own) {
      let result = found.get(index);
      if (!result) found.set(index, result = candidatesFor(history, index, earliestFrom, isCommon, repo, now));
      for (const candidate of result.candidates) {
        if (!candidates.has(candidate.commit)) candidates.set(candidate.commit, { ...candidate, ...(ownShas.has(candidate.commit) ? { sameHelper: true as const } : {}) });
      }
      const endMs = commits[index].atMs + WINDOW_MS;
      if (!usableDate(commits[index].atMs, now) || result.badDates) reason ??= 'bad_dates';
      else if (now < endMs) pending = true;
      else if (!usableDate(tipMs, now)) reason ??= 'bad_dates';
      else if (tipMs < endMs) reason ??= 'history_behind';
      for (const file of result.busyFiles) busyFiles.add(file);
      if (result.onlyCommonFiles) reason ??= 'only_common_files';
    }
    const isUndo = (candidate: HelperLaterFixCandidate) => candidate.reasons.includes('reverts_it');
    // Reverts first: they are the stronger signal, and the list is cut.
    const list = [...candidates.values()].sort((a, b) => Number(isUndo(b)) - Number(isUndo(a)) || a.mergedAtMs - b.mergedAtMs);
    const byOthers = list.filter((candidate) => !candidate.sameHelper);
    results.set(record.evalId, {
      status: reason ? 'unknown' : pending ? 'pending' : 'checked',
      ...(reason ? { unknownReason: reason } : {}),
      changes: own.map((index): HelperLandedChange => ({ commit: commits[index].sha, pullRequest: commits[index].pullRequest, mergedAtMs: commits[index].atMs })),
      candidates: list.slice(0, MAX_CANDIDATES),
      candidatesOmitted: Math.max(0, list.length - MAX_CANDIDATES),
      candidateCount: byOthers.length,
      revertCount: byOthers.filter(isUndo).length,
      busyFiles: busyFiles.size,
    });
  }
  return results;
}

class TimeUpError extends Error {}

/** Local reads only: a partial clone must not fetch what rename detection misses, and nothing may prompt. */
function git(cwd: string, args: string[], deadline: number, maxBuffer = 1024 * 1024): Promise<string> {
  const left = deadline - Date.now();
  if (left <= 0) return Promise.reject(new TimeUpError());
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, encoding: 'utf-8', timeout: Math.min(GIT_TIMEOUT_MS, left), maxBuffer, windowsHide: true,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout) => { if (error) reject(error); else resolve(stdout); });
  });
}

const overLimit = (err: unknown): boolean => {
  const { code, killed } = err as { code?: unknown; killed?: boolean };
  return err instanceof TimeUpError || !!killed || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
};

/** What git answers, or null when it says no. No answer at all (a timeout, no git) throws: it isn't a no. */
async function ask(dir: string, args: string[], deadline: number): Promise<string | null> {
  try {
    return (await git(dir, args, deadline)).trim();
  } catch (err) {
    if (overLimit(err) || typeof (err as { code?: unknown }).code !== 'number') throw err;
    // telemetry-exempt: git ran and said the ref isn't there
    return null;
  }
}

/** The default branch as last fetched, else the local one. */
async function defaultBranchRef(dir: string, deadline: number): Promise<string | null> {
  const originHead = await ask(dir, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], deadline);
  for (const ref of [originHead, 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']) {
    if (ref && await ask(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], deadline) !== null) return ref;
  }
  return null;
}

/** "owner/repo" of origin, else of the only remote; null when that isn't on GitHub. */
async function githubRepo(dir: string, deadline: number): Promise<string | null> {
  const remotes = new Map<string, string>();
  for (const line of (await ask(dir, ['remote', '-v'], deadline) ?? '').split('\n')) {
    const match = /^(\S+)\t(.+) \(fetch\)/.exec(line);
    if (match) remotes.set(match[1], match[2]);
  }
  const url = remotes.get('origin') ?? (remotes.size === 1 ? [...remotes.values()][0] : undefined);
  return url ? githubRepoOf(url) : null;
}

/** The default branch's own line since `sinceMs`, or null without a repository or a default branch. Throws when git can't answer. */
async function readMainline(dir: string, sinceMs: number, limit: number, deadline: number): Promise<MainlineHistory | null> {
  if (!await fsp.stat(dir).then((stat) => stat.isDirectory(), () => false)) return null;
  const ref = await defaultBranchRef(dir, deadline);
  if (!ref) return null;
  return parseMainline(await git(dir, [
    // The user's own git settings must not change the output.
    '-c', 'core.quotePath=false', '-c', 'log.showSignature=false', '-c', 'log.diffMerges=separate', '-c', 'log.showRoot=true',
    '-c', 'diff.relative=false', '-c', `diff.renameLimit=${RENAME_LIMIT}`, '-c', 'i18n.logOutputEncoding=UTF-8',
    'log', '--first-parent', '-m', '--name-status', '-M', '--no-color', '-n', String(limit), `--since=${new Date(sinceMs).toISOString()}`,
    '--format=%x00%H%x00%P%x00%ct%x00%B%x00', ref, '--',
  ], deadline, MAX_LOG_BYTES), limit);
}

/** Look for later fixes to each record's merged work. Never throws; what can't be told is `unknown`. */
export async function findLaterFixes(
  records: readonly HelperLifecycleEvalRecord[],
  options: { now: number; projectPaths?: ReadonlyMap<string, string>; maxCommits?: number; timeLimitMs?: number },
): Promise<Map<string, HelperLaterFixes>> {
  const results = new Map<string, HelperLaterFixes>();
  const byProject = new Map<string, HelperLifecycleEvalRecord[]>();
  let looked = 0;
  for (const record of [...records].sort((a, b) => b.execution.createdAtMs - a.execution.createdAtMs)) {
    const { evalId, projectId, mission, outcome } = record;
    // A reviewer's note names the pull request it read, not one it wrote.
    if (mission.taskProfile === 'review') results.set(evalId, { ...NOTHING_FOUND, status: 'not_applicable' });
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
  const deadline = Date.now() + (options.timeLimitMs ?? TOTAL_TIME_MS);
  for (const [projectId, group] of byProject) {
    const setAll = (reason: HelperLaterFixUnknown) => { for (const record of group) results.set(record.evalId, unknown(reason)); };
    const dir = paths.get(projectId);
    if (!dir) { setAll('no_repository'); continue; }
    try {
      const since = Math.min(...group.map((record) => record.execution.createdAtMs)) - DAY_MS;
      const history = await readMainline(dir, since, options.maxCommits ?? MAX_COMMITS, deadline);
      if (!history) { setAll('no_repository'); continue; }
      const repo = await githubRepo(dir, deadline);
      for (const [evalId, result] of laterFixesIn(group, history, repo, options.now)) results.set(evalId, result);
    } catch (err) {
      const limited = overLimit(err);
      // No message: git's can name the folder.
      appLog('core:orchestration', 'warn', 'Later fixes could not be worked out', { meta: { handled: true, overLimit: limited } });
      setAll(limited ? 'over_limit' : 'git_failed');
    }
  }
  return results;
}
