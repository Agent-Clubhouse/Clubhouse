import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../test/deferred';
import {
  OVERVIEW_PR_FAILURE_TTL_MS, OVERVIEW_PR_REFRESH_COOLDOWN_MS, OVERVIEW_PR_SUCCESS_TTL_MS,
} from '../../shared/project-overview';
import { createProjectOverviewService, OVERVIEW_MAX_GH_IN_FLIGHT } from './project-overview-service';

function response(open: unknown[] = [], merged: unknown[] = []) {
  return JSON.stringify({ data: { repository: { open: { nodes: open } }, merged: { nodes: merged } } });
}

function pull(number: number, fields: Record<string, unknown> = {}) {
  return {
    number, title: `PR ${number}`, url: `https://github.com/Club/house/pull/${number}`, state: 'OPEN',
    updatedAt: new Date(Date.UTC(2026, 11, 25) + number * 1000).toISOString(),
    ...fields,
  };
}

function fixture() {
  let time = Date.parse('2026-12-30T12:00:00Z');
  const git = vi.fn(async (args: string[]) => args[0] === 'rev-parse' ? 'true' : null);
  const repository = vi.fn<(dirPath: string, coalesceReads?: boolean) => Promise<string | null>>(async () => 'Club/house');
  const github = vi.fn<(dirPath: string, args: string[]) => Promise<string | null>>(async () => response());
  return {
    ...createProjectOverviewService({ git, repository, github, now: () => time }),
    git, repository, github, advance: (ms: number) => { time += ms; },
  };
}

