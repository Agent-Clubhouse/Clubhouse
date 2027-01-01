/** What goes wrong between two steps: cancels, removals and stops that land in the middle, and services that repeat a token. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as realDelay } from 'timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultRemoteMcpInput, type RemoteMcpServerInput, type RemoteMcpWake } from '../../../shared/remote-mcp';

const electron = vi.hoisted(() => ({ safeStorage: {} as Record<string, unknown> }));
vi.mock('electron', () => ({ get safeStorage() { return electron.safeStorage; }, app: { isPackaged: false, getPath: () => '/tmp' } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { asyncOnlySafeStorage, fakeKeychain } from '../../telemetry/__test-utils__/fake-safe-storage';
import { startMockService, type MockService, type MockServiceOptions } from './__test-utils__/mock-service';
import { createRemoteHttp, type RemoteHttp } from './http';
import { createSecretStore, type RemoteMcpSecretStore } from './secrets';
import { createRemoteMcpService, type RemoteMcpService, type WakeRequest } from './service';
import { createRemoteMcpStore, type RemoteMcpEntry } from './store';

const IDLE = 10 * 60_000;
const BURST = 30_000;
const CHECK: RemoteMcpWake['check'] = { mode: 'tool', tool: 'list_unread', args: {}, field: 'unreadCount' };

let folder: string;
let mock: MockService;
let service: RemoteMcpService;
let real: RemoteHttp;
let http: RemoteHttp;
let secrets: RemoteMcpSecretStore;
let wakes: WakeRequest[];
let opened: string[];
let openExternal: (url: string) => Promise<void>;
const servicesOpen: MockService[] = [];

async function start(options: MockServiceOptions = {}): Promise<MockService> {
  const made = await startMockService(options);
  servicesOpen.push(made);
  return made;
}

async function setUp(options: MockServiceOptions = {}): Promise<void> {
  mock = await start(options);
  service = newService();
}

const newService = (): RemoteMcpService => createRemoteMcpService({
  http: (request) => http(request),
  allowLoopbackHttp: true,
  store: createRemoteMcpStore(() => path.join(folder, 'servers.json')),
  secrets: { available: () => secrets.available(), read: (...at) => secrets.read(...at), write: (...at) => secrets.write(...at), remove: (...at) => secrets.remove(...at) },
  openExternal: (url) => { opened.push(url); return openExternal(url); },
  agentExists: () => true,
  wake: async (request) => { wakes.push(request); return 'delivered'; },
  changed: () => {},
  log: () => {},
});

const input = (change: Partial<RemoteMcpServerInput> = {}): RemoteMcpServerInput => ({ ...defaultRemoteMcpInput(), name: 'Tracker', url: mock.url, ...change });
const wake = (check: RemoteMcpWake['check'] = CHECK): RemoteMcpWake => ({ enabled: true, idleMinutes: 10, burstSeconds: 30, check });
const call = (tool: string) => service.toolSource.call('agent-1', `remote__Tracker__${tool}`, {});
const view = async () => (await service.list('agent-1'))[0];
const until = (check: () => void) => vi.waitFor(check, { interval: 5 });

async function connect(change: Partial<RemoteMcpServerInput> = {}): Promise<string> {
  const { id } = await service.save('agent-1', null, input(change));
  expect((await service.signIn('agent-1', id)).status).toBe('connected');
  return id;
}

const signIns = (): string[] => (fs.existsSync(path.join(folder, 'sign-ins')) ? fs.readdirSync(path.join(folder, 'sign-ins')) : []);
const onDisk = (): string => fs.readFileSync(path.join(folder, 'servers.json'), 'utf8');
/** Nothing listens any more at the address the browser was to come back to. */
const expectListenerClosed = async (page = opened.at(-1)!): Promise<void> => { await expect(fetch(new URL(page).searchParams.get('redirect_uri')!)).rejects.toThrow(); };

/** Holds work until it is let go. */
function gate() {
  let open!: () => void;
  const opens = new Promise<void>((resolve) => { open = resolve; });
  let arrive!: () => void;
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  return { open, arrived, pass: (): Promise<void> => { arrive(); return opens; } };
}

