import { isGithubRepo } from '../../shared/github-ref';
import {
  OVERVIEW_COMMIT_LIMIT, OVERVIEW_PR_FAILURE_TTL_MS, OVERVIEW_PR_LIMIT,
  OVERVIEW_PR_REFRESH_COOLDOWN_MS, OVERVIEW_PR_SUCCESS_TTL_MS,
  overviewChecks, overviewPullRequestState, sortOverviewByRecent,
  type OverviewCommit, type OverviewPullRequest, type OverviewPullRequests, type ProjectOverview,
} from '../../shared/project-overview';
import { tryGitExec } from './git-exec';
import { getGithubRepo, ghExec, isPullRequestUrlFor } from './git-pull-request';

const PR_CACHE_LIMIT = 128;
export const OVERVIEW_MAX_GH_IN_FLIGHT = 3;
const MERGED_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
const HEADLINE_LIMIT = 300;
const UNAVAILABLE: OverviewPullRequests = { status: 'unavailable', items: [] };

const PR_QUERY = `query($owner:String!,$name:String!,$merged:String!,$limit:Int!) {
  repository(owner:$owner,name:$name) {
    open: pullRequests(first:$limit,states:OPEN,orderBy:{field:UPDATED_AT,direction:DESC}) { nodes { ...OverviewPR } }
  }
  merged: search(query:$merged,type:ISSUE,first:$limit) { nodes { ...OverviewPR } }
}
fragment OverviewPR on PullRequest {
  number title url state isDraft updatedAt author { login }
  commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
}`;

type PullRequestNode = {
  number?: unknown;
  title?: unknown;
  url?: unknown;
  state?: unknown;
  isDraft?: unknown;
  updatedAt?: unknown;
  author?: { login?: unknown } | null;
  commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: unknown } | null } } | null> };
};

