/**
 * Connection directions while Annex Network membership (`networkEnabled`) is
 * off here: the exchange still runs for the controller, carries no
 * directions either way, applies none, and doesn't hold back queued calls.
 * Synthetic peers only; the mode is a test flag, never a saved setting.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPairedPeers, seedPairedPeers } from '../../../test/paired-peers-fixture';
import { removeTestTempDir } from '../../../test/temp-dir';

const state = vi.hoisted(() => ({ base: '', membership: true, onRead: () => {} }));
const SELF = Array(16).fill('aa').join(':');
const OTHER = Array(16).fill('bb').join(':');
vi.mock('electron', async (importOriginal) => ({
  ...await importOriginal<typeof import('electron')>(),
  app: { isPackaged: false, getPath: () => state.base },
}));
vi.mock('./log-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('./log-service')>(),
  appLog: vi.fn(),
}));
vi.mock('./annex-identity', async (importOriginal) => ({
  ...await importOriginal<typeof import('./annex-identity')>(),
  getIdentity: () => ({ fingerprint: SELF.toUpperCase() }),
}));
vi.mock('./annex-network-membership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./annex-network-membership')>(),
  ownPairing: () => ({ id: 'self-epoch' }),
}));
vi.mock('./annex-settings', async (importOriginal) => ({ ...await importOriginal<typeof import('./annex-settings')>(), networkEnabled: () => { state.onRead(); return state.membership; } }));
vi.mock('./annex-peers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./annex-peers')>(),
  trustOf: (peer: Record<string, unknown>) => ({ fingerprint: peer.fingerprint, publicKey: peer.publicKey, role: peer.role, tlsCertificateFingerprint: peer.tlsCertificateFingerprint, pairingId: peer.pairingId, pairedAt: peer.pairedAt, networkPending: peer.networkPending }),
  listPeers: () => [{ fingerprint: OTHER.toUpperCase(), alias: 'Studio', role: 'member', kind: 'desktop', pairingId: 'peer-epoch', tlsCertificateFingerprint: 'peer-pin', publicKey: 'peer-key' }],
}));
state.base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-direction-pause-')));

import {
  AGENT_CALL_VERSION, captureControllerPublication, currentRemoteCaller, directionSyncPaused, flushOutbox, forwardAgentCall, receiveAgentCall, receiveDirections, shareForAnswer,
  startAgentCalls, syncDirectionsOutcome, syncDirectionsWith, syncLegacyFederationController, waitingFor, _clearOutboxForTesting, type AgentCallTransport,
} from './annex-agent-calls';
import { createAnnexDeliveryStore } from './annex-delivery-store';
import { getConnectionDirection, removeConnectionDirections, setConnectionLink, setConnectionTools } from './connection-grants-store';
import { resetAllSettingsStoresForTests } from './settings-store';
import type { McpToolResult } from './clubhouse-mcp/types';

const CONNECTIONS = '/api/v1/network/connections';
const AGENT_CALL = '/api/v1/network/agent-call';
// These conditions include real atomic store writes (fsync plus Windows rename
// retries can exceed vi.waitFor's 1 s default). Poll within the 15 s test budget.
const STORE_WAIT_MS = 10_000;
const eventually = (check: () => void) => vi.waitFor(check, { timeout: STORE_WAIT_MS });
const ok = (text: string): McpToolResult => ({ content: [{ type: 'text', text }] });

let posts: Array<{ machine: string; path: string; body: Record<string, unknown> }> = [];
let connected = true;
let connectedListener: ((machine: string) => void) | null = null;
type Response = { status: number; body: unknown };
let respond: (urlPath: string, body: Record<string, unknown>) => Response | Promise<Response>;
let describeHook: (id: string) => void = () => {};
const ran: Array<{ tool: string; targetId: string }> = [];
/** What federation learned from the other computer: its controller. An older build's `extra` (its lead) is never learned (#5646). */
const learned: Array<{ kind: 'controller'; machine: string; raw: unknown }> = [];
let controllerName = 'self-controller';
const federation = {
  local: () => ({ controller: controllerName }),
  learn: async (machine: string, raw: unknown) => { learned.push({ kind: 'controller', machine, raw }); },
};
const THEIR_CONTROLLER = { controller: 'their-controller' };
/** An older build still sends its lead record as `extra`; it is ignored. */
const THEIR_LEAD = { lead: 'their-lead' };

