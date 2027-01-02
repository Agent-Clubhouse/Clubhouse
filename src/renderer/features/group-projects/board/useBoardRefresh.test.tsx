/** #5470: when a board and its canvas card read again. Reads are counted, so a hidden timer shows up. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ChangedGroupIds } from '../../../../shared/group-change-events';
import type { GroupProject, TopicDigest } from '../../../../shared/group-project-types';
import { GroupProjectCanvasWidget } from '../../../plugins/builtin/group-project/GroupProjectCanvasWidget';
import { useGroupProjectContext } from '../../../plugins/builtin/group-project/useGroupProjectContext';
import { useAnnexClientStore, type SatelliteConnection } from '../../../stores/annexClientStore';
import { useBulletinReadStore } from '../../../stores/bulletinReadStore';
import { useGroupProjectStore } from '../../../stores/groupProjectStore';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { GroupProjectBoard } from './GroupProjectBoard';

const remote = vi.hoisted(() => ({ listeners: new Set<(satelliteId: string, ids: string[] | null) => void>() }));
vi.mock('../../../stores/annexClientStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../stores/annexClientStore')>(),
  onRemoteBoardChanged: (listener: (satelliteId: string, ids: string[] | null) => void) => {
    remote.listeners.add(listener);
    return () => { remote.listeners.delete(listener); };
  },
}));

const GP = 'gp_board';
const HOST = 'aa:bb';
const MINUTE = 60_000;
const project: GroupProject = {
  id: GP, name: 'Release', description: '', instructions: '', createdAt: '2026-11-15T00:00:00Z',
  scope: { level: 'app', reach: 'local' }, metadata: {},
};
const topic = (name: string): TopicDigest => ({ topic: name, messageCount: 1, newMessageCount: 1, latestTimestamp: '2026-11-15T10:00:00Z' });

/** How many digests were asked for: every read of a board or a card asks for exactly one. */
type ReadDigest = (...args: unknown[]) => Promise<TopicDigest[]>;
let digests: Mock<ReadDigest>;
let localListeners: Set<(ids: ChangedGroupIds) => void>;

const satellite = (extra: Partial<SatelliteConnection> = {}): SatelliteConnection => ({
  id: HOST, fingerprint: HOST, alias: 'Desk', icon: 'computer', color: 'blue', state: 'connected',
  host: '', mainPort: 0, pairingPort: 0, snapshot: null, lastError: null, ...extra,
});
const setHost = (extra: Partial<SatelliteConnection>) => act(() => { useAnnexClientStore.setState({ satellites: [satellite(extra)] }); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const tellLocal = (ids: ChangedGroupIds) => act(async () => { for (const listener of localListeners) listener(ids); await vi.advanceTimersByTimeAsync(0); });
const tellRemote = (ids: ChangedGroupIds, from = HOST) => act(async () => { for (const listener of remote.listeners) listener(from, ids); await vi.advanceTimersByTimeAsync(0); });

function Board({ satelliteId, annex }: { satelliteId: string | null; annex: never }) {
  const ctx = useGroupProjectContext(GP, satelliteId !== null, satelliteId, annex);
  return <GroupProjectBoard groupProjectId={GP} ctx={ctx} variant="workspace" />;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  remote.listeners.clear();
  localListeners = new Set();
  digests = vi.fn<ReadDigest>(async () => [topic('general')]);
  useBulletinReadStore.setState({ lastRead: {} });
  useGroupProjectStore.setState({ projects: [project], loaded: true, loadError: null });
  useRemoteProjectStore.setState({ remoteGroupProjects: { [HOST]: [project] } });
  useAnnexClientStore.setState({ satellites: [] });
  const api = window.clubhouse.groupProject;
  vi.spyOn(api, 'getBulletinDigest').mockImplementation((...args) => digests(...args));
  vi.spyOn(api, 'getAllMessages').mockResolvedValue([]);
  vi.spyOn(api, 'onBulletinChanged').mockImplementation((listener) => {
    localListeners.add(listener);
    return () => { localListeners.delete(listener); };
  });
});

afterEach(() => {
  vi.useRealTimers();
  useAnnexClientStore.setState({ satellites: [] });
  useRemoteProjectStore.setState({ remoteGroupProjects: {} });
});

const remoteAnnex = () => ({
  gpBulletinDigest: (...args: unknown[]) => digests(...args),
  gpBulletinAll: async () => [], gpBulletinTopic: async () => [],
  gpGetRoles: async () => ({ holders: [], revision: 'r' }),
}) as never;

const renderLocalBoard = () => render(<Board satelliteId={null} annex={undefined as never} />);
const renderRemoteBoard = () => render(<Board satelliteId={HOST} annex={remoteAnnex()} />);
const renderLocalCard = () => render(
  <GroupProjectCanvasWidget
    widgetId="w1"
    api={{ context: { mode: 'app', projectId: undefined }, annex: {} } as never}
    metadata={{ groupProjectId: GP }}
    onUpdateMetadata={() => {}}
    size={{ width: 300, height: 200 }}
  />,
);

describe.each([
  { name: 'board', open: renderLocalBoard },
  { name: 'card', open: renderLocalCard },
])('a $name hosted here (#5470)', ({ open }) => {
  it('reads once, then only when told, with no periodic polls', async () => {
    open();
    await wait(0);
    expect(digests).toHaveBeenCalledTimes(1);
    await wait(10 * MINUTE);
    expect(digests).toHaveBeenCalledTimes(1);

    await tellLocal([GP]);
    expect(digests).toHaveBeenCalledTimes(2);
    await tellLocal(['another']);
    expect(digests).toHaveBeenCalledTimes(2);
    await tellLocal(null);
    expect(digests).toHaveBeenCalledTimes(3);
  });

  it('tries a failed read again, then goes quiet, and stops listening once closed', async () => {
    digests.mockRejectedValueOnce(new Error('busy'));
    const { unmount } = open();
    await wait(0);
    expect(digests).toHaveBeenCalledTimes(1);
    await wait(5_000);
    expect(digests).toHaveBeenCalledTimes(2);
    await wait(MINUTE);
    expect(digests).toHaveBeenCalledTimes(2);
    unmount();
    expect(localListeners.size).toBe(0);
  });

  it('polls as before where the change event isn\'t there', async () => {
    Reflect.deleteProperty(window.clubhouse.groupProject, 'onBulletinChanged');
    open();
    await wait(0);
    await wait(MINUTE);
    expect(digests).toHaveBeenCalledTimes(13);
  });
});

describe('a board hosted here (#5470)', () => {
  it('shows what a change brought', async () => {
    renderLocalBoard();
    await wait(0);
    digests.mockResolvedValue([topic('general'), topic('fresh')]);
    await tellLocal([GP]);
    expect(screen.getByText('fresh')).toBeInTheDocument();
  });

  it('changes during a slow read cause one more read, after it', async () => {
    let finish: (value: TopicDigest[]) => void = () => {};
    digests.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderLocalBoard();
    await wait(0);
    await tellLocal([GP]);
    await tellLocal([GP]);
    expect(digests).toHaveBeenCalledTimes(1);
    await act(async () => { finish([topic('old')]); await vi.advanceTimersByTimeAsync(0); });
    expect(digests).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('old')).toBeNull();
  });
});

