import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
vi.mock('electron', () => ({ app: {}, BrowserWindow: vi.fn(), ipcMain: {}, session: {}, webContents: {} }));
import { AGENT_ARTIFACT_GUARD, AgentArtifactManifest, agentArtifactCsp, authorizeAgentArtifact, waitForAgentArtifactTermination, type ArtifactAuthorization } from './agent-artifact-sandbox';
import { artifactJson, artifactOperation, artifactKey } from './agent-artifact/validation';
import type { IpcMainInvokeEvent, WebContents } from 'electron';

const binding = { hostId: 'host', pairingIncarnation: 'pair', projectId: 'project', agentId: 'agent', artifactId: 'artifact', immutableVersion: '1', clearGeneration: 0 };
const entries = () => [{ name: 'index.html', bytes: Buffer.from('<script src="app.js"></script>') }, { name: 'app.js', bytes: Buffer.from('window.loaded=true') }, { name: 'data.json', bytes: Buffer.from('{"ok":true}') }];

describe('agent artifact sealed opaque profile', () => {
  it('serves only copied admitted bytes under a fresh authority for every binding/version', async () => {
    const input = entries(), manifest = new AgentArtifactManifest(binding, input);
    input[1].bytes.fill(0);
    expect(await manifest.response(new Request(manifest.origin + '/app.js'), false).text()).toBe('window.loaded=true');
    for (const immutableVersion of ['1', '2']) {
      const other = new AgentArtifactManifest({ ...binding, immutableVersion }, entries());
      expect(other.origin).not.toBe(manifest.origin);
      expect(manifest.response(new Request(other.origin + '/data.json'), true).status).toBe(403);
    }
    for (const path of ['/other.js', '/app.js?x=1', '/%61pp.js', '/App.js']) expect(manifest.response(new Request(manifest.origin + path), false).status).toBe(403);
    expect(manifest.response(new Request(manifest.origin + '/app.js', { method: 'POST' }), true).status).toBe(403);
    for (const name of ['Cookie', 'Authorization']) expect(manifest.response(new Request(manifest.origin + '/app.js', { headers: { [name]: 'secret' } }), true).status).toBe(403);
  });
  it('bounds and rejects path aliases, executable MIME fallbacks, collisions and oversized manifests', () => {
    for (const name of ['../app.js', 'folder//app.js', '%2fapp.js', 'app.js.', 'app.svg', 'other.html', 'a:b.js', 'a\\b.js']) expect(() => new AgentArtifactManifest(binding, [...entries(), { name, bytes: Buffer.from('x') }])).toThrow();
    expect(() => new AgentArtifactManifest(binding, [...entries(), { name: 'APP.js', bytes: Buffer.from('x') }])).toThrow();
    expect(() => new AgentArtifactManifest(binding, Array.from({ length: 501 }, (_, i) => ({ name: `${i}.js`, bytes: Buffer.from('x') })))).toThrow();
    expect(() => new AgentArtifactManifest(binding, [{ name: 'index.html', bytes: Buffer.alloc(32 * 1024 * 1024 + 1) }])).toThrow();
  });
  it.each([false, true])('uses exact credentialless headers and first-token hash guard (remote=%s)', async (remote) => {
    const manifest = new AgentArtifactManifest(binding, entries());
    const response = manifest.response(new Request(manifest.origin + '/index.html'), remote);
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toBe(agentArtifactCsp(remote));
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toMatch(/allow-same-origin|unsafe-inline|unsafe-eval/);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(response.headers.get('access-control-allow-origin')).toBe('null');
    expect(response.headers.has('access-control-allow-credentials')).toBe(false);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await response.text()).startsWith('<!doctype html><script>' + AGENT_ARTIFACT_GUARD + '</script>')).toBe(true);
  });
});