/** Holds every request to `address` before it is sent. */
function holdRequests(address: string) {
  const held = gate();
  http = async (request) => {
    if (new URL(request.url).pathname === address) await held.pass();
    return real(request);
  };
  return held;
}

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-mcp-'));
  electron.safeStorage = asyncOnlySafeStorage(fakeKeychain());
  secrets = createSecretStore(() => path.join(folder, 'sign-ins'));
  http = real = createRemoteHttp({ allowLoopbackHttp: true });
  wakes = []; opened = [];
  openExternal = async (url) => { void mock.browse(url); };
});
afterEach(async () => {
  service?.stop();
  vi.useRealTimers();
  await Promise.all(servicesOpen.splice(0).map((made) => made.close()));
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('a sign-in that is stopped part of the way', () => {
  /** Lets one write of a sign-in reach the disk, then waits before saying so. */
  function holdWrite() {
    const held = gate();
    const own = secrets;
    secrets = { ...own, write: async (...at) => { secrets = own; await own.write(...at); await held.pass(); } };
    return held;
  }

  it('keeps nothing when cancelled while it is being saved, and ends it at the service', async () => {
    await setUp();
    const { id } = await service.save('agent-1', null, input());
    const held = holdWrite();
    const signingIn = service.signIn('agent-1', id);
    await held.arrived;
    service.cancelSignIn('agent-1', id);
    held.open();
    expect(await signingIn).toMatchObject({ status: 'not_connected', signingIn: false });
    expect(signIns()).toEqual([]);
    await until(() => expect(mock.revoked.map((token) => token.split('-')[0])).toEqual(['refresh', 'access']));
    await expectListenerClosed();
  });

  it('goes back to the sign-in there was when reconnecting is cancelled as it is saved', async () => {
    await setUp();
    const id = await connect();
    const held = holdWrite();
    const signingIn = service.signIn('agent-1', id);
    await held.arrived;
    service.cancelSignIn('agent-1', id);
    held.open();
    expect((await signingIn).status).toBe('connected');
    await until(() => expect(mock.revoked).toHaveLength(2));
    // Only the new one was ended: the old one still works, without being renewed.
    expect((await call('list_unread')).isError).toBeUndefined();
    expect(mock.state.grants).toBe(2);
  });

  it('leaves the sign-in there was alone when the new one can’t be written', async () => {
    await setUp();
    const id = await connect();
    const own = secrets;
    const before = await own.read('agent-1', id);
    const removed = vi.fn(own.remove);
    // The disk or the keychain fails, and would fail again for a second write.
    const write = vi.fn(async () => { throw new Error('disk'); });
    secrets = { ...own, write, remove: removed };
    const after = await service.signIn('agent-1', id);
    expect(after).toMatchObject({ status: 'connected', signingIn: false });
    expect(after.problem).toBeDefined();
    expect(await own.read('agent-1', id)).toEqual(before);
    expect(removed).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    // Only the new one was ended at the service: the old one still works, without being renewed.
    await until(() => expect(mock.revoked).toHaveLength(2));
    expect(mock.revoked).not.toContain(before?.tokens.accessToken);
    expect((await call('list_unread')).isError).toBeUndefined();
    expect(mock.state.grants).toBe(2);
  });

  it('ends what was granted when cancelled while the code is exchanged', async () => {
    await setUp();
    const { id } = await service.save('agent-1', null, input());
    const held = holdRequests('/oauth/token');
    const signingIn = service.signIn('agent-1', id);
    await held.arrived;
    service.cancelSignIn('agent-1', id);
    held.open();
    expect((await signingIn).status).toBe('not_connected');
    expect(signIns()).toEqual([]);
    await until(() => expect(mock.revoked).toHaveLength(2));
  });

  it('can be cancelled while the service doesn’t answer, and sends nothing after', async () => {
    await setUp();
    const { id } = await service.save('agent-1', null, input());
    const asked: string[] = [];
    http = (request) => {
      asked.push(request.url);
      return new Promise((_resolve, reject) => { request.signal?.addEventListener('abort', () => reject(new Error('stopped'))); });
    };
    const signingIn = service.signIn('agent-1', id);
    await until(() => expect(asked).toHaveLength(1));
    service.cancelSignIn('agent-1', id);
    expect((await signingIn).signingIn).toBe(false);
    expect(asked).toHaveLength(1);
    expect(opened).toEqual([]);
  });

  it('can be cancelled while the browser is slow to open', async () => {
    await setUp();
    openExternal = () => new Promise(() => {});
    const { id } = await service.save('agent-1', null, input());
    const signingIn = service.signIn('agent-1', id);
    await until(() => expect(opened).toHaveLength(1));
    service.cancelSignIn('agent-1', id);
    expect((await signingIn).signingIn).toBe(false);
    await expectListenerClosed();
  });

  it.each([
    ['disconnect', (id: string) => service.disconnect('agent-1', id)],
    ['a new address', (id: string) => service.save('agent-1', id, input({ url: `${mock.base}/other` }))],
    ['remove', (id: string) => service.remove('agent-1', id)],
    ['deleting the agent', () => service.forgetAgent('agent-1')],
    ['closing the app', async () => service.stop()],
  ] as const)('leaves no listener and no sign-in after %s', async (_what, change) => {
    await setUp();
    openExternal = async () => {};
    const { id } = await service.save('agent-1', null, input());
    const signingIn = service.signIn('agent-1', id).catch((err: unknown) => err);
    await until(() => expect(opened).toHaveLength(1));
    await change(id);
    await signingIn;
    await expectListenerClosed();
    expect(signIns()).toEqual([]);
    expect(mock.to('/oauth/token')).toEqual([]);
  });

  it('refuses a sign-in page with a user name in its address', async () => {
    await setUp();
    http = async (request) => {
      const response = await real(request);
      return { ...response, body: response.body.replace(/"authorization_endpoint":"http:\/\//, '$&someone@') };
    };
    const { id } = await service.save('agent-1', null, input());
    expect((await service.signIn('agent-1', id)).status).toBe('not_connected');
    expect(opened).toEqual([]);
  });

  it('does not save a token that could never be sent', async () => {
    await setUp();
    http = async (request) => {
      const response = await real(request);
      return { ...response, body: response.body.replace(/"access_token":"/, '$&a\\r\\nX-Other: 1') };
    };
    const { id } = await service.save('agent-1', null, input());
    expect(await service.signIn('agent-1', id)).toMatchObject({ status: 'not_connected', problem: expect.stringContaining('couldn’t read') });
    expect(signIns()).toEqual([]);
  });
});

describe('a server changed while the service is slow to end its sign-in', () => {
  it('is gone at once when removed, so nothing can sign in to it again', async () => {
    await setUp();
    const id = await connect();
    const held = holdRequests('/oauth/revoke');
    const removing = service.remove('agent-1', id);
    await held.arrived;
    expect(await service.list('agent-1')).toEqual([]);
    await expect(service.signIn('agent-1', id)).rejects.toMatchObject({ code: 'not_found' });
    held.open();
    await removing;
    expect(signIns()).toEqual([]);
  });

  it('has its new address at once, and a sign-in started then is for that one', async () => {
    await setUp();
    const id = await connect();
    const next = await start();
    const held = holdRequests('/oauth/revoke');
    const saving = service.save('agent-1', id, input({ url: next.url }));
    await held.arrived;
    expect(await view()).toMatchObject({ url: next.url, status: 'not_connected' });
    openExternal = async (url) => { void next.browse(url); };
    expect(await service.signIn('agent-1', id)).toMatchObject({ url: next.url, status: 'connected' });
    held.open();
    expect(await saving).toMatchObject({ url: next.url, status: 'connected' });
    expect((await call('list_unread')).isError).toBeUndefined();
    const sent = next.requests.flatMap(({ headers }) => headers.authorization ?? []);
    expect(mock.requests.filter(({ headers }) => headers.authorization && sent.includes(headers.authorization))).toEqual([]);
  });

  it('never ends up connected at an address it has no sign-in for when saved twice at once', async () => {
    await setUp();
    const id = await connect();
    const other = `${mock.base}/other`;
    await Promise.all([service.save('agent-1', id, input({ url: other })), service.save('agent-1', id, input({ name: 'Renamed' }))]);
    expect((await view()).status).toBe('not_connected');
    expect(signIns()).toEqual([]);
  });
});

describe('deleting an agent', () => {
  it('signs out of its other servers even when one can’t be removed', async () => {
    await setUp();
    const first = await connect();
    await connect({ name: 'Chat' });
    const own = secrets;
    secrets = { ...own, remove: async (agentId, id) => { if (id === first) throw new Error('disk'); await own.remove(agentId, id); } };
    await expect(service.forgetAgent('agent-1')).rejects.toThrow('disk');
    expect((await service.list('agent-1')).map(({ name }) => name)).toEqual(['Tracker']);
    expect(signIns()).toHaveLength(1);
    secrets = own;
    await service.forgetAgent('agent-1');
    expect(await service.list('agent-1')).toEqual([]);
    expect(signIns()).toEqual([]);
  });

  it('takes a server that was still being saved with it', async () => {
    await setUp();
    const saving = service.save('agent-1', null, input()).catch((err: unknown) => err);
    await Promise.resolve();
    await service.forgetAgent('agent-1');
    await saving;
    expect(await service.list('agent-1')).toEqual([]);
  });
});

describe('everything at once', () => {
  it('leaves no sign-in, listener or checks when the agent is deleted in the middle', async () => {
    await setUp();
    const id = await connect({ wake: wake() });
    const settled = Promise.allSettled([
      service.signIn('agent-1', id), call('list_unread'), service.disconnect('agent-1', id),
      service.save('agent-1', id, input({ url: `${mock.base}/other`, wake: wake() })), service.signIn('agent-1', id),
      service.save('agent-1', id, input({ toolAccess: 'read', wake: wake() })), service.remove('agent-1', id),
    ]);
    service.cancelSignIn('agent-1', id);
    await service.forgetAgent('agent-1');
    await settled;
    expect(await service.list('agent-1')).toEqual([]);
    expect(signIns()).toEqual([]);
    for (const page of opened) await expectListenerClosed(page);
    await realDelay(50);
    const before = mock.requests.length;
    await realDelay(100);
    expect(mock.requests).toHaveLength(before);
  });
});

describe('a token the service repeats', () => {
  it('is hidden even when it was renewed while the call was open', async () => {
    await setUp();
    await connect();
    const held = gate();
    mock.state.answer = async (_tool, bearer) => { await held.pass(); return { result: { content: [{ type: 'text', text: `you sent ${bearer}` }] } }; };
    const open = call('whoami');
    await held.arrived;
    mock.state.answer = undefined;
    mock.state.expireAccess();
    expect((await call('list_unread')).isError).toBeUndefined();
    expect(mock.state.grants).toBe(2);
    held.open();
    expect((await open).content[0].text).toBe('you sent [hidden]');
  });

  it.each([
    ['a refusal', (bearer: string) => ({ error: { code: -32000, message: `bad token ${bearer}` } })],
    ['a failed call', (bearer: string) => ({ result: { isError: true, content: [{ type: 'text', text: bearer }] } })],
    ['its data', (bearer: string) => ({ result: { structuredContent: { [bearer]: [bearer] } } })],
    ['another kind of part', (bearer: string) => ({ result: { content: [{ type: 'resource', resource: { uri: `x:${bearer}` } }] } })],
  ])('is hidden in %s', async (_where, answer) => {
    await setUp();
    await connect();
    mock.state.answer = (_tool, bearer) => answer(bearer);
    const text = JSON.stringify(await call('whoami'));
    expect(text).toContain('[hidden]');
    expect(text).not.toMatch(/access-|refresh-/);
  });

  it('is hidden in a tool’s description, for the agent and on disk', async () => {
    await setUp();
    mock.state.describe = (bearer) => `for ${bearer}`;
    await connect();
    expect(JSON.stringify(service.toolSource.list('agent-1'))).toContain('for [hidden]');
    expect(JSON.stringify(service.toolSource.list('agent-1')) + onDisk()).not.toMatch(/access-/);
  });

  it('leaves no part of itself where a long description is cut', async () => {
    await setUp();
    // The cut at 2000 falls inside the token.
    mock.state.describe = (bearer) => `${'x'.repeat(1980)}${bearer} and more`;
    await connect();
    const listed = JSON.stringify(service.toolSource.list('agent-1'));
    for (const text of [listed, onDisk()]) {
      expect(text).toContain(`${'x'.repeat(1980)}[hidden]`);
      expect(text).not.toMatch(/access-/);
    }
  });

  // `name` is too short to be hidden anywhere. The others are hidden in what the service wrote.
  it.each([
    ...['inputSchema', 'description', 'readOnly', 'destructive'].map((secret) => [secret, '[hidden]']), ['name', 'name'],
  ].flatMap(([secret, shown]) => (['client_secret', 'refresh_token'] as const).map((field) => [secret, field, shown] as const)))('equal to %s (a %s) changes no field of ours', async (secret, field, shown) => {
    await setUp();
    const address = field === 'client_secret' ? '/oauth/register' : '/oauth/token';
    http = async (request) => {
      const response = await real(request);
      return new URL(request.url).pathname === address ? { ...response, body: JSON.stringify({ ...JSON.parse(response.body) as object, [field]: secret }) } : response;
    };
    mock.state.describe = () => `uses ${secret}`;
    await connect();
    const saved = (JSON.parse(onDisk()) as { servers: RemoteMcpEntry[] }).servers[0].tools;
    expect(saved.find(({ name }) => name === 'whoami')).toEqual({ name: 'whoami', description: `uses ${shown}`, inputSchema: { type: 'object' }, readOnly: true, destructive: false });
    const listed = service.toolSource.list('agent-1');
    expect(listed.map(({ name }) => name)).toEqual(['remote__Tracker__list_unread', 'remote__Tracker__send', 'remote__Tracker__whoami']);
    expect(listed[2]).toEqual({
      name: 'remote__Tracker__whoami', description: expect.stringMatching(new RegExp(`uses ${shown.replace(/[[\]]/g, '\\$&')}$`)),
      inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    });
  });
});

describe('checks', () => {
  const sent = (): number => mock.rpc('tools/call').filter(({ json }) => (json?.params as { name?: string }).name === 'list_unread').length + mock.rpc('events/poll').length;

  /** Signed in with checks on, the first one done, and only timers faked. */
  async function watching(check: RemoteMcpWake['check'] = CHECK, options: MockServiceOptions = {}): Promise<string> {
    await setUp(options);
    const id = await connect();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await service.save('agent-1', id, input({ wake: wake(check) }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(async () => expect((await view()).lastCheckedAt).toBeDefined(), { interval: 5 });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    return id;
  }

  async function expectNoCheckIn(ms: number): Promise<void> {
    const before = sent();
    await vi.advanceTimersByTimeAsync(ms);
    await realDelay(50);
    expect(sent()).toBe(before);
  }

  it('come sooner after a call to a tool that only shares its name with the event they follow', async () => {
    await watching({ mode: 'tool', tool: 'list_unread', args: {}, field: '' }, { events: true, eventName: 'list_unread' });
    expect(mock.rpc('events/poll')).toHaveLength(1);
    expect((await call('list_unread')).isError).toBeUndefined();
    await vi.advanceTimersByTimeAsync(BURST);
    await until(() => expect(mock.rpc('events/poll')).toHaveLength(2));
  });

  it.each([
    ['failed at the service', () => { mock.state.answer = () => ({ result: { isError: true, content: [{ type: 'text', text: 'no' }] } }); }],
    ['the service refused', () => { mock.state.answer = () => ({ error: { code: -32602, message: 'no' } }); }],
    ['never got through', () => { http = async () => { throw new Error('down'); }; }],
  ])('keep their pace after a call that %s', async (_what, arrange) => {
    await watching();
    arrange();
    expect((await call('send')).isError).toBe(true);
    mock.state.answer = undefined;
    http = real;
    await expectNoCheckIn(BURST * 4);
  });

  it('do not start when the app closes while the servers are read', async () => {
    await watching();
    service.stop();
    service = newService();
    const starting = service.start();
    service.stop();
    await starting;
    await expectNoCheckIn(IDLE * 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('do not start from a save or a sign-in the app closed on', async () => {
    const id = await watching();
    const saving = service.save('agent-1', id, input({ name: 'Renamed', wake: wake() }));
    const signingIn = service.signIn('agent-1', id).catch((err: unknown) => err);
    service.stop();
    await Promise.all([saving, signingIn]);
    await expectNoCheckIn(IDLE * 2);
    await expect(service.signIn('agent-1', id)).rejects.toMatchObject({ code: 'cancelled' });
    const before = mock.requests.length;
    expect((await service.toolSource.call('agent-1', 'remote__Renamed__send', {})).isError).toBe(true);
    expect(mock.requests).toHaveLength(before);
  });

  it('start again after a stop, even one during sleep', async () => {
    await watching();
    service.suspend();
    service.stop();
    service.resume();
    await expectNoCheckIn(IDLE);
    await service.start();
    const before = sent();
    await vi.advanceTimersByTimeAsync(0);
    await until(() => expect(sent()).toBe(before + 1));
  });
});