it('a card counts unread again when its board is read elsewhere (#5470)', async () => {
  renderLocalCard();
  await wait(0);
  await act(async () => {
    useBulletinReadStore.getState().markTopicRead(GP, 'general', '2026-11-15T10:00:00Z');
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(digests).toHaveBeenCalledTimes(2);
});

describe('a board on another computer (#5470)', () => {
  it('asks a newer computer far less than an older one, which is still polled', async () => {
    setHost({});
    const older = renderRemoteBoard();
    await wait(0);
    await wait(MINUTE);
    const polled = digests.mock.calls.length;
    expect(polled).toBe(13);
    older.unmount();

    digests.mockClear();
    setHost({ groupChangeEvents: true });
    renderRemoteBoard();
    await wait(0);
    await wait(MINUTE);
    expect(digests).toHaveBeenCalledTimes(1);
    await tellRemote([GP]);
    expect(digests).toHaveBeenCalledTimes(2);
    expect(digests.mock.calls.length).toBeLessThan(polled);
  });

  it('ignores other boards and other computers', async () => {
    setHost({ groupChangeEvents: true });
    renderRemoteBoard();
    await wait(0);
    await tellRemote(['another']);
    await tellRemote([GP], 'cc:dd');
    expect(digests).toHaveBeenCalledTimes(1);
  });

  it('polls while the computer is away, and reads again when it is back and telling', async () => {
    setHost({ groupChangeEvents: true });
    renderRemoteBoard();
    await wait(0);
    digests.mockClear();
    setHost({ state: 'disconnected' });
    await wait(10_000);
    expect(digests.mock.calls.length).toBeGreaterThanOrEqual(2);

    digests.mockClear();
    setHost({ groupChangeEvents: true });
    await wait(0);
    expect(digests).toHaveBeenCalledTimes(1);
    // The Annex client names every board once its events begin again.
    await tellRemote(null);
    expect(digests).toHaveBeenCalledTimes(2);
    await wait(MINUTE);
    expect(digests).toHaveBeenCalledTimes(2);
  });

  it('pauses fallback polling while document.hidden is true and prevents overlapping slow polls', async () => {
    setHost({});
    let finishSlow!: (value: TopicDigest[]) => void;
    digests.mockImplementationOnce(() => new Promise((resolve) => { finishSlow = resolve; }));
    renderRemoteBoard();
    await wait(0);
    // Still in flight across two poll intervals — no overlapping second poll fires.
    await wait(10_000);
    expect(digests).toHaveBeenCalledTimes(1);
    await act(async () => { finishSlow([topic('general')]); await vi.advanceTimersByTimeAsync(0); });

    const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      digests.mockClear();
      await wait(30_000);
      expect(digests).not.toHaveBeenCalled();

      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      fireEvent(document, new Event('visibilitychange'));
      await wait(0);
      expect(digests).toHaveBeenCalledTimes(1);
    } finally {
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
      else Reflect.deleteProperty(document, 'hidden');
    }
  });
});
