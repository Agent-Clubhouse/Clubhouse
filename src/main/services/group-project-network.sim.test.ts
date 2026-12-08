/**
 * Network group projects (#3363), two desktops in one process: each machine
 * runs its own copy of the host service, registry and board, with its own home
 * folder and identity, and requests between them go through JSON and the same
 * validators the wire uses. A test can take either machine offline.
 */
import { removeTestTempDir } from '../../../test/temp-dir';
import { AsyncLocalStorage } from 'async_hooks';
import { syncBuiltinESMExports } from 'module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { readSyncResponse, readWriteRequest, readWriteResponse, readSyncRequest } from '../../shared/group-project-network';
import { postLegacyGroupMessage } from './group-project-legacy-message';
import type { GroupProjectNetworkRefusal } from '../../shared/group-project-types';
import type { QueuedWrite, WriteOp } from '../../shared/group-project-network';
import type { GroupWriteAuthority } from './group-project-write-authority';
import { seedPairedPeers } from '../../../test/paired-peers-fixture';

interface Machine {
  name: string;
  fp: string;
  home: string;
  projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }>;
  receipts?: typeof import('./group-project-notification-store');
  origins?: typeof import('./group-project-local-origin');
  host?: typeof import('./group-project-host');
  roles?: typeof import('./group-project-roles');
  grants?: typeof import('./agent-grants-store');
  requests?: typeof import('./grant-requests');
  authority?: typeof import('./group-project-write-authority');
  events?: typeof import('./app-event-bus');
  paths?: typeof import('./group-project-paths');
  gate?: typeof import('./group-project-remote-grants');
  registry?: typeof import('./group-project-registry');
  bulletin?: typeof import('./group-project-bulletin');
  membership?: typeof import('./group-project-membership');
  delivery?: typeof import('./group-project-delivery');
  persisted?: typeof import('./persisted-bindings');
  bindings?: typeof import('./clubhouse-mcp/binding-manager');
  pairing?: typeof import('./pairing-bindings');
  incarnation?: typeof import('./annex-pairing-incarnation');
  copies?: typeof import('./group-project-bindings');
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
  down.clear(); world.links = [];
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
    m.origins = await import('./group-project-local-origin');
    m.registry = await import('./group-project-registry');
    m.bulletin = await import('./group-project-bulletin');
    m.membership = await import('./group-project-membership');
    m.delivery = await import('./group-project-delivery');
    m.receipts = await import('./group-project-notification-store');
    m.persisted = await import('./persisted-bindings');
    m.bindings = await import('./clubhouse-mcp/binding-manager');
    m.roles = await import('./group-project-roles');
    m.grants = await import('./agent-grants-store');
    m.requests = await import('./grant-requests');
    m.authority = await import('./group-project-write-authority');
    m.events = await import('./app-event-bus');
    m.paths = await import('./group-project-paths');
    m.gate = await import('./group-project-remote-grants');
    m.pairing = await import('./pairing-bindings');
    m.incarnation = await import('./annex-pairing-incarnation');
    m.copies = await import('./group-project-bindings');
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
    await removeTestTempDir(m.home);
  }
  await removeTestTempDir(world.fallbackHome);
});

const network = { scope: { level: 'app', reach: 'network' } } as const;