describe('agent artifact native document authorization', () => {
  const make = () => {
    const frame = { parent: null, url: 'https://view.agent-artifact.invalid/index.html' };
    const guest = { mainFrame: frame, isDestroyed: () => false };
    const authorization = { guest, frame, url: frame.url, documentGeneration: 'host-generation', live: true } as unknown as ArtifactAuthorization;
    const event = { sender: guest, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    return { authorization, event };
  };
  it('accepts exactly the mounted native main frame and current generation', () => {
    const { authorization, event } = make();
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(true);
    for (const generation of ['old', null, { documentGeneration: 'host-generation' }]) expect(authorizeAgentArtifact(authorization, event, generation)).toBe(false);
    expect(authorizeAgentArtifact({ ...authorization, live: false }, event, 'host-generation')).toBe(false);
  });
  it('rejects a registered subframe even if a stale binding accidentally points at that frame', () => {
    const { authorization, event } = make();
    const subframe = { parent: authorization.frame, url: authorization.url } as ArtifactAuthorization['frame'];
    // Sender and senderFrame match this binding: only the current native main-frame check can refuse it.
    expect(authorizeAgentArtifact({ ...authorization, frame: subframe }, { ...event, senderFrame: subframe }, 'host-generation')).toBe(false);
    // Exercise the parent check independently, even with a falsely rebound mainFrame property.
    Object.defineProperty(authorization.guest, 'mainFrame', { value: subframe });
    expect(authorizeAgentArtifact({ ...authorization, frame: subframe }, { ...event, senderFrame: subframe }, 'host-generation')).toBe(false);
  });
  it('rejects previously accepted events after revocation, guest destruction, URL replacement or native detachment', () => {
    const { authorization, event } = make();
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(true);
    authorization.live = false;
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
    authorization.live = true;
    Object.defineProperty(authorization.guest, 'isDestroyed', { value: () => true, configurable: true });
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
    Object.defineProperty(authorization.guest, 'isDestroyed', { value: () => false });
    Object.defineProperty(authorization.frame, 'url', { value: 'https://replaced.agent-artifact.invalid/index.html', configurable: true });
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
    Object.defineProperty(authorization.frame, 'url', { get: () => { throw new Error('Detached native frame'); } });
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
  });
  it('rejects spoofed WebContents, same-URL subframes, replaced frames and detached guests', () => {
    const { authorization, event } = make();
    expect(authorizeAgentArtifact(authorization, { ...event, sender: {} as IpcMainInvokeEvent['sender'] }, 'host-generation')).toBe(false);
    expect(authorizeAgentArtifact(authorization, { ...event, senderFrame: { ...authorization.frame, parent: authorization.frame } as IpcMainInvokeEvent['senderFrame'] }, 'host-generation')).toBe(false);
    expect(authorizeAgentArtifact(authorization, { ...event, senderFrame: null }, 'host-generation')).toBe(false);
    Object.defineProperty(authorization.guest, 'mainFrame', { value: {} });
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
  });
});

describe('closed bounded data operations', () => {
  it('accepts the five operations and rejects target IDs/generic actions', () => {
    for (const value of [{ op: 'get', key: 'x' }, { op: 'set', key: 'x', value: [1, null, true] }, { op: 'delete', key: 'x' }, { op: 'list', prefix: '' }, { op: 'subscribe' }, { op: 'unsubscribe' }]) expect(() => artifactOperation(value)).not.toThrow();
    for (const value of [{ op: 'get', key: 'x', artifactId: 'other' }, { op: 'send-chat' }, { op: 'consent' }, { op: 'set', key: 'x' }, { op: 'list' }]) expect(() => artifactOperation(value)).toThrow();
  });
  it('rejects multibyte key overflow, accessors, prototype keys, depth, cycles, nodes and non-JSON values', () => {
    for (const key of ['__proto__', 'constructor', 'prototype', 'é'.repeat(129), '']) expect(() => artifactKey(key)).toThrow();
    const cyclic: unknown[] = []; cyclic.push(cyclic);
    let deep: unknown = null; for (let i = 0; i < 34; i++) deep = [deep];
    const getter = vi.fn();
    for (const value of [Infinity, undefined, () => {}, new Date(), new Uint8Array(1), cyclic, deep, Array(16385).fill(1), Array(1000000), 'x'.repeat(262145), Object.defineProperty({}, 'value', { get: getter, enumerable: true }), JSON.parse('{"nested":{"__proto__":1}}')]) expect(() => artifactJson(value)).toThrow();
    expect(getter).not.toHaveBeenCalled();
  });
});


describe('agent artifact native termination fence', () => {
  it.each(['initial', 'final'])('normalizes a raw native exception from the %s destruction check', async (stage) => {
    const isDestroyed = vi.fn().mockImplementation(() => { throw new Error('Raw native destruction failure'); });
    if (stage === 'final') isDestroyed.mockReturnValueOnce(false);
    const child = Object.assign(new EventEmitter(), { isDestroyed });
    const refused = expect(waitForAgentArtifactTermination(child as unknown as WebContents)).rejects.toThrow('agent-artifact:termination');
    if (stage === 'final') child.emit('destroyed');
    await refused;
  });

  it('awaits asynchronous destroyed completion before allowing the caller to continue', async () => {
    let destroyed = false;
    const child = Object.assign(new EventEmitter(), { isDestroyed: () => destroyed });
    const completed = vi.fn();
    const waiting = waitForAgentArtifactTermination(child as unknown as WebContents).then(completed);
    expect(child.listenerCount('destroyed')).toBe(1);
    expect(completed).not.toHaveBeenCalled();
    queueMicrotask(() => { destroyed = true; child.emit('destroyed'); });
    await waiting;
    expect(completed).toHaveBeenCalledOnce();
    expect(child.listenerCount('destroyed')).toBe(0);
  });
  it('rejects a genuinely stuck guest on the bounded deadline and removes its listener', async () => {
    const child = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const expired = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(expired.signal);
    const continued = vi.fn();
    try {
      const waiting = waitForAgentArtifactTermination(child as unknown as WebContents).then(continued);
      const refused = expect(waiting).rejects.toThrow('agent-artifact:termination');
      expect(timeout).toHaveBeenCalledWith(5000);
      expired.abort();
      await refused;
      expect(child.isDestroyed()).toBe(false);
      expect(continued).not.toHaveBeenCalled();
      expect(child.listenerCount('destroyed')).toBe(0);
    } finally { timeout.mockRestore(); }
  });
  it('rejects a premature destroyed event when native destruction is still incomplete', async () => {
    const child = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const refused = expect(waitForAgentArtifactTermination(child as unknown as WebContents)).rejects.toThrow('agent-artifact:termination');
    child.emit('destroyed');
    await refused;
  });
});