const transport: AgentCallTransport = {
  connected: () => connected,
  supportsDurableDelivery: async () => true,
  supportsGroupCalls: async () => false,
  supportsWakeGrants: async () => true,
  post: async (machine, urlPath, body) => { posts.push({ machine, path: urlPath, body }); return respond(urlPath, body); },
  machineName: () => 'Studio',
  onConnected: (listener) => { connectedListener = listener; return () => { connectedListener = null; }; },
};

/** The receiver's answer as the route sends it; `marker` false is an older build's answer. */
function answer(directions: unknown[], { marker = false, epoch = true, federated = false } = {}) {
  return { status: 200, body: { applied: 0, ...(marker && { directionsPaused: true }), directions, ...(federated && { controller: THEIR_CONTROLLER, extra: THEIR_LEAD }), ...(epoch && { epoch: { sender: 'peer-epoch', receiver: 'self-epoch' } }) } };
}
const delivered = (body: Record<string, unknown>) => ({ status: 200, body: { result: ok('done there'), delivery: { callId: body.callId, state: 'delivered', receiptAt: new Date().toISOString() } } });

/** A direction from an agent on the other computer to one here, as that computer sends it. */
const AT = new Date().toISOString();
function theirDirection(agentId = 'there', at = AT) {
  return { from: { agentId, machine: OTHER, name: 'Far agent' }, to: { agentId: 'receiver', machine: SELF }, disabledTools: [], link: true, updatedAt: at };
}

const here = { agentId: 'here' };
const there = { agentId: 'there', machineId: OTHER };
const sentDirections = () => posts.filter((p) => p.path === CONNECTIONS).map((p) => p.body.directions);

let stop: () => void = () => {};
beforeAll(async () => { await seedPairedPeers(() => SELF); });
afterAll(async () => {
  await clearPairedPeers();
  await removeTestTempDir(state.base);
});
beforeEach(async () => {
  for (const id of ['here', 'there', 'there-2', 'receiver', 'sender']) await removeConnectionDirections(id);
  await _clearOutboxForTesting();
  state.membership = true;
  state.onRead = () => {};
  connected = true;
  posts = [];
  controllerName = 'self-controller';
  ran.length = 0;
  describeHook = () => {};
  respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([]) : delivered(body));
  stop = startAgentCalls({
    deliveryStore: createAnnexDeliveryStore(),
    transport,
    authorizeQueuedCall: async () => ({ allowed: true }),
    runTool: async (tool, targetId) => { ran.push({ tool, targetId }); void currentRemoteCaller(); return ok('ran here'); },
    describeLocalAgent: async (id) => { describeHook(id); return id === 'receiver' ? { name: 'Builder' } : id === 'here' ? { name: 'Helper', projectName: 'Atlas' } : undefined; },
    federation,
  });
  // A saved direction from here to the other computer.
  await setConnectionLink(here, there, true);
  await setConnectionTools(here, there, []);
  await eventually(() => expect(posts.some((p) => p.path === CONNECTIONS)).toBe(true));
  // Join the sync that saving started and the startup syncThenFlush continuation.
  // The direction exchange alone does not wait for its outbox pass to finish.
  await syncDirectionsOutcome(OTHER);
  await flushOutbox(OTHER);
  posts = [];
  learned.length = 0;
});
afterEach(async () => {
  // Stop admitting sends, then drain the exchange and any flush it started before
  // stop clears their maps/timers. Clearing those maps does not join promises.
  connected = false;
  try {
    const [syncResult] = await Promise.allSettled([syncDirectionsOutcome(OTHER)]);
    const [flushResult] = await Promise.allSettled([flushOutbox(OTHER)]);
    if (syncResult.status === 'rejected') throw syncResult.reason;
    if (flushResult.status === 'rejected') throw flushResult.reason;
  } finally {
    stop();
    vi.restoreAllMocks();
  }
});