describe('original group write authority', () => {
  const admission = (key = 'original-pairing') => {
    const live = { operation: true, request: true };
    const authority: GroupWriteAuthority = { key, assertOperation: () => { if (!live.operation) throw new Error('original pairing retired'); },
      assertRequest: () => { if (!live.operation || !live.request) throw new Error('original request retired'); } };
    return { live, authority };
  };
  const item = (id: string, write: WriteOp, author: QueuedWrite['author'] = { label: 'user' }): QueuedWrite =>
    ({ id: 'fenced-write', groupProjectId: id, queuedAt: new Date().toISOString(), author, write });
  const send = (write: QueuedWrite, authority: GroupWriteAuthority) => as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, { v: 1, writes: [write] }, authority));
  const retireAfterSync = (filePart: string, retire: () => void) => {
    const open = fs.promises.open;
    return vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).startsWith(A.home) && String(args[0]).includes(filePart)) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); retire(); });
      }
      return handle;
    });
  };

  it('executes unchanged authority once for concurrent and later duplicates, with no wire authority fields', async () => {
    const id = await sharedProject();
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'one effect' });
    const { authority } = admission();
    const [first, concurrent] = await Promise.all([send(write, authority), send(write, authority)]);
    expect(first).toEqual(concurrent);
    expect(first.results[0].status).toBe('applied');
    expect(await send(write, admission().authority)).toEqual(first);
    const posts = await as(A, h => h.groupProjectHost.readTopic(id, 'work'));
    expect(posts.filter(post => post.body === 'one effect')).toHaveLength(1);
    const saved = await as(A, async () => fsp.readFile(A.paths!.networkAppliedPath(), 'utf8'));
    expect(saved).toContain('authorityKey');
    expect(saved).not.toContain('assertRequest');
    expect(JSON.stringify(first)).not.toContain('authorityKey');
  });

  describe('foreign address policy/membership boundary (#4111 item 8)', () => {
    const authors = ['bare', 'qualified'] as const;
    const authorFor = (form: typeof authors[number]) => ({ agentId: form === 'bare' ? 'builder' : `builder@${B.fp.toUpperCase()}`, label: 'Builder' });
    const setup = async (id: string, address: string) => as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, address, 'admin', 'allow');
      const gate = vi.fn(A.gate!.remoteGroupProjectGrantGate); h.groupProjectHost.setRemoteWriteGate(gate); return gate;
    });

    it.each([false, true])('refuses authenticated self-loop batches before policy, membership or effects (authority=%s)', async guarded => {
      const id = await sharedProject(), gate = await setup(id, 'builder');
      const host = A.host!.groupProjectHost;
      const discovery = vi.spyOn(host, 'resolveMembers');
      const policy = vi.spyOn(A.grants!, 'getAgentGrantChanges');
      const revision = vi.spyOn(A.grants!, 'getAgentGrantRevision');
      const before = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
      const authors: QueuedWrite['author'][] = [
        { agentId: 'builder', label: 'Builder' },
        { agentId: `builder@${A.fp.toUpperCase()}`, label: 'Builder' },
        { agentId: `builder@${B.fp}`, label: 'Forged qualifier' },
        { label: 'user' }, { label: 'system' },
      ];
      const writes = authors.map((author, index) => ({
        ...item(id, { op: 'update', fields: { name: 'self-loop must not mutate' } }, author), id: `self-loop-${index}`,
      }));
      const response = await as(A, h => h.groupProjectHost.applyRemoteWrites(A.fp.toUpperCase(), readWriteRequest(wire({ v: 1, writes })), guarded ? admission().authority : undefined));
      expect(response).toEqual({ v: 1, results: writes.map(write => ({ id: write.id, status: 'refused', reason: 'A network group write cannot originate from this host. Use the local write path.' })) });
      expect(gate).not.toHaveBeenCalled(); expect(discovery).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled(); expect(revision).not.toHaveBeenCalled();
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
      expect(await as(A, h => h.groupProjectHost.get(id))).toMatchObject({ name: 'Launch', seq: before });
      expect(await as(A, async () => fsp.access(A.paths!.networkAppliedPath()).then(() => true, () => false))).toBe(false);
      // Own-host operations still use the local path without network admission.
      await as(A, h => h.groupProjectHost.update(id, { name: 'local update' }));
      expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('local update');
    });

    it.each(authors)('%s author: normalized authenticated sender, gate and durable policy revision name the same foreign principal', async form => {
      const id = await sharedProject(), who = `builder@${B.fp}`, gate = await setup(id, who);
      const revision = await as(A, async () => A.grants!.getAgentGrantRevision(who));
      expect(revision).not.toBe('legacy');
      const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'one foreign effect' }, authorFor(form));
      const sendValidated = () => as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp.toUpperCase(), readWriteRequest(wire({ v: 1, writes: [write] })), admission().authority));
      const first = await sendValidated(); expect(first.results[0].status).toBe('applied');
      expect(await sendValidated()).toEqual(first);
      expect(gate).toHaveBeenCalledOnce(); expect(gate.mock.calls[0][0]).toMatchObject({ machine: B.fp, address: who, isMember: true });
      const saved = JSON.parse(await as(A, async () => fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
      expect(saved.items[0]).toMatchObject({ machine: B.fp, provenance: { policyRevision: revision, phase: 'settled' } });
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'one foreign effect')).toHaveLength(1);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });

    it.each(authors)('%s author: a host-local same-id member/grant cannot authorize the foreign principal', async form => {
      const id = await sharedProject(), gate = await setup(id, 'builder');
      const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'not local' }, authorFor(form));
      expect((await send(write, admission().authority)).results[0].status).toBe('refused');
      expect(gate.mock.calls[0][0]).toMatchObject({ address: `builder@${B.fp}`, isMember: false });
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });

    it.each(authors.flatMap(form => ['local', 'foreign'].map(changed => ({ form, changed }))))('$form author: deferred discovery checks the $changed revision independently', async ({ form, changed }) => {
      const id = await sharedProject(), who = `builder@${B.fp}`, gate = await setup(id, who);
      const host = A.host!.groupProjectHost, resolve = host.resolveMembers.bind(host);
      const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'revision boundary' }, authorFor(form));
      const before = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
      const spy = vi.spyOn(host, 'resolveMembers').mockImplementationOnce(async group => {
        const rows = await resolve(group);
        // Reapply identical scalar policy: only this principal's revision changes.
        await as(A, async () => A.grants!.updateAgentGrantChanges(changed === 'foreign' ? who : 'builder', old => old));
        return rows;
      });
      try { expect((await send(write, admission().authority)).results[0].status).toBe(changed === 'foreign' ? 'refused' : 'applied'); }
      finally { spy.mockRestore(); }
      expect(gate).toHaveBeenCalledTimes(changed === 'foreign' ? 0 : 1);
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).length).toBe(changed === 'foreign' ? 0 : 1);
      if (changed === 'foreign') expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(before);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });

    it.each(authors)('%s author: an allowed-but-replaced foreign membership cannot resume the original native Ask', async form => {
      const id = await sharedProject(), who = `builder@${B.fp}`; await setup(id, who);
      await as(A, async () => A.roles!.setGroupProjectRole(id, who, 'admin', 'ask'));
      const write = item(id, { op: 'update', fields: { name: 'membership replacement withheld' } }, authorFor(form));
      const pending = (await send(write, admission().authority)).results[0];
      if (pending.status !== 'needs_approval') throw new Error('missing original native Ask');
      await as(A, async h => {
        await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.find(entry => entry.address === who)!.addedAt = 'replacement'; });
        A.requests!.takeGrantRequest(pending.requestId, true); A.requests!.finishGrantAnswer(pending.requestId);
      });
      expect((await send(write, admission().authority)).results[0].status).toBe('refused');
      expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });

    it('cannot substitute the receiver-qualified id for the authenticated foreign author', async () => {
      const id = await sharedProject(), gate = await setup(id, 'builder');
      const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'forged host identity' }, { agentId: `builder@${A.fp}`, label: 'Builder' });
      expect((await send(write, admission().authority)).results[0]).toMatchObject({ status: 'refused', reason: 'An agent author must belong to the authenticated computer.' });
      expect(gate).not.toHaveBeenCalled(); expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });
  });

  it('retires during actual member discovery before approval or sequence reservation', async () => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'original' }); }));
    const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'withheld' }, { agentId: 'builder', label: 'Builder' });
    const { live, authority } = admission();
    const host = A.host!.groupProjectHost;
    const resolve = host.resolveMembers.bind(host);
    const spy = vi.spyOn(host, 'resolveMembers').mockImplementationOnce(async group => { const rows = await resolve(group); live.operation = false; return rows; });
    const seq = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    try { expect((await send(write, authority)).results[0].status).toBe('refused'); }
    finally { spy.mockRestore(); }
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(seq);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
  });

  it('keeps the original pairing across a native Ask answer and denies a replacement with valid membership', async () => {
    const id = await sharedProject();
    const who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'ask');
      h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const write = item(id, { op: 'update', fields: { name: 'not saved by replacement' } }, { agentId: 'builder', label: 'Builder' });
    const { live, authority } = admission();
    const pending = (await send(write, authority)).results[0];
    expect(pending.status).toBe('needs_approval');
    if (pending.status !== 'needs_approval') throw new Error('no native pending request');
    live.operation = false;
    await as(A, async () => { A.requests!.takeGrantRequest(pending.requestId, true); A.requests!.finishGrantAnswer(pending.requestId); });
    await expect(send(write, admission('replacement-pairing').authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).explicit.some(entry => entry.address === who)).toBe(true);
    expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
  });

  it('continues a native Ask only once under unchanged original authority and a fresh request', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'ask'); h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const write = item(id, { op: 'update', fields: { name: 'Reviewed' } }, { agentId: 'builder', label: 'Builder' });
    const pending = (await send(write, admission().authority)).results[0];
    if (pending.status !== 'needs_approval') throw new Error('no native pending request');
    await as(A, async () => { A.requests!.takeGrantRequest(pending.requestId, true); A.requests!.finishGrantAnswer(pending.requestId); });
    const completed = await send(write, admission().authority);
    expect(completed.results[0].status).toBe('applied');
    expect(await send(write, admission().authority)).toEqual(completed);
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Reviewed');
  });

  it('refuses an original Ask after a policy change and admits only a fresh operation under the new grant', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'ask'); h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const original = item(id, { op: 'update', fields: { name: 'old policy must not run' } }, { agentId: 'builder', label: 'Builder' });
    expect((await send(original, admission().authority)).results[0].status).toBe('needs_approval');
    await as(A, async () => A.roles!.setGroupProjectRole(id, who, 'admin', 'allow'));
    await expect(send(original, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect((await send({ ...original, id: 'fresh-policy-intent', write: { op: 'update', fields: { name: 'fresh policy operation' } } }, admission().authority)).results[0].status).toBe('applied');
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('fresh policy operation');
  });

  it('keeps original recipient grants through deferred discovery, rather than adopting a later policy', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow'); h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const host = A.host!.groupProjectHost, resolve = host.resolveMembers.bind(host);
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(r => { entered = r; }), barrier = new Promise<void>(r => { release = r; });
    const spy = vi.spyOn(host, 'resolveMembers').mockImplementationOnce(async group => { const rows = await resolve(group); entered(); await barrier; return rows; });
    const write = item(id, { op: 'update', fields: { name: 'withheld after grant retirement' } }, { agentId: 'builder', label: 'Builder' });
    const before = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    const pending = send(write, admission().authority);
    try {
      await ready;
      await as(A, async () => { await A.roles!.setGroupProjectRole(id, who, 'admin', 'off'); await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow'); });
      release(); expect((await pending).results[0].status).toBe('refused');
    } finally { release(); spy.mockRestore(); }
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(before);
    expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
  });

  it('rejects a replaced member source after native approval even when the address is still a member', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'ask'); h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const write = item(id, { op: 'update', fields: { name: 'withheld after membership replacement' } }, { agentId: 'builder', label: 'Builder' });
    const pending = (await send(write, admission().authority)).results[0];
    if (pending.status !== 'needs_approval') throw new Error('no native pending request');
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.find(entry => entry.address === who)!.addedAt = 'replacement'; });
      A.requests!.takeGrantRequest(pending.requestId, true); A.requests!.finishGrantAnswer(pending.requestId);
    });
    expect((await send(write, admission().authority)).results[0].status).toBe('refused');
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
  });

  it('does not execute again after the actual control receipt TTL has elapsed', async () => {
    const id = await sharedProject();
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'survives control expiry once' });
    const first = await send(write, admission().authority);
    const { SEEN_TTL_MS } = await import('./annex-control');
    const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now + SEEN_TTL_MS + 1);
    try { expect(await send(write, admission().authority)).toEqual(first); }
    finally { clock.mockRestore(); }
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'survives control expiry once')).toHaveLength(1);
  });

  it('stops native post preparation after reservation, reports possible partial work and never repeats it', async () => {
    const id = await sharedProject();
    const board = A.bulletin!.getBulletinBoard(id);
    const post = board.postMessage.bind(board);
    const { live, authority } = admission();
    const spy = vi.spyOn(board, 'postMessage').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return post(...args); });
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'not posted' });
    const initial = (await as(A, h => h.groupProjectHost.get(id)))!.seq!;
    try { await expect(send(write, authority)).rejects.toMatchObject({ code: 'outcome_unknown', message: expect.stringContaining('sequence') }); } finally { spy.mockRestore(); }
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(initial + 1);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(initial + 1);
  });

  it.each(['host.json', 'membership.json'])('fences actual atomic %s replacement after its staging await', async (file) => {
    const id = await sharedProject();
    const beforeSeq = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    const beforeMembership = await as(A, h => h.groupProjectHost.getMembership(id));
    const { live, authority } = admission();
    const spy = retireAfterSync(file, () => { live.request = false; });
    const op: WriteOp = file === 'host.json' ? { op: 'post', sender: 'user', topic: 'work', body: 'not posted' }
      : { op: 'membership', patch: { addExplicit: [{ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'new' }], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {} } };
    try { await expect(send(item(id, op), authority)).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { spy.mockRestore(); }
    expect(await as(A, h => h.groupProjectHost.getMembership(id))).toEqual(beforeMembership);
    if (file === 'host.json') expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(beforeSeq);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
  });

  it.each(['post', 'delete-message', 'delete-topic', 'topic-protection', 'record', 'inbox-owner'] as const)('fences the final native %s change after preparation', async (effect) => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.post(id, 'user', 'work', 'seed'));
    const board = A.bulletin!.getBulletinBoard(id);
    const before = await as(A, h => h.groupProjectHost.readTopic(id, 'work'));
    const { live, authority } = admission();
    let op: WriteOp;
    let restore: () => void;
    if (effect === 'record') {
      op = { op: 'update', fields: { name: 'withheld' } };
      const native = A.registry!.groupProjectRegistry.update.bind(A.registry!.groupProjectRegistry);
      restore = vi.spyOn(A.registry!.groupProjectRegistry, 'update').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    } else if (effect === 'topic-protection') {
      op = { op: 'setTopicProtected', topic: 'work', isProtected: true };
      const native = board.setTopicProtected.bind(board);
      restore = vi.spyOn(board, 'setTopicProtected').mockImplementationOnce((...args) => { live.request = false; return native(...args); }).mockRestore;
    } else if (effect === 'inbox-owner') {
      op = { op: 'ensureInbox', agentName: 'late', address: `builder@${B.fp}` };
      const native = board.claimInbox.bind(board);
      restore = vi.spyOn(board, 'claimInbox').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    } else if (effect === 'delete-message') {
      op = { op: 'deleteMessage', topic: 'work', messageId: before[0].id };
      const native = board.deleteMessage.bind(board);
      restore = vi.spyOn(board, 'deleteMessage').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    } else if (effect === 'delete-topic') {
      op = { op: 'deleteTopic', topic: 'work' };
      const native = board.deleteTopic.bind(board);
      restore = vi.spyOn(board, 'deleteTopic').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    } else {
      op = { op: 'post', sender: 'user', topic: 'work', body: 'withheld' };
      const native = board.postMessage.bind(board);
      restore = vi.spyOn(board, 'postMessage').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    }
    try { await expect(send(item(id, op), authority)).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { restore(); }
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual(before);
    expect(board.isTopicProtected('work')).toBe(false);
    expect(await board.inboxOwner('inbox-late')).toBeUndefined();
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
  });

  it('reports membership already saved when late role cleanup retires, without retrying cleanup', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'old' }); });
      await A.roles!.setGroupProjectRole(id, who, 'lead', 'allow'); await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow');
    });
    const { live, authority } = admission();
    // Each simulated computer has its own module graph. Keep the host's late
    // dynamic cleanup import in that same graph, as it is in the real process.
    vi.doMock('./group-project-roles', () => A.roles!);
    const spy = retireAfterSync('agent-grants.json', () => { live.request = false; });
    const write = item(id, { op: 'membership', patch: { addExplicit: [], removeExplicit: [who], addExcluded: [], removeExcluded: [], set: {} } });
    try { await expect(send(write, authority)).rejects.toMatchObject({ code: 'outcome_unknown', message: expect.stringContaining('membership') }); } finally { spy.mockRestore(); vi.doUnmock('./group-project-roles'); }
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).explicit.some(entry => entry.address === who)).toBe(false);
    expect(await as(A, async () => A.roles!.roleModeOf(who, id, 'admin'))).toBe('allow');
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(await as(A, async () => A.roles!.roleModeOf(who, id, 'admin'))).toBe('allow');
  });

  it('refuses a detached late continuation and a different group instead of falling back to an ordinary local write', async () => {
    const id = await sharedProject();
    const other = await as(A, h => h.groupProjectHost.create('Other', network));
    const board = A.bulletin!.getBulletinBoard(id), otherBoard = A.bulletin!.getBulletinBoard(other.id);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let late!: Promise<unknown>;
    await as(A, async () => A.authority!.withGroupWriteScope({ groupProjectId: id, active: true, effects: new Set(), check: () => {} }, async () => {
      await expect(otherBoard.postMessage('user', 'work', 'escaped target')).rejects.toThrow('another target');
      late = barrier.then(() => board.postMessage('user', 'work', 'escaped lifetime'));
    }));
    const refused = expect(late).rejects.toThrow('retired'); release(); await refused;
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    expect(await as(A, h => h.groupProjectHost.readTopic(other.id, 'work'))).toEqual([]);
  });

  it('keeps a recovered legacy post unknown when durability fails, even without a new native effect', async () => {
    const id = await sharedProject();
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'legacy post before lost receipt' });
    const { createHash } = await import('crypto');
    const messageId = `msg_${Date.parse(write.queuedAt)}_${createHash('sha256').update(`${B.fp}\u0000${write.id}`).digest('hex').slice(0, 12)}`;
    // Actual state of an older host interrupted after its board write but before saving its receipt.
    await as(A, async h => {
      await h.groupProjectHost.post(id, 'user', 'work', 'legacy post before lost receipt', { messageId });
      await h.groupProjectHost.flushBoards();
    });
    const board = A.bulletin!.getBulletinBoard(id);
    const flush = vi.spyOn(board, 'flush').mockRejectedValueOnce(new Error('durability unavailable'));
    try { await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { flush.mockRestore(); }
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(row => row.id === messageId)).toHaveLength(1);
  });

  it('clears write authority for host/registry/app listeners and their promises/timers, preserving normal local queues', async () => {
    const id = await sharedProject();
    const other = await as(A, h => h.groupProjectHost.create('Independent', network));
    const tasks: Promise<unknown>[] = [];
    const snapshots: unknown[] = [];
    let hostSeen = false, registrySeen = false, eventSeen = false;
    const later = (timer: boolean, operation: () => Promise<unknown>) => {
      const task = (timer ? new Promise<void>(resolve => { setTimeout(resolve, 0); }) : Promise.resolve()).then(async () => {
        snapshots.push(A.authority!.currentGroupWriteScope(id));
        return operation();
      });
      void task.catch(() => undefined); tasks.push(task);
    };
    // Whichever listener's update changes the registry first queues the registry
    // timer, perhaps after the wait began, so wait for the list as it grows (#4653).
    const settle = async (from = 0) => { for (let i = from; i < tasks.length; i++) await tasks[i]; };
    const stopHost = A.host!.groupProjectHost.onChange(change => {
      if (change.groupProjectId !== id || change.part !== 'board' || hostSeen) return;
      hostSeen = true;
      later(false, () => A.host!.groupProjectHost.update(id, { description: 'ordinary queued listener' }));
    });
    const stopRegistry = A.registry!.groupProjectRegistry.onChange(() => {
      if (registrySeen) return; registrySeen = true;
      later(true, () => A.host!.groupProjectHost.update(other.id, { description: 'registry timer' }));
    });
    const stopEvent = A.events!.onAppEvent(event => {
      if (event.type !== 'group_project.message_posted' || event.groupProjectId !== id || eventSeen) return;
      eventSeen = true;
      later(true, () => A.host!.groupProjectHost.update(other.id, { instructions: 'app event timer' }));
    });
    const update = A.registry!.groupProjectRegistry.update.bind(A.registry!.groupProjectRegistry);
    const spy = vi.spyOn(A.registry!.groupProjectRegistry, 'update').mockImplementation(async (group, fields) => {
      if (fields.description === 'ordinary queued listener') {
        const ledger = JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8'));
        expect(ledger.items.find((row: { id: string }) => row.id === 'fenced-write').provenance.phase).toBe('settled');
      }
      return update(group, fields);
    });
    try {
      expect((await send(item(id, { op: 'post', sender: 'user', topic: 'work', body: 'event origin' }), admission().authority)).results[0].status).toBe('applied');
      await settle();
      expect([hostSeen, registrySeen, eventSeen]).toEqual([true, true, true]);
      expect(snapshots).toEqual([undefined, undefined, undefined]);
      expect(await as(A, h => h.groupProjectHost.get(id))).toMatchObject({ description: 'ordinary queued listener' });
      expect(await as(A, h => h.groupProjectHost.get(other.id))).toMatchObject({ description: 'registry timer', instructions: 'app event timer' });
      // Exercise registry.markDirty dispatch inside another actual fenced write, not only a later local reaction.
      const previous = tasks.length; registrySeen = false;
      expect((await send({ ...item(id, { op: 'update', fields: { description: 'fenced registry update' } }), id: 'registry-write' }, admission().authority)).results[0].status).toBe('applied');
      await settle(previous);
      expect(registrySeen).toBe(true); expect(snapshots.every(scope => scope === undefined)).toBe(true);
    } finally { stopHost(); stopRegistry(); stopEvent(); spy.mockRestore(); }
  });

  it('clears operation-listener and direct app-event authority for deferred ordinary local writes', async () => {
    const id = await sharedProject();
    const local = await as(B, h => h.groupProjectHost.create('Local status reaction'));
    const tasks: Promise<unknown>[] = [];
    let once = false;
    const stop = B.host!.groupProjectHost.onOperationsChanged(group => {
      if (group !== id || once) return; once = true;
      const task = Promise.resolve().then(async () => {
        expect(B.authority!.currentGroupWriteScope(id)).toBeUndefined();
        await B.host!.groupProjectHost.update(local.id, { description: 'ordinary status listener' });
      });
      void task.catch(() => undefined); tasks.push(task);
    });
    const stopEvent = B.events!.onAppEvent(event => {
      if (event.type !== 'actions.changed') return;
      const task = new Promise<void>(resolve => { setTimeout(resolve, 0); }).then(async () => {
        expect(B.authority!.currentGroupWriteScope(id)).toBeUndefined();
        await B.host!.groupProjectHost.update(local.id, { instructions: 'ordinary direct app reaction' });
      });
      void task.catch(() => undefined); tasks.push(task);
    });
    try {
      await as(B, async h => B.authority!.withGroupWriteScope({ groupProjectId: id, active: true, effects: new Set(), check: () => {} }, async () => {
        B.events!.publishAppEvent({ type: 'actions.changed' });
        await h.groupProjectHost.post(id, 'user', 'work', 'status origin');
      }));
      await Promise.all(tasks);
      expect(once).toBe(true);
      expect(await as(B, h => h.groupProjectHost.get(local.id))).toMatchObject({ description: 'ordinary status listener', instructions: 'ordinary direct app reaction' });
    } finally { stop(); stopEvent(); }
  });

  it('finishes verified self-departure by removing lead and admin without resurrecting them on rejoin', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'lead', 'allow'); await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow');
      h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    vi.doMock('./group-project-roles', () => A.roles!);
    try {
      const write = item(id, { op: 'membership', patch: { addExplicit: [], removeExplicit: [who], addExcluded: [], removeExcluded: [], set: {} } }, { agentId: 'builder', label: 'Builder' });
      expect((await send(write, admission().authority)).results[0].status).toBe('applied');
      expect((await as(A, h => h.groupProjectHost.getMembership(id))).explicit.some(entry => entry.address === who)).toBe(false);
      for (const role of ['lead', 'admin'] as const) expect(await as(A, async () => A.roles!.roleModeOf(who, id, role))).toBe('off');
      await as(A, h => h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'rejoined' }); }));
      for (const role of ['lead', 'admin'] as const) expect(await as(A, async () => A.roles!.roleModeOf(who, id, role))).toBe('off');
      const attempt = { ...item(id, { op: 'update', fields: { name: 'not admin after rejoin' } }, { agentId: 'builder', label: 'Builder' }), id: 'new-after-rejoin' };
      expect((await send(attempt, admission().authority)).results[0].status).toBe('refused');
      expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    } finally { vi.doUnmock('./group-project-roles'); }
  });

  it('stops between self-departure role reductions when the original request retires and reports partial effects', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'lead', 'allow'); await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow');
      h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const { live, authority } = admission(), rename = fs.promises.rename;
    vi.doMock('./group-project-roles', () => A.roles!);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      const result = await rename(from, to);
      if (String(to).startsWith(A.home) && path.basename(String(to)) === 'agent-grants.json') live.request = false;
      return result;
    });
    const write = item(id, { op: 'membership', patch: { addExplicit: [], removeExplicit: [who], addExcluded: [], removeExcluded: [], set: {} } }, { agentId: 'builder', label: 'Builder' });
    try { await expect(send(write, authority)).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { spy.mockRestore(); vi.doUnmock('./group-project-roles'); }
    expect(await as(A, async () => A.roles!.roleModeOf(who, id, 'lead'))).toBe('off');
    expect(await as(A, async () => A.roles!.roleModeOf(who, id, 'admin'))).toBe('allow');
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).explicit.some(entry => entry.address === who)).toBe(false);
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
  });

  it('write clock: retains an admissible future-skew receipt across TTL housekeeping and restart without another effect', async () => {
    const ttl = 7 * 24 * 60 * 60_000, start = Date.now();
    const id = await sharedProject();
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'clock original effect' }), queuedAt: new Date(start + 30_000).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const read = () => as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
    const tick = async (at: number, suffix: string) => {
      clock.mockReturnValue(at);
      const fresh = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: suffix }), id: suffix, queuedAt: new Date(at).toISOString() };
      expect((await send(fresh, admission().authority)).results[0].status).toBe('applied');
    };
    try {
      const first = await send(original, admission().authority); expect(first.results[0].status).toBe('applied');
      await tick(start + ttl + 15_000, 'housekeeping-in-skew-gap');
      expect((await read()).items.some((row: { id: string }) => row.id === original.id)).toBe(true);
      expect(await send(original, admission().authority)).toEqual(first);
      await as(A, async () => { A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A)); });
      expect(await send(original, admission().authority)).toEqual(first);
      await tick(start + ttl + 59_999, 'before-safe-retention-boundary');
      expect((await read()).items.some((row: { id: string }) => row.id === original.id)).toBe(true);
      await tick(start + ttl + 60_000, 'at-safe-retention-boundary');
      expect((await read()).items.some((row: { id: string }) => row.id === original.id)).toBe(false);
      await expect(send(original, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'clock original effect')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it.each([30_001, 60_000])('write clock: refuses sender ahead by %sms deterministically before a claim or native effect', async offset => {
    const id = await sharedProject(), start = Date.now(), before = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'future not admitted' }), queuedAt: new Date(start + offset).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const result = await send(original, admission().authority);
      expect(result.results).toEqual([{ id: original.id, status: 'refused', reason: expect.stringContaining('clock') }]);
      expect(await as(A, async () => fs.existsSync(A.paths!.networkAppliedPath()))).toBe(false);
      expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(before);
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it.each([-30_000, 0, 30_000])('write clock: preserves accepted %sms timestamp boundary and duplicate identity', async offset => {
    const id = await sharedProject(), start = Date.now();
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'accepted clock effect' }), queuedAt: new Date(start + offset).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const first = await send(original, admission().authority); expect(first.results[0].status).toBe('applied');
      expect(await send(original, admission().authority)).toEqual(first);
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'accepted clock effect')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it('write clock: keeps legacy admission and legacy receipt TTL behavior unchanged', async () => {
    const id = await sharedProject(), start = Date.now(), ttl = 7 * 24 * 60 * 60_000;
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'legacy clock effect' }), queuedAt: new Date(start + 60_000).toISOString() };
    const legacy = (write: QueuedWrite) => as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, { v: 1, writes: [write] }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const first = await legacy(original); expect(first.results[0].status).toBe('applied'); expect(await legacy(original)).toEqual(first);
      const initial = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
      const retiredAt = Date.parse(initial.items[0].at) + ttl + 1;
      clock.mockReturnValue(retiredAt);
      const fresh = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'legacy housekeeping' }), id: 'legacy-fresh', queuedAt: new Date(retiredAt).toISOString() };
      expect((await legacy(fresh)).results[0].status).toBe('applied');
      const receipts = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
      expect(receipts.items.some((row: { id: string }) => row.id === original.id)).toBe(false);
      await expect(legacy(original)).rejects.toMatchObject({ code: 'outcome_unknown' });
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'legacy clock effect')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it.each(['invalid', 'expired'] as const)('write clock: keeps %s provenance uncertain instead of claiming a new write', async kind => {
    const id = await sharedProject(), start = Date.now(), ttl = 7 * 24 * 60 * 60_000;
    const write = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'not admitted' }), queuedAt: kind === 'invalid' ? 'not-a-time' : new Date(start - ttl).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
      expect(await as(A, async () => fs.existsSync(A.paths!.networkAppliedPath()))).toBe(false);
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('write clock: a pre-claim skew refusal leaves later valid work in the same batch available', async () => {
    const id = await sharedProject(), start = Date.now();
    const bad = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'bad clock' }), queuedAt: new Date(start + 30_001).toISOString() };
    const good = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'fresh valid clock' }), id: 'fresh-valid', queuedAt: new Date(start).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const result = await as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, { v: 1, writes: [bad, good] }, admission().authority));
      expect(result.results.map(row => row.status)).toEqual(['refused', 'applied']);
      const receipts = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
      expect(receipts.items.map((row: { id: string }) => row.id)).toEqual([good.id]);
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(post => post.body)).toEqual(['fresh valid clock']);
    } finally { clock.mockRestore(); }
  });

  it('write clock: the actual connected sender settles a host skew refusal without retaining an unknown claim', async () => {
    const id = await sharedProject();
    const sendWrites = vi.fn(async (_machine: string, writes: unknown[]) => {
      const result = await as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes })), admission().authority));
      return readWriteResponse(wire(result));
    });
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    // The sender uses a fresh Date; host admission reads Date.now. No process or live peer is involved.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60_000);
    try {
      await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'not admitted for skew'))).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('clock') });
      expect(sendWrites).toHaveBeenCalledOnce();
      const operations = await as(B, h => h.groupProjectHost.operations(id));
      expect(operations.operations).toHaveLength(1); expect(operations.operations[0].outcome.status).toBe('refused');
      const outbox = await as(B, async () => JSON.parse(await fsp.readFile(B.paths!.networkOutboxPath(), 'utf8')));
      expect(outbox.items).toEqual([]);
      await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(sendWrites).toHaveBeenCalledOnce();
      expect(await as(A, async () => fs.existsSync(A.paths!.networkAppliedPath()))).toBe(false);
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('write clock: a host rollback cannot label an already-applied identity as a definite pre-claim refusal', async () => {
    const id = await sharedProject(), start = Date.now();
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'effect before rollback' }), queuedAt: new Date(start).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const first = await send(original, admission().authority); expect(first.results[0].status).toBe('applied');
      clock.mockReturnValue(start - 30_001);
      await expect(send(original, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown', message: expect.stringContaining('may have been admitted') });
      clock.mockReturnValue(start);
      expect(await send(original, admission().authority)).toEqual(first);
      // An evicted receipt's persisted barrier is also evidence of possible prior admission.
      await as(A, async () => {
        const file = A.paths!.networkAppliedPath(), saved = JSON.parse(await fsp.readFile(file, 'utf8'));
        saved.items = saved.items.filter((row: { id: string }) => row.id !== original.id);
        saved.watermarks = { [B.fp]: Date.parse(original.queuedAt) };
        await fsp.writeFile(file, JSON.stringify(saved));
        A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A));
      });
      clock.mockReturnValue(start - 30_001);
      await expect(send(original, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown', message: expect.stringContaining('may have been admitted') });
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'effect before rollback')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it('evicts settled receipts atomically with sender watermarks, permits safe out-of-order/equal-time new work and retains uncertain claims', async () => {
    const id = await sharedProject(), old = Date.now() - 60_000;
    const first = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'old real effect' }), queuedAt: new Date(old).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(old);
    try { expect((await send(first, admission().authority)).results[0].status).toBe('applied'); }
    finally { clock.mockRestore(); }
    const { createHash } = await import('crypto'), { canonical } = await import('../../shared/canonical');
    const protectedBody = { ...first, id: 'protected-unknown', queuedAt: new Date(old - 1).toISOString() };
    await as(A, async () => {
      const file = A.paths!.networkAppliedPath(), saved = JSON.parse(await fsp.readFile(file, 'utf8')), base = saved.items[0];
      const uncertain = { ...base, id: protectedBody.id, queuedAt: protectedBody.queuedAt, at: new Date(old - 1).toISOString(),
        result: { id: protectedBody.id, status: 'refused', reason: 'unknown fixture claim' },
        provenance: { ...base.provenance, payloadHash: createHash('sha256').update(canonical(protectedBody)).digest('hex'), phase: 'uncertain' } };
      saved.items = [base, uncertain, ...Array.from({ length: 1998 }, (_, n) => ({ ...base,
        id: `settled-fixture-${n}`, queuedAt: new Date(old + n + 1).toISOString(), at: new Date(old + n + 1).toISOString(),
        result: { ...base.result, id: `settled-fixture-${n}` }, provenance: { ...base.provenance, payloadHash: `fixture-${n}`, phase: 'settled' } }))];
      await fsp.writeFile(file, JSON.stringify(saved));
      A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A));
    });
    const fresh = (key: string, time: number) => ({ ...item(id, { op: 'post', sender: 'user', topic: 'work', body: key }), id: key, queuedAt: new Date(time).toISOString() });
    expect((await send(fresh('new-equal-first', old + 500), admission().authority)).results[0].status).toBe('applied');
    await expect(send(first, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    // Same-time IDs are legitimate above the retired barrier; global newest-time ordering would reject the next call incorrectly.
    expect((await send(fresh('new-equal-second', old + 500), admission().authority)).results[0].status).toBe('applied');
    expect((await send(fresh('new-out-of-order', old + 300), admission().authority)).results[0].status).toBe('applied');
    await expect(send(fresh('unknown-behind-barrier', old + 1), admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    await expect(send(fresh('unknown-equal-barrier', old + 2), admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    await expect(send(protectedBody, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    let saved = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
    expect(saved.items).toHaveLength(2000); expect(saved.watermarks[B.fp]).toBe(old + 2);
    expect(saved.items.find((row: { id: string }) => row.id === 'protected-unknown').provenance.phase).toBe('uncertain');
    const third = Array(16).fill('cc').join(':');
    A.host!.groupProjectHost.setNetworkLink({ ...linkFor(A), isMember: machine => machine === third || linkFor(A).isMember(machine) });
    expect((await as(A, h => h.groupProjectHost.applyRemoteWrites(third, { v: 1, writes: [fresh('different-sender-old-time', old)] }, admission().authority))).results[0].status).toBe('applied');
    await as(A, async () => { A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A)); });
    await expect(send(first, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    saved = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
    expect(saved.watermarks[B.fp]).toBeGreaterThanOrEqual(old + 2);
    expect(saved.items.some((row: { id: string }) => row.id === 'protected-unknown')).toBe(true);
    const posts = await as(A, h => h.groupProjectHost.readTopic(id, 'work'));
    expect(posts.map(row => row.body)).toEqual(['old real effect', 'new-equal-first', 'new-equal-second', 'new-out-of-order', 'different-sender-old-time']);
  });

  it('refuses capacity with only protected receipts and rejects replacement pairing before any claim', async () => {
    const id = await sharedProject();
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'original once' });
    await send(write, admission().authority);
    await as(A, async () => {
      const file = A.paths!.networkAppliedPath(), saved = JSON.parse(await fsp.readFile(file, 'utf8')), base = saved.items[0];
      saved.items = Array.from({ length: 2000 }, (_, n) => ({ ...base, id: n ? `protected-${n}` : base.id,
        result: { id: n ? `protected-${n}` : base.id, status: 'refused', reason: 'unknown' }, provenance: { ...base.provenance, phase: n % 2 ? 'uncertain' : 'claimed' } }));
      await fsp.writeFile(file, JSON.stringify(saved));
      A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A));
    });
    const before = await as(A, async () => fsp.readFile(A.paths!.networkAppliedPath(), 'utf8'));
    const seq = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    const response = await send({ ...write, id: 'new-at-capacity', write: { op: 'post', sender: 'user', topic: 'work', body: 'not started' } }, admission().authority);
    expect(response.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('pending or uncertain') });
    await expect(send(write, admission('replacement-pairing').authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(await as(A, async () => fsp.readFile(A.paths!.networkAppliedPath(), 'utf8'))).toBe(before);
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(seq);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['original once']);
  });

  it('retains a durable non-replayable claim when final receipt persistence fails after a post', async () => {
    const id = await sharedProject();
    const rename = fs.promises.rename;
    let saves = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).startsWith(A.home) && path.basename(String(to)) === 'network-applied.json' && ++saves === 2) throw new Error('settlement unavailable');
      return rename(from, to);
    });
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'survives lost receipt' });
    try { await expect(send(write, admission().authority)).rejects.toThrow('settlement unavailable'); }
    finally { spy.mockRestore(); }
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'survives lost receipt')).toHaveLength(1);
  });
});

