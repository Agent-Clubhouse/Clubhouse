/** #5470: when an open roster is read again. Reads are counted, so a hidden timer shows up. */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ChangedGroupIds } from '../../../shared/group-change-events';
import type { GroupProjectRosterView } from '../../../shared/group-project-roster';
import type { GroupProject } from '../../../shared/group-project-types';
import { useAnnexClientStore, type SatelliteConnection } from '../../stores/annexClientStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { ROSTER_AGED_MS, ROSTER_REREAD_MS, rosterAged, useGroupRoster } from './useGroupRoster';

const HOST = 'aa:bb';
type Available = Extract<GroupProjectRosterView, { status: 'available' }>;
const roster = (extra: Partial<Available> = {}): GroupProjectRosterView => ({
  groupProjectId: 'gp1', status: 'available', source: 'live', hostName: 'Desk', fetchedAt: new Date().toISOString(),
  members: [], copies: [], hostInventory: 'complete', truncated: false, copiesCut: false, complete: true, ...extra,
});
const copy = { id: 'gp1', name: 'Release', description: '', instructions: '', createdAt: '', metadata: {}, hostName: 'Desk',
  host: { machine: HOST.toUpperCase() }, network: { role: 'replica', state: 'online', waitingWrites: 0, refusals: [] } } as unknown as GroupProject;

let listeners: Set<(ids: ChangedGroupIds) => void>;
let getRoster: MockInstance<typeof window.clubhouse.groupProject.getRoster>;

const setHost = (extra: Partial<SatelliteConnection>) => act(() => {
  useAnnexClientStore.setState({ satellites: [{
    id: HOST, fingerprint: HOST, alias: 'Desk', icon: 'computer', color: 'blue', state: 'connected',
    host: '', mainPort: 0, pairingPort: 0, snapshot: null, lastError: null, ...extra,
  }] });
});
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** One act per interval: React renders once per act, so ticks sharing one would share a single read. */
const intervals = async (count: number) => { for (let i = 0; i < count; i++) await wait(ROSTER_REREAD_MS); };
const tell = (ids: ChangedGroupIds) => act(async () => { for (const listener of listeners) listener(ids); await vi.advanceTimersByTimeAsync(0); });
const aged = (view: GroupProjectRosterView | null) => {
  if (view?.status !== 'available') throw new Error('No roster');
  return rosterAged(view);
};

beforeEach(() => {
  vi.useFakeTimers();
  listeners = new Set();
  useAnnexClientStore.setState({ satellites: [] });
  useGroupProjectStore.setState({ projects: [copy] });
  getRoster = vi.spyOn(window.clubhouse.groupProject, 'getRoster').mockImplementation(async () => roster());
  vi.spyOn(window.clubhouse.groupProject, 'onRosterChanged').mockImplementation((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
});

afterEach(() => {
  vi.useRealTimers();
  useAnnexClientStore.setState({ satellites: [] });
  useGroupProjectStore.setState({ projects: [] });
});

describe('useGroupRoster (#5470)', () => {
  it('a group project hosted here is read once, then only when told', async () => {
    getRoster.mockImplementation(async () => roster({ source: 'host' }));
    const { result } = renderHook(() => useGroupRoster('gp1', null));
    await wait(0);
    expect(getRoster).toHaveBeenCalledTimes(1);
    await wait(20 * ROSTER_REREAD_MS);
    expect(getRoster).toHaveBeenCalledTimes(1);
    await tell(['another']);
    expect(getRoster).toHaveBeenCalledTimes(1);
    await tell(['gp1']);
    expect(getRoster).toHaveBeenCalledTimes(2);
    expect(aged(result.current)).toBe(false);
  });

  it('a copy whose host tells it isn\'t polled, and isn\'t called out of date meanwhile', async () => {
    setHost({ groupChangeEvents: true });
    const { result } = renderHook(() => useGroupRoster('gp1', null));
    await wait(0);
    await wait(10 * ROSTER_AGED_MS);
    expect(getRoster).toHaveBeenCalledTimes(1);
    expect(aged(result.current)).toBe(false);
    await tell(['gp1']);
    expect(getRoster).toHaveBeenCalledTimes(2);
  });

  it('a copy of an older host is still read every 15 seconds, and ages if those reads bring nothing newer', async () => {
    setHost({});
    const old = roster();
    getRoster.mockImplementation(async () => old);
    const { result } = renderHook(() => useGroupRoster('gp1', null));
    await wait(0);
    await intervals(4);
    expect(getRoster).toHaveBeenCalledTimes(5);
    expect(aged(result.current)).toBe(true);
  });

  it('polls while the host is away, and catches up when it is back', async () => {
    setHost({ groupChangeEvents: true });
    renderHook(() => useGroupRoster('gp1', null));
    await wait(0);
    getRoster.mockClear();
    getRoster.mockImplementation(async () => roster({ source: 'cache', stale: 'offline', complete: false }));
    setHost({ state: 'disconnected' });
    await wait(0);
    expect(getRoster).toHaveBeenCalledTimes(1);
    await intervals(2);
    expect(getRoster).toHaveBeenCalledTimes(3);

    getRoster.mockClear();
    getRoster.mockImplementation(async () => roster());
    setHost({ groupChangeEvents: true });
    await wait(0);
    expect(getRoster).toHaveBeenCalledTimes(1);
    await wait(4 * ROSTER_REREAD_MS);
    expect(getRoster).toHaveBeenCalledTimes(1);
  });

  it('keeps asking after an answer that failed or is already stale, though the host tells', async () => {
    setHost({ groupChangeEvents: true });
    getRoster.mockImplementation(async () => roster({ source: 'cache', stale: 'failed', complete: false }));
    renderHook(() => useGroupRoster('gp1', null));
    await wait(0);
    await wait(ROSTER_REREAD_MS);
    expect(getRoster).toHaveBeenCalledTimes(2);
  });

  it('polls where the change event isn\'t there', async () => {
    Reflect.deleteProperty(window.clubhouse.groupProject, 'onRosterChanged');
    getRoster.mockImplementation(async () => roster({ source: 'host' }));
    renderHook(() => useGroupRoster('gp1', null));
    await wait(0);
    await wait(ROSTER_REREAD_MS);
    expect(getRoster).toHaveBeenCalledTimes(2);
  });

  it('pauses fallback roster polling while hidden and preserves roster identity when unchanged', async () => {
    setHost({});
    const fixed = roster({ fetchedAt: '2027-01-01T00:00:00Z' });
    getRoster.mockImplementation(async () => ({ ...fixed }));
    const { result } = renderHook(() => useGroupRoster('gp1', null));
    await wait(0);
    const first = result.current;
    expect(first).not.toBeNull();

    // An unchanged poll keeps the exact same roster object reference.
    await wait(ROSTER_REREAD_MS);
    expect(getRoster).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(first);

    // Pausing when document.hidden becomes true skips polls until visible again.
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      getRoster.mockClear();
      await intervals(3);
      expect(getRoster).not.toHaveBeenCalled();

      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await wait(0);
      expect(getRoster).toHaveBeenCalledTimes(1);
    } finally {
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
      else Reflect.deleteProperty(document, 'hidden');
    }
  });
});
