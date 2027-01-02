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
import { RESOURCE_PATH, startMockService, type MockService, type MockServiceOptions } from './__test-utils__/mock-service';
import { createRemoteHttp, type RemoteHttp } from './http';
import { createSecretStore } from './secrets';
import { createRemoteMcpService, type RemoteMcpService, type WakeOutcome, type WakeRequest } from './service';
import { createRemoteMcpStore } from './store';

let folder: string;
let mock: MockService;
let service: RemoteMcpService;
let wakes: WakeRequest[];
let wakeOutcome: WakeOutcome;
let logs: unknown[];
let opened: string[];
let clock: number;
/** The app's own requests, unless a test puts something in between. */
let http: RemoteHttp;
let browse: (url: string) => Promise<unknown>;

const servicesOpen: Array<{ close(): Promise<void> }> = [];

async function setUp(options: MockServiceOptions = {}): Promise<void> {
  mock = await startMockService(options);
  servicesOpen.push(mock);
  browse = (url) => mock.browse(url);
  service = newService();
}

function newService(): RemoteMcpService {
  return createRemoteMcpService({
    http: (request) => http(request),
    allowLoopbackHttp: true,
    store: createRemoteMcpStore(() => path.join(folder, 'servers.json')),
    secrets: createSecretStore(() => path.join(folder, 'sign-ins')),
    // The page opens on its own, as a browser would: signing in doesn't wait for it.
    openExternal: async (url) => { opened.push(url); void browse(url); },
    agentExists: () => true,
    wake: async (request) => { wakes.push(request); return wakeOutcome; },
    changed: () => {},
    log: (...entry) => { logs.push(entry); },
    now: () => clock,
  });
}

const input = (change: Partial<RemoteMcpServerInput> = {}): RemoteMcpServerInput => ({ ...defaultRemoteMcpInput(), name: 'Tracker', url: mock.url, ...change });
const wake = (check: RemoteMcpWake['check']): RemoteMcpWake => ({ enabled: true, idleMinutes: 10, burstSeconds: 30, check });

async function connect(agentId: string, change: Partial<RemoteMcpServerInput> = {}) {
  const { id } = await service.save(agentId, null, input(change));
  return service.signIn(agentId, id);
}

