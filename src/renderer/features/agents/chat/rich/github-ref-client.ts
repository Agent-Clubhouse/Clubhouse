import { isGithubRepo, type GithubRefResult } from '../../../../../shared/github-ref';
import type { GithubRef } from './link-tokens';
import { parseNamespacedId } from '../../../../stores/remoteProjectStore';

/**
 * The renderer's side of GitHub lookups (#2351). Main caches too; this copy
 * lets a token show what's known at once and keeps one IPC call per
 * reference in flight, however many tokens are hovered.
 */

// Short: main holds answers for longer, so this only covers repeat hovers without stacking staleness.
export const CLIENT_TTL_MS = 60_000;
export const CLIENT_FAILURE_TTL_MS = 30_000;
const MAX = 300;
const MAX_REPOS = 200;

const results = new Map<string, { at: number; result: GithubRefResult }>();
const pending = new Map<string, Promise<GithubRefResult>>();

function keyOf(ref: GithubRef): string {
  return `${ref.repo.toLowerCase()}|${ref.kind === 'commit' ? `c:${ref.id.toLowerCase()}` : `n:${ref.id}`}`;
}

function fresh(entry: { at: number; result: GithubRefResult } | undefined, now: number): entry is { at: number; result: GithubRefResult } {
  return !!entry && now - entry.at < (entry.result.ok ? CLIENT_TTL_MS : CLIENT_FAILURE_TTL_MS);
}

/** The cached answer, if it's still fresh. */
export function peekGithubRef(ref: GithubRef, now = Date.now()): GithubRefResult | undefined {
  const key = keyOf(ref);
  const entry = results.get(key);
  if (!fresh(entry, now)) return undefined;
  results.delete(key);
  results.set(key, entry);
  return entry.result;
}

/** Look a reference up, reusing a fresh answer or a lookup already on its way. Never rejects. */
export function fetchGithubRef(ref: GithubRef, now = Date.now()): Promise<GithubRefResult> {
  const key = keyOf(ref);
  const entry = results.get(key);
  if (fresh(entry, now)) {
    results.delete(key);
    results.set(key, entry);
    return Promise.resolve(entry.result);
  }
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  const p = Promise.resolve()
    .then(() => window.clubhouse.git.githubRef(ref.repo, ref.kind, ref.id))
    .catch((): GithubRefResult => ({ ok: false, reason: 'unavailable' }))
    .then((result) => {
      results.delete(key);
      if (results.size >= MAX) results.delete(results.keys().next().value!);
      results.set(key, { at: now, result });
      return result;
    })
    .finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

const repos = new Map<string, Promise<string | null>>();

/** The "owner/repo" of a directory's GitHub remote. A found repo is kept for the session; none is asked again next time. */
export function resolveGithubRepo(dirPath: string): Promise<string | null> {
  return cachedRepo(dirPath, () => window.clubhouse.git.githubRepo(dirPath));
}

/**
 * The same for a project on another computer, asked of its host (#4669). The
 * host's project folder answers for its agents too: worktrees share remotes.
 */
export function resolveRemoteGithubRepo(projectId: string): Promise<string | null> {
  const project = parseNamespacedId(projectId);
  if (!project) return Promise.resolve(null);
  return cachedRepo(projectId, async () => {
    const repo: unknown = await window.clubhouse.annexClient.gitOperation(project.satelliteId, project.agentId, { operation: 'github-repo' });
    return typeof repo === 'string' && isGithubRepo(repo) ? repo : null;
  });
}

function cachedRepo(key: string, read: () => Promise<string | null>): Promise<string | null> {
  let p = repos.get(key);
  if (p) {
    repos.delete(key);
    repos.set(key, p);
    return p;
  }
  p = Promise.resolve()
    .then(read)
    // telemetry-exempt: no repository means bare references stay plain text.
    .catch((): null => null)
    .then((r) => {
      if (!r && repos.get(key) === p) repos.delete(key);
      return r ?? null;
    });
  while (repos.size >= MAX_REPOS) repos.delete(repos.keys().next().value!);
  repos.set(key, p);
  return p;
}

/** Forget everything (tests). */
export function resetGithubRefClient(): void {
  results.clear();
  pending.clear();
  repos.clear();
}
