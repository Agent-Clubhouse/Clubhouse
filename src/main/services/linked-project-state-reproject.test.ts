/**
 * #3592 L4: a reprojection waits for the linked edits already queued, so it
 * doesn't undo a pin whose record isn't saved yet. Over the real project state
 * store, on a computer that owns neither linked copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({ saves: [] as Array<{ pinnedProjectIds: string[] }> }));
vi.mock('./settings-store', () => ({
  createSettingsStore: (file: string, defaults: unknown) => {
    let value = defaults;
    return { get: () => value, save: async (next: never) => { value = next; if (file === 'project-state.json') disk.saves.push(next); } };
  },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => null }));

import { appLog } from './log-service';
import { LinkedProjectStateStore } from './linked-project-state-store';
import { startLinkedProjectState, type LinkedProjectState } from './linked-project-state-service';
import {
  applyProjectStateChange, getProjectState, hydrateProjectState, isProjectStateReady, onProjectStateChange,
  reprojectProjectState, resetProjectStateForTests, setLinkedProjectStateWriter,
} from './project-state-store';
import type { LinkedProjectStateRecord } from '../../shared/linked-project-state';

const A = Array(16).fill('aa').join(':'), B = Array(16).fill('bb').join(':'), C = Array(16).fill('cc').join(':');
const site = `remote||${B}||site`;
const group = [{ machine: B, projectId: 'site' }, { machine: C, projectId: 'site' }];
/** Both copies were unpinned earlier, so an index without a new pin says unpinned. */
const unpinned: LinkedProjectStateRecord[] = group.map((project) => ({ project, field: 'pinned', value: false, at: 1, by: B }));

/** Linked saves held until each is let through. */
const held: Array<{ ok(): void; fail(): void }> = [];
const broadcasts: boolean[] = [];
let service: LinkedProjectState | undefined;
let linked: LinkedProjectStateStore;

const tick = () => new Promise((resolve) => setImmediate(resolve));
const pin = (pinned: boolean) => applyProjectStateChange({ type: 'setPinned', projectId: site, pinned });
/** A write that holds the linked queue. Outside the group, so applying it changes nothing here. */
const remoteChange = (at: number) => linked.write([{ project: { machine: B, projectId: 'unrelated' }, field: 'activated', value: true, at, by: B }]);

function start(): void {
  service = startLinkedProjectState({
    linked,
    links: { groups: () => [group], onChange: () => () => {} },
    self: () => A,
    // Only the row being pinned is shown here, so the pin's own save and broadcast are the only
    // ones due: with both shown, the other copy's row is then pinned too, a second, rightful one.
    listed: (ref) => ref.machine === B,
    projectState: {
      get: getProjectState, ready: isProjectStateReady, reproject: reprojectProjectState,
      onChange: onProjectStateChange, setWriter: setLinkedProjectStateWriter,
    },
  });
}

/** Let every held save through, as they queue up, until nothing is left. */
async function drain(): Promise<void> {
  let done = false;
  const settled = (async () => { await service!.settled(); await service!.settled(); done = true; })();
  for (let i = 0; i < 50 && !done; i++) { held.shift()?.ok(); await tick(); }
  expect(done).toBe(true);
  await settled;
}

beforeEach(() => {
  hydrateProjectState({});
  reprojectProjectState((state) => ({ ...state, pinnedProjectIds: [], projectActivity: {} }));
  linked = new LinkedProjectStateStore({
    read: () => ({ version: 1, records: unpinned }),
    save: () => new Promise<void>((ok, fail) => { held.push({ ok, fail: () => fail(new Error('disk full')) }); }),
  });
  held.length = 0;
  broadcasts.length = 0;
  disk.saves.length = 0;
  vi.mocked(appLog).mockClear();
});

afterEach(() => {
  service?.stop();
  service = undefined;
  resetProjectStateForTests();
});

describe('linked project state reprojection (#3592 L4)', () => {
  it('saves and broadcasts a pin once when a reconcile is already in flight', async () => {
    const earlier = remoteChange(2);
    start();
    await tick(); // The reconcile is now waiting its turn behind that change.
    onProjectStateChange(({ state }) => { broadcasts.push(state.pinnedProjectIds.includes(site)); });

    pin(true);
    held.shift()!.ok();
    await earlier;
    await tick(); // The in-flight reconcile has its turn while the pin's record is still being saved.
    expect(getProjectState().pinnedProjectIds).toContain(site);

    await drain();
    expect(broadcasts).toEqual([true]);
    expect(disk.saves).toHaveLength(1);
  });

  it('does not retry a pin whose record fails to save: one warning, and the group value stands', async () => {
    const earlier = remoteChange(2);
    start();
    await tick();
    pin(true);
    held.shift()!.ok();
    await earlier;
    await tick();

    const save = held.shift()!;
    save.fail();
    await drain();

    expect(held).toHaveLength(0);
    const warnings = vi.mocked(appLog).mock.calls.filter((call) => call[2] === 'Linked project state could not be saved');
    expect(warnings).toHaveLength(1);
    expect(linked.records().filter((r) => r.field === 'pinned').map((r) => r.value)).toEqual([false, false]);
    expect(getProjectState().pinnedProjectIds).not.toContain(site);
  });

  it('finishes when more writes queue while a reconcile waits for the queued ones', async () => {
    const earlier = remoteChange(2);
    start();
    await tick();
    pin(true);
    held.shift()!.ok();
    await earlier;
    await tick(); // The reconcile is waiting for the pin's record.

    pin(false);
    const later = remoteChange(3);
    await drain();
    await later;

    expect(getProjectState().pinnedProjectIds).not.toContain(site);
    expect(linked.records().filter((r) => r.field === 'pinned').map((r) => r.value)).toEqual([false, false]);
  });
});
