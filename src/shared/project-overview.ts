export const OVERVIEW_PR_SUCCESS_TTL_MS = 3 * 60_000;
export const OVERVIEW_PR_FAILURE_TTL_MS = 2 * 60_000;
export const OVERVIEW_PR_REFRESH_COOLDOWN_MS = 15_000;
export const OVERVIEW_PR_LIMIT = 8;
export const OVERVIEW_COMMIT_LIMIT = 5;

export type OverviewPullRequestState = 'open' | 'draft' | 'merged';
export type OverviewChecks = 'passing' | 'failing' | 'pending';

export interface OverviewPullRequest {
  number: number;
  title: string;
  url: string;
  state: OverviewPullRequestState;
  checks?: OverviewChecks;
  author?: string;
  updatedAt: string;
}

export type OverviewPullRequests =
  | { status: 'ready'; items: OverviewPullRequest[] }
  | { status: 'not_git_repo' | 'local_only' | 'unavailable'; items: [] };

export interface OverviewCommit {
  sha: string;
  subject: string;
  committedAt: number;
}

export interface OverviewRepository {
  branch?: string;
  defaultBranch?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  commits: OverviewCommit[];
}

export interface ProjectOverview {
  repository: OverviewRepository | null;
  pullRequests: OverviewPullRequests;
}

export function overviewPullRequestState(state: unknown, isDraft: unknown): OverviewPullRequestState | undefined {
  if (state === 'MERGED') return 'merged';
  if (state === 'OPEN') return isDraft === true ? 'draft' : 'open';
  return undefined;
}

export function overviewChecks(state: unknown): OverviewChecks | undefined {
  switch (state) {
    case 'SUCCESS': return 'passing';
    case 'ERROR': case 'FAILURE': return 'failing';
    case 'EXPECTED': case 'PENDING': return 'pending';
    default: return undefined;
  }
}

function overviewTimestamp(value: string | number | undefined): number {
  return typeof value === 'number' ? value : Date.parse(value ?? '');
}

export function overviewRelativeAge(value: string | number | undefined, now = Date.now()): string {
  const timestamp = overviewTimestamp(value);
  if (!Number.isFinite(timestamp)) return '';
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

/** Copy before sorting and put items with missing or invalid dates last. */
export function sortOverviewByRecent<T>(items: readonly T[], dateOf: (item: T) => string | number | undefined): T[] {
  return items.map((item) => {
    const time = overviewTimestamp(dateOf(item));
    return { item, time: Number.isFinite(time) ? time : -Infinity };
  }).sort((a, b) => b.time - a.time || 0).map(({ item }) => item);
}
