import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ScribeOverview } from '../../../shared/scribe-ui';
import { useScribeOverview } from './useScribeOverview';

function makeOverview(activeScribesCount: number): ScribeOverview {
  return {
    settings: {
      enabled: true,
      rawMaxBytes: 50 * 1024 * 1024,
      episodesMaxBytes: 20 * 1024 * 1024,
      defaultInactivityAlert: { enabled: false, kind: 'no_progress', thresholdMinutes: 30, notifyOnHostOffline: true },
    },
    storage: {
      rawBytes: 0,
      rawMaxBytes: 50 * 1024 * 1024,
      rawSegmentCount: 0,
      episodesBytes: 0,
      episodesMaxBytes: 20 * 1024 * 1024,
      episodesSegmentCount: 0,
      findingsBytes: 0,
      findingsCount: 0,
      openFindingsCount: 0,
      activeScribesCount,
    },
    scribes: [],
    exampleBriefs: [],
    exampleBriefsError: null,
    targetOptions: { agents: [], projects: [], machines: [] },
    activeScribesCount,
    openFindingsCount: 0,
  };
}

describe('useScribeOverview sequencing and unmount safety (#4756)', () => {
  it('ignores stale out-of-order responses so the latest request always wins', async () => {
    const resolvers: Array<(value: ScribeOverview) => void> = [];
    window.clubhouse.scribe.getOverview = vi.fn(
      () => new Promise<ScribeOverview>((resolve) => {
        resolvers.push(resolve);
      }),
    );

    const { result } = renderHook(() => useScribeOverview());
    expect(resolvers).toHaveLength(1);

    // Kick off a second newer reload before the first resolves
    let secondDone: Promise<void> = Promise.resolve();
    act(() => {
      secondDone = result.current.reload();
    });
    expect(resolvers).toHaveLength(2);

    // Resolve the second (newer) request first
    await act(async () => {
      resolvers[1](makeOverview(5));
      await secondDone;
    });
    expect(result.current.overview?.activeScribesCount).toBe(5);
    expect(result.current.loading).toBe(false);

    // Now resolve the first (stale) request: it MUST NOT overwrite state
    await act(async () => {
      resolvers[0](makeOverview(1));
      await Promise.resolve();
    });
    expect(result.current.overview?.activeScribesCount).toBe(5);
  });

  it('guards against state updates after unmount', async () => {
    let resolvePending!: (value: ScribeOverview) => void;
    window.clubhouse.scribe.getOverview = vi.fn(
      () => new Promise<ScribeOverview>((resolve) => {
        resolvePending = resolve;
      }),
    );

    const { result, unmount } = renderHook(() => useScribeOverview());
    expect(result.current.loading).toBe(true);

    unmount();

    await act(async () => {
      resolvePending(makeOverview(3));
      await Promise.resolve();
    });
    // Still null from before unmount (no post-unmount state update)
    expect(result.current.overview).toBeNull();
  });
});
