/**
 * Shared two-desktop fixture for the network group project suites (#3363,
 * split for #4526): each machine runs its own copy of the host service,
 * registry and board, with its own home folder and identity, and requests
 * between them go through JSON and the same validators the wire uses. A test
 * can take either machine offline.
 *
 * Import this first, straight after vitest, and call registerNetworkSimHooks()
 * at file top level. Every case keeps the per-case two-machine
 * vi.resetModules() isolation, fresh temp homes and teardown.
 */
import { removeTestTempDir } from '../../../../test/temp-dir';
import { AsyncLocalStorage } from 'async_hooks';
import { afterEach, beforeEach, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { readSyncResponse, readWriteRequest, readWriteResponse, readSyncRequest } from '../../../shared/group-project-network';
import type { GroupProjectNetworkRefusal } from '../../../shared/group-project-types';
import { seedPairedPeers } from '../../../../test/paired-peers-fixture';
import type { CanvasStoreSnapshot } from '../canvas-store-reader';
import type { PersistedBinding } from '../persisted-bindings';

export interface Machine {
  name: string;
  fp: string;
  home: string;
  projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }>;
  receipts?: typeof import('../group-project-notification-store');
  origins?: typeof import('../group-project-local-origin');
  host?: typeof import('../group-project-host');
  roles?: typeof import('../group-project-roles');
  grants?: typeof import('../agent-grants-store');
  requests?: typeof import('../grant-requests');
  authority?: typeof import('../group-project-write-authority');
  events?: typeof import('../app-event-bus');
  paths?: typeof import('../group-project-paths');
  gate?: typeof import('../group-project-remote-grants');
  registry?: typeof import('../group-project-registry');
  bulletin?: typeof import('../group-project-bulletin');
  membership?: typeof import('../group-project-membership');
  delivery?: typeof import('../group-project-delivery');
  persisted?: typeof import('../persisted-bindings');
  bindings?: typeof import('../clubhouse-mcp/binding-manager');
  pairing?: typeof import('../pairing-bindings');
  incarnation?: typeof import('../annex-pairing-incarnation');
  copies?: typeof import('../group-project-bindings');
}

const world = vi.hoisted(() => ({
  als: null as unknown as AsyncLocalStorage<{ home: string; fp: string; projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }> }>,
  fallbackHome: '',
  links: [] as Array<Array<{ machine: string; projectId: string }>>,
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => world.als?.getStore()?.home ?? world.fallbackHome } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('../annex-identity', () => ({ getIdentity: () => (world.als?.getStore() ? { fingerprint: world.als.getStore()!.fp } : null) }));
vi.mock('../annex-settings', () => ({ networkEnabled: () => true }));
const projectsHere = () => world.als?.getStore()?.projects ?? [];
vi.mock('../project-store', () => ({
  list: vi.fn(async () => projectsHere().map(({ id, name, path }) => ({ id, name, path }))),
  onProjectsChanged: vi.fn(() => () => {}),
}));
vi.mock('../project-links-store', () => ({ projectLinksStore: () => ({ groups: () => world.links, onChange: () => () => {} }) }));
vi.mock('../annex-client', () => ({
  getSatellites: () => machines.filter((m) => m.fp !== world.als?.getStore()?.fp).map((m) => ({
    fingerprint: m.fp, alias: m.name, state: down.has(m.name) ? 'disconnected' : 'connected',
    snapshot: { projects: m.projects, agents: Object.fromEntries((m.projects ?? []).map((p) => [p.id, p.agents])), quickAgents: {} },
  })),
  onSatelliteSnapshot: () => () => {},
}));
vi.mock('../quick-agent-events', () => ({ knownQuickAgents: () => new Map() }));
vi.mock('../canvas-store-reader', () => ({ readAllCanvasStores: async (): Promise<CanvasStoreSnapshot[]> => [] }));
vi.mock('../canvas-wire-source', () => ({ canvasWireBindingSource: { id: 'canvas-wires', collect: async (): Promise<PersistedBinding[]> => [], inspect: async (): Promise<PersistedBinding[]> => [] } }));
vi.mock('../agent-config', () => ({
  listDurable: vi.fn(async (projectPath: string) => (projectsHere().find((p) => p.path === projectPath)?.agents ?? [])
    .map((a) => ({ ...a, color: 'emerald', createdAt: '2026-01-01T00:00:00.000Z' }))),
  listDurableChecked: vi.fn(async (projectPath: string) => ({ agents: (projectsHere().find((p) => p.path === projectPath)?.agents ?? [])
    .map((a) => ({ ...a, color: 'emerald', createdAt: '2026-01-01T00:00:00.000Z' })), source: 'primary' })),
  onAgentConfigChanged: vi.fn(() => () => {}),
  peekDurableConfigsChecked: vi.fn(async (projectPath: string) => ({ agents: projectsHere().find((p) => p.path === projectPath)?.agents ?? [], readable: true })),
  projectKey: vi.fn(async (projectPath: string) => projectsHere().find((p) => p.path === projectPath)?.key ?? 'unknown'),
}));

const fp = (n: string) => Array.from({ length: 32 }, () => n).join(':');
export const A: Machine = { name: 'Desk', fp: fp('aa'), home: '' };
export const B: Machine = { name: 'Studio', fp: fp('bb'), home: '' };
export const machines = [A, B];
const byFp = (f: string) => machines.find((m) => m.fp === f.toLowerCase())!;
export const down = new Set<string>();
export const refusals: Array<{ on: string; refusal: GroupProjectNetworkRefusal }> = [];

/** The project links both machines read; reset before every case. */
export function setLinks(links: Array<Array<{ machine: string; projectId: string }>>): void {
  world.links = links;
}

/** Run as a machine: its home, its identity, its modules. */
export function as<T>(m: Machine, fn: (host: Machine['host'] & object) => Promise<T>): Promise<T> {
  return world.als.run({ home: m.home, fp: m.fp, projects: m.projects }, () => fn(m.host!));
}

export const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));

export function linkFor(self: Machine) {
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

export function registerNetworkSimHooks(): void {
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
      m.host = await import('../group-project-host');
      m.origins = await import('../group-project-local-origin');
      m.registry = await import('../group-project-registry');
      m.bulletin = await import('../group-project-bulletin');
      m.membership = await import('../group-project-membership');
      m.delivery = await import('../group-project-delivery');
      m.receipts = await import('../group-project-notification-store');
      m.persisted = await import('../persisted-bindings');
      m.bindings = await import('../clubhouse-mcp/binding-manager');
      m.roles = await import('../group-project-roles');
      m.grants = await import('../agent-grants-store');
      m.requests = await import('../grant-requests');
      m.authority = await import('../group-project-write-authority');
      m.events = await import('../app-event-bus');
      m.paths = await import('../group-project-paths');
      m.gate = await import('../group-project-remote-grants');
      m.pairing = await import('../pairing-bindings');
      m.incarnation = await import('../annex-pairing-incarnation');
      m.copies = await import('../group-project-bindings');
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
}

export const network = { scope: { level: 'app', reach: 'network' } } as const;

/** A network group project hosted by A, with B's copy caught up. */
export async function sharedProject(): Promise<string> {
  const project = await as(A, (h) => h.groupProjectHost.create('Launch', network));
  await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
  return project.id;
}
