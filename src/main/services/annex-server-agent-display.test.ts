/**
 * Annex server reads of one agent's display: sessions, runtime, Settings,
 * Details and Changes for a paired desktop, and mobile chat pages, replay and
 * clipboard images. Split from annex-server.test.ts (#4519), whose mocks it shares.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { deletePatchCommandFixture, suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { AgentResumeError, AgentTransitionError } from './agent-transition';
import { runtimeSwitchErrorDetails } from './agent-runtime-switch-errors';
import * as sessionResumeService from './agent-session-resume';
import * as runtimeSwitchService from './agent-runtime-switch';
import * as selectedDispatcherDetails from './selected-dispatcher-details';
import { app } from 'electron';
import * as dispatcherMetadataService from './dispatcher/dispatcher-service';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { readRemoteAgentSettings } from './remote-agent-settings';
import { readRemoteAgentDetails } from './remote-agent-details';
import { readRemoteAgentChanges } from './remote-agent-changes';
import { PassThrough } from 'stream';
import fs from 'fs';
import * as fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { agentFolders } from './agent-runtime/chat-files';
import { getSettings as getExperimentalSettings } from './experimental-settings';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import { TEST_CONTROLLER, authHeaders, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';
import * as annexPeers from './annex-peers';
import * as projectStore from './project-store';
import * as baseDir from './base-dir';
import { beginQuickAgentRun, clearQuickAgentRuns, noteQuickAgentRuntime } from './quick-agent-events';
import * as agentConfigModule from './agent-config';
import * as ptyManagerModule from './pty-manager';
import * as agentSystem from './agent-system';
import * as _eventReplay from './annex-event-replay';
import { agentRegistry } from './agent-registry';
import * as permissionQueue from './annex-permission-queue';
import { getAgentRuntime, registerChatRuntime, clearChatRuntimes, publishChatEvent } from './agent-runtime';

const { suiteCredentials, request, startAndPair, asUnpaired } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});
suiteTls.credentials = suiteCredentials;

describe('annex-server', () => {
  // The app always has userData. The electron mock's folder is never created: in
  // annex-server.test.ts, these cases ran after ones that made it.
  beforeAll(() => { fs.mkdirSync(app.getPath('userData'), { recursive: true }); });

  beforeEach(() => {
    deletePatchCommandFixture.enabled = false;
  });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  describe('paired selected-session history and resume', () => {
    const project = { id: 'sessions-project', name: 'Host project', path: '/host/project' };
    const route = '/api/v1/agents/a1/sessions/selected/resume';
    const rows = [{ sessionId: 'selected', startedAt: 'start', lastActiveAt: 'last', friendlyName: 'Named work', blocked: true }];
    const result = { version: 1, agentId: 'a1', sessionId: 'selected', resumed: true, started: true } as const;
    beforeEach(() => {
      vi.mocked(projectStore.list).mockReturnValue([project] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a1', name: 'Host agent', color: 'blue', createdAt: '2026-01-01' }] as never);
      vi.spyOn(sessionResumeService, 'listAgentResumeSessions').mockImplementation(async (_p, _id, authorized) => { authorized?.(); return rows; });
      vi.spyOn(sessionResumeService, 'resumeSelectedAgentSession').mockImplementation(async (_p, _id, _session, _message, authorized) => { authorized?.(); return result; });
    });
    afterEach(() => {
      vi.mocked(sessionResumeService.listAgentResumeSessions).mockRestore();
      vi.mocked(sessionResumeService.resumeSelectedAgentSession).mockRestore();
    });
    it('returns canonical names/blocked flags and the actual selected host result', async () => {
      const { port } = await startAndPair();
      const read = await request(port, 'GET', '/api/v1/agents/a1/sessions?projectId=sessions-project&orchestrator=claude-code');
      expect(read.status).toBe(200); expect(JSON.parse(read.body)).toEqual(rows);
      expect(sessionResumeService.listAgentResumeSessions).toHaveBeenCalledWith(project, 'a1', expect.any(Function), 'claude-code');
      const changed = await request(port, 'POST', route, { message: 'Continue work' });
      expect(changed.status).toBe(200); expect(JSON.parse(changed.body)).toEqual(result);
      expect(sessionResumeService.resumeSelectedAgentSession).toHaveBeenCalledWith(project, 'a1', 'selected', 'Continue work', expect.any(Function));
    });
    it.each(['GET', 'POST'])('returns precise host refusal for %s', async (method) => {
      const failure = new sessionResumeService.AgentSessionResumeError('session_not_found', 'Refresh the host session list.', 404);
      if (method === 'GET') vi.mocked(sessionResumeService.listAgentResumeSessions).mockRejectedValueOnce(failure);
      else vi.mocked(sessionResumeService.resumeSelectedAgentSession).mockRejectedValueOnce(failure);
      const { port } = await startAndPair();
      const response = await request(port, method, method === 'GET' ? '/api/v1/agents/a1/sessions?projectId=sessions-project' : route, method === 'POST' ? {} : undefined);
      expect(response.status).toBe(404); expect(JSON.parse(response.body)).toEqual({ error: { code: 'session_not_found', message: 'Refresh the host session list.' } });
    });
    it('rejects another project and refuses unpaired writes before host work', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', '/api/v1/agents/a1/sessions?projectId=other')).status).toBe(404);
      // The shared pairing gate rejects this caller before the session route runs.
      asUnpaired(); expect((await request(port, 'POST', route, {})).status).toBe(401);
      expect(sessionResumeService.listAgentResumeSessions).not.toHaveBeenCalled();
      expect(sessionResumeService.resumeSelectedAgentSession).not.toHaveBeenCalled();
    });
    it.each([{ sessionId: 'arbitrary' }, { message: 3 }, []])('refuses malformed or extra launch fields %j', async (body) => {
      const { port } = await startAndPair();
      expect((await request(port, 'POST', route, body)).status).toBe(400);
      expect(sessionResumeService.resumeSelectedAgentSession).not.toHaveBeenCalled();
    });
    it('refuses a project registry change inside the final authority callback', async () => {
      vi.mocked(sessionResumeService.resumeSelectedAgentSession).mockImplementationOnce(async (_p, _a, _s, _m, authorized) => {
        vi.mocked(projectStore.projectRegistryMutationState).mockReturnValueOnce({ generation: 1, pending: false });
        authorized?.(); return result;
      });
      const { port } = await startAndPair();
      expect((await request(port, 'POST', route, {})).status).toBe(409);
    });
    it('refuses a disabled Dispatcher start, including a change during admission', async () => {
      const id = 'session-dispatcher';
      const chatId = vi.spyOn(dispatcherMetadataService, 'isDispatcherChatAgentId').mockImplementation((candidate) => candidate === id);
      const state = vi.spyOn(dispatcherMetadataService, 'getDispatcherState').mockReturnValue({ ...DISPATCHER_OFF, enabled: true } as never);
      const saved = vi.spyOn(dispatcherMetadataService, 'getDispatcherChatConfig').mockReturnValue({ id, name: 'Dispatcher', color: 'blue', createdAt: 'created' } as never);
      const folder = vi.spyOn(dispatcherMetadataService, 'getDispatcherChatPath').mockReturnValue('/host/dispatcher');
      try {
        vi.mocked(sessionResumeService.resumeSelectedAgentSession).mockImplementationOnce(async (_p, _a, _s, _m, authorized) => {
          state.mockReturnValue(DISPATCHER_OFF); authorized?.(); return result;
        });
        const { port } = await startAndPair();
        const response = await request(port, 'POST', `/api/v1/agents/${id}/sessions/selected/resume`, {});
        expect(response.status).toBe(409);
        expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'dispatcher_off' } });
        vi.mocked(sessionResumeService.resumeSelectedAgentSession).mockClear();
        expect((await request(port, 'POST', `/api/v1/agents/${id}/sessions/selected/resume`, {})).status).toBe(409);
        expect(sessionResumeService.resumeSelectedAgentSession).not.toHaveBeenCalled();
      } finally { chatId.mockRestore(); state.mockRestore(); saved.mockRestore(); folder.mockRestore(); }
    });
    it('drains a refused POST without reading body or selecting a target', async () => {
      const req = { resume: vi.fn() };
      await annexServer._testing.handleSessionResumeRoute({ req, requireMtls: () => true } as never, [] as unknown as RegExpMatchArray);
      expect(req.resume).toHaveBeenCalledOnce();
      expect(sessionResumeService.resumeSelectedAgentSession).not.toHaveBeenCalled();
    });
  });

  describe('paired runtime reads and switches (#2397)', () => {
    const route = '/api/v1/agents/a1/runtime';
    const project = { id: 'runtime-project', name: 'Host project', path: '/host/project' };
    const info = { version: 1, agentId: 'a1', running: true, chat: true, chatAvailable: true, switchAvailable: true, runtime: 'chat', nextRuntime: 'terminal', sessionId: 'host-session' } as const;
    const switched = { version: 1, agentId: 'a1', runtime: 'terminal', sessionId: null, resumed: true } as const;
    beforeEach(() => {
      vi.mocked(projectStore.list).mockReturnValue([project] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a1', name: 'Host agent', color: 'blue', createdAt: '2026-01-01' }] as never);
      vi.spyOn(runtimeSwitchService, 'readAgentRuntimeInfo').mockImplementation(async (_project, _id, authorized) => { authorized?.(); return info; });
      vi.spyOn(runtimeSwitchService, 'switchDurableAgentRuntime').mockImplementation(async (_project, _id, _mode, authorized) => { authorized?.(); return switched; });
    });
    afterEach(() => {
      vi.mocked(runtimeSwitchService.readAgentRuntimeInfo).mockRestore();
      vi.mocked(runtimeSwitchService.switchDurableAgentRuntime).mockRestore();
    });
    it('returns host runtime information and switches only the selected host agent', async () => {
      const { port } = await startAndPair();
      const read = await request(port, 'GET', route);
      expect(read.status).toBe(200);
      expect(JSON.parse(read.body)).toEqual(info);
      expect(runtimeSwitchService.readAgentRuntimeInfo).toHaveBeenCalledWith(project, 'a1', expect.any(Function));
      const changed = await request(port, 'POST', route, { mode: 'terminal', expectedRuntime: 'chat' });
      expect(changed.status).toBe(200);
      expect(JSON.parse(changed.body)).toEqual(switched);
      expect(runtimeSwitchService.switchDurableAgentRuntime).toHaveBeenCalledWith(project, 'a1', 'terminal', expect.any(Function), 'chat');
    });
    it.each(['GET', 'POST'])('returns a host refusal for %s without a success body', async (method) => {
      const error = new runtimeSwitchService.RuntimeSwitchError('stale_state', 'Host runtime changed before this request.');
      if (method === 'GET') vi.mocked(runtimeSwitchService.readAgentRuntimeInfo).mockRejectedValueOnce(error);
      else vi.mocked(runtimeSwitchService.switchDurableAgentRuntime).mockRejectedValueOnce(error);
      const { port } = await startAndPair();
      const result = await request(port, method, route, method === 'POST' ? { mode: 'terminal' } : undefined);
      expect(result.status).toBe(409);
      expect(JSON.parse(result.body)).toEqual({ error: { code: 'stale_state', message: 'Host runtime changed before this request.' } });
    });
    it.each([new AgentTransitionError(), new AgentResumeError('resume_unverified'), new AgentResumeError('resume_failed')])('returns the shared precise outcome for $code', async (failure) => {
      const detail = runtimeSwitchErrorDetails(failure)!;
      vi.mocked(runtimeSwitchService.switchDurableAgentRuntime).mockRejectedValueOnce(new runtimeSwitchService.RuntimeSwitchError(detail.code, detail.message, detail.status));
      const { port } = await startAndPair();
      const result = await request(port, 'POST', route, { mode: 'terminal' });
      expect(result.status).toBe(409);
      expect(JSON.parse(result.body)).toEqual({ error: { code: detail.code, message: detail.message } });
    });

    it('reads the enabled Dispatcher in its own chat project and refuses it after it is turned off', async () => {
      const id = 'runtime-dispatcher';
      const config = { id, name: 'Host Dispatcher', color: 'indigo', createdAt: '2026-01-01' };
      const chatId = vi.spyOn(dispatcherMetadataService, 'isDispatcherChatAgentId').mockImplementation((candidate) => candidate === id);
      const state = vi.spyOn(dispatcherMetadataService, 'getDispatcherState').mockReturnValue({ ...DISPATCHER_OFF, enabled: true } as never);
      const saved = vi.spyOn(dispatcherMetadataService, 'getDispatcherChatConfig').mockReturnValue(config as never);
      const folder = vi.spyOn(dispatcherMetadataService, 'getDispatcherChatPath').mockReturnValue('/host/dispatcher-chat');
      try {
        vi.mocked(projectStore.list).mockReturnValue([] as never);
        vi.mocked(agentConfigModule.listDurable).mockReturnValue([] as never);
        vi.mocked(runtimeSwitchService.readAgentRuntimeInfo).mockResolvedValueOnce({ ...info, agentId: id });
        const { port } = await startAndPair();
        const result = await request(port, 'GET', `/api/v1/agents/${id}/runtime`);
        expect(result.status).toBe(200);
        expect(JSON.parse(result.body)).toMatchObject({ agentId: id, nextRuntime: 'terminal' });
        expect(runtimeSwitchService.readAgentRuntimeInfo).toHaveBeenCalledWith({ id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: '/host/dispatcher-chat' }, id, expect.any(Function));
        vi.mocked(runtimeSwitchService.readAgentRuntimeInfo).mockClear();
        state.mockReturnValue(DISPATCHER_OFF);
        expect((await request(port, 'GET', `/api/v1/agents/${id}/runtime`)).status).toBe(404);
        expect(runtimeSwitchService.readAgentRuntimeInfo).not.toHaveBeenCalled();
      } finally { chatId.mockRestore(); state.mockRestore(); saved.mockRestore(); folder.mockRestore(); }
    });

    it.each(['GET', 'POST'])('drains only a refused POST body before returning from the runtime adapter (%s)', async (method) => {
      const req = new PassThrough();
      const resume = vi.spyOn(req, 'resume');
      const refused = vi.fn(() => true);
      req.end(JSON.stringify({ mode: 'terminal' }));
      await annexServer._testing.handleAgentRuntimeRoute({ method, req, requireMtls: refused } as never, /a1/.exec('a1')!);
      expect(refused).toHaveBeenCalledOnce();
      if (method === 'POST') expect(resume).toHaveBeenCalledOnce();
      else expect(resume).not.toHaveBeenCalled();
      expect(runtimeSwitchService.readAgentRuntimeInfo).not.toHaveBeenCalled();
      expect(runtimeSwitchService.switchDurableAgentRuntime).not.toHaveBeenCalled();
      req.destroy();
    });

    it.each(['GET', 'POST'])('refuses an unpaired %s before runtime work', async (method) => {
      const { port } = await startAndPair();
      asUnpaired();
      expect((await request(port, method, route, method === 'POST' ? { mode: 'terminal' } : undefined)).status).toBe(401);
      expect(runtimeSwitchService.readAgentRuntimeInfo).not.toHaveBeenCalled();
      expect(runtimeSwitchService.switchDurableAgentRuntime).not.toHaveBeenCalled();
    });
    it.each([{ body: { mode: 'unknown' } }, { body: { mode: 'chat', expectedRuntime: 'unknown' } }, { body: { mode: 'chat', cwd: '/caller/path' } }, { body: [] }])('refuses malformed runtime input %j before a transition', async ({ body }) => {
      const { port } = await startAndPair();
      const result = await request(port, 'POST', route, body);
      expect(result.status).toBe(400);
      expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'invalid_runtime' } });
      expect(runtimeSwitchService.switchDurableAgentRuntime).not.toHaveBeenCalled();
    });

  });

  describe('one-to-one desktop display reads (#3993 REST-12)', () => {
    it.each(['settings-details', 'details', 'changes?scope=branch'])('preserves unavailable reads for a legacy peer without projection substitution: %s (#5527)', async suffix => {
      const missing = { status: 404, body: { error: 'agent_not_found' } };
      vi.mocked(readRemoteAgentSettings).mockResolvedValue(missing);
      vi.mocked(readRemoteAgentDetails).mockResolvedValue(missing);
      vi.mocked(readRemoteAgentChanges).mockResolvedValue(missing);
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
      const route = `/api/v1/agents/a1/${suffix}`;
      const desktop = await request(port, 'GET', route);
      expect(desktop.status).toBe(404);
      expect(JSON.parse(desktop.body)).toEqual(missing.body);
      for (const reader of [readRemoteAgentSettings, readRemoteAgentDetails, readRemoteAgentChanges]) vi.mocked(reader).mockClear();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
      const phone = await request(port, 'GET', route);
      expect(phone.status).toBe(suffix === 'details' ? 404 : 403);
      if (suffix !== 'details') {
        expect(readRemoteAgentSettings).not.toHaveBeenCalled();
        expect(readRemoteAgentDetails).not.toHaveBeenCalled();
        expect(readRemoteAgentChanges).not.toHaveBeenCalled();
      }
    });

    it.each([
      '/api/v1/agents/a1/settings-details',
      '/api/v1/agents/a1/details',
      '/api/v1/agents/a1/changes?scope=branch',
      '/api/v1/dispatcher/details',
    ])('allows a pinned direct controller without network membership and refuses unauthorized reads: %s', async (route) => {
      vi.mocked(annexSettings.getSettings).mockReturnValue({ enableServer: true, alias: 'Test Machine', deviceName: 'Test Machine', icon: 'computer', color: 'indigo', networkEnabled: false } as never);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'controller', kind: 'desktop' });
      vi.mocked(annexPeers.listPeers).mockReturnValue([]);
      const body = { agentId: 'a1', readOnly: true, marker: 'AUTHORIZED_DISPLAY_RESULT' };
      const read = async (_id: string, authorized: () => boolean) => {
        expect(authorized()).toBe(true);
        return { status: 200, body };
      };
      vi.mocked(readRemoteAgentSettings).mockImplementation(read);
      vi.mocked(readRemoteAgentDetails).mockImplementation(read);
      vi.mocked(readRemoteAgentChanges).mockImplementation(async (id, _query, authorized) => read(id, authorized));
      const selected = vi.spyOn(selectedDispatcherDetails, 'readSelectedDispatcherDetails').mockImplementation(async (authorized) => {
        expect(authorized()).toBe(true);
        return { status: 200, body, receipt: { current: () => true } } as unknown as Awaited<ReturnType<typeof selectedDispatcherDetails.readSelectedDispatcherDetails>>;
      });
      const { port } = await startAndPair();
      const accepted = await request(port, 'GET', route);
      expect(accepted.status).toBe(200);
      expect(JSON.parse(accepted.body)).toEqual(body);
      for (const reader of [readRemoteAgentSettings, readRemoteAgentDetails, readRemoteAgentChanges, selected]) vi.mocked(reader).mockClear();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'controller', kind: 'phone' });
      const phone = await request(port, 'GET', route);
      expect(phone.status).toBe(route.endsWith('/a1/details') ? 200 : 403);
      if (route.endsWith('/a1/details')) expect(JSON.parse(phone.body)).toEqual(body);
      else expect(phone.body).not.toContain('AUTHORIZED_DISPLAY_RESULT');
      for (const reader of [readRemoteAgentSettings, readRemoteAgentDetails, readRemoteAgentChanges, selected]) vi.mocked(reader).mockClear();
      asUnpaired();
      const unpaired = await request(port, 'GET', route);
      expect(unpaired.status).toBe(401);
      expect(unpaired.body).not.toContain('AUTHORIZED_DISPLAY_RESULT');
      for (const reader of [readRemoteAgentSettings, readRemoteAgentDetails, readRemoteAgentChanges, selected]) expect(reader).not.toHaveBeenCalled();
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
      selected.mockRestore();
    });
  });

  describe('remote Settings details (#3733)', () => {
    const route = '/api/v1/agents/a1/settings-details';
    beforeEach(() => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
    });
    it('serves only GET through the pinned controller policy, without mutation', async () => {
      vi.mocked(readRemoteAgentSettings).mockImplementation(async (id, authorized) => {
        expect(id).toBe('a1'); expect(authorized()).toBe(true);
        return { status: 200, body: { version: 1, readOnly: true, agentId: id } };
      });
      const { port } = await startAndPair();
      const response = await request(port, 'GET', route);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ readOnly: true, agentId: 'a1' });
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, route)).status).toBe(404);
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
    it.each([200, 503])('serializes only the Settings wire body, excluding internal evidence and display rows, status=%s', async (status) => {
      const body = status === 200 ? { version: 1, readOnly: true, agentId: 'a1' } : { error: 'settings_evidence_unavailable' };
      vi.mocked(readRemoteAgentSettings).mockResolvedValue({ status, body,
        display: { id: 'settings', title: 'Settings', state: 'error', summary: 'PRIVATE_INTERNAL', rows: [{ label: 'Private', value: 'PRIVATE_ROW' }], notes: [], omitted: 0, observedAt: Date.now() },
        managedEvidence: { setup: {}, status: { private: 'PRIVATE_STATUS' }, names: new Map([['private', 'PRIVATE_NAME']]), receipt: { current: () => true } },
      } as unknown as Awaited<ReturnType<typeof readRemoteAgentSettings>>);
      const { port } = await startAndPair(), response = await request(port, 'GET', route);
      expect.soft(response.status).toBe(status); expect.soft(JSON.parse(response.body)).toEqual(body);
      expect.soft(response.body).not.toMatch(/PRIVATE_|managedEvidence|display|receipts|current/);
    });
    it('rejects an unpaired/wrong-pin caller before summary reads', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValueOnce('wrong-pin');
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(readRemoteAgentSettings).not.toHaveBeenCalled();
    });
    it.each([undefined, 'unknown'])('QA negative: rejects unclassified Settings controller %s', async (kind) => {
      const { port } = await startAndPair();
      vi.mocked(readRemoteAgentSettings).mockResolvedValue({ status: 200, body: { readOnly: true } });
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind } as any);
      expect((await request(port, 'GET', route)).status).toBe(403);
      expect(readRemoteAgentSettings).not.toHaveBeenCalled();
    });
    it('rejects a phone or pending pairing before summary reads', async () => {
      const { port } = await startAndPair();
      for (const extra of [{ kind: 'phone' as const }, { kind: 'desktop' as const, networkPending: true }]) {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, ...extra });
        expect((await request(port, 'GET', route)).status).toBe(403);
      }
      expect(readRemoteAgentSettings).not.toHaveBeenCalled();
    });
    it.each([undefined, 'unknown', 'phone'])('rejects a device kind changing to %s after the async read', async (kind) => {
      vi.mocked(readRemoteAgentSettings).mockImplementation(async (_id, authorized) => {
        expect(authorized()).toBe(true);
        await Promise.resolve();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind } as any);
        expect(authorized()).toBe(false);
        // Even if a reader returns data, the adapter must recheck before sending it.
        return { status: 200, body: { private: 'must-not-be-returned' } };
      });
      const { port } = await startAndPair();
      const response = await request(port, 'GET', route);
      expect(response.status).toBe(403);
      expect(response.body).not.toContain('must-not-be-returned');
    });
    it('passes current host authorization to the summary for its final async recheck', async () => {
      vi.mocked(readRemoteAgentSettings).mockImplementation(async (_id, authorized) => {
        expect(authorized()).toBe(true);
        vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        expect(authorized()).toBe(false);
        return { status: 403, body: { error: 'settings_read_refused' } };
      });
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(403);
    });
  });

  describe('remote full Details authority (#3733)', () => {
    const route = '/api/v1/agents/a1/details';
    beforeEach(() => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
    });
    it('allows only GET from an eligible pinned desktop and rechecks the selected target read', async () => {
      vi.mocked(readRemoteAgentDetails).mockImplementation(async (id, authorized) => {
        expect(id).toBe('a1'); expect(authorized()).toBe(true);
        return { status: 200, body: { readOnly: true, agentId: id } };
      });
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, route)).status).toBe(404);
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
    it('allows bounded source continuation only under the same paired GET authority and rejects extra/duplicate fields before work', async () => {
      vi.mocked(readRemoteAgentDetails).mockImplementation(async (id, authorized, query) => {
        expect(id).toBe('a1'); expect(authorized()).toBe(true); expect(query).toEqual({ card: 'connections', source: 'helpers', offset: 8, projectOffset: 16 });
        return { status: 200, body: { readOnly: true } };
      });
      const { port } = await startAndPair();
      const paged = route + '?card=connections&source=helpers&offset=8&projectOffset=16';
      expect((await request(port, 'GET', paged)).status).toBe(200);
      vi.mocked(readRemoteAgentDetails).mockClear();
      for (const query of ['card=connections&source=helpers&offset=4097', 'card=connections&source=helpers&offset=', 'card=connections&source=helpers&offset=01', 'card=connections&source=helpers&source=incoming', 'card=connections&source=helpers&projectPath=/private', 'card=connections&source=collect', 'card=settings&source=helpers', 'card=connections&source=outgoing&projectOffset=16']) expect((await request(port, 'GET', route + '?' + query)).status).toBe(400);
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, paged)).status).toBe(404);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' }); expect((await request(port, 'GET', paged)).status).toBe(200);
      expect(readRemoteAgentDetails).toHaveBeenCalledTimes(1); expect(agentSystem.spawnAgent).not.toHaveBeenCalled(); expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
    it('admits only bounded selected helper page queries under the same pinned paired GET gates', async () => {
      vi.mocked(readRemoteAgentDetails).mockImplementation(async (id, authorized, query) => {
        expect(id).toBe('a1'); expect(authorized()).toBe(true); expect(query).toEqual({ card: 'orchestrate', source: 'helpers', offset: 8 });
        return { status: 200, body: { readOnly: true } };
      });
      const { port } = await startAndPair(); const paged = route + '?card=orchestrate&source=helpers&offset=8';
      expect((await request(port, 'GET', paged)).status).toBe(200); vi.mocked(readRemoteAgentDetails).mockClear();
      for (const query of ['card=orchestrate&source=helpers&offset=1', 'card=orchestrate&source=helpers&offset=4097', 'card=orchestrate&source=helpers&projectOffset=16', 'card=orchestrate&source=helpers&projectPath=/private', 'card=orchestrate&source=helpers&offset=8&offset=0', 'card=orchestrate&source=outgoing']) expect((await request(port, 'GET', route + '?' + query)).status).toBe(400);
      expect(readRemoteAgentDetails).not.toHaveBeenCalled(); for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, paged)).status).toBe(404);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' }); expect((await request(port, 'GET', paged)).status).toBe(200); expect(readRemoteAgentDetails).toHaveBeenCalledTimes(1);
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled(); expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
    it('binds selected inventory source/card/order queries under the paired GET and final revocation gate', async () => {
      const selection = 'a'.repeat(64), paged = route + `?card=actions&source=selected-action-relationships&offset=25&selection=${selection}`;
      vi.mocked(readRemoteAgentDetails).mockImplementation(async (id, authorized, query) => {
        expect(id).toBe('a1'); expect(authorized()).toBe(true); expect(query).toEqual({ card: 'actions', source: 'selected-action-relationships', offset: 25, selection });
        return { status: 200, body: { readOnly: true } };
      });
      const { port } = await startAndPair(); expect((await request(port, 'GET', paged)).status).toBe(200); vi.mocked(readRemoteAgentDetails).mockClear();
      for (const query of [`card=skills-mcp&source=selected-action-relationships&selection=${selection}`, `card=actions&source=selected-managed-skills&selection=${selection}`, 'card=actions&source=selected-action-relationships&offset=25', `card=actions&source=selected-action-relationships&offset=25&selection=${selection}&selection=${selection}`, `card=actions&source=selected-action-relationships&offset=25&selection=${selection}&projectOffset=0`]) expect((await request(port, 'GET', route + '?' + query)).status).toBe(400);
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, paged)).status).toBe(404);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' }); expect((await request(port, 'GET', paged)).status).toBe(200); expect(readRemoteAgentDetails).toHaveBeenCalledTimes(1);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
      vi.mocked(readRemoteAgentDetails).mockImplementation(async () => { await Promise.resolve(); vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); return { status: 200, body: { PRIVATE_LATE_ACTIONS: true } }; });
      const refused = await request(port, 'GET', paged); expect(refused.status).toBe(403); expect(JSON.stringify(refused.body)).not.toContain('PRIVATE_LATE_ACTIONS');
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled(); expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
    it('binds Canvas inventory source/card/order queries under the paired GET and final revocation gate', async () => {
      const selection = 'a'.repeat(64), paged = route + `?card=canvases&source=selected-canvas-memberships&offset=25&selection=${selection}`;
      vi.mocked(readRemoteAgentDetails).mockImplementation(async (id, authorized, query) => {
        expect(id).toBe('a1'); expect(authorized()).toBe(true); expect(query).toEqual({ card: 'canvases', source: 'selected-canvas-memberships', offset: 25, selection });
        return { status: 200, body: { readOnly: true } };
      });
      const { port } = await startAndPair(); expect((await request(port, 'GET', paged)).status).toBe(200); vi.mocked(readRemoteAgentDetails).mockClear();
      for (const query of [`card=actions&source=selected-canvas-memberships&selection=${selection}`, `card=canvases&source=selected-managed-skills&selection=${selection}`, 'card=canvases&source=selected-canvas-memberships&offset=25', `card=canvases&source=selected-canvas-memberships&offset=25&selection=${selection}&selection=${selection}`, `card=canvases&source=selected-canvas-memberships&offset=25&selection=${selection}&projectOffset=0`]) expect((await request(port, 'GET', route + '?' + query)).status).toBe(400);
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, paged)).status).toBe(404);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' }); expect((await request(port, 'GET', paged)).status).toBe(200); expect(readRemoteAgentDetails).toHaveBeenCalledTimes(1);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
      vi.mocked(readRemoteAgentDetails).mockImplementation(async () => { await Promise.resolve(); vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); return { status: 200, body: { PRIVATE_LATE_CANVAS: true } }; });
      const refused = await request(port, 'GET', paged); expect(refused.status).toBe(403); expect(JSON.stringify(refused.body)).not.toContain('PRIVATE_LATE_CANVAS');
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled(); expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
    it('admits the selected board query (member only for the board source) under the same paired GET and final revocation gate', async () => {
      const member = 'a'.repeat(64), selection = 'b'.repeat(64), boardRoute = route + `?card=canvases&source=selected-canvas-board&member=${member}&selection=${selection}`;
      vi.mocked(readRemoteAgentDetails).mockImplementation(async (id, authorized, query) => {
        expect(id).toBe('a1'); expect(authorized()).toBe(true); expect(query).toEqual({ card: 'canvases', source: 'selected-canvas-board', member, selection });
        return { status: 200, body: { readOnly: true } };
      });
      const { port } = await startAndPair(); expect((await request(port, 'GET', boardRoute)).status).toBe(200); vi.mocked(readRemoteAgentDetails).mockClear();
      for (const query of [`card=canvases&source=selected-canvas-memberships&member=${member}&selection=${selection}`, `card=canvases&source=selected-canvas-board&member=${member}&selection=${selection}&offset=0`,
        `card=canvases&source=selected-canvas-board&member=${member}&selection=${selection}&projectOffset=0`, `card=canvases&source=selected-canvas-board&member=${member}`,
        `card=canvases&source=selected-canvas-board&member=${member}&member=${member}&selection=${selection}`, `card=canvases&source=selected-canvas-board&canvasId=board-1&viewId=view-1&selection=${selection}`,
        `card=canvases&source=selected-canvas-board&member=not-hex&selection=${selection}`, `card=actions&source=selected-canvas-board&member=${member}&selection=${selection}`,
        `card=connections&source=outgoing&member=${member}`]) expect((await request(port, 'GET', `${route}?${query}`)).status).toBe(400);
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
      expect((await request(port, 'GET', boardRoute)).status).toBe(200); expect((await request(port, 'GET', `${route}?card=canvases&source=selected-canvas-board&member=bad`)).status).toBe(400);
      expect(readRemoteAgentDetails).toHaveBeenCalledTimes(1);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
      vi.mocked(readRemoteAgentDetails).mockImplementation(async () => { await Promise.resolve(); vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); return { status: 200, body: { PRIVATE_LATE_BOARD: true } }; });
      const refused = await request(port, 'GET', boardRoute); expect(refused.status).toBe(403); expect(JSON.stringify(refused.body)).not.toContain('PRIVATE_LATE_BOARD');
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled(); expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
    it.each([undefined, 'unknown'])('rejects ineligible device kind %s before any Details work', async (kind) => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind } as never);
      expect((await request(port, 'GET', route)).status).toBe(403);
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
    });
    it('rejects a wrong certificate pin or pending pairing before any read', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValueOnce('wrong-pin');
      expect((await request(port, 'GET', route)).status).toBe(401);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop', networkPending: true });
      expect((await request(port, 'GET', route)).status).toBe(403);
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
    });
    it.each(['removed', 'pin', 'kind', 'pending'] as const)('discards late host evidence after %s changes during the await', async (change) => {
      vi.mocked(readRemoteAgentDetails).mockImplementation(async (_id, authorized) => {
        expect(authorized()).toBe(true);
        await Promise.resolve();
        vi.mocked(annexPeers.getPeer).mockReturnValue(change === 'removed' ? undefined : { ...TEST_CONTROLLER, kind: change === 'kind' ? 'phone' : 'desktop', tlsCertificateFingerprint: change === 'pin' ? 'changed-pin' : TEST_CONTROLLER.tlsCertificateFingerprint, networkPending: change === 'pending' } as never);
        expect(authorized()).toBe(false);
        return { status: 200, body: { private: 'PRIVATE_LATE_RESULT' } };
      });
      const { port } = await startAndPair();
      const response = await request(port, 'GET', route);
      expect.soft(response.status).toBe(403); expect.soft(response.body).not.toContain('PRIVATE_LATE_RESULT');
    });
  });

  describe('selected-agent passive Changes authority (#3733)', () => {
    const route = '/api/v1/agents/a1/changes?scope=turn&offset=50';
    beforeEach(() => vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' }));
    it('uses the same pinned desktop read boundary with a strictly allowlisted bounded query and GET only', async () => {
      vi.mocked(readRemoteAgentChanges).mockImplementation(async (id, query, authorized) => {
        expect(id).toBe('a1'); expect(query).toEqual({ scope: 'turn', offset: 50 }); expect(authorized()).toBe(true);
        return { status: 200, body: { readOnly: true, agentId: id } };
      });
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      for (const method of ['POST', 'PATCH', 'DELETE']) expect((await request(port, method, route)).status).toBe(404);
      vi.mocked(readRemoteAgentChanges).mockClear();
      for (const query of ['scope=branch&path=/private', 'scope=branch&sessionId=unrelated', 'scope=other', 'scope=branch&offset=-1', 'scope=branch&offset=', 'scope=branch&scope=turn', 'scope=branch&fileKey=../config']) {
        expect((await request(port, 'GET', `/api/v1/agents/a1/changes?${query}`)).status).toBe(400);
      }
      expect(readRemoteAgentChanges).not.toHaveBeenCalled();
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
    it.each(['phone', 'pending', 'pin', 'removed'] as const)('rejects %s before Changes disk work', async (condition) => {
      const { port } = await startAndPair();
      if (condition === 'pin') vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValueOnce('wrong-pin');
      else vi.mocked(annexPeers.getPeer).mockReturnValue(condition === 'removed' ? undefined : { ...TEST_CONTROLLER, kind: condition === 'phone' ? 'phone' : 'desktop', networkPending: condition === 'pending' } as never);
      expect((await request(port, 'GET', route)).status).toBe(condition === 'pin' || condition === 'removed' ? 401 : 403);
      expect(readRemoteAgentChanges).not.toHaveBeenCalled();
    });
    it('discards a completed Changes response after pin revocation during an await', async () => {
      vi.mocked(readRemoteAgentChanges).mockImplementation(async (_id, _query, authorized) => {
        expect(authorized()).toBe(true);
        await Promise.resolve();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop', tlsCertificateFingerprint: 'revoked-pin' });
        expect(authorized()).toBe(false);
        return { status: 200, body: { patch: 'PRIVATE_LATE_PATCH' } };
      });
      const { port } = await startAndPair();
      const response = await request(port, 'GET', route);
      expect(response.status).toBe(403); expect(response.body).not.toContain('PRIVATE_LATE_PATCH');
    });
  });

  describe('mobile transport contract', () => {
    it.each(['stable', 'phone', 'tracked Quick collision', 'project removed', 'agent disposed', 'provider changed', 'same-native reopen', 'revoked'] as const)('binds ordinary durable older pages to the exact project/runtime after awaited reads: %s', async (mode) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-history-receipt-'));
      const profile = path.join(root, 'profile'), projectPath = path.join(root, 'project');
      await fsp.mkdir(profile); await fsp.mkdir(path.join(projectPath, '.clubhouse'), { recursive: true });
      const project = { id: 'history-project', name: 'History project', path: projectPath };
      const config = { id: 'history-agent', name: 'History agent', color: 'blue', createdAt: '2026-01-01' };
      const projectsFile = path.join(profile, 'projects.json'), agentsFile = path.join(projectPath, '.clubhouse', 'agents.json');
      await fsp.writeFile(projectsFile, JSON.stringify({ version: 1, projects: [project] }));
      await fsp.writeFile(agentsFile, JSON.stringify([config]));
      const base = vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(profile);
      vi.mocked(projectStore.list).mockReturnValue([project] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([config] as never);
      let generation = 'history-open-a';
      const events = Array.from({ length: 2205 }, (_, i) => ({ v: 2, agentId: config.id, sessionId: 'history-session', seq: i + 1, ts: i + 1, type: 'notice', data: { level: 'info', message: 'ARCHIVED_SELECTED_EVENT' } }));
      const evidence = () => ({ version: 1, runId: generation, agentId: config.id, sessionId: 'history-session', nativeSessionId: 'same-native', providerId: 'claude-code', driver: 'claude_agent_sdk',
        startSeq: 1, startedAt: 1, lastSeq: 2205, readAt: 3000, completeFromStart: true, values: { capabilities: { subagents: 'full', usage: 'tokens', limits: false } }, observedAt: { capabilities: 1 }, omitted: {} });
      agentRegistry.register(config.id, { projectPath, orchestrator: 'claude-code', runtime: 'chat', nonce: 'unexported-nonce' });
      registerChatRuntime({ kind: 'chat', agentId: config.id, isRunning: () => true, getState: () => 'idle', getSessionId: () => 'history-session', getNativeSessionId: () => 'same-native',
        getDisplayRunId: () => generation, getDetailsEvidence: evidence, getCapabilities: () => ({ subagents: 'full' }), readTranscript: async () => {
          if (mode === 'project removed') await fsp.writeFile(projectsFile, JSON.stringify({ version: 1, projects: [] }));
          if (mode === 'agent disposed') await fsp.writeFile(agentsFile, JSON.stringify([{ ...config, disposedAt: '2026-11-20' }]));
          if (mode === 'provider changed') agentRegistry.get(config.id)!.orchestrator = 'copilot';
          if (mode === 'same-native reopen') generation = 'history-open-b';
          if (mode === 'revoked') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop', networkPending: true });
          return { events };
        } } as never);
      try {
        const { port, token } = await startAndPair();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: mode === 'phone' ? 'phone' : 'desktop' });
        if (mode === 'tracked Quick collision') annexServer._testing.trackedQuickAgents.set(config.id, { projectPath } as never);
        const response = await request(port, 'GET', `/api/v1/mobile/agents/${config.id}/chat?beforeSeq=206&limit=200`, undefined, authHeaders(token));
        expect(response.status).toBe(['stable', 'phone', 'tracked Quick collision'].includes(mode) ? 200 : mode === 'revoked' ? 403 : 409);
        if (response.status === 200) {
          const body = JSON.parse(response.body);
          expect(body.events).toHaveLength(200);
          expect(body).toMatchObject({ nextBeforeSeq: 6, truncated: true });
          if (mode === 'stable') expect(body.historyBinding).toMatchObject({ projectId: project.id, agentId: config.id, sessionId: 'history-session', nativeSessionId: 'same-native', displayRunId: generation, startSeq: 1 });
          else expect(body.historyBinding).toBeUndefined();
          expect(response.body).not.toContain('unexported-nonce');
          expect(JSON.stringify(body.historyBinding ?? null)).not.toContain(projectPath);
        } else expect(response.body).not.toContain('ARCHIVED_SELECTED_EVENT');
      } finally { base.mockRestore(); clearChatRuntimes(); agentRegistry.untrack(config.id); annexServer._testing.trackedQuickAgents.delete(config.id); await fsp.rm(root, { recursive: true, force: true }); }
    });

    it.each(['transcript-native', 'transcript-same-native', 'folders-native', 'folders-same-native', 'stable'] as const)('refuses same-object runtime generation replacement across awaited page work: %s', async (mode) => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'A', color: 'blue', createdAt: '2026-01-01' }] as never);
      let native = 'native-a', generation = 'generation-a';
      const rotate = () => { generation = 'generation-b'; if (mode.endsWith('-native') && !mode.includes('same-native')) native = 'native-b'; };
      const events = [{ v: 2, agentId: 'a', sessionId: 'same-app', seq: 2, ts: 2, type: 'agent_message', data: { messageId: 'm', text: 'OLD_GENERATION_BODY' } }];
      let entered!: () => void, release!: () => void;
      const admission = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const runtime = { kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle', getSessionId: () => 'same-app', getNativeSessionId: () => native, getDisplayRunId: () => generation,
        readTranscript: async () => { if (mode.startsWith('transcript-')) { entered(); await gate; } return { events }; } };
      registerChatRuntime(runtime as never);
      const roots = vi.mocked(agentFolders); const previous = roots.getMockImplementation();
      roots.mockImplementation(async () => { if (mode.startsWith('folders-')) { entered(); await gate; } return ['/test/project']; });
      try {
        const { port, token } = await startAndPair();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
        const pending = request(port, 'GET', '/api/v1/mobile/agents/a/chat', undefined, authHeaders(token));
        if (mode !== 'stable') { await admission; rotate(); release(); }
        const response = await pending;
        expect.soft(response.status).toBe(mode === 'stable' ? 200 : 409);
        if (mode === 'stable') expect(JSON.parse(response.body).displayRunId).toBe('generation-a');
        else { expect.soft(response.body).not.toContain('OLD_GENERATION_BODY'); expect.soft(response.body).not.toContain('generation-b'); }
      } finally { release(); roots.mockImplementation(previous!); clearChatRuntimes(); }
    });

    it.each(['corrupt-projects', 'backup-only-projects', 'cached-prior-roots'] as const)('never uses recovering or cached generic roots for an attested desktop quick read: %s', async (mode) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-quick-passive-roots-'));
      const profile = path.join(root, 'profile'), project = path.join(root, 'project'), prior = path.join(root, 'PRIOR_PRIVATE_PROJECT');
      await fsp.mkdir(profile); await fsp.mkdir(project); await fsp.mkdir(prior); await fsp.mkdir(path.join(project, '.clubhouse'));
      const inventory = path.join(profile, 'projects.json');
      const payload = JSON.stringify({ version: 1, projects: [{ id: 'p', name: 'P', path: project }] });
      await fsp.writeFile(inventory, payload);
      await fsp.writeFile(path.join(profile, 'projects.json.bak'), payload);
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json.bak'), JSON.stringify([{ id: 'root-race-quick', name: 'Legacy', color: 'blue', createdAt: '2026-01-01' }]));
      const base = vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(profile);
      const actualFiles = await vi.importActual<typeof import('./agent-runtime/chat-files')>('./agent-runtime/chat-files');
      const actualProjects = await vi.importActual<typeof import('./project-store')>('./project-store');
      const actualConfig = await vi.importActual<typeof import('./agent-config')>('./agent-config');
      actualFiles.clearAgentFoldersCache(); clearQuickAgentRuns();
      const disk = async (folder: string, prefix = ''): Promise<Record<string, unknown>> => {
        const out: Record<string, unknown> = {};
        for (const item of await fsp.readdir(folder, { withFileTypes: true })) {
          const file = path.join(folder, item.name), rel = prefix + item.name;
          if (item.isDirectory()) Object.assign(out, await disk(file, rel + '/'));
          else { const stat = await fsp.lstat(file, { bigint: true }); out[rel] = { bytes: (await fsp.readFile(file)).toString('base64'), ino: String(stat.ino), mode: String(stat.mode), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs) }; }
        }
        return out;
      };
      let expectedDisk: Record<string, unknown> = {};
      if (mode === 'cached-prior-roots') {
        agentRegistry.register('root-race-quick', { projectPath: prior, cwd: prior, orchestrator: 'claude-code', runtime: 'chat' });
        expect(await actualFiles.agentFolders('root-race-quick')).toContain(prior);
      }
      const run = beginQuickAgentRun({ agentId: 'root-race-quick', name: 'Quick', projectPath: project, cwd: project });
      agentRegistry.register('root-race-quick', { projectPath: project, cwd: project, orchestrator: 'claude-code', runtime: 'chat' });
      const runtime = { kind: 'chat', agentId: 'root-race-quick', isRunning: () => true, getState: () => 'idle', getSessionId: () => 's', getNativeSessionId: () => 'n', getDisplayRunId: () => 'run-a', readTranscript: async () => {
        if (mode !== 'cached-prior-roots') {
          agentRegistry.untrack('root-race-quick');
          if (mode === 'corrupt-projects') { await fsp.writeFile(inventory, '{broken'); await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), '{broken'); }
          else await fsp.unlink(inventory);
        }
        expectedDisk = await disk(root);
        return { events: [{ v: 2, agentId: 'root-race-quick', sessionId: 's', seq: 1, ts: 1, type: 'session_state', data: { state: 'idle' } }] };
      } };
      registerChatRuntime(runtime as never); noteQuickAgentRuntime(run, agentRegistry.get('root-race-quick'), () => getAgentRuntime('root-race-quick') === runtime);
      const roots = vi.mocked(agentFolders), rootsPrevious = roots.getMockImplementation();
      roots.mockImplementation(async (id) => {
        const list = vi.mocked(projectStore.list), config = vi.mocked(agentConfigModule.getDurableConfig);
        const listPrevious = list.getMockImplementation(), configPrevious = config.getMockImplementation();
        list.mockImplementation(actualProjects.list); config.mockImplementation(actualConfig.getDurableConfig);
        try { return await actualFiles.agentFolders(id); }
        finally { list.mockImplementation(listPrevious!); config.mockImplementation(configPrevious!); }
      });
      try {
        const { port } = await startAndPair();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
        const response = await request(port, 'GET', '/api/v1/mobile/agents/root-race-quick/chat');
        expect.soft(await disk(root)).toEqual(expectedDisk);
        expect.soft(roots).not.toHaveBeenCalled();
        expect(response.status).toBe(mode === 'cached-prior-roots' ? 200 : 409);
        if (mode === 'cached-prior-roots') { const body = JSON.parse(response.body); expect.soft(body.contentRoots).toEqual([]); expect.soft(body.contentAnyPath).toBe(false); expect.soft(response.body).not.toContain('PRIOR_PRIVATE_PROJECT'); }
      } finally { roots.mockImplementation(rootsPrevious!); actualFiles.clearAgentFoldersCache(); actualConfig.clearAgentConfigCache(project); base.mockRestore(); clearQuickAgentRuns(); clearChatRuntimes(); agentRegistry.untrack('root-race-quick'); await fsp.rm(root, { recursive: true, force: true }); }
    });

    it.each(['phone', 'downgraded-desktop'] as const)('does not confirm desktop Details generation through a %s authority', async (mode) => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'A', color: 'blue', createdAt: '2026-01-01' }] as never);
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle', getSessionId: () => 's', getNativeSessionId: () => 'n', getDisplayRunId: () => 'desktop-generation', readTranscript: async () => {
        if (mode === 'downgraded-desktop') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
        return { events: [] };
      } } as never);
      try {
        const { port, token } = await startAndPair();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: mode === 'phone' ? 'phone' : 'desktop' });
        const response = await request(port, 'GET', '/api/v1/mobile/agents/a/chat', undefined, authHeaders(token));
        expect(response.status).toBe(mode === 'phone' ? 200 : 403);
        expect(response.body).not.toContain('desktop-generation');
        if (mode === 'phone') expect(JSON.parse(response.body).displayRunId).toBeNull();
      } finally { clearChatRuntimes(); }
    });

    it.each(['same', 'phone', 'unbound', 'reused-registration', 'replaced-during-read', 'removed-during-read', 'unreadable-project', 'revoked-during-read', 'historical-session'] as const)('reads only an attested direct desktop quick current session: %s', async (mode) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-direct-quick-'));
      const profile = path.join(root, 'profile'), project = path.join(root, 'project');
      await fsp.mkdir(profile); await fsp.mkdir(project);
      const inventory = path.join(profile, 'projects.json');
      await fsp.writeFile(inventory, JSON.stringify({ version: 1, projects: [{ id: 'p', name: 'Project', path: project }] }));
      const base = vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(profile);
      clearQuickAgentRuns();
      const run = beginQuickAgentRun({ agentId: 'direct-quick', name: 'Direct desktop', projectPath: project, cwd: project });
      agentRegistry.register('direct-quick', { projectPath: project, cwd: project, orchestrator: 'claude-code', runtime: 'chat' });
      const runtime = { kind: 'chat' as const, agentId: 'direct-quick', isRunning: () => true, getState: () => 'idle' as const, getSessionId: () => 's', getNativeSessionId: () => 'n', getDisplayRunId: () => 'direct-display', sendMessage: vi.fn(),
        readTranscript: vi.fn(async (opts: unknown) => {
          expect(opts).toEqual({ passive: true, tail: 2001 });
          if (mode === 'replaced-during-read') registerChatRuntime({ ...runtime, getDisplayRunId: () => 'replacement-display' } as never);
          if (mode === 'removed-during-read') await fsp.writeFile(inventory, JSON.stringify({ version: 1, projects: [] }));
          if (mode === 'revoked-during-read') vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { events: [{ v: 2, type: 'session_state', agentId: 'direct-quick', sessionId: 's', seq: 1, ts: 1, data: { state: 'idle' } }] };
        }) };
      registerChatRuntime(runtime as never);
      // This stand-in implements only part of AgentRuntime (it is registered `as never`), so `===`
      // against it doesn't type-check. Object.is compares the same object references.
      if (mode !== 'unbound') noteQuickAgentRuntime(run, agentRegistry.get('direct-quick'), () => Object.is(getAgentRuntime('direct-quick'), runtime));
      if (mode === 'reused-registration') agentRegistry.register('direct-quick', { projectPath: project, cwd: project, orchestrator: 'claude-code', runtime: 'chat' });
      if (mode === 'unreadable-project') await fsp.writeFile(inventory, '[]broken');
      try {
        const { port } = await startAndPair();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: mode === 'phone' ? 'phone' : 'desktop' });
        const before = await fsp.readFile(inventory);
        const route = '/api/v1/mobile/agents/direct-quick/chat' + (mode === 'historical-session' ? '?sessionId=unrelated-session' : '');
        const response = await request(port, 'GET', route);
        expect(response.status).toBe(mode === 'same' ? 200 : mode === 'phone' || mode === 'historical-session' ? 404 : mode === 'revoked-during-read' ? 403 : mode === 'replaced-during-read' || mode === 'removed-during-read' ? 409 : 500);
        if (mode === 'phone') expect(JSON.parse(response.body)).toEqual({ error: 'agent_not_found' });
        if (mode === 'same') {
          expect(JSON.parse(response.body)).toMatchObject({ sessionId: 's', displayRunId: 'direct-display', readOnly: false });
          expect(JSON.parse(response.body).historyBinding).toBeUndefined();
          const older = await request(port, 'GET', route + '?beforeSeq=2');
          expect(older.status).toBe(404);
          expect(older.body).toContain('quick_session_unavailable');
          expect(annexServer._testing.trackedQuickAgents.has('direct-quick')).toBe(false);
          const caps = await request(port, 'GET', '/api/v1/mobile/capabilities');
          const command = await request(port, 'POST', '/api/v1/mobile/commands', { version: 1, epoch: JSON.parse(caps.body).epoch, commandId: 'direct-read-is-not-write', type: 'chat.send', agentId: 'direct-quick', sessionId: 's', text: 'must not send' });
          expect(command.status).toBe(404);
          expect(JSON.parse(command.body)).toMatchObject({ commandId: 'direct-read-is-not-write', status: 'rejected', error: { code: 'agent_not_found' } });
          expect(command.body).toContain('agent_not_found');
          for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, route)).status).toBe(404);
        } else expect(response.body).not.toContain('direct-display');
        if (['phone', 'unbound', 'reused-registration', 'unreadable-project', 'historical-session'].includes(mode)) expect(runtime.readTranscript).not.toHaveBeenCalled();
        expect(runtime.sendMessage).not.toHaveBeenCalled();
        expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
        if (mode !== 'removed-during-read') expect(await fsp.readFile(inventory)).toEqual(before);
      } finally { base.mockRestore(); clearQuickAgentRuns(); clearChatRuntimes(); agentRegistry.untrack('direct-quick'); await fsp.rm(root, { recursive: true, force: true }); }
    });

    it.each(['same', 'replacement', 'stopped'] as const)('binds chat-page display generation to the admitted runtime after awaited read: %s', async (mode) => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      let running = true;
      const original = { kind: 'chat', agentId: 'a', isRunning: () => running, getState: () => running ? 'idle' : 'sleeping', getSessionId: () => 's', getDisplayRunId: () => running ? 'display-A' : undefined,
        readTranscript: async () => {
          if (mode === 'replacement') registerChatRuntime({ ...original, getDisplayRunId: () => 'display-B' } as never);
          if (mode === 'stopped') running = false;
          return { events: [{ type: 'agent_message', agentId: 'a', sessionId: 's', seq: 3000, ts: 3000, data: { messageId: 'tail', text: 'tail' } }] };
        } };
      registerChatRuntime(original as never);
      try {
        const { port, token } = await startAndPair();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
        const response = await request(port, 'GET', '/api/v1/mobile/agents/a/chat?limit=1', undefined, authHeaders(token));
        expect(response.status).toBe(mode === 'same' ? 200 : 409);
        if (mode === 'same') expect(JSON.parse(response.body).displayRunId).toBe('display-A');
        else expect(response.body).not.toContain('"events"');
        expect(response.body).not.toContain('display-B');
      } finally { clearChatRuntimes(); }
    });

    it('paginates rich chat while preserving pending interactions outside the visible page', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      const events = [
        { type: 'permission_request', agentId: 'a', sessionId: 's', seq: 1, data: { requestId: 'approval', options: [] } },
        { type: 'text_delta', agentId: 'a', sessionId: 's', seq: 2, data: { text: 'hello' } },
        { type: 'text_delta', agentId: 'a', sessionId: 's', seq: 3, data: { text: 'world' } },
      ];
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'waiting_permission',
        getSessionId: () => 's', getCapabilities: () => ({ steer: true }), readTranscript: async () => ({ events }),
        getQueueState: () => ({ queuedMessageIds: ['q1'], queueStateSeq: 2, queueRemovalSupported: true }),
      } as any);
      try {
        const { port, token } = await startAndPair();
        const response = await request(port, 'GET', '/api/v1/mobile/agents/a/chat?limit=1', undefined, authHeaders(token));
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toMatchObject({ sessionId: 's', currentSessionId: 's', readOnly: false,
          state: 'waiting_permission', canStart: false, events: [events[2]], lastSeq: 3, truncated: true, nextBeforeSeq: 3,
          pendingPermissions: [events[0]], pendingQuestions: [],
          queuedMessageIds: ['q1'], queueStateSeq: 2, queueRemovalSupported: true,
        });
        const older = await request(port, 'GET', '/api/v1/mobile/agents/a/chat?beforeSeq=3&limit=1', undefined, authHeaders(token));
        expect(JSON.parse(older.body)).toMatchObject({ events: [events[1]], lastSeq: 3, nextBeforeSeq: 2 });
        expect((await request(port, 'GET', '/api/v1/mobile/agents/a/chat?limit=0', undefined, authHeaders(token))).status).toBe(400);
      } finally { clearChatRuntimes(); }
    });

    it('sends the composer\'s level, model and effort state while the session is live (#2462)', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      const events = [
        { type: 'session_started', agentId: 'a', sessionId: 's', seq: 1, data: { model: 'opus', level: 'ask' } },
        { type: 'session_info', agentId: 'a', sessionId: 's', seq: 2, data: { models: [{ id: 'opus', label: 'Opus' }], efforts: ['low', 'high'], levelNames: { ask: 'default' } } },
        { type: 'model_changed', agentId: 'a', sessionId: 's', seq: 3, data: { modelId: 'opus', effort: 'high', effortIsDefault: true } },
      ];
      const caps = { modelSwitch: 'live', effortSwitch: 'per_turn', effortDefault: true, liveLevels: ['plan', 'ask', 'full_access'] };
      const { port, token } = await startAndPair();
      const chat = async () => JSON.parse((await request(port, 'GET', '/api/v1/mobile/agents/a/chat', undefined, authHeaders(token))).body);
      expect((await chat()).chatControls).toBeNull();
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle',
        getSessionId: () => 's', getCapabilities: () => caps, readTranscript: async () => ({ events }) } as any);
      try {
        expect((await chat()).chatControls).toEqual({
          model: 'opus', startModel: 'opus', modelUnknown: false, effort: 'high', effortIsDefault: true, effortReported: true, level: 'ask',
          models: [{ id: 'opus', label: 'Opus' }], efforts: ['low', 'high'], levelNames: { ask: 'default' },
          liveLevels: ['plan', 'ask', 'full_access'], modelSwitch: 'live', effortSwitch: 'per_turn', effortDefault: true,
          switchNote: 'Model changes apply now; effort changes from the next message.',
          context: null,
        });
      } finally { clearChatRuntimes(); }
    });

    it('sends the live session\'s slash commands, bounded, and null when not live', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      const events = [
        { type: 'commands_available', agentId: 'a', sessionId: 's', seq: 1, data: { commands: [{ name: 'old' }] } },
        { type: 'commands_available', agentId: 'a', sessionId: 's', seq: 2, data: { commands: [{ name: 'compact', description: 'Compact', startOnly: true }, { name: 'bad name' }] } },
        { type: 'agent_message', agentId: 'a', sessionId: 's', seq: 3, data: { messageId: 'm', text: 'hi' } },
      ];
      const { port, token } = await startAndPair();
      const chat = async (q = '') => JSON.parse((await request(port, 'GET', `/api/v1/mobile/agents/a/chat${q}`, undefined, authHeaders(token))).body);
      expect((await chat()).slashCommands).toBeNull();
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle',
        getSessionId: () => 's', getCapabilities: () => ({ slashCommands: true }), readTranscript: async () => ({ events }) } as any);
      try {
        // A page that ends before the session's commands_available still carries them.
        const body = await chat('?limit=1');
        expect(body.events.map((e: { seq: number }) => e.seq)).toEqual([3]);
        expect(body.slashCommands).toEqual([{ name: 'compact', description: 'Compact', startOnly: true }]);
      } finally { clearChatRuntimes(); }
    });

    it('sends the agent folders, and that any path is served, only while rich content is on (#2457, #2478)', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      const { port, token } = await startAndPair();
      const chat = async () => JSON.parse((await request(port, 'GET', '/api/v1/mobile/agents/a/chat', undefined, authHeaders(token))).body);
      vi.mocked(getExperimentalSettings).mockReturnValue({ richChatContent: false } as any);
      try {
        expect(await chat()).toMatchObject({ contentRoots: [], contentAnyPath: false });
        expect(agentFolders).not.toHaveBeenCalled();
      } finally { vi.mocked(getExperimentalSettings).mockReturnValue({} as any); }
      try {
        expect(await chat()).toMatchObject({ contentRoots: ['/test/project/.clubhouse/agents/a', '/test/project'], contentAnyPath: true });
        expect(agentFolders).toHaveBeenCalledWith('a');
        // A failed lookup offers no absolute links rather than failing the snapshot.
        vi.mocked(agentFolders).mockRejectedValueOnce(new Error('boom'));
        expect((await chat()).contentRoots).toEqual([]);
      } finally { vi.mocked(getExperimentalSettings).mockReturnValue({} as any); }
    });
    it('uses epoch-aware top-level replay metadata without changing legacy replay', async () => {
      const { port, token } = await startAndPair();
      const capability = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
      const { EventEmitter } = await import('events');
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
      const firstFrame = new Promise<void>((resolve) => { ws.send.mockImplementationOnce(() => resolve()); });
      annexServer._testing.wss!.emit('connection', ws);
      // Replay frames are held until the first snapshot build ends, with a snapshot or an error frame.
      await firstFrame;
      ws.send.mockClear();
      const seq = _eventReplay.pushEvent('chat:event', { agentId: 'a', event: { type: 'turn_ended' } });
      ws.emit('message', JSON.stringify({ type: 'mobile:replay', epoch: capability.epoch, since: seq - 1 }));
      let frames = ws.send.mock.calls.map(([data]) => JSON.parse(data));
      expect(frames).toEqual([
        { type: 'replay:start', epoch: capability.epoch, fromSeq: seq, toSeq: seq, count: 1 },
        { type: 'chat:event', seq, payload: { agentId: 'a', event: { type: 'turn_ended' } }, replayed: true },
        { type: 'replay:end', epoch: capability.epoch },
      ]);
      for (const cursor of [{ epoch: 'old', since: seq }, { epoch: capability.epoch, since: seq + 1 }, { epoch: capability.epoch, since: -1 }]) {
        ws.send.mockClear(); ws.emit('message', JSON.stringify({ type: 'mobile:replay', ...cursor }));
        expect(JSON.parse(ws.send.mock.calls[0][0])).toMatchObject({ type: 'replay:gap', epoch: capability.epoch, lastSeq: seq });
      }
      ws.send.mockClear(); ws.emit('message', JSON.stringify({ type: 'replay', since: seq - 1 }));
      frames = ws.send.mock.calls.map(([data]) => JSON.parse(data));
      expect(frames[0]).toEqual({ type: 'replay:start', fromSeq: seq, toSeq: seq, count: 1 });
      expect(frames[frames.length - 1]).toEqual({ type: 'replay:end' });
      // An exited agent removes interior replay entries while other agents retain older events.
      const other = _eventReplay.pushEvent('chat:event', { agentId: 'retained' });
      _eventReplay.pushEvent('chat:event', { agentId: 'exited' });
      const last = _eventReplay.pushEvent('pty:exit', { agentId: 'retained' });
      _eventReplay.clearForAgent('exited');
      ws.send.mockClear(); ws.emit('message', JSON.stringify({ type: 'mobile:replay', epoch: capability.epoch, since: other }));
      // Its seq is passed over by a frame of its own, so the phone's cursor meets no hole.
      expect(ws.send.mock.calls.map(([data]) => JSON.parse(data))).toEqual([
        { type: 'replay:start', epoch: capability.epoch, fromSeq: other + 1, toSeq: last, count: 2 },
        { type: 'seq:skipped', seq: other + 1, replayed: true },
        { type: 'pty:exit', seq: last, payload: { agentId: 'retained' }, replayed: true },
        { type: 'replay:end', epoch: capability.epoch },
      ]);

      // Legacy replay takes no event after the first it cannot send.
      const telemetry = await import('../telemetry/annex-telemetry');
      const recorded = vi.spyOn(telemetry, 'recordReplay');
      // `type` is read only when the replay loop takes the event up to send it.
      const taken: number[] = [];
      vi.spyOn(_eventReplay, 'getEventsSince').mockReturnValue([1, 2, 3, 4].map((id) => ({
        seq: id, payload: {}, timestamp: 0, bytes: 2, get type() { taken.push(id); return 'chat:event'; },
      })));
      const replayClosingAfter = (closeAfter: number | null) => {
        taken.length = 0; recorded.mockClear(); ws.send.mockClear();
        ws.send.mockImplementation((data: string) => { if (JSON.parse(data).seq === closeAfter) ws.readyState = 3; });
        ws.emit('message', JSON.stringify({ type: 'replay', since: 0 }));
        const sent = ws.send.mock.calls.map(([data]) => JSON.parse(data)).map((frame) => frame.seq ?? frame.type);
        return { taken: [...taken], sent, recorded: recorded.mock.calls.map(([result]) => result) };
      };
      expect(replayClosingAfter(null)).toEqual({ taken: [1, 2, 3, 4], sent: ['replay:start', 1, 2, 3, 4, 'replay:end'], recorded: ['ok'] });
      expect(replayClosingAfter(1)).toEqual({ taken: [1, 2], sent: ['replay:start', 1], recorded: ['send_failed'] });
    });

    it('echoes user images to remote clients as mediaRefs without desktop paths (#2453)', async () => {
      const ref = `${'ab'.repeat(32)}.png`;
      const userMessage = { v: 1, type: 'user_message', agentId: 'a', sessionId: 's', seq: 1, ts: 1, data: { messageId: 'm', clientCommandId: 'c', source: 'annex', delivery: 'prompt', content: [
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', path: '/Users/me/Library/Application Support/Clubhouse/chat-attachments/a/x.png', mediaRef: ref, width: 4, height: 5 },
      ] } };
      const remote = [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', mediaRef: ref, width: 4, height: 5, path: 'x.png' }];
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle', getSessionId: () => 's',
        getCapabilities: () => ({ images: true }), readTranscript: async () => ({ events: [userMessage] }) } as any);
      try {
        const { port, token } = await startAndPair();
        const snapshot = await request(port, 'GET', '/api/v1/mobile/agents/a/chat', undefined, authHeaders(token));
        expect(JSON.parse(snapshot.body).events[0].data.content).toEqual(remote);
        expect(snapshot.body).not.toContain('/Users/me');
        // Broadcast frames are what the replay buffer holds.
        const before = _eventReplay.getLastSeq();
        publishChatEvent(userMessage as any);
        const frames = (_eventReplay.getEventsSince(before) ?? []).filter((f) => f.type === 'chat:event');
        expect(frames).toHaveLength(1);
        expect((frames[0].payload as any).event.data.content).toEqual(remote);
        expect(JSON.stringify(frames)).not.toContain('/Users/me');
      } finally { clearChatRuntimes(); }
    });

    it('caps WebSocket frames and advertises attachments (#2453)', async () => {
      const { port, token } = await startAndPair();
      expect(annexServer._testing.wss!.options.maxPayload).toBe(annexServer.WS_MAX_PAYLOAD);
      expect(annexServer.WS_MAX_PAYLOAD).toBeLessThan(16 * 1024 * 1024);
      const capability = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
      expect(capability.attachments).toEqual({ version: 1, imageTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], maxImageBytes: 3932160, maxCount: 10 });
    });

    it('P6 clipboard entry point refuses over the existing cap before decoding or touching a file', () => {
      const write = vi.spyOn(fs, 'writeFileSync');
      expect(annexServer.handleClipboardImage('pty-1', 'a'.repeat(10 * 1024 * 1024 + 1), 'image/png')).toEqual({ code: 'too_large', message: 'clipboard:image data exceeds 10MB limit' });
      expect(write).not.toHaveBeenCalled(); write.mockRestore();
    });

    it('refuses clipboard:image for chat agents and sniffs the bytes for terminal agents (#2453)', () => {
      vi.mocked(ptyManagerModule.write).mockClear();
      registerChatRuntime({ kind: 'chat', agentId: 'chat-1', isRunning: () => true } as any);
      try {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
        expect(annexServer.handleClipboardImage('chat-1', png, 'image/png')).toMatchObject({ code: 'chat_agent_unsupported' });
        expect(annexServer.handleClipboardImage('pty-1', Buffer.from('#!/bin/sh').toString('base64'), 'image/png')).toMatchObject({ code: 'unsupported_image' });
        expect(ptyManagerModule.write).not.toHaveBeenCalled();
        // A PNG claimed to be a JPEG is saved as what it is.
        expect(annexServer.handleClipboardImage('pty-1', png, 'image/jpeg')).toBeUndefined();
        const pasted = vi.mocked(ptyManagerModule.write).mock.calls[0][1];
        expect(pasted).toMatch(/clipboard-paste-[0-9a-f]{8}\.png/);
        expect(pasted.endsWith('.png\u001b[201~')).toBe(true);
      } finally { clearChatRuntimes(); }
    });
  });
});