describe('membership on: the exchange is as before', () => {
  it('sends and applies directions, answers with its own, and calls that synced', async () => {
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()]) : delivered(body));
    expect(await syncDirectionsOutcome(OTHER)).toBe('synced');
    expect(sentDirections()[0]).toEqual([expect.objectContaining({ from: { agentId: 'here', machine: SELF, name: 'Helper' }, link: true })]);
    expect(getConnectionDirection(there, { agentId: 'receiver' })?.link).toBeTruthy();
    // Its own share now holds both: the one made here and the one it took.
    expect(await shareForAnswer(OTHER)).toHaveLength(2);
    expect(directionSyncPaused()).toBe(false);
  });
});

it('serializes a legacy presence update behind an in-flight direction exchange and sends the latest controller', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const legacyOnlyDirection = 'legacy-response-only';
  respond = async (urlPath, body) => {
    if (urlPath !== CONNECTIONS) return delivered(body);
    if (posts.length === 1) await gate;
    return answer(Array.isArray(body.directions) && body.directions.length === 0
      ? [theirDirection(legacyOnlyDirection)]
      : [], { federated: true });
  };
  const directions = syncDirectionsOutcome(OTHER);
  let presence: Promise<void> | undefined;
  let changedDirections: Promise<unknown> | undefined;
  try {
    await eventually(() => expect(posts).toHaveLength(1));
    controllerName = 'working';
    presence = syncLegacyFederationController(OTHER, () => true);
    controllerName = 'latest-controller';
    changedDirections = syncDirectionsOutcome(OTHER);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    expect(posts).toHaveLength(1);
    release();
    await expect(directions).resolves.toBe('synced');
    await presence;
    expect(posts.map(p => p.body.controller)).toEqual([
      { controller: 'self-controller' }, { controller: 'latest-controller' }, { controller: 'latest-controller' },
    ]);
    expect(sentDirections().map(rows => Array.isArray(rows) ? rows.length : undefined)).toEqual([1, 0, 1]);
    expect(learned).toHaveLength(3);
    expect(getConnectionDirection({ agentId: legacyOnlyDirection, machineId: OTHER }, { agentId: 'receiver' })).toBeUndefined();
  } finally {
    release();
    await Promise.allSettled([directions, presence, changedDirections]);
  }
});

describe('reconnecting with messages waiting', () => {
  let generation = 1;
  beforeEach(async () => {
    generation = 1;
    transport.connectionGeneration = () => generation;
    // The client is off here: the message is stored, not sent.
    connected = false;
    await forwardAgentCall('here', `there@${OTHER}`, 'Far agent', 'send_message', { message: 'later' });
    expect(waitingFor(OTHER)).toHaveLength(1);
    posts = [];
    connected = true;
  });
  afterEach(() => { delete transport.connectionGeneration; });

  it('sends the pass again when the connection changes under it, then what waited', async () => {
    respond = (urlPath, body) => {
      if (urlPath !== CONNECTIONS) return delivered(body);
      // The direct connection replaces the reverse link's stream during the first pass.
      if (sentDirections().length === 1) generation++;
      return answer([]);
    };
    // Told once for the reachable period: the direct connection opening later tells no one.
    connectedListener!(OTHER);
    await eventually(() => expect(waitingFor(OTHER)).toHaveLength(0));
    expect(posts.map((p) => p.path)).toEqual([CONNECTIONS, CONNECTIONS, AGENT_CALL]);
  });

  it('stops sending again when the connection changes under every pass', async () => {
    respond = (urlPath, body) => {
      if (urlPath !== CONNECTIONS) return delivered(body);
      // Churn stops after ten passes, so an unbounded retry fails the assertion instead of hanging.
      if (sentDirections().length <= 10) generation++;
      return answer([]);
    };
    expect(await syncDirectionsOutcome(OTHER)).toBe('failed');
    // The first pass and two automatic retries.
    expect(posts.map((p) => p.path)).toEqual([CONNECTIONS, CONNECTIONS, CONNECTIONS]);
    expect(waitingFor(OTHER)).toHaveLength(1);
  });

  it('does not send the pass again when it fails on an unchanged connection', async () => {
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? { status: 500, body: {} } : delivered(body));
    expect(await syncDirectionsOutcome(OTHER)).toBe('failed');
    expect(posts.map((p) => p.path)).toEqual([CONNECTIONS]);
    expect(waitingFor(OTHER)).toHaveLength(1);
  });
});