describe('project overview service', () => {
  it('never starts gh for nonrepositories, local remotes or invalid repository names', async () => {
    const f = fixture();
    f.git.mockResolvedValueOnce(null);
    expect(await f.get('/folder')).toEqual({ repository: null, pullRequests: { status: 'not_git_repo', items: [] } });
    expect(f.repository).not.toHaveBeenCalled();

    f.repository.mockResolvedValueOnce(null).mockResolvedValueOnce('club/house sort:other');
    expect((await f.get('/local')).pullRequests).toEqual({ status: 'local_only', items: [] });
    expect((await f.get('/invalid')).pullRequests).toEqual({ status: 'local_only', items: [] });
    expect(f.repository).toHaveBeenCalledWith('/local', true);
    expect(f.github).not.toHaveBeenCalled();
  });

  it('validates URLs and returns a bounded combined feed, deduplicated and ordered by update time', async () => {
    const f = fixture();
    f.github.mockResolvedValueOnce(response([
      ...Array.from({ length: 8 }, (_, index) => pull(index + 1)),
      pull(9, { isDraft: true, author: { login: 'dev' }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } }),
      pull(10, { url: 'https://example.com/Club/house/pull/10' }),
      pull(11, { url: 'https://github.com/other/house/pull/11' }),
      pull(12, { url: 'https://github.com/Club/house/pull/24' }),
      pull(13, { url: 'https://github.com/Club/house/compare/main...test' }),
      pull(14, { state: 'CLOSED' }),
      pull(15, { updatedAt: 'bad' }),
    ], [
      pull(16, { state: 'MERGED' }),
      pull(8, { state: 'MERGED', updatedAt: '2026-12-29T12:00:00Z' }),
    ]));
    const feed = (await f.get('/project')).pullRequests;
    expect(feed.status).toBe('ready');
    expect(feed.items.map((item) => item.number)).toEqual([8, 16, 9, 7, 6, 5, 4, 3]);
    expect(feed.items[0]).toMatchObject({ state: 'merged' });
    expect(feed.items[2]).toMatchObject({ state: 'draft', checks: 'pending', author: 'dev' });

    expect(f.github).toHaveBeenCalledWith('/project', expect.arrayContaining([
      'api', '--hostname', 'github.com', 'graphql', 'owner=Club', 'name=house',
      'merged=repo:Club/house is:pr is:merged merged:>=2026-11-30 sort:updated-desc', 'limit=8',
    ]));
  });

  it('coalesces concurrent reads per path and per GitHub repository, including case variants', async () => {
    const f = fixture();
    const gate = deferred<string>();
    f.github.mockReturnValueOnce(gate.promise);
    f.repository.mockResolvedValueOnce('Club/house').mockResolvedValueOnce('club/HOUSE');
    const first = f.get('/project');
    expect(f.get('/project', true)).toBe(first);
    const second = f.get('/second-checkout');
    await vi.waitFor(() => expect(f.github).toHaveBeenCalledTimes(1));
    gate.resolve(response([pull(1)]));
    expect((await first).pullRequests).toEqual((await second).pullRequests);
    expect(f.github).toHaveBeenCalledTimes(1);
  });

  it('caps pull request titles and commit subjects at the IPC boundary', async () => {
    const f = fixture();
    const titlePrefix = 'a'.repeat(298);
    f.github.mockResolvedValueOnce(response([pull(1, { title: `  ${titlePrefix}🙂${'b'.repeat(500)}` })]));
    f.git.mockImplementation(async ([command]) => {
      if (command === 'rev-parse') return 'true';
      if (command === 'log') return `ab01234\x1f900\x1f${'z'.repeat(700)}\x1e\0`;
      return null;
    });

    const overview = await f.get('/project');
    expect(overview.pullRequests.items[0]?.title).toBe(`${titlePrefix}…`);
    expect(overview.repository?.commits[0]?.subject).toBe(`${'z'.repeat(299)}…`);
  });

  it('distinguishes a non-empty feed with no validated URL from an empty feed', async () => {
    const f = fixture();
    f.github.mockResolvedValueOnce(response([
      pull(1, { url: 'https://github.com/renamed/house/pull/1' }),
    ], [
      pull(2, { state: 'MERGED', url: 'https://example.com/Club/house/pull/2' }),
      pull(3, { state: 'MERGED', url: null }),
    ]));

    expect((await f.get('/project')).pullRequests).toEqual({ status: 'unavailable', items: [] });
    f.advance(OVERVIEW_PR_FAILURE_TTL_MS);
    expect((await f.get('/project')).pullRequests).toEqual({ status: 'ready', items: [] });
  });

  it('caches successful and failed reads independently and honors the manual cooldown', async () => {
    const f = fixture();
    f.github.mockResolvedValueOnce(response()).mockResolvedValueOnce(null).mockResolvedValueOnce(response());
    const ready = { status: 'ready', items: [] };
    const unavailable = { status: 'unavailable', items: [] };

    expect((await f.get('/project')).pullRequests).toEqual(ready);
    f.advance(OVERVIEW_PR_SUCCESS_TTL_MS - 1);
    expect((await f.get('/project')).pullRequests).toEqual(ready);
    expect(f.github).toHaveBeenCalledTimes(1);
    f.advance(1);
    expect((await f.get('/project')).pullRequests).toEqual(unavailable);

    f.advance(OVERVIEW_PR_REFRESH_COOLDOWN_MS - 1);
    expect((await f.get('/project', true)).pullRequests).toEqual(unavailable);
    expect(f.github).toHaveBeenCalledTimes(2);
    f.advance(1);
    expect((await f.get('/project', true)).pullRequests).toEqual(ready);
    expect(f.github).toHaveBeenCalledTimes(3);

    f.github.mockRejectedValueOnce(new Error('offline'));
    f.advance(OVERVIEW_PR_REFRESH_COOLDOWN_MS);
    expect((await f.get('/project', true)).pullRequests).toEqual(unavailable);
    f.advance(OVERVIEW_PR_FAILURE_TTL_MS - 1);
    expect((await f.get('/project')).pullRequests).toEqual(unavailable);
    expect(f.github).toHaveBeenCalledTimes(4);
    f.advance(1);
    expect((await f.get('/project')).pullRequests).toEqual(ready);
    expect(f.github).toHaveBeenCalledTimes(5);
  });

  it.each(['not JSON', '{"errors":[{"message":"rate limited"}]}', '{"data":{"repository":null}}'])(
    'treats malformed, partial or refused payloads as unavailable',
    async (raw) => {
      const f = fixture();
      f.github.mockResolvedValueOnce(raw);
      expect((await f.get('/project')).pullRequests).toEqual({ status: 'unavailable', items: [] });
      expect((await f.get('/project')).pullRequests).toEqual({ status: 'unavailable', items: [] });
      expect(f.github).toHaveBeenCalledTimes(1);
    },
  );

  it('bounds simultaneous gh reads without retaining a cache failure for excess requests', async () => {
    const f = fixture();
    const gate = deferred<string>();
    f.github.mockReturnValue(gate.promise);
    f.repository.mockImplementation(async (dir) => `club${dir}`);
    const active = Array.from({ length: OVERVIEW_MAX_GH_IN_FLIGHT }, (_, index) => f.get(`/r${index}`));
    await vi.waitFor(() => expect(f.github).toHaveBeenCalledTimes(OVERVIEW_MAX_GH_IN_FLIGHT));
    expect((await f.get('/excess')).pullRequests.status).toBe('unavailable');
    gate.resolve(response());
    await Promise.all(active);
    expect((await f.get('/excess')).pullRequests.status).toBe('ready');
    expect(f.github).toHaveBeenCalledTimes(OVERVIEW_MAX_GH_IN_FLIGHT + 1);
  });
});
