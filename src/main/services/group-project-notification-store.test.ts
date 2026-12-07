import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
const fx = vi.hoisted(() => ({ home: '', agents: ['dev', 'other'], groups: ['gp', 'other'], broken: new Set<string>(), failList: false }));
vi.mock('./group-project-host', () => ({ groupProjectHost: { list: async () => { if (fx.failList) throw new Error('registry unavailable'); return fx.groups.map((id) => ({id, seq: 40})); }, resolveMembers: async (id: string) => { if (fx.broken.has(id)) throw new Error('invalid membership.json'); return fx.agents.map((address) => ({address})); }, localAgentId: (_g: unknown, a: string) => a } }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: (key: string) => key === 'userData' ? `${fx.home}/app-data` : fx.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
beforeEach(async () => { fx.groups = ['gp', 'other']; fx.agents = ['dev', 'other']; fx.broken.clear(); fx.failList = false; fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-receipts-')); });
afterEach(async () => { await removeTestTempDir(fx.home); });
it('persists monotonic receipts and per-recipient wake budget across module reload', async () => {
  let store = await import('./group-project-notification-store');
  await Promise.all([store.markNotified('gp', 'dev', 4), store.markNotified('gp', 'dev', 2)]);
  expect(await store.lastNotified('gp', 'dev')).toBe(4);
  const now = Date.now();
  const reservations = await Promise.all(Array.from({ length: 5 }, () => store.reserveWake('dev', now)));
  expect(reservations.filter(Boolean)).toHaveLength(store.WAKE_LIMIT_MAX);
  vi.resetModules(); store = await import('./group-project-notification-store');
  expect(await store.lastNotified('gp', 'dev')).toBe(4);
  expect(await store.lastNotified('other', 'dev')).toBeUndefined();
  expect(await store.reserveWake('dev', now + 1)).toBe(false);
  expect(await store.reserveWake('other', now + 1)).toBe(true);
  expect(await store.reserveWake('dev', now + store.WAKE_LIMIT_WINDOW_MS)).toBe(true);
});

it('returns exactly one refused-wake reservation, durably, and never more than it took (#5115)', async () => {
  let store = await import('./group-project-notification-store');
  const now = Date.now();
  for (let i = 0; i < store.WAKE_LIMIT_MAX; i++) expect(await store.reserveWake('dev', now + i)).toBe(true);
  expect(await store.wakeBudgetAvailable('dev', now + 10)).toBe(false);
  expect(await store.releaseWake('dev', now + 1)).toBe(true);
  expect(await store.releaseWake('dev', now + 1)).toBe(false);
  expect(await store.releaseWake('dev', now + 99)).toBe(false);
  vi.resetModules(); store = await import('./group-project-notification-store');
  expect(await store.reserveWake('dev', now + 10)).toBe(true);
  expect(await store.reserveWake('dev', now + 11)).toBe(false);
});

it.each(['{broken','{"notified":false,"wakes":{}}'])('quarantines corrupt receipts and baselines every current group: %s', async (raw) => {
  const dir = path.join(fx.home, 'app-data');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'group-project-notification-receipts.json'), raw);
  vi.resetModules();
  const store = await import('./group-project-notification-store');
  expect(await store.lastNotified('gp', 'dev')).toBe(40);
  expect(await store.lastNotified('other', 'dev')).toBe(40);
  const quarantined = (await fsp.readdir(dir)).find((n) => n.startsWith('group-project-notification-receipts.json.corrupt-'));
  expect(quarantined).toBeTruthy();
  expect(await fsp.readFile(path.join(dir, quarantined!), 'utf8')).toBe(raw);
});

it('prunes orphaned groups on load but preserves temporarily absent members and budgets', async () => {
  const store = await import('./group-project-notification-store');
  await store.markNotified('deleted', 'dev', 5);
  await store.markNotified('gp', 'departed', 6);
  await store.markNotified('gp', 'dev', 7);
  await store.reserveWake('departed');
  vi.resetModules();
  const restarted = await import('./group-project-notification-store');
  expect(await restarted.lastNotified('gp', 'dev')).toBe(7);
  const raw = JSON.parse(await fsp.readFile(path.join(fx.home, 'app-data/group-project-notification-receipts.json'), 'utf8'));
  expect(Object.keys(raw.notified)).toEqual([JSON.stringify(['gp', 'departed']), JSON.stringify(['gp', 'dev'])]);
  expect(raw.wakes.departed).toHaveLength(1);
});

it('persists the urgent allowance per sender and recipient, including across restart', async () => {
  let store = await import('./group-project-notification-store');
  const now = Date.now();
  const accepted = await Promise.all(Array.from({ length: store.URGENT_LIMIT_MAX + 1 }, () => store.reserveUrgent('sender', 'dev', now)));
  expect(accepted.filter(Boolean)).toHaveLength(20);
  vi.resetModules(); store = await import('./group-project-notification-store');
  expect(await store.reserveUrgent('sender', 'dev', now + 1)).toBe(false);
  expect(await store.reserveUrgent('other-sender', 'dev', now + 1)).toBe(true);
  expect(await store.reserveUrgent('sender', 'other', now + 1)).toBe(true);
  expect(await store.reserveUrgent('sender', 'dev', now + store.URGENT_LIMIT_WINDOW_MS)).toBe(true);
});

it('prunes live departures and deletion without waiting for another process restart', async () => {
  const store = await import('./group-project-notification-store');
  await store.markNotified('gp', 'dev', 4);
  await store.markNotified('other', 'other', 5);
  fx.groups = ['gp']; fx.agents = ['other'];
  try {
    await store.pruneNotificationReceipts({ departed: [{ group: 'gp', agents: ['dev'] }] });
    expect(await store.lastNotified('gp', 'dev')).toBeUndefined();
    expect(await store.lastNotified('other', 'other')).toBeUndefined();
  } finally { fx.groups = ['gp', 'other']; fx.agents = ['dev', 'other']; }
});

it('a broken group cannot block loading healthy receipts or urgent admission', async () => {
  fx.groups = ['healthy', 'broken']; fx.broken.add('broken');
  const dir = path.join(fx.home, 'app-data');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'group-project-notification-receipts.json'), JSON.stringify({ notified: { [JSON.stringify(['healthy', 'dev'])]: 30, [JSON.stringify(['broken', 'missing'])]: 12 }, wakes: {}, urgent: {} }));
  vi.resetModules();
  const store = await import('./group-project-notification-store');
  expect(await store.lastNotified('healthy', 'dev')).toBe(30);
  expect(await store.reserveUrgent('sender', 'dev')).toBe(true);
  await store.pruneNotificationReceipts();
  expect(await store.lastNotified('broken', 'missing')).toBe(12);
});