describe('membership off', () => {
  beforeEach(() => { state.membership = false; });

  it('sends an empty list with the controller and epoch, applies none of the answer, and keeps saved directions', async () => {
    const before = getConnectionDirection(here, there);
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()]) : delivered(body));
    expect(await syncDirectionsOutcome(OTHER)).toBe('paused');
    expect(await syncDirectionsWith(OTHER)).toBe(false);
    const request = posts.find((p) => p.path === CONNECTIONS)!;
    expect(request.body).toMatchObject({ v: AGENT_CALL_VERSION, directions: [] });
    expect(getConnectionDirection(there, { agentId: 'receiver' })).toBeUndefined();
    expect(getConnectionDirection(here, there)).toEqual(before);
  });

  it('still publishes and learns the controller on its own exchange, and sends no lead', async () => {
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()], { federated: true }) : delivered(body));
    expect(await syncDirectionsOutcome(OTHER)).toBe('paused');
    const request = posts.find((p) => p.path === CONNECTIONS)!;
    expect(request.body).toMatchObject({ directions: [], controller: { controller: 'self-controller' }, epoch: expect.objectContaining({ sender: 'self-epoch' }) });
    expect(request.body).not.toHaveProperty('extra');
    expect(learned).toEqual([{ kind: 'controller', machine: OTHER, raw: THEIR_CONTROLLER }]);
    expect(getConnectionDirection(there, { agentId: 'receiver' })).toBeUndefined();
  });

  it('still learns the controller from a request it receives, ignoring an older build\'s lead', async () => {
    const publication = captureControllerPublication(OTHER);
    const result = await receiveDirections(OTHER, { v: AGENT_CALL_VERSION, directions: [theirDirection()], controller: THEIR_CONTROLLER, extra: THEIR_LEAD, epoch: { sender: 'peer-epoch', receiver: 'self-epoch' } }, Date.now(), publication);
    expect(result).toEqual({ applied: 0, directionsPaused: true });
    expect(learned).toEqual([{ kind: 'controller', machine: OTHER, raw: THEIR_CONTROLLER }]);
    expect(getConnectionDirection(there, { agentId: 'receiver' })).toBeUndefined();
  });

  it('learns nothing from an answer under another pairing and counts it as failed', async () => {
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? { status: 200, body: { ...answer([], { federated: true }).body, epoch: { sender: 'other', receiver: 'self-epoch' } } } : delivered(body));
    expect(await syncDirectionsOutcome(OTHER)).toBe('failed');
    expect(learned).toEqual([]);
  });

  it('receives a request without applying its directions, and answers with none', async () => {
    const publication = captureControllerPublication(OTHER);
    const result = await receiveDirections(OTHER, { v: AGENT_CALL_VERSION, directions: [theirDirection()] }, Date.now(), publication);
    expect(result).toEqual({ applied: 0, directionsPaused: true });
    expect(getConnectionDirection(there, { agentId: 'receiver' })).toBeUndefined();
    expect(await shareForAnswer(OTHER)).toEqual([]);
    expect(getConnectionDirection(here, there)?.link).toBeTruthy();
  });

  it('still refuses a malformed or re-paired request as before, not as paused', async () => {
    expect(await receiveDirections(OTHER, { v: 999, directions: [] })).toMatchObject({ status: 400, error: 'invalid_connections' });
    const stale = { epoch: { sender: 'someone-else', receiver: 'self-epoch' }, current: () => true } as unknown as ReturnType<typeof captureControllerPublication>;
    expect(await receiveDirections(OTHER, { v: AGENT_CALL_VERSION, directions: [], epoch: { sender: 'x', receiver: 'y' } }, Date.now(), stale)).toMatchObject({ status: 403, error: 'pairing_changed' });
  });

  it('delivers what waited after an exchange that went through with directions paused', async () => {
    connected = false;
    await forwardAgentCall('here', `there@${OTHER}`, 'Far agent', 'send_message', { message: 'later' });
    expect(waitingFor(OTHER)).toHaveLength(1);
    connected = true;
    posts = [];
    connectedListener!(OTHER);
    await eventually(() => expect(posts.some((p) => p.path === AGENT_CALL)).toBe(true));
    expect(sentDirections()).toEqual([[]]);
    await eventually(() => expect(waitingFor(OTHER)).toHaveLength(0));
  });

  it.each([
    ['a server error', () => ({ status: 503, body: {} })],
    ['a mismatched epoch', () => ({ status: 200, body: { directionsPaused: true, directions: [], epoch: { sender: 'other', receiver: 'self-epoch' } } })],
    ['an unmarked mismatched epoch', () => ({ status: 200, body: { directions: [], epoch: { sender: 'other', receiver: 'self-epoch' } } })],
    ['an unmarked answer without an epoch', () => ({ status: 200, body: { applied: 0, directions: [] } })],
    ['a malformed answer', () => ({ status: 200, body: 'not an answer' })],
    ['an empty answer', () => ({ status: 200, body: null })],
  ])('keeps today\'s failure handling for %s: nothing waited is sent', async (_name, fail) => {
    connected = false;
    await forwardAgentCall('here', `there@${OTHER}`, 'Far agent', 'send_message', { message: 'later' });
    connected = true;
    posts = [];
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? fail() : delivered(body));
    // Today's failure path: what waited is kept and a retry is scheduled (a minute later).
    const timers = vi.spyOn(globalThis, 'setTimeout');
    connectedListener!(OTHER);
    await eventually(() => expect(timers.mock.calls.some(([, ms]) => ms === 60_000)).toBe(true));
    expect(await syncDirectionsOutcome(OTHER)).toBe('failed');
    expect(posts.some((p) => p.path === AGENT_CALL)).toBe(false);
    expect(waitingFor(OTHER)).toHaveLength(1);
  });

  it('keeps an unrelated paired API working: a call from the other computer runs here', async () => {
    await setConnectionLink({ agentId: 'sender', machineId: OTHER }, { agentId: 'receiver' }, true);
    const result = await receiveAgentCall(OTHER, { v: AGENT_CALL_VERSION, callId: 'c-off', from: { agentId: 'sender', name: 'Scout' }, to: 'receiver', tool: 'send_message', args: { message: 'hi' } }, Date.now());
    expect(result).toMatchObject({ result: ok('ran here') });
    expect(ran).toEqual([{ tool: 'send_message', targetId: 'receiver' }]);
  });
});

