import { describe, it, expect, vi } from 'vitest';
import type { SatelliteSnapshot } from '../../shared/types';
import {
  applyFetchedIcons, carryRemoteIcons, fetchLeftOutIcons, iconVersionOf, newRemoteIconState, ICON_FETCH_CONCURRENCY, ICON_FETCH_MAX_FAILURES, ICON_FETCH_RETRY_MS,
  type IconFetchResult,
} from './remote-icon-fetch';

function snap(overrides: Partial<SatelliteSnapshot> = {}): SatelliteSnapshot {
  return {
    projects: [{ id: 'p1', name: 'P', path: '/p', icon: 'p.png' }],
    agents: { p1: [
      { id: 'a1', name: 'a', kind: 'durable', status: 'sleeping', projectId: 'p1', color: 'blue', icon: 'a1.png' },
      { id: 'a2', name: 'b', kind: 'durable', status: 'sleeping', projectId: 'p1', color: 'blue', icon: 'a2.png' },
      { id: 'a3', name: 'c', kind: 'durable', status: 'sleeping', projectId: 'p1', color: 'blue', emoji: '🦊' },
    ] },
    agentIcons: { a1: 'data:image/png;base64,INLINE' },
    projectIcons: {},
    quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq: 0,
    ...overrides,
  } as unknown as SatelliteSnapshot;
}

const ok = (n: string, version?: string): IconFetchResult => ({ status: 'ok', dataUrl: `data:image/png;base64,${n}`, version });

describe('fetchLeftOutIcons (#3649)', () => {
  it('fetches only icons the snapshot names but does not carry, then shows them', async () => {
    const state = newRemoteIconState();
    const snapshot = snap();
    const fetchIcon = vi.fn(async (_kind: string, id: string) => ok(id));
    const onFetched = vi.fn();
    await fetchLeftOutIcons(state, () => snapshot, fetchIcon, onFetched);
    // a1 came inline and a3 is an emoji: neither is fetched.
    expect(fetchIcon.mock.calls.map((c) => `${c[0]}:${c[1]}`).sort()).toEqual(['agent:a2', 'project:p1']);
    expect(onFetched).toHaveBeenCalledTimes(1);
    applyFetchedIcons(state, snapshot);
    expect(snapshot.agentIcons).toEqual({ a1: 'data:image/png;base64,INLINE', a2: 'data:image/png;base64,a2' });
    expect(snapshot.projectIcons).toEqual({ p1: 'data:image/png;base64,p1' });
  });

  it('keeps fetched icons on a later snapshot without fetching again', async () => {
    const state = newRemoteIconState();
    const fetchIcon = vi.fn(async (_k: string, id: string) => ok(id));
    await fetchLeftOutIcons(state, () => snap(), fetchIcon, () => {});
    const next = snap();
    expect(applyFetchedIcons(state, next)).toBe(true);
    fetchIcon.mockClear();
    await fetchLeftOutIcons(state, () => next, fetchIcon, () => {});
    expect(fetchIcon).not.toHaveBeenCalled();
  });

  it('fetches again when an agent gets a new icon', async () => {
    const state = newRemoteIconState();
    const fetchIcon = vi.fn(async (_k: string, id: string) => ok(id));
    await fetchLeftOutIcons(state, () => snap(), fetchIcon, () => {});
    const changed = snap();
    changed.agents.p1[1].icon = 'a2-new.png';
    expect(applyFetchedIcons(state, changed)).toBe(true); // p1 still known, a2 is not
    expect(changed.agentIcons?.a2).toBeUndefined();
    fetchIcon.mockClear();
    await fetchLeftOutIcons(state, () => changed, fetchIcon, () => {});
    expect(fetchIcon.mock.calls.map((c) => c[1])).toEqual(['a2']);
  });

  it('runs at most the bounded number at once', async () => {
    const agents = Array.from({ length: 12 }, (_, i) => ({ id: `x${i}`, name: 'x', kind: 'durable', status: 'sleeping', projectId: 'p1', color: 'blue', icon: `x${i}.png` }));
    const snapshot = snap({ agents: { p1: agents } as never, agentIcons: {}, projects: [] });
    let live = 0;
    let peak = 0;
    let releaseFetches!: () => void;
    const fetchesMayFinish = new Promise<void>((resolve) => { releaseFetches = resolve; });
    const fetchIcon = async (): Promise<IconFetchResult> => {
      live++; peak = Math.max(peak, live);
      await fetchesMayFinish;
      live--;
      return ok('x');
    };
    const fetching = fetchLeftOutIcons(newRemoteIconState(), () => snapshot, fetchIcon, () => {});
    releaseFetches();
    await fetching;
    expect(peak).toBeLessThanOrEqual(ICON_FETCH_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
  });

  it('does not retry a missing icon, and falls back to no image', async () => {
    const state = newRemoteIconState();
    const snapshot = snap();
    const fetchIcon = vi.fn(async (): Promise<IconFetchResult> => ({ status: 'missing' }));
    await fetchLeftOutIcons(state, () => snapshot, fetchIcon, () => {});
    const first = fetchIcon.mock.calls.length;
    await fetchLeftOutIcons(state, () => snapshot, fetchIcon, () => {}, () => Date.now() + 10 * ICON_FETCH_RETRY_MS);
    expect(fetchIcon.mock.calls.length).toBe(first);
    expect(snapshot.agentIcons?.a2).toBeUndefined();
  });

  it('retries a failure only after the delay and only a few times', async () => {
    const state = newRemoteIconState();
    const snapshot = snap({ projects: [] });
    const fetchIcon = vi.fn(async (): Promise<IconFetchResult> => ({ status: 'failed' }));
    let t = 1_000_000;
    const now = () => t;
    await fetchLeftOutIcons(state, () => snapshot, fetchIcon, () => {}, now);
    expect(fetchIcon).toHaveBeenCalledTimes(1);
    // A snapshot right away doesn't retry.
    await fetchLeftOutIcons(state, () => snapshot, fetchIcon, () => {}, now);
    expect(fetchIcon).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i++) {
      t += ICON_FETCH_RETRY_MS;
      await fetchLeftOutIcons(state, () => snapshot, fetchIcon, () => {}, now);
    }
    expect(fetchIcon).toHaveBeenCalledTimes(ICON_FETCH_MAX_FAILURES);
  });

  it('treats a throwing fetch as a failure', async () => {
    const state = newRemoteIconState();
    const onFetched = vi.fn();
    await fetchLeftOutIcons(state, () => snap({ projects: [] }), async () => { throw new Error('boom'); }, onFetched);
    expect(onFetched).not.toHaveBeenCalled();
  });

  it('does nothing with no snapshot', async () => {
    const fetchIcon = vi.fn();
    await fetchLeftOutIcons(newRemoteIconState(), () => null, fetchIcon, () => {});
    expect(fetchIcon).not.toHaveBeenCalled();
  });
});

