/**
 * Outcomes of changes made on a copy of a network group project (#3550), with
 * two desktops in one process: each runs its own host service, registry and
 * board, with its own home folder and identity, and requests between them go
 * through JSON and the validators the wire uses. A test can take the host
 * offline, or lose an answer after the host has applied the write.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { syncBuiltinESMExports } from 'module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedPairedPeers } from '../../../test/paired-peers-fixture';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { readSyncResponse, readWriteRequest, readWriteResponse, readSyncRequest } from '../../shared/group-project-network';
import type { GroupProjectNetworkRefusal, GroupProjectOperation } from '../../shared/group-project-types';

interface Machine {
  name: string;
  fp: string;
  home: string;
  projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }>;
  host?: typeof import('./group-project-host');
  registry?: typeof import('./group-project-registry');
  bulletin?: typeof import('./group-project-bulletin');
  membership?: typeof import('./group-project-membership');
  delivery?: typeof import('./group-project-delivery');
  persisted?: typeof import('./persisted-bindings');
  bindings?: typeof import('./clubhouse-mcp/binding-manager');
  pairing?: typeof import('./pairing-bindings');
  incarnation?: typeof import('./annex-pairing-incarnation');
}

const world = vi.hoisted(() => ({
  als: null as unknown as AsyncLocalStorage<{ home: string; fp: string; projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }> }>,
  fallbackHome: '',
  links: [] as Array<Array<{ machine: string; projectId: string }>>,
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => world.als?.getStore()?.home ?? world.fallbackHome } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('./annex-identity', () => ({ getIdentity: () => (world.als?.getStore() ? { fingerprint: world.als.getStore()!.fp } : null) }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => true }));
const projectsHere = () => world.als?.getStore()?.projects ?? [];
vi.mock('./project-store', () => ({
  list: vi.fn(async () => projectsHere().map(({ id, name, path }) => ({ id, name, path }))),
  onProjectsChanged: vi.fn(() => () => undefined),
}));
vi.mock('./project-links-store', () => ({ projectLinksStore: () => ({ groups: () => world.links, onChange: () => () => {} }) }));
vi.mock('./annex-client', () => ({
  getSatellites: () => machines.filter((m) => m.fp !== world.als?.getStore()?.fp).map((m) => ({
    fingerprint: m.fp, alias: m.name, state: down.has(m.name) ? 'disconnected' : 'connected',
    snapshot: { projects: m.projects, agents: Object.fromEntries((m.projects ?? []).map((p) => [p.id, p.agents])), quickAgents: {} },
  })),
  onSatelliteSnapshot: () => () => {},
}));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: () => new Map() }));
vi.mock('./canvas-store-reader', () => ({ readAllCanvasStores: async () => [] }));
vi.mock('./canvas-wire-source', () => ({ canvasWireBindingSource: { id: 'canvas-wires', collect: async () => [], inspect: async () => [] } }));
vi.mock('./agent-config', () => ({
  listDurable: vi.fn(async (projectPath: string) => (projectsHere().find((p) => p.path === projectPath)?.agents ?? [])
    .map((a) => ({ ...a, color: 'emerald', createdAt: '2026-01-01T00:00:00.000Z' }))),
  listDurableChecked: vi.fn(async (projectPath: string) => ({ agents: (projectsHere().find((p) => p.path === projectPath)?.agents ?? [])
    .map((a) => ({ ...a, color: 'emerald', createdAt: '2026-01-01T00:00:00.000Z' })), source: 'primary' })),
  onAgentConfigChanged: vi.fn(() => () => undefined),
  peekDurableConfigsChecked: vi.fn(async (projectPath: string) => ({ agents: projectsHere().find((p) => p.path === projectPath)?.agents ?? [], readable: true })),
  projectKey: vi.fn(async (projectPath: string) => projectsHere().find((p) => p.path === projectPath)?.key ?? 'unknown'),
}));

const fp = (n: string) => Array.from({ length: 32 }, () => n).join(':');
const A: Machine = { name: 'Desk', fp: fp('aa'), home: '' };
const B: Machine = { name: 'Studio', fp: fp('bb'), home: '' };
const machines = [A, B];
const byFp = (f: string) => machines.find((m) => m.fp === f.toLowerCase())!;
const down = new Set<string>();
const refusals: Array<{ on: string; refusal: GroupProjectNetworkRefusal }> = [];
/** Writes to apply on the host and then fail to answer, as a dropped connection does. */
let loseAnswers = 0;

/** Run as a machine: its home, its identity, its modules. */
function as<T>(m: Machine, fn: (host: Machine['host'] & object) => Promise<T>): Promise<T> {
  return world.als.run({ home: m.home, fp: m.fp, projects: m.projects }, () => fn(m.host!));
}

const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));

function linkFor(self: Machine) {
  return {
    connected: (machine: string) => !down.has(byFp(machine).name) && !down.has(self.name),
    isMember: (machine: string) => machines.some((m) => m.fp === machine.toLowerCase()),
    machineName: (machine: string) => byFp(machine).name,
    sync: async (machine: string, request: unknown) => {
      if (!linkFor(self).connected(machine)) throw new Error('Satellite not connected');
      const other = byFp(machine);
      const body = await as(other, (h) => h.groupProjectHost.networkSnapshot(readSyncRequest(wire(request))));
      return readSyncResponse(wire(body), other.fp);
    },
    memberToolsSupport: async (): Promise<boolean | null> => true,
    sendWrites: async (machine: string, writes: unknown[]) => {
      if (!linkFor(self).connected(machine)) throw new Error('Satellite not connected');
      const other = byFp(machine);
      const body = await as(other, (h) => h.groupProjectHost.applyRemoteWrites(self.fp, readWriteRequest(wire({ v: 1, writes }))));
      if (loseAnswers > 0) { loseAnswers -= 1; throw new Error('connection dropped after the host applied the write'); }
      return readWriteResponse(wire(body));
    },
    notifyRefusal: (refusal: GroupProjectNetworkRefusal) => { refusals.push({ on: self.name, refusal }); },
  };
}