describe('older and newer computers together', () => {
  it('this one on, talking to an older one: its ordinary answer is applied, as before, and what waited goes', async () => {
    connected = false;
    await forwardAgentCall('here', `there@${OTHER}`, 'Far agent', 'send_message', { message: 'later' });
    connected = true;
    posts = [];
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()]) : delivered(body));
    connectedListener!(OTHER);
    await eventually(() => expect(posts.some((p) => p.path === AGENT_CALL)).toBe(true));
    expect(sentDirections()[0]).toHaveLength(1);
    expect(getConnectionDirection(there, { agentId: 'receiver' })?.link).toBeTruthy();
    expect(await syncDirectionsOutcome(OTHER)).toBe('synced');
  });

  it('this one on, the other newer one off: its marked answer means paused, not synced; nothing is applied and what waited goes', async () => {
    connected = false;
    await forwardAgentCall('here', `there@${OTHER}`, 'Far agent', 'send_message', { message: 'later' });
    connected = true;
    posts = [];
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([], { marker: true }) : delivered(body));
    connectedListener!(OTHER);
    await eventually(() => expect(posts.some((p) => p.path === AGENT_CALL)).toBe(true));
    expect(sentDirections()[0]).toHaveLength(1);
    expect(await syncDirectionsOutcome(OTHER)).toBe('paused');
    expect(await syncDirectionsWith(OTHER)).toBe(false);
  });

  it('an older one sending to this one while off: nothing applied here, and the answer gives it nothing to apply while it still flushes', async () => {
    state.membership = false;
    // What an older build sends: its directions and epoch; it knows no marker.
    const publication = captureControllerPublication(OTHER);
    const received = await receiveDirections(OTHER, { v: AGENT_CALL_VERSION, directions: [theirDirection(), theirDirection('there-2')], epoch: { sender: 'peer-epoch', receiver: 'self-epoch' } }, Date.now(), publication);
    expect(received).toEqual({ applied: 0, directionsPaused: true });
    expect(getConnectionDirection(there, { agentId: 'receiver' })).toBeUndefined();
    // The answer as the route builds it from these results.
    const paused = directionSyncPaused();
    const body = { ...received, ...(paused && { directionsPaused: true }), directions: paused ? [] : await shareForAnswer(OTHER), epoch: publication.epoch };
    expect(body.directions).toEqual([]);
    // The older build's own rules for an answer: a 200 whose epoch mirrors the one it sent
    // counts as got through (it then sends what waited); it applies only a non-empty list.
    const sentEpoch = { sender: 'peer-epoch', receiver: 'self-epoch' };
    const older = { gotThrough: body.epoch.sender === sentEpoch.receiver && body.epoch.receiver === sentEpoch.sender, applies: body.directions.length };
    expect(older).toEqual({ gotThrough: true, applies: 0 });
  });
});