it('retains unread cursors when roster absence is temporary, on load and membership refresh', async () => {
  let store = await import('./group-project-notification-store');
  await store.markNotified('gp', 'dev', 30);
  fx.agents = [];
  vi.resetModules(); store = await import('./group-project-notification-store');
  expect(await store.lastNotified('gp', 'dev')).toBe(30);
  await store.pruneNotificationReceipts();
  expect(await store.lastNotified('gp', 'dev')).toBe(30);
});

it('registry inspection failure preserves existing receipts and never blocks loading', async () => {
  const dir = path.join(fx.home, 'app-data');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'group-project-notification-receipts.json'), JSON.stringify({ notified: { [JSON.stringify(['healthy', 'dev'])]: 30 }, wakes: {}, urgent: {} }));
  fx.failList = true; vi.resetModules();
  const store = await import('./group-project-notification-store');
  expect(await store.lastNotified('healthy', 'dev')).toBe(30);
  expect(await store.reserveWake('dev')).toBe(true);
});

it('does not departure-prune a group whose roster is unresolved', async () => {
  const store = await import('./group-project-notification-store');
  await store.markNotified('gp', 'dev', 30);
  fx.broken.add('gp');
  await store.pruneNotificationReceipts({ departed: [{ group: 'gp', agents: ['dev'] }] });
  expect(await store.lastNotified('gp', 'dev')).toBe(30);
});

it('ignores legacy shared-store receipts and initializes fresh local app-data state', async () => {
  const oldFile = path.join(fx.home, '.clubhouse-dev/group-projects/notification-receipts.json');
  await fsp.mkdir(path.dirname(oldFile), { recursive: true });
  const legacy = JSON.stringify({ notified: { [JSON.stringify(['gp', 'dev'])]: 1 }, wakes: {}, urgent: {} });
  await fsp.writeFile(oldFile, legacy);
  vi.resetModules(); const store = await import('./group-project-notification-store');
  expect(await store.lastNotified('gp', 'dev')).toBeUndefined();
  expect(await store.initializeNotified('gp', 'dev', 40)).toBe(40);
  const local = JSON.parse(await fsp.readFile(path.join(fx.home, 'app-data/group-project-notification-receipts.json'), 'utf8'));
  expect(local.notified[JSON.stringify(['gp', 'dev'])]).toBe(40);
  expect(await fsp.readFile(oldFile, 'utf8')).toBe(legacy);
});