beforeEach(async () => {
  world.als = new AsyncLocalStorage();
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  await fsp.mkdir(cache, { recursive: true });
  world.fallbackHome = await fsp.mkdtemp(path.join(cache, 'gp-net-none-'));
  down.clear(); world.links = []; loseAnswers = 0;
  refusals.length = 0;
  A.projects = [{ id: 'proj_a', name: 'App', path: '/a/app', key: 'github.com/org/app', agents: [{ id: 'lead', name: 'lead' }] }];
  B.projects = [
    { id: 'proj_b', name: 'App', path: '/b/app', key: 'github.com/org/app', agents: [{ id: 'builder', name: 'builder' }] },
    { id: 'proj_c', name: 'Other', path: '/b/other', key: 'github.com/org/other', agents: [{ id: 'stranger', name: 'stranger' }] },
  ];
  for (const m of machines) {
    m.home = await fsp.mkdtemp(path.join(cache, `gp-net-${m.name}-`));
    vi.resetModules();
    m.host = await import('./group-project-host');
    m.registry = await import('./group-project-registry');
    m.bulletin = await import('./group-project-bulletin');
    m.membership = await import('./group-project-membership');
    m.delivery = await import('./group-project-delivery');
    m.persisted = await import('./persisted-bindings');
    m.bindings = await import('./clubhouse-mcp/binding-manager');
    m.pairing = await import('./pairing-bindings');
    m.incarnation = await import('./annex-pairing-incarnation');
    m.host.groupProjectHost.setNetworkLink(linkFor(m));
    // These machines stand in for paired computers without a saved peer file: answer each as a saved, pinned pairing.
    await seedPairedPeers(() => m.fp);
  }
});

afterEach(async () => {
  for (const m of machines) {
    await as(m, async (h) => { await h.groupProjectHost.flushRegistry(); await h.groupProjectHost.flushBoards(); });
    m.host!.groupProjectHost._resetForTesting();
    m.registry!.groupProjectRegistry._resetForTesting();
    m.membership!._resetMembershipForTesting();
    m.delivery!._resetDeliveryForTesting();
    m.persisted!._resetPersistedBindingSourcesForTesting();
    m.bindings!.bindingManager._resetForTesting();
    await fsp.rm(m.home, { recursive: true, force: true });
  }
  await fsp.rm(world.fallbackHome, { recursive: true, force: true });
});

const network = { scope: { level: 'app', reach: 'network' } } as const;

async function sharedProject(): Promise<string> {
  const project = await as(A, (h) => h.groupProjectHost.create('Launch', network));
  await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
  return project.id;
}