describe('membership turned off while an exchange is under way', () => {
  it('between building the request and sending it: an empty list goes', async () => {
    describeHook = (id) => { if (id === 'here') state.membership = false; };
    expect(await syncDirectionsOutcome(OTHER)).toBe('paused');
    expect(sentDirections()).toEqual([[]]);
  });

  it('while the answer is on its way: it is not applied', async () => {
    respond = (urlPath, body) => {
      if (urlPath !== CONNECTIONS) return delivered(body);
      state.membership = false;
      return answer([theirDirection()]);
    };
    expect(await syncDirectionsOutcome(OTHER)).toBe('paused');
    expect(sentDirections()[0]).toHaveLength(1);
    expect(getConnectionDirection(there, { agentId: 'receiver' })).toBeUndefined();
  });

  it('between two writes of one request: the first stays, no later one is written', async () => {
    // Turned off once the first is written, before the second is.
    describeHook = (id) => { if (id === 'receiver' && getConnectionDirection(there, { agentId: 'receiver' })) state.membership = false; };
    const result = await receiveDirections(OTHER, { v: AGENT_CALL_VERSION, directions: [theirDirection('there'), theirDirection('there-2')] }, Date.now(), captureControllerPublication(OTHER));
    expect(result).toEqual({ applied: 1, directionsPaused: true });
    expect(getConnectionDirection(there, { agentId: 'receiver' })?.link).toBeTruthy();
    expect(getConnectionDirection({ agentId: 'there-2', machineId: OTHER }, { agentId: 'receiver' })).toBeUndefined();
  });

  it('back on: the next exchange sends and applies directions again', async () => {
    state.membership = false;
    expect(await syncDirectionsOutcome(OTHER)).toBe('paused');
    state.membership = true;
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()]) : delivered(body));
    expect(await syncDirectionsOutcome(OTHER)).toBe('synced');
    const sent = sentDirections();
    expect(sent[sent.length - 1]).toEqual(expect.arrayContaining([expect.objectContaining({ from: { agentId: 'here', machine: SELF, name: 'Helper' } })]));
    expect(getConnectionDirection(there, { agentId: 'receiver' })?.link).toBeTruthy();
  });
});