const filesUnder = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const names = (agentId: string): string[] => service.toolSource.list(agentId).map((tool) => tool.name);

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-mcp-'));
  electron.safeStorage = asyncOnlySafeStorage(fakeKeychain());
  wakes = []; logs = []; opened = []; wakeOutcome = 'delivered'; clock = Date.now();
  http = createRemoteHttp({ allowLoopbackHttp: true });
});
afterEach(async () => {
  service?.stop();
  vi.useRealTimers();
  await Promise.all(servicesOpen.splice(0).map((s) => s.close()));
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('signing in', () => {
  it('discovers, registers, proves the code with S256 and binds every request to the dedicated address', async () => {
    await setUp();
    const view = await connect('agent-1');
    expect(view).toMatchObject({ status: 'connected', signingIn: false, toolCount: 3, allowedToolCount: 3 });
    expect(view.problem).toBeUndefined();

    const [registration] = mock.to('/oauth/register');
    expect(registration.json?.redirect_uris).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)]);
    const page = new URL(opened[0]).searchParams;
    expect(page.get('code_challenge_method')).toBe('S256');
    expect(page.get('state')).toMatch(/^[\w-]{40,}$/);
    expect(page.get('resource')).toBe(mock.url);
    expect(page.get('scope')).toBe('read');
    const [exchange] = mock.to('/oauth/token');
    expect(exchange.form.get('grant_type')).toBe('authorization_code');
    expect(exchange.form.get('resource')).toBe(mock.url);
  });

  it('can be started without waiting for the person, or for a service that never answers', async () => {
    await setUp();
    browse = async () => {};
    const { id } = await service.save('agent-1', null, input());
    expect(await service.startSignIn('agent-1', id)).toMatchObject({ opened: true, server: { signingIn: true, status: 'not_connected' } });
    await expect(service.startSignIn('agent-1', id)).rejects.toThrow('already open');
    expect(opened).toHaveLength(1);
    await mock.browse(opened[0]);
    // Post-callback token exchange + tool refresh can cross Vitest's 1 s default on loaded Windows CI (#6972).
    await vi.waitFor(async () => expect(await service.list('agent-1')).toMatchObject([{ signingIn: false, status: 'connected' }]), { timeout: 5_000 });

    const other = await service.save('agent-2', null, input());
    let httpEntered!: () => void;
    const waitingOnHttp = new Promise<void>((resolve) => { httpEntered = resolve; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      http = ({ signal }) => {
        httpEntered();
        return new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(new Error('stopped'))); });
      };
      const slow = service.startSignIn('agent-2', other.id);
      await waitingOnHttp;
      expect((await service.list('agent-2'))[0].signingIn).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await slow).toMatchObject({ opened: false, server: { signingIn: true } });
    } finally {
      vi.useRealTimers();
    }
    // Nothing is left behind: it can be cancelled, then started again.
    service.cancelSignIn('agent-2', other.id);
    await vi.waitFor(async () => expect((await service.list('agent-2'))[0].signingIn).toBe(false), { timeout: 5_000 });
    http = createRemoteHttp({ allowLoopbackHttp: true });
    expect(await service.startSignIn('agent-2', other.id)).toMatchObject({ opened: true, server: { signingIn: true } });
    await mock.browse(opened[1]);
    await vi.waitFor(async () => expect(await service.list('agent-2')).toMatchObject([{ signingIn: false, status: 'connected' }]), { timeout: 5_000 });
  });

  it('finds the dedicated document without a hint, before the parent one', async () => {
    await setUp({ bareChallenge: true });
    expect((await connect('agent-1')).status).toBe('connected');
    expect(new URL(opened[0]).searchParams.get('resource')).toBe(mock.url);
    expect(mock.to(`/.well-known/oauth-protected-resource${RESOURCE_PATH}`)).toHaveLength(1);
    expect(mock.to('/.well-known/oauth-protected-resource')).toHaveLength(0);
  });

  it.each([
    { parentOnly: '/api/mcp' }, { parentOnly: '' }, { parentOnly: '/api/mcp', bareChallenge: true }, { parentOnly: '', bareChallenge: true },
  ])('asks for the dedicated address even when only a parent is described (%j)', async (options) => {
    await setUp(options);
    expect(await connect('agent-1')).toMatchObject({ status: 'connected', toolCount: 3 });
    // The parent's document was read, so the sign-in service came from it.
    expect(mock.to('/.well-known/oauth-protected-resource')).toHaveLength(1);
    mock.state.expireAccess();
    expect((await service.toolSource.call('agent-1', 'remote__Tracker__list_unread', {})).isError).toBeUndefined();
    const page = new URL(opened[0]).searchParams;
    expect(page.getAll('resource')).toEqual([mock.url]);
    // Nor are the parent's wider scopes asked for.
    expect(page.get('scope')).toBe(options.bareChallenge ? null : 'read');
    const sent = mock.to('/oauth/token').map(({ form }) => [form.get('grant_type'), form.getAll('resource')]);
    expect(sent).toEqual([['authorization_code', [mock.url]], ['refresh_token', [mock.url]]]);
  });

  it('never sends an Origin header', async () => {
    await setUp();
    const { id } = await connect('agent-1');
    await service.toolSource.call('agent-1', names('agent-1')[0], {});
    await service.disconnect('agent-1', id);
    // The browser's own page visit aside, every request here came from the app.
    expect(mock.requests.length).toBeGreaterThan(8);
    expect(mock.requests.filter((request) => 'origin' in request.headers)).toEqual([]);
  });

  it('asks for both kinds of answer on every MCP request', async () => {
    await setUp();
    await connect('agent-1');
    for (const request of mock.to(RESOURCE_PATH)) expect(request.headers.accept).toBe('application/json, text/event-stream');
  });

  it('stores nothing and opens no browser when the keychain is unavailable', async () => {
    electron.safeStorage = asyncOnlySafeStorage(fakeKeychain({ available: false }));
    await setUp();
    const view = await connect('agent-1');
    expect(view.status).toBe('not_connected');
    expect(view.problem).toContain('can’t store the sign-in securely');
    expect(opened).toEqual([]);
    expect(fs.existsSync(path.join(folder, 'sign-ins'))).toBe(false);
  });

  it('can be cancelled while the browser is open', async () => {
    await setUp();
    browse = async (): Promise<void> => {};
    const { id } = await service.save('agent-1', null, input());
    const signingIn = service.signIn('agent-1', id);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect((await service.list('agent-1'))[0].signingIn).toBe(true);
    service.cancelSignIn('agent-1', id);
    expect(await signingIn).toMatchObject({ status: 'not_connected', signingIn: false });
  });

  it.each([{ sse: true }, { modern: true }, { sse: true, modern: true }])('reads the tools of a server that answers with %j', async (options) => {
    await setUp(options);
    expect((await connect('agent-1')).toolCount).toBe(3);
    const result = await service.toolSource.call('agent-1', 'remote__Tracker__list_unread', { limit: 1 });
    expect(JSON.parse(result.content[0].text ?? '')).toEqual({ unreadCount: 1, latest: 'm1' });
  });
});