const operations = (m: Machine, id: string) => as(m, (h) => h.groupProjectHost.operations(id));
const ofKind = (list: GroupProjectOperation[], op: string) => list.filter((o) => o.op === op);
const outboxIds = async (m: Machine): Promise<string[]> => {
  const file = path.join(m.home, '.clubhouse-dev', 'group-projects', 'network-outbox.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf-8')) as { items: Array<{ id: string }> }).items.map((i) => i.id) : [];
};
const asMember = async (id: string) => {
  await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => {
    m.explicit.push({ address: `agent_b@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
  }));
};
const agentB = { agentId: 'agent_b', label: 'builder@Studio' };
/** The next write of this computer's file fails, as a power cut would leave it. */
const failRenameOf = (m: Machine, name: string, times = 1, skip = 0) => {
  const rename = fs.promises.rename;
  let left = times;
  return vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (left > 0 && String(to).startsWith(m.home) && path.basename(String(to)) === name) {
      if (skip > 0) skip -= 1;
      else { left -= 1; throw new Error('power cut'); }
    }
    await rename(from, to);
  });
};
const ringIds = (m: Machine): string[] => (JSON.parse(fs.readFileSync(path.join(m.home, '.clubhouse-dev', 'group-projects', 'network-operations.json'), 'utf-8')) as { items: Array<{ id: string }> }).items.map((i) => i.id);

describe('queued, applied and refused outcomes for changes made on a copy (#3550)', () => {
  it('a change made with the host connected is applied, and says so under its own id', async () => {
    const id = await sharedProject();
    await as(B, (h) => h.groupProjectHost.setTopicProtected(id, 'work', true, { author: { label: 'user' } }));
    const { operations: list, omittedQueued } = await operations(B, id);
    expect(omittedQueued).toBe(0);
    expect(list).toEqual([expect.objectContaining({ groupProjectId: id, op: 'setTopicProtected', section: 'cleanup', outcome: { status: 'applied' }, author: { label: 'user' } })]);
    expect(await outboxIds(B)).toEqual([]);
  });

  it('offline: queued with who it waits for and since when; on reconnect the same id is applied', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.update(id, { description: 'while away' }, { author: { label: 'user' } }));
    await as(B, (h) => h.groupProjectHost.deleteTopic(id, 'general', { author: { label: 'user' } }));
    const waiting = await operations(B, id);
    expect(waiting.operations.map((o) => [o.op, o.section, o.outcome.status])).toEqual([['update', 'details', 'queued'], ['deleteTopic', 'cleanup', 'queued']]);
    expect(waiting.operations[0].outcome).toEqual({ status: 'queued', waitingFor: 'Desk', since: waiting.operations[0].since });
    // The operation's id is the outbox entry's own: the one the host recognizes a replay by.
    const queuedIds = await outboxIds(B);
    expect(waiting.operations.map((o) => o.id)).toEqual(queuedIds);
    // Nothing applied on the host, and the copy has not changed.
    expect((await as(A, (h) => h.groupProjectHost.get(id)))!.description).toBe('');

    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    const answered = await operations(B, id);
    expect(answered.operations.map((o) => o.id)).toEqual(queuedIds);
    expect(answered.operations.map((o) => o.outcome.status)).toEqual(['applied', 'applied']);
    expect(await outboxIds(B)).toEqual([]);
    expect((await as(A, (h) => h.groupProjectHost.get(id)))!.description).toBe('while away');
  });

  it('claim persistence: a connected enqueue stays truthfully queued when its pre-send claim cannot be saved', async () => {
    const id = await sharedProject(), sendWrites = vi.fn(linkFor(B).sendWrites);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    const fault = failRenameOf(B, 'network-outbox.json', 1, 1); // Enqueue commits, claim replacement fails.
    let result: unknown;
    try { result = await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'queued after claim failure', { author: { label: 'user' } })); }
    finally { fault.mockRestore(); }
    expect(result!).toHaveProperty('pending'); expect(sendWrites).not.toHaveBeenCalled();
    const [originalId] = await outboxIds(B); expect(originalId).toBeTruthy();
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: originalId, outcome: expect.objectContaining({ status: 'queued' }) })]);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledOnce();
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: originalId, outcome: { status: 'applied' } })]);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(post => post.body)).toEqual(['queued after claim failure']);
  });

  it('claim persistence: queued flush failure preserves the durable original id across restart and sends it once later', async () => {
    const id = await sharedProject(); down.add('Desk');
    await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'queued flush later', { author: { label: 'user' } }));
    const [originalId] = await outboxIds(B); down.delete('Desk');
    const sendWrites = vi.fn(linkFor(B).sendWrites); B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    const fault = failRenameOf(B, 'network-outbox.json');
    try { await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); } finally { fault.mockRestore(); }
    expect(sendWrites).not.toHaveBeenCalled(); expect(await outboxIds(B)).toEqual([originalId]);
    expect((await operations(B, id)).operations[0].outcome.status).toBe('queued');
    B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledOnce(); expect(await outboxIds(B)).toEqual([]);
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: originalId, outcome: { status: 'applied' } })]);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(post => post.body)).toEqual(['queued flush later']);
  });

  it('claim persistence: failure before the enqueue commits still fails and leaves no later send', async () => {
    const id = await sharedProject(), sendWrites = vi.fn(linkFor(B).sendWrites);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites }); const fault = failRenameOf(B, 'network-outbox.json');
    try { await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'never queued', { author: { label: 'user' } }))).rejects.toThrow('power cut'); }
    finally { fault.mockRestore(); }
    expect(await outboxIds(B)).toEqual([]); expect((await operations(B, id)).operations).toEqual([]);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(sendWrites).not.toHaveBeenCalled();
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
  });

  it('claim persistence: an unacknowledged committed marker stays unknown in-process and after reopen without automatic sends', async () => {
    const id = await sharedProject(), sendWrites = vi.fn(linkFor(B).sendWrites);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    const rename = fs.promises.rename; let writes = 0;
    const fault = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (String(to).startsWith(B.home) && path.basename(String(to)) === 'network-outbox.json' && ++writes === 2) throw new Error('claim acknowledgement lost');
    });
    try { await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'claimed but not dispatched', { author: { label: 'user' } }))).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { fault.mockRestore(); }
    expect(sendWrites).not.toHaveBeenCalled(); const [originalId] = await outboxIds(B);
    // Reconnect in the same process FIRST: the old cache must not erase a committed claim.
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).not.toHaveBeenCalled(); expect(await outboxIds(B)).toEqual([originalId]);
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: originalId, outcome: expect.objectContaining({ status: 'unknown' }) })]);
    B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: originalId, outcome: expect.objectContaining({ status: 'unknown' }) })]);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).not.toHaveBeenCalled(); expect(await outboxIds(B)).toEqual([originalId]);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
  });

  it('claim persistence: a committed flush claim with a lost acknowledgement cannot send again in-process or after reopen', async () => {
    const id = await sharedProject(); down.add('Desk');
    await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'flush claim acknowledgement lost', { author: { label: 'user' } }));
    const [originalId] = await outboxIds(B); down.delete('Desk');
    const sendWrites = vi.fn(linkFor(B).sendWrites); B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    const rename = fs.promises.rename; let lost = false;
    const fault = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (!lost && String(to).startsWith(B.home) && path.basename(String(to)) === 'network-outbox.json') {
        lost = true; throw new Error('flush claim acknowledgement lost');
      }
    });
    try { await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); } finally { fault.mockRestore(); }
    for (const reopen of [false, true]) {
      if (reopen) { B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites }); }
      await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
      expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: originalId, outcome: expect.objectContaining({ status: 'unknown' }) })]);
      expect(sendWrites).not.toHaveBeenCalled(); expect(await outboxIds(B)).toEqual([originalId]);
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    }
  });

  it.each(['corrupt', 'missing'])('claim persistence: failed authoritative reload (%s primary) refuses the stale unsent cache', async mode => {
    const id = await sharedProject(), sendWrites = vi.fn(linkFor(B).sendWrites);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    const rename = fs.promises.rename, file = path.join(B.home, '.clubhouse-dev', 'group-projects', 'network-outbox.json');
    let writes = 0, committed = '';
    const fault = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (String(to) === file && ++writes === 2) {
        committed = await fsp.readFile(file, 'utf-8');
        if (mode === 'missing') await fsp.unlink(file);
        else await fsp.writeFile(file, '{unreadable primary');
        throw new Error('claim acknowledgement lost and primary unavailable');
      }
    });
    let originalId: string;
    try {
      await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'reload unavailable', { author: { label: 'user' } }))).rejects.toMatchObject({ code: 'outcome_unknown' });
      originalId = (JSON.parse(committed) as { items: Array<{ id: string }> }).items[0].id;
      expect(originalId).toBeTruthy();
      for (let i = 0; i < 2; i++) await expect(as(B, h => h.groupProjectHost.flushOutbox(A.fp))).rejects.toThrow();
      expect(sendWrites).not.toHaveBeenCalled();
    } finally { fault.mockRestore(); if (committed) await fsp.writeFile(file, committed); }
    for (const reopen of [false, true]) {
      if (reopen) { B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites }); }
      await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
      expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: originalId!, outcome: expect.objectContaining({ status: 'unknown' }) })]);
      expect(sendWrites).not.toHaveBeenCalled(); expect(await outboxIds(B)).toEqual([originalId!]);
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    }
  });

  it.each([false, true])('#4111 typed transport indeterminate=%s keeps definite non-dispatch queued and possible dispatch unknown', async indeterminate => {
    const id = await sharedProject(), { ControlRequestError } = await import('./annex-control');
    const sendWrites = vi.fn(linkFor(B).sendWrites).mockRejectedValueOnce(new ControlRequestError('transport_unavailable', indeterminate, 'original-transport-id'));
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    const operation = as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'typed transport boundary', { author: { label: 'user' } }));
    if (indeterminate) await expect(operation).rejects.toMatchObject({ code: 'outcome_unknown' });
    else expect(await operation).toHaveProperty('pending');
    const [originalId] = await outboxIds(B);
    expect((await operations(B, id)).operations[0]).toMatchObject({ id: originalId, outcome: { status: indeterminate ? 'unknown' : 'queued' } });
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(indeterminate ? 1 : 2);
    expect((await operations(B, id)).operations[0]).toMatchObject({ id: originalId, outcome: { status: indeterminate ? 'unknown' : 'applied' } });
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).length).toBe(indeterminate ? 0 : 1);
  });

  // The direct route's failures since #4406, as requestSatelliteRaw builds them: a refused connection
  // keeps the socket's message and is not indeterminate; a reset after the write was sent is.
  it.each([
    ['a connection refused before the write was sent', false, 'connect ECONNREFUSED 127.0.0.1:9443'],
    ['a reset after the write was sent', true, 'aborted'],
  ])('#4406 direct route: %s', async (_name, indeterminate, message) => {
    const id = await sharedProject(), { ControlRequestError } = await import('./annex-control');
    const direct = Object.assign(new ControlRequestError('transport_unavailable', indeterminate, 'direct-request-id'), { message });
    const sendWrites = vi.fn(linkFor(B).sendWrites).mockRejectedValueOnce(direct);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    const operation = as(B, h => h.groupProjectHost.post(id, 'user', 'work', `direct ${message}`, { author: { label: 'user' } }));
    if (indeterminate) await expect(operation).rejects.toMatchObject({ code: 'outcome_unknown' });
    else expect(await operation).toHaveProperty('pending');
    const [originalId] = await outboxIds(B);
    expect((await operations(B, id)).operations[0]).toMatchObject({ id: originalId, outcome: { status: indeterminate ? 'unknown' : 'queued' } });
    // Queued again: the next flush sends it once. Unknown: it is never sent again on its own.
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(indeterminate ? 1 : 2);
    expect((await operations(B, id)).operations[0]).toMatchObject({ id: originalId, outcome: { status: indeterminate ? 'unknown' : 'applied' } });
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).length).toBe(indeterminate ? 0 : 1);
  });

  it('a queued write whose answer was lost settles through an exact host record without another POST', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'once', { author: { label: 'user' } }));
    const [queuedId] = await outboxIds(B);
    down.delete('Desk');
    const events: string[] = [];
    await as(B, async (h) => { h.groupProjectHost.onOperationsChanged((group) => events.push(group)); });

    // The host applies it and the answer never arrives; the write stays in the outbox.
    loseAnswers = 1;
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    expect(await outboxIds(B)).toEqual([]);
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: queuedId, outcome: { status: 'applied' } })]);

    const sendWrites = vi.fn(linkFor(B).sendWrites);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    // Read reconciliation identified the original post; reconnect never resends it.
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).not.toHaveBeenCalled();
    const final = (await operations(B, id)).operations;
    expect(final).toEqual([expect.objectContaining({ id: queuedId, outcome: { status: 'applied' } })]);
    const ring = JSON.parse(fs.readFileSync(path.join(B.home, '.clubhouse-dev', 'group-projects', 'network-operations.json'), 'utf-8')) as { items: Array<{ id: string }> };
    expect(ring.items.filter((i) => i.id === queuedId)).toHaveLength(1);
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['once']);
    expect(events.length).toBeGreaterThan(0);
  });

  it('a crash after the answer is settled but before claim removal: Applied shows, and restart cleans up without POST', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'once', { author: { label: 'user' } }));
    const [queuedId] = await outboxIds(B);
    down.delete('Desk');

    const spy = failRenameOf(B, 'network-outbox.json', 1, 1);
    await expect(as(B, (h) => h.groupProjectHost.flushOutbox(A.fp))).rejects.toThrow('power cut');
    spy.mockRestore();
    // The host applied it and the status was settled; the write is still in the outbox.
    expect(await outboxIds(B)).toEqual([queuedId]);
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: queuedId, outcome: { status: 'applied' } })]);

    // Restart uses the durable answer and never sends the claimed operation again.
    B.host!.groupProjectHost._resetForTesting();
    const sendWrites = vi.fn(linkFor(B).sendWrites);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: queuedId, outcome: { status: 'applied' } })]);
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).not.toHaveBeenCalled();
    expect(await outboxIds(B)).toEqual([]);
    expect(ringIds(B)).toEqual([queuedId]);
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: queuedId, outcome: { status: 'applied' } })]);
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['once']);
  });

  it('a replayed membership write the host applied, except for what could not be attributed, is applied with one refusal-list entry', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => {
      m.explicit.push({ address: `agent_b@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z', name: 'builder' });
      // What an older build queued: an agent named by a bare id that is not one of this computer's.
      m.disabledTools = { ...m.disabledTools, ghost: ['broadcast'] };
    }));
    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).explicit.map((e) => e.address)).toEqual([`agent_b@${B.fp}`]);
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ op: 'membership', outcome: { status: 'applied' } })]);
    const shown = (await as(B, (h) => h.groupProjectHost.get(id)))!.network!.refusals;
    expect(shown).toEqual([expect.objectContaining({ op: 'membership', reason: expect.stringContaining('ghost') })]);
  });

  it('a crash while refusing expired changes refuses them once, whichever side of the outbox it fell on', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.update(id, { name: 'Late' }, { author: { label: 'user' } }));
    down.delete('Desk');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 + 1000 });
    try {
      const spy = failRenameOf(B, 'network-outbox.json');
      await expect(as(B, (h) => h.groupProjectHost.flushOutbox(A.fp))).rejects.toThrow('power cut');
      spy.mockRestore();
      // Refused before it left the outbox, so the crash lost nothing: it is refused again on the next flush, once.
      expect(await outboxIds(B)).toHaveLength(1);
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    } finally {
      vi.useRealTimers();
    }
    expect(await outboxIds(B)).toEqual([]);
    expect((await as(B, (h) => h.groupProjectHost.get(id)))!.network!.refusals).toHaveLength(1);
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ outcome: { status: 'refused', reason: expect.stringContaining('more than a day') } })]);
    expect(refusals).toHaveLength(1);
  });

  it('membership changed meanwhile: the host refuses the queued post, and the same id is refused in both lists', async () => {
    const id = await sharedProject();
    await asMember(id);
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'queued while a member', { author: agentB }));
    // The host removes the agent while it is away.
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.explicit = []; }));
    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    const all = (await operations(B, id)).operations;
    // The agent's own join was applied when made; only the post is refused.
    expect(all.map((o) => [o.op, o.outcome.status])).toEqual([['membership', 'applied'], ['post', 'refused']]);
    const refused = ofKind(all, 'post')[0];
    expect(refused).toMatchObject({ op: 'post', section: 'posts', outcome: { status: 'refused', reason: expect.stringContaining('member') } });
    // The existing refusal list is unchanged and keyed by the same id.
    const shown = (await as(B, (h) => h.groupProjectHost.get(id)))!.network!.refusals;
    expect(shown).toEqual([expect.objectContaining({ id: refused.id, op: 'post', reason: expect.stringContaining('member') })]);
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work')))).toEqual([]);
  });

  it('a change refused while the host is online is refused at once, and recorded as refused', async () => {
    const id = await sharedProject();
    await expect(as(B, (h) => h.groupProjectHost.post(id, 'user', 'system', 'nope', { author: { label: 'user' } }))).rejects.toMatchObject({ code: 'refused' });
    const [only] = (await operations(B, id)).operations;
    expect(only).toMatchObject({ op: 'post', outcome: { status: 'refused', reason: expect.stringContaining('reserved') } });
    // Not a deferred refusal: the refusal list is for what the host refused later.
    expect((await as(B, (h) => h.groupProjectHost.get(id)))!.network!.refusals).toEqual([]);
  });

  it('expiry: a change waiting more than a day is refused as it always was, and says so', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.update(id, { name: 'Late' }, { author: { label: 'user' } }));
    down.delete('Desk');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 + 1000 });
    try {
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
      const [expired] = (await operations(B, id)).operations;
      expect(expired).toMatchObject({ op: 'update', outcome: { status: 'refused', reason: expect.stringContaining('more than a day') } });
    } finally {
      vi.useRealTimers();
    }
    expect((await as(A, (h) => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect((await as(B, (h) => h.groupProjectHost.get(id)))!.network!.refusals).toHaveLength(1);
  });

  it('a full queue refuses the new change, keeps the waiting ones, and bounds what is read', async () => {
    const id = await sharedProject();
    down.add('Desk');
    for (let n = 0; n < 200; n++) await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', `m${n}`, { author: { label: 'user' } }));
    await expect(as(B, (h) => h.groupProjectHost.deleteMessage(id, 'work', 'msg_x', { author: { label: 'user' } }))).rejects.toMatchObject({ code: 'queue_full' });
    const read = await operations(B, id);
    expect(ofKind(read.operations, 'post').filter((o) => o.outcome.status === 'queued')).toHaveLength(50);
    expect(read.omittedQueued).toBe(150);
    expect(ofKind(read.operations, 'deleteMessage')).toEqual([expect.objectContaining({ section: 'cleanup', outcome: { status: 'refused', reason: expect.stringContaining('Too many changes') } })]);
    expect(await outboxIds(B)).toHaveLength(200);
  }, 60_000); // 200 queued posts written one by one to the simulated copy's on-disk outbox

  it('a removed host: waiting changes are refused with its name, and a new change is refused as read-only', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.update(id, { description: 'waiting' }, { author: { label: 'user' } }));
    await as(B, (h) => h.groupProjectHost.machineRemoved(A.fp));
    await expect(as(B, (h) => h.groupProjectHost.update(id, { description: 'after' }, { author: { label: 'user' } }))).rejects.toMatchObject({ code: 'read_only' });
    const list = (await operations(B, id)).operations;
    expect(list.map((o) => o.outcome)).toEqual([
      { status: 'refused', reason: expect.stringContaining('Desk left your network') },
      { status: 'refused', reason: expect.stringContaining('read-only') },
    ]);
    expect(await outboxIds(B)).toEqual([]);
  });

  it('a deleted group project refuses what was waiting for it', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.setTopicProtected(id, 'work', true, { author: { label: 'user' } }));
    await as(A, (h) => h.groupProjectHost.delete(id));
    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    const [only] = (await operations(B, id)).operations;
    expect(only).toMatchObject({ op: 'setTopicProtected', outcome: { status: 'refused', reason: expect.stringContaining('deleted') } });
  });

  it('housekeeping with no place on the page is not listed', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.ensureInbox(id, 'builder', 'agent_b'));
    expect(await outboxIds(B)).toHaveLength(1);
    expect((await operations(B, id)).operations).toEqual([]);
  });

  it('answers survive a restart, age out after an hour, and clearing refusals keeps the applied ones', async () => {
    const id = await sharedProject();
    await as(B, (h) => h.groupProjectHost.update(id, { description: 'applied one' }, { author: { label: 'user' } }));
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.update(id, { name: 'refused one' }, { author: { label: 'user' } }));
    await as(A, (h) => h.groupProjectHost.delete(id));
    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    B.host!.groupProjectHost.setNetworkLink(linkFor(B));
    expect((await operations(B, id)).operations.map((o) => o.outcome.status)).toEqual(['applied', 'refused']);

    B.host!.groupProjectHost._resetForTesting();
    B.host!.groupProjectHost.setNetworkLink(linkFor(B));
    expect((await operations(B, id)).operations.map((o) => o.outcome.status)).toEqual(['applied', 'refused']);

    await as(B, (h) => h.groupProjectHost.dismissRefusals(id));
    expect((await operations(B, id)).operations.map((o) => o.outcome.status)).toEqual(['applied']);

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60 * 1000 });
    try {
      expect((await operations(B, id)).operations).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a corrupt status file is ignored: waiting changes still show, and nothing is shown as applied', async () => {
    const id = await sharedProject();
    await as(B, (h) => h.groupProjectHost.update(id, { description: 'applied' }, { author: { label: 'user' } }));
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.update(id, { name: 'waiting' }, { author: { label: 'user' } }));
    const file = path.join(B.home, '.clubhouse-dev', 'group-projects', 'network-operations.json');
    fs.writeFileSync(file, '{ not json');
    B.host!.groupProjectHost._resetForTesting();
    B.host!.groupProjectHost.setNetworkLink(linkFor(B));
    const list = (await operations(B, id)).operations;
    expect(list).toEqual([expect.objectContaining({ op: 'update', outcome: expect.objectContaining({ status: 'queued' }) })]);

    // Entries that are not well-formed are dropped one by one, never read as applied.
    fs.writeFileSync(file, JSON.stringify({ version: 1, items: [{ id: 'x', groupProjectId: id, op: 'update', outcome: { status: 'applied' } }, 7] }));
    B.host!.groupProjectHost._resetForTesting();
    B.host!.groupProjectHost.setNetworkLink(linkFor(B));
    expect((await operations(B, id)).operations.map((o) => o.outcome.status)).toEqual(['queued']);
  });
});

