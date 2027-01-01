import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import contract from '../fixtures/annex-mobile/client-info-v1.json';
import { createInventoryPeer, type InventoryPeer, type InventoryPeerInfo, type WireAnswer } from './reverse-inventory-peer';
import { closeServer, rpcPeer, sentinel, transparentForward, type RpcPeer } from './reverse-parity-fixture';
import { getOrCreateIdentity } from '../../src/main/services/annex-identity';
import { createPinnedTlsClientOptions } from '../../src/main/services/annex-tls';
import { parseAnnexClientHeader } from '../../src/shared/annex-client-info';

const negotiated = vi.hoisted(() => [] as Array<{ remote: unknown; selected: number | null }>);
vi.mock('../../src/shared/annex-snapshot-protocol', async (original) => {
  const actual = await original<typeof import('../../src/shared/annex-snapshot-protocol')>();
  return { ...actual, negotiateSnapshotVersion: (remote: unknown, local = actual.SNAPSHOT_VERSIONS) => {
    const selected = actual.negotiateSnapshotVersion(remote, local);
    negotiated.push({ remote, selected });
    return selected;
  } };
});

/**
 * A is this checkout's real v2 implementation, B is the same checkout advertising
 * a SYNTHETIC [2,3] range. Neither peer is a released desktop/phone binary. This
 * proves shared shape 2 over direct A->B and reverse B->A, not a v3 encoder.
 * The legacy row is a real socket omitting the offer, not an old executable.
 * Client fixture versions/builds below are metadata, never compatibility gates.
 */