describe('membership turned off while a received direction waits for the store', () => {
  const receiver = { agentId: 'receiver' };
  const request = () => ({ v: AGENT_CALL_VERSION, directions: [theirDirection()], controller: THEIR_CONTROLLER, extra: THEIR_LEAD, epoch: { sender: 'peer-epoch', receiver: 'self-epoch' } });

  /**
   * Holds the store's lock with another write, starts `work`, and waits until
   * its direction write has been asked for (the last membership read before
   * it, once the receiving agent is looked up). Then `flip` runs and the lock goes.
   */
  async function whileQueued<T>(work: () => Promise<T>, flip: () => void): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const blocker = setConnectionLink(here, receiver, true, [], { prepare: () => gate, check: () => {} });
    let looked = false;
    let queued = false;
    describeHook = (id) => { if (id === 'receiver') looked = true; };
    state.onRead = () => { if (looked) queued = true; };
    const running = work();
    try {
      await eventually(() => expect(queued).toBe(true));
      state.onRead = () => {};
      flip();
    } catch (error: unknown) {
      state.onRead = () => {};
      throw error;
    } finally {
      release();
      // A failed assertion must still release the store lock and settle both
      // operations before teardown or the next test touches the same stores.
      await Promise.allSettled([blocker, running]);
      state.onRead = () => {};
    }
    await blocker;
    return running;
  }

  it('a write asked for while on is not made once off; the controller is still learned', async () => {
    const result = await whileQueued(() => receiveDirections(OTHER, request(), Date.now(), captureControllerPublication(OTHER)), () => { state.membership = false; });
    expect(result).toEqual({ applied: 0, directionsPaused: true });
    expect(learned).toEqual([{ kind: 'controller', machine: OTHER, raw: THEIR_CONTROLLER }]);
    expect(getConnectionDirection(there, receiver)).toBeUndefined();
    // Nothing of it was saved: read back from disk, only the write that held the lock is there.
    resetAllSettingsStoresForTests();
    expect(getConnectionDirection(there, receiver)).toBeUndefined();
    expect(getConnectionDirection(here, receiver)?.link).toBeTruthy();
  });

  it('the same in an exchange this computer starts: it counts as paused', async () => {
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()], { federated: true }) : delivered(body));
    const outcome = await whileQueued(() => syncDirectionsOutcome(OTHER), () => { state.membership = false; });
    expect(outcome).toBe('paused');
    expect(learned.map((l) => l.kind)).toEqual(['controller']);
    expect(getConnectionDirection(there, receiver)).toBeUndefined();
  });

  it('an unmarked answer without an epoch whose write is refused this way counts as failed', async () => {
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()], { epoch: false }) : delivered(body));
    const outcome = await whileQueued(() => syncDirectionsOutcome(OTHER), () => { state.membership = false; });
    expect(outcome).toBe('failed');
    expect(getConnectionDirection(there, receiver)).toBeUndefined();
  });

  it('any other failure of that write is passed on, not taken as a pause', async () => {
    const received = whileQueued(() => receiveDirections(OTHER, request(), Date.now(), captureControllerPublication(OTHER)), () => {
      state.onRead = () => { state.onRead = () => {}; throw new Error('membership unreadable'); };
    });
    await expect(received).rejects.toThrow('membership unreadable');
    expect(getConnectionDirection(there, receiver)).toBeUndefined();
  });

  it('left on, the write is made as before', async () => {
    const result = await whileQueued(() => receiveDirections(OTHER, request(), Date.now(), captureControllerPublication(OTHER)), () => {});
    expect(result).toEqual({ applied: 1 });
    expect(getConnectionDirection(there, receiver)?.link).toBeTruthy();
  });
});

describe('membership turned off while an answer\'s directions are being taken', () => {
  const receiver = { agentId: 'receiver' };
  async function queueOne() {
    connected = false;
    await forwardAgentCall('here', `there@${OTHER}`, 'Far agent', 'send_message', { message: 'later' });
    connected = true;
    posts = [];
  }

  it('an unmarked answer without an epoch: failed, so what waited stays and a retry is scheduled', async () => {
    await queueOne();
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()], { epoch: false }) : delivered(body));
    // Turned off once the receiving agent is looked up, before its write.
    describeHook = (id) => { if (id === 'receiver') state.membership = false; };
    const timers = vi.spyOn(globalThis, 'setTimeout');
    connectedListener!(OTHER);
    await eventually(() => expect(timers.mock.calls.some(([, ms]) => ms === 60_000)).toBe(true));
    expect(posts.some((p) => p.path === AGENT_CALL)).toBe(false);
    expect(waitingFor(OTHER)).toHaveLength(1);
    expect(getConnectionDirection(there, receiver)).toBeUndefined();
  });

  it.each([
    ['this pairing\'s epoch', { epoch: true }],
    ['the paused marker', { epoch: false, marker: true }],
  ])('an answer with %s: paused, and what waited goes', async (_name, options) => {
    await queueOne();
    respond = (urlPath, body) => (urlPath === CONNECTIONS ? answer([theirDirection()], options) : delivered(body));
    describeHook = (id) => { if (id === 'receiver') state.membership = false; };
    connectedListener!(OTHER);
    await eventually(() => expect(posts.some((p) => p.path === AGENT_CALL)).toBe(true));
    await eventually(() => expect(waitingFor(OTHER)).toHaveLength(0));
    expect(getConnectionDirection(there, receiver)).toBeUndefined();
  });
});