describe('a member’s tool switches changed on a copy (#5096)', () => {
  /** A member on the copy whose switches the host already has, with its live binding to match. */
  async function member(recorded: string[]) {
    const id = await sharedProject();
    await asMember(id);
    // The copy's computer was loaded last, so this shares its modules.
    const grants = await import('./connection-grants');
    const bindings = B.bindings!.bindingManager;
    // As the tools dialog saves: it names what was off and is on now.
    const change = (tools: string[], options?: { restore?: boolean }) => as(B, () => grants.applyConnectionTools('agent_b', id, tools,
      options ?? { turnOn: (bindings.getBindingsForAgent('agent_b')[0].disabledTools ?? []).filter((tool) => !tools.includes(tool)) }));
    bindings.bind('agent_b', { targetId: id, targetKind: 'group-project', label: 'Launch' });
    await change(recorded);
    const live = () => bindings.getBindingsForAgent('agent_b')[0].disabledTools ?? [];
    const onHost = async () => (await as(A, (h) => h.groupProjectHost.getMembership(id))).disabledTools?.[`agent_b@${B.fp}`];
    expect(await onHost()).toEqual(recorded);
    const answers = vi.spyOn(B.membership!, 'queuedMemberToolsAnswer');
    /** The host's answer has been read as `status` this many times, and what follows from each has run. */
    const read = (status: string, times = 1) => vi.waitFor(async () => {
      const seen = await Promise.all(answers.mock.results.map((result) => result.value as Promise<{ status: string }>));
      expect(seen.filter((answer) => answer.status === status).length).toBeGreaterThanOrEqual(times);
    });
    return { id, change, live, onHost, read };
  }
  const flush = () => as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
  const refuseOnHost = () => B.host!.groupProjectHost.setNetworkLink({
    ...linkFor(B),
    sendWrites: async (_machine: string, writes: unknown[]) => readWriteResponse({
      v: 1, results: (writes as Array<{ id: string }>).map(({ id }) => ({ id, status: 'refused', reason: 'not allowed' })),
    }),
  });

  it('a queued turn-on the host refuses never comes on', async () => {
    const { change, live, onHost, read } = await member(['read_topic', 'post_bulletin']);
    down.add('Desk');
    await change(['post_bulletin']);
    expect(live()).toEqual(['read_topic', 'post_bulletin']);
    down.delete('Desk');
    refuseOnHost();
    await flush();
    await read('dropped');
    expect(live()).toEqual(['read_topic', 'post_bulletin']);
    expect(await onHost()).toEqual(['read_topic', 'post_bulletin']);
  });

  it('a queued turn-on comes on once the host accepts it, and a turn-off applies at once', async () => {
    const { change, live, onHost } = await member(['read_topic']);
    down.add('Desk');
    await change(['post_bulletin']);
    expect(live().sort()).toEqual(['post_bulletin', 'read_topic']);
    down.delete('Desk');
    await flush();
    await vi.waitFor(() => expect(live()).toEqual(['post_bulletin']));
    expect(await onHost()).toEqual(['post_bulletin']);
  });

  it('a later queued turn-off is not undone by an earlier turn-on the host accepts', async () => {
    const { change, live, read } = await member(['read_topic']);
    down.add('Desk');
    await change([]);
    await change(['read_topic', 'post_bulletin']);
    down.delete('Desk');
    await flush();
    await read('applied', 2);
    expect(live().sort()).toEqual(['post_bulletin', 'read_topic']);
  });

  it('a wire bound again doesn’t undo a turn-off still waiting for the host', async () => {
    const { change, live } = await member(['read_topic']);
    down.add('Desk');
    await change(['read_topic', 'post_bulletin']);
    await change(['read_topic'], { restore: true });
    expect(live().sort()).toEqual(['post_bulletin', 'read_topic']);
  });

  it('going back to the host’s list while a turn-off still waits leaves the tool off', async () => {
    const { change, live } = await member(['read_topic']);
    down.add('Desk');
    await change(['read_topic', 'post_bulletin']);
    await change(['read_topic']);
    expect(live().sort()).toEqual(['post_bulletin', 'read_topic']);
  });

  it('a change the host applied is not called unsaved when only this copy’s bookkeeping failed', async () => {
    const { change, live, onHost } = await member(['read_topic']);
    // Skips the enqueue and the claim; fails the removal after the host has applied it.
    const spy = failRenameOf(B, 'network-outbox.json', 1, 2);
    try {
      await expect(change([])).rejects.toThrow("Saved on the host; this copy couldn't record it.");
    } finally {
      spy.mockRestore();
    }
    expect(await onHost()).toEqual([]);
    expect(live()).toEqual(['read_topic']);
  });
});