describe('tokens', () => {
  it('renews with the same address and a new refresh token each time', async () => {
    await setUp();
    await connect('agent-1');
    for (let turn = 0; turn < 2; turn++) {
      mock.state.expireAccess();
      expect((await service.toolSource.call('agent-1', 'remote__Tracker__list_unread', {})).isError).toBeUndefined();
    }
    const renewals = mock.to('/oauth/token').filter((request) => request.form.get('grant_type') === 'refresh_token');
    expect(renewals).toHaveLength(2);
    expect(renewals.map((request) => request.form.get('resource'))).toEqual([mock.url, mock.url]);
    expect(renewals[0].form.get('refresh_token')).not.toBe(renewals[1].form.get('refresh_token'));
  });

  it('renews once when many calls find the token expired', async () => {
    await setUp();
    await connect('agent-1');
    mock.state.expireAccess();
    const results = await Promise.all(Array.from({ length: 6 }, () => service.toolSource.call('agent-1', 'remote__Tracker__list_unread', {})));
    expect(results.every((result) => !result.isError)).toBe(true);
    expect(mock.state.grants).toBe(2);
  });

  it('asks to reconnect, and stops offering tools, when the service refuses to renew', async () => {
    await setUp();
    await connect('agent-1');
    mock.state.expireAccess();
    mock.state.refuseRefresh = true;
    expect((await service.toolSource.call('agent-1', 'remote__Tracker__list_unread', {})).isError).toBe(true);
    expect((await service.list('agent-1'))[0].status).toBe('reconnect_needed');
    expect(names('agent-1')).toEqual([]);
  });

  it('ends the sign-in here and at the service on Disconnect', async () => {
    await setUp();
    const { id } = await connect('agent-1');
    await service.disconnect('agent-1', id);
    expect((await service.list('agent-1'))[0]).toMatchObject({ status: 'not_connected', toolCount: 0 });
    expect(mock.revoked.map((token) => token.split('-')[0])).toEqual(['refresh', 'access']);
    expect(filesUnder(path.join(folder, 'sign-ins'))).toEqual([]);
  });

  it('disconnects without a word when the service has no way to end sign-ins', async () => {
    await setUp({ revocation: false });
    const { id } = await connect('agent-1');
    await service.disconnect('agent-1', id);
    expect(mock.to('/oauth/revoke')).toEqual([]);
    expect((await service.list('agent-1'))[0].status).toBe('not_connected');
  });

  it('signs out when the address changes, so a token never follows to another one', async () => {
    await setUp();
    const { id } = await connect('agent-1');
    const saved = await service.save('agent-1', id, input({ url: `${mock.base}/other` }));
    expect(saved.status).toBe('not_connected');
    expect(mock.revoked).toHaveLength(2);
  });

  it('keeps tokens out of plain files, views, logs and tool answers', async () => {
    await setUp();
    await connect('agent-1');
    const sent = mock.to(RESOURCE_PATH).at(-1)?.headers.authorization?.replace('Bearer ', '') ?? '';
    expect(sent).toMatch(/^access-/);
    const echoed = await service.toolSource.call('agent-1', 'remote__Tracker__whoami', {});
    expect(echoed.content[0].text).toBe('you sent [hidden]');
    const seen = [JSON.stringify(await service.list('agent-1')), JSON.stringify(logs), JSON.stringify(service.toolSource.list('agent-1')), ...filesUnder(folder).map((file) => fs.readFileSync(file, 'utf8'))].join('\n');
    expect(seen).not.toMatch(/access-|refresh-/);
    // POSIX modes only; Windows protects the profile folder instead.
    if (process.platform !== 'win32') for (const file of filesUnder(folder)) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('a call still open when the server changes', () => {
  const TOOL = 'remote__Tracker__list_unread';
  const STOPPED = 'the call was stopped';
  const bearers = (server: MockService): string[] => server.requests.flatMap(({ headers }) => headers.authorization?.replace('Bearer ', '') ?? []);

  /** As if a request ran on after it was told to stop: only the check on who gets a token is left. */
  function ignoreAborts(): void {
    const real = createRemoteHttp({ allowLoopbackHttp: true });
    http = ({ signal: _signal, ...request }) => real(request);
  }

  /** Signs in, then holds one tool call open at the server. */
  async function openCall() {
    const { id } = await connect('agent-1');
    const held: Array<() => void> = [];
    mock.state.held = held;
    const result = service.toolSource.call('agent-1', TOOL, {});
    await vi.waitFor(() => expect(held).toHaveLength(1));
    return { id, result, refuse: held[0] };
  }

  it.each(['stopped', 'left running'])('never gives a new server’s token to the old one (old call %s)', async (how) => {
    await setUp();
    if (how === 'left running') ignoreAborts();
    const old = mock;
    const { id, result, refuse } = await openCall();

    // The person moves the entry to another server and signs in there.
    const next = await startMockService();
    servicesOpen.push(next);
    await service.save('agent-1', id, input({ url: next.url }));
    if (how === 'stopped') expect((await result).content[0].text).toContain(STOPPED);
    browse = (url) => next.browse(url);
    expect(await service.signIn('agent-1', id)).toMatchObject({ status: 'connected', url: next.url });
    const before = old.rpc('tools/call').length;

    // Only now does the old server answer the open call, with 401.
    refuse();
    expect(await result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(STOPPED) }] });
    expect(old.rpc('tools/call')).toHaveLength(before);
    const issued = new Set(bearers(next));
    expect(issued.size).toBeGreaterThan(0);
    expect(bearers(old).filter((token) => issued.has(token))).toEqual([]);
    expect((await service.list('agent-1'))[0]).toMatchObject({ status: 'connected', url: next.url });
    expect((await service.list('agent-1'))[0].problem).toBeUndefined();
    expect((await service.toolSource.call('agent-1', TOOL, {})).isError).toBeUndefined();
  });

  it('does not let an old sign-in’s refusal end a newer one at the same address', async () => {
    await setUp();
    ignoreAborts();
    const { id, result, refuse } = await openCall();
    expect((await service.signIn('agent-1', id)).status).toBe('connected');
    refuse();
    expect((await result).content[0].text).toContain(STOPPED);
    // The call was not sent again with the new sign-in, and nothing was renewed for it.
    expect(mock.rpc('tools/call')).toHaveLength(1);
    expect(mock.to('/oauth/token').map(({ form }) => form.get('grant_type'))).toEqual(['authorization_code', 'authorization_code']);
    expect((await service.list('agent-1'))[0].status).toBe('connected');
  });

  it.each([
    ['disconnected', (id: string) => service.disconnect('agent-1', id)],
    ['removed', (id: string) => service.remove('agent-1', id)],
    ['limited to read-only tools', (id: string) => service.save('agent-1', id, input({ toolAccess: 'read' }))],
  ] as const)('stops it at once when the server is %s', async (_what, change) => {
    await setUp();
    const { id, result } = await openCall();
    await change(id);
    // The server never answers: only the stop can end it.
    expect(await result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(STOPPED) }] });
    expect(mock.rpc('tools/call')).toHaveLength(1);
  });
});

