import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Register the server's isolated leaves first. Only the agent state reads start the server.
import './__fixtures__/annex-server-mocks';
import type * as http from 'http';
import type { AnnexPeer } from '../../shared/types';
import { EventEmitter } from 'events';
import fixture from '../../../test/fixtures/annex-mobile-compat/dispatcher-helper-permissions-v1.json';
import capabilitiesFixture from '../../../test/fixtures/annex-mobile/capabilities.json';

vi.mock('./project-store', async original => ({
  ...await original<typeof import('./project-store')>(),
  list: vi.fn(async () => []),
}));
vi.mock('./agent-config', async original => ({
  ...await original<typeof import('./agent-config')>(),
  listDurable: vi.fn(async () => []),
  peekDurableConfigsComplete: vi.fn(async () => ({ agents: [], complete: true })),
  onAgentConfigChanged: vi.fn(() => () => {}),
  agentConfigGeneration: vi.fn(() => 0),
}));

import * as annexServer from './annex-server';
import * as agentConfig from './agent-config';
import * as agentSystem from './agent-system';
import * as authorizer from './annex-authorizer';
import * as annexIdentity from './annex-identity';
import { annexNetworkProfile } from './annex-network-profile';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as projectStore from './project-store';
import * as ptyManager from './pty-manager';
import * as helpers from './mobile-dispatcher-helpers';
import * as dispatcher from './mobile-dispatcher';
import * as permissionQueue from './annex-permission-queue';
import { OUTER_TOOL_INPUT_MAX_BYTES } from './annex-chat-bounds';
import { forgetReviewedBy, fullEventDigest, queuedPermissionReview, rememberReviewed, wasReviewed } from './annex-full-events';
import { TEST_CONTROLLER, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

const { _testing, resolveAnnexHttpRoute } = annexServer;
const { suiteCredentials, startAndPair } = createAnnexServerTestHarness({ annexServer, annexSettings, annexTls });

type Context = Parameters<NonNullable<ReturnType<typeof resolveAnnexHttpRoute>>['handler']>[0];
type Refusal = Extract<ReturnType<Context['reauthorize']>, { ok: false }>;
type State = { agents: Array<typeof fixture.row> };
type AgentStateCapability = { version: number; dispatcherHelpers?: { version: number } };

const heldReads = new Set<() => void>();
function holdRead() {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  heldReads.add(release);
  return { started, release, wait() { entered(); return held; } };
}

function holdIdentityRead(outcome: 'non-helper' | 'helper' | 'helper-session' | 'unavailable') {
  const gate = holdRead();
  vi.mocked(helpers.dispatcherHelperIdentity).mockImplementationOnce(async () => {
    await gate.wait();
    if (outcome === 'unavailable') throw new Error('fixture store unavailable');
    return { ids: new Set(outcome === 'helper' ? [HELPER] : []), sessionIds: new Set(outcome === 'helper-session' ? ['fixture-session'] : []) };
  });
  return gate;
}

/**
 * Small contract oracle, not a Swift runtime test. Pinned to Go merge 5696286bf:
 * Annex/Annex/Transport/AnnexCommands.swift:526-544 (capability gate),
 * Annex/Annex/Companion/Domain/CompanionDispatcherHelperPermission.swift:33-41 (row, marker),
 * Annex/Annex/Companion/Adapters/CompanionChatProjector.swift:475-504,522-524 (card fields).
 * These literals deliberately do not import desktop wire constants.
 */
function phoneCards(capability: AgentStateCapability | undefined, readState: () => State) {
  if (!capability || capability.version < 1 || (capability.dispatcherHelpers?.version ?? 0) < 1) return [];
  return readState().agents.filter(row => row.controllerHelper && row.agentId
    && row.pendingPermissionEvent?.type === 'permission_request').map(row => {
    const data = row.pendingPermissionEvent.data;
    return {
      agentId: row.agentId, label: row.agentLabel, requestId: data.requestId,
      title: data.title, toolName: data.toolName, detail: `$ ${data.rawInput.command}`,
      allowLabel: data.options.find(option => option.kind === 'allow_once')?.label ?? 'Allow',
      denyLabel: data.options.find(option => option.kind === 'reject_once')?.label ?? 'Deny',
      canAllow: !Object.prototype.hasOwnProperty.call(data.rawInput, 'toolInputTruncated'),
    };
  });
}

/** Real route and body parser, with an in-memory request/response and admitted fixture principal. */
async function callRoute(method: string, url: string, body?: unknown, authorized: boolean | (() => boolean) = true,
  refusal: Refusal = { ok: false, status: 403, error: 'peer_not_paired', message: 'Pair this device again.' },
  writes?: unknown[]) {
  const route = resolveAnnexHttpRoute(method, url);
  expect(route).toBeDefined();
  const req = Object.assign(new EventEmitter(), { url, headers: {}, destroyed: false, socket: { remoteAddress: '127.0.0.1' } });
  let status = 0;
  let plainText = false;
  let response: unknown;
  const operations: Promise<unknown>[] = [];
  const res = {
    headersSent: false, destroyed: false, writableEnded: false,
    writeHead(code: number, headers: Record<string, string>) {
      status = code;
      writes?.push(code);
      plainText = headers?.['Content-Type']?.startsWith('text/plain') ?? false;
      res.headersSent = true;
    },
    end(text: string) {
      response = plainText ? text : JSON.parse(text);
      writes?.push(response);
      res.writableEnded = true;
    },
  };
  const principal: Context['principal'] = { fingerprint: 'fixture-phone', pin: 'fixture-pin', role: 'controller', via: 'direct' };
  const ctx: Context = {
    req: req as unknown as http.IncomingMessage, res: res as unknown as http.ServerResponse,
    method, url, mobilePrincipal: principal.fingerprint, principal,
    requireMtls: () => false,
    reauthorize: () => (typeof authorized === 'function' ? authorized() : authorized)
      ? { ok: true, fingerprint: principal.fingerprint, principal, peer: {} as AnnexPeer }
      : refusal,
    trackOperation: operation => { operations.push(operation); },
  };
  await route!.handler(ctx, url.match(route!.pattern)!);
  if (body !== undefined) {
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  }
  await Promise.all(operations);
  expect(res.writableEnded).toBe(true);
  return { status, body: response };
}

const HELPER = fixture.row.agentId;
const STATE_PATH = fixture.agentState.path;
/** The phone `callRoute` asks as, while it is paired. */
let pairedPhone: AnnexPeer | undefined;

/** Reads every agent's state as a paired phone does: from a running server. */
async function readState() {
  pairedPhone = { ...TEST_CONTROLLER, fingerprint: 'fixture-phone', tlsCertificateFingerprint: 'fixture-pin' };
  vi.mocked(annexPeers.getPeer).mockImplementation(fingerprint => fingerprint === 'fixture-phone' ? pairedPhone : undefined);
  vi.mocked(annexNetworkProfile).mockReturnValue({ host: '127.0.0.1', advertise: false });
  vi.mocked(annexSettings.getSettings).mockReturnValue({
    enableServer: false, enableClient: false, deviceName: 'Test Machine', alias: 'Test Machine', icon: 'computer', color: 'indigo', autoReconnect: false,
  });
  vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 0, pairingPort: 0 });
  vi.mocked(annexSettings.saveLastPorts).mockResolvedValue(undefined);
  vi.mocked(annexIdentity.getOrCreateIdentity).mockReturnValue({
    publicKey: 'fake-public-key', privateKey: 'fake-private-key', fingerprint: 'AA:BB:CC:DD', createdAt: '2025-01-01T00:00:00.000Z',
  });
  vi.mocked(annexTls.createTlsServerOptions).mockReturnValue({ ...suiteCredentials(), requestCert: true, rejectUnauthorized: false });
  await startAndPair();
  return callRoute('GET', STATE_PATH);
}
const post = (body: unknown, path = fixture.responsePath, authorized = true) => callRoute('POST', path, body, authorized);
const queued = (toolInput = { command: 'npm test' } as Record<string, unknown>) =>
  permissionQueue.createPermission(HELPER, 'Bash', toolInput, 'Scout Riley: Run the tests');