describe('waiting changes stay with the pairing they were made under', () => {
  // B holds a copy of A's group project. B's pairing with A is P1, then A is removed and paired again as P2.
  let pairingWithA: import('../../shared/types').AnnexPeer;
  const row = () => B.incarnation!.freshSavedPairing({ fingerprint: A.fp, publicKey: 'k', alias: 'Desk', pairedAt: '', role: 'member', kind: 'desktop',
    tlsCertificateFingerprint: 'pin', tlsCertificatePem: 'cert' } as import('../../shared/types').AnnexPeer);
  const pairAgain = () => { const next = row(); B.pairing!.retireEndedPairings([pairingWithA], [next]); pairingWithA = next; };
  const configure = () => B.pairing!.configurePairingBindings({ peer: (f) => (f === A.fp ? pairingWithA : undefined), approved: () => true, self: () => B.fp, file: () => undefined });
  beforeEach(() => { pairingWithA = row(); configure(); });

  const outboxFile = () => path.join(B.home, '.clubhouse-dev', 'group-projects', 'network-outbox.json');
  const outboxBytes = () => fs.readFileSync(outboxFile(), 'utf-8');
  const outboxItem = (itemId: string) => (JSON.parse(outboxBytes()) as { items: Array<{ id: string; attempt?: unknown }> }).items.find((i) => i.id === itemId);
  const description = async (id: string) => (await as(A, (h) => h.groupProjectHost.get(id)))!.description;
  const flush = () => as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
  const reachedInTime = (reached: Promise<void>) => Promise.race([reached.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5_000))]);
  const gate = () => {
    let reach!: () => void, release!: () => void;
    const reached = new Promise<void>((r) => { reach = r; }), released = new Promise<void>((r) => { release = r; });
    return { reached, released, reach, release };
  };
  /** The next save of B's outbox (after `skip` saves) completes, then waits: the last wait before a change goes out. */
  const pauseAfterOutboxSave = (skip = 0) => {
    const g = gate(), rename = fs.promises.rename;
    let armed = true;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (armed && String(to) === outboxFile()) {
        if (skip > 0) { skip -= 1; return; }
        armed = false; g.reach(); await g.released;
      }
    });
    return { ...g, restore: () => spy.mockRestore() };
  };
  const countingLink = () => {
    const link = linkFor(B), sent: string[] = [];
    const sendWrites = vi.fn(async (machine: string, writes: unknown[]) => {
      sent.push(...writes.map((w) => (w as { id: string }).id));
      return link.sendWrites(machine, writes);
    });
    B.host!.groupProjectHost.setNetworkLink({ ...link, sendWrites });
    return { link, sent, sendWrites };
  };
  const queueWhileAway = async (id: string, text: string) => {
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.update(id, { description: text }, { author: { label: 'user' } }));
    down.delete('Desk');
  };

  it('a later change by the same author never overtakes one whose pairing ended, sent directly or by a flush', async () => {
    const id = await sharedProject();
    await queueWhileAway(id, 'under P1');
    const [p1] = await outboxIds(B);
    pairAgain();
    const { sent } = countingLink();
    await flush(); // Sends nothing, and catches the copy up under P2.
    // Connected, so it would go at once if nothing were ahead of it.
    await as(B, (h) => h.groupProjectHost.setTopicProtected(id, 'work', true, { author: { label: 'user' } }));
    await flush();
    expect(sent).toEqual([]);
    const [, later] = await outboxIds(B);
    expect(await outboxIds(B)).toEqual([p1, later]);
    expect((await operations(B, id)).operations.map((o) => [o.id, o.outcome])).toEqual([
      [p1, expect.objectContaining({ status: 'queued', waitingFor: "a person's decision (its pairing with Desk ended)" })],
      [later, expect.objectContaining({ status: 'queued', waitingFor: 'an earlier change for Desk' })],
    ]);
    expect(await description(id)).toBe('');
  });

  it('another author with nothing ahead of it still sends, directly and by a flush, while that change waits', async () => {
    const id = await sharedProject();
    await asMember(id);
    await queueWhileAway(id, 'under P1');
    const [p1] = await outboxIds(B);
    pairAgain();
    const { sent } = countingLink();
    await flush();
    await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'sent at once', { author: agentB }));
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'sent by a flush', { author: agentB }));
    down.delete('Desk');
    await flush();
    expect(sent).toHaveLength(2);
    expect(sent).not.toContain(p1);
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((post) => post.body)).toEqual(['sent at once', 'sent by a flush']);
    expect(await outboxIds(B)).toEqual([p1]);
    expect(await description(id)).toBe('');
  });

  it('a flush paused after its claim is saved and released after P2 sends nothing and leaves the outbox byte-identical', async () => {
    const id = await sharedProject();
    await queueWhileAway(id, 'under P1');
    const [p1] = await outboxIds(B);
    const before = outboxBytes(), statuses = await operations(B, id);
    const { sent } = countingLink();
    const pause = pauseAfterOutboxSave();
    let flushing: Promise<void> | undefined;
    try {
      flushing = flush();
      expect(await reachedInTime(pause.reached)).toBe(true);
      // The claim is on disk: the change is about to go.
      expect(outboxItem(p1)?.attempt).toBeDefined();
      pairAgain();
    } finally { pause.release(); await flushing?.catch(() => undefined); pause.restore(); }
    expect(sent).toEqual([]);
    expect(await description(id)).toBe('');
    expect(outboxBytes()).toBe(before);
    // Nothing was recorded: the same change, still queued, now saying what it waits for.
    expect((await operations(B, id)).operations).toEqual(statuses.operations.map((o) => ({ ...o, outcome: { ...o.outcome, waitingFor: "a person's decision (its pairing with Desk ended)" } })));
    // A later flush under P2 doesn't send it either, and keeps it.
    await flush();
    expect(sent).toEqual([]);
    expect(await outboxIds(B)).toEqual([p1]);
    expect(B.pairing!.recordActive('group-write', p1, [A.fp])).toBe(false);
  });

  it('a direct send paused after its claim is saved and released after P2 is not sent and stays queued', async () => {
    const id = await sharedProject();
    const { sent } = countingLink();
    // The first save queues the change, the second claims it.
    const pause = pauseAfterOutboxSave(1);
    let posting: Promise<unknown> | undefined;
    try {
      posting = as(B, (h) => h.groupProjectHost.update(id, { description: 'under P1' }, { author: { label: 'user' } }));
      expect(await reachedInTime(pause.reached)).toBe(true);
      pairAgain();
    } finally { pause.release(); await posting?.catch(() => undefined); pause.restore(); }
    expect(sent).toEqual([]);
    expect(await description(id)).toBe('');
    const [p1] = await outboxIds(B);
    expect(outboxItem(p1)?.attempt).toBeUndefined();
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: p1, outcome: expect.objectContaining({ status: 'queued' }) })]);
  });

  it('a send the pairing ends during stays unknown: no reissue, no applied or not-sent, and the next change under P2 goes alone', async () => {
    const id = await sharedProject();
    await asMember(id);
    await queueWhileAway(id, 'under P1');
    const [p1] = await outboxIds(B);
    const link = linkFor(B), sent: string[] = [], g = gate();
    let hold = true;
    B.host!.groupProjectHost.setNetworkLink({ ...link, sendWrites: async (machine: string, writes: unknown[]) => {
      sent.push(...writes.map((w) => (w as { id: string }).id));
      const answer = await link.sendWrites(machine, writes);
      if (hold) { hold = false; g.reach(); await g.released; }
      return answer;
    } });
    let flushing: Promise<void> | undefined;
    try {
      flushing = flush();
      expect(await reachedInTime(g.reached)).toBe(true);
      // The host received it; the answer hasn't come back yet.
      expect(await description(id)).toBe('under P1');
      pairAgain();
    } finally { g.release(); await flushing?.catch(() => undefined); }
    expect(sent).toEqual([p1]);
    const claim = outboxItem(p1);
    expect(claim?.attempt).toBeDefined();
    const status = (await operations(B, id)).operations.find((o) => o.id === p1)!.outcome.status;
    expect(status).not.toBe('applied');
    expect(status).not.toBe('queued');
    // Nothing reissues it: not a flush, and not under the new pairing.
    await flush();
    expect(sent).toEqual([p1]);
    // Another author's change under P2 goes alone, is applied, and leaves the old claim as it was.
    await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'under P2', { author: agentB }));
    await flush();
    expect(sent).toHaveLength(2);
    const [, p2] = sent;
    expect(p2).not.toBe(p1);
    expect((await operations(B, id)).operations.find((o) => o.id === p2)!.outcome).toEqual({ status: 'applied' });
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((post) => post.body)).toEqual(['under P2']);
    expect(outboxItem(p1)).toEqual(claim);
    expect((await operations(B, id)).operations.find((o) => o.id === p1)!.outcome.status).toBe(status);
  });

  /** A post by B's agent that A applies, whose answer is held until P1 is replaced by P2: unknown, bound to P1. */
  const unknownPostUnderP1 = async (id: string): Promise<string> => {
    const link = linkFor(B), g = gate();
    let hold = true;
    B.host!.groupProjectHost.setNetworkLink({ ...link, sendWrites: async (machine: string, writes: unknown[]) => {
      const answer = await link.sendWrites(machine, writes);
      if (hold) { hold = false; g.reach(); await g.released; }
      return answer;
    } });
    const before = new Set(await outboxIds(B));
    const posting = as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'accepted under P1', { author: agentB }));
    expect(await reachedInTime(g.reached)).toBe(true);
    pairAgain();
    g.release();
    await expect(posting).rejects.toMatchObject({ code: 'outcome_unknown' });
    B.host!.groupProjectHost.setNetworkLink(linkFor(B));
    const [posted] = (await outboxIds(B)).filter((i) => !before.has(i));
    expect(outboxItem(posted)?.attempt).toBeDefined();
    return posted;
  };
  const statusOf = async (id: string, opId: string) => (await operations(B, id)).operations.find((o) => o.id === opId)?.outcome.status;

  it('a change made under P1 that waits for the host queue while P2 replaces it is refused, never bound to P2 or sent', async () => {
    const id = await sharedProject();
    await asMember(id);
    await queueWhileAway(id, 'under P1'); // Its flush holds the host queue below.
    const [x] = await outboxIds(B);
    const link = linkFor(B), sent: string[] = [];
    let captured: (() => void) | undefined;
    B.host!.groupProjectHost.setNetworkLink({ ...link,
      // Asked right before the change captures its pairing, in the same step.
      isMember: (machine: string) => { captured?.(); return link.isMember(machine); },
      sendWrites: async (machine: string, writes: unknown[]) => { sent.push(...writes.map((w) => (w as { id: string }).id)); return link.sendWrites(machine, writes); } });
    const pause = pauseAfterOutboxSave();
    let flushing: Promise<void> | undefined, posting: Promise<unknown> | undefined;
    try {
      flushing = flush();
      expect(await reachedInTime(pause.reached)).toBe(true);
      const capturing = new Promise<void>((r) => { captured = r; });
      // Its outcome is kept as it settles, so a rejection while the flush finishes is never unhandled.
      posting = as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'made under P1', { author: agentB })).then((value) => value, (error: unknown) => error);
      expect(await reachedInTime(capturing)).toBe(true);
      captured = undefined;
      pairAgain();
    } finally { pause.release(); await flushing?.catch(() => undefined); pause.restore(); }
    expect(await posting).toMatchObject({ code: 'refused' });
    expect(sent).toEqual([]);
    expect(await outboxIds(B)).toEqual([x]);
    await flush();
    expect(sent).toEqual([]);
    expect(await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
  });

  it('a post the host accepted under P1 is not settled by the board P2 brings back', async () => {
    const id = await sharedProject();
    await asMember(id);
    const posted = await unknownPostUnderP1(id);
    const claim = outboxItem(posted);
    await flush(); // Sends nothing, and catches the copy up under P2, with the post on its board.
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((post) => post.body)).toEqual(['accepted under P1']);
    expect(outboxItem(posted)).toEqual(claim);
    expect(await statusOf(id, posted)).toBe('unknown');
  });

  it('removing the host keeps changes whose pairing ended: no refusal, no archive, nothing deleted', async () => {
    const id = await sharedProject();
    await asMember(id);
    await queueWhileAway(id, 'under P1');
    const [waiting] = await outboxIds(B);
    const posted = await unknownPostUnderP1(id);
    const before = outboxBytes();
    await as(B, (h) => h.groupProjectHost.machineRemoved(A.fp));
    expect(outboxBytes()).toBe(before);
    expect(await statusOf(id, waiting)).toBe('queued');
    expect(await statusOf(id, posted)).toBe('unknown');
  });

  /** The next save of B's change history waits after writing its temporary file, before it replaces the file. */
  const pauseHistorySave = () => {
    const g = gate(), open = fs.promises.open;
    let armed = true;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const file = String(args[0]);
      if (armed && file.startsWith(B.home) && path.basename(file).startsWith('.network-operations.json.tmp-')) {
        armed = false;
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); g.reach(); await g.released; });
      }
      return handle;
    });
    syncBuiltinESMExports();
    return { ...g, restore: () => { spy.mockRestore(); syncBuiltinESMExports(); } };
  };
  const historyIds = () => (fs.existsSync(path.join(B.home, '.clubhouse-dev', 'group-projects', 'network-operations.json')) ? ringIds(B) : []);

  it.each(['unknown', 'waiting'] as const)('removing the host while it records an active %s change, then P2 replacing P1, leaves the change as it is', async (kind) => {
    const id = await sharedProject();
    if (kind === 'unknown') {
      await asMember(id);
      loseAnswers = 1;
      await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'answer lost', { author: agentB })).catch(() => undefined);
    } else {
      await queueWhileAway(id, 'waiting under P1');
    }
    const [target] = await outboxIds(B);
    expect(B.pairing!.recordActive('group-write', target, [A.fp])).toBe(true);
    const before = outboxBytes(), history = historyIds(), status = await statusOf(id, target);
    const pause = pauseHistorySave();
    let removing: Promise<unknown> | undefined;
    try {
      // Picked while P1 holds; paused inside the save that would archive or refuse it.
      removing = as(B, (h) => h.groupProjectHost.machineRemoved(A.fp)).then((value) => value, (error: unknown) => error);
      expect(await reachedInTime(pause.reached)).toBe(true);
      pairAgain();
    } finally { pause.release(); await removing; pause.restore(); }
    expect(outboxBytes()).toBe(before);
    expect(historyIds()).toEqual(history);
    expect(await statusOf(id, target)).toBe(status);
    expect(status).toBe(kind === 'unknown' ? 'unknown' : 'queued');
  });

  it('a copy dropped under P2 keeps changes whose pairing ended', async () => {
    const id = await sharedProject();
    await asMember(id);
    await queueWhileAway(id, 'under P1');
    const [waiting] = await outboxIds(B);
    const posted = await unknownPostUnderP1(id);
    await flush(); // Catches the copy up under P2.
    const before = outboxBytes();
    await as(A, (h) => h.groupProjectHost.delete(id));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
    expect(outboxBytes()).toBe(before);
    expect(await outboxIds(B)).toEqual([waiting, posted]);
  });

  it('a change answered under P1 whose claim was not yet cleared stays after P2 starts', async () => {
    const id = await sharedProject();
    // Queued, claimed, then the save that clears the answered claim fails.
    const fault = failRenameOf(B, 'network-outbox.json', 1, 2);
    try { await as(B, (h) => h.groupProjectHost.update(id, { description: 'answered under P1' }, { author: { label: 'user' } })).catch(() => undefined); }
    finally { fault.mockRestore(); }
    const [answered] = await outboxIds(B);
    expect(await description(id)).toBe('answered under P1');
    expect(ringIds(B)).toContain(answered);
    pairAgain();
    const before = outboxBytes();
    const { sent } = countingLink();
    await flush();
    expect(sent).toEqual([]);
    expect(outboxBytes()).toBe(before);
  });

  it('an ordinary reconnect under the same pairing still sends the waiting change and records it applied', async () => {
    const id = await sharedProject();
    await queueWhileAway(id, 'same pairing');
    const [p1] = await outboxIds(B);
    const { sent } = countingLink();
    await flush();
    expect(sent).toEqual([p1]);
    expect(await description(id)).toBe('same pairing');
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: p1, outcome: { status: 'applied' } })]);
    expect(await outboxIds(B)).toEqual([]);
  });

  it('a change queued before pairings were recorded is never stamped with the new pairing, sent under it, or deleted', async () => {
    const id = await sharedProject();
    B.pairing!._resetPairingBindingsForTesting();
    await queueWhileAway(id, 'from before');
    configure();
    const [legacy] = await outboxIds(B);
    expect(B.pairing!.recordBound('group-write', legacy, [A.fp])).toBe(false);
    pairAgain();
    const before = outboxBytes();
    const { sent } = countingLink();
    await flush();
    expect(sent).toEqual([]);
    expect(outboxBytes()).toBe(before);
    expect(B.pairing!.recordBound('group-write', legacy, [A.fp])).toBe(false);
    expect((await operations(B, id)).operations).toEqual([expect.objectContaining({ id: legacy, outcome: expect.objectContaining({ status: 'queued' }) })]);
  });
});