describe('two agents on one computer', () => {
  it('keep separate sign-ins, tools and entries', async () => {
    await setUp();
    const one = await connect('agent-1');
    const two = await connect('agent-2', { name: 'Chat' });
    expect(filesUnder(path.join(folder, 'sign-ins'))).toHaveLength(2);
    expect(names('agent-1')).toEqual(['remote__Tracker__list_unread', 'remote__Tracker__send', 'remote__Tracker__whoami']);
    expect(names('agent-2')).toEqual(['remote__Chat__list_unread', 'remote__Chat__send', 'remote__Chat__whoami']);

    const before = mock.rpc('tools/call').length;
    expect((await service.toolSource.call('agent-2', 'remote__Tracker__list_unread', {})).isError).toBe(true);
    expect(mock.rpc('tools/call')).toHaveLength(before);
    await expect(service.signIn('agent-2', one.id)).rejects.toMatchObject({ code: 'not_found' });

    await service.toolSource.call('agent-1', 'remote__Tracker__list_unread', {});
    await service.toolSource.call('agent-2', 'remote__Chat__list_unread', {});
    const [first, second] = mock.rpc('tools/call').slice(-2).map((request) => request.headers.authorization);
    expect(first).not.toBe(second);

    await service.forgetAgent('agent-1');
    expect(await service.list('agent-1')).toEqual([]);
    expect((await service.list('agent-2'))[0]).toMatchObject({ id: two.id, status: 'connected' });
  });

  it('refuses a sign-in file copied from one agent to another', async () => {
    await setUp();
    await connect('agent-1');
    await connect('agent-2');
    const [a, b] = filesUnder(path.join(folder, 'sign-ins'));
    fs.copyFileSync(a, b); fs.copyFileSync(b, a);
    const results = await Promise.all(['agent-1', 'agent-2'].map((agent) => service.toolSource.call(agent, 'remote__Tracker__list_unread', {})));
    expect(results.filter((result) => result.isError)).toHaveLength(1);
  });

  it('writes only inside its own folder', async () => {
    const home = path.join(folder, 'home');
    fs.mkdirSync(home);
    vi.stubEnv('HOME', home);
    await setUp();
    await connect('agent-1');
    expect(fs.readdirSync(home)).toEqual([]);
    expect(fs.readdirSync(folder).sort()).toEqual(['home', 'servers.json', 'sign-ins']);
    vi.unstubAllEnvs();
  });
});