describe('#4012 mixed advertised ranges with the representative full-server harness', () => {
  let a: InventoryPeer;
  let b: RpcPeer;
  let bInfo: InventoryPeerInfo;
  let child: ChildProcess;
  let childExit: Promise<number | null>;
  let ipc: net.Server;
  let ipcDir: string;
  let forward: Awaited<ReturnType<typeof transparentForward>>;
  let guard: Awaited<ReturnType<typeof sentinel>>;
  let output = '';
  type Side = 'A' | 'B';
  const target = (who: Side) => who === 'A' ? bInfo : a.info;
  const status = (who: Side): Promise<ReturnType<InventoryPeer['status']>> => who === 'A' ? Promise.resolve(a.status()) : b.call('status');
  const wire = (who: Side, input: Parameters<InventoryPeer['wire']>[0]): Promise<WireAnswer> => who === 'A' ? a.wire(input) : b.call('wire', input);
  const json = (answer: WireAnswer) => JSON.parse(Buffer.from(answer.body, 'base64').toString('utf8'));
  const emit = (who: Side, draft: Parameters<InventoryPeer['emit']>[0]): Promise<number> => who === 'A' ? b.call('emit', draft) : a.emit(draft);
  const driver = (who: Side): Promise<ReturnType<InventoryPeer['driverState']>> => who === 'A' ? b.call('driverState') : Promise.resolve(a.driverState());
  const mobile = async (who: Side, command: Record<string, unknown>, commandId: string) => {
    const state = await wire(who, { method: 'GET', path: '/api/v1/mobile/agents/state' });
    expect(state.status).toBe(200);
    return wire(who, { method: 'POST', path: '/api/v1/mobile/commands', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...command, version: 1, epoch: json(state).epoch, commandId }) });
  };

  beforeAll(async () => {
    a = await createInventoryPeer('A');
    ipcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mixed-version-ipc-'));
    const ipcPath = process.platform === 'win32' ? `\\\\.\\pipe\\mixed-${path.basename(ipcDir)}` : path.join(ipcDir, 'p');
    ipc = net.createServer();
    const connected = new Promise<net.Socket>((resolve) => ipc.once('connection', resolve));
    await new Promise<void>((resolve, reject) => { ipc.once('error', reject); ipc.listen(ipcPath, resolve); });
    child = spawn(process.execPath, [path.resolve('node_modules/vitest/vitest.mjs'), 'run', '--project', 'integration',
      'test/annex-v2/annex-mixed-version-worker.test.ts', '--maxWorkers=1', '--disableConsoleIntercept'], {
      env: { ...process.env, CLUBHOUSE_ANNEX_INVENTORY_PEER: '1', CLUBHOUSE_ANNEX_INVENTORY_IPC: ipcPath }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (data) => { output += data.toString(); });
    child.stderr!.on('data', (data) => { output += data.toString(); });
    childExit = new Promise((resolve) => child.once('exit', resolve));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const socket = await Promise.race([
      connected,
      childExit.then((code): never => { throw new Error(`Mixed peer exited ${code}: ${output}`); }),
      new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error(`Mixed peer startup timed out: ${output}`)), 30_000); }),
    ]).finally(() => clearTimeout(timeout));
    b = rpcPeer(socket, async (method) => { throw new Error(`Unexpected mixed peer request: ${method}`); });
    bInfo = await b.call('info');
    guard = await sentinel();
    forward = await transparentForward(bInfo.port);
    await b.call('configure', { peer: a.info, routePort: guard.port, forwardPort: null });
    await a.configure({ peer: bInfo, routePort: forward.port, forwardPort: forward.port });
    await vi.waitFor(async () => {
      expect(a.status().readiness?.openedHere).toBe(true);
      expect((await status('B')).readiness?.acceptedHere).toBe(true);
      for (const who of ['A', 'B'] as const) {
        expect((await status(who)).snapshot).toMatchObject({ protocolVersion: 2, projects: [expect.objectContaining({ id: target(who).projectId })] });
      }
      // Snapshots can arrive before the separate link exchange that authorizes get_status.
      expect(a.connections().incoming?.link).toBeTruthy();
      expect(await b.call<boolean>('hasIncomingLink')).toBe(true);
    }, { timeout: 15_000, interval: 25 });
  }, 60_000);

  afterAll(async () => {
    if (b) await b.call('stop');
    if (a) await a.close();
    b?.close();
    await forward?.close();
    await guard?.close();
    if (ipc) await closeServer(ipc);
    if (child) expect(await childExit, output).toBe(0);
    if (ipcDir) fs.rmSync(ipcDir, { recursive: true, force: true });
  }, 30_000);

  it('observes explicit [2,2] and synthetic [2,3] offers at opposite real servers, selecting shape 2', async () => {
    expect(negotiated).toContainEqual({ remote: { min: 2, max: 3 }, selected: 2 });
    const remote = await b.call('negotiated');
    expect(remote).toContainEqual({ remote: { min: 2, max: 2 }, selected: 2 });
    expect(a.status().direct).toBe(true);
    expect((await status('B')).direct).toBe(false);
  });

  it.each(['A', 'B'] as const)('%s: a v2 peer with no complete observation witness retains legacy state/read interoperability', async who => {
    // Import after the full-server fixture installs its isolated Electron/store mocks.
    const { parseRemoteAgentState } = await import('../../src/main/services/remote-agent-event-feed');
    // This two-desktop harness intentionally registers its runtime without a launch nonce.
    // A current executable must not advertise complete push coverage for that older-shaped producer.
    const snapshot = (await status(who)).snapshot;
    expect(snapshot?.protocolVersion).toBe(2);
    expect(snapshot).not.toHaveProperty('agentObservation');
    expect(parseRemoteAgentState({ status: 'running' })).toBeNull();
    const answer = who === 'A' ? await a.agentCall({ tool: 'get_status', args: {} }) : await b.call<Awaited<ReturnType<InventoryPeer['agentCall']>>>('agentCall', { tool: 'get_status', args: {} });
    expect(answer.isError).not.toBe(true);
    expect(JSON.parse(answer.content[0].text)).toMatchObject({ running: true, runtime: 'chat' });
  });

  it.each(['A', 'B'] as const)('%s: authenticated REST, mobile command receipts and synthetic permission answers coexist with event delivery', async (who) => {
    const peer = target(who);
    const identity = await wire(who, { method: 'GET', path: '/api/v1/identity' });
    expect(identity.status).toBe(200);
    expect(json(identity)).toMatchObject({ fingerprint: peer.fingerprint });
    expect(parseAnnexClientHeader(identity.headers['x-clubhouse-server'])).toMatchObject({ app: 'clubhouse-desktop', version: '0.0.0-parity' });

    const before = (await driver(who)).sent.length;
    const command = { type: 'chat.send', agentId: peer.agentId, sessionId: peer.sessionId, text: `mixed ${who}`, delivery: 'prompt' };
    const sent = await mobile(who, command, `mixed-send-${who}`);
    expect(sent.status).toBe(200);
    expect(json(sent)).toMatchObject({ status: 'completed', result: { delivery: 'prompt' } });
    expect(json(await mobile(who, command, `mixed-send-${who}`))).toEqual(json(sent));
    expect((await driver(who)).sent).toHaveLength(before + 1);

    const requestId = `mixed-permission-${who}`;
    await emit(who, { type: 'turn_started', data: { trigger: 'system' } });
    const seq = await emit(who, { type: 'permission_request', data: { requestId, title: 'In-memory test request',
      options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow once' }] } });
    await vi.waitFor(async () => {
      expect((await status(who)).events).toEqual(expect.arrayContaining([expect.objectContaining({
        channel: 'annex-client:satellite-event', payload: expect.objectContaining({ satelliteId: peer.fingerprint,
          type: 'chat:event', payload: expect.objectContaining({ event: expect.objectContaining({ seq, type: 'permission_request' }) }) }),
      })]));
    });
    const permission = { type: 'chat.permission', agentId: peer.agentId, sessionId: peer.sessionId, requestId, optionId: 'allow' };
    const answered = await mobile(who, permission, `mixed-approval-${who}`);
    expect(json(answered)).toMatchObject({ status: 'completed', result: { answered: true, requestId } });
    expect(json(await mobile(who, permission, `mixed-approval-${who}`))).toEqual(json(answered));
    expect((await driver(who)).permissions.filter((answer) => answer.requestId === requestId)).toHaveLength(1);
    await emit(who, { type: 'turn_ended', data: { stopReason: 'end_turn' } });
    expect((await status(who)).snapshot?.protocolVersion).toBe(2);
  });

  it.each(['A', 'B'] as const)('%s: member get_status uses the existing authorized tool path', async (who) => {
    const input = { tool: 'get_status', args: {} };
    const answer: Awaited<ReturnType<InventoryPeer['agentCall']>> = who === 'A' ? await a.agentCall(input) : await b.call('agentCall', input);
    expect(answer.isError).not.toBe(true);
    expect(JSON.parse(answer.content[0].text)).toMatchObject({ running: true, runtime: 'chat' });
    expect(guard.accepts()).toBe(0);
  });

  it('accepts an authenticated legacy-shaped /ws with no range and the canonical mobile metadata', async () => {
    const header = contract.headers.find((row) => row.name === 'X-Clubhouse-Client' && row.case === 'valid')!;
    const socket = new WebSocket(`wss://127.0.0.1:${forward.port}/ws`, {
      ...createPinnedTlsClientOptions(getOrCreateIdentity(), { certPem: bInfo.certPem, fingerprint: bInfo.pin }),
      headers: { [header.name]: header.value },
    });
    try {
      const snapshot = await new Promise<{ payload: { protocolVersion: number } }>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Legacy-shaped snapshot timed out')), 10_000);
        socket.on('message', (bytes) => {
          const frame = JSON.parse(bytes.toString());
          if (frame.type === 'snapshot') { clearTimeout(timeout); resolve(frame); }
        });
        socket.once('error', (error) => { clearTimeout(timeout); reject(error); });
        socket.once('close', () => { clearTimeout(timeout); reject(new Error('Legacy-shaped socket closed before snapshot')); });
      });
      expect(snapshot.payload.protocolVersion).toBe(2);
    } finally {
      if (socket.readyState !== WebSocket.CLOSED) {
        const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
        socket.close();
        await closed;
      }
    }
  });

  it('keeps the reverse event stream usable when a legacy feature profile omits its snapshot offer', async () => {
    const mark = negotiated.length;
    await b.call('acceptOnlyFeatures', ['request', 'subscribe', 'ws-control', 'bulk']);
    try {
      a.retryControl();
      await vi.waitFor(async () => {
        expect(negotiated.slice(mark)).toContainEqual({ remote: undefined, selected: 2 });
        expect((await status('B')).connected).toBe(true);
      }, { timeout: 10_000 });
      const seq = await a.emit({ type: 'agent_message', data: { messageId: 'legacy-reverse', text: 'legacy-shaped reverse stream' } });
      await vi.waitFor(async () => {
        expect((await status('B')).events).toEqual(expect.arrayContaining([expect.objectContaining({
          channel: 'annex-client:satellite-event', payload: expect.objectContaining({ satelliteId: a.info.fingerprint,
            type: 'chat:event', payload: expect.objectContaining({ event: expect.objectContaining({ seq,
              data: expect.objectContaining({ messageId: 'legacy-reverse' }) }) }) }),
        })]));
      });
      expect(guard.accepts()).toBe(0);
    } finally {
      await b.call('acceptOnlyFeatures', null);
      a.retryControl();
    }
  }, 20_000); // a real reverse control retry to the worker peer on a legacy feature profile: up to 10s to renegotiate, then the forwarded event
});