describe('contiguous group outbox batches', () => {
  const stored = () => as(B, async () => JSON.parse(await fsp.readFile(B.paths!.networkOutboxPath(), 'utf8')).items as Array<QueuedWrite & { attempt?: { batchId: string; payloadHash: string } }>);
  const authority: GroupWriteAuthority = { key: 'outbox-batch-pairing', assertRequest: () => {}, assertOperation: () => {} };
  const receive = async (_host: string, writes: QueuedWrite[]) => readWriteResponse(wire(await as(A, h =>
    h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes })), authority))));
  const submit = (id: string, body: string, agent = false) => as(B, h => h.groupProjectHost.post(id, agent ? 'builder' : 'user', 'work', body,
    agent ? { author: { agentId: 'builder', label: 'Builder' } } : undefined));
  const memberProject = async () => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'x' });
    }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    return id;
  };

  it('flushes a contiguous author run in order, caps batches at 20 and durably claims every original ID before send', async () => {
    const id = await sharedProject();
    down.add('Desk');
    for (let index = 0; index < 23; index++) await submit(id, `ordered-${index}`);
    const original = await stored();
    const batches: string[][] = [];
    const sendWrites = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      batches.push(writes.map(write => write.id));
      const saved = await stored();
      const claims = writes.map(write => saved.find(row => row.id === write.id)!.attempt);
      expect(claims.every(claim => claim?.batchId === claims[0]?.batchId)).toBe(true);
      expect(claims[0]).toMatchObject({ version: 1, host: A.fp, sourceMachine: B.fp, batchId: expect.any(String) });
      const { createHash } = await import('crypto');
      const { canonical } = await import('../../shared/canonical');
      expect(claims[0]?.payloadHash).toBe(createHash('sha256').update(canonical(writes)).digest('hex'));
      for (const write of writes) expect(write).toEqual((({ host: _host, ...item }) => item)(original.find(row => row.id === write.id)! as QueuedWrite & { host: string }));
      return receive(host, writes);
    });
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(batches.map(batch => batch.length)).toEqual([20, 3]);
    expect(batches.flat()).toEqual(original.map(row => row.id));
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(Array.from({ length: 23 }, (_, index) => `ordered-${index}`));
    expect(await stored()).toEqual([]);
  });

  it('does not reopen an author run after another author, while both lanes retain their order', async () => {
    const id = await memberProject();
    down.add('Desk');
    await submit(id, 'person first'); await submit(id, 'agent', true);
    await submit(id, 'person second'); await submit(id, 'person third');
    const original = await stored(), batches: string[][] = [];
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites: async (host, writes) => {
      batches.push(writes.map(write => write.id)); return receive(host, writes);
    } });
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(batches).toEqual([original.slice(0, 2).map(row => row.id), original.slice(2).map(row => row.id)]);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['person first', 'agent', 'person second', 'person third']);
  });

  it('stops an Ask lane inside the batch and across batches, leaves other authors available, and resumes only skipped entries', async () => {
    const id = await memberProject();
    down.add('Desk');
    await submit(id, 'agent first', true); await submit(id, 'agent second', true);
    await submit(id, 'person'); await submit(id, 'agent third', true);
    let approved = false;
    const gate = vi.fn((check: import('./group-project-host').RemoteWriteCheck) => approved ? undefined : ({ status: 'needs_approval' as const,
      requestId: `ask_${check.write.id}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const sendWrites = vi.fn(receive);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledTimes(1);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['person']);
    expect((await stored()).map(row => row.attempt)).toEqual([undefined, undefined, undefined]);
    approved = true;
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(2);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['person', 'agent first', 'agent second', 'agent third']);
    expect(await stored()).toEqual([]);
  });

  it('does not send a later batch from the lane after an ambiguous reply, including after reopening', async () => {
    const id = await sharedProject();
    down.add('Desk');
    for (let index = 0; index < 22; index++) await submit(id, `uncertain-${index}`);
    const original = await stored();
    const sendWrites = vi.fn(async (host: string, writes: QueuedWrite[]) => { await receive(host, writes); throw new Error('reply lost'); });
    const link = { ...linkFor(B), sendWrites, sync: async () => ({ v: 1 as const, projects: [], unchanged: [id], tombstones: [] }) };
    B.host!.groupProjectHost.setNetworkLink(link);
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink(link);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect(sendWrites.mock.calls[0][1].map(row => row.id)).toEqual(original.slice(0, 20).map(row => row.id));
    expect((await stored()).slice(20).map(row => row.attempt)).toEqual([undefined, undefined]);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work')))).toHaveLength(20);
  });

  it('the ordered receiver admits no later effect after an uncertain settlement inside a multi-item batch', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await submit(id, 'first uncertain'); await submit(id, 'never reached'); await submit(id, 'also never reached');
    const sendWrites = vi.fn(receive);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites,
      sync: async () => ({ v: 1 as const, projects: [], unchanged: [id], tombstones: [] }) });
    const rename = fs.promises.rename;
    let saves = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).startsWith(A.home) && path.basename(String(to)) === 'network-applied.json' && ++saves === 2) throw new Error('settlement unavailable');
      return rename(from, to);
    });
    down.delete('Desk');
    try { await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); }
    finally { spy.mockRestore(); }
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect(sendWrites.mock.calls[0][1]).toHaveLength(3);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['first uncertain']);
    expect((await stored()).every(row => row.attempt !== undefined)).toBe(true);
  });

  it.each([false, true])('never resends an interrupted claim or any later write in its lane (agent=%s)', async agent => {
    const id = await memberProject();
    const lost = vi.fn(async () => { throw new Error('unknown dispatch'); });
    const sync = async () => ({ v: 1 as const, projects: [], unchanged: [id], tombstones: [] });
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites: lost, sync });
    await expect(submit(id, 'interrupted', agent)).rejects.toMatchObject({ code: 'outcome_unknown' });
    const original = (await stored())[0];
    down.add('Desk');
    await submit(id, 'later one', agent); await submit(id, 'later two', agent); await submit(id, 'other author', !agent);
    const sendWrites = vi.fn(receive);
    B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites, sync });
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect(sendWrites.mock.calls[0][1]).toMatchObject([{ write: { body: 'other author' } }]);
    expect(await stored()).toHaveLength(3);
    expect((await stored())[0]).toEqual(original);
    expect((await stored()).slice(1).every(row => row.attempt === undefined)).toBe(true);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['other author']);
  });
});

describe('durable uncertain group outbox', () => {
  const stored = () => as(B, async () => JSON.parse(await fsp.readFile(B.paths!.networkOutboxPath(), 'utf8')).items);
  const reopen = () => { B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink(linkFor(B)); };

  it.each(['connected', 'flush'] as const)('%s send persists BEFORE POST and never posts again on reconnect or reopen after lost reply', async entry => {
    const id = await sharedProject();
    const real = linkFor(B), calls: QueuedWrite[][] = [];
    const sendWrites = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      calls.push(writes);
      const saved = await stored();
      expect(saved.find((row: QueuedWrite) => row.id === writes[0].id).attempt).toMatchObject({ version: 1, host: A.fp, sourceMachine: B.fp, batchId: expect.any(String), payloadHash: expect.any(String) });
      expect(Object.keys(writes[0]).sort()).toEqual(['author', 'groupProjectId', 'id', 'queuedAt', 'write']);
      await real.sendWrites(host, writes);
      throw new Error('reply lost after host applied');
    });
    const sync = vi.fn(async () => ({ v: 1 as const, projects: [], unchanged: [id], tombstones: [] }));
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites, sync });
    if (entry === 'flush') down.add('Desk');
    const submit = () => as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'lost answer'));
    if (entry === 'connected') await expect(submit()).rejects.toMatchObject({ code: 'outcome_unknown' });
    else { expect((await submit()).pending).toBeDefined(); down.delete('Desk'); await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); }
    // Force an inconclusive read: absence must not settle or requeue the claim.
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites, sync });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ outcome: { status: 'unknown' } }]);
    const original = (await stored())[0];
    reopen();
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites, sync });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect((await stored())[0]).toEqual(original);
    // An actual exact deterministic host record settles only its own operation.
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: original.id, outcome: { status: 'applied' } }]);
    expect(await stored()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(row => row.body === 'lost answer')).toHaveLength(1);
  });

  it('keeps interrupted pre-POST claims unknown, rejects field-only evidence, and accepts a fresh human edit with fresh provenance', async () => {
    const id = await sharedProject();
    const real = linkFor(B);
    const sendWrites = vi.fn(async () => { throw new Error('connection lost; dispatch unknown'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'same fields'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const original = (await stored())[0];
    // The host independently has the same content, but it does not identify this intent.
    await as(A, h => h.groupProjectHost.post(id, 'user', 'work', 'same fields'));
    reopen();
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: original.id, outcome: { status: 'unknown' } }]);
    const gate = vi.fn(() => undefined);
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const fresh = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      const saved = (await stored()).find((row: QueuedWrite) => row.id === writes[0].id);
      expect(saved.id).not.toBe(original.id);
      expect(saved.attempt.batchId).not.toBe(original.attempt.batchId);
      expect(saved.author).toEqual({ label: 'user' });
      return real.sendWrites(host, writes);
    });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: fresh });
    await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'fresh explicit human edit'));
    expect(fresh).toHaveBeenCalledTimes(1);
    // The native author policy admits the person, not an old agent approval.
    expect(gate).not.toHaveBeenCalled();
    expect(await stored()).toEqual([original]);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('retains unknown through host removal and preserves definitely unsent offline operations', async () => {
    const id = await sharedProject();
    const real = linkFor(B);
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: async () => { throw new Error('lost'); } });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unknown'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const unknown = (await stored())[0];
    down.add('Desk');
    expect((await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'offline'))).pending).toBeDefined();
    expect((await stored()).find((row: QueuedWrite) => row.id !== unknown.id).attempt).toBeUndefined();
    await as(B, h => h.groupProjectHost.machineRemoved(A.fp));
    expect(await stored()).toEqual([]);
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === unknown.id)).toMatchObject({ outcome: { status: 'unknown' }, settledAt: expect.any(String) });
  });
  it('makes unknown housekeeping dismissible and preserves its Unknown history without replay', async () => {
    const id = await sharedProject(), real = linkFor(B), post = vi.fn(async () => { throw new Error('lost inbox setup reply'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await expect(as(B, h => h.groupProjectHost.ensureInbox(id, 'Builder', 'builder'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const old = (await stored())[0];
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: old.id, op: 'ensureInbox', outcome: { status: 'unknown' } }]);
    await as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, () => {}));
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(post).toHaveBeenCalledTimes(1);
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: old.id, outcome: { status: 'unknown' }, settledAt: expect.any(String) }]);
  });

  it('does not charge unknown claims to unsent admission capacity', async () => {
    const id = await sharedProject(), real = linkFor(B);
    const post = vi.fn(async () => { throw new Error('lost'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unknown'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const original = (await stored())[0];
    await as(B, async () => fsp.writeFile(B.paths!.networkOutboxPath(), JSON.stringify({ version: 1, items: Array.from({ length: 200 }, (_, index) => ({ ...original, id: index ? `unknown-${index}` : original.id })) })));
    reopen(); down.add('Desk');
    const queued = await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'new definitely unsent'));
    expect(queued.pending).toBeDefined(); expect(await stored()).toHaveLength(201);
    expect((await as(B, h => h.groupProjectHost.get(id)))!.network!.waitingWrites).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('human dismissal durably archives Unknown, releases its lane and never reposts it after restart', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`, real = linkFor(B);
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'member' }); }));
    const sends: QueuedWrite[][] = [];
    const sendWrites = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      sends.push(writes);
      if (sends.length === 1) throw new Error('unknown first outcome');
      return real.sendWrites(host, writes);
    });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    const submit = (body: string) => as(B, h => h.groupProjectHost.post(id, 'builder', 'work', body, { author: { agentId: 'builder', label: 'Builder' } }));
    await expect(submit('old unknown')).rejects.toMatchObject({ code: 'outcome_unknown' });
    const old = (await stored())[0];
    await expect(as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, undefined as never))).rejects.toThrow('human_window_required');
    expect((await submit('fresh queued intent')).pending).toBeDefined(); expect(sendWrites).toHaveBeenCalledTimes(1);
    const fresh = (await stored()).find((row: QueuedWrite) => row.id !== old.id);
    await as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, () => {}));
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === old.id)).toMatchObject({ outcome: { status: 'unknown' }, settledAt: expect.any(String) });
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sends.map(batch => batch.map(row => row.id))).toEqual([[old.id], [fresh.id]]);
    expect(fresh.id).not.toBe(old.id);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['fresh queued intent']);
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(sendWrites).toHaveBeenCalledTimes(2);
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === old.id)?.outcome.status).toBe('unknown');
  });

  it.each(['history', 'release'] as const)('retains the original human window fence through actual %s persistence', async phase => {
    const id = await sharedProject(), real = linkFor(B), post = vi.fn(async () => { throw new Error('lost'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unknown'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const old = (await stored())[0]; let live = true;
    const open = fs.promises.open, file = phase === 'history' ? 'network-operations.json' : 'network-outbox.json';
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).startsWith(B.home) && String(args[0]).includes(file)) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); live = false; });
      }
      return handle;
    });
    try { await expect(as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, () => { if (!live) throw new Error('original window retired'); }))).rejects.toThrow(); }
    finally { spy.mockRestore(); }
    expect(await stored()).toEqual([old]);
    const status = (await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === old.id)!;
    expect(status.outcome.status).toBe('unknown');
    expect(!!status.settledAt).toBe(phase === 'release');
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(post).toHaveBeenCalledTimes(1);
    if (phase === 'release') expect(await stored()).toEqual([]);
  });

  it('archives unknown on actual replica deletion without manufacturing refusal or resubmitting', async () => {
    const id = await sharedProject(), real = linkFor(B), post = vi.fn(async () => { throw new Error('lost'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unknown'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const old = (await stored())[0];
    await as(A, h => h.groupProjectHost.delete(id));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    expect(await stored()).toEqual([]); expect(await as(B, h => h.groupProjectHost.get(id))).toBeNull();
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: old.id, outcome: { status: 'unknown' }, settledAt: expect.any(String) }]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(['lost', 'success'] as const)('keeps a dismissed in-flight outcome truthful after its late %s reply', async reply => {
    const id = await sharedProject(), real = linkFor(B);
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
    const post = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      entered(); await barrier; const result = await real.sendWrites(host, writes);
      if (reply === 'lost') throw new Error('late reply lost'); return result;
    });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    const pending = as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'one in-flight original'));
    void pending.catch(() => undefined); await ready;
    const old = (await stored())[0];
    await as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, () => {})); release();
    if (reply === 'lost') await expect(pending).rejects.toMatchObject({ code: 'outcome_unknown' }); else await pending;
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === old.id)?.outcome.status).toBe(reply === 'lost' ? 'unknown' : 'applied');
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(post).toHaveBeenCalledTimes(1);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(row => row.body === 'one in-flight original')).toHaveLength(1);
  });

});

