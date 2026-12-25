import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

const fixture = vi.hoisted(() => ({
  home: '', fingerprint: null as string | null, network: false,
  agents: {} as Record<string, Array<{ id: string; parentAgentId?: string }>>, unreadable: new Set<string>(),
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => fixture.home },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('./annex-identity', () => ({
  getIdentity: () => (fixture.fingerprint ? { fingerprint: fixture.fingerprint } : null),
}));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm), readFile: vi.fn(actual.readFile) };
});
vi.mock('./project-store', () => ({
  list: vi.fn(async () => [{ id: 'proj_a', name: 'A', path: '/projects/a' }, { id: 'proj_b', name: 'B', path: '/projects/b' }]),
}));
vi.mock('./agent-config', () => ({
  listDurable: vi.fn(async (projectPath: string) => (fixture.agents[projectPath] ?? []).map(a => ({ ...a, name: a.id }))),
  listDurableChecked: vi.fn(async (projectPath: string) => ({ agents: (fixture.agents[projectPath] ?? []).map(a => ({ ...a, name: a.id })), source: 'primary' })),
  peekDurableConfigsChecked: vi.fn(async (projectPath: string) => (fixture.unreadable.has(projectPath)
    ? { agents: [], readable: false }
    : { agents: fixture.agents[projectPath] ?? [], readable: true })),
}));
vi.mock('./annex-settings', () => ({ networkEnabled: () => fixture.network }));

import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting, getBulletinBoard } from './group-project-bulletin';
import { GroupProjectHostError, groupProjectHost } from './group-project-host';
import type { GroupProjectChange } from '../../shared/group-project-types';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { onAppEvent } from './app-event-bus';
import * as groupChangeSignal from './group-change-signal';
import { clearPairedPeers, seedPairedPeers } from '../../../test/paired-peers-fixture';

const dataDir = () => path.join(fixture.home, '.clubhouse-dev', 'group-projects');
const hostFile = (id: string) => path.join(dataDir(), id, 'host.json');
const membershipFile = (id: string) => path.join(dataDir(), id, 'membership.json');
const FP_A = Array.from({ length: 32 }, () => 'aa').join(':');
const FP_B = Array.from({ length: 32 }, () => 'bb').join(':');

/** Drop every in-memory cache, as a restart would. Files stay. */
async function restart(): Promise<void> {
  await groupProjectRegistry.flush();
  await groupProjectHost.flushBoards();
  groupProjectRegistry._resetForTesting();
  _resetAllBoardsForTesting();
  groupProjectHost._resetForTesting();
}

// Fixture peers stand in for paired computers without a saved peer file: answer each as a saved, pinned pairing.
beforeEach(() => seedPairedPeers());
afterEach(() => clearPairedPeers());
beforeEach(async () => {
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  await fsp.mkdir(cache, { recursive: true });
  fixture.home = await fsp.mkdtemp(path.join(cache, 'group-project-host-'));
  fixture.fingerprint = null;
  fixture.network = false;
  fixture.agents = {};
  fixture.unreadable = new Set();
  bindingManager._resetForTesting();
  groupProjectRegistry._resetForTesting();
  _resetAllBoardsForTesting();
  groupProjectHost._resetForTesting();
});