describe('Dispatcher helper phone compatibility (Go 5696286bf, synthetic fixtures)', () => {
  beforeEach(() => {
    vi.spyOn(helpers, 'runningDispatcherHelpers').mockResolvedValue([{ id: HELPER, name: 'Scout Riley' }]);
    vi.spyOn(helpers, 'dispatcherHelperIdentity').mockResolvedValue({ ids: new Set([HELPER]), sessionIds: new Set() });
    vi.spyOn(dispatcher, 'activeDispatcher').mockReturnValue(null);
    vi.spyOn(dispatcher, 'dispatcherRecord').mockReturnValue({ name: 'Navi' } as NonNullable<ReturnType<typeof dispatcher.dispatcherRecord>>);
    vi.spyOn(Date, 'now').mockReturnValue(fixture.row.pendingPermissionEvent.ts);
  });
  afterEach(() => {
    if (_testing.tlsServer) annexServer.stop();
    for (const release of heldReads) release();
    heldReads.clear();
    for (const pending of permissionQueue.listPending()) permissionQueue.resolvePermission(pending.requestId, 'deny');
    forgetReviewedBy('fixture-phone');
    helpers._resetDispatcherHelperIdentityForTest();
  });

  describe('unsupported capability and older readers', () => {
    const unsupported: Array<AgentStateCapability | undefined> = [undefined, fixture.legacyAgentState,
      { version: 0, dispatcherHelpers: { version: 1 } }, { version: 1, dispatcherHelpers: { version: 0 } }];
    it.each(unsupported)('keeps the helper consumer dormant for %j', capability => {
      const read = vi.fn(() => ({ agents: [fixture.row] }));
      expect(phoneCards(capability, read)).toEqual([]);
      expect(read).not.toHaveBeenCalled();
    });

    it('advertises the exact v1 block consumed by the phone', () => {
      expect(capabilitiesFixture.response.body.agentState).toEqual(fixture.agentState);
      expect(phoneCards(fixture.agentState, () => ({ agents: [fixture.row] }))).toHaveLength(1);
    });

    it('omits idle requests and never requires an older reader to add helper agents', async () => {
      const answer = await readState();
      expect(answer.status).toBe(200);
      const state = answer.body as State;
      expect(state.agents).toHaveLength(1);
      expect(state.agents[0]).not.toHaveProperty('pendingPermissionEvent');
      expect(phoneCards(fixture.agentState, () => state)).toEqual([]);
      // Pre-helper catch-up only patches cached agents; it never builds a catalog from state.
      // CompanionLiveService.swift:2205,2215-2227. An unknown helper is left alone.
      const cachedAgentIDs = ['ordinary_fixture'];
      expect(state.agents.filter(row => cachedAgentIDs.includes(row.agentId))).toEqual([]);
    });

    it('refuses the read when the pairing ends while it runs', async () => {
      vi.mocked(helpers.runningDispatcherHelpers).mockImplementationOnce(async () => {
        pairedPhone = undefined;
        return [{ id: HELPER, name: 'Scout Riley' }];
      });
      expect(await readState()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
      expect(helpers.runningDispatcherHelpers).toHaveBeenCalledTimes(1);
    });

    it.each(['buffer', 'shell-busy'])('refuses the helper %s read even for an older client', async suffix => {
      expect(await callRoute('GET', `/api/v1/agents/${HELPER}/${suffix}`)).toEqual({
        status: 404, body: { error: 'agent_not_found' },
      });
    });
  });

  describe('terminal reads', () => {
    const id = 'ordinary_terminal_fixture';
    const missingId = 'missing_terminal_fixture';
    const snapshot = { data: 'fixture terminal output', seq: 42 };
    const refused = { status: 403, body: { error: 'peer_not_paired', message: 'Pair this device again.' } };
    const notFound = { status: 404, body: { error: 'agent_not_found' } };
    const routes = ['shell-busy', 'buffer'] as const;

    afterEach(() => {
      _testing.clearAgentLookupCache();
      vi.mocked(projectStore.list).mockReset();
      vi.mocked(ptyManager.isShellBusy).mockReset();
      vi.mocked(ptyManager.getSerializedBufferSnapshot).mockReset();
      vi.restoreAllMocks();
    });

    async function readTerminal(suffix: typeof routes[number], outcome: 'non-helper' | 'helper' | 'unavailable',
      revokeDuring: 'identity' | 'lookup' | 'snapshot' | null, requestedId = id) {
      const identity = holdIdentityRead(outcome);
      const later = revokeDuring === 'lookup' || revokeDuring === 'snapshot' ? holdRead() : undefined;
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'project', name: 'Project', path: '/fixture/project' }]);
      const lookup = vi.spyOn(agentConfig, 'peekDurableConfigs').mockImplementation(async () => {
        if (revokeDuring === 'lookup') await later!.wait();
        return [{ id, name: 'Ordinary', color: 'blue', createdAt: '2026-01-01' }];
      });
      vi.mocked(ptyManager.isShellBusy).mockReturnValue(true);
      vi.mocked(ptyManager.getSerializedBufferSnapshot).mockImplementation(async () => {
        if (revokeDuring === 'snapshot') await later!.wait();
        return snapshot;
      });
      let authorized = true;
      const writes: unknown[] = [];
      const response = callRoute('GET', `/api/v1/agents/${requestedId}/${suffix}`, undefined, () => authorized, undefined, writes);
      try {
        // A response that skips a held read fails here instead of waiting for a timeout.
        expect(await Promise.race([identity.started, response])).toBeUndefined();
        expect(writes).toEqual([]);
        if (later) {
          identity.release();
          expect(await Promise.race([later.started, response])).toBeUndefined();
          expect(writes).toEqual([]);
        }
        authorized = revokeDuring === null;
        identity.release();
        later?.release();
        const content = { status: 200, body: suffix === 'buffer' ? snapshot.data : { busy: true } };
        const expected = !authorized ? refused : requestedId === id ? content : notFound;
        expect(await response).toEqual(expected);
        expect(writes).toEqual([expected.status, expected.body]);
        expect(lookup).toHaveBeenCalledTimes(outcome === 'unavailable' ? 1 : 0);
        if (requestedId !== id || revokeDuring === 'identity' || revokeDuring === 'lookup') {
          expect(ptyManager.isShellBusy).not.toHaveBeenCalled();
          expect(ptyManager.getSerializedBufferSnapshot).not.toHaveBeenCalled();
        }
      } finally {
        identity.release();
        later?.release();
        await response;
      }
    }

    describe.each(['non-helper', 'unavailable'] as const)('helper identity %s', outcome => {
      it.each(routes)('refuses %s when the device is revoked during the identity read', async suffix => {
        await readTerminal(suffix, outcome, 'identity');
      });
      it.each(routes)('returns %s when the device remains authorized', async suffix => {
        await readTerminal(suffix, outcome, null);
      });
      it('refuses buffer when the device is revoked during the snapshot read', async () => {
        await readTerminal('buffer', outcome, 'snapshot');
      });
    });

    it.each(routes)('refuses %s when the device is revoked during the fallback agent lookup', async suffix => {
      await readTerminal(suffix, 'unavailable', 'lookup');
    });

    it.each(routes)('refuses %s before a helper 404 when the device is revoked during the identity read', async suffix => {
      await readTerminal(suffix, 'helper', 'identity', HELPER);
    });
    it.each(routes)('refuses %s before a missing agent 404 when the device is revoked during the fallback lookup', async suffix => {
      await readTerminal(suffix, 'unavailable', 'lookup', missingId);
    });
    it.each(routes)('returns 404 for a helper %s when the device remains authorized', async suffix => {
      await readTerminal(suffix, 'helper', null, HELPER);
    });
    it.each(routes)('returns 404 for a missing agent %s when the device remains authorized', async suffix => {
      await readTerminal(suffix, 'unavailable', null, missingId);
    });
  });

  describe('session and whole request reads', () => {
    const routes = ['transcript', 'summary', 'full-request'] as const;
    const sessions = ['transcript', 'summary'] as const;
    const outcomes = ['helper', 'unavailable', 'non-helper'] as const;
    type Stage = 'identity' | 'missing project' | 'config error' | 'unsupported provider' | 'content' | 'content error';
    const result = { type: 'result', timestamp: 1700000000000, result: 'Fixed session result' };
    const refused = { status: 403, body: { error: 'peer_not_paired', message: 'Pair this device again.' } };
    const notFound = { status: 404, body: { error: 'agent_not_found' } };

    afterEach(() => {
      vi.mocked(projectStore.list).mockReset();
      vi.mocked(agentSystem.resolveOrchestrator).mockReset();
      vi.restoreAllMocks();
    });

    async function read(route: typeof routes[number], outcome: Parameters<typeof holdIdentityRead>[0], revokeDuring: Stage | null) {
      const agentId = outcome === 'helper' ? HELPER : 'ordinary_read_fixture';
      const request = {
        agentId, requestId: 'fixture-request', toolName: 'Write', toolInput: { content: 'Fixed request content' },
        createdAt: result.timestamp, timeoutMs: 60000,
      };
      const event = queuedPermissionReview(request);
      const digest = fullEventDigest(event);
      const path = route === 'full-request' ? `permissions/${request.requestId}` : `sessions/fixture-session/${route}?projectId=project`;
      const gate = !revokeDuring || revokeDuring === 'identity' ? holdIdentityRead(outcome) : holdRead();
      let authorized = true;
      vi.spyOn(authorizer, 'stillAuthorized').mockImplementation(() => authorized);
      vi.spyOn(permissionQueue, 'listPending').mockReturnValue([request]);
      vi.mocked(projectStore.list).mockImplementation(async () => {
        if (revokeDuring === 'missing project') { await gate.wait(); return []; }
        return [{ id: 'project', name: 'Project', path: '/fixture/project' }];
      });
      vi.spyOn(agentConfig, 'getDurableConfig').mockImplementation(async () => {
        if (revokeDuring === 'config error') { await gate.wait(); throw new Error('fixture config unavailable'); }
        return null;
      });
      const readSessionTranscript = vi.fn(async () => {
        if (revokeDuring === 'content' || revokeDuring === 'content error') await gate.wait();
        if (revokeDuring === 'content error') throw new Error('fixture content unavailable');
        return [result];
      });
      vi.mocked(agentSystem.resolveOrchestrator).mockImplementation(async () => {
        if (revokeDuring === 'unsupported provider') await gate.wait();
        return {
          id: 'fixture', getCapabilities: () => ({ sessionResume: revokeDuring !== 'unsupported provider' }),
          listSessions: async () => [], readSessionTranscript,
        } as unknown as Awaited<ReturnType<typeof agentSystem.resolveOrchestrator>>;
      });

      const writes: unknown[] = [];
      const response = callRoute('GET', `/api/v1/agents/${agentId}/${path}`, undefined, () => authorized, undefined, writes);
      try {
        expect(await Promise.race([gate.started, response])).toBeUndefined();
        expect(writes).toEqual([]);
        authorized = revokeDuring === null;
        gate.release();
        const answer = await response;
        if (!authorized || outcome !== 'non-helper') {
          expect(answer).toEqual(authorized ? notFound : refused);
        } else if (route === 'full-request') {
          expect(answer).toEqual({ status: 200, body: { version: 1, request, digest } });
        } else if (route === 'transcript') {
          expect(answer).toMatchObject({ status: 200, body: { totalEvents: 1, events: [{ type: 'result', text: result.result }] } });
        } else {
          expect(answer).toMatchObject({ status: 200, body: { eventCount: 1, summary: result.result } });
        }
        expect(writes).toEqual([answer.status, answer.body]);
        expect(wasReviewed('fixture-phone', _testing.mobileEpoch(), event, digest))
          .toBe(authorized && outcome === 'non-helper' && route === 'full-request');
        if (outcome !== 'non-helper') {
          expect(projectStore.list).not.toHaveBeenCalled();
          expect(readSessionTranscript).not.toHaveBeenCalled();
          expect(permissionQueue.listPending).not.toHaveBeenCalled();
        }
      } finally {
        gate.release();
        await response;
      }
    }

    describe.each(routes)('%s', route => {
      it.each(outcomes)('refuses a device revoked during the identity read (%s)', async outcome => {
        await read(route, outcome, 'identity');
      });
      it.each(outcomes)('keeps the authorized response for identity %s', async outcome => {
        await read(route, outcome, null);
      });
    });

    describe.each(sessions)('%s reads', route => {
      it.each(['missing project', 'config error', 'unsupported provider', 'content', 'content error'] as const)(
        'refuses a device revoked during a session read (%s)', async stage => {
          await read(route, 'non-helper', stage);
        });
      it('refuses a device revoked during a helper session identity read', async () => {
        await read(route, 'helper-session', 'identity');
      });
      it('keeps a helper session hidden for an authorized device', async () => {
        await read(route, 'helper-session', null);
      });
    });
  });

  describe('permission data displayed by the phone', () => {
    it('emits the exact card fields and oldest request, with no helper session', async () => {
      const first = queued();
      vi.mocked(Date.now).mockReturnValue(fixture.row.pendingPermissionEvent.ts + 1);
      queued({ command: 'npm run lint' });
      const answer = await readState();
      expect(answer.status).toBe(200);
      const state = answer.body as State;
      const expected = structuredClone(fixture.row);
      expected.pendingPermissionEvent.data.requestId = first.requestId;
      expect(state.agents).toEqual([expected]);
      expect(phoneCards(fixture.agentState, () => state)).toEqual([{
        agentId: HELPER, label: 'Navi needs approval: Run the tests', requestId: first.requestId,
        title: 'Run the tests', toolName: 'Bash', detail: '$ npm test',
        allowLabel: 'Allow', denyLabel: 'Deny', canAllow: true,
      }]);
    });

    it('puts the deny-only marker inside rawInput and keeps the bounded display fields', async () => {
      const input = { command: 'npm test', content: 'x'.repeat(OUTER_TOOL_INPUT_MAX_BYTES + 1) };
      const pending = queued(input);
      const answer = await readState();
      expect(answer.status).toBe(200);
      const state = answer.body as State;
      expect(state.agents[0].pendingPermissionEvent.data.rawInput).toEqual({
        command: 'npm test', toolInputTruncated: { originalBytes: Buffer.byteLength(JSON.stringify(input)) },
      });
      expect(phoneCards(fixture.agentState, () => state)[0]).toMatchObject({ requestId: pending.requestId, detail: '$ npm test', canAllow: false });
      expect(permissionQueue.listPendingForAgent(HELPER)[0].toolInput).toEqual(input);
    });
  });

  describe('desktop response controls independent of the phone UI', () => {
    describe('authorization after the helper identity read', () => {
      const REVIEWED_AGENT = 'ordinary_reviewed_fixture';
      const RESPONSE_PATH = `/api/v1/agents/${REVIEWED_AGENT}/permission-response`;
      const refusals: Refusal[] = [
        { ok: false, status: 401, error: 'unauthorized', message: 'Connect with the certificate this device was paired with.' },
        { ok: false, status: 403, error: 'peer_not_paired', message: 'Pair this device again.' },
      ];

      it.each(refusals)('keeps a reviewed non-helper request pending when authorization becomes $status', async refusal => {
        const pending = permissionQueue.createPermission(REVIEWED_AGENT, 'Write', { content: 'x'.repeat(OUTER_TOOL_INPUT_MAX_BYTES + 1) });
        const event = queuedPermissionReview(permissionQueue.listPendingForAgent(REVIEWED_AGENT)[0]);
        rememberReviewed('fixture-phone', _testing.mobileEpoch(), event);
        const reviewedDigest = fullEventDigest(event);
        const resolvePermission = vi.spyOn(permissionQueue, 'resolvePermissionDetailed');
        const held = holdIdentityRead('non-helper');
        let authorized = true;
        const response = callRoute('POST', RESPONSE_PATH,
          { requestId: pending.requestId, decision: 'allow', reviewedDigest }, () => authorized, refusal);
        try {
          await held.started;
          expect(wasReviewed('fixture-phone', _testing.mobileEpoch(), event, reviewedDigest)).toBe(true);
          authorized = false;
          held.release();
          expect(await response).toEqual({ status: refusal.status, body: { error: refusal.error, message: refusal.message } });
          expect(resolvePermission).not.toHaveBeenCalled();
          expect(permissionQueue.listPendingForAgent(REVIEWED_AGENT).map(item => item.requestId)).toEqual([pending.requestId]);
        } finally {
          held.release();
          await response;
        }
      });

      it('resolves a reviewed non-helper request when authorization remains current', async () => {
        const pending = permissionQueue.createPermission(REVIEWED_AGENT, 'Write', { content: 'x'.repeat(OUTER_TOOL_INPUT_MAX_BYTES + 1) });
        const event = queuedPermissionReview(permissionQueue.listPendingForAgent(REVIEWED_AGENT)[0]);
        rememberReviewed('fixture-phone', _testing.mobileEpoch(), event);
        const reviewedDigest = fullEventDigest(event);
        const held = holdIdentityRead('non-helper');
        const response = callRoute('POST', RESPONSE_PATH,
          { requestId: pending.requestId, decision: 'allow', reviewedDigest }, () => true);
        try {
          await held.started;
          expect(wasReviewed('fixture-phone', _testing.mobileEpoch(), event, reviewedDigest)).toBe(true);
          held.release();
          expect(await response).toEqual({ status: 200, body: { ok: true, requestId: pending.requestId, decision: 'allow' } });
          await expect(pending.decision).resolves.toBe('allow');
          expect(permissionQueue.listPendingForAgent(REVIEWED_AGENT)).toEqual([]);
        } finally {
          held.release();
          await response;
        }
      });

      it.each(['non-helper', 'helper', 'unavailable'] as const)(
        'uses the authorization refusal before the %s input response', async outcome => {
          const pending = queued({ content: 'x'.repeat(OUTER_TOOL_INPUT_MAX_BYTES + 1) });
          const resolvePermission = vi.spyOn(permissionQueue, 'resolvePermissionDetailed');
          const held = holdIdentityRead(outcome);
          let authorized = true;
          const response = callRoute('POST', fixture.responsePath,
            { requestId: pending.requestId, decision: 'allow' }, () => authorized);
          try {
            await held.started;
            authorized = false;
            held.release();
            expect(await response).toEqual({ status: 403, body: { error: 'peer_not_paired', message: 'Pair this device again.' } });
            expect(resolvePermission).not.toHaveBeenCalled();
            expect(permissionQueue.listPendingForAgent(HELPER).map(item => item.requestId)).toEqual([pending.requestId]);
          } finally {
            held.release();
            await response;
          }
        });
    });

    it.each([fixture.allow, fixture.deny])('accepts a complete request with %j and refuses a repeated answer', async body => {
      const pending = queued();
      const request = { ...body, requestId: pending.requestId };
      expect(await post(request)).toEqual({ status: 200, body: { ok: true, ...request } });
      await expect(pending.decision).resolves.toBe(body.decision);
      expect(await post(request)).toEqual({ status: 404, body: { error: 'request_not_found' } });
    });

    it.each([{}, { reviewedDigest: 'fixture-digest', toolInputTruncated: false, decision: 'allow', controllerHelper: false }])(
      'refuses an allow for truncated helper input regardless of client display or review fields %j', async extra => {
        const pending = queued({ command: 'npm test', content: 'x'.repeat(OUTER_TOOL_INPUT_MAX_BYTES + 1) });
        expect(await post({ ...extra, requestId: pending.requestId, decision: 'allow' })).toEqual({ status: 409, body: { error: 'incomplete_representation' } });
        expect(permissionQueue.listPendingForAgent(HELPER)).toHaveLength(1);
        expect(await post({ requestId: pending.requestId, decision: 'deny' })).toEqual({ status: 200, body: { ok: true, requestId: pending.requestId, decision: 'deny' } });
        await expect(pending.decision).resolves.toBe('deny');
      });

    it('keeps truncated requests deny-only while helper ownership is unavailable', async () => {
      vi.mocked(helpers.dispatcherHelperIdentity).mockRejectedValue(new Error('fixture store unavailable'));
      const pending = queued({ content: 'x'.repeat(OUTER_TOOL_INPUT_MAX_BYTES + 1) });
      expect(await post({ requestId: pending.requestId, decision: 'allow' })).toEqual({ status: 409, body: { error: 'incomplete_representation' } });
      expect((await post({ requestId: pending.requestId, decision: 'deny' })).status).toBe(200);
    });

    it('keeps a truncated helper deny-only even with a matching server review record', async () => {
      const pending = queued({ content: 'x'.repeat(OUTER_TOOL_INPUT_MAX_BYTES + 1) });
      expect(await callRoute('GET', `/api/v1/agents/${HELPER}/permissions/${pending.requestId}`)).toEqual({
        status: 404, body: { error: 'agent_not_found' },
      });
      // Synthetic prior review: ordinary queued requests can use this, helpers stay deny-only.
      const event = queuedPermissionReview(permissionQueue.listPendingForAgent(HELPER)[0]);
      rememberReviewed('fixture-phone', _testing.mobileEpoch(), event);
      const reviewedDigest = fullEventDigest(event);
      expect(wasReviewed('fixture-phone', _testing.mobileEpoch(), event, reviewedDigest)).toBe(true);
      expect(await post({ requestId: pending.requestId, decision: 'allow', reviewedDigest })).toEqual({
        status: 409, body: { error: 'incomplete_representation' },
      });
      expect((await post({ requestId: pending.requestId, decision: 'deny' })).status).toBe(200);
    });

    it('binds responses to the queued agent and rechecks the admitted principal after the body', async () => {
      const pending = queued();
      const body = { requestId: pending.requestId, decision: 'deny' };
      expect(await post(body, '/api/v1/agents/ordinary_fixture/permission-response')).toEqual({ status: 403, body: { error: 'agent_mismatch' } });
      expect((await post(body, fixture.responsePath, false)).status).toBe(403);
      expect(permissionQueue.listPendingForAgent(HELPER)).toHaveLength(1);
      expect((await post(body)).status).toBe(200);
    });

    it.each(['allow_once', 'allow_session', 'allow_always', 'reject_once', 'cancel_turn'])('refuses option kind %s as a response decision', async decision => {
      const pending = queued();
      expect(await post({ requestId: pending.requestId, decision })).toEqual({ status: 400, body: { error: 'invalid_decision' } });
      expect(permissionQueue.listPendingForAgent(HELPER)).toHaveLength(1);
    });

    it('refuses a missing request id', async () => {
      expect(await post({ decision: 'deny' })).toEqual({ status: 400, body: { error: 'missing_request_id' } });
    });
  });
});