async function sharedProject(): Promise<string> {
  const project = await as(A, (h) => h.groupProjectHost.create('Launch', network));
  await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
  return project.id;
}

describe('network group projects across two desktops (#3363)', () => {
  it('delivers a host post to a distinct-name running replica member subscribed to its inbox', async () => {
    const id = await sharedProject();
    const address = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, d => {
        d.explicit.push({ address, kind: 'durable', name: 'builder', addedAt: 'x' });
        d.subscriptions = { [address]: { add: ['inbox-builder'], remove: [] } };
      });
      await h.groupProjectHost.ensureInbox(id, 'builder', address);
    });
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    const sendMessage = vi.fn(async () => ({ delivery: 'prompt' as const }));
    await as(B, async () => {
      const { registerChatRuntime } = await import('./agent-runtime');
      const { agentRegistry } = await import('./agent-registry');
      const { isAgentAlive } = await import('./group-project-lifecycle');
      agentRegistry.register('builder', { projectPath: '/b/app', orchestrator: 'claude-code', runtime: 'chat' });
      registerChatRuntime({ agentId: 'builder', kind: 'chat', isRunning: () => true, getState: () => 'idle', sendMessage } as unknown as import('../../shared/chat').AgentRuntime);
      expect(isAgentAlive('builder')).toBe(true);
      B.membership!.watchGroupProjectMembership();
      B.delivery!.watchGroupProjectDelivery();
    });
    await as(A, h => h.groupProjectHost.post(id, 'lead@Launch', 'inbox-builder', 'hello from the host'));
    // A changed notice causes syncFrom on the receiving computer; exercise its complete apply/event/delivery path.
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    await as(B, async h => {
      expect(await h.groupProjectHost.get(id)).toBeTruthy();
      const membership = await h.groupProjectHost.getMembership(id);
      const inbox = await h.groupProjectHost.inboxFor(id, 'builder', address);
      expect(B.delivery!.memberSubscriptions(membership, address, inbox).has('inbox-builder')).toBe(true);
      expect(await h.groupProjectHost.readTopic(id, 'inbox-builder')).toEqual(expect.arrayContaining([expect.objectContaining({ body: 'hello from the host' })]));
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1), { timeout: B.delivery!.COALESCE_MS + 1500 });
    });
  }, 25_000);

  it('a copy appears on the other computer, named by its host, and its posts reach the host and back', async () => {
    const id = await sharedProject();
    const copy = await as(B, (h) => h.groupProjectHost.get(id));
    expect(copy).toMatchObject({ name: 'Launch', hostName: 'Desk', host: { machine: A.fp }, network: { role: 'replica', state: 'online', waitingWrites: 0 } });
    expect(await as(A, (h) => h.groupProjectHost.get(id))).toMatchObject({ hostName: 'This computer', network: { role: 'host' } });

    // An agent on the non-host computer, a member, posts: the host applies it, and every member computer shows it.
    await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => {
      m.explicit.push({ address: `agent_b@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
    }));
    const posted = await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'from the studio', { author: { agentId: 'agent_b', label: 'builder@Studio' }, urgent: true }));
    expect(posted.urgent).toBe(true);
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work')))[0].urgent).toBe(true);
    expect(posted.senderAddress).toBe(`agent_b@${B.fp}`);
    expect(posted.pending).toBeUndefined();
    expect(posted.seq).toBeGreaterThan(1);
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work')))[0].senderAddress).toBe(`agent_b@${B.fp}`);
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['from the studio']);
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['from the studio']);
  });

  it('with the host off, reads come from the copy and writes queue; when it returns they are applied in order', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.post(id, 'lead@Desk', 'work', 'before'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    down.add('Desk');

    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['before']);
    const first = await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'one'));
    const second = await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'two'));
    expect(first.pending).toEqual({ waitingFor: 'Desk' });
    expect(second.pending).toEqual({ waitingFor: 'Desk' });
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { state: 'cached', waitingWrites: 2 } });

    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['before', 'one', 'two']);
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['before', 'one', 'two']);
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { state: 'online', waitingWrites: 0 } });
  });

  it('a queued write the host refuses tells its author why, and the copy of a deleted group project goes', async () => {
    const id = await sharedProject();
    await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => {
      m.explicit.push({ address: `agent_b@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
    }));
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'too late', { author: { agentId: 'agent_b', label: 'builder@Studio' } }));
    await as(A, (h) => h.groupProjectHost.delete(id));
    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    expect(refusals).toEqual([{ on: 'Studio', refusal: expect.objectContaining({ groupProjectId: id, op: 'post', reason: expect.stringContaining('deleted'), author: { agentId: 'agent_b', label: 'builder@Studio' } }) }]);
    // A member that was offline during the delete purges its copy on reconnect (#3364).
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
  });

  it('a write refused while the host is online is refused to the caller at once', async () => {
    const id = await sharedProject();
    await expect(as(B, (h) => h.groupProjectHost.post(id, 'user', 'system', 'nope'))).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('reserved') });
  });

  it('catches up from the last sequence number it saw, dropping what the host removed', async () => {
    const id = await sharedProject();
    const keep = await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'keep'));
    const drop = await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'drop'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    down.add('Studio');
    await as(A, (h) => h.groupProjectHost.deleteMessage(id, 'work', drop.id));
    await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'new'));
    await as(A, (h) => h.groupProjectHost.update(id, { description: 'renamed while away' }));
    down.delete('Studio');
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.id)).toEqual(
      (await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.id),
    );
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['keep', 'new']);
    expect(keep.id).toBeTruthy();
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ description: 'renamed while away', seq: (await as(A, (h) => h.groupProjectHost.get(id)))!.seq });
  });

  it('unread counts match on both computers for the same read markers (#1559)', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'one'));
    const marker = (await as(A, (h) => h.groupProjectHost.readTopic(id, 'work')))[0].timestamp;
    await new Promise((r) => setTimeout(r, 5));
    await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'two'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    const since = { work: marker };
    const counts = async (m: Machine) => Object.fromEntries((await as(m, (h) => h.groupProjectHost.readDigest(id, since))).map((d) => [d.topic, d.newMessageCount]));
    expect(await counts(B)).toEqual(await counts(A));
    expect((await counts(B)).work).toBe(1);
  });

  it('membership changes on a copy are applied by the host to its own record', async () => {
    const id = await sharedProject();
    await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => {
      m.explicit.push({ address: `agent_b@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z', name: 'builder' });
    }));
    expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).explicit.map((e) => e.address)).toEqual([`agent_b@${B.fp}`]);
    expect((await as(B, (h) => h.groupProjectHost.getMembership(id))).explicit.map((e) => e.address)).toEqual([`agent_b@${B.fp}`]);
    // A copy names this computer's agents with its machine, and the host's agents bare.
    const copy = (await as(B, (h) => h.groupProjectHost.get(id)))!;
    await expect(as(B, async (h) => [h.groupProjectHost.localAgentId(copy, `agent_b@${B.fp}`), h.groupProjectHost.localAgentId(copy, 'lead')])).resolves.toEqual(['agent_b', null]);
  });

  it('an MCP membership edit carries its agent author and cannot use the housekeeping exemption', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (draft) => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'x' });
    }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    const checks: Array<{ address: string; action: string }> = [];
    A.host!.groupProjectHost.setRemoteWriteGate((check) => {
      checks.push({ address: check.address, action: check.action });
      return 'Host admin is off';
    });
    await expect(as(B, () => B.membership!.excludeMember(id, 'builder', { author: { agentId: 'builder', label: 'Builder' } })))
      .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('Host admin is off') });
    expect(checks).toEqual([{ address: `builder@${B.fp}`, action: 'group_project.admin' }]);
    expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).excluded).toEqual([]);
    A.host!.groupProjectHost.setRemoteWriteGate(() => undefined);
    await as(B, () => B.membership!.excludeMember(id, 'builder', { author: { agentId: 'builder', label: 'Builder' } }));
    expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).excluded.map((e) => e.address)).toContain(`builder@${B.fp}`);
  });

  it('reports dropped membership entries on an immediately applied first send', async () => {
    const id = await sharedProject();
    await as(B, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.subscriptions = { builder: { add: ['updates'], remove: [] }, ghost: { add: ['lost'], remove: [] } };
    }));
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).subscriptions).toEqual({ [`builder@${B.fp}`]: { add: ['updates'], remove: [] } });
    expect(refusals.some(entry => entry.on === B.name && JSON.stringify(entry.refusal).includes('ghost'))).toBe(true);
  });

  it.each([false, true])('freezes qualified membership across approval retries (offline=%s)', async (offline) => {
    const id = await sharedProject();
    let approved = false;
    const gate = vi.fn((check: import('./group-project-host').RemoteWriteCheck) => approved ? undefined : ({ status: 'needs_approval' as const, requestId: `review_${check.write.id}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    if (offline) down.add('Desk');
    await as(B, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.subscriptions = { builder: { add: ['updates'], remove: [] }, ghost: { add: ['lost'], remove: [] } };
    }, { author: { agentId: 'builder', label: 'Builder' } }));
    down.delete('Desk');
    if (offline) await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(gate).toHaveBeenCalledTimes(1);
    const first = structuredClone(gate.mock.calls[0][0].write);
    expect(first.write).toMatchObject({ op: 'membership', patch: { set: { subscriptions: { [`builder@${B.fp}`]: { add: ['updates'], remove: [] } } } } });
    expect(JSON.stringify(first)).not.toContain('ghost');
    // Agent facts can change while the human reviews. Reload the durable outbox too.
    B.projects![0].agents = [];
    await as(B, async h => { h.groupProjectHost._resetForTesting(); h.groupProjectHost.setNetworkLink(linkFor(B)); });
    approved = true;
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(gate.mock.calls[1][0].write).toEqual(first);
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).subscriptions).toEqual({ [`builder@${B.fp}`]: { add: ['updates'], remove: [] } });
    expect(refusals.some(entry => entry.on === B.name && JSON.stringify(entry.refusal).includes('ghost'))).toBe(true);
  });

  it('keeps a host batch pending in order and resumes each receipt only after approval', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (draft) => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'x' });
    }));
    let approved = false;
    const gate = vi.fn((check: import('./group-project-host').RemoteWriteCheck) => approved ? undefined : ({ status: 'needs_approval' as const, requestId: `review_${check.write.id}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const request = readWriteRequest(wire({ v: 1, writes: ['First', 'Second'].map((name, index) => ({
      id: `approval-write-${index}`, groupProjectId: id, queuedAt: new Date().toISOString(), author: { agentId: 'builder', label: 'Builder' },
      write: { op: 'update', fields: { name } },
    })) }));
    const send = () => as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, request));
    expect((await send()).results).toMatchObject([{ status: 'needs_approval', requestId: 'review_approval-write-0' }]);
    expect(gate).toHaveBeenCalledTimes(1);
    expect((await as(A, h => h.groupProjectHost.get(id)))?.name).not.toBe('First');
    approved = true;
    expect((await send()).results.map(result => result.status)).toEqual(['applied', 'applied']);
    expect(gate.mock.calls[1][0].approvalRequestId).toBe('review_approval-write-0');
    expect((await as(A, h => h.groupProjectHost.get(id)))?.name).toBe('Second');
    const calls = gate.mock.calls.length;
    expect((await send()).results.map(result => result.status)).toEqual(['applied', 'applied']);
    expect(gate).toHaveBeenCalledTimes(calls);
  });

  it('a pending caller does not block unrelated direct or queued writes to the same host', async () => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'x' });
    }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    let approved = false;
    A.host!.groupProjectHost.setRemoteWriteGate(check => approved ? undefined : ({ status: 'needs_approval', requestId: `review_${check.write.id}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    const agentPost = (body: string) => as(B, h => h.groupProjectHost.post(id, 'builder', 'work', body, { author: { agentId: 'builder', label: 'Builder' } }));
    expect((await agentPost('agent first')).pending).toBeDefined();
    expect((await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unrelated direct'))).pending).toBeUndefined();
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(message => message.body)).toEqual(['unrelated direct']);
    down.add('Desk');
    await agentPost('agent second');
    await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unrelated queued'));
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(message => message.body)).toEqual(['unrelated direct', 'unrelated queued']);
    expect(await as(B, h => h.groupProjectHost.get(id))).toMatchObject({ network: { waitingWrites: 2 } });
    approved = true;
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(message => message.body)).toEqual(['unrelated direct', 'unrelated queued', 'agent first', 'agent second']);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work')))).toHaveLength(4);
  });

  it('removing the host leaves a read-only copy with a message', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'kept'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'waiting'));
    await as(B, (h) => h.groupProjectHost.machineRemoved(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { state: 'host-removed', waitingWrites: 0 } });
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['kept']);
    await expect(as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'no'))).rejects.toMatchObject({ code: 'read_only', message: expect.stringContaining('Desk left your network') });
    expect(refusals.map((r) => r.refusal.reason)).toEqual([expect.stringContaining('left your network')]);
  });

  it('only the host deletes, clears or rescopes; a copy says who can', async () => {
    const id = await sharedProject();
    await expect(as(B, (h) => h.groupProjectHost.delete(id))).rejects.toMatchObject({ code: 'not_host', message: 'Only Desk can delete this group project.' });
    await expect(as(B, (h) => h.groupProjectHost.clearAll(id))).rejects.toMatchObject({ code: 'not_host' });
    await expect(as(B, (h) => h.groupProjectHost.setScope(id, { level: 'app', reach: 'local' }))).rejects.toMatchObject({ code: 'not_host' });
  });

  it('narrowing the host to this computer stops sharing: the copy goes', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.setScope(id, { level: 'app', reach: 'local' }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
  });

  it('an existing project group keeps repository coverage unchanged', async () => {
    const project = await as(A, (h) => h.groupProjectHost.create('App team', { scope: { level: 'project', projectId: 'proj_a', reach: 'network' } }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    // A pre-3546 record keeps its exact previous behaviour.
    await as(A, (h) => h.groupProjectHost.updateMembership(project.id, (m) => { delete m.membershipPolicy; delete m.includeLinkedComputers; }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.get(project.id))).toMatchObject({ scopeProjectKey: 'github.com/org/app' });
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'builder'))).toBe(true);
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'stranger'))).toBe(false);
    expect(await as(B, (h) => h.groupProjectHost.admits(project.id, 'builder'))).toBe(true);
    expect(await as(B, (h) => h.groupProjectHost.admits(project.id, 'stranger'))).toBe(false);
  });

  it('new project groups require explicit links on both host and replica, then keep joining future agents', async () => {
    const project = await as(A, (h) => h.groupProjectHost.create('Linked team', { projectId: 'proj_a', scope: { level: 'project', projectId: 'proj_a', reach: 'network' } }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'builder'))).toBe(false);
    world.links = [[{ machine: A.fp, projectId: 'proj_a' }, { machine: B.fp, projectId: 'proj_b' }]];
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'builder'))).toBe(true);
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'stranger'))).toBe(false);
    for (const m of machines) await as(m, async () => {
      m.persisted!.registerPersistedBindingSource(m.membership!.membershipBindingSource);
      await m.persisted!.rebuildPersistedBindings();
    });
    await as(A, () => A.membership!.reconcileMembership());
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    await as(B, () => B.membership!.reconcileMembership());
    expect(await as(B, async () => B.bindings!.bindingManager.getBindingsForAgent('builder').map((b) => b.targetId))).toContain(project.id);
    B.projects![0].agents.push({ id: 'later', name: 'Later' });
    await as(A, () => A.membership!.reconcileMembership());
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    await as(B, () => B.membership!.reconcileMembership());
    expect(await as(B, async () => B.bindings!.bindingManager.getBindingsForAgent('later').map((b) => b.targetId))).toContain(project.id);
    await expect(as(B, () => B.membership!.setAutomaticMembership(project.id, { autoJoin: false, includeLinkedComputers: false }))).rejects.toMatchObject({ code: 'not_host' });
    await expect(as(B, (h) => h.groupProjectHost.updateMembership(project.id, (m) => { m.autoJoin = false; }))).rejects.toMatchObject({ code: 'not_host', message: expect.stringContaining('Only the computer that holds this group project') });
    const attempted = await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes: [{
      id: 'replica-policy', groupProjectId: project.id, queuedAt: new Date().toISOString(), author: { label: 'user' },
      write: { op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: { autoJoin: false } } },
    }] }))));
    expect(attempted.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('Only the computer that holds this group project') });
    expect((await as(A, (h) => h.groupProjectHost.getMembership(project.id))).autoJoin).toBe(true);
    await as(B, () => B.membership!.excludeMember(project.id, 'builder'));
    await as(B, () => B.membership!.addMember(project.id, 'builder'));
    const includedAgain = (await as(A, (h) => h.groupProjectHost.getMembership(project.id))).explicit.find((entry) => entry.address === `builder@${B.fp}`);
    expect(includedAgain?.autoProject).toEqual({ machine: B.fp, projectId: 'proj_b' });

  });

  describe('the host decides who may write (#3446 review)', () => {
    const writeAs = (id: string, author: { agentId?: string; label: string }, write: unknown, writeId = `w-${Math.random()}`) =>
      as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes: [{ id: writeId, groupProjectId: id, queuedAt: '2026-11-13T00:00:00.000Z', author, write }] }))));

    // Identity comes from the authenticated sending computer: an agent author may be bare or
    // qualified with that computer, never with another one (#3664). A forged senderAddress is
    // always discarded and rebuilt from the authenticated machine (#3666).
    it.each([['bare', 'member'], ['qualified with the sending computer', 'member@B']])('applies a valid %s author, discarding a forged senderAddress for the authenticated machine', async (_label, claimed) => {
      const id = await sharedProject();
      await as(A, h => h.groupProjectHost.updateMembership(id, d => {
        d.explicit.push({ address: `member@${B.fp}`, kind: 'durable', addedAt: 'x' });
      }));
      const agentId = claimed === 'member@B' ? `member@${B.fp}` : claimed;
      const response = await writeAs(id, { agentId, label: 'Member' }, {
        op: 'post', sender: 'Member', senderAddress: 'host-victim', topic: 'work', body: 'legitimate',
      });
      expect(response.results[0].status).toBe('applied');
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work')))[0].senderAddress).toBe(`member@${B.fp}`);
      await as(B, h => h.groupProjectHost.syncFrom(A.fp));
      expect((await as(B, h => h.groupProjectHost.readTopic(id, 'work')))[0].senderAddress).toBe(`member@${B.fp}`);
    });

    it('refuses an author claiming another computer, even when the authenticated computer has a member of that name', async () => {
      const id = await sharedProject();
      await as(A, h => h.groupProjectHost.updateMembership(id, d => {
        d.explicit.push({ address: `member@${B.fp}`, kind: 'durable', addedAt: 'x' });
      }));
      // B claims to write as the host's agent. Before #3664 this was silently rebound to member@B;
      // now a claim that contradicts the authenticated identity fails closed and nothing is written.
      const response = await writeAs(id, { agentId: `member@${A.fp}`, label: 'Victim' }, {
        op: 'post', sender: 'Victim', senderAddress: 'host-victim', topic: 'work', body: 'forged',
      });
      expect(response.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('authenticated computer') });
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    });

    it('refuses a forged other-machine member when the authenticated sending machine has no such member', async () => {
      const id = await sharedProject();
      await as(A, h => h.groupProjectHost.updateMembership(id, d => {
        d.explicit.push({ address: 'host-victim', kind: 'durable', addedAt: 'x' });
      }));
      const response = await writeAs(id, { agentId: `host-victim@${A.fp}`, label: 'Victim' }, {
        op: 'post', sender: 'Victim', topic: 'work', body: 'must refuse',
      });
      expect(response.results[0]).toMatchObject({ status: 'refused' });
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    });

    it('refuses an agent that is not a member, and lead or admin changes without a grant (fails closed)', async () => {
      const id = await sharedProject();
      expect((await writeAs(id, { agentId: 'outsider', label: 'o' }, { op: 'post', sender: 'o', topic: 'work', body: 'hi' })).results[0])
        .toMatchObject({ status: 'refused', reason: expect.stringContaining('member') });
      expect((await writeAs(id, { agentId: 'outsider', label: 'o' }, { op: 'update', fields: { name: 'Renamed by an outsider' } })).results[0].status).toBe('refused');
      await as(A, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.explicit.push({ address: `member@${B.fp}`, kind: 'durable', addedAt: 'x' }); }));
      expect((await writeAs(id, { agentId: 'member', label: 'm' }, { op: 'post', sender: 'm', topic: 'work', body: 'hi' })).results[0].status).toBe('applied');
      expect((await writeAs(id, { agentId: 'member', label: 'm' }, { op: 'update', fields: { name: 'Renamed' } })).results[0])
        .toMatchObject({ status: 'refused', reason: expect.stringContaining('grant') });
      expect((await as(A, (h) => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    });

    it('checks an exclusion before the explicit-entry authorization fallback', async () => {
      const id = await sharedProject();
      await as(A, (h) => h.groupProjectHost.updateMembership(id, (membership) => {
        membership.explicit.push({ address: `member@${B.fp}`, kind: 'durable', addedAt: 'x' });
        membership.excluded.push({ address: `member@${B.fp}`, excludedAt: 'x' });
      }));
      expect((await writeAs(id, { agentId: 'member', label: 'Member' }, { op: 'post', sender: 'Member', topic: 'work', body: 'excluded' })).results[0])
        .toMatchObject({ status: 'refused', reason: expect.stringContaining('member') });
    });

    it('asks the registered grant check for an agent\'s change, with its address and the action', async () => {
      const id = await sharedProject();
      const checks: unknown[] = [];
      A.host!.groupProjectHost.setRemoteWriteGate((check) => { checks.push({ address: check.address, action: check.action, isMember: check.isMember }); return undefined; });
      expect((await writeAs(id, { agentId: 'lead', label: 'l' }, { op: 'update', fields: { description: 'by a granted lead' } })).results[0].status).toBe('applied');
      expect(checks).toEqual([{ address: `lead@${B.fp}`, action: 'group_project.admin', isMember: false }]);
    });

    it('rejects a forged author machine before consulting the grant gate', async () => {
      const id = await sharedProject();
      const checks: Array<{ address: string; machine: string }> = [];
      A.host!.groupProjectHost.setRemoteWriteGate((check) => {
        checks.push({ address: check.address, machine: check.machine });
        return check.address === 'lead' ? undefined : 'No admin grant for this authenticated computer';
      });
      const answer = await writeAs(id, { agentId: `lead@${A.fp}`, label: 'user' }, { op: 'update', fields: { name: 'Spoofed host lead' } });
      expect(answer.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('authenticated computer') });
      expect(checks).toEqual([]);
      expect((await as(A, (h) => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    });

    it('limits a computer\'s own housekeeping to its own agents', async () => {
      const id = await sharedProject();
      await writeAs(id, { label: 'membership' }, { op: 'membership', patch: {
        addExplicit: [{ address: `mine@${B.fp}`, kind: 'durable', addedAt: 'x' }, { address: 'host-agent', kind: 'durable', addedAt: 'x' }],
        removeExplicit: [], addExcluded: [{ address: 'lead', excludedAt: 'x' }], removeExcluded: [], set: { autoJoin: true },
      } });
      const membership = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(membership.explicit.map((e) => e.address)).toEqual([`mine@${B.fp}`]);
      expect(membership.excluded).toEqual([]);
      expect(membership.autoJoin).toBe(false);
      expect((await writeAs(id, { label: 'membership' }, { op: 'update', fields: { name: 'x' } })).results[0].status).toBe('refused');
    });

    it('answers a replayed write as the first time, without posting twice', async () => {
      const id = await sharedProject();
      const first = await writeAs(id, { label: 'user' }, { op: 'post', sender: 'user', topic: 'work', body: 'once' }, 'same-write');
      const again = await writeAs(id, { label: 'user' }, { op: 'post', sender: 'user', topic: 'work', body: 'once' }, 'same-write');
      expect(again).toEqual(first);
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['once']);
      // Even after the saved answers are lost (a crash after the post), the post is found by its id.
      A.host!.groupProjectHost._resetForTesting();
      A.host!.groupProjectHost.setNetworkLink(linkFor(A));
      await fsp.rm(path.join(A.home, '.clubhouse-dev', 'group-projects', 'network-applied.json'), { force: true });
      await writeAs(id, { label: 'user' }, { op: 'post', sender: 'user', topic: 'work', body: 'once' }, 'same-write');
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['once']);
    });
  });

  describe('a remote write is durable before it is answered (#3446 re-review)', () => {
    const write = (id: string) => ({ v: 1, writes: [{ id: 'durable-1', groupProjectId: id, queuedAt: '2026-11-13T00:00:00.000Z', author: { label: 'user' }, write: { op: 'post', sender: 'user', topic: 'work', body: 'kept' } }] });
    /** The host stops: everything in memory is lost, the files stay. */
    const crashHost = () => {
      A.host!.groupProjectHost._resetForTesting();
      A.bulletin!._resetAllBoardsForTesting();
      A.registry!.groupProjectRegistry._resetForTesting();
      A.host!.groupProjectHost.setNetworkLink(linkFor(A));
    };
    const failRenameOf = (name: string) => {
      const rename = fs.promises.rename;
      return vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(to).startsWith(A.home) && path.basename(String(to)) === name) throw new Error('power cut');
        await rename(from, to);
      });
    };

    it('crashing before the board is on disk answers nothing; the resend posts it once', async () => {
      const id = await sharedProject();
      const spy = failRenameOf('bulletin.json');
      await expect(as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(write(id)))))).rejects.toThrow('power cut');
      spy.mockRestore();
      crashHost();
      const resent = await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(write(id)))));
      expect(resent.results[0].status).toBe('applied');
      crashHost();
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['kept']);
    });

    it('crashing after the board is on disk but before the answer is saved: the resend finds the post', async () => {
      const id = await sharedProject();
      const spy = failRenameOf('network-applied.json');
      await expect(as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(write(id)))))).rejects.toThrow('power cut');
      spy.mockRestore();
      crashHost();
      const resent = await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(write(id)))));
      expect(resent.results[0].status).toBe('applied');
      crashHost();
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['kept']);
    });
  });

  describe('copies stay consistent (#3446 review)', () => {
    it('keeps every write made at once while the host is away', async () => {
      const id = await sharedProject();
      down.add('Desk');
      await Promise.all(['a', 'b', 'c', 'd'].map((body) => as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', body))));
      expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { waitingWrites: 4 } });
      down.delete('Desk');
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body).sort()).toEqual(['a', 'b', 'c', 'd']);
    });

    it('a late answer from before a delete does not bring the copy back', async () => {
      const id = await sharedProject();
      const stale = await as(A, (h) => h.groupProjectHost.networkSnapshot({ v: 1, known: {} }));
      await as(A, (h) => h.groupProjectHost.delete(id));
      await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
      // The stale answer arrives now.
      const link = linkFor(B);
      B.host!.groupProjectHost.setNetworkLink({ ...link, sync: async () => readSyncResponse(wire(stale), A.fp) });
      await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
      B.host!.groupProjectHost.setNetworkLink(link);
    });
  });

  describe('a member\'s own tool switches and instructions are keyed by address (#3516)', () => {
    const POLICY = {
      lead: { tools: ['clear_topic'], instructions: { reviewer: 'host agent rule' } },
      builder: { tools: ['wake_agent'], instructions: { designer: 'copy agent rule' } },
    };

    /** The host's record: its own agent bare, the other computer's with its machine; both with switches and instructions. */
    async function policyProject(): Promise<string> {
      const id = await sharedProject();
      await as(A, (h) => h.groupProjectHost.updateMembership(id, (m) => {
        m.autoJoin = false;
        m.autoJoinOffer = 'dismissed';
        m.explicit.push(
          { address: 'lead', kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' },
          { address: `builder@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' },
        );
        m.disabledTools = { lead: POLICY.lead.tools, [`builder@${B.fp}`]: POLICY.builder.tools };
        m.instructions = { lead: POLICY.lead.instructions, [`builder@${B.fp}`]: POLICY.builder.instructions };
      }));
      await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      return id;
    }

    /** Bind from the record, as the app does at startup, and read the binding each of this machine's agents got. */
    async function bindingOf(m: Machine, agentId: string, id: string) {
      return as(m, async () => {
        m.persisted!.registerPersistedBindingSource(m.membership!.membershipBindingSource);
        await m.persisted!.rebuildPersistedBindings();
        await m.membership!.reconcileMembership();
        return m.bindings!.bindingManager.getBindingsForAgent(agentId).find((b) => b.targetId === id);
      });
    }

    it('a copy\'s own member gets the tool switches and instructions the host holds for its address', async () => {
      const id = await policyProject();
      const binding = await bindingOf(B, 'builder', id);
      expect(binding?.disabledTools).toEqual(POLICY.builder.tools);
      expect(binding?.instructions).toEqual(POLICY.builder.instructions);
    });

    it('the host\'s own member is unaffected, and the copy does not bind the host\'s agent', async () => {
      const id = await policyProject();
      const onHost = await bindingOf(A, 'lead', id);
      expect(onHost?.disabledTools).toEqual(POLICY.lead.tools);
      expect(onHost?.instructions).toEqual(POLICY.lead.instructions);
      // A bare id on the copy is the host's agent, never this computer's.
      expect(await as(B, async () => B.bindings!.bindingManager.getBindingsForAgent('lead'))).toEqual([]);
    });

    it('a switch saved on the copy lands under this computer\'s address on the host', async () => {
      const id = await policyProject();
      await bindingOf(B, 'builder', id);
      await as(B, () => B.membership!.recordMemberDisabledTools(id, 'builder', ['clear_topic'], { turnOn: POLICY.builder.tools }));
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(onHost.disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: ['clear_topic'] });
      await expect(as(B, () => B.membership!.savedMemberDisabledTools(id, 'builder'))).resolves.toEqual(['clear_topic']);
    });
    it('a subscription saved on the copy lands under this computer\'s address on the host and reads back', async () => {
      const id = await policyProject();
      await expect(as(B, () => B.delivery!.setTopicSubscription(id, 'builder', 'builder', 'releases', true))).resolves.toContain('releases');
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(onHost.subscriptions).toEqual({ [`builder@${B.fp}`]: { add: ['releases'], remove: [] } });
      await expect(as(B, () => B.delivery!.listTopicSubscriptions(id, 'builder', 'builder'))).resolves.toContain('releases');
      // A host-side member keeps its bare key.
      await as(A, () => A.delivery!.setTopicSubscription(id, 'lead', 'lead', 'releases', true));
      expect(Object.keys((await as(A, (h) => h.groupProjectHost.getMembership(id))).subscriptions ?? {}).sort()).toEqual([`builder@${B.fp}`, 'lead']);
    });

    /** Queues a switch change, then rewrites it as a build from before per-member changes saved it: every member's list. */
    async function queuedByOlderBuild(id: string, builder: string[]): Promise<void> {
      down.add('Desk');
      await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.disabledTools = { ...m.disabledTools, builder }; }));
      expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { waitingWrites: 1 } });
      await as(B, async () => {
        const file = (await import('./group-project-paths')).networkOutboxPath();
        const stored = JSON.parse(await fsp.readFile(file, 'utf-8'));
        const patch = stored.items[0].write.patch;
        delete patch.memberTools;
        // This computer's agent named by its bare id (#3516), after the copy's view of every member.
        patch.set.disabledTools = { lead: POLICY.lead.tools, [`builder@${B.fp}`]: POLICY.builder.tools, builder };
        await fsp.writeFile(file, JSON.stringify(stored));
      });
      B.host!.groupProjectHost._resetForTesting();
      B.host!.groupProjectHost.setNetworkLink(linkFor(B));
      down.delete('Desk');
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    }

    it('a switch queued before the fix with a bare id is applied under this computer\'s address, not dropped', async () => {
      const id = await policyProject();
      await queuedByOlderBuild(id, [...POLICY.builder.tools, 'clear_topic']);
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(onHost.disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: [...POLICY.builder.tools, 'clear_topic'] });
      expect(refusals).toEqual([]);
    });

    it('a list queued by an older build that would turn a tool back on is refused visibly', async () => {
      const id = await policyProject();
      await queuedByOlderBuild(id, ['clear_topic']);
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(onHost.disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: POLICY.builder.tools });
      expect(refusals).toEqual([expect.objectContaining({ on: 'Studio', refusal: expect.objectContaining({ reason: expect.stringContaining('turn tools back on') }) })]);
    });

    it('a per-member change queued with a bare id is applied under this computer\'s address', async () => {
      const id = await policyProject();
      down.add('Desk');
      await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.disabledTools = { ...m.disabledTools, builder: ['clear_topic'] }; }));
      down.delete('Desk');
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      // Merged into what the host holds: the change turns nothing on.
      expect(onHost.disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: [...POLICY.builder.tools, 'clear_topic'] });
      expect(refusals).toEqual([]);
    });

    it('a bare id queued before the fix that is not one of this computer\'s agents is refused visibly, not dropped as applied', async () => {
      const id = await policyProject();
      down.add('Desk');
      await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.disabledTools = { ...m.disabledTools, ghost: ['clear_topic'] }; }));
      down.delete('Desk');
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
      expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: POLICY.builder.tools });
      expect(refusals).toEqual([expect.objectContaining({ on: 'Studio', refusal: expect.objectContaining({ reason: expect.stringContaining('ghost') }) })]);
    });
  });
});

describe('author boundary (#3664)', () => {
  it('keeps per-write outcomes isolated across overlapping updates and never persists them', async () => {
    const id = await sharedProject();
    A.host!.groupProjectHost.setRemoteWriteGate(check =>
      check.write.write.op === 'update' && check.write.write.fields.name === 'Denied' ? 'denied' : undefined);
    down.add(A.name);
    const host = B.host!.groupProjectHost;
    const originalGet = host.get.bind(host);
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const readback = vi.spyOn(host, 'get').mockImplementationOnce(async projectId => {
      entered();
      await resume;
      return originalGet(projectId);
    });
    const first = as(B, h => h.groupProjectHost.update(id, { name: 'Denied' }, { author: { agentId: 'builder', label: 'user' } }));
    try {
      await reading;
      down.delete(A.name);
      await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
      const second = await as(B, h => h.groupProjectHost.update(id, { name: 'Applied' }, { author: { agentId: 'builder', label: 'user' } }));
      release();
      const queued = await first;
      expect(queued).toMatchObject({ name: 'Applied', writeOutcome: { status: 'queued' } });
      expect(second).toMatchObject({ name: 'Applied', writeOutcome: { status: 'applied' } });
      expect(queued!.writeOutcome).not.toBe(second!.writeOutcome);
      for (const machine of [A, B]) {
        expect(await as(machine, h => h.groupProjectHost.get(id))).not.toHaveProperty('writeOutcome');
        expect(await as(machine, () => machine.registry!.groupProjectRegistry.get(id))).not.toHaveProperty('writeOutcome');
      }
    } finally {
      release();
      await first;
      readback.mockRestore();
    }
  });

  it.each(['deliver', 'wake', 'actions'] as const)('fails closed when the %s own-grant service omits its replica author', async grant => {
    const id = await sharedProject();
    await expect(as(B, () => B.roles!.setOwnGrant(id, grant, 'off'))).rejects.toMatchObject({ code: 'invalid' });
    expect((await as(A, h => h.groupProjectHost.get(id)))?.metadata?.grants).toBeUndefined();
  });


  it.each(['deliver', 'wake', 'actions'] as const)('preserves the person IPC path for the %s own grant on a replica', async grant => {
    const id = await sharedProject();
    // The fixed SET_OWN_GRANT IPC boundary passes its explicit person author.
    // The service itself must not assume that an omitted author means the person.
    const mode = grant === 'wake' ? 'allow' : 'off';
    await as(B, () => B.roles!.setOwnGrant(id, grant, mode, { author: { label: 'user' } }));
    expect((await as(A, h => h.groupProjectHost.get(id)))?.metadata?.grants).toMatchObject({ [grant]: mode });
  });


  it.each(['', 'builder@bad', `builder@${A.fp}`, `builder@${B.fp}@${B.fp}`])('rejects malformed or foreign author %s through the real network parser', async agentId => {
    const id = await sharedProject();
    const gate = vi.fn(() => undefined);
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const request = readWriteRequest(wire({ v: 1, writes: [{
      id: 'malformed', groupProjectId: id, queuedAt: new Date().toISOString(),
      author: { agentId, label: 'user' }, write: { op: 'update', fields: { metadata: { legacyFlag: true } } },
    }] }));
    const result = await as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp.toUpperCase(), request));
    expect(result.results[0].status).toBe('refused');
    expect(gate).not.toHaveBeenCalled();
    expect((await as(A, h => h.groupProjectHost.get(id)))?.metadata?.legacyFlag).not.toBe(true);
  });

  it('rejects a forged author machine and an anonymous legacy envelope', async () => {
    const id = await sharedProject();
    const gate = vi.fn(() => undefined);
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    for (const author of [{ agentId: `lead@${A.fp}`, label: 'user' }, { label: 'unknown' }, { agentId: '', label: 'user' }]) {
      const result = await as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, { v: 1, writes: [{
        id: `forge-${author.label}-${author.agentId}`, groupProjectId: id, queuedAt: new Date().toISOString(), author,
        write: { op: 'update', fields: { metadata: { legacyFlag: true } } },
      }] }));
      expect(result.results[0].status).toBe('refused');
    }
    expect(gate).not.toHaveBeenCalled();
    expect((await as(A, h => h.groupProjectHost.get(id)))?.metadata?.legacyFlag).not.toBe(true);
  });
});

describe('startup roles migration with a replica (#3664)', () => {
  it('does not let an unmarked replica prevent later local projects from migrating', async () => {
    const remoteId = await sharedProject();
    const local = await as(B, h => h.groupProjectHost.create('Legacy local'));
    await as(B, h => h.groupProjectHost.update(local.id, { metadata: { admins: ['builder'] } }));
    // The remote group was created since the host last ran startup migration.
    // Registry order puts its unmarked replica before the legacy local group.
    expect((await as(B, h => h.groupProjectHost.list())).map(gp => gp.id)).toEqual([remoteId, local.id]);
    expect((await as(B, h => h.groupProjectHost.get(remoteId)))!.metadata.rolesMigratedAt).toBeUndefined();

    const replicaBefore = structuredClone(await as(B, () => B.registry!.groupProjectRegistry.get(remoteId)));
    const hostBefore = structuredClone(await as(A, () => A.registry!.groupProjectRegistry.get(remoteId)));
    await expect(as(B, () => B.roles!.migrateGroupProjectRoles())).resolves.toBe(1);
    expect(B.roles!.roleModeOf('builder', local.id, 'lead')).toBe('allow');
    expect(B.roles!.roleModeOf('builder', local.id, 'admin')).toBe('allow');
    expect((await as(B, h => h.groupProjectHost.get(local.id)))!.metadata.rolesMigratedAt).toBeTruthy();
    expect(await as(B, () => B.registry!.groupProjectRegistry.get(remoteId))).toEqual(replicaBefore);
    expect(await as(A, () => A.registry!.groupProjectRegistry.get(remoteId))).toEqual(hostBefore);
  });
});

describe('legacy polling migration through real storage (#3698)', () => {
  it.each(['allow', 'off'] as const)('clears the host flag, preserves deliver=%s and custom metadata, leaves replicas alone, and is idempotent', async deliver => {
    const remoteId = await sharedProject();
    await as(A, h => h.groupProjectHost.update(remoteId, { metadata: { pollingEnabled: true, custom: 'remote', grants: { deliver } } }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    const local = await as(B, h => h.groupProjectHost.create('Legacy local'));
    await as(B, h => h.groupProjectHost.update(local.id, { metadata: { pollingEnabled: true, custom: 'local', grants: { deliver } } }));
    const beforeReplica = structuredClone(await as(B, () => B.registry!.groupProjectRegistry.get(remoteId)));
    await as(B, h => h.groupProjectHost.flushRegistry());
    B.registry!.groupProjectRegistry._resetForTesting();
    const loaded = await as(B, h => h.groupProjectHost.get(local.id));
    expect(loaded!.metadata).toEqual({ custom: 'local', grants: { deliver } });
    expect(await as(B, () => B.registry!.groupProjectRegistry.get(remoteId))).toEqual(beforeReplica);
    expect((await as(A, h => h.groupProjectHost.get(remoteId)))!.metadata.pollingEnabled).toBe(true);
    const file = path.join(B.home, '.clubhouse-dev', 'group-projects', 'registry.json');
    const first = await fsp.readFile(file, 'utf-8');
    expect(JSON.parse(first).find((p: { id: string }) => p.id === local.id).metadata).toEqual(loaded!.metadata);
    B.registry!.groupProjectRegistry._resetForTesting();
    expect((await as(B, h => h.groupProjectHost.get(local.id)))!.metadata).toEqual(loaded!.metadata);
    expect(await fsp.readFile(file, 'utf-8')).toBe(first);
    // Its authoritative host migrates the other record on its own next load.
    await as(A, h => h.groupProjectHost.flushRegistry());
    A.registry!.groupProjectRegistry._resetForTesting();
    expect((await as(A, h => h.groupProjectHost.get(remoteId)))!.metadata).toEqual({ custom: 'remote', grants: { deliver } });
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    expect((await as(B, h => h.groupProjectHost.get(remoteId)))!.metadata).toEqual({ custom: 'remote', grants: { deliver } });
  });

  it('loads saved member switches containing retired or unknown names and keeps only active tools after save and reload', async () => {
    const id = await sharedProject();
    const file = path.join(A.home, '.clubhouse-dev', 'group-projects', id, 'membership.json');
    const record = await as(A, h => h.groupProjectHost.getMembership(id));
    await fsp.writeFile(file, JSON.stringify({ ...record, disabledTools: { lead: ['shoulder_tap', 'broadcast', 'query_polling', 'toggle_polling', 'nudge_polling', 'unknown', 'wake_agent'] } }));
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).disabledTools).toEqual({ lead: ['wake_agent'] });
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => { draft.autoJoin = !draft.autoJoin; }));
    expect(JSON.parse(await fsp.readFile(file, 'utf-8')).disabledTools).toEqual({ lead: ['wake_agent'] });
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).disabledTools).toEqual({ lead: ['wake_agent'] });
  });
});


describe('legacy message shim through a copy (#3702 review)', () => {
  it.each([null, 'builder'])('forwards target=%s to its authoritative host as the person', async targetAgentId => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.explicit.push({ address: `builder@${B.fp}`, name: 'Builder', kind: 'durable', addedAt: 'now' });
    }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    B.bindings!.bindingManager.bind('builder', { targetId: id, targetKind: 'group-project', label: 'Launch', agentName: 'Builder' });
    const gate = vi.fn(() => 'An agent may not post here');
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const posted = await as(B, async h => {
      const project = await h.groupProjectHost.get(id);
      expect(project!.network?.role).toBe('replica');
      return postLegacyGroupMessage(h.groupProjectHost, project!, 'Plugin user', targetAgentId, 'Through the copy', { label: 'user' });
    });
    expect(posted).toBeTruthy();
    expect(posted!.pending).toBeUndefined();
    const topic = targetAgentId ? 'inbox-builder' : 'general';
    expect(posted!.topic).toBe(topic);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, topic))).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: posted!.id, body: 'Through the copy', sender: 'Plugin user', urgent: true }),
    ]));
    expect(gate).not.toHaveBeenCalled();
    expect(refusals).toEqual([]);
  });
});

it('local provenance stays on the originating computer and cannot be claimed on the wire', async () => {
  const id = await sharedProject();
  const local = await as(B, (h) => h.groupProjectHost.post(id, 'user', 'general', 'from copy', { author: { label: 'user' } }));
  expect(B.origins!.isLocalGroupPost(id, local.id)).toBe(true);
  expect(A.origins!.isLocalGroupPost(id, local.id)).toBe(false);
  const forged = readWriteRequest(wire({ v: 1, writes: [{ id: 'forged-origin', groupProjectId: id, queuedAt: new Date().toISOString(), author: { label: 'user' }, write: { op: 'post', sender: 'user', topic: 'general', body: 'claim', localOrigin: true, remoteOrigin: false } }] }));
  await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, forged));
  const received = (await as(A, (h) => h.groupProjectHost.readTopic(id, 'general'))).find((m) => m.body === 'claim')!;
  expect(received).toBeTruthy();
  expect(A.origins!.isLocalGroupPost(id, received.id)).toBe(false);
  expect(received).not.toHaveProperty('localOrigin');
});

it('snapshot departure prunes the copy member receipt when its host removes that member', async () => {
  const id = await sharedProject();
  const address = `builder@${B.fp}`;
  await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
    draft.explicit.push({ address, kind: 'durable', name: 'Builder', addedAt: 'now' });
  }));
  await as(B, h => h.groupProjectHost.syncFrom(A.fp));
  await as(B, async () => {
    await B.receipts!.markNotified(id, 'builder', 30);
    expect(await B.receipts!.lastNotified(id, 'builder')).toBe(30);
    B.delivery!.watchGroupProjectDelivery();
  });
  const arrived: import('../../shared/group-project-types').GroupProjectChange[] = [];
  const off = B.host!.groupProjectHost.onChange(c => arrived.push(c));
  try {
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.explicit = draft.explicit.filter(m => m.address !== address);
      draft.excluded.push({ address, excludedAt: 'now' });
    }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    expect(arrived).toEqual(expect.arrayContaining([expect.objectContaining({ groupProjectId: id, part: 'record', departed: [address] })]));
    await vi.waitFor(async () => {
      expect(await as(B, async () => B.receipts!.lastNotified(id, 'builder'))).toBeUndefined();
    });
    const saved = JSON.parse(await fsp.readFile(path.join(B.home, 'group-project-notification-receipts.json'), 'utf8'));
    expect(Object.hasOwn(saved.notified, JSON.stringify([id, 'builder']))).toBe(false);
  } finally { off(); }
});

describe('a catch-up answer that outlives the pairing it was asked under', () => {
  // B holds copies of A's group projects. B's pairing with A is P1, then A is removed and paired again as P2.
  let pairingWithA: import('../../shared/types').AnnexPeer;
  const row = () => B.incarnation!.freshSavedPairing({ fingerprint: A.fp, publicKey: 'k', alias: 'Desk', pairedAt: '', role: 'member', kind: 'desktop',
    tlsCertificateFingerprint: 'pin', tlsCertificatePem: 'cert' } as import('../../shared/types').AnnexPeer);
  const pairAgain = () => { const next = row(); B.pairing!.retireEndedPairings([pairingWithA], [next]); pairingWithA = next; };
  beforeEach(() => {
    pairingWithA = row();
    B.pairing!.configurePairingBindings({ peer: (f) => (f === A.fp ? pairingWithA : undefined), approved: () => true, self: () => B.fp, file: () => undefined });
  });
  let answered = false;
  beforeEach(() => {
    answered = false;
    const link = linkFor(B);
    B.host!.groupProjectHost.setNetworkLink({ ...link, sync: async (machine: string, request: unknown) => { const response = await link.sync(machine, request); answered = true; return response; } });
  });
  const copyOnB = (id: string) => as(B, async () => B.registry!.groupProjectRegistry.get(id));
  const copyActive = async (id: string) => as(B, async () => B.copies!.groupCopyActive((await B.registry!.groupProjectRegistry.get(id))!));
  /** Hold B's catch-up inside its first commit step, after the answer arrived, until released. */
  function pauseInside(target: object, method: string) {
    let release!: () => void; let reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), entered = new Promise<void>((r) => { reached = r; });
    const original = (target as Record<string, (...args: unknown[]) => unknown>)[method];
    let paused = false;
    const spy = vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, method).mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (!paused && answered) { paused = true; reached(); await gate; }
      return original.apply(this, args);
    });
    return { entered, release, restore: () => spy.mockRestore() };
  }

  it.each(['add', 'purge'] as const)('an answer admitted under P1 and released after P2 changes nothing (%s)', async (kind) => {
    const kept = await sharedProject(), other = await sharedProject();
    expect(await copyActive(kept)).toBe(true);
    // The host's next answer: a renamed project and a new one (add), or a deleted one (purge).
    await as(A, async (h) => {
      if (kind === 'add') { await h.groupProjectHost.update(kept, { name: 'Renamed under P1' }); await h.groupProjectHost.create('Added under P1', network); }
      else await h.groupProjectHost.delete(other);
    });
    const pause = kind === 'add'
      ? pauseInside(B.registry!.groupProjectRegistry, 'hasRecord')
      : pauseInside(B.host!.groupProjectHost, 'loadReplicaTombstones');
    answered = false;
    const before = { kept: await copyOnB(kept), other: await copyOnB(other), list: (await as(B, async () => B.registry!.groupProjectRegistry.list())).map((p) => p.id).sort() };
    try {
      const sync = as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      await pause.entered;
      pairAgain();
      pause.release();
      await sync;
    } finally { pause.restore(); }
    expect(await copyOnB(kept)).toEqual(before.kept);
    expect(await copyOnB(other)).toEqual(before.other);
    expect((await as(B, async () => B.registry!.groupProjectRegistry.list())).map((p) => p.id).sort()).toEqual(before.list);
    // Not bound to P2 by the old answer: the copies stay switched off.
    expect(await copyActive(kept)).toBe(false);
    expect(await copyActive(other)).toBe(false);
  });

  /** Hold B's catch-up once, inside a file operation of its answer, until released. Fails if it is never reached. */
  function pauseFile(kind: 'mkdir' | 'readFile' | 'access' | 'tempSync', matches: (file: string) => boolean) {
    let release!: () => void; let reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), entered = new Promise<void>((r) => { reached = r; });
    let paused = false;
    const take = (file: string) => !paused && answered && file.startsWith(B.home) && matches(file) && (paused = true);
    const hold = async () => { reached(); await gate; };
    const spies: Array<{ mockRestore(): void }> = [];
    if (kind === 'tempSync') {
      const open = fs.promises.open;
      spies.push(vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (take(String(args[0]))) {
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); await hold(); });
        }
        return handle;
      }));
    } else {
      const original = fs.promises[kind] as (...args: unknown[]) => Promise<unknown>;
      spies.push(vi.spyOn(fs.promises, kind).mockImplementation((async (...args: unknown[]) => {
        if (take(String(args[0]))) await hold();
        return original(...args);
      }) as never));
    }
    syncBuiltinESMExports();
    const reachedInTime = Promise.race([entered.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
    return { reachedInTime, release, restore: () => { for (const spy of spies) spy.mockRestore(); syncBuiltinESMExports(); } };
  }
  const bytes = (file: string) => fsp.readFile(file, 'utf8').catch(() => null);
  const leftovers = async (file: string) => (await fsp.readdir(path.dirname(file)).catch(() => [] as string[]))
    .filter((name) => name.startsWith(`.${path.basename(file)}.tmp-`));
  async function releasedAfterRePair(pause: ReturnType<typeof pauseFile>) {
    answered = false;
    try {
      const sync = as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      expect(await pause.reachedInTime).toBe(true);
      pairAgain();
      pause.release();
      await sync;
    } finally { pause.restore(); }
  }

  it.each(['mkdir', 'tempSync'] as const)('a membership write paused in its %s and released after P2 leaves the file byte-identical', async (step) => {
    const id = await sharedProject();
    const file = await as(B, async () => B.paths!.membershipPath(id));
    const saved = await bytes(file);
    expect(saved).not.toBeNull();
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (d) => { d.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'under P1' }); }));
    await releasedAfterRePair(pauseFile(step, (f) => step === 'mkdir' ? f === path.dirname(file) : f.startsWith(path.join(path.dirname(file), `.${path.basename(file)}.tmp-`))));
    expect(await bytes(file)).toBe(saved);
    expect(await leftovers(file)).toEqual([]);
    expect(await copyActive(id)).toBe(false);
  });

  it.each(['mkdir', 'tempSync'] as const)('a tombstone write paused in its %s and released after P2 records nothing and keeps the copy and its board', async (step) => {
    const kept = await sharedProject(), other = await sharedProject();
    const file = await as(B, async () => B.paths!.replicaTombstonesPath());
    const board = await as(B, async () => B.paths!.bulletinPath(other));
    await as(B, (h) => h.groupProjectHost.flushBoards());
    const saved = await bytes(file), boardSaved = await bytes(board);
    await as(A, (h) => h.groupProjectHost.delete(other));
    await releasedAfterRePair(pauseFile(step, (f) => step === 'mkdir' ? f === path.dirname(file) : f.startsWith(path.join(path.dirname(file), `.${path.basename(file)}.tmp-`))));
    expect(await bytes(file)).toBe(saved);
    expect(await leftovers(file)).toEqual([]);
    expect(await copyOnB(other)).not.toBeNull();
    expect(await bytes(board)).toBe(boardSaved);
    expect(await copyOnB(kept)).not.toBeNull();
  });

  it.each(['mkdir', 'tempSync'] as const)('a copy shared again, whose answer is paused in the tombstone removal\'s %s and released after P2, keeps the saved tombstone', async (step) => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.setScope(id, { level: 'app', reach: 'local' }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await copyOnB(id)).toBeNull();
    const file = await as(B, async () => B.paths!.replicaTombstonesPath());
    const saved = await bytes(file);
    expect(saved).toContain(id);
    await as(A, (h) => h.groupProjectHost.setScope(id, { level: 'app', reach: 'network' }));
    await releasedAfterRePair(pauseFile(step, (f) => step === 'mkdir' ? f === path.dirname(file) : f.startsWith(path.join(path.dirname(file), `.${path.basename(file)}.tmp-`))));
    expect(await bytes(file)).toBe(saved);
    expect(await leftovers(file)).toEqual([]);
    expect(await copyOnB(id)).toBeNull();
  });

  it('a purge paused inside the board folder removal and released after P2 keeps the folder and its files', async () => {
    const other = await sharedProject();
    await as(B, (h) => h.groupProjectHost.flushBoards());
    const [board, membership] = await as(B, async () => [B.paths!.bulletinPath(other), B.paths!.membershipPath(other)]);
    const dir = path.dirname(board);
    const saved = { board: await bytes(board), membership: await bytes(membership) };
    expect(saved.board).not.toBeNull();
    await as(A, (h) => h.groupProjectHost.delete(other));
    await releasedAfterRePair(pauseFile('access', (f) => f === dir));
    expect(fs.existsSync(dir)).toBe(true);
    expect(await bytes(board)).toBe(saved.board);
    expect(await bytes(membership)).toBe(saved.membership);
  });

  it('a purge paused inside the registry delete and released after P2 keeps the copy and its board', async () => {
    const other = await sharedProject();
    const board = await as(B, async () => B.paths!.bulletinPath(other));
    await as(B, (h) => h.groupProjectHost.flushBoards());
    const boardSaved = await bytes(board);
    await as(A, (h) => h.groupProjectHost.delete(other));
    const registry = B.registry!.groupProjectRegistry as unknown as { delete: (...a: unknown[]) => Promise<boolean>; ensureLoaded: () => Promise<void> };
    let deleting = false, release!: () => void, reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), entered = new Promise<void>((r) => { reached = r; });
    const del = registry.delete.bind(registry), load = registry.ensureLoaded.bind(registry);
    const spies = [
      vi.spyOn(registry, 'delete').mockImplementation(async (...a: unknown[]) => { deleting = true; return del(...a); }),
      vi.spyOn(registry, 'ensureLoaded').mockImplementation(async () => { if (deleting) { deleting = false; reached(); await gate; } return load(); }),
    ];
    try {
      const sync = as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      await entered;
      pairAgain();
      release();
      await sync;
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(await copyOnB(other)).not.toBeNull();
    expect(await bytes(board)).toBe(boardSaved);
  });

  it('while a P2 answer is applied, the copy admits no one until the membership it arrived with is saved', async () => {
    const id = await sharedProject();
    const builder = `builder@${B.fp}`;
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (d) => { d.explicit.push({ address: builder, kind: 'durable', name: 'builder', addedAt: 'under P1' }); }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, async () => B.membership!.isMember(id, 'builder'))).toBe(true);
    // Removed and paired again; the host then leaves builder out, and B catches up under P2.
    pairAgain();
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (d) => { d.explicit = d.explicit.filter((e) => e.address !== builder); }));
    const file = await as(B, async () => B.paths!.membershipPath(id));
    const pause = pauseFile('readFile', (f) => f === file);
    answered = false;
    try {
      const sync = as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      expect(await pause.reachedInTime).toBe(true);
      // The old membership still lists builder; the copy must not count it while the new one isn't saved.
      expect(await as(B, async () => B.registry!.groupProjectRegistry.get(id)).then((p) => p && B.copies!.groupCopyActive(p))).toBe(false);
      pause.release();
      await sync;
    } finally { pause.restore(); }
    expect(await copyActive(id)).toBe(true);
    expect(await as(B, async () => B.membership!.isMember(id, 'builder'))).toBe(false);
  });

  it('an ordinary catch-up under the same pairing still applies changes and drops deleted copies', async () => {
    const kept = await sharedProject(), other = await sharedProject();
    await as(A, async (h) => { await h.groupProjectHost.update(kept, { name: 'Renamed' }); await h.groupProjectHost.delete(other); });
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect((await copyOnB(kept))?.name).toBe('Renamed');
    expect(await copyActive(kept)).toBe(true);
    expect(await copyOnB(other)).toBeNull();
  });
});