afterEach(async () => {
  vi.restoreAllMocks();
  // A debounce may already be writing. Drain it before reset forgets its
  // promise and before removal races the writer recreating a directory.
  await groupProjectRegistry.flush();
  await groupProjectHost.flushBoards();
  groupProjectRegistry._resetForTesting();
  _resetAllBoardsForTesting();
  groupProjectHost._resetForTesting();
  await fsp.rm(fixture.home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

it('marks the board changed for every kind of board write, and for none that did nothing (#5470)', async () => {
  const { id } = await groupProjectHost.create('Release');
  const mark = vi.spyOn(groupChangeSignal, 'markBoardChanged');
  const marked = async (write: () => Promise<unknown>) => {
    mark.mockClear();
    await write();
    return mark.mock.calls.length > 0 && mark.mock.calls.every(([ids]) => ids?.length === 1 && ids[0] === id);
  };
  const posted: string[] = [];
  const post = async () => { posted.push((await groupProjectHost.post(id, 'Lead', 'general', 'hello')).id); };
  expect(await marked(post)).toBe(true);
  // A new group project's general channel is already protected.
  expect(await marked(() => groupProjectHost.setTopicProtected(id, 'general', true))).toBe(false);
  expect(await marked(() => groupProjectHost.setTopicProtected(id, 'general', false))).toBe(true);
  expect(await marked(() => groupProjectHost.setTopicProtected(id, 'general', false))).toBe(false);
  expect(await marked(() => groupProjectHost.setTopicProtected(id, 'general', true))).toBe(true);
  expect(await marked(() => groupProjectHost.setTopicProtected(id, 'general', false))).toBe(true);
  expect(await marked(() => groupProjectHost.deleteMessage(id, 'general', posted[0]))).toBe(true);
  expect(await marked(() => groupProjectHost.deleteMessage(id, 'general', 'msg_missing'))).toBe(false);
  await post(); await post();
  expect(await marked(() => groupProjectHost.setRetention(id, 1, 1))).toBe(true);
  await post();
  expect(await marked(() => groupProjectHost.deleteTopic(id, 'general'))).toBe(true);
  await post();
  expect(await marked(() => groupProjectHost.clearAll(id))).toBe(true);
});

describe('group project host: identity and creation', () => {
  it('records this machine as host at creation, by fingerprint when Annex has an identity', async () => {
    fixture.fingerprint = FP_A.toUpperCase();
    const project = await groupProjectHost.create('Release');
    expect(project.host).toEqual({ machine: FP_A });
    expect(project.seq).toBe(1);
    expect(groupProjectHost.isThisMachine(project.host)).toBe(true);
    expect(groupProjectHost.isThisMachine({ machine: FP_B })).toBe(false);
  });

  it('records app-wide empty and project membership choices and exclusions in the creating write', async () => {
    const app = await groupProjectHost.create('App', { membership: { autoJoin: true, includeLinkedComputers: true } });
    expect(await groupProjectHost.getMembership(app.id)).toMatchObject({ membershipPolicy: 'project-3546', autoJoin: false, includeLinkedComputers: false, explicit: [] });
    const project = await groupProjectHost.create('Project', { projectId: 'proj_a', membership: { autoJoin: false, includeLinkedComputers: false, excluded: ['keep-out'] } });
    expect(await groupProjectHost.getMembership(project.id)).toMatchObject({ autoJoin: false, excluded: [{ address: 'keep-out' }] });
    const defaultProject = await groupProjectHost.create('Default', { projectId: 'proj_a' });
    expect((await groupProjectHost.getMembership(defaultProject.id)).autoJoin).toBe(true);
  });

  it('rejects malformed membership choices before creating a registry record', async () => {
    await expect(groupProjectHost.create('Bad', { membership: { autoJoin: 'true', includeLinkedComputers: false } } as never)).rejects.toMatchObject({ code: 'invalid' });
    await expect(groupProjectHost.create('Bad', { membership: { autoJoin: true, includeLinkedComputers: false, excluded: [42] } } as never)).rejects.toMatchObject({ code: 'invalid' });
    expect(await groupProjectHost.list()).toEqual([]);
  });

  it('records a null host with no identity, and legacy records load as this machine', async () => {
    const project = await groupProjectHost.create('Local');
    expect(project.host).toEqual({ machine: null });
    await restart();
    await fsp.writeFile(path.join(dataDir(), 'registry.json'), JSON.stringify([
      { id: 'gp_legacy', name: 'Old', description: '', instructions: '', createdAt: '2026-01-01T00:00:00.000Z', scope: { level: 'app', reach: 'local' }, metadata: {} },
    ]));
    groupProjectRegistry._resetForTesting();
    const legacy = await groupProjectHost.get('gp_legacy');
    expect(legacy).toMatchObject({ host: { machine: null }, seq: 0 });
  });

  it('seeds general and control in the creating change, stamped with its sequence number', async () => {
    const project = await groupProjectHost.create('Seeded');
    const general = await getBulletinBoard(project.id).getTopicMessages('general');
    expect(general).toHaveLength(1);
    expect(general[0].seq).toBe(1);
    expect(getBulletinBoard(project.id).isTopicProtected('control')).toBe(true);
  });

  it('gives ids that differ across machines and never reuses a deleted id', async () => {
    const first = await groupProjectHost.create('One');
    expect(first.id).toMatch(/^gp_\d+_[0-9a-f]{12}$/);
    await groupProjectHost.delete(first.id);
    const second = await groupProjectHost.create('Two');
    expect(second.id).not.toBe(first.id);
  });

  it('refuses ids that would leave the data directory', async () => {
    await expect(groupProjectHost.get('../escape')).rejects.toThrow('Invalid group project id');
    await expect(groupProjectHost.post('a/b', 'x', 'general', 'hi')).rejects.toThrow('Invalid group project id');
  });
});

describe('group project host: sequence numbers', () => {
  it('publishes a board event with the action chain only after the post commits', async () => {
    const project = await groupProjectHost.create('Events');
    const events: unknown[] = [];
    const unsubscribe = onAppEvent((event) => { if (event.type === 'group_project.message_posted') events.push(event); });
    try {
      await groupProjectHost.post(project.id, 'Action', 'updates', 'Ready', { chain: ['action-1'] });
      expect(events).toEqual([expect.objectContaining({ type: 'group_project.message_posted', groupProjectId: project.id, topic: 'updates', chain: ['action-1'] })]);
      await expect(groupProjectHost.post('invalid/id', 'Action', 'updates', 'Rejected')).rejects.toThrow();
      expect(events).toHaveLength(1);
    } finally { unsubscribe(); }
  });
  it('increases with each change, across record, membership and board, and announces each one', async () => {
    const project = await groupProjectHost.create('Seq');
    const changes: GroupProjectChange[] = [];
    groupProjectHost.onChange((change) => changes.push(change));

    await groupProjectHost.update(project.id, { description: 'd' });
    const message = await groupProjectHost.post(project.id, 'alice', 'work', 'hello');
    await groupProjectHost.updateMembership(project.id, (m) => { m.autoJoin = true; });
    await groupProjectHost.setTopicProtected(project.id, 'work', true);

    expect(message.seq).toBe(3);
    expect(changes).toEqual([
      { groupProjectId: project.id, seq: 2, part: 'record' },
      { groupProjectId: project.id, seq: 3, part: 'board' },
      { groupProjectId: project.id, seq: 4, part: 'membership' },
      { groupProjectId: project.id, seq: 5, part: 'board' },
    ]);
    expect((await groupProjectHost.get(project.id))?.seq).toBe(5);
  });

  it('survives restart and keeps increasing', async () => {
    const project = await groupProjectHost.create('Durable');
    await groupProjectHost.post(project.id, 'alice', 'work', 'one');
    await restart();
    expect((await groupProjectHost.get(project.id))?.seq).toBe(2);
    const next = await groupProjectHost.post(project.id, 'alice', 'work', 'two');
    expect(next.seq).toBe(3);
    expect(JSON.parse(await fsp.readFile(hostFile(project.id), 'utf-8'))).toEqual({
      version: 1, seq: 3, boardIncarnation: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
  });

  it('does not count a change that changes nothing', async () => {
    const project = await groupProjectHost.create('Noop');
    await groupProjectHost.setTopicProtected(project.id, 'general', true);
    expect(await groupProjectHost.deleteMessage(project.id, 'general', 'msg_missing')).toBe(false);
    expect(await groupProjectHost.deleteTopic(project.id, 'nowhere')).toBe(false);
    await groupProjectHost.ensureChannels(project.id);
    await groupProjectHost.updateMembership(project.id, () => undefined);
    expect((await groupProjectHost.get(project.id))?.seq).toBe(1);
  });

  it('serializes concurrent writes so every post gets its own number', async () => {
    const project = await groupProjectHost.create('Burst');
    const posts = await Promise.all(Array.from({ length: 10 }, (_, i) => groupProjectHost.post(project.id, 'a', 'work', `m${i}`)));
    expect(posts.map((p) => p.seq).sort((a, b) => a! - b!)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('refuses writes when the sequence state is corrupt, rather than restarting at zero', async () => {
    const project = await groupProjectHost.create('Corrupt');
    await restart();
    await fsp.writeFile(hostFile(project.id), '{not json');
    await expect(groupProjectHost.post(project.id, 'a', 'work', 'x')).rejects.toThrow('could not be read');
    expect(await fsp.readFile(hostFile(project.id), 'utf-8')).toBe('{not json');
  });
});

describe('group project host: crash safety', () => {
  it('leaves the previous sequence state readable when a write fails mid-way, and applies nothing', async () => {
    const project = await groupProjectHost.create('Crash');
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === hostFile(project.id)) throw new Error('disk full');
      await rename(from, to);
    });
    await expect(groupProjectHost.post(project.id, 'a', 'work', 'lost')).rejects.toThrow('disk full');
    expect(JSON.parse(await fsp.readFile(hostFile(project.id), 'utf-8'))).toEqual({
      version: 1, seq: 1, boardIncarnation: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    expect(await getBulletinBoard(project.id).hasTopic('work')).toBe(false);
    vi.restoreAllMocks();
    expect((await groupProjectHost.post(project.id, 'a', 'work', 'kept')).seq).toBe(2);
  });

  it('leaves the previous membership readable when its write fails', async () => {
    const project = await groupProjectHost.create('Members');
    await groupProjectHost.updateMembership(project.id, (m) => {
      m.explicit.push({ address: 'agent_1', kind: 'helper', addedAt: '2026-11-13T00:00:00.000Z', name: 'builder' });
    });
    const before = await fsp.readFile(membershipFile(project.id), 'utf-8');
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === membershipFile(project.id)) throw new Error('power cut');
      await rename(from, to);
    });
    await expect(groupProjectHost.updateMembership(project.id, (m) => { m.explicit = []; })).rejects.toThrow('power cut');
    expect(await fsp.readFile(membershipFile(project.id), 'utf-8')).toBe(before);
    await restart();
    expect((await groupProjectHost.getMembership(project.id)).explicit).toHaveLength(1);
  });

  it('finishes a delete that stopped after its tombstone was saved', async () => {
    const project = await groupProjectHost.create('Half deleted');
    await groupProjectHost.post(project.id, 'a', 'work', 'x');
    await restart();
    const registry = await fsp.readFile(path.join(dataDir(), 'registry.json'), 'utf-8');
    await groupProjectHost.delete(project.id);
    // Simulate the crash: the record and board came back, the tombstone stayed.
    await fsp.writeFile(path.join(dataDir(), 'registry.json'), registry);
    await fsp.mkdir(path.join(dataDir(), project.id), { recursive: true });
    await fsp.writeFile(path.join(dataDir(), project.id, 'bulletin.json'), '{"topics":{}}');
    await restart();
    expect(await groupProjectHost.list()).toEqual([]);
    expect(fs.existsSync(path.join(dataDir(), project.id))).toBe(false);
  });
});

describe('group project host: delete', () => {
  it('reports a failed data removal, and the next start removes the data', async () => {
    const project = await groupProjectHost.create('Stuck');
    await groupProjectHost.flushBoards();
    vi.mocked(fsp.rm).mockRejectedValueOnce(new Error('busy'));
    await expect(groupProjectHost.delete(project.id)).rejects.toThrow('busy');
    expect(fs.existsSync(path.join(dataDir(), project.id))).toBe(true);
    await restart();
    expect(await groupProjectHost.list()).toEqual([]);
    expect(fs.existsSync(path.join(dataDir(), project.id))).toBe(false);
    expect((await groupProjectHost.listTombstones()).map((t) => t.groupProjectId)).toEqual([project.id]);
  });

  it('removes the record, board, membership and sequence state, and leaves a tombstone', async () => {
    fixture.fingerprint = FP_A;
    const project = await groupProjectHost.create('Gone');
    await groupProjectHost.updateMembership(project.id, (m) => { m.autoJoin = true; });
    const changes: GroupProjectChange[] = [];
    groupProjectHost.onChange((c) => changes.push(c));
    const result = await groupProjectHost.delete(project.id);
    expect(result).toMatchObject({ deleted: true, tombstone: { groupProjectId: project.id, host: { machine: FP_A }, seq: 3 } });
    expect(changes).toEqual([{ groupProjectId: project.id, seq: 3, part: 'deleted', project: expect.objectContaining({ id: project.id }) }]);
    expect(fs.existsSync(path.join(dataDir(), project.id))).toBe(false);
    await restart();
    expect(await groupProjectHost.get(project.id)).toBeNull();
    expect((await groupProjectHost.listTombstones()).map((t) => t.groupProjectId)).toEqual([project.id]);
    expect(await groupProjectHost.delete(project.id)).toEqual({ deleted: false });
  });

  it('refuses when the group project changed since the expected sequence number', async () => {
    const project = await groupProjectHost.create('Previewed');
    const previewed = (await groupProjectHost.get(project.id))!.seq!;
    await groupProjectHost.post(project.id, 'a', 'work', 'arrived after the preview');
    const refused = groupProjectHost.delete(project.id, { expectedSeq: previewed });
    await expect(refused).rejects.toBeInstanceOf(GroupProjectHostError);
    await expect(refused).rejects.toMatchObject({ code: 'changed' });
    expect(await groupProjectHost.get(project.id)).not.toBeNull();
  });

  it('holds other writes while an exclusive operation runs, and deletes inside it', async () => {
    const project = await groupProjectHost.create('Locked');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const order: string[] = [];
    const exclusive = groupProjectHost.exclusive(project.id, async ({ seq }) => {
      order.push('exclusive start');
      await gate;
      order.push('exclusive end');
      return groupProjectHost.delete(project.id, { expectedSeq: seq, withinExclusive: true });
    });
    const post = groupProjectHost.post(project.id, 'a', 'work', 'waits').then(() => order.push('post'), () => order.push('post refused'));
    for (let i = 0; i < 16; i++) await Promise.resolve();
    release();
    expect((await exclusive).deleted).toBe(true);
    await post;
    expect(order).toEqual(['exclusive start', 'exclusive end', 'post refused']);
  });
});

describe('group project host: delete in two steps (#3364 cascade)', () => {
  it('hides the group project from every reader at begin, refuses writes, and announces deleted', async () => {
    const project = await groupProjectHost.create('Cascade');
    const changes: GroupProjectChange[] = [];
    groupProjectHost.onChange((c) => changes.push(c));
    const tombstone = await groupProjectHost.beginDelete(project.id, { expectedSeq: 1 });
    expect(tombstone).toMatchObject({ groupProjectId: project.id, seq: 2, state: 'deleting' });
    expect(changes).toEqual([{ groupProjectId: project.id, seq: 2, part: 'deleted', project: expect.objectContaining({ id: project.id }) }]);
    expect(await groupProjectHost.get(project.id)).toBeNull();
    expect(await groupProjectHost.list()).toEqual([]);
    expect(groupProjectRegistry.getSync(project.id)).toBeNull();
    expect(await groupProjectRegistry.peek()).toEqual([]);
    await expect(groupProjectHost.post(project.id, 'a', 'work', 'late')).rejects.toMatchObject({ code: 'not_found' });
    await expect(groupProjectHost.exclusive(project.id, async () => 'x')).rejects.toMatchObject({ code: 'not_found' });
    // The data stays for the cascade until finish.
    expect(fs.existsSync(path.join(dataDir(), project.id))).toBe(true);
    expect((await groupProjectHost.listPendingDeletes()).map((t) => t.groupProjectId)).toEqual([project.id]);
  });

  it('keeps a pending delete hidden and untouched across restart, until its cascade finishes it', async () => {
    const project = await groupProjectHost.create('Recover');
    await groupProjectHost.beginDelete(project.id);
    await restart();
    expect(await groupProjectHost.list()).toEqual([]);
    expect(await groupProjectRegistry.peek({ strict: true })).toEqual([]);
    expect(await groupProjectRegistry.hasRecord(project.id)).toBe(true);
    expect(fs.existsSync(path.join(dataDir(), project.id))).toBe(true);
    const [pending] = await groupProjectHost.listPendingDeletes();
    const done = await groupProjectHost.exclusivePending(pending.groupProjectId, async (tombstone) => {
      expect(tombstone.state).toBe('deleting');
      return groupProjectHost.finishDelete(project.id, { withinExclusive: true });
    });
    expect(done.state).toBe('deleted');
    expect(await groupProjectRegistry.hasRecord(project.id)).toBe(false);
    expect(fs.existsSync(path.join(dataDir(), project.id))).toBe(false);
    expect(await groupProjectHost.listPendingDeletes()).toEqual([]);
    // Repeating is harmless.
    expect((await groupProjectHost.finishDelete(project.id)).state).toBe('deleted');
  });

  it('refuses begin when changed, finish and exclusivePending without a tombstone', async () => {
    const project = await groupProjectHost.create('Refusals');
    await groupProjectHost.post(project.id, 'a', 'work', 'x');
    await expect(groupProjectHost.beginDelete(project.id, { expectedSeq: 1 })).rejects.toMatchObject({ code: 'changed' });
    await expect(groupProjectHost.finishDelete(project.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(groupProjectHost.exclusivePending(project.id, async () => 1)).rejects.toMatchObject({ code: 'not_found' });
    expect(await groupProjectHost.listPendingDeletes()).toEqual([]);
  });
});

describe('group project host: members by address', () => {
  it('keeps two agents with the same name apart, keyed by address', async () => {
    fixture.fingerprint = FP_A;
    const project = await groupProjectHost.create('Names');
    const { membership } = await groupProjectHost.updateMembership(project.id, (m) => {
      m.explicit.push(
        { address: 'agent_1', kind: 'quick', addedAt: '2026-11-13T00:00:00.000Z', name: 'builder' },
        { address: `agent_1@${FP_B}`, kind: 'quick', addedAt: '2026-11-13T00:00:00.000Z', name: 'builder' },
        { address: 'agent_2', kind: 'quick', addedAt: '2026-11-13T00:00:00.000Z', name: 'builder' },
      );
    });
    expect(membership.explicit.map((e) => e.address)).toEqual(['agent_1', `agent_1@${FP_B}`, 'agent_2']);
  });

  it('stores this machine\'s qualified address in its host-relative form and refuses duplicates', async () => {
    fixture.fingerprint = FP_A;
    const project = await groupProjectHost.create('Canonical');
    const { membership } = await groupProjectHost.updateMembership(project.id, (m) => {
      m.excluded.push({ address: `agent_9@${FP_A.toUpperCase()}`, excludedAt: '2026-11-13T00:00:00.000Z' });
    });
    expect(membership.excluded[0].address).toBe('agent_9');
    await expect(groupProjectHost.updateMembership(project.id, (m) => {
      m.excluded.push({ address: 'agent_9', excludedAt: '2026-11-13T00:00:00.000Z' });
    })).rejects.toThrow('twice');
    expect((await groupProjectHost.getMembership(project.id)).excluded).toHaveLength(1);
  });

  it('keeps fields it does not know, for the membership policy to own', async () => {
    const project = await groupProjectHost.create('Policy');
    await groupProjectHost.updateMembership(project.id, (m) => { m.autoJoinOffer = 'pending'; m.futureField = { a: 1 }; });
    await restart();
    expect(await groupProjectHost.getMembership(project.id)).toMatchObject({ autoJoinOffer: 'pending', futureField: { a: 1 } });
  });

  it('gives a second member with the same name its own inbox, and keeps the first one\'s', async () => {
    const project = await groupProjectHost.create('Inboxes');
    const first = await groupProjectHost.ensureInbox(project.id, 'Builder', 'agent_1');
    const second = await groupProjectHost.ensureInbox(project.id, 'Builder', 'agent_2');
    expect(first).toBe('inbox-builder');
    expect(second).toMatch(/^inbox-builder-[0-9a-f]{6}$/);
    expect(await groupProjectHost.ensureInbox(project.id, 'Builder', 'agent_1')).toBe(first);
    await restart();
    expect(await groupProjectHost.inboxFor(project.id, 'Builder', 'agent_2')).toBe(second);
    expect(await groupProjectHost.inboxFor(project.id, 'Builder', 'agent_1')).toBe(first);
  });
});

describe('group project host: review fixes', () => {
  it('lets writes run inside exclusive() with withinExclusive, without deadlocking', async () => {
    const project = await groupProjectHost.create('Exclusive writes');
    const result = await Promise.race([
      groupProjectHost.exclusive(project.id, async ({ seq }) => {
        const message = await groupProjectHost.post(project.id, 'a', 'work', 'inside', { withinExclusive: true });
        await groupProjectHost.update(project.id, { description: 'inside' }, { withinExclusive: true });
        await groupProjectHost.updateMembership(project.id, (m) => { m.autoJoin = true; }, { withinExclusive: true });
        await groupProjectHost.setTopicProtected(project.id, 'work', true, { withinExclusive: true });
        await groupProjectHost.ensureInbox(project.id, 'robin', 'agent_r', { withinExclusive: true });
        return { before: seq, message };
      }),
      new Promise<'deadlock'>((resolve) => setTimeout(() => resolve('deadlock'), 2000)),
    ]);
    expect(result).not.toBe('deadlock');
    expect((result as { message: { seq: number } }).message.seq).toBe(2);
    expect((await groupProjectHost.get(project.id))?.seq).toBe(6);
  });

  it('canonicalizes this machine\'s address for a null-host group project once an identity exists', async () => {
    const project = await groupProjectHost.create('Legacy host');
    expect(project.host).toEqual({ machine: null });
    fixture.fingerprint = FP_A;
    const { membership } = await groupProjectHost.updateMembership(project.id, (m) => {
      m.excluded.push({ address: `agent_9@${FP_A}`, excludedAt: '2026-11-13T00:00:00.000Z' });
    });
    expect(membership.excluded.map((e) => e.address)).toEqual(['agent_9']);
    await expect(groupProjectHost.updateMembership(project.id, (m) => {
      m.excluded.push({ address: 'agent_9', excludedAt: '2026-11-13T00:00:00.000Z' });
    })).rejects.toThrow('twice');
    const first = await groupProjectHost.ensureInbox(project.id, 'Robin', `agent_9@${FP_A}`);
    expect(await groupProjectHost.ensureInbox(project.id, 'Robin', 'agent_9')).toBe(first);
    expect(await groupProjectHost.inboxFor(project.id, 'Robin', 'agent_9')).toBe(first);
  });

  it('answers empty for every board read once a delete begins', async () => {
    const project = await groupProjectHost.create('Read guard');
    const message = await groupProjectHost.post(project.id, 'a', 'work', 'secret');
    expect(await groupProjectHost.readTopic(project.id, 'work')).toHaveLength(1);
    await groupProjectHost.beginDelete(project.id);
    expect(await groupProjectHost.readDigest(project.id)).toEqual([]);
    expect(await groupProjectHost.readTopic(project.id, 'work')).toEqual([]);
    expect(await groupProjectHost.readAll(project.id)).toEqual([]);
    expect(await groupProjectHost.getMessage(project.id, message.id)).toBeNull();
    expect(await groupProjectHost.estimateTrim(project.id, 1, 1)).toBe(0);
  });

  it('takes no number for an update or retention change that changes nothing', async () => {
    const project = await groupProjectHost.create('Quiet', undefined);
    await groupProjectHost.update(project.id, { name: 'Quiet', description: '' });
    await groupProjectHost.setRetention(project.id, 100, 500);
    expect((await groupProjectHost.get(project.id))?.seq).toBe(2);
    await groupProjectHost.setRetention(project.id, 100, 500);
    await groupProjectHost.update(project.id, { metadata: { maxPerTopic: 100 } });
    expect((await groupProjectHost.get(project.id))?.seq).toBe(2);
  });

  it('carries the deleted group project on its deleted change', async () => {
    const project = await groupProjectHost.create('Announced');
    const changes: GroupProjectChange[] = [];
    groupProjectHost.onChange((c) => changes.push(c));
    await groupProjectHost.delete(project.id);
    expect(changes[0]).toMatchObject({ part: 'deleted', project: { id: project.id, name: 'Announced' } });
  });

  it('keeps a delete that finished while another first read of the tombstones was still under way', async () => {
    const { id } = await groupProjectHost.create('Gone');
    await restart();
    const { readFile } = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(fsp.readFile).mockImplementationOnce((async (...args: Parameters<typeof readFile>) => {
      try { return await readFile(...args); } finally { await held; }
    }) as typeof readFile);
    const slow = groupProjectHost.removedGroupProjectIds();
    await groupProjectHost.delete(id);
    finish();
    expect(await slow).toEqual([id]);
    expect(await groupProjectHost.removedGroupProjectIds()).toEqual([id]);
  });

  it('fails closed when the tombstones file is corrupt: lookups hide, listings refuse rather than answer empty', async () => {
    const project = await groupProjectHost.create('Kept');
    await restart();
    await fsp.writeFile(path.join(dataDir(), 'tombstones.json'), '{corrupt');
    // An empty list would make binding reconciliation prune every live membership.
    await expect(groupProjectRegistry.list()).rejects.toThrow('tombstones could not be read');
    expect(groupProjectRegistry.getSync(project.id)).toBeNull();
    expect(await groupProjectRegistry.get(project.id)).toBeNull();
    await expect(groupProjectRegistry.peek()).rejects.toThrow('tombstones could not be read');
    await expect(groupProjectRegistry.peek({ strict: true })).rejects.toThrow('tombstones could not be read');
    await fsp.writeFile(path.join(dataDir(), 'tombstones.json'), '[]');
    groupProjectRegistry._resetForTesting();
    expect((await groupProjectRegistry.list()).map((p) => p.id)).toEqual([project.id]);
  });
});

describe('group project host: #3419 follow-ups', () => {
  it('leaves no unsaved retention limits in effect when the change fails to save', async () => {
    const project = await groupProjectHost.create('Limits');
    for (let i = 0; i < 3; i++) await groupProjectHost.post(project.id, 'a', 'work', `m${i}`);
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === hostFile(project.id)) throw new Error('disk full');
      await rename(from, to);
    });
    await expect(groupProjectHost.setRetention(project.id, 1, 1)).rejects.toThrow('disk full');
    vi.restoreAllMocks();
    // A later post must not prune by the unsaved limits.
    await groupProjectHost.post(project.id, 'a', 'work', 'after');
    expect(await groupProjectHost.readTopic(project.id, 'work')).toHaveLength(4);
  });

  it('fails fast, instead of hanging, when a write inside exclusive() omits withinExclusive', async () => {
    const project = await groupProjectHost.create('Misuse');
    const outcome = await Promise.race([
      groupProjectHost.exclusive(project.id, () => groupProjectHost.post(project.id, 'a', 'work', 'queued behind myself')),
      new Promise<'hang'>((resolve) => setTimeout(() => resolve('hang'), 2000)),
    ]).catch((err: unknown) => err);
    expect(outcome).toBeInstanceOf(GroupProjectHostError);
    expect((outcome as GroupProjectHostError).message).toContain('withinExclusive');
    // Other group projects aren't held, and the queue is free afterwards.
    const other = await groupProjectHost.create('Other');
    await groupProjectHost.exclusive(project.id, () => groupProjectHost.post(other.id, 'a', 'work', 'fine'));
    expect((await groupProjectHost.post(project.id, 'a', 'work', 'after')).seq).toBeGreaterThan(1);
  });

  it('also fails fast for a misused write inside exclusivePending()', async () => {
    const project = await groupProjectHost.create('Pending misuse');
    await groupProjectHost.beginDelete(project.id);
    await expect(groupProjectHost.exclusivePending(project.id, () => groupProjectHost.finishDelete(project.id)))
      .rejects.toThrow('withinExclusive');
    await expect(groupProjectHost.exclusivePending(project.id, () => groupProjectHost.finishDelete(project.id, { withinExclusive: true })))
      .resolves.toMatchObject({ state: 'deleted' });
  });
});

describe('group project host: scope (#3355)', () => {
  const wire = (agentId: string, gpId: string, agentName = agentId) =>
    bindingManager.bind(agentId, { targetId: gpId, targetKind: 'group-project', label: 'GP', agentName });

  it('offers network reach only with Annex Network on and this computer in it, and says why not', async () => {
    expect(groupProjectHost.scopeOptions().network).toEqual({ available: false, reason: expect.stringContaining('Annex Network') });
    await expect(groupProjectHost.create('Net', { scope: { level: 'app', reach: 'network' } })).rejects.toThrow('needs Annex Network');
    fixture.network = true;
    expect(groupProjectHost.scopeOptions().network).toEqual({ available: false, reason: expect.stringContaining('Add a device') });
    const local = await groupProjectHost.create('Local');
    await expect(groupProjectHost.previewScope(local.id, { level: 'app', reach: 'network' })).rejects.toMatchObject({ code: 'network_unavailable' });
    fixture.fingerprint = FP_A;
    expect(groupProjectHost.scopeOptions().network).toEqual({ available: true });
    const shared = await groupProjectHost.create('Net', { scope: { level: 'app', reach: 'network' } });
    expect(shared).toMatchObject({ host: { machine: FP_A }, network: { role: 'host', state: 'online', waitingWrites: 0 } });
    // Sharing a group project made before this computer had an identity names it as host.
    const { project } = await groupProjectHost.setScope(local.id, { level: 'app', reach: 'network' });
    expect(project.host).toEqual({ machine: FP_A });
  });

  it('defaults to the current project from a project, and the app from the app', async () => {
    expect((await groupProjectHost.create('In project', { projectId: 'proj_a' })).scope).toEqual({ level: 'project', projectId: 'proj_a', reach: 'local' });
    expect((await groupProjectHost.create('From app')).scope).toEqual({ level: 'app', reach: 'local' });
  });

  it('shows who would leave when narrowing, and changes nothing', async () => {
    fixture.agents = { '/projects/a': [{ id: 'agent_a' }], '/projects/b': [{ id: 'agent_b' }] };
    const project = await groupProjectHost.create('Wide');
    wire('agent_a', project.id, 'alpha');
    wire('agent_b', project.id, 'beta');
    wire('agent_unknown', project.id, 'mystery');
    const { leaving } = await groupProjectHost.previewScope(project.id, { level: 'project', projectId: 'proj_a', reach: 'local' });
    // An agent whose project isn't known is never counted as leaving.
    expect(leaving).toEqual([{ address: 'agent_b', name: 'beta', projectId: 'proj_b' }]);
    expect((await groupProjectHost.get(project.id))?.scope).toEqual({ level: 'app', reach: 'local' });
    expect(await groupProjectHost.previewScope(project.id, { level: 'app', reach: 'local' })).toMatchObject({ leaving: [] });
  });

  it('applies narrowing only with the reviewed leavers confirmed, then removes them', async () => {
    fixture.agents = { '/projects/a': [{ id: 'agent_a' }], '/projects/b': [{ id: 'agent_b' }] };
    const project = await groupProjectHost.create('Narrow');
    wire('agent_a', project.id);
    wire('agent_b', project.id);
    await groupProjectHost.updateMembership(project.id, (m) => {
      m.explicit.push({ address: 'agent_b', kind: 'helper', addedAt: '2026-11-13T00:00:00.000Z' });
    });
    const narrow = { level: 'project', projectId: 'proj_a', reach: 'local' } as const;
    await expect(groupProjectHost.setScope(project.id, narrow)).rejects.toMatchObject({ code: 'changed' });
    await expect(groupProjectHost.setScope(project.id, narrow, { confirmLeaving: ['agent_a'] })).rejects.toMatchObject({ code: 'changed' });
    expect((await groupProjectHost.get(project.id))?.scope).toEqual({ level: 'app', reach: 'local' });

    const before = (await groupProjectHost.get(project.id))!.seq!;
    const { project: updated, left } = await groupProjectHost.setScope(project.id, narrow, { confirmLeaving: ['agent_b'] });
    expect(updated.scope).toEqual(narrow);
    expect(updated.seq).toBe(before + 1);
    expect(left.map((m) => m.address)).toEqual(['agent_b']);
    expect(bindingManager.getAllBindings().map((b) => b.agentId)).toEqual(['agent_a']);
    const membership = await groupProjectHost.getMembership(project.id);
    expect(membership.explicit).toEqual([]);
    // Excluded, so neither a restore nor a draw brings it back.
    expect(membership.excluded).toEqual([expect.objectContaining({ address: 'agent_b', reason: 'scope' })]);
    expect(await groupProjectHost.admits(project.id, 'agent_b', { restore: true })).toBe(false);
    expect(await groupProjectHost.admits(project.id, 'agent_b')).toBe(false);
    await restart();
    expect((await groupProjectHost.get(project.id))?.scope).toEqual(narrow);
  });

  it('widens without confirmation, and admits only agents in scope', async () => {
    fixture.agents = { '/projects/a': [{ id: 'agent_a' }], '/projects/b': [{ id: 'agent_b' }] };
    const project = await groupProjectHost.create('Admit', { projectId: 'proj_a' });
    expect(await groupProjectHost.admits(project.id, 'agent_a')).toBe(true);
    expect(await groupProjectHost.admits(project.id, 'agent_b')).toBe(false);
    // A new join fails closed when its project can't be known.
    expect(await groupProjectHost.admits(project.id, 'agent_unknown')).toBe(false);
    expect(await groupProjectHost.admits(project.id, `agent_a@${FP_B}`)).toBe(false);
    await groupProjectHost.setScope(project.id, { level: 'app', reach: 'local' });
    expect(await groupProjectHost.admits(project.id, 'agent_b')).toBe(true);
  });
});

describe('group project host: joins fail closed (#3431 review)', () => {
  const wire = (agentId: string, gpId: string, agentName = agentId) =>
    bindingManager.bind(agentId, { targetId: gpId, targetKind: 'group-project', label: 'GP', agentName });

  it('refuses a new join from an unreadable project, but never counts its current members as leaving', async () => {
    fixture.agents = { '/projects/a': [{ id: 'agent_a' }], '/projects/b': [{ id: 'agent_b' }] };
    fixture.unreadable = new Set(['/projects/b']);
    const project = await groupProjectHost.create('Unreadable', { projectId: 'proj_a' });
    expect(await groupProjectHost.admits(project.id, 'agent_b')).toBe(false);
    const wide = await groupProjectHost.create('Wide');
    wire('agent_b', wide.id);
    expect((await groupProjectHost.previewScope(wide.id, { level: 'project', projectId: 'proj_a', reach: 'local' })).leaving).toEqual([]);
  });

  it('admits an explicit member and a restored pair whatever the scope; exclusion blocks restores, scope blocks draws', async () => {
    fixture.agents = { '/projects/a': [{ id: 'agent_a' }], '/projects/b': [{ id: 'agent_b' }, { id: 'agent_c' }] };
    const project = await groupProjectHost.create('Explicit', { projectId: 'proj_a' });
    await groupProjectHost.updateMembership(project.id, (m) => {
      m.explicit.push({ address: 'agent_b', kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
      m.excluded.push({ address: 'agent_a', excludedAt: '2026-11-13T00:00:00.000Z' });
    });
    expect(await groupProjectHost.admits(project.id, 'agent_b')).toBe(true);
    expect(await groupProjectHost.admits(project.id, 'agent_c')).toBe(false);
    expect(await groupProjectHost.admits(project.id, 'agent_c', { restore: true })).toBe(true);
    // A person's exclusion: a stored wire stays refused, but drawing it again (in scope) lifts it.
    expect(await groupProjectHost.admits(project.id, 'agent_a')).toBe(true);
    expect(await groupProjectHost.admits(project.id, 'agent_a', { restore: true })).toBe(false);
    expect(await groupProjectHost.admits('gp_missing', 'agent_a')).toBe(false);
  });

  it('records bound members of project-scoped group projects as explicit, once', async () => {
    fixture.agents = { '/projects/a': [{ id: 'agent_a' }, { id: 'helper_h', parentAgentId: 'agent_a' }], '/projects/b': [{ id: 'agent_b' }] };
    const scoped = await groupProjectHost.create('Scoped', { projectId: 'proj_a' });
    const app = await groupProjectHost.create('App');
    wire('agent_a', scoped.id, 'alpha');
    wire('helper_h', scoped.id, 'helper');
    wire('agent_b', scoped.id, 'beta');
    wire('quick_q', scoped.id, 'quick');
    wire('agent_a', app.id);
    // Group projects from before #3355 have no marker; new ones are marked at creation.
    expect((await groupProjectHost.getMembership(scoped.id)).scopeMembersRecorded).toBe('wire-3355');
    for (const id of [scoped.id, app.id]) await groupProjectHost.updateMembership(id, (m) => { delete m.scopeMembersRecorded; delete m.membershipPolicy; delete m.includeLinkedComputers; m.autoJoin = false; });
    expect(await groupProjectHost.recordScopedWireMembers()).toBe(3);
    const membership = await groupProjectHost.getMembership(scoped.id);
    expect(membership.explicit.map((e) => [e.address, e.kind, e.migratedFrom])).toEqual([
      ['agent_a', 'durable', 'wire-3355'], ['helper_h', 'helper', 'wire-3355'], ['agent_b', 'durable', 'wire-3355'],
    ]);
    expect(membership.scopeMembersRecorded).toBe('wire-3355');
    // The out-of-project member stays: scope only decides new joins.
    expect(await groupProjectHost.admits(scoped.id, 'agent_b')).toBe(true);
    expect((await groupProjectHost.getMembership(app.id)).explicit).toEqual([]);
    // Once: a later bind isn't recorded by a second run.
    wire('agent_c', scoped.id);
    fixture.agents['/projects/a'].push({ id: 'agent_c' });
    expect(await groupProjectHost.recordScopedWireMembers()).toBe(0);
  });
});

describe('group project host: #3431 re-review', () => {
  it('a draw refused for scope is excluded, so its stored wire is refused on restore', async () => {
    fixture.agents = { '/projects/a': [{ id: 'agent_a' }], '/projects/b': [{ id: 'agent_b' }] };
    const project = await groupProjectHost.create('Refused', { projectId: 'proj_a' });
    expect(await groupProjectHost.inScope(project.id, 'agent_b')).toBe(false);
    await groupProjectHost.excludeOutOfScope(project.id, 'agent_b');
    expect(await groupProjectHost.admits(project.id, 'agent_b', { restore: true })).toBe(false);
    expect((await groupProjectHost.getMembership(project.id)).excluded).toEqual([expect.objectContaining({ address: 'agent_b', reason: 'scope' })]);
    expect(await groupProjectHost.inScope(project.id, 'agent_a')).toBe(true);
    expect(await groupProjectHost.inScope(project.id, 'agent_unknown')).toBe(false);
  });

  it('records wire members only for unmanaged group projects from before #3355, and only on a full inventory', async () => {
    fixture.agents = { '/projects/a': [{ id: 'agent_a' }], '/projects/b': [{ id: 'agent_b' }] };
    const managed = await groupProjectHost.create('Managed', { projectId: 'proj_a' });
    const legacy = await groupProjectHost.create('Legacy', { projectId: 'proj_a' });
    const off = await groupProjectHost.create('Off', { projectId: 'proj_a', membership: { autoJoin: false, includeLinkedComputers: false } });
    await groupProjectHost.updateMembership(off.id, (m) => { delete m.scopeMembersRecorded; });
    bindingManager.bind('agent_b', { targetId: off.id, targetKind: 'group-project', label: 'GP' });
    for (const id of [managed.id, legacy.id]) await groupProjectHost.updateMembership(id, (m) => { delete m.scopeMembersRecorded; delete m.membershipPolicy; delete m.includeLinkedComputers; m.autoJoin = false; });
    await groupProjectHost.updateMembership(managed.id, (m) => { m.autoJoin = true; });
    for (const id of [managed.id, legacy.id]) bindingManager.bind('agent_b', { targetId: id, targetKind: 'group-project', label: 'GP' });
    fixture.unreadable = new Set(['/projects/b']);
    expect(await groupProjectHost.recordScopedWireMembers()).toBe(0);
    expect((await groupProjectHost.getMembership(legacy.id)).scopeMembersRecorded).toBeUndefined();
    fixture.unreadable = new Set();
    expect(await groupProjectHost.recordScopedWireMembers()).toBe(1);
    expect((await groupProjectHost.getMembership(managed.id)).explicit).toEqual([]);
    expect((await groupProjectHost.getMembership(off.id)).explicit).toEqual([]);
    expect((await groupProjectHost.getMembership(legacy.id)).explicit.map((e) => e.address)).toEqual(['agent_b']);
  });
});

it('persists a host-relative author address through disk and network snapshots', async () => {
  fixture.fingerprint = FP_A; fixture.network = true;
  const gp = await groupProjectHost.create('Twins', { scope: { level: 'app', reach: 'network' } });
  await groupProjectHost.post(gp.id, 'Twin@Twins', 'general', 'hello', { author: { agentId: 'one', label: 'Twin' } });
  await restart();
  const messages = await groupProjectHost.readTopic(gp.id, 'general');
  expect(messages.at(-1)).toMatchObject({ senderAddress: 'one' });
  const { readSyncResponse } = await import('../../shared/group-project-network');
  const response = await groupProjectHost.networkSnapshot({ v: 1, known: {} });
  expect(readSyncResponse(response, FP_A).projects[0].board.messages.find(m => m.body === 'hello')).toMatchObject({ senderAddress: 'one' });
});

it('serializes simultaneous admissions with a host post and keeps later admissions read-only', async () => {
  fixture.agents['/projects/a'] = [{ id: 'one' }];
  const gp = await groupProjectHost.create('Race', { membership: { autoJoin: false, includeLinkedComputers: false } });
  await groupProjectHost.updateMembership(gp.id, d => {
    d.explicit.push({ address: 'one', kind: 'durable', name: 'One', addedAt: new Date().toISOString() });
  });
  await Promise.all([
    ...Array.from({ length: 10 }, () => groupProjectHost.ensureMemberAdmissions(gp.id, [{ name: 'One', address: 'one' }])),
    groupProjectHost.post(gp.id, 'user', 'general', 'concurrent'),
  ]);
  expect(await groupProjectHost.readTopic(gp.id, 'system')).toHaveLength(1);
  expect(await groupProjectHost.readTopic(gp.id, 'inbox-one')).toHaveLength(1);
  const before = (await groupProjectHost.get(gp.id))!.seq;
  const commit = vi.spyOn(groupProjectHost as unknown as { commit: (...args: unknown[]) => unknown }, 'commit');
  const emit = vi.spyOn(groupProjectHost as unknown as { emit: (...args: unknown[]) => unknown }, 'emit');
  await groupProjectHost.ensureMemberAdmissions(gp.id, [{ name: 'One', address: 'one' }]);
  expect(commit).not.toHaveBeenCalled(); expect(emit).not.toHaveBeenCalled();
  expect((await groupProjectHost.get(gp.id))!.seq).toBe(before);
});

it('drains late coalesced members, rechecks exclusions, and counts only fresh eligible admissions', async () => {
  const ids = ['a', 'b', 'c', 'd', 'excluded', 'late'];
  fixture.agents['/projects/a'] = ids.map(id => ({ id }));
  const gp = await groupProjectHost.create('Coalesced');
  await groupProjectHost.updateMembership(gp.id, d => {
    d.explicit = ids.filter(id => id !== 'late').map(address => ({ address, kind: 'durable', addedAt: 'x' }));
  });
  let entered!: () => void;
  let release!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const get = groupProjectHost.get.bind(groupProjectHost);
  const spy = vi.spyOn(groupProjectHost, 'get').mockImplementationOnce(async id => {
    const result = await get(id);
    entered();
    await gate;
    return result;
  });
  const first = groupProjectHost.ensureMemberAdmissions(gp.id, [...ids.filter(id => id !== 'late'), 'a', 'nonmember'].map(address => ({ name: 'untrusted candidate name', address })));
  await paused;
  await groupProjectHost.updateMembership(gp.id, d => {
    d.excluded.push({ address: 'excluded', excludedAt: 'x' });
    d.explicit.push({ address: 'late', kind: 'durable', addedAt: 'x' });
  });
  const late = groupProjectHost.ensureMemberAdmissions(gp.id, [{ name: 'wrong name', address: 'late' }, { name: 'wrong name', address: 'a' }]);
  const post = groupProjectHost.post(gp.id, 'user', 'general', 'racing admission');
  release();
  try { await Promise.all([first, late, post]); } finally { spy.mockRestore(); }
  const board = getBulletinBoard(gp.id);
  for (const id of ['a', 'b', 'c', 'd', 'late']) {
    expect(await board.inboxOwner(`inbox-${id}`)).toBe(id);
    expect(await groupProjectHost.readTopic(gp.id, `inbox-${id}`)).toHaveLength(1);
  }
  expect(await board.hasTopic('inbox-excluded')).toBe(false);
  expect(await board.hasTopic('inbox-nonmember')).toBe(false);
  expect((await groupProjectHost.readTopic(gp.id, 'system')).map(m => m.body)).toEqual([
    '4 agents joined project "Coalesced"', 'late joined project "Coalesced"',
  ]);
});


it('fails closed for explicit remote admission until its machine is an authenticated network member', async () => {
  const gp = await groupProjectHost.create('Remote');
  const address = `remote@${FP_B}`;
  await groupProjectHost.updateMembership(gp.id, d => { d.explicit.push({ address, name: 'Twin', kind: 'durable', addedAt: 'x' }); });
  const before = (await groupProjectHost.get(gp.id))!.seq;
  const emit = vi.spyOn(groupProjectHost as unknown as { emit: (...args: unknown[]) => unknown }, 'emit');
  await groupProjectHost.ensureMemberAdmissions(gp.id, [{ name: 'Twin', address }]);
  expect(await groupProjectHost.readTopic(gp.id, 'system')).toEqual([]);
  expect((await groupProjectHost.get(gp.id))!.seq).toBe(before);
  expect(emit).not.toHaveBeenCalled();
  groupProjectHost.setNetworkLink({ connected: () => false, isMember: machine => machine === FP_B } as Parameters<typeof groupProjectHost.setNetworkLink>[0]);
  await groupProjectHost.ensureMemberAdmissions(gp.id, [{ address: `remote@${FP_B.toUpperCase()}`, name: 'ignored' }, { address: 'Twin', name: 'Twin' }]);
  expect(await getBulletinBoard(gp.id).inboxOwner('inbox-twin')).toBe(address);
  expect(await groupProjectHost.readTopic(gp.id, 'system')).toHaveLength(1);
  expect(await getBulletinBoard(gp.id).inboxOf('remote')).toBeFalsy();
});

it('keeps excluded and removed admissions read-only after reopening durable host and board records', async () => {
  fixture.agents['/projects/a'] = [{ id: 'one' }, { id: 'two' }];
  const gp = await groupProjectHost.create('Reopen');
  await groupProjectHost.updateMembership(gp.id, d => { d.explicit = ['one', 'two'].map(address => ({ address, kind: 'durable', addedAt: 'x' })); });
  await groupProjectHost.ensureMemberAdmissions(gp.id, ['one', 'two'].map(address => ({ address, name: address })));
  await groupProjectHost.updateMembership(gp.id, d => { d.excluded.push({ address: 'one', excludedAt: 'x' }); d.explicit = d.explicit.filter(e => e.address !== 'two'); });
  await restart();
  const before = await groupProjectHost.readAll(gp.id);
  const commit = vi.spyOn(groupProjectHost as unknown as { commit: (...args: unknown[]) => unknown }, 'commit');
  const emit = vi.spyOn(groupProjectHost as unknown as { emit: (...args: unknown[]) => unknown }, 'emit');
  await groupProjectHost.ensureMemberAdmissions(gp.id, ['one', 'two'].map(address => ({ address, name: address })));
  expect(commit).not.toHaveBeenCalled(); expect(emit).not.toHaveBeenCalled();
  expect(await groupProjectHost.readAll(gp.id)).toEqual(before);
  await groupProjectHost.updateMembership(gp.id, d => { d.excluded = []; d.explicit.push({ address: 'two', kind: 'durable', addedAt: 'again' }); });
  commit.mockClear(); emit.mockClear();
  await groupProjectHost.ensureMemberAdmissions(gp.id, ['one', 'two'].map(address => ({ address, name: address })));
  expect(commit).not.toHaveBeenCalled(); expect(emit).not.toHaveBeenCalled();
  expect(await groupProjectHost.readTopic(gp.id, 'system')).toHaveLength(2);
});


it('skips every ineligible candidate without reserving a sequence or emitting a change', async () => {
  const gp = await groupProjectHost.create('Skipped');
  const before = (await groupProjectHost.get(gp.id))!.seq;
  const reserve = vi.spyOn(groupProjectHost as unknown as { reserveSeq: (...args: unknown[]) => unknown }, 'reserveSeq');
  const emit = vi.spyOn(groupProjectHost as unknown as { emit: (...args: unknown[]) => unknown }, 'emit');
  await groupProjectHost.ensureMemberAdmissions(gp.id, [{ address: 'missing', name: 'Name must not be an address' }]);
  expect(reserve).not.toHaveBeenCalled(); expect(emit).not.toHaveBeenCalled();
  expect((await groupProjectHost.get(gp.id))!.seq).toBe(before);
  expect(await groupProjectHost.readTopic(gp.id, 'system')).toEqual([]);
});

it('does not admit a vouched networkPending desktop before reciprocal membership confirmation', async () => {
  const peers = await import('./annex-peers');
  const { isNetworkComputer } = await import('./annex-agent-calls');
  // This is the state addMember creates for a desktop learned through a
  // network member, before that desktop confirms our certificate/pairing epoch.
  vi.spyOn(peers, 'listPeers').mockReturnValue([{
    fingerprint: FP_B, alias: 'Pending', role: 'member', kind: 'desktop',
    networkPending: true, pairingId: 'unconfirmed-epoch',
    tlsCertificateFingerprint: 'pinned-by-vouch', tlsCertificatePem: 'vouched-cert',
    publicKey: 'vouched-key', pairedAt: '2026-11-17T00:00:00Z', lastSeen: '',
  } as ReturnType<typeof peers.listPeers>[number]]);
  fixture.fingerprint = FP_A;
  fixture.network = true;
  const gp = await groupProjectHost.create('Pending', { scope: { level: 'app', reach: 'network' } });
  const address = `remote@${FP_B}`;
  await groupProjectHost.updateMembership(gp.id, d => {
    d.explicit.push({ address, name: 'Pending', kind: 'durable', addedAt: 'x' });
  });
  // Same provider as mcp-binding-handlers.ts supplies in production.
  groupProjectHost.setNetworkLink({ connected: () => false, isMember: isNetworkComputer } as Parameters<typeof groupProjectHost.setNetworkLink>[0]);
  const before = (await groupProjectHost.get(gp.id))!.seq;
  await groupProjectHost.ensureMemberAdmissions(gp.id, [{ name: 'Pending', address }]);
  expect.soft(await getBulletinBoard(gp.id).inboxOf(address)).toBeFalsy();
  expect.soft((await groupProjectHost.get(gp.id))!.seq).toBe(before);
  expect.soft(await groupProjectHost.readTopic(gp.id, 'system')).toEqual([]);
});

it.each([
  ["a confirmed desktop", {}, true],
  ["a desktop that must pair again (no certificate pin)", { tlsCertificateFingerprint: undefined }, false],
] as const)("admits by confirmed pairing only: %s", async (_label, change, admitted) => {
  const peers = await import("./annex-peers");
  const { isNetworkComputer } = await import("./annex-agent-calls");
  vi.spyOn(peers, "listPeers").mockReturnValue([{
    fingerprint: FP_B, alias: "Desk", role: "member", kind: "desktop", pairingId: "epoch",
    tlsCertificateFingerprint: "pinned", tlsCertificatePem: "cert",
    publicKey: "key", pairedAt: "2026-11-17T00:00:00Z", lastSeen: "", ...change,
  } as ReturnType<typeof peers.listPeers>[number]]);
  fixture.fingerprint = FP_A;
  fixture.network = true;
  const gp = await groupProjectHost.create("Confirmed", { scope: { level: "app", reach: "network" } });
  const address = `desk@${FP_B}`;
  await groupProjectHost.updateMembership(gp.id, d => {
    d.explicit.push({ address, name: "Desk", kind: "durable", addedAt: "x" });
  });
  groupProjectHost.setNetworkLink({ connected: () => false, isMember: isNetworkComputer } as Parameters<typeof groupProjectHost.setNetworkLink>[0]);
  await groupProjectHost.ensureMemberAdmissions(gp.id, [{ name: "Desk", address }]);
  expect(Boolean(await getBulletinBoard(gp.id).inboxOf(address))).toBe(admitted);
  expect((await groupProjectHost.readTopic(gp.id, "system")).length).toBe(admitted ? 1 : 0);
});


it('retains urgent and notification cursor through a real storage restart', async () => {
  const { lastNotified, markNotified } = await import('./group-project-notification-store');
  const gp = await groupProjectHost.create('Urgent');
  const first = await groupProjectHost.post(gp.id, 'sender', 'general', 'seen', { urgent: true });
  await markNotified(gp.id, 'dev', first.seq!);
  const unread = await groupProjectHost.post(gp.id, 'sender', 'general', 'unread', { urgent: true });
  await restart();
  const cursor = await lastNotified(gp.id, 'dev');
  const recovered = (await groupProjectHost.readAll(gp.id)).filter((m) => (m.seq ?? 0) > cursor);
  expect(recovered).toEqual([expect.objectContaining({ id: unread.id, urgent: true })]);
});

it('records provenance for local person and Action posts without putting it on the board', async () => {
  const { isLocalGroupPost } = await import('./group-project-local-origin');
  const gp = await groupProjectHost.create('Origins');
  for (const sender of ['user', 'Group project Action']) {
    const post = await groupProjectHost.post(gp.id, sender, 'general', 'local');
    expect(isLocalGroupPost(gp.id, post.id)).toBe(true);
    expect(post).not.toHaveProperty('localOrigin');
  }
});

it('announces only confirmed departures, preserving scope-only omissions', async () => {
  const gp = await groupProjectHost.create('Departures');
  await groupProjectHost.updateMembership(gp.id, (m) => { m.explicit.push({ address: 'dev', kind: 'helper', addedAt: 'now' }); });
  const changes: GroupProjectChange[] = [];
  const stop = groupProjectHost.onChange((c) => changes.push(c));
  try {
    await groupProjectHost.updateMembership(gp.id, (m) => { m.explicit = []; m.excluded.push({ address: 'dev', excludedAt: 'now', reason: 'scope' }); });
    expect(changes.at(-1)?.departed).toBeUndefined();
    await groupProjectHost.updateMembership(gp.id, (m) => { m.excluded = []; m.explicit.push({ address: 'dev', kind: 'helper', addedAt: 'again' }); });
    await groupProjectHost.updateMembership(gp.id, (m) => { m.explicit = []; });
    expect(changes.at(-1)?.departed).toEqual(['dev']);
    await groupProjectHost.updateMembership(gp.id, (m) => { m.excluded.push({ address: 'other', excludedAt: 'now' }); });
    expect(changes.at(-1)?.departed).toEqual(['other']);
  } finally { stop(); }
});

it('cannot set housekeeping through public post options for person or agent authors (#3771)', async () => {
  const gp = await groupProjectHost.create('Provenance');
  for (const author of [{ label: 'user' }, { agentId: 'system', label: 'system' }]) {
    const untrustedOptions = { author, housekeeping: true };
    const message = await groupProjectHost.post(gp.id, 'system', 'general', 'authored', untrustedOptions);
    expect(message).toMatchObject({ sender: 'system', housekeeping: false });
    await restart();
    expect(await groupProjectHost.getMessage(gp.id, message.id)).toMatchObject({ sender: 'system', housekeeping: false });
  }
});
