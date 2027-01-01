/**
 * Our own desktop controller, `annex-client`, against the real Annex server. The
 * server runs in its own process through the harness, because each side has its own
 * identity. Real pairing over TLS (by the pairing link, and by discovery with the
 * certificate checked first), the satellite's pinned certificate, mTLS, WebSocket,
 * retries and message handling; no Electron,
 * no renderer, and fixture stores on the server. Off the host: both sides use temp
 * folders. Slow, so it runs when asked: `npm run harness:annex-client`.
 */
import { type ChildProcess, spawn } from 'child_process';
import http from 'http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const C = vi.hoisted(() => {
  const nodeFs = require('fs') as typeof import('fs'); const nodeOs = require('os') as typeof import('os'); const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'annex-controller-'));
  return { dir, found: null as null | ((service: unknown) => void), events: [] as Array<{ channel: string; payload: any }> };
});

vi.mock('electron', () => ({
  app: { getPath: () => C.dir, isPackaged: false, getVersion: () => '0.0.0-harness', getName: () => 'annex-controller', on: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: () => {}, on: () => {} },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
  shell: {},
  dialog: {},
  Notification: class {},
}));
vi.mock('bonjour-service', () => ({
  default: class {
    find(_options: unknown, callback: (service: unknown) => void) {
      C.found = callback;
      return { stop() {}, on() {}, update() {} };
    }
    publish() { return { stop() {} }; }
    destroy() {}
  },
}));
vi.mock('../../src/main/services/log-service', () => ({ appLog: () => {} }));
vi.mock('../../src/main/util/ipc-broadcast', () => ({
  onWindowBroadcast: () => () => {},
  broadcastToAllWindows: (channel: string, payload: unknown) => { C.events.push({ channel, payload }); },
}));

import * as annexClient from '../../src/main/services/annex-client';

const describeWhenAsked = process.env.CLUBHOUSE_ANNEX_CLIENT_HARNESS === '1' ? describe : describe.skip;