describe('images by version, from a satellite that takes iconRefs=1', () => {
  /** As such a satellite sends it: no images, and a version for each there is. */
  const withRefs = (agents: Record<string, string>, projects: Record<string, string> = { p1: 'v1' }) => {
    const versions = (of: Record<string, string>) => Object.fromEntries(Object.entries(of).map(([id, version]) => [id, { version }]));
    return snap({ agentIcons: {}, projectIcons: {}, iconRefs: { agents: versions(agents), projects: versions(projects) } } as never);
  };

  it('ends with every image an inline snapshot would have carried', async () => {
    const state = newRemoteIconState();
    const snapshot = withRefs({ a1: 'v1', a2: 'v1' });
    await fetchLeftOutIcons(state, () => snapshot, async (_kind, id, version) => ok(id, version), () => {});
    applyFetchedIcons(state, snapshot);
    expect(Object.keys(snapshot.agentIcons!)).toEqual(['a1', 'a2']);
    expect(Object.keys(snapshot.projectIcons!)).toEqual(['p1']);
  });

  it('asks for nothing the satellite says has no image', async () => {
    const fetchIcon = vi.fn(async (_kind: string, id: string, version?: string) => ok(id, version));
    await fetchLeftOutIcons(newRemoteIconState(), () => withRefs({ a2: 'v1' }, {}), fetchIcon, () => {});
    expect(fetchIcon.mock.calls.map((call) => call[1])).toEqual(['a2']);
  });

  it('fetches only the image whose version moved, and shows the old one until it is here', async () => {
    const state = newRemoteIconState();
    await fetchLeftOutIcons(state, () => withRefs({ a1: 'v1', a2: 'v1' }), async (_kind, id, version) => ok(`${id}-old`, version), () => {});
    const changed = withRefs({ a1: 'v1', a2: 'v2' });
    applyFetchedIcons(state, changed);
    expect(changed.agentIcons!.a2).toBe('data:image/png;base64,a2-old');
    const fetchIcon = vi.fn(async (_kind: string, id: string, version?: string) => ok(`${id}-new`, version));
    await fetchLeftOutIcons(state, () => changed, fetchIcon, () => {});
    expect(fetchIcon.mock.calls.map((call) => call[1])).toEqual(['a2']);
    expect(applyFetchedIcons(state, changed)).toBe(true);
    expect(changed.agentIcons).toEqual({ a1: 'data:image/png;base64,a1-old', a2: 'data:image/png;base64,a2-new' });
    expect(applyFetchedIcons(state, changed)).toBe(false);
  });

  it('tries again for a new version after the old one was missing', async () => {
    const state = newRemoteIconState();
    const fetchIcon = vi.fn(async (): Promise<IconFetchResult> => ({ status: 'missing' }));
    await fetchLeftOutIcons(state, () => withRefs({ a1: 'v1' }, {}), fetchIcon, () => {});
    await fetchLeftOutIcons(state, () => withRefs({ a1: 'v1' }, {}), fetchIcon, () => {});
    expect(fetchIcon).toHaveBeenCalledTimes(1);
    await fetchLeftOutIcons(state, () => withRefs({ a1: 'v2' }, {}), fetchIcon, () => {});
    expect(fetchIcon).toHaveBeenCalledTimes(2);
  });

  it('carries versioned images over a reconnect, and none known by name alone', async () => {
    const state = newRemoteIconState();
    await fetchLeftOutIcons(state, () => withRefs({ a1: 'v1', a2: 'v1' }), async (_kind, id, version) => ok(id, version), () => {});
    const next = carryRemoteIcons(state)!;
    expect(next).not.toBe(state);
    const fetchIcon = vi.fn(async (_kind: string, id: string, version?: string) => ok(id, version));
    const again = withRefs({ a1: 'v1', a2: 'v1' });
    applyFetchedIcons(next, again);
    expect(Object.keys(again.agentIcons!)).toEqual(['a1', 'a2']);
    await fetchLeftOutIcons(next, () => again, fetchIcon, () => {});
    expect(fetchIcon).not.toHaveBeenCalled();

    const older = newRemoteIconState();
    await fetchLeftOutIcons(older, () => snap(), async (_kind, id, version) => ok(id, version), () => {});
    expect(older.have.size).toBeGreaterThan(0);
    expect(carryRemoteIcons(older)).toBeUndefined();
    expect(carryRemoteIcons(undefined)).toBeUndefined();
  });

  it('asks for the version named', async () => {
    const fetchIcon = vi.fn(async (_kind: string, id: string, version?: string) => ok(id, version));
    await fetchLeftOutIcons(newRemoteIconState(), () => withRefs({ a1: 'v1' }, { p1: 'v7' }), fetchIcon, () => {});
    expect(fetchIcon.mock.calls).toEqual([['project', 'p1', 'v7'], ['agent', 'a1', 'v1']]);
  });

  it.each([
    ['the image from before', 'v1', 'v2'],
    ['the new image already', 'v2', undefined],
  ])('an icon changed while it was fetched ends as its new version when the answer is %s', async (_name, answered, askedAgain) => {
    const state = newRemoteIconState();
    let snapshot = withRefs({ a1: 'v1' }, {});
    const asked: (string | undefined)[] = [];
    const fetchIcon = async (_kind: string, _id: string, version?: string): Promise<IconFetchResult> => {
      asked.push(version);
      if (asked.length > 1) return ok('NEW', version);
      snapshot = withRefs({ a1: 'v2' }, {});
      return ok(answered === 'v1' ? 'OLD' : 'NEW', answered);
    };
    const shown = vi.fn();
    await fetchLeftOutIcons(state, () => snapshot, fetchIcon, shown);
    expect(asked).toEqual(['v1', askedAgain].filter(Boolean));
    expect(state.have.get('agent:a1')).toEqual({ icon: 'a1.png', version: 'v2', dataUrl: 'data:image/png;base64,NEW' });
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it.each([['another version', 'v2'], ['no version', undefined]])('never keeps an answer with %s as the one asked for', async (_name, answered) => {
    const state = newRemoteIconState();
    await fetchLeftOutIcons(state, () => withRefs({ a1: 'v0' }, {}), async () => ok('a1-old', 'v0'), () => {});
    const snapshot = withRefs({ a1: 'v1' }, {});
    const fetchIcon = vi.fn(async (): Promise<IconFetchResult> => ok('OTHER', answered));
    let t = 1_000_000;
    await fetchLeftOutIcons(state, () => snapshot, fetchIcon, () => {}, () => t);
    applyFetchedIcons(state, snapshot);
    // The one known before stays up, and it isn't asked for again right away, or without end.
    expect(snapshot.agentIcons).toEqual({ a1: 'data:image/png;base64,a1-old' });
    await fetchLeftOutIcons(state, () => snapshot, fetchIcon, () => {}, () => t);
    expect(fetchIcon).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i++) {
      t += ICON_FETCH_RETRY_MS;
      await fetchLeftOutIcons(state, () => snapshot, fetchIcon, () => {}, () => t);
    }
    expect(fetchIcon).toHaveBeenCalledTimes(ICON_FETCH_MAX_FAILURES);
    // The snapshot that names it asks at once.
    const next = withRefs({ a1: 'v2' }, {});
    await fetchLeftOutIcons(state, () => next, async (_kind, _id, version) => ok('OTHER', version), () => {}, () => t);
    applyFetchedIcons(state, next);
    expect(next.agentIcons).toEqual({ a1: 'data:image/png;base64,OTHER' });
  });

  it('drops an image for an icon removed while it was fetched', async () => {
    const state = newRemoteIconState();
    let snapshot = withRefs({ a1: 'v1' }, {});
    const shown = vi.fn();
    await fetchLeftOutIcons(state, () => snapshot, async (_kind, id, version) => { snapshot = withRefs({}, {}); return ok(id, version); }, shown);
    expect(state.have.size).toBe(0);
    expect(shown).not.toHaveBeenCalled();
  });

  it('reads the version from an ETag', () => {
    expect(iconVersionOf('"abc"')).toBe('abc');
    for (const none of [undefined, '', 'abc', '""', ['"abc"']]) expect(iconVersionOf(none)).toBeUndefined();
  });
});