describe('tools', () => {
  it('offers every tool, or only read-only ones when the person says so', async () => {
    await setUp();
    const { id } = await connect('agent-1');
    expect(names('agent-1')).toContain('remote__Tracker__send');
    expect(await service.save('agent-1', id, input({ toolAccess: 'read' }))).toMatchObject({ status: 'connected', toolCount: 3, allowedToolCount: 2 });
    expect(names('agent-1')).not.toContain('remote__Tracker__send');
    expect((await service.toolSource.call('agent-1', 'remote__Tracker__send', {})).isError).toBe(true);
    expect(mock.rpc('tools/call')).toHaveLength(0);
    await service.save('agent-1', id, input({ toolAccess: 'all' }));
    expect(names('agent-1')).toContain('remote__Tracker__send');
  });

  it('has the saved tools at once after a restart', async () => {
    await setUp();
    await connect('agent-1');
    service.stop();
    service = newService();
    expect(await service.list('agent-1')).toHaveLength(1);
    expect(names('agent-1')).toContain('remote__Tracker__list_unread');
    expect((await service.toolSource.call('agent-1', 'remote__Tracker__list_unread', {})).isError).toBeUndefined();
  });
});

describe('checking for new activity', () => {
  /** Runs the next planned check to its end. Only timers are faked: the requests are real. */
  async function nextCheck(advanceMs: number): Promise<void> {
    const before = (await service.list('agent-1'))[0];
    clock += 1;
    await vi.advanceTimersByTimeAsync(advanceMs);
    await vi.waitFor(async () => {
      const [now] = await service.list('agent-1');
      expect(now.lastCheckedAt !== before.lastCheckedAt || now.problem !== before.problem).toBe(true);
    }, { interval: 5 });
    // Lets the finished check plan the next one.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  const IDLE = 10 * 60_000;
  const BURST = 30_000;

  async function watching(checkAt: RemoteMcpWake['check'] | ((base: string) => RemoteMcpWake['check']), options: MockServiceOptions = {}): Promise<string> {
    await setUp(options);
    const check = typeof checkAt === 'function' ? checkAt(mock.base) : checkAt;
    const { id } = await connect('agent-1');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: false });
    await service.save('agent-1', id, input({ wake: wake(check) }));
    await nextCheck(0);
    return id;
  }

  it('is off until it is turned on', async () => {
    await setUp();
    expect((await connect('agent-1')).wake.enabled).toBe(false);
    expect(mock.rpc('tools/call')).toHaveLength(0);
    expect(mock.to('/api/unread')).toHaveLength(0);
  });

  it.each([true, false])('tells the agent once about a changed tool answer (structured: %s)', async (structured) => {
    await watching({ mode: 'tool', tool: 'list_unread', args: { limit: 5 }, field: 'unreadCount' });
    mock.state.structured = structured;
    expect(wakes).toEqual([]);
    mock.state.unread = { unreadCount: 3, latest: 'm3' };
    await nextCheck(IDLE);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].agentId).toBe('agent-1');
    expect(wakes[0].message.text).toContain('"value":3');
    await nextCheck(BURST);
    await nextCheck(BURST * 2);
    expect(wakes).toHaveLength(1);
    expect(mock.rpc('tools/call')[0].json?.params).toMatchObject({ name: 'list_unread', arguments: { limit: 5 } });
  });

  it('does not wake when a watched number goes down', async () => {
    await watching({ mode: 'tool', tool: 'list_unread', args: {}, field: 'unreadCount' });
    mock.state.unread = { unreadCount: 0 };
    await nextCheck(IDLE);
    expect(wakes).toEqual([]);
    mock.state.unread = { unreadCount: 1 };
    await nextCheck(IDLE);
    expect(wakes).toHaveLength(1);
  });

  it.each([{}, { modern: true }])('follows events from its cursor when the service has them (%j)', async (era) => {
    await watching({ mode: 'tool', tool: '', args: {}, field: '' }, { events: true, ...era });
    expect(mock.rpc('events/poll')[0].json?.params).toMatchObject({ name: 'message.received', cursor: null });
    expect(mock.rpc('events/poll')[0].headers['mcp-name']).toBe('message.received');
    mock.state.events.push({ eventId: 'e1', name: 'message.received', timestamp: '2026-12-31T00:00:00Z', data: { subject: 'Hi' } });
    await nextCheck(IDLE);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].message.text).toContain('"subject":"Hi"');
    await nextCheck(BURST);
    expect(mock.rpc('events/poll').at(-1)?.json?.params).toMatchObject({ cursor: '1' });
    expect(wakes).toHaveLength(1);
  });

  it('sends the agent’s own sign-in to the address to check and watches one field', async () => {
    await watching((base) => ({ mode: 'endpoint', url: `${base}/api/unread`, method: 'GET', field: 'data.latestId' }));
    const [request] = mock.to('/api/unread');
    expect(request.headers.authorization).toMatch(/^Bearer access-/);
    expect(request.headers.origin).toBeUndefined();
    mock.state.endpoint.body = JSON.stringify({ unreadCount: 9, data: { latestId: 'a' } });
    await nextCheck(IDLE);
    expect(wakes).toEqual([]);
    mock.state.endpoint.body = JSON.stringify({ unreadCount: 9, data: { latestId: 'b' } });
    await nextCheck(IDLE);
    expect(wakes).toHaveLength(1);
  });

  it.each(['POST', 'HEAD'] as const)('can check with %s', async (method) => {
    await watching((base) => ({ mode: 'endpoint', url: `${base}/api/unread`, method, field: '' }));
    if (method === 'HEAD') {
      expect((await service.list('agent-1'))[0].problem).toContain('Use GET instead');
      mock.state.endpoint.headers = { ETag: '"1"' };
      await nextCheck(IDLE);
      mock.state.endpoint.headers = { ETag: '"2"' };
    } else mock.state.endpoint.body = '{"unreadCount":2}';
    await nextCheck(IDLE);
    expect(wakes).toHaveLength(1);
    expect(mock.to('/api/unread')[0].method).toBe(method);
  });

  it('does not follow a redirect with the sign-in', async () => {
    const other = await startMockService();
    servicesOpen.push(other);
    await watching((base) => ({ mode: 'endpoint', url: `${base}/api/unread`, method: 'GET', field: '' }));
    mock.state.endpoint = { status: 302, body: '', headers: { Location: `${other.base}/api/unread` } };
    await nextCheck(IDLE);
    expect((await service.list('agent-1'))[0].problem).toContain('sent Clubhouse to another address');
    expect(other.requests).toEqual([]);
    expect(wakes).toEqual([]);
  });

  it('refuses an answer over 256 KiB', async () => {
    await watching((base) => ({ mode: 'endpoint', url: `${base}/api/unread`, method: 'GET', field: '' }));
    mock.state.endpoint.body = 'x'.repeat(256 * 1024 + 1);
    await nextCheck(IDLE);
    expect((await service.list('agent-1'))[0].problem).toBe('The answer was too large.');
  });

  it('sends nothing to another site even if the saved settings name one', async () => {
    const other = await startMockService();
    servicesOpen.push(other);
    await setUp();
    const { id } = await connect('agent-1');
    await expect(service.save('agent-1', id, input({ wake: wake({ mode: 'endpoint', url: `${other.base}/api/unread`, method: 'GET', field: '' }) }))).rejects.toThrow('same site');
    // The same address written straight into the file, past the settings check.
    service.stop();
    const file = path.join(folder, 'servers.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.servers[0].wake = wake({ mode: 'endpoint', url: `${other.base}/api/unread`, method: 'GET', field: '' });
    fs.writeFileSync(file, JSON.stringify(saved));
    service = newService();
    await service.start();
    await vi.waitFor(async () => expect((await service.list('agent-1'))[0].problem).toContain('isn’t on the server’s own site'));
    expect(other.requests).toEqual([]);
  });

  it('finds the activity again when the agent could not take it yet', async () => {
    await watching({ mode: 'tool', tool: 'list_unread', args: {}, field: 'unreadCount' });
    mock.state.unread = { unreadCount: 2 };
    wakeOutcome = 'held';
    await vi.advanceTimersByTimeAsync(IDLE);
    await vi.waitFor(() => expect(wakes).toHaveLength(1), { interval: 5 });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    wakeOutcome = 'delivered';
    await nextCheck(BURST);
    expect(wakes).toHaveLength(2);
    await nextCheck(BURST);
    expect(wakes).toHaveLength(2);
  });

  it('hides a token the service puts in its own activity', async () => {
    await watching({ mode: 'tool', tool: 'whoami', args: {}, field: '' });
    mock.state.expireAccess();
    await nextCheck(IDLE);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].message.text).toContain('[hidden]');
    expect(wakes[0].message.text).not.toMatch(/access-/);
  });

  it('stops at once when turned off, signed out or removed', async () => {
    const id = await watching({ mode: 'tool', tool: 'list_unread', args: {}, field: '' });
    const checks = () => mock.rpc('tools/call').length;
    await service.save('agent-1', id, input());
    const before = checks();
    await vi.advanceTimersByTimeAsync(IDLE * 3);
    expect(checks()).toBe(before);
    await service.remove('agent-1', id);
    await vi.advanceTimersByTimeAsync(IDLE * 3);
    expect(checks()).toBe(before);
  });

  /** Checks with `list_unread`; the tests' own calls are to other tools unless they say so. */
  const polls = (): number => mock.rpc('tools/call').filter((request) => (request.json?.params as { name?: string }).name === 'list_unread').length;
  const send = async (): Promise<void> => { expect((await service.toolSource.call('agent-1', 'remote__Tracker__send', {})).isError).toBeUndefined(); };

  it('checks at the busy interval after the agent calls a tool, then eases back', async () => {
    await watching({ mode: 'tool', tool: 'list_unread', args: {}, field: 'unreadCount' });
    await send();
    // The checks themselves call no tool through the agent's side, so nothing bumps them again.
    for (const gap of [BURST, 45_000, 67_500, 101_250, 151_875, 227_813, 341_720, 512_580, IDLE, IDLE]) {
      const before = polls();
      // A second short: waiting for a check moves the faked time on a few milliseconds.
      await vi.advanceTimersByTimeAsync(gap - 1000);
      await realDelay(20);
      expect(polls(), `before ${gap}`).toBe(before);
      await nextCheck(1000);
      expect(polls(), `at ${gap}`).toBe(before + 1);
    }
  });

  it.each([
    ['the tool the checks call', true, 'remote__Tracker__list_unread'],
    ['a tool of a server that is not checked', false, 'remote__Tracker__send'],
  ])('keeps its pace after a call to %s', async (_what, enabled, tool) => {
    const id = await watching({ mode: 'tool', tool: 'list_unread', args: {}, field: 'unreadCount' });
    if (!enabled) await service.save('agent-1', id, input());
    expect((await service.toolSource.call('agent-1', tool, {})).isError).toBeUndefined();
    const before = polls();
    await vi.advanceTimersByTimeAsync(IDLE - 1000);
    await realDelay(100);
    expect(polls()).toBe(before);
  });

  it('checks nothing after a call that a disconnect stopped', async () => {
    const id = await watching({ mode: 'tool', tool: 'list_unread', args: {}, field: 'unreadCount' });
    const held: Array<() => void> = [];
    mock.state.held = held;
    const open = service.toolSource.call('agent-1', 'remote__Tracker__send', {});
    await vi.waitFor(() => expect(held).toHaveLength(1), { interval: 5 });
    await service.disconnect('agent-1', id);
    expect((await open).isError).toBe(true);
    const before = polls();
    await vi.advanceTimersByTimeAsync(IDLE * 3);
    await realDelay(100);
    expect(polls()).toBe(before);
  });
});