describeWhenAsked('annex-client against the real Annex server', () => {
  let server: ChildProcess;
  let info: { port: number; pairingPort: number; pin: string; pairingUrl: string; controlPort: number };
  let fingerprint = '';

  const control = (path: string, body: object = {}) => new Promise<any>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: info.controlPort, path, method: 'POST' }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve(JSON.parse(text)));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });

  const satelliteEvents = () => C.events.filter((e) => e.channel.includes('satellite-event') || e.payload?.satelliteId).map((e) => e.payload);
  const eventsSince = (mark: number) => satelliteEvents().slice(mark).map((e: any) => ({ type: e.type, payload: e.payload }));
  const sat = () => annexClient.getSatellite(fingerprint)!;
  const until = (check: () => boolean, timeout = 20_000) => vi.waitFor(() => { if (!check()) throw new Error('not yet'); }, { timeout, interval: 50 });
  const untilAsync = (check: () => Promise<boolean>, timeout = 20_000) => vi.waitFor(async () => { if (!(await check())) throw new Error('not yet'); }, { timeout, interval: 50 });
  const connected = () => until(() => sat()?.state === 'connected');
  const reconnectNow = async () => {
    annexClient.disconnect(fingerprint);
    await until(() => sat().state === 'disconnected');
    const mark = satelliteEvents().length;
    annexClient.connect(fingerprint);
    await connected();
    return mark;
  };

  beforeAll(async () => {
    server = spawn('npx', ['vitest', 'run', '--project', 'integration', 'test/annex-v2/annex-harness.test.ts', '-t', 'serves until told to stop', '--disableConsoleIntercept'], {
      env: { ...process.env, CLUBHOUSE_ANNEX_HARNESS: '1', CLUBHOUSE_ANNEX_CLIENT_HARNESS: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    info = await new Promise((resolve, reject) => {
      let out = '';
      server.stdout!.on('data', (chunk) => {
        out += chunk;
        const match = out.match(/ANNEX_HARNESS (\{.*\})/);
        if (match) resolve(JSON.parse(match[1]));
      });
      server.on('exit', (code) => reject(new Error(`harness exited ${code}`)));
    });

    annexClient.startClient();
    // The pairing link names the satellite's identity and certificate, as its QR code does.
    expect(info.pairingUrl).toMatch(/^clubhousego:\/\/pair\?/);
    fingerprint = new URL(info.pairingUrl).searchParams.get('id')!.toLowerCase();
    const paired = await annexClient.pairWithLink(info.pairingUrl);
    expect(paired).toMatchObject({ success: true });
    await connected();
  }, 120_000);

  afterAll(async () => {
    annexClient.stopClient();
    await control('/stop').catch(() => {});
    server?.kill();
  });

  it('first connection: a snapshot, taken as the satellite state', async () => {
    await until(() => !!sat().snapshot);
    expect(sat().snapshot!.projects).toHaveLength(2);
    expect(sat().state).toBe('connected');
  }, 30_000); // annex-client over mTLS WebSocket to the real Annex server in a harness child process: waits up to 20s for the first snapshot

  it('events during a first build arrive after its snapshot, in order, with no-seq frames held too', async () => {
    await control('/fault', { fault: 'hang' });
    const mark = await reconnectNow();
    await control('/chat-event');
    await control('/theme');
    await control('/chat-event');
    // The build's read is still hung on the host, so nothing held can have gone out yet.
    await untilAsync(async () => (await control('/state')).readsRunning === 1);
    expect(eventsSince(mark)).toEqual([]);
    expect(sat().state).toBe('connected');

    await control('/fault', { fault: 'none' });
    await until(() => eventsSince(mark).length >= 4);

    expect(eventsSince(mark).map((e) => e.type)).toEqual(['snapshot', 'chat:event', 'theme:changed', 'chat:event']);
  }, 60_000); // annex-client over mTLS WebSocket to the real Annex server in a harness child process: a hung build, a real reconnect and held events, each wait up to 20s

  it('a failed build: connected, the error reaches the renderer channel, old state kept, then recovery', async () => {
    const before = sat().snapshot;
    await control('/fault', { fault: 'fail' });
    const mark = await reconnectNow();
    await until(() => eventsSince(mark).length > 0);

    expect(eventsSince(mark)[0]).toEqual({ type: 'error', payload: { message: 'snapshot_failed' } });
    expect(sat().state).toBe('connected');
    expect(sat().snapshot).toEqual(before);

    await control('/fault', { fault: 'none' });
    await until(() => eventsSince(mark).some((e) => e.type === 'snapshot'), 70_000);
    expect(sat().lastError).toBeFalsy();
  }, 120_000); // annex-client over mTLS WebSocket to the real Annex server in a harness child process: a failed build over a real reconnect, then up to 70s for the recovered snapshot

  it('a snapshot too large to send: never sent, state kept, connected, and recovers on a change', async () => {
    const { reads: readsBefore } = await control('/state');
    await control('/fault', { fault: 'oversize' });
    await control('/refresh');
    // The refresh's build has read its sources. Whether it has finished or is still joined by the reconnect, an oversize snapshot is never sent.
    await untilAsync(async () => { const state = await control('/state'); return state.reads > readsBefore && state.readsRunning === 0; });
    const before = sat().snapshot;
    const mark = await reconnectNow();
    await until(() => eventsSince(mark).length > 0, 30_000);

    expect(eventsSince(mark).map((e) => e.type)).toEqual(['error']);
    expect(sat().snapshot).toEqual(before);
    expect(sat().state).toBe('connected');

    await control('/fault', { fault: 'none' });
    await control('/refresh');
    await until(() => eventsSince(mark).some((e) => e.type === 'snapshot'), 45_000);
  }, 120_000); // annex-client over mTLS WebSocket to the real Annex server in a harness child process: an oversize snapshot over a real reconnect (up to 30s), then up to 45s for the recovered snapshot

  it('a cold start on a failed build: connected with no snapshot, then recovers', async () => {
    annexClient.forgetSatellite(fingerprint);
    await control('/fault', { fault: 'fail' });
    const mark = satelliteEvents().length;
    // Paired again through discovery: the certificate is read first, then the PIN goes to it.
    await until(() => C.found !== null);
    C.found!({ host: '127.0.0.1', port: info.port, addresses: ['127.0.0.1'], referer: { address: '127.0.0.1' }, txt: { pairingPort: String(info.pairingPort) } });
    await until(() => annexClient.getDiscoveredServices().some((s) => s.fingerprint === fingerprint));
    const probed = await annexClient.probeService(fingerprint);
    expect(probed).toMatchObject({ success: true });
    expect(new URL(info.pairingUrl).searchParams.get('cert')).toBe(probed.certFingerprint!.replace(/:/g, '').toLowerCase());
    const { pin } = await control('/state');
    expect(await annexClient.pairWithService(fingerprint, pin)).toMatchObject({ success: true });
    await connected();
    await until(() => eventsSince(mark).length > 0);

    expect(eventsSince(mark)[0].type).toBe('error');
    expect(sat().snapshot).toBeNull();
    expect(sat().state).toBe('connected');

    await control('/fault', { fault: 'none' });
    await until(() => !!sat().snapshot, 70_000);
  }, 120_000); // annex-client over mTLS WebSocket to the real Annex server in a harness child process: re-pairs through discovery, cert probe and PIN, then up to 70s for the snapshot after a failed cold build

  it('a reconnect: a new snapshot is taken, and its seq continues', async () => {
    await control('/chat-event');
    const seqBefore = sat().snapshot!.lastSeq;
    const mark = await reconnectNow();
    await until(() => eventsSince(mark).some((e) => e.type === 'snapshot'));
    expect(sat().snapshot!.lastSeq).toBeGreaterThanOrEqual(seqBefore);
  }, 60_000); // annex-client over mTLS WebSocket to the real Annex server in a harness child process: a real disconnect and reconnect, each state wait up to 20s, then the new snapshot

  it('a reconnect after the satellite restarts its seq takes the new snapshot', async () => {
    await control('/chat-event');
    await control('/fixture', { projects: 3 });
    await control('/reset-seq');
    const mark = await reconnectNow();
    await until(() => eventsSince(mark).some((e) => e.type === 'snapshot'));
    expect(sat().snapshot!.projects).toHaveLength(3);
  }, 60_000); // annex-client over mTLS WebSocket to the real Annex server in a harness child process: fixture change, seq reset and a real reconnect, each state wait up to 20s, then the new snapshot
});