function boundHeadline(text: string): string {
  const title = text.trim();
  if (title.length <= HEADLINE_LIMIT) return title;
  // Preserve valid UTF-16 when the limit falls in the middle of a surrogate pair.
  const prefix = title.slice(0, HEADLINE_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  return `${prefix}…`;
}

function parsePullRequests(raw: string, repo: string): OverviewPullRequests {
  try {
    const response = JSON.parse(raw) as {
      errors?: unknown[];
      data?: { repository?: { open?: { nodes?: PullRequestNode[] } }; merged?: { nodes?: PullRequestNode[] } };
    };
    const open = response.data?.repository?.open?.nodes;
    const merged = response.data?.merged?.nodes;
    if (response.errors?.length || !Array.isArray(open) || !Array.isArray(merged)) return UNAVAILABLE;

    const items: OverviewPullRequest[] = [];
    const nodes = [...open, ...merged];
    let hasRepositoryUrl = false;
    for (const node of nodes) {
      if (typeof node?.url !== 'string' || !isPullRequestUrlFor(node.url, repo)) continue;
      hasRepositoryUrl = true;
      if (typeof node.number !== 'number' || !Number.isSafeInteger(node.number) || node.number <= 0
        || typeof node.title !== 'string' || !node.title.trim()
        || typeof node.updatedAt !== 'string' || !Number.isFinite(Date.parse(node.updatedAt))) continue;
      const url = new URL(node.url);
      const [, , , kind, number] = url.pathname.split('/');
      if (kind !== 'pull' || number !== String(node.number)) continue;
      const state = overviewPullRequestState(node.state, node.isDraft);
      if (!state) continue;
      items.push({
        number: node.number, title: boundHeadline(node.title), url: url.href, state, updatedAt: node.updatedAt,
        author: typeof node.author?.login === 'string' ? node.author.login : undefined,
        checks: overviewChecks(node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
      });
    }
    if (nodes.length && !hasRepositoryUrl) return UNAVAILABLE;
    const seen = new Set<number>();
    const recent = sortOverviewByRecent(items, (item) => item.updatedAt).filter(({ number }) => {
      if (seen.has(number)) return false;
      seen.add(number);
      return true;
    });
    return { status: 'ready', items: recent.slice(0, OVERVIEW_PR_LIMIT) };
  } catch {
    // telemetry-exempt: malformed or otherwise unavailable GitHub response.
    return UNAVAILABLE;
  }
}

function parseCommits(stdout: string | null): OverviewCommit[] {
  if (!stdout) return [];
  const commits: OverviewCommit[] = [];
  // NUL framing preserves a commit subject that itself contains a field or record separator.
  for (const record of stdout.split('\x1e\0')) {
    const [sha, seconds, ...subject] = record.split('\x1f');
    if (/^[0-9a-f]{7,64}$/.test(sha) && /^\d+$/.test(seconds)) {
      commits.push({ sha, committedAt: Number(seconds) * 1000, subject: boundHeadline(subject.join('\x1f')) });
    }
  }
  return commits.slice(0, OVERVIEW_COMMIT_LIMIT);
}

function parseBranchStatus(stdout: string | null): Omit<NonNullable<ProjectOverview['repository']>, 'commits' | 'defaultBranch'> {
  if (stdout === null) return {};
  const lines = stdout.split('\n');
  const head = lines.find((line) => line.startsWith('# branch.head '))?.slice(14);
  const tracking = lines.find((line) => line.startsWith('# branch.ab '))?.match(/^# branch\.ab \+(\d+) -(\d+)$/);
  return {
    branch: head && head !== '(detached)' ? head : undefined,
    dirty: lines.some((line) => line && !line.startsWith('# ')),
    ...(tracking ? { ahead: Number(tracking[1]), behind: Number(tracking[2]) } : {}),
  };
}

interface OverviewDependencies {
  git?: typeof tryGitExec;
  repository?: typeof getGithubRepo;
  github?: typeof ghExec;
  now?: () => number;
}

export function createProjectOverviewService({
  git = tryGitExec, repository = getGithubRepo, github = ghExec, now = Date.now,
}: OverviewDependencies = {}) {
  const cache = new Map<string, { at: number; result: OverviewPullRequests }>();
  const pullRequestsInFlight = new Map<string, Promise<OverviewPullRequests>>();
  const projectsInFlight = new Map<string, Promise<ProjectOverview>>();

  async function queryPullRequests(dirPath: string, repo: string): Promise<OverviewPullRequests> {
    const [owner, name] = repo.split('/');
    const since = new Date(now() - MERGED_LOOKBACK_MS).toISOString().slice(0, 10);
    const raw = await github(dirPath, [
      'api', '--hostname', 'github.com', 'graphql',
      '-f', `query=${PR_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
      '-f', `merged=repo:${repo} is:pr is:merged merged:>=${since} sort:updated-desc`,
      '-F', `limit=${OVERVIEW_PR_LIMIT}`,
    ]);
    return raw === null ? UNAVAILABLE : parsePullRequests(raw, repo);
  }

  function getPullRequests(dirPath: string, repo: string, forceRefresh: boolean): Promise<OverviewPullRequests> {
    const key = repo.toLowerCase();
    const pending = pullRequestsInFlight.get(key);
    if (pending) return pending;
    const hit = cache.get(key);
    if (hit) {
      const ttl = hit.result.status === 'ready' ? OVERVIEW_PR_SUCCESS_TTL_MS : OVERVIEW_PR_FAILURE_TTL_MS;
      if (now() - hit.at < (forceRefresh ? OVERVIEW_PR_REFRESH_COOLDOWN_MS : ttl)) return Promise.resolve(hit.result);
    }
    if (pullRequestsInFlight.size >= OVERVIEW_MAX_GH_IN_FLIGHT) return Promise.resolve(hit?.result ?? UNAVAILABLE);

    const request = queryPullRequests(dirPath, repo)
      // telemetry-exempt: the optional gh integration can fail without affecting local Git reads.
      .catch(() => UNAVAILABLE)
      .then((result) => {
        cache.delete(key);
        if (cache.size >= PR_CACHE_LIMIT) {
          const oldest = cache.keys().next();
          if (!oldest.done) cache.delete(oldest.value);
        }
        cache.set(key, { result, at: now() });
        return result;
      })
      .finally(() => pullRequestsInFlight.delete(key));
    pullRequestsInFlight.set(key, request);
    return request;
  }

  async function readProject(dirPath: string, forceRefresh: boolean): Promise<ProjectOverview> {
    const read = (args: string[]) => git(args, dirPath, 'other', false, true);
    if (await read(['rev-parse', '--is-inside-work-tree']) !== 'true') {
      return { repository: null, pullRequests: { status: 'not_git_repo', items: [] } };
    }

    const [status, originHead, log, pullRequests] = await Promise.all([
      read(['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=none']),
      read(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
      read(['log', '-z', `-${OVERVIEW_COMMIT_LIMIT}`, '--abbrev=7', '--format=%h%x1f%ct%x1f%s%x1e', '--']),
      repository(dirPath, true).then((repo): Promise<OverviewPullRequests> | OverviewPullRequests =>
        repo && isGithubRepo(repo) ? getPullRequests(dirPath, repo, forceRefresh) : { status: 'local_only', items: [] }),
    ]);
    const branchStatus = parseBranchStatus(status);
    return {
      repository: { ...branchStatus, defaultBranch: originHead?.replace(/^origin\//, ''), commits: parseCommits(log) },
      pullRequests,
    };
  }

  return {
    get(dirPath: string, forceRefresh = false): Promise<ProjectOverview> {
      const pending = projectsInFlight.get(dirPath);
      if (pending) return pending;
      const request = readProject(dirPath, forceRefresh).finally(() => projectsInFlight.delete(dirPath));
      projectsInFlight.set(dirPath, request);
      return request;
    },
  };
}

const overview = createProjectOverviewService();
export const getProjectOverview = overview.get;
