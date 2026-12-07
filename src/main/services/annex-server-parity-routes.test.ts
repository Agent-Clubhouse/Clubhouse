/**
 * Annex server remote parity routes: group-project reads, Goobers, durable and
 * plugin config, connections, dispatcher, and chat image import and handshake
 * retry. Split from annex-server.test.ts (#4519), whose mocks it shares.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { deletePatchCommandFixture, suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { app } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DISPATCHER_OFF } from '../../shared/dispatcher-types';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import * as permissionQueue from './annex-permission-queue';
import * as agentConfigModule from './agent-config';
import * as agentSystem from './agent-system';
import * as baseDir from './base-dir';
import * as dispatcherMetadataService from './dispatcher/dispatcher-service';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as projectStore from './project-store';
import { retryAgentHandshake } from './agent-runtime/handshake-retry';
import { readCliConfigScopes } from './cli-config-scopes';
import { bindingManager as relationshipBindings } from './clubhouse-mcp/binding-manager';
import { getSettings as getExperimentalSettings } from './experimental-settings';
import { appLog } from './log-service';
import { currentSettingsOrigin } from './settings-audit';
import { TEST_CONTROLLER, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

const { suiteCredentials, request, startAndPair, asUnpaired } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});
suiteTls.credentials = suiteCredentials;

describe('annex-server', () => {
  // The connection stores save under userData, which the app always has. The electron mock's
  // folder is never created: in annex-server.test.ts, these cases ran after ones that made it.
  beforeAll(() => { fs.mkdirSync(app.getPath('userData'), { recursive: true }); });

  beforeEach(() => {
    deletePatchCommandFixture.enabled = false;
  });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  describe('remote group-project read parity routes (#4677)', () => {
    it('serves all 10 read-only group-project parity routes for paired controllers and refuses unpaired callers', async () => {
      const hostMod = await import('./group-project-host');
      const registryMod = await import('./group-project-registry');
      const membershipMod = await import('./group-project-membership');
      const coverageMod = await import('./group-project-coverage');
      const rosterMod = await import('./group-project-roster');
      const gp = {
        id: 'gp_parity_1', name: 'Squad', description: 'Desc', instructions: 'Rules',
        createdAt: '2026-12-06T00:00:00.000Z', host: { machine: null }, hostName: 'This computer', seq: 3,
        metadata: { maxPerTopic: 2_000_000, maxTotal: 4_000_000 },
      };
      const regGetSpy = vi.spyOn(registryMod.groupProjectRegistry, 'get').mockResolvedValue(gp as never);
      const listSpy = vi.spyOn(hostMod.groupProjectHost, 'list').mockResolvedValue([gp] as never);
      const getSpy = vi.spyOn(hostMod.groupProjectHost, 'get').mockResolvedValue(gp as never);
      const scopeSpy = vi.spyOn(hostMod.groupProjectHost, 'scopeOptions').mockReturnValue({ network: { available: true } });
      const opsSpy = vi.spyOn(hostMod.groupProjectHost, 'operations').mockResolvedValue({ operations: [], omittedQueued: 0 });
      const trimSpy = vi.spyOn(hostMod.groupProjectHost, 'estimateTrim').mockResolvedValue(5);
      const memSpy = vi.spyOn(membershipMod, 'describeMembership').mockResolvedValue({
        groupProjectId: gp.id, managed: true, autoJoin: true, includeLinkedComputers: false, members: [], excluded: [],
      });
      const previewSpy = vi.spyOn(membershipMod, 'previewAutoJoin').mockResolvedValue({
        coverage: { groupProjectId: 'preview', scoped: false, copies: [], localUnknown: false, complete: true, repositoryMatches: [] },
        lastSeen: [], wouldJoin: [], unreadableProjects: [],
      });
      const covSpy = vi.spyOn(coverageMod, 'listCoverage').mockResolvedValue([]);
      const rosterSpy = vi.spyOn(rosterMod.groupProjectRoster, 'describe').mockResolvedValue({
        groupProjectId: gp.id, status: 'unavailable', reason: 'not_found', hostName: 'This computer',
      });
      try {
        const { port } = await startAndPair();
        const cases: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
          ['GET', '/api/v1/group-projects/host-views', undefined],
          ['GET', `/api/v1/group-projects/${gp.id}/host-view`, undefined],
          ['GET', '/api/v1/group-projects/scope-options', undefined],
          ['GET', `/api/v1/group-projects/${gp.id}/operations`, undefined],
          ['GET', `/api/v1/group-projects/${gp.id}/retention`, undefined],
          ['GET', `/api/v1/group-projects/${gp.id}/estimate-trim?maxPerTopic=2000000&maxTotal=4000000`, undefined],
          ['GET', `/api/v1/group-projects/${gp.id}/membership`, undefined],
          ['POST', '/api/v1/group-projects/preview-auto-join', { scope: { level: 'app', reach: 'local' } }],
          ['GET', '/api/v1/group-projects/coverage', undefined],
          ['GET', `/api/v1/group-projects/${gp.id}/roster`, undefined],
        ];
        for (const [method, route, body] of cases) {
          const res = await request(port, method, route, body);
          expect(res.status, `paired ${method} ${route}`).toBe(200);
        }
        expect((await request(port, 'GET', `/api/v1/group-projects/${gp.id}/estimate-trim?maxPerTopic=0&maxTotal=10`)).status).toBe(400);
        for (const [method, route, body] of cases) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }
      } finally {
        regGetSpy.mockRestore(); listSpy.mockRestore(); getSpy.mockRestore(); scopeSpy.mockRestore(); opsSpy.mockRestore();
        trimSpy.mockRestore(); memSpy.mockRestore(); previewSpy.mockRestore(); covSpy.mockRestore(); rosterSpy.mockRestore();
      }
    });

    it('serves all 5 guarded group-project write parity routes for paired controllers and refuses unpaired or satellite-only callers', async () => {
      const hostMod = await import('./group-project-host');
      const membershipMod = await import('./group-project-membership');
      const rolesMod = await import('./group-project-roles');
      const agentRegMod = await import('./agent-registry');
      const runtimeMod = await import('./agent-runtime');
      const sendMessage = vi.fn(async () => undefined);
      const dismissSpy = vi.spyOn(hostMod.groupProjectHost, 'dismissRefusals').mockResolvedValue(undefined);
      const exclusiveSpy = vi.spyOn(hostMod.groupProjectHost, 'exclusive').mockImplementation(async (_id, fn) => fn({ project: {} as never, seq: 1 }));
      const retentionSpy = vi.spyOn(hostMod.groupProjectHost, 'setRetention').mockResolvedValue(3);
      const offerSpy = vi.spyOn(membershipMod, 'answerAutoJoinOffer').mockResolvedValue({
        groupProjectId: 'gp_w1', managed: true, autoJoin: true, includeLinkedComputers: false, autoJoinOffer: { state: 'accepted', wouldJoin: [] }, members: [], excluded: [],
      });
      const reconcileSpy = vi.spyOn(membershipMod, 'reconcileAutoJoinMembership').mockResolvedValue(undefined);
      const descMemSpy = vi.spyOn(membershipMod, 'describeMembership').mockResolvedValue({
        groupProjectId: 'gp_w1', managed: true, autoJoin: true, includeLinkedComputers: false, autoJoinOffer: { state: 'accepted', wouldJoin: [] }, members: [], excluded: [],
      });
      const grantSpy = vi.spyOn(rolesMod, 'setOwnGrant').mockResolvedValue({ deliver: 'allow', wake: 'off', actions: 'off' });
      const rolesSpy = vi.spyOn(rolesMod, 'describeGroupProjectRoles').mockResolvedValue({
        groupProjectId: 'gp_w1', own: { deliver: 'allow', wake: 'off', actions: 'off' }, holders: [],
      });
      const regSpy = vi.spyOn(agentRegMod.agentRegistry, 'get').mockReturnValue({
        orchestrator: 'claude-code', runtime: 'structured',
      } as never);
      const rtSpy = vi.spyOn(runtimeMod, 'getAgentRuntime').mockReturnValue({
        kind: 'structured', sendMessage,
      } as never);
      try {
        const { port } = await startAndPair();
        const writes: Array<[string, Record<string, unknown>]> = [
          ['/api/v1/group-projects/gp_w1/dismiss-refusals', {}],
          ['/api/v1/group-projects/gp_w1/retention', { maxPerTopic: 2_500_000, maxTotal: 5_000_000 }],
          ['/api/v1/group-projects/inject-message', { agentId: 'agent_1', message: 'ping' }],
          ['/api/v1/group-projects/gp_w1/auto-join-offer', { accept: true }],
          ['/api/v1/group-projects/gp_w1/own-grants', { grant: 'deliver', mode: 'allow' }],
        ];
        for (const [route, body] of writes) {
          const res = await request(port, 'POST', route, body);
          expect(res.status, `paired POST ${route}`).toBe(200);
        }
        expect(sendMessage).toHaveBeenCalledWith('ping', { source: 'group_project', beforeInput: expect.any(Function) });
        expect(grantSpy).toHaveBeenCalledWith('gp_w1', 'deliver', 'allow', { author: { label: 'user' }, withinExclusive: true });
        expect(exclusiveSpy).toHaveBeenCalledTimes(3);
        expect(reconcileSpy).toHaveBeenCalledTimes(1);
        expect((await request(port, 'POST', '/api/v1/group-projects/inject-message', { agentId: 'agent_1', message: '' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/group-projects/inject-message', { agentId: 'agent_1', message: '\n'.repeat(128 * 1024) })).status).toBe(200);
        expect((await request(port, 'POST', '/api/v1/group-projects/inject-message', { agentId: 'agent_1', message: 'x'.repeat(128 * 1024 + 1) })).status).toBe(413);
        expect((await request(port, 'POST', '/api/v1/group-projects/inject-message', { agentId: 'agent_1', message: 'x', source: 'user' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/group-projects/gp_w1/own-grants', { grant: 'admin', mode: 'allow' })).status).toBe(400);

        // Post-commit revocation returns 409 group_write_outcome_unknown rather than 403 authorization_revoked.
        const { beforeGroupWriteEffect } = await import('./group-project-write-authority');
        dismissSpy.mockImplementationOnce(async (id) => {
          beforeGroupWriteEffect(id, 'refusals');
          asUnpaired();
        });
        const postCommitRes = await request(port, 'POST', '/api/v1/group-projects/gp_w1/dismiss-refusals', {});
        expect(postCommitRes.status).toBe(409);
        expect(JSON.parse(postCommitRes.body)).toEqual({ error: 'group_write_outcome_unknown', committed: true });

        for (const [route, body] of writes) {
          asUnpaired();
          expect((await request(port, 'POST', route, body)).status, `unpaired POST ${route}`).toBe(401);
        }

        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [route, body] of writes) {
          const res = await request(port, 'POST', route, body);
          expect(res.status, `satellite POST ${route}`).toBe(403);
          expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
        }
      } finally {
        dismissSpy.mockRestore(); exclusiveSpy.mockRestore(); retentionSpy.mockRestore(); offerSpy.mockRestore(); reconcileSpy.mockRestore(); descMemSpy.mockRestore();
        grantSpy.mockRestore(); rolesSpy.mockRestore(); regSpy.mockRestore(); rtSpy.mockRestore();
      }
    });

    it('serves all 6 group-project membership-write and create-on-host parity routes over mTLS with controlsThisMachine, 413 cap and post-commit 409', async () => {
      const hostMod = await import('./group-project-host');
      const membershipMod = await import('./group-project-membership');
      const remoteCreateMod = await import('./group-project-remote-create');
      const REMOTE_FP = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
      const memView = {
        groupProjectId: 'gp_w2',
        managed: true,
        autoJoin: true,
        includeLinkedComputers: false,
        members: [{ agentId: 'agent_1', name: 'Lead\u202E', kind: 'durable' as const, via: 'explicit' as const }],
        excluded: [],
      };
      const exclusiveSpy = vi.spyOn(hostMod.groupProjectHost, 'exclusive').mockImplementation(async (_id, fn) => fn({
        project: {
          id: 'gp_w2', name: 'Squad', description: 'Desc', instructions: 'Rules',
          createdAt: '2026-12-06T00:00:00.000Z', seq: 1, metadata: {},
        },
        seq: 1,
      }));
      const addSpy = vi.spyOn(membershipMod, 'addMember').mockResolvedValue(memView);
      const excludeSpy = vi.spyOn(membershipMod, 'excludeMember').mockResolvedValue(memView);
      const confirmSpy = vi.spyOn(membershipMod, 'confirmUnlinkedMembers').mockResolvedValue(memView);
      const autoSpy = vi.spyOn(membershipMod, 'setAutomaticMembership').mockResolvedValue(memView);
      const reconcileSpy = vi.spyOn(membershipMod, 'reconcileAutoJoinMembership').mockResolvedValue(undefined);
      const descMemSpy = vi.spyOn(membershipMod, 'describeMembership').mockResolvedValue(memView);
      const listHostsSpy = vi.spyOn(remoteCreateMod.groupProjectRemoteCreate, 'listHosts').mockResolvedValue([
        { machine: null, name: 'This computer', state: 'online' },
        { machine: REMOTE_FP, name: 'Studio\u202E', state: 'online' },
      ]);
      const createOnSpy = vi.spyOn(remoteCreateMod.groupProjectRemoteCreate, 'createOn').mockImplementation(
        async (_host, _name, _opts, _retryOf, _author, commitGuard) => {
          commitGuard?.assertAuthorized();
          commitGuard?.onCommitted();
          return {
            requestId: 'rc_live1',
            host: REMOTE_FP,
            hostName: 'Studio\u202E',
            status: 'created',
            groupProjectId: 'gp_remote_live',
            project: null,
          };
        },
      );
      try {
        const { port } = await startAndPair();

        const hostsRes = await request(port, 'GET', '/api/v1/group-projects/create-hosts');
        expect(hostsRes.status).toBe(200);
        expect(hostsRes.body).not.toContain('\u202E');

        const writes: Array<[string, Record<string, unknown>]> = [
          ['/api/v1/group-projects/gp_w2/members/add', { agentId: 'agent_1' }],
          ['/api/v1/group-projects/gp_w2/members/exclude', { agentId: 'agent_1' }],
          ['/api/v1/group-projects/gp_w2/members/confirm-unlinked', { confirmLeaving: [`remote_1@${REMOTE_FP}`] }],
          ['/api/v1/group-projects/gp_w2/automatic-membership', { autoJoin: false, includeLinkedComputers: false }],
          ['/api/v1/group-projects/create-on-host', { host: REMOTE_FP, name: 'Squad', options: { scope: { level: 'app', reach: 'network' } } }],
        ];
        for (const [route, body] of writes) {
          const res = await request(port, 'POST', route, body);
          expect(res.status, `paired POST ${route}`).toBe(200);
          expect(res.body).not.toContain('\u202E');
        }
        expect(exclusiveSpy).toHaveBeenCalledTimes(4);
        expect(reconcileSpy).toHaveBeenCalledTimes(4);
        expect(createOnSpy).toHaveBeenCalledWith(
          REMOTE_FP,
          'Squad',
          { scope: { level: 'app', reach: 'network' } },
          undefined,
          { kind: 'person' },
          expect.any(Object),
        );

        // Oversized body returns 413 payload_too_large via isBodyTooLarge.
        const oversizedRes = await request(port, 'POST', '/api/v1/group-projects/gp_w2/members/add', {
          agentId: 'a'.repeat(130 * 1024),
        });
        expect(oversizedRes.status).toBe(413);
        expect(JSON.parse(oversizedRes.body)).toEqual({ error: 'payload_too_large' });

        // Post-commit revocation returns 409 group_write_outcome_unknown rather than 403.
        const { beforeGroupWriteEffect } = await import('./group-project-write-authority');
        addSpy.mockImplementationOnce(async (id) => {
          beforeGroupWriteEffect(id, 'membership');
          asUnpaired();
          return memView;
        });
        const postCommitMem = await request(port, 'POST', '/api/v1/group-projects/gp_w2/members/add', { agentId: 'agent_1' });
        expect(postCommitMem.status).toBe(409);
        expect(JSON.parse(postCommitMem.body)).toEqual({ error: 'group_write_outcome_unknown', committed: true });

        // Satellite (non-controller) peer is refused with 403 on both read and write routes.
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        expect((await request(port, 'GET', '/api/v1/group-projects/create-hosts')).status).toBe(403);
        for (const [route, body] of writes) {
          const res = await request(port, 'POST', route, body);
          expect(res.status, `satellite POST ${route}`).toBe(403);
          expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
        }
      } finally {
        exclusiveSpy.mockRestore(); addSpy.mockRestore(); excludeSpy.mockRestore(); confirmSpy.mockRestore();
        autoSpy.mockRestore(); reconcileSpy.mockRestore(); descMemSpy.mockRestore();
        listHostsSpy.mockRestore(); createOnSpy.mockRestore();
      }
    });
  });

  describe('remote Goobers parity routes (#4685)', () => {
    it('serves all 7 Goobers parity routes with redaction, strict validation, post-commit 409, and role/auth checks', async () => {
      const goobersMod = await import('./goobers-service');
      const secretRoot = path.join(os.tmpdir(), 'secret-parent-dir', 'goobers-data');
      const candidateRoot = path.join(os.tmpdir(), 'goobers-root');
      const rawState = {
        configured: true,
        instanceRoot: secretRoot,
        rootIdentity: 'inst-1234',
        daemon: { state: 'running' as const, address: path.join(secretRoot, 'run.sock'), draining: false },
        connection: 'connected' as const,
        stream: 'live' as const,
        apiCompatible: true,
        instance: {
          instanceId: 'inst-1234',
          instanceRoot: secretRoot,
          apiVersion: 1,
          warnings: [{ code: 'warn_1', severity: 'warn', explanation: `check ${path.join(secretRoot, 'cfg.yaml')}` }],
          storageHealth: { ok: true, path: path.join(secretRoot, 'state.db') },
        },
        lastError: {
          code: 'probe_failed',
          message: `failed reading ${path.join(secretRoot, 'secret.yaml')}`,
          stderr: 'token=ghp_1234567890abcdefghij123456',
          logPathHint: path.join(secretRoot, 'daemon.log'),
        },
        lastUpdatedAt: '2026-12-06T00:00:00.000Z',
      };
      // Goobers is unsupported on win32 (spec §7.8); pin isSupportedPlatform true
      // to exercise the supported-platform route behavior on Windows CI as well,
      // then verify the unsupported-platform envelope explicitly below.
      const platformSpy = vi.spyOn(goobersMod.goobersService, 'isSupportedPlatform', 'get').mockReturnValue(true);
      const subSpy = vi.spyOn(goobersMod.goobersService, 'subscribe').mockImplementation(() => () => {});
      const stateSpy = vi.spyOn(goobersMod.goobersService, 'getState').mockReturnValue(rawState as never);
      const validateSpy = vi.spyOn(goobersMod, 'validateInstanceRoot').mockResolvedValue({ ok: true, instanceId: 'inst-1234' });
      const runsSpy = vi.spyOn(goobersMod.goobersService, 'listRuns').mockResolvedValue({
        runs: [{
          runId: 'run-1',
          workflow: 'nightly',
          gaggle: 'core',
          phase: 'failed',
          trigger: 'manual',
          startedAt: '2026-12-06T00:00:00.000Z',
          prUrl: 'https://github.com/org/repo/pull/42',
          terminalReason: `failed at ${path.join(secretRoot, 'run.log')} with ghp_1234567890abcdefghij123456`,
          operator: {
            latestError: { message: `err at ${path.join(secretRoot, 'x')}` },
            potentialBlockers: [`blocked by ${path.join(secretRoot, 'lock')}`],
          },
        }],
      } as never);
      const connectSpy = vi.spyOn(goobersMod.goobersService, 'connect').mockImplementation(async (beforeConnect) => {
        beforeConnect?.();
        return rawState as never;
      });
      const disconnectSpy = vi.spyOn(goobersMod.goobersService, 'disconnect').mockImplementation(() => {});
      const startSpy = vi.spyOn(goobersMod.goobersService, 'daemonStart').mockImplementation(async (beforeSpawn) => {
        beforeSpawn?.();
        return { ok: true };
      });
      const stopSpy = vi.spyOn(goobersMod.goobersService, 'daemonStop').mockImplementation(async (beforeSpawn) => {
        beforeSpawn?.();
        return { ok: true };
      });

      try {
        const { port } = await startAndPair();
        const routes: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
          ['GET', '/api/v1/goobers/state', undefined],
          ['POST', '/api/v1/goobers/validate-root', { path: candidateRoot }],
          ['GET', '/api/v1/goobers/runs?limit=10&phase=failed', undefined],
          ['POST', '/api/v1/goobers/connect', {}],
          ['POST', '/api/v1/goobers/disconnect', {}],
          ['POST', '/api/v1/goobers/daemon/start', {}],
          ['POST', '/api/v1/goobers/daemon/stop', {}],
        ];

        for (const [method, route, body] of routes) {
          const res = await request(port, method, route, body);
          expect(res.status, `paired ${method} ${route}`).toBe(200);
          expect(res.body).not.toContain('secret-parent-dir');
          expect(res.body).not.toContain(os.tmpdir());
          expect(res.body).not.toContain(JSON.stringify(os.tmpdir()).slice(1, -1));
          expect(res.body).not.toContain('ghp_1234567890abcdefghij123456');
        }
        // PR URL in runs response stays intact while paths/secrets are redacted.
        const runsRes = await request(port, 'GET', '/api/v1/goobers/runs?limit=10');
        expect(runsRes.status).toBe(200);
        expect(JSON.parse(runsRes.body).runs[0].prUrl).toBe('https://github.com/org/repo/pull/42');

        // Strict validation and UTF-8 / body caps (including JSON-escaped 4096-byte root path).
        expect((await request(port, 'POST', '/api/v1/goobers/validate-root', { path: 'relative/path' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/goobers/validate-root', { path: '/' + '"'.repeat(4095) })).status).toBe(200);
        expect((await request(port, 'POST', '/api/v1/goobers/validate-root', { path: '/' + 'a'.repeat(4096) })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/goobers/validate-root', { path: '/' + 'a'.repeat(33 * 1024) })).status).toBe(413);
        expect((await request(port, 'GET', '/api/v1/goobers/runs?limit=0')).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/goobers/daemon/start', { author: 'spoof' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/goobers/connect', { extra: true })).status).toBe(400);

        // On unsupported platforms (e.g. win32), all 7 routes return the unsupported-platform envelope with no side effects.
        platformSpy.mockReturnValue(false);
        const spyCountsBefore = [
          subSpy.mock.calls.length,
          validateSpy.mock.calls.length,
          runsSpy.mock.calls.length,
          connectSpy.mock.calls.length,
          disconnectSpy.mock.calls.length,
          startSpy.mock.calls.length,
          stopSpy.mock.calls.length,
        ];
        for (const [method, route, body] of routes) {
          const res = await request(port, method, route, body);
          expect(res.status, `unsupported ${method} ${route}`).toBe(200);
          expect(JSON.parse(res.body)).toEqual({
            error: { code: 'unsupported-platform', message: expect.any(String) },
          });
        }
        expect([
          subSpy.mock.calls.length,
          validateSpy.mock.calls.length,
          runsSpy.mock.calls.length,
          connectSpy.mock.calls.length,
          disconnectSpy.mock.calls.length,
          startSpy.mock.calls.length,
          stopSpy.mock.calls.length,
        ]).toEqual(spyCountsBefore);
        platformSpy.mockReturnValue(true);

        // Post-commit revocation returns 409 goobers_write_outcome_unknown with committed: true.
        startSpy.mockImplementationOnce(async (beforeSpawn) => {
          beforeSpawn?.();
          asUnpaired();
          return { ok: true };
        });
        const postCommitRes = await request(port, 'POST', '/api/v1/goobers/daemon/start', {});
        expect(postCommitRes.status).toBe(409);
        expect(JSON.parse(postCommitRes.body)).toEqual({ error: 'goobers_write_outcome_unknown', committed: true });

        // Unpaired callers are refused on all 7 routes.
        for (const [method, route, body] of routes) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }

        // Satellite-only peers are refused with 403 peer_role_not_allowed on all 7 routes.
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of routes) {
          const res = await request(port, method, route, body);
          expect(res.status, `satellite ${method} ${route}`).toBe(403);
          expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
        }
      } finally {
        platformSpy.mockRestore(); subSpy.mockRestore(); stateSpy.mockRestore(); validateSpy.mockRestore(); runsSpy.mockRestore();
        connectSpy.mockRestore(); disconnectSpy.mockRestore(); startSpy.mockRestore(); stopSpy.mockRestore();
      }
    });
  });

  describe('remote durable config routes (#4667)', () => {
    it('reads full saved config with redacted MCP secrets and merges partial writes without dropping legacy fields', async () => {
      const saved = {
        id: 'durable-1',
        name: 'Builder',
        color: 'indigo',
        createdAt: '2026-12-01T00:00:00.000Z',
        orchestrator: 'claude-code' as const,
        model: 'opus',
        effort: 'medium',
        persona: 'legacy-qa',
        clubhouseModeOverride: false,
        freeAgentMode: true,
        mission: 'legacy-mission',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
        lintCommand: 'npm run lint',
        sourceControlProvider: 'github' as const,
        quickAgentDefaults: { systemPrompt: 'Original', defaultModel: 'sonnet', freeAgentMode: true },
        mcpIds: ['ado'],
        mcpConfigs: { ado: { '--org': 'contoso', '--token': 'ghp_1234567890abcdefghij123456' } },
      };
      let current = structuredClone(saved);
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj-1', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.getDurableConfig).mockImplementation(async (_p, id) => (id === 'durable-1' ? structuredClone(current) : null));
      vi.mocked(agentConfigModule.updateDurableConfig).mockImplementation(async (_p, _id, updates) => {
        current = { ...current, ...updates } as typeof current;
      });

      const { port } = await startAndPair();

      // Unpaired caller is refused.
      asUnpaired();
      const unpairedGet = await request(port, 'GET', '/api/v1/projects/proj-1/agents/durable-1/durable-config');
      expect([401, 403]).toContain(unpairedGet.status);

      asUnpaired();
      const unpairedPatch = await request(port, 'PATCH', '/api/v1/projects/proj-1/agents/durable-1/durable-config', { effort: 'high' });
      expect([401, 403]).toContain(unpairedPatch.status);

      // Malformed IDs are refused.
      const badId = await request(port, 'GET', '/api/v1/projects/..%2Fetc/agents/durable-1/durable-config');
      expect(badId.status).toBe(400);
      const badAgent = await request(port, 'PATCH', '/api/v1/projects/proj-1/agents/..%2Fbad/durable-config', { effort: 'high' });
      expect(badAgent.status).toBe(400);

      // Unknown project or agent returns 404.
      expect((await request(port, 'GET', '/api/v1/projects/missing/agents/durable-1/durable-config')).status).toBe(404);
      expect((await request(port, 'GET', '/api/v1/projects/proj-1/agents/missing/durable-config')).status).toBe(404);

      // Paired GET returns full record with redacted MCP token.
      const getRes = await request(port, 'GET', '/api/v1/projects/proj-1/agents/durable-1/durable-config');
      expect(getRes.status).toBe(200);
      expect(getRes.body).not.toContain('ghp_1234567890abcdefghij123456');
      const getJson = JSON.parse(getRes.body);
      expect(getJson.config.effort).toBe('medium');
      expect(getJson.config.persona).toBe('legacy-qa');
      expect(getJson.config.mcpConfigs.ado['--org']).toBe('contoso');
      expect(getJson.config.mcpConfigs.ado['--token']).toBe('<redacted>');

      // Disallowed fields (e.g. sandbox, orchestrator) are rejected with 400.
      const badPatch = await request(port, 'PATCH', '/api/v1/projects/proj-1/agents/durable-1/durable-config', { sandbox: 'danger-full-access' });
      expect(badPatch.status).toBe(400);

      // Partial PATCH updates requested fields and preserves unset and legacy fields.
      const patchRes = await request(port, 'PATCH', '/api/v1/projects/proj-1/agents/durable-1/durable-config', {
        effort: 'high',
        buildCommand: 'pnpm build',
        sourceControlProvider: 'azure-devops',
        quickAgentDefaults: { systemPrompt: 'Updated' },
        mcpConfigs: { ado: { '--org': 'fabrikam' } },
      });
      expect(patchRes.status).toBe(200);
      expect(patchRes.body).not.toContain('ghp_1234567890abcdefghij123456');
      const patchJson = JSON.parse(patchRes.body);
      expect(patchJson.config.effort).toBe('high');
      expect(patchJson.config.buildCommand).toBe('pnpm build');
      expect(patchJson.config.sourceControlProvider).toBe('azure-devops');
      expect(patchJson.config.persona).toBe('legacy-qa');
      expect(patchJson.config.clubhouseModeOverride).toBe(false);
      expect(patchJson.config.quickAgentDefaults).toMatchObject({ systemPrompt: 'Updated', defaultModel: 'sonnet', freeAgentMode: true });
      expect(patchJson.config.mcpConfigs.ado['--org']).toBe('fabrikam');
      expect(patchJson.config.mcpConfigs.ado['--token']).toBe('<redacted>');
      // The real token in storage was preserved.
      expect(current.mcpConfigs.ado['--token']).toBe('ghp_1234567890abcdefghij123456');
    });
  });

  describe('remote MCP server list, delete-skill and project config breakdown routes (#4667 PR 2)', () => {
    it('serves redacted MCP server list, deletes skills without traversal, and reads/removes project config breakdown items', async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'annex-pr2-parity-'));
      try {
        await fs.promises.writeFile(path.join(root, '.mcp.json'), JSON.stringify({
          mcpServers: {
            gh: { command: 'npx', args: ['--token', 'ghp_1234567890abcdefghij123456'], env: { API_KEY: 'super-secret-key', MODE: 'fast' } },
          },
        }), 'utf8');
        const skillDir = path.join(root, '.claude', 'skills', 'review');
        await fs.promises.mkdir(skillDir, { recursive: true });
        await fs.promises.writeFile(path.join(skillDir, 'SKILL.md'), '# Review skill', 'utf8');
        const managedSkillDir = path.join(root, '.claude', 'skills', 'managed-only');
        await fs.promises.mkdir(managedSkillDir, { recursive: true });
        await fs.promises.writeFile(path.join(managedSkillDir, 'SKILL.md'), '# Managed', 'utf8');
        await fs.promises.writeFile(path.join(root, '.claude', 'skills', '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['managed-only'] }), 'utf8');
        const sourceSkillDir = path.join(root, '.clubhouse', 'skills', 'plugin-demo-lint');
        await fs.promises.mkdir(sourceSkillDir, { recursive: true });
        await fs.promises.writeFile(path.join(sourceSkillDir, 'SKILL.md'), '# Plugin lint', 'utf8');
        const userSkillDir = path.join(root, '.clubhouse', 'skills', 'my-user-skill');
        await fs.promises.mkdir(userSkillDir, { recursive: true });
        await fs.promises.writeFile(path.join(userSkillDir, 'SKILL.md'), '# User skill', 'utf8');
        await fs.promises.writeFile(path.join(root, '.clubhouse', 'settings.json'), JSON.stringify({
          agentDefaults: {
            instructions: 'User rule\n\n<!-- plugin:demo:start -->\nPlugin rule\n<!-- plugin:demo:end -->',
            permissions: {
              deny: ['Bash(rm -rf *)'],
            },
            mcpJson: JSON.stringify({
              mcpServers: {
                'plugin-demo-srv': { command: 'node', env: { SECRET_TOKEN: 'hidden-project-secret', OK: '1' } },
              },
            }),
          },
        }), 'utf8');

        const agentRecord = {
          id: 'durable-1',
          name: 'Builder',
          color: 'indigo',
          createdAt: '2026-12-01T00:00:00.000Z',
          orchestrator: 'claude-code' as const,
          worktreePath: root,
        };
        vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj-1', name: 'Project', path: root }] as never);
        vi.mocked(agentConfigModule.getDurableConfig).mockImplementation(async (_p, id) => (id === 'durable-1' ? agentRecord : null));
        vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({
          id: 'claude-code',
          conventions: {
            configDir: '.claude',
            localInstructionsFile: 'CLAUDE.md',
            localSettingsFile: 'settings.local.json',
            mcpConfigFile: '.mcp.json',
            skillsDir: 'skills',
            agentTemplatesDir: 'agents',
          },
        } as never);

        const { port } = await startAndPair();

        // Unpaired callers refused on all 4 routes.
        asUnpaired();
        expect([401, 403]).toContain((await request(port, 'GET', '/api/v1/projects/proj-1/agents/durable-1/mcp-servers')).status);
        asUnpaired();
        expect([401, 403]).toContain((await request(port, 'DELETE', '/api/v1/projects/proj-1/agents/durable-1/skills/review')).status);
        asUnpaired();
        expect([401, 403]).toContain((await request(port, 'GET', '/api/v1/projects/proj-1/config-breakdown')).status);
        asUnpaired();
        expect([401, 403]).toContain((await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'skill:plugin-demo-lint', expectedValue: 'plugin-demo-lint' })).status);

        // Malformed IDs and traversal names refused with 400.
        expect((await request(port, 'GET', '/api/v1/projects/..%2Fetc/agents/durable-1/mcp-servers')).status).toBe(400);
        expect((await request(port, 'DELETE', '/api/v1/projects/proj-1/agents/durable-1/skills/..%2Foutside')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/projects/..%2Fetc/config-breakdown')).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'skill:../outside', expectedValue: 'outside' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'agent-template:../outside', expectedValue: 'outside' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'skill:plugin-demo-lint' })).status).toBe(400);

        // 1. Parsed MCP server list returns redacted project-scoped servers only.
        const mcpRes = await request(port, 'GET', '/api/v1/projects/proj-1/agents/durable-1/mcp-servers');
        expect(mcpRes.status).toBe(200);
        expect(mcpRes.body).not.toContain('ghp_1234567890abcdefghij123456');
        expect(mcpRes.body).not.toContain('super-secret-key');
        const mcpJson = JSON.parse(mcpRes.body);
        expect(mcpJson.servers.every((s: { scope: string }) => s.scope === 'project')).toBe(true);
        expect(mcpJson.servers).toEqual(expect.arrayContaining([
          expect.objectContaining({
            name: 'gh',
            scope: 'project',
            args: ['--token', '<redacted>'],
            env: { API_KEY: '<redacted>', MODE: 'fast' },
          }),
        ]));

        // 2. Delete skill refuses managed skills (403) and removes ordinary skills.
        const managedDel = await request(port, 'DELETE', '/api/v1/projects/proj-1/agents/durable-1/skills/managed-only');
        expect(managedDel.status).toBe(403);
        expect(JSON.parse(managedDel.body).error).toBe('managed_skill_refused');
        await expect(fs.promises.stat(managedSkillDir)).resolves.toBeDefined();

        const delRes = await request(port, 'DELETE', '/api/v1/projects/proj-1/agents/durable-1/skills/review');
        expect(delRes.status).toBe(200);
        expect(JSON.parse(delRes.body)).toMatchObject({ deleted: true, skillName: 'review' });
        await expect(fs.promises.stat(skillDir)).rejects.toThrow();

        // 3. Project config breakdown returns provenance with redacted MCP secrets and project-relative paths.
        const breakdownRes = await request(port, 'GET', '/api/v1/projects/proj-1/config-breakdown?knownPluginId=demo');
        expect(breakdownRes.status).toBe(200);
        expect(breakdownRes.body).not.toContain('hidden-project-secret');
        expect(breakdownRes.body).not.toContain(root);
        const breakdownJson = JSON.parse(breakdownRes.body);
        expect(breakdownJson.breakdown.userInstructions).toBe('User rule');
        expect(breakdownJson.breakdown.pluginInstructionBlocks).toHaveLength(1);
        expect(breakdownJson.breakdown.skills).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: 'skill:plugin-demo-lint', value: '.clubhouse/skills/plugin-demo-lint' }),
        ]));
        expect(JSON.parse(breakdownJson.breakdown.mcpServers[0].value).env).toEqual({ SECRET_TOKEN: '<redacted>', OK: '1' });

        // 4. Remove plugin injection item refuses user-owned items (403), refuses stale values (409), and removes valid plugin items.
        const userDenyRes = await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'deny-rule:0', expectedValue: 'Bash(rm -rf *)' });
        expect(userDenyRes.status).toBe(403);
        expect(JSON.parse(userDenyRes.body).error).toBe('not_plugin_item');
        const userSkillRes = await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'skill:my-user-skill', expectedValue: 'my-user-skill' });
        expect(userSkillRes.status).toBe(403);
        expect(JSON.parse(userSkillRes.body).error).toBe('not_plugin_item');
        await expect(fs.promises.stat(userSkillDir)).resolves.toBeDefined();

        const staleRes = await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'skill:plugin-demo-lint', expectedValue: 'wrong-name' });
        expect(staleRes.status).toBe(409);
        expect(JSON.parse(staleRes.body).error).toBe('breakdown_item_stale');

        const removeRes = await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'skill:plugin-demo-lint', expectedValue: 'plugin-demo-lint' });
        expect(removeRes.status).toBe(200);
        expect(JSON.parse(removeRes.body)).toMatchObject({ removed: true, itemId: 'skill:plugin-demo-lint' });
        await expect(fs.promises.stat(sourceSkillDir)).rejects.toThrow();

        // Replaying the same POST now returns 409 breakdown_item_stale.
        const replayRes = await request(port, 'POST', '/api/v1/projects/proj-1/config-breakdown/remove', { itemId: 'skill:plugin-demo-lint', expectedValue: 'plugin-demo-lint' });
        expect(replayRes.status).toBe(409);
        expect(JSON.parse(replayRes.body).error).toBe('breakdown_item_stale');
      } finally {
        await fs.promises.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe('remote plugin agentConfig routes (#4667 PR 3)', () => {
    it('serves all 7 plugin agentConfig routes with pairing checks, traversal refusal and symlink protection', async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'annex-pr3-plugin-'));
      const outside = path.join(root, 'outside');
      const skillsDir = path.join(root, '.clubhouse', 'skills');
      const templatesDir = path.join(root, '.clubhouse', 'agent-templates');
      try {
        await fs.promises.mkdir(outside, { recursive: true });
        await fs.promises.mkdir(skillsDir, { recursive: true });
        await fs.promises.mkdir(templatesDir, { recursive: true });
        await fs.promises.symlink(outside, path.join(skillsDir, 'plugin-demo-link'));
        await fs.promises.symlink(outside, path.join(templatesDir, 'plugin-demo-link'));

        vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj-1', name: 'Project', path: root }] as never);
        vi.mocked(pluginManifestRegistry.getManifest).mockImplementation((id: string) => (
          id === 'demo'
            ? { id: 'demo', permissions: ['agent-config', 'agent-config.permissions', 'agent-config.mcp'] } as never
            : undefined
        ));

        const { port } = await startAndPair();

        // Unpaired callers refused on all 7 routes.
        for (const [method, url, body] of [
          ['PATCH', '/api/v1/projects/proj-1/plugins/demo/agent-defaults', { instructions: 'hi' }],
          ['POST', '/api/v1/projects/proj-1/plugins/demo/managed-parts', { instructions: 'hi' }],
          ['GET', '/api/v1/projects/proj-1/plugins/demo/managed-parts', undefined],
          ['POST', '/api/v1/projects/proj-1/source-skills/plugin-demo-lint', { content: '# lint' }],
          ['DELETE', '/api/v1/projects/proj-1/source-skills/plugin-demo-lint', undefined],
          ['POST', '/api/v1/projects/proj-1/source-agent-templates/plugin-demo-bot', { content: '# bot' }],
          ['DELETE', '/api/v1/projects/proj-1/source-agent-templates/plugin-demo-bot', undefined],
        ] as const) {
          asUnpaired();
          expect([401, 403]).toContain((await request(port, method, url, body)).status);
        }

        // Traversal names, malformed ids, and symlink targets are refused with 400.
        expect((await request(port, 'PATCH', '/api/v1/projects/..%2Fbad/plugins/demo/agent-defaults', { instructions: 'x' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/plugins/..%2Fbad/managed-parts', { instructions: 'x' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/source-skills/..%2Foutside', { content: '# x' })).status).toBe(400);
        expect((await request(port, 'DELETE', '/api/v1/projects/proj-1/source-skills/plugin-demo-link')).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/source-agent-templates/..%2Foutside', { content: '# x' })).status).toBe(400);
        expect((await request(port, 'DELETE', '/api/v1/projects/proj-1/source-agent-templates/plugin-demo-link')).status).toBe(400);

        // Unregistered plugin is refused with 403 plugin_not_authorized.
        const unauthRes = await request(port, 'PATCH', '/api/v1/projects/proj-1/plugins/unknown-plugin/agent-defaults', { instructions: 'nope' });
        expect(unauthRes.status).toBe(403);
        expect(JSON.parse(unauthRes.body).error).toBe('plugin_not_authorized');

        // Plugin defaults write works for an installed plugin declaring required permissions.
        const defaultsRes = await request(port, 'PATCH', '/api/v1/projects/proj-1/plugins/demo/agent-defaults', { instructions: 'Hello from plugin', allow: ['Read(**)'] });
        expect(defaultsRes.status).toBe(200);

        // Source skill write + delete works.
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/source-skills/plugin-demo-lint', { content: '# Lint' })).status).toBe(200);
        expect(await fs.promises.readFile(path.join(skillsDir, 'plugin-demo-lint', 'SKILL.md'), 'utf8')).toBe('# Lint');
        expect((await request(port, 'DELETE', '/api/v1/projects/proj-1/source-skills/plugin-demo-lint')).status).toBe(200);
        await expect(fs.promises.stat(path.join(skillsDir, 'plugin-demo-lint'))).rejects.toThrow();

        // Source agent template write + delete works.
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/source-agent-templates/plugin-demo-bot', { content: '# Bot' })).status).toBe(200);
        expect(await fs.promises.readFile(path.join(templatesDir, 'plugin-demo-bot', 'README.md'), 'utf8')).toBe('# Bot');
        expect((await request(port, 'DELETE', '/api/v1/projects/proj-1/source-agent-templates/plugin-demo-bot')).status).toBe(200);
        await expect(fs.promises.stat(path.join(templatesDir, 'plugin-demo-bot'))).rejects.toThrow();
      } finally {
        await fs.promises.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe('remote legacy-defaults parity routes (#4667)', () => {
    it('serves all 6 legacy-defaults routes with pairing/role checks, secret redaction and non-destructive writes', async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'annex-legacy-defaults-'));
      const wtDir = path.join(root, '.clubhouse', 'agents', 'plain-1');
      try {
        await fs.promises.mkdir(wtDir, { recursive: true });
        await fs.promises.mkdir(path.join(root, '.clubhouse'), { recursive: true });
        await fs.promises.writeFile(
          path.join(root, '.clubhouse', 'settings.json'),
          JSON.stringify({
            agentDefaults: {
              instructions: 'Project legacy rule token=sk-secret1234567890123456',
              permissions: { allow: ['Read(*)'], deny: ['Bash(rm -rf *)'] },
              mcpJson: JSON.stringify({
                mcpServers: {
                  gh: { command: 'npx', args: ['--token', 'ghp_1234567890abcdefghij123456'], env: { API_KEY: 'super-secret-val', MODE: 'fast' } },
                },
              }),
              buildCommand: 'npm run build',
            },
          }),
          'utf8',
        );
        const savedPlain = {
          id: 'durable-plain',
          name: 'Plain One',
          color: 'indigo',
          orchestrator: 'claude-code',
          worktreePath: wtDir,
          createdAt: '2026-01-01T00:00:00.000Z',
        };
        vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj-1', name: 'Project One', path: root }] as never);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([savedPlain] as never);
        vi.mocked(agentConfigModule.getDurableConfig).mockImplementation(async (_p, id) => (id === 'durable-plain' ? savedPlain : null) as never);
        vi.mocked(agentConfigModule.updateDurableConfig).mockResolvedValue(savedPlain as never);
        vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({
          id: 'claude-code',
          displayName: 'Claude Code',
          conventions: {
            configDir: '.claude',
            localInstructionsFile: 'CLAUDE.md',
            legacyInstructionsFile: 'CLAUDE.md',
            localSettingsFile: 'settings.local.json',
            mcpConfigFile: '.mcp.json',
            skillsDir: 'skills',
            agentTemplatesDir: 'agents',
          },
          writeInstructions: async (dir: string, content: string) => {
            await fs.promises.writeFile(path.join(dir, 'CLAUDE.md'), content, 'utf8');
          },
        } as never);

        const { port } = await startAndPair();

        // Unpaired callers refused with 401 on all 6 routes
        const routes: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
          ['GET', '/api/v1/projects/proj-1/legacy-defaults', undefined],
          ['GET', '/api/v1/projects/proj-1/legacy-defaults/import-preview', undefined],
          ['POST', '/api/v1/projects/proj-1/legacy-defaults/import', {}],
          ['GET', '/api/v1/projects/proj-1/agents/durable-plain/legacy-defaults/copy-preview', undefined],
          ['POST', '/api/v1/projects/proj-1/agents/durable-plain/legacy-defaults/copy', {}],
          ['GET', '/api/v1/projects/proj-1/legacy-defaults/new-agent-copy-preview?name=keen-heron', undefined],
        ];
        for (const [method, route, body] of routes) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }

        // Satellite-only peers refused with 403 on all 6 routes
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of routes) {
          const res = await request(port, method, route, body);
          expect(res.status, `satellite ${method} ${route}`).toBe(403);
        }
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // Invalid IDs / query / body / oversized body refused with 400 / 413
        expect((await request(port, 'GET', '/api/v1/projects/..%2Fetc/legacy-defaults')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/projects/proj-1/legacy-defaults?extra=1')).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/legacy-defaults/import', { extra: true })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/projects/proj-1/legacy-defaults/import', { pad: 'x'.repeat(5000) })).status).toBe(413);
        expect((await request(port, 'GET', '/api/v1/projects/proj-1/legacy-defaults/new-agent-copy-preview?name=..%2Fbad')).status).toBe(400);

        // 1. Describe returns redacted summary and never leaks secrets
        const descRes = await request(port, 'GET', '/api/v1/projects/proj-1/legacy-defaults');
        expect(descRes.status).toBe(200);
        expect(descRes.body).not.toContain('ghp_1234567890abcdefghij123456');
        expect(descRes.body).not.toContain('super-secret-val');
        expect(descRes.body).not.toContain('sk-secret1234567890123456');
        expect(JSON.parse(descRes.body)).toMatchObject({
          projectId: 'proj-1',
          summary: expect.objectContaining({ hasValues: true, mcpJsonValid: true }),
        });

        // 2. Preview import (read-only)
        const previewImportRes = await request(port, 'GET', '/api/v1/projects/proj-1/legacy-defaults/import-preview');
        expect(previewImportRes.status).toBe(200);
        expect(JSON.parse(previewImportRes.body)).toMatchObject({
          projectId: 'proj-1',
          preview: expect.objectContaining({ parts: expect.any(Array), notes: expect.any(Array) }),
        });

        // 3. Preview copy into existing plain agent (read-only)
        const previewCopyRes = await request(port, 'GET', '/api/v1/projects/proj-1/agents/durable-plain/legacy-defaults/copy-preview');
        expect(previewCopyRes.status).toBe(200);
        expect(JSON.parse(previewCopyRes.body)).toMatchObject({
          projectId: 'proj-1',
          agentId: 'durable-plain',
          preview: expect.objectContaining({ agentName: 'Plain One', blocked: null }),
        });

        // 4. Preview copy into new agent (read-only)
        const previewNewRes = await request(port, 'GET', '/api/v1/projects/proj-1/legacy-defaults/new-agent-copy-preview?name=keen-heron');
        expect(previewNewRes.status).toBe(200);
        expect(JSON.parse(previewNewRes.body)).toMatchObject({
          projectId: 'proj-1',
          preview: expect.objectContaining({ agentName: 'keen-heron', blocked: null }),
        });

        // 5. Copy into existing plain agent writes to worktree and keeps saved legacy defaults intact
        const copyRes = await request(port, 'POST', '/api/v1/projects/proj-1/agents/durable-plain/legacy-defaults/copy', {});
        expect(copyRes.status).toBe(200);
        expect(JSON.parse(copyRes.body)).toMatchObject({
          projectId: 'proj-1',
          agentId: 'durable-plain',
          result: expect.objectContaining({ agentName: 'Plain One', blocked: null }),
        });
        // 6. Import as parts creates library parts additively and leaves saved legacy defaults untouched
        const importRes = await request(port, 'POST', '/api/v1/projects/proj-1/legacy-defaults/import', {});
        expect(importRes.status).toBe(200);
        expect(JSON.parse(importRes.body)).toMatchObject({
          projectId: 'proj-1',
          result: expect.objectContaining({ created: expect.any(Array), existing: expect.any(Array), notes: expect.any(Array) }),
        });
        const savedAfter = JSON.parse(await fs.promises.readFile(path.join(root, '.clubhouse', 'settings.json'), 'utf8'));
        expect(savedAfter.agentDefaults.buildCommand).toBe('npm run build');
        expect(savedAfter.agentDefaults.instructions).toContain('Project legacy rule');
      } finally {
        await fs.promises.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe('remote connections read parity routes (#4664)', () => {
    it('serves all 8 connection inventory and canvas navigation read routes with pairing, controller-role, validation, and secret redaction', async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'annex-conn-reads-'));
      try {
        const kvDir = path.join(root, '.clubhouse', 'plugin-data-local', 'canvas', 'kv');
        await fs.promises.mkdir(kvDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(kvDir, 'canvas-instances.json'),
          JSON.stringify([{
            id: 'c1',
            name: 'Board One',
            views: [{ id: 'v1', type: 'plugin', pluginWidgetType: 'plugin:browser:webview', metadata: {} }],
          }]),
          'utf8',
        );
        await fs.promises.writeFile(path.join(kvDir, 'canvas-wires.json'), JSON.stringify([]), 'utf8');
        await fs.promises.writeFile(path.join(kvDir, 'canvas-zone-wires.json'), JSON.stringify([]), 'utf8');

        const agent = {
          id: 'agent-nav',
          name: 'Nav Agent',
          color: 'indigo',
          orchestrator: 'claude-code',
          worktreePath: path.join(root, 'wt'),
          parentProjectPath: path.join(root, 'parent'),
          targetProjectPath: path.join(root, 'target'),
          sessionHistory: [{ sessionId: 'sess-1', startedAt: '2026-01-01T00:00:00.000Z' }],
          lastSessionId: 'sess-1',
          quarantinedSessionIds: ['q-1'],
          managed: { source: 'template' },
          mcpConfigs: { gh: { '--token': 'ghp_1234567890abcdefghij123456', '--mode': 'safe' } },
          createdAt: '2026-01-01T00:00:00.000Z',
        };
        vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj-nav', name: 'Nav Proj', path: root }] as never);
        vi.spyOn(projectStore, 'peekProjectsChecked').mockResolvedValue({
          readable: true,
          projects: [{ id: 'proj-nav', name: 'Nav Proj', path: root }] as never,
        });
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([agent] as never);
        vi.mocked(agentConfigModule.peekDurableConfigsChecked).mockResolvedValue({ readable: true, agents: [agent] as never });
        const { groupProjectRegistry } = await import('./group-project-registry');
        vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
        vi.mocked(groupProjectRegistry.peek).mockResolvedValue([]);
        vi.mocked(relationshipBindings.getAllBindings).mockReturnValue([
          { agentId: 'agent-nav', targetId: 'v1', targetKind: 'browser', label: 'Browser' },
        ] as never);

        const { port } = await startAndPair();

        const routes: string[] = [
          '/api/v1/connections/bindings',
          '/api/v1/connections/tool-connections',
          '/api/v1/connections/dispatcher-links',
          '/api/v1/connections/sources?agentId=agent-nav',
          '/api/v1/connections/card-targets?agentId=agent-nav',
          '/api/v1/connections/canvas-targets?kind=browser&targetId=v1',
          '/api/v1/connections/canvas-navigation?kind=browser&targetId=v1&projectId=proj-nav',
          '/api/v1/connections/agent-target?agentId=agent-nav',
        ];

        for (const route of routes) {
          asUnpaired();
          expect((await request(port, 'GET', route)).status, `unpaired GET ${route}`).toBe(401);
        }

        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const route of routes) {
          expect((await request(port, 'GET', route)).status, `satellite GET ${route}`).toBe(403);
        }
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        expect((await request(port, 'GET', '/api/v1/connections/bindings?extra=1')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/connections/sources')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/connections/canvas-targets?kind=plugin&targetId=v1')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/connections/canvas-navigation?kind=browser&targetId=v1&projectId=..%2Fbad')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/connections/agent-target')).status).toBe(400);

        const bindingsRes = await request(port, 'GET', '/api/v1/connections/bindings');
        expect(bindingsRes.status).toBe(200);
        expect(JSON.parse(bindingsRes.body)).toEqual({
          bindings: [{ agentId: 'agent-nav', targetId: 'v1', targetKind: 'browser', label: 'Browser' }],
        });

        const toolConnRes = await request(port, 'GET', '/api/v1/connections/tool-connections');
        expect(toolConnRes.status).toBe(200);
        expect(JSON.parse(toolConnRes.body)).toMatchObject({ pairs: expect.any(Array) });

        const dispLinksRes = await request(port, 'GET', '/api/v1/connections/dispatcher-links');
        expect(dispLinksRes.status).toBe(200);
        expect(JSON.parse(dispLinksRes.body)).toMatchObject({ links: expect.any(Array) });

        const sourcesRes = await request(port, 'GET', '/api/v1/connections/sources?agentId=agent-nav');
        expect(sourcesRes.status).toBe(200);
        expect(JSON.parse(sourcesRes.body)).toMatchObject({ pairs: expect.any(Array), unreadable: expect.any(Array) });

        const targetsRes = await request(port, 'GET', '/api/v1/connections/card-targets?agentId=agent-nav');
        expect(targetsRes.status).toBe(200);
        expect(JSON.parse(targetsRes.body)).toMatchObject({ targets: expect.any(Array), machines: expect.any(Array) });

        const canvasTargetsRes = await request(port, 'GET', '/api/v1/connections/canvas-targets?kind=browser&targetId=v1');
        expect(canvasTargetsRes.status).toBe(200);
        expect(JSON.parse(canvasTargetsRes.body)).toMatchObject({
          stores: expect.arrayContaining([expect.objectContaining({ scope: 'project', projectId: 'proj-nav' })]),
        });

        const canvasNavRes = await request(port, 'GET', '/api/v1/connections/canvas-navigation?kind=browser&targetId=v1&projectId=proj-nav');
        expect(canvasNavRes.status).toBe(200);
        expect(JSON.parse(canvasNavRes.body)).toMatchObject({
          canvases: [expect.objectContaining({ id: 'c1' })],
          wires: [],
          zoneWires: [],
        });

        const agentTargetRes = await request(port, 'GET', '/api/v1/connections/agent-target?agentId=agent-nav');
        expect(agentTargetRes.status).toBe(200);
        expect(agentTargetRes.body).not.toContain('ghp_1234567890abcdefghij123456');
        expect(agentTargetRes.body).not.toContain(root);
        const parsedTarget = JSON.parse(agentTargetRes.body) as { project: Record<string, unknown>; config: Record<string, unknown> };
        expect(parsedTarget).toEqual({
          project: { id: 'proj-nav', name: 'Nav Proj' },
          config: { id: 'agent-nav', name: 'Nav Agent', color: 'indigo', orchestrator: 'claude-code' },
        });
        expect(parsedTarget.project).not.toHaveProperty('path');
        for (const forbidden of [
          'worktreePath', 'parentProjectPath', 'targetProjectPath',
          'sessionHistory', 'lastSessionId', 'quarantinedSessionIds',
          'managed', 'mcpConfigs', 'createdAt',
        ]) {
          expect(parsedTarget.config).not.toHaveProperty(forbidden);
        }

        // Mid-request revocation: revoking controller role during an awaited read withholds private bytes with 403
        let finishPeek!: (value: { readable: true; projects: never[] }) => void;
        vi.spyOn(projectStore, 'peekProjectsChecked').mockImplementationOnce(
          () => new Promise((resolve) => { finishPeek = resolve; }),
        );
        const pendingRevoked = request(port, 'GET', '/api/v1/connections/agent-target?agentId=agent-nav');
        await vi.waitFor(() => expect(finishPeek).toBeTypeOf('function'));
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        finishPeek({ readable: true, projects: [] });
        const revokedRes = await pendingRevoked;
        expect(revokedRes.status).toBe(403);
        expect(revokedRes.body).not.toContain('agent-nav');
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      } finally {
        await fs.promises.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe('remote dispatcher cards, connectable agents and teaching parity routes (#4663)', () => {
    it('serves connectable-agents, agent-cards read/save, and teaching with role checks, validation, secret redaction and mid-request revocation', async () => {
      const connectedAgentsMod = await import('./dispatcher/dispatcher-connected-agents');
      const teachingMod = await import('./dispatcher/dispatcher-teaching');
      const cardSourceMod = await import('./dispatcher/dispatcher-agent-card-source');

      const listSpy = vi.spyOn(connectedAgentsMod, 'listConnectableAgents').mockResolvedValue([
        {
          projectId: 'proj-1',
          projectPath: '/host/secret/path',
          projectName: 'Alpha',
          agentId: 'durable-1',
          name: 'Lead',
          color: 'indigo',
          connected: true,
          purpose: 'Owns API token=sk-secret1234567890123456',
        },
      ]);
      const teachingSpy = vi.spyOn(teachingMod, 'readDispatcherTeaching').mockResolvedValue({
        agents: [
          { id: 'durable-1', name: 'Lead', running: true, purpose: 'Handles ghp_1234567890abcdefghij123456' },
        ],
      });
      const statusFn = vi.fn(async (id: string) => (
        id === 'durable-1'
          ? { state: 'ready' as const, card: { purpose: 'Main purpose', contactWhen: 'Ask when token=sk-secret1234567890123456', owns: 'api/' } }
          : null
      ));
      const saveUserCardFn = vi.fn(async (_id: string, fields: Record<string, string>) => ({
        state: 'ready' as const,
        card: { purpose: 'Main purpose', ...fields },
      }));
      cardSourceMod.setAgentCardSource({ status: statusFn, saveUserCard: saveUserCardFn });

      try {
        const { port } = await startAndPair();
        const routes: Array<['GET' | 'PATCH', string, Record<string, unknown> | undefined]> = [
          ['GET', '/api/v1/dispatcher/connectable-agents', undefined],
          ['GET', '/api/v1/dispatcher/agent-cards/durable-1', undefined],
          ['PATCH', '/api/v1/dispatcher/agent-cards/durable-1', { contactWhen: 'Releases', owns: 'web/' }],
          ['GET', '/api/v1/dispatcher/teaching', undefined],
        ];

        // Unpaired callers refused with 401 on all 4 routes
        for (const [method, route, body] of routes) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }

        // Satellite / non-controller peers refused with 403 on all 4 routes
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of routes) {
          expect((await request(port, method, route, body)).status, `satellite ${method} ${route}`).toBe(403);
        }
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // Invalid IDs / query / body / oversized body refused
        expect((await request(port, 'GET', '/api/v1/dispatcher/connectable-agents?extra=1')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/dispatcher/teaching?extra=1')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/dispatcher/agent-cards/..%2Fetc')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/dispatcher/agent-cards/__proto__')).status).toBe(400);
        expect((await request(port, 'PATCH', '/api/v1/dispatcher/agent-cards/durable-1', { extra: 'bad' })).status).toBe(400);
        expect((await request(port, 'PATCH', '/api/v1/dispatcher/agent-cards/durable-1', { owns: 'x'.repeat(20_000) })).status).toBe(413);

        // 1. Connectable agents: redacts secrets and omits raw host projectPath
        const connRes = await request(port, 'GET', '/api/v1/dispatcher/connectable-agents');
        expect(connRes.status).toBe(200);
        expect(connRes.body).not.toContain('/host/secret/path');
        expect(connRes.body).not.toContain('sk-secret1234567890123456');
        expect(JSON.parse(connRes.body)).toMatchObject({
          agents: [expect.objectContaining({ projectId: 'proj-1', projectName: 'Alpha', agentId: 'durable-1', connected: true })],
        });

        // 2. Get agent card: returns full card view with secrets redacted, null for unknown
        const cardRes = await request(port, 'GET', '/api/v1/dispatcher/agent-cards/durable-1');
        expect(cardRes.status).toBe(200);
        expect(cardRes.body).not.toContain('sk-secret1234567890123456');
        expect(JSON.parse(cardRes.body)).toMatchObject({
          agentId: 'durable-1',
          view: expect.objectContaining({ state: 'ready', card: expect.objectContaining({ owns: 'api/' }) }),
        });
        const missingCardRes = await request(port, 'GET', '/api/v1/dispatcher/agent-cards/unknown-agent');
        expect(missingCardRes.status).toBe(200);
        expect(JSON.parse(missingCardRes.body)).toEqual({ agentId: 'unknown-agent', view: null });

        // 3. Save agent card: delegates to saveAgentCardEdit with cleaned fields and refuses redaction placeholder
        const redactedSave = await request(port, 'PATCH', '/api/v1/dispatcher/agent-cards/durable-1', {
          contactWhen: 'Uses <redacted> key',
        });
        expect(redactedSave.status).toBe(400);
        expect(JSON.parse(redactedSave.body)).toEqual({ error: 'card_contains_redacted_placeholder' });
        expect(saveUserCardFn).not.toHaveBeenCalled();

        const saveRes = await request(port, 'PATCH', '/api/v1/dispatcher/agent-cards/durable-1', {
          contactWhen: 'Releases\nand deploys',
          owns: '  web/  ',
        });
        expect(saveRes.status).toBe(200);
        expect(saveUserCardFn).toHaveBeenCalledWith('durable-1', { contactWhen: 'Releases and deploys', owns: 'web/' });
        expect(JSON.parse(saveRes.body)).toMatchObject({
          agentId: 'durable-1',
          view: expect.objectContaining({ state: 'ready', card: expect.objectContaining({ owns: 'web/' }) }),
        });

        // 4. Teaching: returns teaching agents with secrets redacted
        const teachRes = await request(port, 'GET', '/api/v1/dispatcher/teaching');
        expect(teachRes.status).toBe(200);
        expect(teachRes.body).not.toContain('ghp_1234567890abcdefghij123456');
        expect(JSON.parse(teachRes.body)).toMatchObject({
          teaching: { agents: [expect.objectContaining({ id: 'durable-1', name: 'Lead', running: true })] },
        });

        // 5. Mid-request revocation on read -> 403 authorization_revoked
        listSpy.mockImplementationOnce(async () => {
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return [];
        });
        const revokedRead = await request(port, 'GET', '/api/v1/dispatcher/connectable-agents');
        expect(revokedRead.status).toBe(403);
        expect(JSON.parse(revokedRead.body)).toEqual({ error: 'authorization_revoked' });
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // 6. Mid-request revocation after write commit -> 409 committed
        saveUserCardFn.mockImplementationOnce(async (_id, fields) => {
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { state: 'ready' as const, card: { purpose: 'Main purpose', ...fields } };
        });
        const revokedWrite = await request(port, 'PATCH', '/api/v1/dispatcher/agent-cards/durable-1', { owns: 'api/' });
        expect(revokedWrite.status).toBe(409);
        expect(JSON.parse(revokedWrite.body)).toEqual({
          error: 'dispatcher_parity_committed_connection_changed',
          committed: true,
        });
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      } finally {
        cardSourceMod.setAgentCardSource(null);
        listSpy.mockRestore();
        teachingSpy.mockRestore();
      }
    });
  });

  describe('remote connections guidance & instructions parity routes (#4664)', () => {
    it('serves all 5 guidance, tool-catalog, preview, save and restore-instructions routes with pairing, controller-role, plugin-refusal and validation', async () => {
      const binding = { agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Agent 2' };
      vi.mocked(relationshipBindings.getAllBindings).mockReturnValue([binding] as never);
      vi.mocked(relationshipBindings.getBindingsForAgent).mockImplementation((id: string) => (
        id === 'a1' ? [binding] as never : id === 'plug-agent' ? [{ agentId: 'plug-agent', targetId: 'plug-1', targetKind: 'plugin', label: 'Plugin' }] as never : []
      ));

      const { port } = await startAndPair();

      const routes: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
        ['GET', '/api/v1/connections/guidance?agentId=a1&targetId=a2', undefined],
        ['GET', '/api/v1/connections/guidance/tool-catalog?agentId=a1&targetId=a2', undefined],
        ['POST', '/api/v1/connections/guidance/preview', { agentId: 'a1', targetId: 'a2', instructions: { '*': 'Be brief' } }],
        ['POST', '/api/v1/connections/guidance', { agentId: 'a1', targetId: 'a2', request: { instructions: { '*': 'Be brief' }, revision: 'rev-1' } }],
        ['POST', '/api/v1/connections/instructions', { agentId: 'a1', targetId: 'a2', instructions: { '*': 'Restored' } }],
      ];

      for (const [method, route, body] of routes) {
        asUnpaired();
        expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
      }

      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [method, route, body] of routes) {
        expect((await request(port, method, route, body)).status, `satellite ${method} ${route}`).toBe(403);
      }
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

      // Invalid query / body / oversized body / plugin binding refused
      expect((await request(port, 'GET', '/api/v1/connections/guidance?agentId=a1')).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/connections/guidance/preview', { agentId: 'a1', targetId: 'a2', instructions: { '*': 'x' }, extra: true })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/connections/instructions', { agentId: 'plug-agent', targetId: 'plug-1', instructions: { '*': 'no' } })).status).toBe(403);
      expect((await request(port, 'POST', '/api/v1/connections/guidance', { agentId: 'plug-agent', targetId: 'plug-1', request: { instructions: { '*': 'no' }, revision: 'r1' } })).status).toBe(403);

      // Guidance read, tool catalog, preview, save, and restore instructions
      const guidanceRes = await request(port, 'GET', '/api/v1/connections/guidance?agentId=a1&targetId=a2');
      expect(guidanceRes.status).toBe(200);
      const snapshot = JSON.parse(guidanceRes.body) as { revision: string; agentId: string; targetId: string };
      expect(snapshot).toMatchObject({ agentId: 'a1', targetId: 'a2', revision: expect.any(String) });

      const catalogRes = await request(port, 'GET', '/api/v1/connections/guidance/tool-catalog?agentId=a1&targetId=a2');
      expect(catalogRes.status).toBe(200);
      expect(JSON.parse(catalogRes.body)).toMatchObject({ state: expect.any(String), tools: expect.any(Array) });

      const previewRes = await request(port, 'POST', '/api/v1/connections/guidance/preview', {
        agentId: 'a1',
        targetId: 'a2',
        instructions: { '*': 'Be brief' },
      });
      expect(previewRes.status).toBe(200);
      expect(JSON.parse(previewRes.body)).toMatchObject({ descriptions: expect.any(Object) });

      const saveRes = await request(port, 'POST', '/api/v1/connections/guidance', {
        agentId: 'a1',
        targetId: 'a2',
        request: { instructions: { '*': 'Be brief' }, revision: snapshot.revision },
      });
      expect(saveRes.status).toBe(200);
      const savedSnap = JSON.parse(saveRes.body) as { revision: string; agentId: string; targetId: string };
      expect(savedSnap).toMatchObject({ agentId: 'a1', targetId: 'a2', instructions: { '*': 'Be brief' } });

      // Fix 7: control characters in instruction keys are rejected with 400, while valid >512 KiB guidance payloads succeed.
      expect((await request(port, 'POST', '/api/v1/connections/guidance', {
        agentId: 'a1',
        targetId: 'a2',
        request: { instructions: { 'bad\nkey': 'x' }, revision: savedSnap.revision },
      })).status).toBe(400);
      const largeInstructions: Record<string, string> = {};
      for (let i = 0; i < 10; i++) largeInstructions[`tool_${i}`] = 'a'.repeat(60_000);
      const largeSaveRes = await request(port, 'POST', '/api/v1/connections/guidance', {
        agentId: 'a1',
        targetId: 'a2',
        request: { instructions: largeInstructions, revision: savedSnap.revision },
      });
      expect(largeSaveRes.status).toBe(200);

      const instrRes = await request(port, 'POST', '/api/v1/connections/instructions', {
        agentId: 'a1',
        targetId: 'a2',
        instructions: { '*': 'Restored' },
      });
      expect(instrRes.status).toBe(200);
      expect(relationshipBindings.restoreInstructions).toHaveBeenCalledWith('a1', 'a2', { '*': 'Restored' });
    });
  });

  describe('remote connections card, two-way, tools, wake and source-removal parity routes (#4664)', () => {
    it('enforces pairing, controller-role, plugin refusal and validation on all 5 connection mutation routes', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      vi.mocked(relationshipBindings.getAllBindings).mockReturnValue([
        { agentId: 'a1', targetId: 'v1', targetKind: 'browser', label: 'Browser' },
      ] as never);
      vi.mocked(relationshipBindings.getBindingsForAgent).mockImplementation((id: string) => (
        id === 'a1'
          ? [{ agentId: 'a1', targetId: 'v1', targetKind: 'browser', label: 'Browser' }] as never
          : id === 'plug-agent'
            ? [{ agentId: 'plug-agent', targetId: 'plug-1', targetKind: 'plugin', label: 'Plugin' }] as never
            : []
      ));

      const { port } = await startAndPair();

      const routes: Array<[string, Record<string, unknown>]> = [
        ['/api/v1/connections/card', { agentId: 'a1', targetId: 'a2', targetKind: 'agent', twoWay: false, allow: [], allowBack: [] }],
        ['/api/v1/connections/make-two-way', { fromAgentId: 'a1', toAgentId: 'a2' }],
        ['/api/v1/connections/disabled-tools', { agentId: 'a1', targetId: 'v1', disabledTools: ['navigate'] }],
        ['/api/v1/connections/local-wake', { fromAgentId: 'a1', toAgentId: 'a2', on: true }],
        ['/api/v1/connections/sources/remove', { agentId: 'a1', targetId: 'a2', kind: 'canvas' }],
      ];

      for (const [route, body] of routes) {
        asUnpaired();
        expect((await request(port, 'POST', route, body)).status, `unpaired POST ${route}`).toBe(401);
      }

      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [route, body] of routes) {
        expect((await request(port, 'POST', route, body)).status, `satellite POST ${route}`).toBe(403);
      }
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

      // Invalid payloads and plugin binding refused
      expect((await request(port, 'POST', '/api/v1/connections/card', { agentId: 'a1', extra: 1 })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/connections/make-two-way', { fromAgentId: 'a1' })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/connections/local-wake', { fromAgentId: 'a1', toAgentId: 'a2', on: 'yes' })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/connections/disabled-tools', { agentId: 'plug-agent', targetId: 'plug-1', disabledTools: [] })).status).toBe(403);

      // Non-agent binding disabled tools succeeds through applyConnectionTools -> bindingManager.setDisabledTools
      // Fix 4: assert currentSettingsOrigin() carries the paired controller's exact surface and actorId fingerprint.
      const observedOrigins: Array<ReturnType<typeof currentSettingsOrigin>> = [];
      vi.mocked(relationshipBindings.setDisabledTools).mockImplementation(() => {
        observedOrigins.push(currentSettingsOrigin());
      });
      const toolsRes = await request(port, 'POST', '/api/v1/connections/disabled-tools', {
        agentId: 'a1',
        targetId: 'v1',
        disabledTools: ['navigate'],
      });
      expect(toolsRes.status).toBe(200);
      expect(relationshipBindings.setDisabledTools).toHaveBeenCalledWith('a1', 'v1', ['navigate']);

      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' } as never);
      const mobileToolsRes = await request(port, 'POST', '/api/v1/connections/disabled-tools', {
        agentId: 'a1',
        targetId: 'v1',
        disabledTools: ['navigate'],
      });
      expect(mobileToolsRes.status).toBe(200);
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      expect(observedOrigins).toEqual([
        { surface: 'annex_desktop', actorId: TEST_CONTROLLER.fingerprint },
        { surface: 'mobile', actorId: TEST_CONTROLLER.fingerprint },
      ]);

      // Removing a canvas source returns the exact local structured refusal result
      const removeCanvasRes = await request(port, 'POST', '/api/v1/connections/sources/remove', {
        agentId: 'a1',
        targetId: 'a2',
        kind: 'canvas',
      });
      expect(removeCanvasRes.status).toBe(200);
      expect(JSON.parse(removeCanvasRes.body)).toEqual({ ok: false, error: 'Remove a canvas connection on its canvas.' });

      // Oversized body refused with 413
      expect((await request(port, 'POST', '/api/v1/connections/make-two-way', { fromAgentId: 'a1', toAgentId: 'x'.repeat(70_000) })).status).toBe(413);
    });
  });

  describe('remote connections cross-machine tools/sources and canvas wire bind/unbind parity routes (#4664)', () => {
    it('serves remote-tools, remove-remote-source, bind and unbind with pairing, controller-role, plugin-refusal and validation', async () => {
      vi.mocked(relationshipBindings.getAllBindings).mockReturnValue([]);
      vi.mocked(relationshipBindings.getBindingsForAgent).mockImplementation((id: string) => (
        id === 'plug-agent'
          ? [{ agentId: 'plug-agent', targetId: 'plug-1', targetKind: 'plugin', label: 'Plugin' }] as never
          : []
      ));
      vi.mocked(relationshipBindings.bind).mockReturnValue(true as never);

      const { port } = await startAndPair();
      const peerFp = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';

      const routes: Array<[string, Record<string, unknown>]> = [
        ['/api/v1/connections/remote-tools', { agentId: 'a1', address: `a2@${peerFp}`, outgoing: true, disabledTools: ['read_output'] }],
        ['/api/v1/connections/remote-sources/remove', { agentId: 'a1', address: `a2@${peerFp}`, kind: 'card_link' }],
        ['/api/v1/connections/bind', { agentId: 'a1', target: { targetId: 'v1', targetKind: 'browser', label: 'Browser' } }],
        ['/api/v1/connections/unbind', { agentId: 'a1', targetId: 'v1' }],
      ];

      for (const [route, body] of routes) {
        asUnpaired();
        expect((await request(port, 'POST', route, body)).status, `unpaired POST ${route}`).toBe(401);
      }

      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [route, body] of routes) {
        expect((await request(port, 'POST', route, body)).status, `satellite POST ${route}`).toBe(403);
      }
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

      // Invalid payloads and plugin bindings refused
      expect((await request(port, 'POST', '/api/v1/connections/remote-sources/remove', { agentId: 'a1', address: `a2@${peerFp}`, kind: 'canvas' })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/connections/bind', { agentId: 'a1', target: { targetId: 'p1', targetKind: 'plugin', label: 'P' } })).status).toBe(403);
      expect((await request(port, 'POST', '/api/v1/connections/unbind', { agentId: 'plug-agent', targetId: 'plug-1' })).status).toBe(403);
      expect((await request(port, 'POST', '/api/v1/connections/bind', { agentId: 'a1', target: { targetId: 'v1', targetKind: 'browser', label: 'Browser' }, cause: 'bogus' })).status).toBe(400);

      // Bind and unbind a browser canvas wire succeed
      const bindRes = await request(port, 'POST', '/api/v1/connections/bind', {
        agentId: 'a1',
        target: { targetId: 'v1', targetKind: 'browser', label: 'Browser' },
      });
      expect(bindRes.status).toBe(200);
      expect(relationshipBindings.bind).toHaveBeenCalledWith('a1', { targetId: 'v1', targetKind: 'browser', label: 'Browser' });

      const unbindRes = await request(port, 'POST', '/api/v1/connections/unbind', {
        agentId: 'a1',
        targetId: 'v1',
      });
      expect(unbindRes.status).toBe(200);
      expect(JSON.parse(unbindRes.body)).toEqual({ kept: false });
      expect(relationshipBindings.unbind).toHaveBeenCalledWith('a1', 'v1');

      // Remote-tools on unconnected cross-machine direction returns structured 409 refusal
      const remoteToolsRes = await request(port, 'POST', '/api/v1/connections/remote-tools', {
        agentId: 'a1',
        address: `a2@${peerFp}`,
        outgoing: true,
        disabledTools: ['read_output'],
      });
      expect(remoteToolsRes.status).toBe(409);
      expect(JSON.parse(remoteToolsRes.body)).toMatchObject({ error: 'set_remote_tools_refused' });
    });
  });

  describe('remote dispatcher first-run setup parity routes (#4663)', () => {
    it('serves check-behavior, setup status, complete setup and try-personality with role checks, validation, secret redaction and mid-request revocation', async () => {
      const setupMod = await import('./dispatcher/dispatcher-setup');
      const setupState = {
        ...DISPATCHER_OFF,
        enabled: true,
        savedOn: true,
        offReason: null,
        agentId: 'disp-work',
        chatAgentId: 'disp-chat',
        path: '/host/secret/dispatcher',
        chatPath: '/host/secret/dispatcher-chat',
        config: {
          id: 'disp-work',
          name: 'Helper',
          color: 'indigo',
          orchestrator: 'claude-code' as const,
          worktreePath: '/host/secret/worktree',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        setup: { status: 'done' as const, upgrade: false },
      };

      const checkSpy = vi.spyOn(setupMod, 'checkDispatcherBehavior').mockResolvedValue({ ready: true });
      const trySpy = vi.spyOn(setupMod, 'tryDispatcherPersonality').mockResolvedValue({
        ok: true,
        text: 'Reply without sk-secret1234567890123456',
      });
      const statusSpy = vi.spyOn(dispatcherMetadataService, 'setDispatcherSetupStatus').mockResolvedValue({
        ...setupState,
        setup: { status: 'later', upgrade: false },
      });
      const completeSpy = vi.spyOn(dispatcherMetadataService, 'completeDispatcherSetup').mockResolvedValue(setupState);

      try {
        const { port } = await startAndPair();
        const validComplete = {
          name: 'Helper',
          color: 'indigo',
          provider: 'claude-code',
          behavior: 'standard',
          personality: { preset: 'concise', text: 'Keep it brief.' },
        };
        const validTry = {
          name: 'Helper',
          provider: 'claude-code',
          behavior: 'standard',
          personality: { preset: 'concise', text: 'Keep it brief.' },
        };
        const routes: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
          ['GET', '/api/v1/dispatcher/setup/check-behavior?provider=claude-code&level=standard', undefined],
          ['POST', '/api/v1/dispatcher/setup/status', { status: 'later' }],
          ['POST', '/api/v1/dispatcher/setup/complete', validComplete],
          ['POST', '/api/v1/dispatcher/setup/try-personality', validTry],
        ];

        // Unpaired -> 401 on all 4 routes
        for (const [method, route, body] of routes) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }

        // Satellite / non-controller -> 403 on all 4 routes
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of routes) {
          expect((await request(port, method, route, body)).status, `satellite ${method} ${route}`).toBe(403);
        }
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // Validation errors -> 400 / 413
        expect((await request(port, 'GET', '/api/v1/dispatcher/setup/check-behavior?provider=claude-code&level=bogus')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/dispatcher/setup/check-behavior?provider=claude-code&level=standard&extra=1')).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/setup/status', { status: 'pending' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/setup/status', { status: 'done', extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/setup/complete', { ...validComplete, name: '   ' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/setup/complete', { ...validComplete, extra: true })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/setup/try-personality', { ...validTry, behavior: 'invalid' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/setup/try-personality', { ...validTry, pad: 'x'.repeat(20_000) })).status).toBe(413);

        // 1. Check behavior
        const checkRes = await request(port, 'GET', '/api/v1/dispatcher/setup/check-behavior?provider=claude-code&level=standard');
        expect(checkRes.status).toBe(200);
        expect(checkSpy).toHaveBeenCalledWith('claude-code', 'standard');
        expect(JSON.parse(checkRes.body)).toEqual({ provider: 'claude-code', level: 'standard', auto: { ready: true } });

        // 2. Set setup status: omits raw host paths
        const statusRes = await request(port, 'POST', '/api/v1/dispatcher/setup/status', { status: 'later' });
        expect(statusRes.status).toBe(200);
        expect(statusRes.body).not.toContain('/host/secret/');
        expect(statusSpy).toHaveBeenCalledWith('later');
        expect(JSON.parse(statusRes.body)).toMatchObject({
          state: expect.objectContaining({ enabled: true, setup: { status: 'later', upgrade: false } }),
        });

        // 3. Complete setup: omits raw host paths and delegates cleaned input
        const completeRes = await request(port, 'POST', '/api/v1/dispatcher/setup/complete', validComplete);
        expect(completeRes.status).toBe(200);
        expect(completeRes.body).not.toContain('/host/secret/');
        expect(completeSpy).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'Helper', color: 'indigo', provider: 'claude-code', behavior: 'standard' }),
          { assertCurrent: expect.any(Function) },
        );
        expect(JSON.parse(completeRes.body)).toMatchObject({
          state: expect.objectContaining({
            enabled: true,
            setup: { status: 'done', upgrade: false },
            identity: { name: 'Helper', color: 'indigo', emoji: null, hasImageIcon: false },
          }),
        });

        // 4. Try personality: redacts secrets in model reply and enforces 1 concurrent run per peer (429)
        const tryRes = await request(port, 'POST', '/api/v1/dispatcher/setup/try-personality', validTry);
        expect(tryRes.status).toBe(200);
        expect(tryRes.body).not.toContain('sk-secret1234567890123456');
        expect(JSON.parse(tryRes.body)).toMatchObject({ result: { ok: true, text: expect.any(String) } });

        let releaseTry!: (value: { ok: true; text: string }) => void;
        let enteredTry!: () => void;
        const tryStarted = new Promise<void>((resolve) => { enteredTry = resolve; });
        trySpy.mockImplementationOnce(() => {
          enteredTry();
          return new Promise((resolve) => { releaseTry = resolve; });
        });
        const firstTryReq = request(port, 'POST', '/api/v1/dispatcher/setup/try-personality', validTry);
        await tryStarted;
        const secondTryReq = await request(port, 'POST', '/api/v1/dispatcher/setup/try-personality', validTry);
        expect(secondTryReq.status).toBe(429);
        expect(JSON.parse(secondTryReq.body)).toEqual({ error: 'try_in_progress' });
        releaseTry({ ok: true, text: 'done' });
        expect((await firstTryReq).status).toBe(200);

        // 5. Mid-request revocation on try-personality -> 403
        trySpy.mockImplementationOnce(async () => {
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { ok: true, text: 'late output' };
        });
        const revokedTry = await request(port, 'POST', '/api/v1/dispatcher/setup/try-personality', validTry);
        expect(revokedTry.status).toBe(403);
        expect(revokedTry.body).not.toContain('late output');
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // 6. Mid-request revocation after complete-setup commit -> 409 committed
        completeSpy.mockImplementationOnce(async () => {
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return setupState;
        });
        const revokedComplete = await request(port, 'POST', '/api/v1/dispatcher/setup/complete', validComplete);
        expect(revokedComplete.status).toBe(409);
        expect(JSON.parse(revokedComplete.body)).toEqual({
          error: 'dispatcher_parity_committed_connection_changed',
          committed: true,
        });
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      } finally {
        checkSpy.mockRestore();
        trySpy.mockRestore();
        statusSpy.mockRestore();
        completeSpy.mockRestore();
      }
    });
  });

  describe('remote dispatcher lead and follower parity routes (#4663)', () => {
    it('serves get-lead, set-lead, take-back, follow-again and queue-for-lead with role checks, validation, secret redaction and mid-request revocation', async () => {
      const leadMod = await import('./dispatcher-federation-lead');
      const outboxMod = await import('./dispatcher-lead-outbox');
      const newsMod = await import('./dispatcher-follower-news');

      const followingState = {
        available: true,
        canChoose: true,
        role: 'follower' as const,
        lead: { machine: 'fp-lead', name: 'Studio', self: false, online: false, dispatcherOn: true },
        choices: [
          { machine: 'fp-self', name: 'Laptop', self: true, online: true, dispatcherOn: true },
          { machine: 'fp-lead', name: 'Studio', self: false, online: false, dispatcherOn: true },
        ],
        confirmedBy: ['Studio'],
        waitingOn: [],
        clearedFor: null,
        changedByName: 'Laptop',
        changedAt: '2026-12-06T00:00:00.000Z',
        following: true,
        tookBack: false,
        leadLastSeen: '2026-12-06T00:00:00.000Z',
        outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null },
        localNews: { count: 0, needsUser: false },
      };

      let currentLead = { ...followingState };
      const getLeadSpy = vi.spyOn(leadMod, 'getLeadState').mockImplementation(() => currentLead);
      const outboxStateSpy = vi.spyOn(outboxMod, 'leadOutboxState').mockReturnValue({
        waiting: 1,
        oldestAt: '2026-12-06T00:00:00.000Z',
        expired: 0,
        failed: null,
        held: [{ id: 'h1', machine: 'fp-old', text: 'Held sk-secret1234567890123456', queuedAt: '2026-12-06T00:00:00.000Z' }],
      });
      const newsSpy = vi.spyOn(newsMod, 'localNewsState').mockReturnValue({ count: 1, needsUser: true });
      const chooseSpy = vi.spyOn(leadMod, 'chooseLead').mockResolvedValue({
        v: 1, lead: 'fp-lead', rev: 2, changedAt: '2026-12-06T00:00:00.000Z', by: 'fp-self',
      });
      const takeBackSpy = vi.spyOn(leadMod, 'takeBackFromLead').mockImplementation(async () => {
        currentLead = { ...currentLead, following: false, tookBack: true };
      });
      const followAgainSpy = vi.spyOn(leadMod, 'followLeadAgain').mockImplementation(async () => {
        currentLead = { ...currentLead, following: true, tookBack: false };
      });
      const queueSpy = vi.spyOn(outboxMod, 'queueForLead').mockResolvedValue({ id: 'msg-1' });

      try {
        const { port } = await startAndPair();
        const routes: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
          ['GET', '/api/v1/dispatcher/lead', undefined],
          ['POST', '/api/v1/dispatcher/lead', { machine: 'fp-lead' }],
          ['POST', '/api/v1/dispatcher/lead/take-back', {}],
          ['POST', '/api/v1/dispatcher/lead/follow-again', {}],
          ['POST', '/api/v1/dispatcher/lead/outbox', { text: 'Please check builds' }],
        ];

        // Unpaired -> 401 on all 5 routes
        for (const [method, route, body] of routes) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }

        // Satellite / non-controller -> 403 on all 5 routes
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of routes) {
          expect((await request(port, method, route, body)).status, `satellite ${method} ${route}`).toBe(403);
        }
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // Validation errors -> 400 / 413
        expect((await request(port, 'GET', '/api/v1/dispatcher/lead?extra=1')).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/lead', { machine: '' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/lead', { machine: 'a@b' })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/lead', { machine: null, extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/lead/take-back', { extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/lead/follow-again', { extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/lead/outbox', { text: 123 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/lead/outbox', { text: 'a'.repeat(64_001) })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/dispatcher/lead/outbox', { text: 'x'.repeat(400_000) })).status).toBe(413);

        // 1. Get lead: includes outbox & localNews and redacts secrets in held text
        const getRes = await request(port, 'GET', '/api/v1/dispatcher/lead');
        expect(getRes.status).toBe(200);
        expect(getRes.body).not.toContain('sk-secret1234567890123456');
        expect(JSON.parse(getRes.body)).toMatchObject({
          lead: expect.objectContaining({ role: 'follower', following: true, localNews: { count: 1, needsUser: true } }),
        });

        // 2. Set lead (machine or null)
        const setRes = await request(port, 'POST', '/api/v1/dispatcher/lead', { machine: 'fp-lead' });
        expect(setRes.status).toBe(200);
        expect(chooseSpy).toHaveBeenCalledWith('fp-lead');
        const clearRes = await request(port, 'POST', '/api/v1/dispatcher/lead', { machine: null });
        expect(clearRes.status).toBe(200);
        expect(chooseSpy).toHaveBeenCalledWith(null);

        // 3. Take back
        const takeRes = await request(port, 'POST', '/api/v1/dispatcher/lead/take-back', {});
        expect(takeRes.status).toBe(200);
        expect(takeBackSpy).toHaveBeenCalledTimes(1);
        expect(JSON.parse(takeRes.body)).toMatchObject({ lead: { following: false, tookBack: true } });

        // Queue while not following -> 409 not_following_lead
        const notFollowingRes = await request(port, 'POST', '/api/v1/dispatcher/lead/outbox', { text: 'hello' });
        expect(notFollowingRes.status).toBe(409);
        expect(queueSpy).not.toHaveBeenCalled();

        // 4. Follow again
        const followRes = await request(port, 'POST', '/api/v1/dispatcher/lead/follow-again', {});
        expect(followRes.status).toBe(200);
        expect(followAgainSpy).toHaveBeenCalledTimes(1);
        expect(JSON.parse(followRes.body)).toMatchObject({ lead: { following: true, tookBack: false } });

        // 5. Queue for lead (including 64,000 CJK chars ~192 KiB UTF-8, matching local IPC cap)
        const queueRes = await request(port, 'POST', '/api/v1/dispatcher/lead/outbox', { text: 'Please check builds' });
        expect(queueRes.status).toBe(200);
        expect(queueSpy).toHaveBeenCalledWith('fp-lead', 'Please check builds');
        expect(JSON.parse(queueRes.body)).toEqual({ id: 'msg-1' });

        const cjkText = '漢'.repeat(64_000);
        const cjkRes = await request(port, 'POST', '/api/v1/dispatcher/lead/outbox', { text: cjkText });
        expect(cjkRes.status).toBe(200);
        expect(queueSpy).toHaveBeenCalledWith('fp-lead', cjkText);

        // 6x JSON-escaped control chars (~384 KiB JSON) also admitted cleanly
        const escapedText = '\u0001'.repeat(64_000);
        const escapedRes = await request(port, 'POST', '/api/v1/dispatcher/lead/outbox', { text: escapedText });
        expect(escapedRes.status).toBe(200);
        expect(queueSpy).toHaveBeenCalledWith('fp-lead', escapedText);

        // 6. Mid-request revocation after set-lead, take-back and follow-again commits -> 409 committed
        chooseSpy.mockImplementationOnce(async () => {
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { v: 1, lead: 'fp-lead', rev: 3, changedAt: '2026-12-06T00:00:00.000Z', by: 'fp-self' };
        });
        const revokedSet = await request(port, 'POST', '/api/v1/dispatcher/lead', { machine: 'fp-lead' });
        expect(revokedSet.status).toBe(409);
        expect(JSON.parse(revokedSet.body)).toEqual({
          error: 'dispatcher_parity_committed_connection_changed',
          committed: true,
        });
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        takeBackSpy.mockImplementationOnce(async () => {
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        });
        const revokedTakeBack = await request(port, 'POST', '/api/v1/dispatcher/lead/take-back', {});
        expect(revokedTakeBack.status).toBe(409);
        expect(JSON.parse(revokedTakeBack.body)).toEqual({
          error: 'dispatcher_parity_committed_connection_changed',
          committed: true,
        });
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        followAgainSpy.mockImplementationOnce(async () => {
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        });
        const revokedFollowAgain = await request(port, 'POST', '/api/v1/dispatcher/lead/follow-again', {});
        expect(revokedFollowAgain.status).toBe(409);
        expect(JSON.parse(revokedFollowAgain.body)).toEqual({
          error: 'dispatcher_parity_committed_connection_changed',
          committed: true,
        });
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // 7. Real chooseLead non-member refusal maps through to 409 lead_choice_refused and writes nothing
        chooseSpy.mockRestore();
        const recordBefore = leadMod.leadRecord();
        vi.mocked(annexIdentity.getIdentity).mockReturnValue({
          publicKey: 'fixture',
          privateKey: 'fixture',
          fingerprint: '11:22:33:44:55:66',
          createdAt: '2026-01-01',
        });
        vi.mocked(annexPeers.listPeers).mockReturnValue([
          TEST_CONTROLLER as never,
          {
            fingerprint: 'aa:bb:cc:dd:ee:ff',
            alias: 'Studio',
            role: 'member',
            kind: 'desktop',
            tlsCertificateFingerprint: 'aa:bb:cc:dd:ee:ff',
            tlsCertificatePem: '-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----',
            pairedAt: '2026-01-01T00:00:00.000Z',
            lastSeen: '2026-01-01T00:00:00.000Z',
          } as never,
        ]);
        const nonMemberRes = await request(port, 'POST', '/api/v1/dispatcher/lead', { machine: 'not-in-network-fp' });
        expect(nonMemberRes.status).toBe(409);
        expect(JSON.parse(nonMemberRes.body)).toEqual({
          error: 'lead_choice_refused',
          message: 'That computer isn’t in this Annex Network.',
        });
        expect(leadMod.leadRecord()).toEqual(recordBefore);
      } finally {
        getLeadSpy.mockRestore();
        outboxStateSpy.mockRestore();
        newsSpy.mockRestore();
        chooseSpy.mockRestore();
        takeBackSpy.mockRestore();
        followAgainSpy.mockRestore();
        queueSpy.mockRestore();
      }
    });
  });

  describe('remote chat local image import and handshake retry routes (#4668)', () => {
    const TINY_PNG = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
      + '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );

    it('enforces mTLS, controlsThisMachine, withSettingsSurface, strict keys/caps, commit-time revocation and log privacy', async () => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'annex-chat-4668-'));
      const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'annex-chat-outside-'));
      const origGetPath = app.getPath.bind(app);
      const userDataSpy = vi.spyOn(app, 'getPath').mockImplementation((name) => (name === 'userData' ? path.join(root, 'userData') : origGetPath(name)));
      const agentId = 'durable_chat_4668';
      const projectDir = path.join(root, 'project');
      await fs.promises.mkdir(projectDir, { recursive: true });
      const { agentMediaDir } = await import('./agent-runtime/chat-transcript');
      await fs.promises.mkdir(path.dirname(agentMediaDir(agentId)), { recursive: true });
      const outsidePng = path.join(outside, 'PRIVATE_CHAT_IMAGE.png');
      await fs.promises.writeFile(outsidePng, TINY_PNG);

      try {
        vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj-chat', name: 'ChatProj', path: projectDir }] as never);
        vi.mocked(agentConfigModule.listDurable).mockReturnValue([
          { id: agentId, name: 'Chat Agent', color: 'blue', createdAt: '2026-01-01T00:00:00Z' },
        ] as never);
        vi.mocked(agentConfigModule.getDurableConfig).mockResolvedValue({
          id: agentId, name: 'Chat Agent', color: 'blue', createdAt: '2026-01-01T00:00:00Z',
        } as never);
        vi.mocked(getExperimentalSettings).mockReturnValue({});

        const { port } = await startAndPair();
        const importPath = `/api/v1/mobile/agents/${agentId}/import-local-image`;
        const retryPath = `/api/v1/mobile/agents/${agentId}/retry-handshake`;

        // 1. Unpaired refused (mobile mTLS routes return 403)
        asUnpaired();
        expect((await request(port, 'POST', importPath, { src: outsidePng })).status).toBe(403);
        asUnpaired();
        expect((await request(port, 'POST', retryPath, {})).status).toBe(403);

        // 2. Satellite-only & networkPending peers refused with 403 peer_role_not_allowed
        for (const badPeer of [
          { ...TEST_CONTROLLER, role: 'satellite' },
          { ...TEST_CONTROLLER, role: 'controller', networkPending: true },
        ]) {
          vi.mocked(annexPeers.getPeer).mockReturnValue(badPeer as never);
          const r1 = await request(port, 'POST', importPath, { src: outsidePng });
          const r2 = await request(port, 'POST', retryPath, {});
          expect(r1.status).toBe(403);
          expect(JSON.parse(r1.body)).toMatchObject({ error: 'peer_role_not_allowed' });
          expect(r2.status).toBe(403);
          expect(JSON.parse(r2.body)).toMatchObject({ error: 'peer_role_not_allowed' });
        }
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // 3. Query params, bad agent id, extra body keys, oversized bodies refused
        expect((await request(port, 'POST', `${importPath}?extra=1`, { src: outsidePng })).status).toBe(400);
        expect((await request(port, 'POST', `${retryPath}?extra=1`, {})).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/mobile/agents/..%2Fetc/import-local-image', { src: outsidePng })).status).toBe(400);
        expect((await request(port, 'POST', importPath, { src: outsidePng, principal: 'spoof' })).status).toBe(400);
        expect((await request(port, 'POST', retryPath, { projectPath: '/etc' })).status).toBe(400);
        expect((await request(port, 'POST', importPath, { src: 'x'.repeat(9000) })).status).toBe(413);
        expect((await request(port, 'POST', retryPath, { pad: 'x'.repeat(2000) })).status).toBe(413);

        // 4. 6x JSON-escaped 1024-char src (6,154 UTF-8 bytes) fits within the 8 KiB body cap (not 413)
        const escapedPayload = { src: '\u0001'.repeat(1024) };
        expect(Buffer.byteLength(JSON.stringify(escapedPayload), 'utf8')).toBeGreaterThan(6000);
        const escapedRes = await request(port, 'POST', importPath, escapedPayload);
        expect(escapedRes.status).toBe(200);
        expect(JSON.parse(escapedRes.body)).toEqual({ version: 1, ok: false, reason: 'missing' });

        // 5. Successful import outside project root (no root confinement) and no path/bytes in appLog
        vi.mocked(appLog).mockClear();
        const okImport = await request(port, 'POST', importPath, { src: outsidePng });
        expect(okImport.status).toBe(200);
        const importedBody = JSON.parse(okImport.body) as { version: number; ok: boolean; mediaRef: string; mimeType: string; width: number; height: number };
        expect(importedBody).toMatchObject({ version: 1, ok: true, mimeType: 'image/png', width: 1, height: 1 });
        expect(importedBody.mediaRef).toMatch(/^[a-f0-9]{64}\.png$/);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_CHAT_IMAGE');

        // 6. Retry handshake sets withSettingsSurface origin, ignores remote paths, and handles mid-await + post-commit revocation
        let observedOrigin: unknown;
        vi.mocked(retryAgentHandshake).mockImplementationOnce(async (resolvedProjectPath, resolvedAgentId, fence) => {
          observedOrigin = currentSettingsOrigin();
          expect(resolvedProjectPath).toBe(projectDir);
          expect(resolvedAgentId).toBe(agentId);
          fence?.beforeDispatch?.();
          fence?.beforeCommit?.();
          fence?.onCommitted?.();
          return { status: 'passed', driver: 'codex_app_server', cliVersion: '0.166.0', contextId: 'deadbeef', message: 'Handshake passed.' };
        });
        const okRetry = await request(port, 'POST', retryPath, {});
        expect(okRetry.status).toBe(200);
        expect(JSON.parse(okRetry.body)).toEqual({
          version: 1, status: 'passed', driver: 'codex_app_server', cliVersion: '0.166.0', contextId: 'deadbeef', message: 'Handshake passed.',
        });
        expect(observedOrigin).toEqual({ surface: 'annex_desktop', actorId: TEST_CONTROLLER.fingerprint });

        // Mid-probe revocation (before commit) -> 403
        vi.mocked(retryAgentHandshake).mockImplementationOnce(async (_p, _a, fence) => {
          fence?.beforeDispatch?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
          fence?.beforeCommit?.();
          return { status: 'passed', message: 'should not reach' };
        });
        const midRevoked = await request(port, 'POST', retryPath, {});
        expect(midRevoked.status).toBe(403);
        expect(JSON.parse(midRevoked.body)).toEqual({ error: 'authorization_revoked' });

        // Post-commit revocation -> 409 committed
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        vi.mocked(retryAgentHandshake).mockImplementationOnce(async (_p, _a, fence) => {
          fence?.beforeDispatch?.();
          fence?.beforeCommit?.();
          fence?.onCommitted?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
          return { status: 'passed', driver: 'codex_app_server', message: 'Handshake passed.' };
        });
        const postRevoked = await request(port, 'POST', retryPath, {});
        expect(postRevoked.status).toBe(409);
        expect(JSON.parse(postRevoked.body)).toEqual({ error: 'authorization_revoked', committed: true });

        // Revocation between host returning 200 (committed: true) and server sending:
        // Case A: revokes at server's post-run authorized() check -> 409 committed (not 403)
        // Case B: revokes inside sendPrivateJson's current() assertion -> 409 committed (not 500/403)
        for (const revokeOnPostCommitCheck of [2, 3]) {
          vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
          let postCommitChecks = 0;
          vi.mocked(retryAgentHandshake).mockImplementationOnce(async (_p, _a, fence) => {
            fence?.beforeDispatch?.();
            fence?.beforeCommit?.();
            fence?.onCommitted?.();
            vi.mocked(annexPeers.getPeer).mockImplementation(() => {
              postCommitChecks++;
              if (postCommitChecks >= revokeOnPostCommitCheck) {
                return { ...TEST_CONTROLLER, role: 'satellite' } as never;
              }
              return TEST_CONTROLLER as never;
            });
            return { status: 'passed', driver: 'codex_app_server', message: 'Handshake passed.' };
          });
          const lateRevoked = await request(port, 'POST', retryPath, {});
          expect(lateRevoked.status, `revokeOnPostCommitCheck=${revokeOnPostCommitCheck}`).toBe(409);
          expect(JSON.parse(lateRevoked.body)).toEqual({ error: 'authorization_revoked', committed: true });
        }

        // Failed probe records driver failure (onCommitted); subsequent revocation -> 409 committed
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        vi.mocked(retryAgentHandshake).mockImplementationOnce(async (_p, _a, fence) => {
          fence?.beforeDispatch?.();
          fence?.onCommitted?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
          return { status: 'failed', driver: 'codex_app_server', message: 'Handshake failed.' };
        });
        const failedRevoked = await request(port, 'POST', retryPath, {});
        expect(failedRevoked.status).toBe(409);
        expect(JSON.parse(failedRevoked.body)).toEqual({ error: 'authorization_revoked', committed: true });
      } finally {
        userDataSpy.mockRestore();
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        await fs.promises.rm(root, { recursive: true, force: true });
        await fs.promises.rm(outside, { recursive: true, force: true });
      }
    });

    it('serves #4013 cli-config-scopes read behind mTLS, controlsThisMachine, withSettingsSurface and strict validation', async () => {
      const { port } = await startAndPair();
      const scopesPath = '/api/v1/projects/proj-scopes/agents/agent-scopes/cli-config-scopes';

      // 1. Unpaired refused (mTLS required)
      asUnpaired();
      expect((await request(port, 'GET', scopesPath)).status).toBe(401);

      // 2. Non-controlling peers refused with 403 peer_role_not_allowed
      for (const badPeer of [
        { ...TEST_CONTROLLER, role: 'satellite' },
        { ...TEST_CONTROLLER, role: 'controller', networkPending: true },
      ]) {
        vi.mocked(annexPeers.getPeer).mockReturnValue(badPeer as never);
        const res = await request(port, 'GET', scopesPath);
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toMatchObject({ error: 'peer_role_not_allowed' });
      }
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

      // 3. Unexpected query params and invalid/traversal IDs refused with 400
      expect((await request(port, 'GET', `${scopesPath}?provider=codex-cli`)).status).toBe(400);
      expect((await request(port, 'GET', '/api/v1/projects/a..b/agents/agent-scopes/cli-config-scopes')).status).toBe(400);

      // 4. CLI config scopes returns sanitized CliConfigScopes under withSettingsSurface and honors mid-read revocation
      const settingsAuditMod = await import('./settings-audit');
      const scopeRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'annex-cli-scopes-'));
      const scopeProjectDir = path.join(scopeRoot, 'project');
      const scopeProject = { id: 'proj-scopes', name: 'ScopesProj', path: scopeProjectDir };
      const scopeAgent = { id: 'agent-scopes', name: 'Scope Agent', color: 'blue', createdAt: '2026-01-01T00:00:00Z', orchestrator: 'claude-code' };
      await fs.promises.mkdir(path.join(scopeProjectDir, '.clubhouse'), { recursive: true });
      await fs.promises.writeFile(path.join(scopeRoot, 'projects.json'), JSON.stringify({ version: 1, projects: [scopeProject] }));
      await fs.promises.writeFile(path.join(scopeProjectDir, '.clubhouse', 'agents.json'), JSON.stringify([scopeAgent]));
      const observedSurfaces: string[] = [];
      const origGetPath = app.getPath.bind(app);
      const userDataSpy = vi.spyOn(app, 'getPath').mockImplementation((name) => (name === 'userData' ? scopeRoot : origGetPath(name)));
      const baseSpy = vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(scopeRoot);
      vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false });
      vi.mocked(agentConfigModule.peekDurableConfigsChecked).mockResolvedValue({
        readable: true,
        agents: [scopeAgent],
      } as never);
      vi.mocked(readCliConfigScopes).mockImplementation(async () => {
        const origin = settingsAuditMod.currentSettingsOrigin();
        observedSurfaces.push(origin.surface);
        return {
          status: 'ok',
          scopes: [{
            scope: 'global',
            owner: 'user',
            readOnly: true,
            label: 'Global user configuration',
            file: path.join(os.homedir(), '.claude', 'settings.json'),
            state: 'ok',
            values: [
              { key: 'model', value: '"claude-sonnet-4-6"' },
              { key: 'outputStyle', value: '"token=sk-ant-1234567890abcdef1234"' },
            ],
          }],
        };
      });
      try {
        const scopesRes = await request(port, 'GET', scopesPath);
        expect(scopesRes.status).toBe(200);
        expect(vi.mocked(agentConfigModule.peekDurableConfigsChecked)).toHaveBeenCalledWith(scopeProjectDir, { strict: true });
        expect(vi.mocked(readCliConfigScopes)).toHaveBeenCalledWith('claude-code');
        const scopesBody = JSON.parse(scopesRes.body) as { status: string; scopes: Array<{ file: string; values: Array<{ key: string; value: string }> }> };
        expect(scopesBody.status).toBe('ok');
        expect(scopesBody.scopes).toHaveLength(1);
        expect(scopesBody.scopes[0].file).toBe('~/.claude/settings.json');
        expect(scopesBody.scopes[0].values).toEqual([
          { key: 'model', value: '"claude-sonnet-4-6"' },
          { key: 'outputStyle', value: '[redacted]' },
        ]);
        expect(scopesRes.body).not.toContain(os.homedir());
        expect(scopesRes.body).not.toContain('sk-ant-');
        expect(observedSurfaces).toContain('annex_desktop');

        // Revoking peer role mid-read returns 403 authorization_revoked
        vi.mocked(readCliConfigScopes).mockImplementationOnce(async () => {
          vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
          return { status: 'ok', scopes: [] };
        });
        const revokedRes = await request(port, 'GET', scopesPath);
        expect(revokedRes.status).toBe(403);
        expect(JSON.parse(revokedRes.body)).toEqual({ error: 'authorization_revoked' });
      } finally {
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        vi.mocked(readCliConfigScopes).mockReset();
        baseSpy.mockRestore();
        userDataSpy.mockRestore();
        await fs.promises.rm(scopeRoot, { recursive: true, force: true });
      }
    });
  });
});
