/**
 * Annex server remote parity routes for managing the host: agents, projects,
 * Annex settings and network members, telemetry settings, and the managed
 * library, app settings and logging, and feedback. Split from annex-server.test.ts
 * (#4519), whose mocks it shares.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { deletePatchCommandFixture, suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { app } from 'electron';
import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import * as tlsLib from 'tls';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import * as permissionQueue from './annex-permission-queue';
import * as agentConfigModule from './agent-config';
import * as managedAgentService from './managed-agents';
import * as projectStore from './project-store';
import { currentSettingsOrigin } from './settings-audit';
import { TEST_CONTROLLER, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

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

  describe('agent parity read routes (#4666)', () => {
    it('serves all seven read routes through the host services for a paired controller', async () => {
      const helperIndex = await import('./helper-index');
      const orchPolicy = await import('./orchestration-policy');
      const grantsSvc = await import('./agent-grants-service');
      const toolReg = await import('./clubhouse-mcp/tool-registry');

      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_a', name: 'A', path: '/test/a' },
        { id: 'proj_b', name: 'B', path: '/test/b' },
      ] as never);
      vi.mocked(helperIndex.listHelpersEverywhere).mockResolvedValueOnce([
        { projectPath: '/test/b', config: { id: 'h1', name: 'h1', color: 'indigo', createdAt: '2026-01-01', disposedAt: '2026-01-02' } as never },
      ]);
      vi.mocked(agentConfigModule.getDisposeChecks).mockResolvedValueOnce({ dirty: 2, unpushed: 1, unmerged: 0 });
      vi.mocked(agentConfigModule.resolveHelpersForDelete).mockResolvedValueOnce({ ok: true, message: 'Would delete 1 helper(s)', helperIds: ['h1'] });
      vi.mocked(orchPolicy.resolveHelperLaunchSettings).mockResolvedValueOnce({
        freeAgentMode: false,
        permissionMode: 'auto',
        access: 'auto_edit',
        level: 'auto',
        ceiling: 'auto',
        ceilingAccess: 'auto_edit',
        clamped: true,
      });
      vi.mocked(grantsSvc.readAgentGrants).mockResolvedValueOnce({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: true });
      vi.mocked(toolReg.grantToolMap).mockReturnValueOnce({ 'agent.read': ['read_output'] });
      vi.mocked(agentConfigModule.getBackupInfo).mockResolvedValueOnce({ backupAgents: [], currentCount: 0, recoveryRequired: true });

      const { port } = await startAndPair();

      const helpersRes = await request(port, 'GET', '/api/v1/projects/proj_a/agents/orch_1/helpers?recursive=false&includeDisposed=true');
      expect(helpersRes.status).toBe(200);
      expect(JSON.parse(helpersRes.body)).toEqual([
        { projectId: 'proj_b', projectPath: '/test/b', config: expect.objectContaining({ id: 'h1', disposedAt: '2026-01-02' }) },
      ]);
      expect(helperIndex.listHelpersEverywhere).toHaveBeenCalledWith('/test/a', 'orch_1', { recursive: false, includeDisposed: true });

      const checksRes = await request(port, 'GET', '/api/v1/projects/proj_a/agents/h1/dispose-checks');
      expect(checksRes.status).toBe(200);
      expect(JSON.parse(checksRes.body)).toEqual({ dirty: 2, unpushed: 1, unmerged: 0 });
      expect(agentConfigModule.getDisposeChecks).toHaveBeenCalledWith('/test/a', 'h1');

      const previewRes = await request(port, 'GET', '/api/v1/projects/proj_a/agents/orch_1/delete-helpers-preview?choice=dispose');
      expect(previewRes.status).toBe(200);
      expect(JSON.parse(previewRes.body)).toEqual({ ok: true, message: 'Would delete 1 helper(s)', helperIds: ['h1'] });
      expect(agentConfigModule.resolveHelpersForDelete).toHaveBeenCalledWith('/test/a', 'orch_1', 'dispose', { dryRun: true });

      const accessRes = await request(port, 'GET', '/api/v1/projects/proj_a/agents/orch_1/helper-access?helperProvider=claude-code');
      expect(accessRes.status).toBe(200);
      expect(JSON.parse(accessRes.body)).toEqual({
        freeAgentMode: false,
        permissionMode: 'auto',
        access: 'auto_edit',
        level: 'auto',
        ceiling: 'auto',
        ceilingAccess: 'auto_edit',
        clamped: true,
      });
      expect(orchPolicy.resolveHelperLaunchSettings).toHaveBeenCalledWith('/test/a', 'orch_1', { helperProvider: 'claude-code' });

      const grantsRes = await request(port, 'GET', '/api/v1/projects/proj_a/agents/orch_1/grants');
      expect(grantsRes.status).toBe(200);
      expect(JSON.parse(grantsRes.body)).toEqual({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: true });
      expect(grantsSvc.readAgentGrants).toHaveBeenCalledWith('/test/a', 'orch_1');

      const toolsRes = await request(port, 'GET', '/api/v1/app/grant-tools');
      expect(toolsRes.status).toBe(200);
      expect(JSON.parse(toolsRes.body)).toEqual({ 'agent.read': ['read_output'] });

      const backupRes = await request(port, 'GET', '/api/v1/projects/proj_a/agent-backup');
      expect(backupRes.status).toBe(200);
      expect(JSON.parse(backupRes.body)).toEqual({ backupAgents: [], currentCount: 0, recoveryRequired: true });
      expect(agentConfigModule.getBackupInfo).toHaveBeenCalledWith('/test/a');
    });

    it('refuses unpaired callers on every new read route', async () => {
      const { port } = await startAndPair();
      const routes = [
        '/api/v1/projects/proj_a/agents/orch_1/helpers',
        '/api/v1/projects/proj_a/agents/h1/dispose-checks',
        '/api/v1/projects/proj_a/agents/orch_1/delete-helpers-preview?choice=dispose',
        '/api/v1/projects/proj_a/agents/orch_1/helper-access',
        '/api/v1/projects/proj_a/agents/orch_1/grants',
        '/api/v1/app/grant-tools',
        '/api/v1/projects/proj_a/agent-backup',
      ];
      for (const route of routes) {
        asUnpaired();
        const res = await request(port, 'GET', route);
        expect(res.status, route).toBe(401);
      }
    });

    it('refuses satellite-only peers on every new read route', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      const routes = [
        '/api/v1/projects/proj_a/agents/orch_1/helpers',
        '/api/v1/projects/proj_a/agents/h1/dispose-checks',
        '/api/v1/projects/proj_a/agents/orch_1/delete-helpers-preview?choice=keep',
        '/api/v1/projects/proj_a/agents/orch_1/helper-access',
        '/api/v1/projects/proj_a/agents/orch_1/grants',
        '/api/v1/app/grant-tools',
        '/api/v1/projects/proj_a/agent-backup',
      ];
      for (const route of routes) {
        const res = await request(port, 'GET', route);
        expect(res.status, route).toBe(403);
        expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
      }
    });

    it('refuses malformed ids with 400 invalid_id and invalid queries with 400 invalid_query', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj_a', name: 'A', path: '/test/a' }] as never);
      const { port } = await startAndPair();

      for (const badPath of [
        '/api/v1/projects/..%2Fetc/agents/orch_1/helpers',
        '/api/v1/projects/proj_a/agents/bad%2Fid/dispose-checks',
        '/api/v1/projects/proj_a/agents/%E0%A4%A/delete-helpers-preview?choice=dispose',
        '/api/v1/projects/proj_a/agents/agent@other/helper-access',
        '/api/v1/projects/proj_a/agents/..%20/grants',
        '/api/v1/projects/..%2Fetc/agent-backup',
      ]) {
        const res = await request(port, 'GET', badPath);
        expect(res.status, badPath).toBe(400);
        expect(JSON.parse(res.body).error).toBe('invalid_id');
      }

      const badChoice = await request(port, 'GET', '/api/v1/projects/proj_a/agents/orch_1/delete-helpers-preview?choice=invalid');
      expect(badChoice.status).toBe(400);
      expect(JSON.parse(badChoice.body).error).toBe('invalid_query');
    });

    it('refuses in-flight revoked peers with 403 authorization_revoked and sends no grant data', async () => {
      const grantsSvc = await import('./agent-grants-service');
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj_a', name: 'A', path: '/test/a' }] as never);
      const { port } = await startAndPair();
      vi.mocked(grantsSvc.readAgentGrants).mockImplementationOnce(async () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue(null as never);
        return { rows: [], carried: [], helper: false, dispatcher: false, orchestrates: true };
      });
      const res = await request(port, 'GET', '/api/v1/projects/proj_a/agents/orch_1/grants');
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ error: 'authorization_revoked' });
    });

    it('never allows agent-call or federation dispatcher-read callers to write grants', async () => {
      const grantsSvc = await import('./agent-grants-service');
      vi.mocked(grantsSvc.setAgentGrant).mockClear();
      vi.mocked(grantsSvc.resetAgentGrants).mockClear();
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'member', kind: 'desktop' } as never);
      const agentCallRes = await request(port, 'POST', '/api/v1/network/agent-call', {
        callerId: 'agent_remote',
        targetId: 'orch_1',
        tool: 'set_grant',
        args: { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' },
      });
      expect(agentCallRes.status).toBeGreaterThanOrEqual(400);
      const fedReadRes = await request(
        port,
        'GET',
        '/api/v1/network/dispatcher-read?callerId=disp&targetId=disp&tool=set_grant&args=%7B%7D&sender=s1&receiver=r1',
      );
      expect(fedReadRes.status).toBeGreaterThanOrEqual(400);
      expect(grantsSvc.setAgentGrant).not.toHaveBeenCalled();
      expect(grantsSvc.resetAgentGrants).not.toHaveBeenCalled();
    });

    it('redacts secret MCP flags and secret-looking commands in helpers and agent-backup responses', async () => {
      const helperIndex = await import('./helper-index');
      const secretConfig = {
        id: 'h_secret',
        name: 'secret-helper',
        color: 'indigo',
        createdAt: '2026-01-01',
        mcpConfigs: { srv: { '--token': 'tok_secret_value_12345', '--mode': 'read' } },
        buildCommand: 'deploy --api-key secret_build_key_999',
        testCommand: 'TOKEN=test_secret_xyz npm test',
        lintCommand: 'lint https://user:lintpass@example.com',
        mission: 'Use sk-1234567890abcdef1234567890',
        quickAgentDefaults: { systemPrompt: 'Auth Bearer secret_bearer_999' },
      };
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj_a', name: 'A', path: '/test/a' }] as never);
      vi.mocked(helperIndex.listHelpersEverywhere).mockResolvedValueOnce([{ projectPath: '/test/a', config: secretConfig as never }]);
      vi.mocked(agentConfigModule.getBackupInfo).mockResolvedValueOnce({
        backupAgents: [secretConfig as never],
        currentCount: 0,
        recoveryRequired: true,
      });

      const { port } = await startAndPair();
      const helpersRes = await request(port, 'GET', '/api/v1/projects/proj_a/agents/orch_1/helpers?includeDisposed=true');
      expect(helpersRes.status).toBe(200);
      expect(helpersRes.body).toContain('<redacted>');
      for (const secret of ['tok_secret_value_12345', 'secret_build_key_999', 'test_secret_xyz', 'lintpass', 'sk-1234567890abcdef1234567890', 'secret_bearer_999']) {
        expect(helpersRes.body).not.toContain(secret);
      }
      expect(JSON.parse(helpersRes.body)[0].config.mcpConfigs.srv['--token']).toBe('<redacted>');
      expect(JSON.parse(helpersRes.body)[0].config.mcpConfigs.srv['--mode']).toBe('read');

      const backupRes = await request(port, 'GET', '/api/v1/projects/proj_a/agent-backup');
      expect(backupRes.status).toBe(200);
      expect(backupRes.body).toContain('<redacted>');
      for (const secret of ['tok_secret_value_12345', 'secret_build_key_999', 'test_secret_xyz', 'lintpass', 'sk-1234567890abcdef1234567890', 'secret_bearer_999']) {
        expect(backupRes.body).not.toContain(secret);
      }
      expect(JSON.parse(backupRes.body).backupAgents[0].mcpConfigs.srv['--token']).toBe('<redacted>');
      expect(JSON.parse(backupRes.body).backupAgents[0].mcpConfigs.srv['--mode']).toBe('read');
    });
  });

  describe('agent parity write routes (#4666)', () => {
    it('executes all seven write routes through the same host services with person audit surface', async () => {
      const orchPolicy = await import('./orchestration-policy');
      const grantsSvc = await import('./agent-grants-service');
      const cleanup = await import('./disposed-helper-cleanup');

      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj_a', name: 'A', path: '/test/a' }] as never);
      vi.mocked(agentConfigModule.getDurableConfig).mockResolvedValue({
        id: 'h_disp',
        name: 'old-helper',
        color: 'indigo',
        createdAt: '2026-01-01',
        disposedAt: '2026-01-02',
      } as never);
      vi.mocked(agentConfigModule.deleteUnregister).mockResolvedValue({ ok: true, message: 'Removed from agents list' });
      vi.mocked(cleanup.removeDisposedHelpersOf).mockResolvedValue(1);
      vi.mocked(orchPolicy.turnOffOrchestration).mockResolvedValueOnce({ ok: true, message: 'Orchestration turned off', helperIds: ['h1'] });
      vi.mocked(agentConfigModule.updateSessionName).mockResolvedValueOnce(undefined);

      const grantSurfaces: string[] = [];
      vi.mocked(grantsSvc.setAgentGrant).mockImplementationOnce(async () => {
        grantSurfaces.push(currentSettingsOrigin().surface);
        return { rows: [], carried: [], helper: false, dispatcher: false, orchestrates: true };
      });
      vi.mocked(grantsSvc.resetAgentGrants).mockImplementationOnce(async () => {
        grantSurfaces.push(currentSettingsOrigin().surface);
        return { rows: [], carried: [], helper: false, dispatcher: false, orchestrates: true };
      });
      vi.mocked(agentConfigModule.restoreFromBackup).mockResolvedValueOnce({
        restoredCount: 1,
        agents: [{
          id: 'a1',
          name: 'a1',
          color: 'indigo',
          createdAt: '2026-01-01',
          mcpConfigs: { srv: { '--token': 'restore_route_secret', '--mode': 'read' } },
          buildCommand: 'deploy --api-key restore_cmd_secret',
        } as never],
      });

      const { port } = await startAndPair();

      const rmOne = await request(port, 'POST', '/api/v1/projects/proj_a/agents/h_disp/remove-disposed', {});
      expect(rmOne.status).toBe(200);
      expect(JSON.parse(rmOne.body)).toEqual({ ok: true, message: 'Removed from agents list' });

      const rmMany = await request(port, 'POST', '/api/v1/agents/remove-disposed', {
        entries: [{ projectId: 'proj_a', agentId: 'h_disp' }],
      });
      expect(rmMany.status).toBe(200);
      expect(JSON.parse(rmMany.body)).toEqual({ removed: 1, failed: [] });

      const turnOff = await request(port, 'POST', '/api/v1/projects/proj_a/agents/orch_1/turn-off-orchestration', { choice: 'dispose', force: true });
      expect(turnOff.status).toBe(200);
      expect(orchPolicy.turnOffOrchestration).toHaveBeenCalledWith('/test/a', 'orch_1', 'dispose', { force: true });

      const renameSession = await request(port, 'POST', '/api/v1/agents/orch_1/sessions/sess-1/name', {
        projectId: 'proj_a',
        friendlyName: 'Parity work',
      });
      expect(renameSession.status).toBe(200);
      expect(agentConfigModule.updateSessionName).toHaveBeenCalledWith('/test/a', 'orch_1', 'sess-1', 'Parity work');

      const setGrant = await request(port, 'POST', '/api/v1/projects/proj_a/agents/orch_1/grants', {
        action: 'agent.read',
        target: { kind: 'any' },
        mode: 'allow',
      });
      expect(setGrant.status).toBe(200);
      expect(grantsSvc.setAgentGrant).toHaveBeenCalledWith('/test/a', 'orch_1', {
        action: 'agent.read',
        target: { kind: 'any' },
        mode: 'allow',
      });

      const resetGrants = await request(port, 'POST', '/api/v1/projects/proj_a/agents/orch_1/grants/reset', {});
      expect(resetGrants.status).toBe(200);
      expect(grantsSvc.resetAgentGrants).toHaveBeenCalledWith('/test/a', 'orch_1');

      // Both grant writes must carry a person settings surface, never an agent or default surface.
      expect(grantSurfaces).toEqual(['annex_desktop', 'annex_desktop']);

      const restore = await request(port, 'POST', '/api/v1/projects/proj_a/agent-backup/restore', {});
      expect(restore.status).toBe(200);
      expect(JSON.parse(restore.body).restoredCount).toBe(1);
      expect(restore.body).not.toContain('restore_route_secret');
      expect(restore.body).not.toContain('restore_cmd_secret');
      expect(JSON.parse(restore.body).agents[0].mcpConfigs.srv['--token']).toBe('<redacted>');
      expect(JSON.parse(restore.body).agents[0].mcpConfigs.srv['--mode']).toBe('read');
    });

    it('refuses unpaired callers and satellite-only peers on all seven write routes', async () => {
      const { port } = await startAndPair();
      const routes: Array<[string, unknown]> = [
        ['/api/v1/projects/proj_a/agents/h1/remove-disposed', {}],
        ['/api/v1/agents/remove-disposed', { entries: [] }],
        ['/api/v1/projects/proj_a/agents/orch_1/turn-off-orchestration', { choice: 'keep' }],
        ['/api/v1/agents/orch_1/sessions/sess-1/name', { projectId: 'proj_a', friendlyName: 'x' }],
        ['/api/v1/projects/proj_a/agents/orch_1/grants', { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' }],
        ['/api/v1/projects/proj_a/agents/orch_1/grants/reset', {}],
        ['/api/v1/projects/proj_a/agent-backup/restore', {}],
      ];
      for (const [route, body] of routes) {
        asUnpaired();
        const res = await request(port, 'POST', route, body);
        expect(res.status, `unpaired ${route}`).toBe(401);
      }
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [route, body] of routes) {
        const res = await request(port, 'POST', route, body);
        expect(res.status, `satellite ${route}`).toBe(403);
        expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
      }
    });

    it('refuses malformed ids and forged grant metadata on write routes without mutating', async () => {
      const grantsSvc = await import('./agent-grants-service');
      vi.mocked(grantsSvc.setAgentGrant).mockClear();
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'proj_a', name: 'A', path: '/test/a' }] as never);
      const { port } = await startAndPair();

      for (const [route, body] of [
        ['/api/v1/projects/..%2Fetc/agents/h1/remove-disposed', {}],
        ['/api/v1/agents/remove-disposed', { entries: [{ projectId: '../etc', agentId: 'h1' }] }],
        ['/api/v1/projects/proj_a/agents/bad%2Fid/turn-off-orchestration', { choice: 'keep' }],
        ['/api/v1/agents/orch_1/sessions/..%2Fevil/name', { projectId: 'proj_a', friendlyName: 'x' }],
        ['/api/v1/projects/proj_a/agents/agent@host/grants', { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' }],
        ['/api/v1/projects/proj_a/agents/%E0%A4%A/grants/reset', {}],
        ['/api/v1/projects/..%2Fetc/agent-backup/restore', {}],
      ] as Array<[string, unknown]>) {
        const res = await request(port, 'POST', route, body);
        expect(res.status, route).toBe(400);
        expect(JSON.parse(res.body).error).toBe('invalid_id');
      }

      const forgedGrant = await request(port, 'POST', '/api/v1/projects/proj_a/agents/orch_1/grants', {
        action: 'agent.read',
        target: { kind: 'any' },
        mode: 'allow',
        by: 'agent',
      });
      expect(forgedGrant.status).toBe(400);
      expect(JSON.parse(forgedGrant.body).error).toBe('invalid_body');
      expect(grantsSvc.setAgentGrant).not.toHaveBeenCalled();
    });

    it('exposes no MCP tool or federation call that can write grants', async () => {
      const toolReg = await import('./clubhouse-mcp/tool-registry');
      const grantsSvc = await import('./agent-grants-service');
      vi.mocked(grantsSvc.setAgentGrant).mockClear();
      vi.mocked(grantsSvc.resetAgentGrants).mockClear();

      const toolNames = toolReg.listToolGrants().map((t) => t.name);
      expect(toolNames.some((name) => /set_grant|reset_grant|write_grant/i.test(name))).toBe(false);

      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'member', kind: 'desktop' } as never);
      for (const tool of ['set_grant', 'reset_grants', 'agent:set-grant', 'agent:reset-grants']) {
        const callRes = await request(port, 'POST', '/api/v1/network/agent-call', {
          callerId: 'agent_remote',
          targetId: 'orch_1',
          tool,
          args: { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' },
        });
        expect(callRes.status).toBeGreaterThanOrEqual(400);
      }
      expect(grantsSvc.setAgentGrant).not.toHaveBeenCalled();
      expect(grantsSvc.resetAgentGrants).not.toHaveBeenCalled();
    });
  });

  describe('project parity routes (#4675)', () => {
    it('serves repo-keys, check-git, git-init, reorder, clubhouse-files and project state for a paired controller', async () => {
      const repoKeysSvc = await import('./project-repo-keys');
      const stateStore = await import('./project-state-store');
      const pathSandbox = await import('./path-sandbox');
      const gitSvc = await import('./git-service');
      vi.spyOn(repoKeysSvc, 'repoKeysFor').mockResolvedValueOnce({ proj_a: 'github.com/org/alpha' });
      vi.spyOn(pathSandbox, 'assertAllowedPath').mockResolvedValue(undefined);
      vi.spyOn(gitSvc, 'isInsideGitRepo').mockResolvedValueOnce(true);
      vi.mocked(stateStore.isProjectStateReady).mockReturnValue(true);
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_a', name: 'Alpha', path: '/test/a' },
        { id: 'proj_b', name: 'Beta', path: '/test/b' },
      ] as never);
      vi.mocked(projectStore.reorder).mockResolvedValueOnce([
        { id: 'proj_b', name: 'Beta', path: '/test/b' },
        { id: 'proj_a', name: 'Alpha', path: '/test/a' },
      ] as never);

      const { port } = await startAndPair();

      const repoKeysRes = await request(port, 'GET', '/api/v1/projects/repo-keys');
      expect(repoKeysRes.status).toBe(200);
      expect(JSON.parse(repoKeysRes.body)).toEqual({ repoKeys: { proj_a: 'github.com/org/alpha' } });

      const checkGitRes = await request(port, 'GET', '/api/v1/projects/proj_a/check-git');
      expect(checkGitRes.status).toBe(200);
      expect(JSON.parse(checkGitRes.body)).toEqual({ isGitRepo: true });

      const reorderRes = await request(port, 'POST', '/api/v1/projects/reorder', { orderedIds: ['proj_b', 'proj_a'] });
      expect(reorderRes.status).toBe(200);
      expect(JSON.parse(reorderRes.body).projects.map((p: { id: string }) => p.id)).toEqual(['proj_b', 'proj_a']);

      const filesRes = await request(port, 'GET', '/api/v1/projects/proj_a/clubhouse-files');
      expect(filesRes.status).toBe(200);
      expect(Array.isArray(JSON.parse(filesRes.body).files)).toBe(true);

      const stateRes = await request(port, 'POST', '/api/v1/projects/state', {
        op: { type: 'setIdleDays', days: 14 },
      });
      expect(stateRes.status).toBe(200);
      expect(JSON.parse(stateRes.body).state.idleDays).toBe(14);
    });

    it('refuses unpaired callers, satellite peers, and malformed ids on #4675 project parity routes', async () => {
      const { port } = await startAndPair();
      const routes: Array<['GET' | 'POST', string, unknown?]> = [
        ['GET', '/api/v1/projects/repo-keys'],
        ['GET', '/api/v1/projects/proj_a/check-git'],
        ['POST', '/api/v1/projects/proj_a/git-init', {}],
        ['POST', '/api/v1/projects/reorder', { orderedIds: ['proj_a'] }],
        ['GET', '/api/v1/projects/proj_a/clubhouse-files'],
        ['POST', '/api/v1/projects/state', { op: { type: 'setIdleDays', days: 7 } }],
      ];
      for (const [method, route, body] of routes) {
        asUnpaired();
        const res = await request(port, method, route, body);
        expect(res.status, `unpaired ${method} ${route}`).toBe(401);
      }
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [method, route, body] of routes) {
        const res = await request(port, method, route, body);
        expect(res.status, `satellite ${method} ${route}`).toBe(403);
        expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
      }

      // Non-controller peer role is also refused on all routes.
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'observer' } as never);
      for (const [method, route, body] of routes) {
        const res = await request(port, method, route, body);
        expect(res.status, `non-controller ${method} ${route}`).toBe(403);
        expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
      }

      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      for (const [method, route, body] of [
        ['GET', '/api/v1/projects/..%2Fetc/check-git'],
        ['POST', '/api/v1/projects/..%2Fetc/git-init', {}],
        ['GET', '/api/v1/projects/..%2Fetc/clubhouse-files'],
        ['POST', '/api/v1/projects/reorder', { orderedIds: ['../etc'] }],
      ] as Array<['GET' | 'POST', string, unknown?]>) {
        const res = await request(port, method, route, body);
        expect(res.status, `bad id ${route}`).toBe(400);
        expect(JSON.parse(res.body).error).toBe('invalid_id');
      }

      // Remote-supplied identity fields and extra op keys are rejected on /api/v1/projects/state.
      const identityRes = await request(port, 'POST', '/api/v1/projects/state', {
        clientId: 'local-window',
        seq: 1,
        op: { type: 'setIdleDays', days: 7 },
      });
      expect(identityRes.status).toBe(400);
      expect(JSON.parse(identityRes.body).error).toBe('invalid_body');

      // Sandbox denial maps to a closed 403 without leaking host filesystem paths.
      const pathSandbox = await import('./path-sandbox');
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_a', name: 'Alpha', path: '/Users/secret/private/alpha' },
      ] as never);
      vi.spyOn(pathSandbox, 'assertAllowedPath').mockRejectedValueOnce(new Error('Denied: /Users/secret/private/alpha'));
      const deniedRes = await request(port, 'POST', '/api/v1/projects/proj_a/git-init', {});
      expect(deniedRes.status).toBe(403);
      expect(JSON.parse(deniedRes.body)).toEqual({ error: 'path_not_allowed' });
      expect(deniedRes.body).not.toContain('/Users/secret');
    });

    it('enforces commit-time precondition (403) and post-commit revocation (409 committed) on project writes and runs inside withSettingsSurface', async () => {
      const pathSandbox = await import('./path-sandbox');
      const settingsAudit = await import('./settings-audit');
      const repoKeysSvc = await import('./project-repo-keys');
      const { port } = await startAndPair();
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_a', name: 'Alpha', path: '/test/alpha' },
      ] as never);

      // Verify both read and write routes execute inside withSettingsSurface.
      let readSurface: unknown;
      vi.spyOn(repoKeysSvc, 'repoKeysFor').mockImplementationOnce(async () => {
        readSurface = settingsAudit.currentSettingsOrigin().surface;
        return {};
      });
      const readRes = await request(port, 'GET', '/api/v1/projects/repo-keys');
      expect(readRes.status).toBe(200);
      expect(readSurface).toBe('annex_desktop');

      vi.spyOn(pathSandbox, 'assertAllowedPath').mockImplementationOnce(async () => {
        asUnpaired();
      });
      const gitInitRes = await request(port, 'POST', '/api/v1/projects/proj_a/git-init', {});
      expect(gitInitRes.status).toBe(403);
      expect(JSON.parse(gitInitRes.body).error).toBe('authorization_revoked');

      // Mid-await revocation caught by reorder commit precondition aborts before commit -> 403.
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      vi.mocked(projectStore.reorder).mockImplementationOnce(async (_orderedIds, precondition) => {
        await Promise.resolve();
        asUnpaired();
        precondition?.();
        return [{ id: 'proj_a', name: 'Alpha', path: '/test/alpha' }] as never;
      });
      const preCommitRes = await request(port, 'POST', '/api/v1/projects/reorder', { orderedIds: ['proj_a'] });
      expect(preCommitRes.status).toBe(403);
      expect(JSON.parse(preCommitRes.body).error).toBe('authorization_revoked');

      // Post-commit revocation after reorder commits -> 409 { committed: true }, never 403.
      let writeSurface: unknown;
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      vi.mocked(projectStore.reorder).mockImplementationOnce(async (_orderedIds, precondition) => {
        writeSurface = settingsAudit.currentSettingsOrigin().surface;
        precondition?.();
        asUnpaired();
        return [{ id: 'proj_a', name: 'Alpha', path: '/test/alpha' }] as never;
      });
      const postCommitRes = await request(port, 'POST', '/api/v1/projects/reorder', { orderedIds: ['proj_a'] });
      expect(writeSurface).toBe('annex_desktop');
      expect(postCommitRes.status).toBe(409);
      expect(JSON.parse(postCommitRes.body)).toEqual({
        error: 'authorization_revoked_after_commit',
        committed: true,
      });

      // S2: when revocation lands after the handler commits and returns a committed 200,
      // the route wrapper maps it to 409 committed rather than 403.
      const stateStore = await import('./project-state-store');
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      vi.mocked(stateStore.isProjectStateReady).mockReturnValue(true);
      vi.mocked(stateStore.applyProjectStateChange).mockReturnValueOnce(true);
      vi.spyOn(stateStore, 'getProjectState').mockImplementationOnce(() => {
        asUnpaired();
        return { pinnedProjectIds: [], inactiveProjectIds: [], projectActivity: {}, idleDays: 21 };
      });
      const wrapperCommittedRes = await request(port, 'POST', '/api/v1/projects/state', {
        op: { type: 'setIdleDays', days: 21 },
      });
      expect(wrapperCommittedRes.status).toBe(409);
      expect(JSON.parse(wrapperCommittedRes.body)).toEqual({
        error: 'authorization_revoked_after_commit',
        committed: true,
      });

      // S1: oversized POST bodies return 413 payload_too_large on project parity and app parity routes.
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      const oversizedProjectBody = { orderedIds: ['a'.repeat(1700 * 1024)] };
      const project413 = await request(port, 'POST', '/api/v1/projects/reorder', oversizedProjectBody);
      expect(project413.status).toBe(413);
      expect(JSON.parse(project413.body)).toEqual({ error: 'payload_too_large' });

      const oversizedAppBody = { fingerprint: 'aa:bb', name: 'x'.repeat(140 * 1024) };
      const app413 = await request(port, 'POST', '/api/v1/annex/devices/rename', oversizedAppBody);
      expect(app413.status).toBe(413);
      expect(JSON.parse(app413.body)).toEqual({ error: 'payload_too_large' });
    });

    it('serves #4675 project write routes (wrapper, catalog, default-mcps, links, reset, import-retire) with secret non-echo, role checks, and revocation semantics', async () => {
      const agentSettings = await import('./agent-settings-service');
      const projectLinks = await import('./project-links-store');
      const projectReset = await import('./project-reset');
      const importOps = await import('./project-import/user-operations');
      const pathSandbox = await import('./path-sandbox');

      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_a', name: 'Alpha', path: '/test/alpha' } as never,
      ]);
      vi.spyOn(pathSandbox, 'assertAllowedPath').mockResolvedValue(undefined);
      const writeWrapperSpy = vi.spyOn(agentSettings, 'writeLaunchWrapper').mockImplementation(async (_p, _w, precondition) => {
        precondition?.();
      });
      const writeCatalogSpy = vi.spyOn(agentSettings, 'writeMcpCatalog').mockImplementation(async (_p, _c, precondition) => {
        precondition?.();
      });
      const writeMcpsSpy = vi.spyOn(agentSettings, 'writeDefaultMcps').mockImplementation(async (_p, _ids, precondition) => {
        precondition?.();
      });
      const linksSpy = vi.spyOn(projectLinks, 'changeProjectLinksFromController').mockImplementation(async (_op, current) => {
        if (!current()) throw new Error('Project link pairing changed.');
        return { view: { revision: 3, links: [['proj_a', 'proj_b']], keptSeparate: [] }, committed: true };
      });
      const resetSpy = vi.spyOn(projectReset, 'resetProjectDirectory').mockImplementation(async (_p, precondition) => {
        precondition?.();
      });
      const reviewSpy = vi.spyOn(importOps, 'reviewProjectImportRetirementForUser').mockResolvedValue({
        ok: true,
        value: {
          id: 'rev-1', importId: 'imp-1', agentId: 'dispatcher', destination: '/projects/repo',
          outcome: { phase: 'failed', failedAt: 'initializing', reason: 'history_unavailable' },
        },
      });
      const retireSpy = vi.spyOn(importOps, 'retireProjectImportForUser').mockImplementation(async (reviewId, hooks) => {
        hooks?.precondition?.();
        hooks?.onCommitted?.();
        return {
          ok: true,
          value: {
            id: 'imp-1',
            plan: {
              id: 'plan-1', agentId: 'dispatcher', url: 'https://github.com/org/repo.git',
              destination: '/projects/repo', parent: '/projects', parentIdentity: '1:2',
              branch: 'main', defaultBranch: 'main', commit: 'a'.repeat(40), headCommit: 'a'.repeat(40),
              createdAt: 0, expiresAt: 1000, effects: [],
            },
            phase: 'failed', updatedAt: 10, cloneCompleted: false,
            agentCreated: false, agentStarted: false, recovery: 'Import claim retired.',
            retirement: {
              id: reviewId, importId: 'imp-1', agentId: 'dispatcher', destination: '/projects/repo',
              outcome: { phase: 'failed', failedAt: 'initializing', reason: 'history_unavailable' },
              reviewedAt: 10, phase: 'completed',
            },
          },
        };
      });

      try {
        const { port } = await startAndPair();

        // 1. Non-controlling peer is refused on all 7 new project write routes.
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [route, body] of [
          ['/api/v1/projects/proj_a/launch-wrapper', { wrapper: null }],
          ['/api/v1/projects/proj_a/mcp-catalog', { catalog: [] }],
          ['/api/v1/projects/proj_a/default-mcps', { mcpIds: [] }],
          ['/api/v1/projects/links', { op: { type: 'link', a: 'proj_a', b: 'proj_b' } }],
          ['/api/v1/projects/proj_a/reset', { confirmName: 'Alpha' }],
          ['/api/v1/projects/imports/retire-review', { agentId: 'dispatcher', importId: 'imp-1', destination: '/projects/repo' }],
          ['/api/v1/projects/imports/retire', { reviewId: 'rev-1' }],
        ] as const) {
          const denied = await request(port, 'POST', route, body);
          expect(denied.status, route).toBe(403);
          expect(JSON.parse(denied.body).error).toBe('peer_role_not_allowed');
        }

        // 2. Paired controller happy paths; wrapper env value is stored only and never echoed.
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        const wrapperRes = await request(port, 'POST', '/api/v1/projects/proj_a/launch-wrapper', {
          wrapper: {
            binary: 'devwrap',
            separator: '--',
            orchestratorMap: { 'claude-code': { subcommand: 'claude' } },
            env: { TOP_SECRET: 'never-echo-this-secret' },
          },
        });
        expect(wrapperRes.status).toBe(200);
        expect(JSON.parse(wrapperRes.body)).toEqual({
          ok: true,
          configured: true,
          binary: 'devwrap',
          separator: '--',
          envNames: ['TOP_SECRET'],
          hasEnv: true,
        });
        expect(wrapperRes.body).not.toContain('never-echo-this-secret');

        const catalogRes = await request(port, 'POST', '/api/v1/projects/proj_a/mcp-catalog', {
          catalog: [{ id: 'ado', name: 'ADO', description: 'Boards' }],
        });
        expect(catalogRes.status).toBe(200);
        expect(JSON.parse(catalogRes.body)).toEqual({ ok: true, count: 1 });

        const mcpsRes = await request(port, 'POST', '/api/v1/projects/proj_a/default-mcps', {
          mcpIds: ['ado'],
        });
        expect(mcpsRes.status).toBe(200);
        expect(JSON.parse(mcpsRes.body)).toEqual({ ok: true, mcpIds: ['ado'] });

        const linksRes = await request(port, 'POST', '/api/v1/projects/links', {
          op: { type: 'link', a: 'proj_a', b: 'proj_b' },
        });
        expect(linksRes.status).toBe(200);
        expect(JSON.parse(linksRes.body)).toEqual({ view: { revision: 3, links: [['proj_a', 'proj_b']], keptSeparate: [] } });

        const wrongReset = await request(port, 'POST', '/api/v1/projects/proj_a/reset', { confirmName: 'Wrong' });
        expect(wrongReset.status).toBe(400);
        expect(JSON.parse(wrongReset.body)).toEqual({ error: 'confirmation_required' });
        expect(resetSpy).not.toHaveBeenCalled();

        const reviewRes = await request(port, 'POST', '/api/v1/projects/imports/retire-review', {
          agentId: 'dispatcher',
          importId: 'imp-1',
          destination: '/projects/repo',
        });
        expect(reviewRes.status).toBe(200);
        expect(JSON.parse(reviewRes.body)).toMatchObject({ ok: true, value: { id: 'rev-1' } });

        const retireRes = await request(port, 'POST', '/api/v1/projects/imports/retire', { reviewId: 'rev-1' });
        expect(retireRes.status).toBe(200);
        expect(JSON.parse(retireRes.body)).toMatchObject({ ok: true, value: { id: 'imp-1' } });

        // 3. Pre-commit revocation -> 403; post-commit revocation -> 409 { committed: true }.
        writeWrapperSpy.mockImplementationOnce(async (_p, _w, precondition) => {
          asUnpaired();
          precondition?.();
        });
        const preRevoked = await request(port, 'POST', '/api/v1/projects/proj_a/launch-wrapper', { wrapper: null });
        expect(preRevoked.status).toBe(403);
        expect(JSON.parse(preRevoked.body)).toEqual({ error: 'authorization_revoked' });

        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        writeCatalogSpy.mockImplementationOnce(async (_p, _c, precondition) => {
          precondition?.();
          asUnpaired();
        });
        const postRevoked = await request(port, 'POST', '/api/v1/projects/proj_a/mcp-catalog', { catalog: [] });
        expect(postRevoked.status).toBe(409);
        expect(JSON.parse(postRevoked.body)).toEqual({
          error: 'authorization_revoked_after_commit',
          committed: true,
        });
      } finally {
        writeWrapperSpy.mockRestore();
        writeCatalogSpy.mockRestore();
        writeMcpsSpy.mockRestore();
        linksSpy.mockRestore();
        resetSpy.mockRestore();
        reviewSpy.mockRestore();
        retireSpy.mockRestore();
      }
    });
  });

  describe('Annex settings and network-member parity routes (#4676)', () => {
    it('serves GET /api/v1/annex/settings, GET /api/v1/annex/network-members, and POST /api/v1/annex/devices/rename for a paired controller', async () => {
      const networkChannelMod = await import('./annex-network-channel');
      const membershipMod = await import('./annex-network-membership');
      vi.mocked(annexSettings.getSettings).mockReturnValue({
        enableServer: true,
        enableClient: true,
        loopbackOnly: false,
        deviceName: 'Studio Mac',
        alias: 'Studio',
        icon: 'computer',
        color: 'indigo',
        autoReconnect: true,
        reachableAs: 'studio.tailnet.ts.net',
        networkEnabled: true,
        acceptHandoffs: true,
        statusDebug: false,
      });
      vi.spyOn(networkChannelMod, 'listMembers').mockReturnValueOnce([
        {
          fingerprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
          name: 'Laptop',
          kind: 'desktop',
          connected: true,
          memberCount: 2,
          lastHeard: '2026-12-06T00:00:00.000Z',
        },
      ]);
      vi.mocked(annexPeers.assertPairingStoreWritable).mockImplementation(() => {});
      const renameSpy = vi.spyOn(membershipMod, 'renameMember').mockReturnValueOnce(true);

      const { port } = await startAndPair();

      const settingsRes = await request(port, 'GET', '/api/v1/annex/settings');
      expect(settingsRes.status).toBe(200);
      expect(JSON.parse(settingsRes.body)).toEqual({
        settings: {
          enableServer: true,
          enableClient: true,
          loopbackOnly: false,
          deviceName: 'Studio Mac',
          alias: 'Studio',
          icon: 'computer',
          color: 'indigo',
          autoReconnect: true,
          reachableAs: 'studio.tailnet.ts.net',
          networkEnabled: true,
          acceptHandoffs: true,
          statusDebug: false,
        },
      });

      const membersRes = await request(port, 'GET', '/api/v1/annex/network-members');
      expect(membersRes.status).toBe(200);
      expect(JSON.parse(membersRes.body)).toEqual({
        members: [
          {
            fingerprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
            name: 'Laptop',
            kind: 'desktop',
            connected: true,
            memberCount: 2,
            lastHeard: '2026-12-06T00:00:00.000Z',
          },
        ],
      });

      const renameRes = await request(port, 'POST', '/api/v1/annex/devices/rename', {
        fingerprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
        name: 'Studio Pro',
      });
      expect(renameRes.status).toBe(200);
      expect(JSON.parse(renameRes.body)).toEqual({ renamed: true });
      expect(renameSpy).toHaveBeenCalledExactlyOnceWith(
        'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
        'Studio Pro',
      );
    });

    it('refuses unpaired callers, satellite peers, malformed rename bodies, read-only peer store, and post-commit revocation (#4676)', async () => {
      const membershipMod = await import('./annex-network-membership');
      const { port } = await startAndPair();
      const routes: Array<['GET' | 'POST', string, unknown?]> = [
        ['GET', '/api/v1/annex/settings'],
        ['GET', '/api/v1/annex/network-members'],
        ['POST', '/api/v1/annex/devices/rename', { fingerprint: 'aa:bb', name: 'Studio' }],
      ];
      for (const [method, route, body] of routes) {
        asUnpaired();
        const res = await request(port, method, route, body);
        expect(res.status, `unpaired ${method} ${route}`).toBe(401);
      }
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [method, route, body] of routes) {
        const res = await request(port, method, route, body);
        expect(res.status, `satellite ${method} ${route}`).toBe(403);
      }

      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      const badBodyRes = await request(port, 'POST', '/api/v1/annex/devices/rename', {
        fingerprint: 'aa:bb',
        name: '',
      });
      expect(badBodyRes.status).toBe(400);
      expect(JSON.parse(badBodyRes.body).error).toBe('invalid_body');

      vi.mocked(annexPeers.assertPairingStoreWritable).mockImplementationOnce(() => {
        throw new Error('pairing_store_unavailable');
      });
      const readOnlyRes = await request(port, 'POST', '/api/v1/annex/devices/rename', {
        fingerprint: 'aa:bb',
        name: 'Studio',
      });
      expect(readOnlyRes.status).toBe(409);
      expect(JSON.parse(readOnlyRes.body)).toEqual({ error: 'peer_store_unavailable' });

      vi.mocked(annexPeers.assertPairingStoreWritable).mockImplementation(() => {});
      vi.spyOn(membershipMod, 'renameMember').mockImplementationOnce(() => {
        asUnpaired();
        return true;
      });
      const committedRes = await request(port, 'POST', '/api/v1/annex/devices/rename', {
        fingerprint: 'aa:bb',
        name: 'Studio',
      });
      expect(committedRes.status).toBe(409);
      expect(JSON.parse(committedRes.body)).toEqual({
        error: 'authorization_revoked_after_commit',
        committed: true,
      });
    });
  });

  describe('Telemetry settings parity routes (#4665)', () => {
    it('serves redacted telemetry reads/writes, enforces peer/role/size gates, withSettingsSurface, and 403/409 revocation', async () => {
      const telemetryControl = await import('../telemetry/control');
      const telemetryBackfill = await import('../telemetry/backfill');
      const settingsAudit = await import('./settings-audit');

      const rawStatus = {
        exportPaused: true,
        pausedFileCopy: '/Users/secret/experimental-settings.json.corrupt-1',
        enabled: false,
        running: false,
        destinations: [
          {
            id: 'azure',
            kind: 'azure' as const,
            label: 'Azure Application Insights',
            enabled: false,
            level: 'standard' as const,
            preset: 'all' as const,
            configured: true,
            host: 'dc.services.visualstudio.com',
            active: false,
            health: { state: 'failing' as const, message: 'Export failed: connect ETIMEDOUT 192.0.2.1:4318' },
            offlineQueue: true,
          },
        ],
        sampleRate: 1,
        azure: { configured: true, ikeyLast4: 'FAKE', host: 'dc.services.visualstudio.com' },
        otlp: {
          configured: true,
          endpoint: 'https://collector.internal:4318',
          host: 'collector.internal:4318',
          headers: [{ name: 'x-api-key', last4: 'FAKE' }],
          confirmedHost: 'collector.internal:4318',
          temporality: 'cumulative' as const,
        },
        installId: 'inst-1',
        consentAccepted: false,
        secureStorage: 'available' as const,
        weakStorageAccepted: false,
        offlineItems: 2,
      };

      let readSurface: unknown;
      let writeSurface: unknown;
      vi.spyOn(telemetryControl, 'getStatus').mockImplementation(async () => {
        readSurface = settingsAudit.currentSettingsOrigin().surface;
        return rawStatus;
      });
      vi.spyOn(telemetryControl, 'getPreview').mockReturnValue([
        {
          signal: 'traces',
          destination: 'azure',
          name: 'clubhouse.startup',
          time: 1700000000000,
          attributes: { leaked: 'https://secret.host/v1 /Users/secret/file' },
        },
      ]);
      vi.spyOn(telemetryControl, 'setFilter').mockImplementation(async (_d, _l, _p, precondition) => {
        writeSurface = settingsAudit.currentSettingsOrigin().surface;
        precondition?.check();
        precondition?.atomicCommitted?.('{}');
        return { ok: true, status: rawStatus };
      });
      vi.spyOn(telemetryControl, 'setAdvanced').mockImplementation(async (_i, precondition) => {
        precondition?.check();
        precondition?.atomicCommitted?.('{}');
        return { ok: true, status: rawStatus };
      });
      vi.spyOn(telemetryControl, 'sendTest').mockImplementation(async (_d, precondition) => {
        precondition?.();
        return { ok: false, message: 'Turn this destination on to send a test event.' };
      });
      vi.spyOn(telemetryControl, 'resetInstallId').mockImplementation(async (precondition) => {
        precondition?.check();
        precondition?.atomicCommitted?.('{}');
        return { ok: true, status: rawStatus };
      });
      vi.spyOn(telemetryControl, 'clearOfflineQueue').mockImplementation(async (precondition) => {
        precondition?.();
        return { ok: true, status: rawStatus };
      });
      vi.spyOn(telemetryControl, 'deleteLocalData').mockImplementation(async (precondition) => {
        precondition?.check();
        precondition?.atomicCommitted?.('{}');
        return { ok: true, status: rawStatus };
      });
      vi.spyOn(telemetryControl, 'resumeExport').mockImplementation(async (preconditions) => {
        preconditions?.optIn.check();
        preconditions?.onCommitted?.();
        return { ok: true, status: { ...rawStatus, exportPaused: false } };
      });
      vi.spyOn(telemetryBackfill, 'getBackfillOffer').mockResolvedValue({
        destinationId: 'azure',
        until: 1700005000000,
        oldest: 1700000000000,
        days: 1,
        bytes: 1024,
      });
      vi.spyOn(telemetryBackfill, 'getBackfillStatus').mockReturnValue({
        destinationId: 'azure',
        state: 'done',
        spans: 5,
        logs: 1,
        metricPoints: 0,
        filtered: 0,
        runsDone: 1,
        runsTotal: 1,
      });
      vi.spyOn(telemetryBackfill, 'cancelBackfill').mockImplementation(() => {});
      vi.spyOn(telemetryBackfill, 'dismissBackfill').mockImplementation(() => {});
      vi.spyOn(telemetryControl, 'saveAzureConnectionString').mockImplementation(async (_cs, _ack, preconditions) => {
        preconditions?.secret.check();
        preconditions?.secret.committed?.();
        return { ok: true, status: rawStatus };
      });
      vi.spyOn(telemetryControl, 'clearAzureConnectionString').mockImplementation(async (preconditions) => {
        preconditions?.settings.check();
        preconditions?.settings.atomicCommitted?.('{}');
        return { ok: true, status: { ...rawStatus, azure: { configured: false } } };
      });
      vi.spyOn(telemetryControl, 'saveOtlpConfig').mockImplementation(async (_input, _ack, preconditions) => {
        preconditions?.secret.check();
        preconditions?.secret.committed?.();
        return { ok: true, status: rawStatus };
      });
      vi.spyOn(telemetryControl, 'clearOtlpConfig').mockImplementation(async (preconditions) => {
        preconditions?.secret.check();
        preconditions?.secret.committed?.();
        return { ok: true, status: { ...rawStatus, otlp: { ...rawStatus.otlp, configured: false, endpoint: '', headers: [] } } };
      });
      vi.spyOn(telemetryBackfill, 'startBackfill').mockImplementation(async (_dest, _range, _onChange, precondition) => {
        precondition?.check();
        precondition?.committed?.();
        return { ok: true };
      });

      const { port } = await startAndPair();

      // Status & preview are served and presence-only/redacted, inside withSettingsSurface.
      const statusRes = await request(port, 'GET', '/api/v1/app/telemetry/status');
      expect(statusRes.status).toBe(200);
      expect(readSurface).toBe('annex_desktop');
      expect(statusRes.body).not.toContain('pausedFileCopy');
      expect(statusRes.body).not.toContain('dc.services.visualstudio.com');
      expect(statusRes.body).not.toContain('collector.internal');
      expect(statusRes.body).not.toContain('x-api-key');
      expect(statusRes.body).not.toContain('ikeyLast4');
      expect(statusRes.body).not.toContain('last4');
      expect(statusRes.body).not.toContain('FAKE');
      expect(statusRes.body).not.toContain('192.0.2.1');
      expect(statusRes.body).not.toContain('4318');
      const parsedStatus = JSON.parse(statusRes.body).status as Record<string, unknown>;
      expect(parsedStatus.azure).toEqual({ configured: true });
      expect(parsedStatus.otlp).toEqual({ configured: true, temporality: 'cumulative' });
      expect((parsedStatus.destinations as Array<{ health: { message?: string } }>)[0].health.message).toBe('Export failed.');

      const previewRes = await request(port, 'GET', '/api/v1/app/telemetry/preview');
      expect(previewRes.status).toBe(200);
      expect(previewRes.body).not.toContain('secret.host');
      expect(previewRes.body).not.toContain('/Users/secret');

      // Credential save/clear routes store/revoke and return presence-only status without echoing submitted values.
      const placeholderCs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://example.applicationinsights.azure.com/';
      const saveAzureRes = await request(port, 'POST', '/api/v1/app/telemetry/azure', { connectionString: placeholderCs });
      expect(saveAzureRes.status).toBe(200);
      expect(saveAzureRes.body).not.toContain('00000000-0000-4000-8000-000000000000');
      expect(saveAzureRes.body).not.toContain('example.applicationinsights.azure.com');
      expect(JSON.parse(saveAzureRes.body).status.azure).toEqual({ configured: true });

      const clearAzureRes = await request(port, 'POST', '/api/v1/app/telemetry/azure/clear', {});
      expect(clearAzureRes.status).toBe(200);
      expect(JSON.parse(clearAzureRes.body).status.azure).toEqual({ configured: false });

      const saveOtlpRes = await request(port, 'POST', '/api/v1/app/telemetry/otlp', {
        endpoint: 'https://collector.example.test:4318',
        headers: [{ name: 'x-placeholder-header', value: 'PLACEHOLDER_OTLP_VAL' }],
      });
      expect(saveOtlpRes.status).toBe(200);
      expect(saveOtlpRes.body).not.toContain('collector.example.test');
      expect(saveOtlpRes.body).not.toContain('x-placeholder-header');
      expect(saveOtlpRes.body).not.toContain('PLACEHOLDER_OTLP_VAL');
      expect(JSON.parse(saveOtlpRes.body).status.otlp).toEqual({ configured: true, temporality: 'cumulative' });

      const clearOtlpRes = await request(port, 'POST', '/api/v1/app/telemetry/otlp/clear', {});
      expect(clearOtlpRes.status).toBe(200);
      expect(JSON.parse(clearOtlpRes.body).status.otlp).toEqual({ configured: false, temporality: 'cumulative' });

      // Writes work and run inside withSettingsSurface.
      const filterRes = await request(port, 'POST', '/api/v1/app/telemetry/filter', {
        destination: 'azure',
        level: 'detailed',
        preset: 'user_activity',
      });
      expect(filterRes.status).toBe(200);
      expect(writeSurface).toBe('annex_desktop');

      const testRes = await request(port, 'POST', '/api/v1/app/telemetry/test', { destination: 'azure' });
      expect(testRes.status).toBe(200);
      expect(JSON.parse(testRes.body)).toEqual({ ok: false, message: 'Turn this destination on to send a test event.' });

      const offerRes = await request(port, 'GET', '/api/v1/app/telemetry/destinations/azure/backfill/offer');
      expect(offerRes.status).toBe(200);
      const startBackfillRes = await request(port, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/start', { range: 7 });
      expect(startBackfillRes.status).toBe(200);
      const bStatusRes = await request(port, 'GET', '/api/v1/app/telemetry/destinations/azure/backfill/status');
      expect(bStatusRes.status).toBe(200);
      const cancelRes = await request(port, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/cancel', {});
      expect(cancelRes.status).toBe(200);
      const dismissRes = await request(port, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/dismiss', {});
      expect(dismissRes.status).toBe(200);

      // Oversized bodies -> 413 payload_too_large.
      const res413 = await request(port, 'POST', '/api/v1/app/telemetry/filter', {
        destination: 'azure',
        level: 'standard',
        preset: 'all',
        pad: 'x'.repeat(20 * 1024),
      });
      expect(res413.status).toBe(413);
      expect(JSON.parse(res413.body)).toEqual({ error: 'payload_too_large' });

      const azure413 = await request(port, 'POST', '/api/v1/app/telemetry/azure', {
        connectionString: 'x'.repeat(40 * 1024),
      });
      expect(azure413.status).toBe(413);
      expect(JSON.parse(azure413.body)).toEqual({ error: 'payload_too_large' });

      // All 18 routes refuse unpaired (401) and satellite (403 peer_role_not_allowed).
      const allRoutes: Array<['GET' | 'POST', string, unknown?]> = [
        ['GET', '/api/v1/app/telemetry/status'],
        ['GET', '/api/v1/app/telemetry/preview'],
        ['POST', '/api/v1/app/telemetry/azure', { connectionString: placeholderCs }],
        ['POST', '/api/v1/app/telemetry/azure/clear', {}],
        ['POST', '/api/v1/app/telemetry/otlp', { endpoint: 'https://collector.example.test', headers: [] }],
        ['POST', '/api/v1/app/telemetry/otlp/clear', {}],
        ['POST', '/api/v1/app/telemetry/filter', { destination: 'azure', level: 'standard', preset: 'all' }],
        ['POST', '/api/v1/app/telemetry/advanced', { sampleRate: 0.5 }],
        ['POST', '/api/v1/app/telemetry/test', { destination: 'azure' }],
        ['POST', '/api/v1/app/telemetry/reset-id', {}],
        ['POST', '/api/v1/app/telemetry/clear-offline', {}],
        ['POST', '/api/v1/app/telemetry/delete-local-data', {}],
        ['POST', '/api/v1/app/telemetry/resume', {}],
        ['GET', '/api/v1/app/telemetry/destinations/azure/backfill/offer'],
        ['POST', '/api/v1/app/telemetry/destinations/azure/backfill/start', { range: 7 }],
        ['GET', '/api/v1/app/telemetry/destinations/azure/backfill/status'],
        ['POST', '/api/v1/app/telemetry/destinations/azure/backfill/cancel', {}],
        ['POST', '/api/v1/app/telemetry/destinations/azure/backfill/dismiss', {}],
      ];
      for (const [method, route, body] of allRoutes) {
        asUnpaired();
        const res = await request(port, method, route, body);
        expect(res.status, `unpaired ${method} ${route}`).toBe(401);
      }
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [method, route, body] of allRoutes) {
        const res = await request(port, method, route, body);
        expect(res.status, `satellite ${method} ${route}`).toBe(403);
        expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
      }

      // Mid-await revocation caught by commit precondition -> 403 authorization_revoked.
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      vi.spyOn(telemetryControl, 'setFilter').mockImplementationOnce(async (_d, _l, _p, precondition) => {
        await Promise.resolve();
        asUnpaired();
        precondition?.check();
        return { ok: true, status: rawStatus };
      });
      const preRevoke = await request(port, 'POST', '/api/v1/app/telemetry/filter', {
        destination: 'azure',
        level: 'errors',
        preset: 'all',
      });
      expect(preRevoke.status).toBe(403);
      expect(JSON.parse(preRevoke.body).error).toBe('authorization_revoked');

      // Post-commit revocation -> 409 { committed: true }.
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      vi.spyOn(telemetryControl, 'resetInstallId').mockImplementationOnce(async (precondition) => {
        precondition?.check();
        precondition?.atomicCommitted?.('{}');
        asUnpaired();
        return { ok: true, status: rawStatus };
      });
      const postRevoke = await request(port, 'POST', '/api/v1/app/telemetry/reset-id', {});
      expect(postRevoke.status).toBe(409);
      expect(JSON.parse(postRevoke.body)).toEqual({
        error: 'authorization_revoked_after_commit',
        committed: true,
      });

      // sendTest: once the pre-send precondition passes, a later revocation returns 409 committed
      // even when the destination returns failure (and never leaks ETIMEDOUT IP:port).
      vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
      vi.spyOn(telemetryControl, 'sendTest').mockImplementationOnce(async (_d, precondition) => {
        precondition?.();
        asUnpaired();
        return { ok: false, message: 'Export failed: connect ETIMEDOUT 192.0.2.1:4318' };
      });
      const postSendTestRevoke = await request(port, 'POST', '/api/v1/app/telemetry/test', { destination: 'azure' });
      expect(postSendTestRevoke.status).toBe(409);
      expect(JSON.parse(postSendTestRevoke.body)).toEqual({
        error: 'authorization_revoked_after_commit',
        committed: true,
      });
      expect(postSendTestRevoke.body).not.toContain('192.0.2.1');
    });
  });

  describe('remote managed-library read parity routes (#4662)', () => {
    it('serves library and project inventory read routes for paired controllers and refuses unpaired callers', async () => {
      const proj = { id: 'proj-managed-1', name: 'Repo', path: '/tmp/managed-repo' };
      vi.mocked(projectStore.list).mockResolvedValue([proj] as never);
      const fakePart = {
        id: 'part-1', kind: 'block' as const, name: 'Guide', description: 'Desc', builtin: false,
        revision: 1, updatedAt: '2026-12-06T00:00:00.000Z',
        usedBy: [{ projectPath: proj.path, projectName: proj.name, agentId: 'a1', agentName: 'A1', color: 'indigo', running: false }],
        templates: [], preview: 'Hello', content: { kind: 'block' as const, content: 'Hello' },
      };
      const svcSpy = vi.spyOn(managedAgentService, 'managedAgents').mockReturnValue({
        listParts: vi.fn(async () => [fakePart]),
        getPart: vi.fn(async () => fakePart),
        consumers: vi.fn(async () => fakePart.usedBy),
      } as never);
      const excludesSpy = vi.spyOn(await import('./managed-agents/git-excludes'), 'managedRootExcludesInEffect').mockResolvedValue(['/CLAUDE.md']);
      const partsSpy = vi.spyOn(await import('./managed-agents/project-parts'), 'projectPartsInventory').mockResolvedValue({
        projectId: proj.id, projectName: proj.name, items: [], gone: [], notes: [],
      });
      const templatesSpy = vi.spyOn(await import('./managed-agents/project-templates'), 'allProjectTemplates').mockResolvedValue([
        { projectPath: proj.path, projectId: proj.id, projectName: proj.name, items: [], gone: [], notes: [] },
      ]);
      try {
        const { port } = await startAndPair();
        const routes = [
          '/api/v1/app/managed-library/parts?kind=block',
          '/api/v1/app/managed-library/parts/part-1',
          '/api/v1/app/managed-library/parts/part-1/consumers',
          '/api/v1/app/managed-library/model-efforts?cli=unknown-cli',
          '/api/v1/app/managed-library/project-templates',
          `/api/v1/projects/${proj.id}/managed/git-excludes`,
          `/api/v1/projects/${proj.id}/managed/parts`,
        ];
        for (const route of routes) {
          const res = await request(port, 'GET', route);
          expect(res.status, `paired GET ${route}`).toBe(200);
          expect(res.body).not.toContain(proj.path);
        }
        expect((await request(port, 'GET', '/api/v1/app/managed-library/parts?kind=bad')).status).toBe(400);
        expect((await request(port, 'GET', '/api/v1/app/managed-library/parts/..%2Fbad')).status).toBe(400);
        for (const route of routes) {
          asUnpaired();
          expect((await request(port, 'GET', route)).status, `unpaired GET ${route}`).toBe(401);
        }
      } finally {
        svcSpy.mockRestore();
        excludesSpy.mockRestore();
        partsSpy.mockRestore();
        templatesSpy.mockRestore();
      }
    });

    it('serves agent preview and persona-copies read routes for paired controllers and refuses unpaired callers', async () => {
      const proj = { id: 'proj-managed-2', name: 'Repo', path: '/tmp/managed-repo-2' };
      const agent = { id: 'agent-m2', name: 'Builder', color: 'indigo', createdAt: '2026-12-06T00:00:00.000Z', orchestrator: 'claude-code' };
      vi.mocked(projectStore.list).mockResolvedValue([proj] as never);
      vi.mocked(agentConfigModule.getDurableConfig).mockResolvedValue(agent as never);
      const svcSpy = vi.spyOn(managedAgentService, 'managedAgents').mockReturnValue({
        personaCopies: vi.fn(async () => []),
      } as never);
      const previewSpy = vi.spyOn(await import('./managed-agents/delivery'), 'previewManagedSetup').mockResolvedValue({
        instructions: 'ok', blocks: [], skills: [], mcps: [], missing: [],
      });
      const runningSpy = vi.spyOn(managedAgentService, 'runningSnapshotFor').mockResolvedValue(null);
      const plainSpy = vi.spyOn(managedAgentService, 'previewPlain').mockResolvedValue({
        instructions: { file: 'CLAUDE.md', exists: true, changedSince: false, addedLines: 0, before: null },
        mcp: null, skills: [], excludesAdded: 0, token: 'a'.repeat(32),
      });
      const convertSpy = vi.spyOn(await import('./managed-agents/agents'), 'previewConvert').mockResolvedValue({
        blocks: [], skills: [], mcps: [], notes: [],
      });
      try {
        const { port } = await startAndPair();
        const cases: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
          ['POST', `/api/v1/projects/${proj.id}/managed/preview-draft`, { name: 'Draft', setup: { blocks: [], skills: [], mcps: [] } }],
          ['POST', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/preview`, {}],
          ['GET', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/preview-unmanage`, undefined],
          ['GET', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/preview-convert`, undefined],
          ['GET', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/persona-copies`, undefined],
        ];
        for (const [method, route, body] of cases) {
          const res = await request(port, method, route, body);
          expect(res.status, `paired ${method} ${route}`).toBe(200);
        }
        expect((await request(port, 'POST', `/api/v1/projects/${proj.id}/managed/preview-draft`, { name: '' })).status).toBe(400);
        for (const [method, route, body] of cases) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }
      } finally {
        svcSpy.mockRestore();
        previewSpy.mockRestore();
        runningSpy.mockRestore();
        plainSpy.mockRestore();
        convertSpy.mockRestore();
      }
    });
  });

  describe('remote managed-library and template write parity routes (#4662)', () => {
    it('serves all 7 library/template write routes for paired controllers with settings surface, role checks, validation, 6x escaping and mid-request revocation', async () => {
      const proj = { id: 'proj-mw-1', name: 'Repo', path: '/tmp/managed-writes-repo' };
      const agent = {
        id: 'agent-mw-1',
        name: 'Builder',
        color: 'indigo',
        createdAt: '2026-12-06T00:00:00.000Z',
        orchestrator: 'claude-code' as const,
        worktreePath: '/tmp/managed-writes-repo/.clubhouse/agents/agent-mw-1',
        managed: { version: 1 as const, blocks: [], skills: [], mcps: ['builtin-mcp-clubhouse'] },
      };
      vi.mocked(projectStore.list).mockResolvedValue([proj] as never);
      vi.mocked(agentConfigModule.getDurableConfig).mockResolvedValue(agent as never);

      const summary = {
        id: 'part-mw-1',
        kind: 'block' as const,
        name: 'Guide',
        description: 'Desc',
        builtin: false,
        revision: 1,
        updatedAt: '2026-12-06T00:00:00.000Z',
        usedBy: [{ projectPath: proj.path, projectName: proj.name, agentId: agent.id, agentName: agent.name, color: 'indigo', running: false }],
        templates: [],
        preview: 'Hello',
      };
      const template = {
        id: 'tpl-mw-1',
        name: 'From Builder',
        description: '',
        builtin: false,
        setup: { blocks: [], skills: [], mcps: ['builtin-mcp-clubhouse'] },
        settings: {},
      };
      const settingsAudit = await import('./settings-audit');
      const observedSurfaces: string[] = [];
      const mockSvc = {
        createPart: vi.fn(async (_input: unknown, _before?: unknown, pre?: { catalog?: { check: () => void; committed?: (e: unknown) => void } }) => {
          observedSurfaces.push(settingsAudit.currentSettingsOrigin().surface);
          pre?.catalog?.check();
          pre?.catalog?.committed?.({ id: summary.id });
          return summary;
        }),
        updatePart: vi.fn(async (_input: unknown, pre?: { catalog?: { check: () => void; committed?: (e: unknown) => void } }) => {
          observedSurfaces.push(settingsAudit.currentSettingsOrigin().surface);
          pre?.catalog?.check();
          pre?.catalog?.committed?.({ id: summary.id });
          return { ...summary, revision: 2 };
        }),
        forkPart: vi.fn(async (_input: unknown, pre?: { catalog?: { check: () => void; committed?: (e: unknown) => void } }) => {
          observedSurfaces.push(settingsAudit.currentSettingsOrigin().surface);
          pre?.catalog?.check();
          pre?.catalog?.committed?.({ id: 'part-mw-fork' });
          return { ...summary, id: 'part-mw-fork', name: 'Guide copy' };
        }),
        deletePart: vi.fn(async (_input: unknown, pre?: { catalog?: { check: () => void; committed?: (e: unknown) => void } }) => {
          observedSurfaces.push(settingsAudit.currentSettingsOrigin().surface);
          pre?.catalog?.check();
          pre?.catalog?.committed?.({ id: summary.id });
        }),
        restorePartRevision: vi.fn(async (_input: unknown, pre?: { catalog?: { check: () => void; committed?: (e: unknown) => void } }) => {
          observedSurfaces.push(settingsAudit.currentSettingsOrigin().surface);
          pre?.catalog?.check();
          pre?.catalog?.committed?.({ id: summary.id });
          return { ...summary, revision: 3 };
        }),
        deleteTemplate: vi.fn(async (_id: string, pre?: { check: () => void; atomicCommitted?: (b: string) => void }) => {
          observedSurfaces.push(settingsAudit.currentSettingsOrigin().surface);
          pre?.check();
          pre?.atomicCommitted?.('{}');
        }),
        templateFromAgent: vi.fn(async (_pp: string, _aid: string, _name: string, _desc?: string, pre?: { check: () => void; atomicCommitted?: (b: string) => void }) => {
          observedSurfaces.push(settingsAudit.currentSettingsOrigin().surface);
          pre?.check();
          pre?.atomicCommitted?.('{}');
          return template;
        }),
      };
      const svcSpy = vi.spyOn(managedAgentService, 'managedAgents').mockReturnValue(mockSvc as never);
      try {
        const { port } = await startAndPair();
        const cases: Array<['POST' | 'PATCH' | 'DELETE', string, Record<string, unknown> | undefined]> = [
          ['POST', '/api/v1/app/managed-library/parts', { name: 'Guide', content: { kind: 'block', content: 'Hello' } }],
          ['PATCH', '/api/v1/app/managed-library/parts/part-mw-1', { expectedRevision: 1, content: { kind: 'block', content: 'Updated' } }],
          ['POST', '/api/v1/app/managed-library/parts/part-mw-1/fork', { name: 'Guide copy' }],
          ['POST', '/api/v1/app/managed-library/parts/part-mw-1/delete', { expectedRevision: 2, mode: 'remove' }],
          ['POST', '/api/v1/app/managed-library/parts/part-mw-1/restore-revision', { revision: 1, expectedRevision: 2 }],
          ['DELETE', '/api/v1/app/managed-library/templates/tpl-mw-1', undefined],
          ['POST', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/template-from-agent`, { name: 'From Builder' }],
        ];
        for (const [method, route, body] of cases) {
          const res = await request(port, method, route, body);
          expect(res.status, `paired ${method} ${route}`).toBe(200);
          expect(res.body).not.toContain(proj.path);
        }
        expect(observedSurfaces.every((s) => s === 'annex_desktop' || s === 'annex_phone')).toBe(true);

        // 6x JSON escaping body accepted (200k control chars -> ~1.2 MiB wire body < 7 MiB cap)
        const escapedRes = await request(port, 'POST', '/api/v1/app/managed-library/parts', {
          name: 'Escaped Block',
          content: { kind: 'block', content: '\u0001'.repeat(200_000) },
        });
        expect(escapedRes.status).toBe(200);

        // Strict body keys: reject remote-supplied actor
        expect((await request(port, 'POST', '/api/v1/app/managed-library/parts', {
          name: 'Spoof', actor: 'Dispatcher', content: { kind: 'block', content: 'x' },
        })).status).toBe(400);

        // Mid-request revocation BEFORE commit -> 403 authorization_revoked
        mockSvc.deleteTemplate.mockImplementationOnce(async (_id, pre) => {
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          pre?.check();
        });
        expect((await request(port, 'DELETE', '/api/v1/app/managed-library/templates/tpl-mw-1')).status).toBe(403);
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);

        // Mid-request revocation AFTER commit -> 409 committed (preserved, not turned into 403)
        mockSvc.deleteTemplate.mockImplementationOnce(async (_id, pre) => {
          pre?.check();
          pre?.atomicCommitted?.('{}');
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        });
        const committedRes = await request(port, 'DELETE', '/api/v1/app/managed-library/templates/tpl-mw-1');
        expect(committedRes.status).toBe(409);
        expect(JSON.parse(committedRes.body)).toEqual({
          error: 'managed_parity_committed_connection_changed',
          committed: true,
        });

        // Satellite peer refused on all 7 write routes with zero service calls
        const beforeCalls = mockSvc.createPart.mock.calls.length + mockSvc.deleteTemplate.mock.calls.length;
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of cases) {
          const res = await request(port, method, route, body);
          expect(res.status, `satellite ${method} ${route}`).toBe(403);
        }
        expect(mockSvc.createPart.mock.calls.length + mockSvc.deleteTemplate.mock.calls.length).toBe(beforeCalls);

        // Unpaired caller refused with 401 on all 7 write routes
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        for (const [method, route, body] of cases) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }
      } finally {
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        svcSpy.mockRestore();
      }
    });

    it('serves all 6 PR 2 managed agent creation, switching, settings and cleanup routes with role checks and mid-request revocation (#4662)', async () => {
      const proj = { id: 'proj-ma-1', name: 'Repo', path: '/tmp/managed-agents-repo' };
      const agent = {
        id: 'agent-ma-1',
        name: 'Builder',
        color: 'indigo',
        createdAt: '2026-12-06T00:00:00.000Z',
        orchestrator: 'claude-code' as const,
        worktreePath: '/tmp/managed-agents-repo/.clubhouse/agents/agent-ma-1',
        managed: { version: 1 as const, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
      };
      vi.mocked(projectStore.list).mockResolvedValue([proj] as never);
      vi.mocked(agentConfigModule.getDurableConfig).mockResolvedValue(agent as never);

      const agentsMod = await import('./managed-agents/agents');
      const prepSpy = vi.spyOn(agentsMod, 'prepareManagedAgentCreation').mockResolvedValue({
        settings: {},
        setup: { blocks: [], skills: [], mcps: ['builtin-mcp-clubhouse'] },
      });
      const createSpy = vi.spyOn(agentsMod, 'createManagedAgent').mockImplementation(async (_pp, _in, _ca, _p, hooks) => {
        hooks?.assertBeforeWrite?.();
        hooks?.onCommitted?.();
        return agent as never;
      });
      const convertSpy = vi.spyOn(agentsMod, 'convertToManaged').mockImplementation(async (_pp, _id, _opts, hooks) => {
        hooks?.assertBeforeWrite?.();
        hooks?.onCommitted?.();
        return agent.managed;
      });
      const applySpy = vi.spyOn(agentsMod, 'applyManagedSettings').mockImplementation(async (_pp, _id, _s, _pre, agentPre) => {
        await agentPre?.prepare();
        agentPre?.check(agent as never);
        agentPre?.accepted?.(agent as never);
      });
      const switchPlainSpy = vi.spyOn(managedAgentService, 'switchPlain').mockImplementation(async (_pp, _id, _c, pre) => {
        await pre?.prepare();
        pre?.check(agent as never);
        pre?.accepted?.(agent as never);
      });
      const cfSpy = vi.spyOn(agentConfigModule, 'setClubhouseFeatures').mockImplementation(async (_pp, _id, _on, pre) => {
        await pre?.prepare();
        pre?.check(agent as never);
        pre?.accepted?.(agent as never);
      });
      const svcSpy = vi.spyOn(managedAgentService, 'managedAgents').mockReturnValue({
        removePersonaCopies: vi.fn(async (input: { id: string; expectedRevision: number; expectedRemoved: number }, pre?: { catalog?: { check: () => void; committed?: (e: unknown) => void } }) => {
          pre?.catalog?.check();
          pre?.catalog?.committed?.({ id: input.id });
          return { blockId: input.id, fromRevision: input.expectedRevision, revision: input.expectedRevision + 1, removed: input.expectedRemoved, bytesSaved: 42 };
        }),
      } as never);

      try {
        const { port } = await startAndPair();
        const cases: Array<['POST' | 'PATCH', string, Record<string, unknown>]> = [
          ['POST', `/api/v1/projects/${proj.id}/managed/agents`, { name: 'Nova', color: 'cyan' }],
          ['POST', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/convert`, { keep: true }],
          ['POST', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/unmanage`, { token: 'tok-123' }],
          ['POST', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/settings`, { settings: { effort: null } }],
          ['PATCH', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/clubhouse-features`, { on: false }],
          ['POST', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/persona-copies/remove`, { id: 'b1', expectedRevision: 1, expectedRemoved: 2 }],
        ];
        for (const [method, route, body] of cases) {
          const res = await request(port, method, route, body);
          expect(res.status, `paired ${method} ${route}`).toBe(200);
          expect(res.body).not.toContain(proj.path);
          expect(res.body).not.toContain('worktreePath');
        }

        // Mid-request revocation AFTER commit on convert -> 409 committed
        convertSpy.mockImplementationOnce(async (_pp, _id, _opts, hooks) => {
          hooks?.assertBeforeWrite?.();
          hooks?.onCommitted?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return agent.managed;
        });
        const committedRes = await request(port, 'POST', `/api/v1/projects/${proj.id}/agents/${agent.id}/managed/convert`, { keep: true });
        expect(committedRes.status).toBe(409);
        expect(JSON.parse(committedRes.body)).toEqual({
          error: 'managed_parity_committed_connection_changed',
          committed: true,
        });

        // Satellite peer refused with 403 on all 6 routes
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of cases) {
          expect((await request(port, method, route, body)).status, `satellite ${method} ${route}`).toBe(403);
        }

        // Unpaired caller refused with 401 on all 6 routes
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        for (const [method, route, body] of cases) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }
      } finally {
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        prepSpy.mockRestore();
        createSpy.mockRestore();
        convertSpy.mockRestore();
        applySpy.mockRestore();
        switchPlainSpy.mockRestore();
        cfSpy.mockRestore();
        svcSpy.mockRestore();
      }
    });

    it('serves all 8 PR 3 repository parts & templates review/import routes with role checks, path stripping and mid-request revocation (#4662)', async () => {
      const proj = { id: 'proj-rp-1', name: 'Repo', path: '/tmp/managed-repo-imports' };
      vi.mocked(projectStore.list).mockResolvedValue([proj] as never);

      const summary = {
        id: 'part-rp-1', kind: 'block' as const, name: 'Repo Guide', description: '', builtin: false,
        revision: 1, updatedAt: '2026-12-06T00:00:00.000Z',
        usedBy: [{ projectPath: proj.path, projectName: proj.name, agentId: 'a1', agentName: 'A1', color: 'indigo', running: false }],
        templates: [], preview: 'Hello',
      };
      const template = {
        id: 'tpl-rp-1', name: 'Repo Starter', description: '', builtin: false,
        setup: { blocks: ['part-rp-1'], skills: [], mcps: ['builtin-mcp-clubhouse'] }, settings: {},
      };
      const projectPartsMod = await import('./managed-agents/project-parts');
      const projectTemplatesMod = await import('./managed-agents/project-templates');
      const svcSpy = vi.spyOn(managedAgentService, 'managedAgents').mockReturnValue({} as never);
      const revPartSpy = vi.spyOn(projectPartsMod, 'reviewProjectPart').mockResolvedValue({
        item: { key: 'block:guide', kind: 'block', name: 'guide', state: 'available', hash: 'h1' },
        projectName: proj.name,
        content: { kind: 'block', content: 'Hello' },
        droppedEnvValues: [], dependencies: [], matches: [], suggestedName: 'guide',
      });
      const addPartSpy = vi.spyOn(projectPartsMod, 'addProjectPart').mockImplementation(async (_s, _pp, _k, _h, _c, pre) => {
        pre?.catalog?.check();
        pre?.catalog?.committed?.({ id: summary.id } as never);
        return summary;
      });
      const updPartSpy = vi.spyOn(projectPartsMod, 'updateProjectPart').mockImplementation(async (_s, _pp, _id, _rev, _h, pre) => {
        pre?.catalog?.check();
        pre?.catalog?.committed?.({ id: summary.id } as never);
        return { ...summary, revision: 2 };
      });
      const keepPartSpy = vi.spyOn(projectPartsMod, 'keepProjectPart').mockImplementation(async (_s, _pp, _id, _h, pre) => {
        pre?.check();
        pre?.atomicCommitted?.('{}');
      });
      const revTplSpy = vi.spyOn(projectTemplatesMod, 'reviewProjectTemplate').mockResolvedValue({
        item: { key: 'starter', name: 'Repo Starter', state: 'changed', hash: 'th1', templateId: 'tpl-rp-1' },
        projectName: proj.name, description: '', refs: [], settings: [], permissions: [], notes: [], suggestedName: 'Repo Starter',
        push: {
          changes: [],
          targets: [{ projectPath: proj.path, agentId: 'a1', agentName: 'A1', color: 'indigo', running: false, applicable: 0, total: 0 }],
        },
      });
      const addTplSpy = vi.spyOn(projectTemplatesMod, 'addProjectTemplate').mockImplementation(async (_s, _pp, _k, _h, _c, pre) => {
        pre?.check();
        pre?.atomicCommitted?.('{}');
        return template;
      });
      const updTplSpy = vi.spyOn(projectTemplatesMod, 'updateProjectTemplate').mockImplementation(async (_s, _pp, _id, _h, _c, _apply, pre) => {
        pre?.templatePrecondition.check();
        pre?.templatePrecondition.atomicCommitted?.('{}');
        return { failed: [] };
      });
      const keepTplSpy = vi.spyOn(projectTemplatesMod, 'keepProjectTemplate').mockImplementation(async (_s, _pp, _id, _h, pre) => {
        pre?.check();
        pre?.atomicCommitted?.('{}');
      });

      try {
        const { port } = await startAndPair();
        const cases: Array<['POST', string, Record<string, unknown>]> = [
          ['POST', `/api/v1/projects/${proj.id}/managed/parts/review`, { key: 'block:guide' }],
          ['POST', `/api/v1/projects/${proj.id}/managed/parts/add`, { key: 'block:guide', hash: 'h1', choice: { mode: 'copy', name: 'Repo Guide' } }],
          ['POST', `/api/v1/projects/${proj.id}/managed/parts/part-rp-1/update`, { expectedRevision: 1, hash: 'h1' }],
          ['POST', `/api/v1/projects/${proj.id}/managed/parts/part-rp-1/keep`, { hash: 'h1' }],
          ['POST', `/api/v1/projects/${proj.id}/managed/templates/review`, { key: 'starter', approvePermissions: false }],
          ['POST', `/api/v1/projects/${proj.id}/managed/templates/add`, { key: 'starter', hash: 'th1', choice: { name: 'Repo Starter', approvePermissions: false } }],
          ['POST', `/api/v1/projects/${proj.id}/managed/templates/tpl-rp-1/update`, { hash: 'th1', choice: { approvePermissions: false, targets: [{ projectId: proj.id, agentId: 'a1' }] } }],
          ['POST', `/api/v1/projects/${proj.id}/managed/templates/tpl-rp-1/keep`, { hash: 'th1' }],
        ];
        for (const [method, route, body] of cases) {
          const res = await request(port, method, route, body);
          expect(res.status, `paired ${method} ${route}`).toBe(200);
          expect(res.body).not.toContain(proj.path);
          expect(res.body).not.toContain('projectPath');
        }

        // Mid-request revocation AFTER commit on keep-project-part -> 409 committed
        keepPartSpy.mockImplementationOnce(async (_s, _pp, _id, _h, pre) => {
          pre?.check();
          pre?.atomicCommitted?.('{}');
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        });
        const committedRes = await request(port, 'POST', `/api/v1/projects/${proj.id}/managed/parts/part-rp-1/keep`, { hash: 'h1' });
        expect(committedRes.status).toBe(409);
        expect(JSON.parse(committedRes.body)).toEqual({
          error: 'managed_parity_committed_connection_changed',
          committed: true,
        });

        // Satellite peer refused with 403 on all 8 routes
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of cases) {
          expect((await request(port, method, route, body)).status, `satellite ${method} ${route}`).toBe(403);
        }

        // Unpaired caller refused with 401 on all 8 routes
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        for (const [method, route, body] of cases) {
          asUnpaired();
          expect((await request(port, method, route, body)).status, `unpaired ${method} ${route}`).toBe(401);
        }
      } finally {
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        svcSpy.mockRestore();
        revPartSpy.mockRestore();
        addPartSpy.mockRestore();
        updPartSpy.mockRestore();
        keepPartSpy.mockRestore();
        revTplSpy.mockRestore();
        addTplSpy.mockRestore();
        updTplSpy.mockRestore();
        keepTplSpy.mockRestore();
      }
    });
  });

  describe('remote app settings and logging parity routes (#4140, #4674)', () => {
    it('serves logging and read-only app settings routes for paired controllers and refuses unpaired/satellite callers', async () => {
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
      vi.mocked(projectStore.list).mockResolvedValue([] as never);
      const { port } = await startAndPair();

      const getRoutes = [
        '/api/v1/app/logging/settings',
        '/api/v1/app/logging/namespaces',
        '/api/v1/app/theme',
        '/api/v1/app/orchestrators',
        '/api/v1/app/headless-settings',
        '/api/v1/app/orchestration-settings',
        '/api/v1/app/session-settings',
        '/api/v1/app/experimental-settings',
        '/api/v1/app/usage-summary?days=1',
        '/api/v1/app/sound-packs',
        '/api/v1/app/update-status',
      ];
      for (const route of getRoutes) {
        const res = await request(port, 'GET', route);
        expect(res.status, `paired GET ${route}`).toBe(200);
        expect(() => JSON.parse(res.body), `json ${route}`).not.toThrow();
      }

      // Invalid usage summary query is refused at the host boundary
      const badUsage = await request(port, 'GET', '/api/v1/app/usage-summary?days=3');
      expect(badUsage.status).toBe(400);
      expect(JSON.parse(badUsage.body).error).toBe('invalid_query');

      // Invalid helper-routing refresh query is refused
      const badRefresh = await request(port, 'GET', '/api/v1/mobile/helper-routing?refresh=maybe');
      expect(badRefresh.status).toBe(400);
      expect(JSON.parse(badRefresh.body).error).toBe('invalid_query');

      // Unpaired callers are refused on all read and write routes
      for (const route of getRoutes) {
        asUnpaired();
        const res = await request(port, 'GET', route);
        expect(res.status, `unpaired GET ${route}`).toBe(401);
      }
      asUnpaired();
      const unpairedWrite = await request(port, 'PATCH', '/api/v1/app/logging/settings', { expectedRevision: 'a'.repeat(64), enabled: false });
      expect(unpairedWrite.status).toBe(401);

      // Satellite-only peers are refused on the logging write route
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      const satWrite = await request(port, 'PATCH', '/api/v1/app/logging/settings', { expectedRevision: 'a'.repeat(64), enabled: false });
      expect(satWrite.status).toBe(403);
      expect(JSON.parse(satWrite.body).error).toBe('peer_role_not_allowed');
    });

    it('enforces authorization and validation on PR 2 app settings write routes', async () => {
      const { port } = await startAndPair();

      const accessRes = await request(port, 'GET', '/api/v1/app/default-access');
      expect(accessRes.status).toBe(200);
      expect(JSON.parse(accessRes.body)).toMatchObject({ revision: expect.stringMatching(/^[a-f0-9]{64}$/) });

      // Invalid bodies / ids refused with 400
      expect((await request(port, 'POST', '/api/v1/app/theme', { expectedRevision: 'a'.repeat(64), themeId: 'nonexistent-theme-xyz' })).status).toBe(400);
      expect((await request(port, 'PATCH', '/api/v1/app/orchestrators', { expectedRevision: 'bad' })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/app/orchestrators/hook-server', { expectedRevision: 'a'.repeat(64), orchestratorId: '../bad', enabled: true })).status).toBe(400);
      expect((await request(port, 'PATCH', '/api/v1/app/headless-settings', { expectedRevision: 'a'.repeat(64), defaultMode: 'nope' })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/app/default-access', { expectedRevision: 'a'.repeat(64), level: 'nope' })).status).toBe(400);
      expect((await request(port, 'PATCH', '/api/v1/app/orchestration-settings', { expectedRevision: 'a'.repeat(64), globalHelperCap: 0 })).status).toBe(400);
      expect((await request(port, 'PATCH', '/api/v1/app/session-settings', { expectedRevision: 'a'.repeat(64), promptForName: 'yes' })).status).toBe(400);
      expect((await request(port, 'DELETE', '/api/v1/app/sound-packs/..%2Fevil')).status).toBe(400);
      expect((await request(port, 'DELETE', '/api/v1/app/sound-packs/plugin%3Afoo')).status).toBe(400);

      const writeRoutes: Array<['POST' | 'PATCH' | 'DELETE', string, Record<string, unknown> | undefined]> = [
        ['POST', '/api/v1/app/theme', { expectedRevision: 'a'.repeat(64), themeId: 'dracula' }],
        ['PATCH', '/api/v1/app/orchestrators', { expectedRevision: 'a'.repeat(64), enabled: ['claude-code'] }],
        ['POST', '/api/v1/app/orchestrators/hook-server', { expectedRevision: 'a'.repeat(64), orchestratorId: 'claude-code', enabled: true }],
        ['PATCH', '/api/v1/app/headless-settings', { expectedRevision: 'a'.repeat(64), defaultMode: 'headless' }],
        ['POST', '/api/v1/app/default-access', { expectedRevision: 'a'.repeat(64), level: 'ask' }],
        ['PATCH', '/api/v1/app/orchestration-settings', { expectedRevision: 'a'.repeat(64), globalHelperCap: 4 }],
        ['PATCH', '/api/v1/app/session-settings', { expectedRevision: 'a'.repeat(64), promptForName: false }],
        ['DELETE', '/api/v1/app/sound-packs/retro', undefined],
      ];

      // Unpaired callers refused with 401
      for (const [method, route, body] of writeRoutes) {
        asUnpaired();
        const res = await request(port, method, route, body);
        expect(res.status, `unpaired ${method} ${route}`).toBe(401);
      }

      // Satellite-only peers refused with 403
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [method, route, body] of writeRoutes) {
        const res = await request(port, method, route, body);
        expect(res.status, `satellite ${method} ${route}`).toBe(403);
        expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
      }
    });

    it('serves #4674 feedback parity routes with mTLS, controlsThisMachine, body size cap, stripped received ids, and 409 on post-commit revocation', async () => {
      const framebriar = await import('./framebriar');
      const hostStatus = {
        started: true,
        state: 'connected' as const,
        connected: true,
        enrolled: true,
        canCapture: true,
        notice: null,
        expiresAt: '2027-01-05T00:00:00.000Z',
        storage: { available: true as const },
        outbox: {
          state: 'idle',
          pending: 1,
          blocked: 0,
          heldForEnrollment: 1,
          heldBytes: 1024,
          heldUnreadable: 0,
          heldUnreadableBytes: 0,
          releaseToken: 'r'.repeat(64),
          clearToken: 'c'.repeat(64),
          bytes: 1024,
          maxItems: 10,
          maxBytes: 32 * 1024 * 1024,
        },
        received: ['local-only-id'],
      };
      const expectedRemoteStatus = { ...hostStatus, received: [] };
      const disconnectedHostStatus = {
        ...hostStatus,
        state: 'disconnected' as const,
        connected: false,
        enrolled: false,
        canCapture: false,
        expiresAt: null,
      };
      const fakeFeedbackService = {
        currentStatus: vi.fn(async () => hostStatus),
        connect: vi.fn(async (_inv: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          return { connected: true, status: hostStatus };
        }),
        disconnect: vi.fn(async (assertAuthorized?: () => void) => {
          assertAuthorized?.();
          return { forgotten: true, revoked: true, status: disconnectedHostStatus };
        }),
        releaseHeldReports: vi.fn(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          return { released: 1, remaining: 0, failed: 0, status: hostStatus };
        }),
        clearHeldReports: vi.fn(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          return { cleared: 1, remaining: 0, failed: 0, status: hostStatus };
        }),
      };
      const enabledSpy = vi.spyOn(framebriar, 'isFeedbackEnabled').mockReturnValue(true);
      const svcSpy = vi.spyOn(framebriar, 'getFeedbackService').mockReturnValue(fakeFeedbackService as never);
      try {
        const { port } = await startAndPair();
        const placeholderInvite = 'A'.repeat(43);

        // Paired controller succeeds on status, connect, disconnect, release, and clear; secrets & report ids never returned
        const statusRes = await request(port, 'GET', '/api/v1/app/feedback/status');
        expect(statusRes.status).toBe(200);
        expect(JSON.parse(statusRes.body)).toEqual(expectedRemoteStatus);

        const connectRes = await request(port, 'POST', '/api/v1/app/feedback/connect', { invitation: placeholderInvite });
        expect(connectRes.status).toBe(200);
        expect(connectRes.body).not.toContain(placeholderInvite);
        expect(JSON.parse(connectRes.body)).toEqual({ connected: true, status: expectedRemoteStatus });

        const disconnectRes = await request(port, 'POST', '/api/v1/app/feedback/disconnect', {});
        expect(disconnectRes.status).toBe(200);
        expect(JSON.parse(disconnectRes.body)).toEqual({
          forgotten: true,
          revoked: true,
          status: { ...disconnectedHostStatus, received: [] },
        });

        const releaseRes = await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64) });
        expect(releaseRes.status).toBe(200);
        expect(JSON.parse(releaseRes.body)).toMatchObject({ released: 1, status: { received: [] } });

        const clearRes = await request(port, 'POST', '/api/v1/app/feedback/held/clear', { clearToken: 'c'.repeat(64) });
        expect(clearRes.status).toBe(200);
        expect(JSON.parse(clearRes.body)).toMatchObject({ cleared: 1, status: { received: [] } });

        // Strict body key & oversized body caps
        expect((await request(port, 'POST', '/api/v1/app/feedback/connect', { invitation: placeholderInvite, extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/app/feedback/connect', { invitation: 'x'.repeat(200 * 1024) })).status).toBe(413);
        expect((await request(port, 'POST', '/api/v1/app/feedback/disconnect', { extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64), extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'x'.repeat(200 * 1024) })).status).toBe(413);

        // Post-commit revocation on connect and disconnect returns 409 committed (never 403)
        fakeFeedbackService.connect.mockImplementationOnce(async (_inv: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { connected: true, status: hostStatus };
        });
        const postRevokeConnect = await request(port, 'POST', '/api/v1/app/feedback/connect', { invitation: placeholderInvite });
        expect(postRevokeConnect.status).toBe(409);
        expect(JSON.parse(postRevokeConnect.body)).toMatchObject({ committed: true });
        expect(postRevokeConnect.body).not.toContain(placeholderInvite);

        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        fakeFeedbackService.disconnect.mockImplementationOnce(async (assertAuthorized?: () => void) => {
          assertAuthorized?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { forgotten: true, revoked: true, status: disconnectedHostStatus };
        });
        const postRevokeDisconnect = await request(port, 'POST', '/api/v1/app/feedback/disconnect', {});
        expect(postRevokeDisconnect.status).toBe(409);
        expect(JSON.parse(postRevokeDisconnect.body)).toMatchObject({ committed: true });

        // Post-commit revocation returns 409 committed (never 403), both inside handler and at post-run recheck
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        fakeFeedbackService.releaseHeldReports.mockImplementationOnce(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { released: 1, remaining: 0, failed: 0, status: hostStatus };
        });
        const postRevokeRelease = await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64) });
        expect(postRevokeRelease.status).toBe(409);
        expect(JSON.parse(postRevokeRelease.body)).toMatchObject({ committed: true });

        // Revoke right after release handler's own auth check so it returns 200 with committed: true and appParityWriteRoute post-run recheck returns 409
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        fakeFeedbackService.releaseHeldReports.mockImplementationOnce(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          const revokingStatus = {
            ...hostStatus,
            get storage() {
              vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
              return { available: true as const };
            },
          };
          return { released: 1, remaining: 0, failed: 0, status: revokingStatus };
        });
        const postRunRevokeRelease = await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64) });
        expect(postRunRevokeRelease.status).toBe(409);
        expect(JSON.parse(postRunRevokeRelease.body)).toEqual({ error: 'authorization_revoked_after_commit', committed: true });

        // Restore pairing and test post-commit revocation on clear
        vi.mocked(annexPeers.getPeer).mockReset();
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        fakeFeedbackService.clearHeldReports.mockImplementationOnce(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { cleared: 1, remaining: 0, failed: 0, status: hostStatus };
        });
        const postRevokeClear = await request(port, 'POST', '/api/v1/app/feedback/held/clear', { clearToken: 'c'.repeat(64) });
        expect(postRevokeClear.status).toBe(409);
        expect(JSON.parse(postRevokeClear.body)).toMatchObject({ committed: true });

        // Unpaired callers refused with 401 on all 5 routes
        const feedbackRoutes: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
          ['GET', '/api/v1/app/feedback/status', undefined],
          ['POST', '/api/v1/app/feedback/connect', { invitation: placeholderInvite }],
          ['POST', '/api/v1/app/feedback/disconnect', {}],
          ['POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64) }],
          ['POST', '/api/v1/app/feedback/held/clear', { clearToken: 'c'.repeat(64) }],
        ];
        for (const [method, route, body] of feedbackRoutes) {
          asUnpaired();
          const res = await request(port, method, route, body);
          expect(res.status, `unpaired ${method} ${route}`).toBe(401);
        }

        // Satellite-only peers refused with 403 on BOTH read and write feedback routes
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of feedbackRoutes) {
          const res = await request(port, method, route, body);
          expect(res.status, `satellite ${method} ${route}`).toBe(403);
          expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
        }
      } finally {
        enabledSpy.mockRestore();
        svcSpy.mockRestore();
      }
    });

    it('delivers HTTP 409 committed before tearing down the socket when remote annex.on=false or annex.reset stops the server (#4674)', async () => {
      const { setRemoteAnnexSettingsHost } = await import('./remote-app-settings-host');
      const { resetAllSettingsStoresForTests } = await import('./settings-store');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-annex-shutdown-grace-'));
      const getPathSpy = vi.spyOn(app, 'getPath').mockReturnValue(root);
      let savedOff = false;
      let resetCalled = false;
      try {
        fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify({
          enableServer: true,
          enableClient: true,
          networkEnabled: true,
          deviceName: 'Host',
          alias: 'Host',
          icon: 'computer',
          color: 'indigo',
          autoReconnect: true,
        }));
        resetAllSettingsStoresForTests();
        setRemoteAnnexSettingsHost({
          save: async (change, precondition) => {
            precondition?.check();
            const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
            const next = change(current);
            fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
            savedOff = next.enableServer === false && next.enableClient === false;
            if (!next.enableServer) annexServer.stop();
            return next;
          },
          reset: async (precondition) => {
            precondition?.check();
            resetCalled = true;
            annexServer.stop();
          },
        });

        // 1) annex.on = false stops server after commit and still delivers 409 committed without crashing
        const { port: port1 } = await startAndPair();
        const get1 = await request(port1, 'GET', '/api/v1/app/settings');
        expect(get1.status).toBe(200);
        const onRow = JSON.parse(get1.body).catalog.find((r: { key: string }) => r.key === 'annex.on');
        expect(onRow).toMatchObject({ key: 'annex.on', writable: true });

        const patchOff = await request(port1, 'PATCH', '/api/v1/app/settings', {
          version: 1,
          expectedRevision: onRow.revision,
          key: 'annex.on',
          value: false,
        });
        expect(savedOff).toBe(true);
        expect(patchOff.status).toBe(409);
        expect(JSON.parse(patchOff.body)).toEqual({ error: 'settings_committed_connection_changed', committed: true });
        expect(annexServer.getStatus().port).toBe(0);

        // 2) annex.reset = true stops server after commit and still delivers 409 committed without crashing
        const { port: port2 } = await startAndPair();
        const get2 = await request(port2, 'GET', '/api/v1/app/settings');
        expect(get2.status).toBe(200);
        const resetRow = JSON.parse(get2.body).catalog.find((r: { key: string }) => r.key === 'annex.reset');
        expect(resetRow).toMatchObject({ key: 'annex.reset', writable: true });

        const patchReset = await request(port2, 'PATCH', '/api/v1/app/settings', {
          version: 1,
          expectedRevision: resetRow.revision,
          key: 'annex.reset',
          value: true,
        });
        expect(resetCalled).toBe(true);
        expect(patchReset.status).toBe(409);
        expect(JSON.parse(patchReset.body)).toEqual({ error: 'settings_committed_connection_changed', committed: true });
        expect(annexServer.getStatus().port).toBe(0);
      } finally {
        annexServer.stop();
        getPathSpy.mockRestore();
        resetAllSettingsStoresForTests();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('never dispatches follow-up or pipelined requests on a grace-deferred socket after stop() or stop()+start(), closes concurrent sockets immediately, and skips grace timers for already-destroyed sockets', async () => {
      const { setRemoteAnnexSettingsHost } = await import('./remote-app-settings-host');
      const { resetAllSettingsStoresForTests } = await import('./settings-store');
      const framebriar = await import('./framebriar');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-annex-grace-hardening-'));
      const getPathSpy = vi.spyOn(app, 'getPath').mockReturnValue(root);
      const writeAnnexSettings = () => fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify({
        enableServer: true,
        enableClient: true,
        networkEnabled: true,
        loopbackOnly: false,
        deviceName: 'Host',
        alias: 'Host',
        icon: 'computer',
        color: 'indigo',
        autoReconnect: true,
      }));
      const rawPatchReq = (payload: Record<string, unknown>) => {
        const json = JSON.stringify(payload);
        return `PATCH /api/v1/app/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`;
      };
      try {
        // 1) Concurrent bystander socket closes immediately on stop() while the requesting socket
        //    still delivers 409 committed once save() resolves.
        writeAnnexSettings();
        resetAllSettingsStoresForTests();
        let releaseSave1!: () => void;
        const holdSave1 = new Promise<void>((resolve) => { releaseSave1 = resolve; });
        let stopped1!: () => void;
        const onStopped1 = new Promise<void>((resolve) => { stopped1 = resolve; });
        setRemoteAnnexSettingsHost({
          save: async (change, precondition) => {
            precondition?.check();
            const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
            const next = change(current);
            fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
            annexServer.stop();
            stopped1();
            await holdSave1;
            return next;
          },
          reset: async () => {},
        });

        const { port: port1 } = await startAndPair();
        const get1 = await request(port1, 'GET', '/api/v1/app/settings');
        const onRow1 = JSON.parse(get1.body).catalog.find((r: { key: string }) => r.key === 'annex.on');

        const bystander = tlsLib.connect({ host: '127.0.0.1', port: port1, rejectUnauthorized: false, ...suiteCredentials() });
        await new Promise<void>((resolve) => bystander.once('secureConnect', resolve));
        const bystanderClosed = new Promise<void>((resolve) => bystander.once('close', resolve));

        const sock1 = tlsLib.connect({ host: '127.0.0.1', port: port1, rejectUnauthorized: false, ...suiteCredentials() });
        await new Promise<void>((resolve) => sock1.once('secureConnect', resolve));
        let received1 = '';
        sock1.on('data', (chunk) => { received1 += chunk.toString('utf8'); });
        const sock1Closed = new Promise<void>((resolve) => sock1.once('close', resolve));
        sock1.write(rawPatchReq({ version: 1, expectedRevision: onRow1.revision, key: 'annex.on', value: false }));

        await onStopped1;
        // Bystander closes immediately upon stop(), BEFORE save() finishes.
        await bystanderClosed;
        releaseSave1();
        await sock1Closed;
        expect(received1).toContain('HTTP/1.1 409');
        expect(received1).toContain('"settings_committed_connection_changed"');

        // 2) Follow-up/pipelined OPTIONS sent on the grace-deferred socket after stop() (tlsServer === null)
        //    must NEVER be dispatched or answered with 204.
        writeAnnexSettings();
        resetAllSettingsStoresForTests();
        let releaseSave1b!: () => void;
        const holdSave1b = new Promise<void>((resolve) => { releaseSave1b = resolve; });
        let stopped1b!: () => void;
        const onStopped1b = new Promise<void>((resolve) => { stopped1b = resolve; });
        setRemoteAnnexSettingsHost({
          save: async (change, precondition) => {
            precondition?.check();
            const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
            const next = change(current);
            fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
            annexServer.stop();
            stopped1b();
            await holdSave1b;
            return next;
          },
          reset: async () => {},
        });

        const { port: port1b } = await startAndPair();
        const get1b = await request(port1b, 'GET', '/api/v1/app/settings');
        const onRow1b = JSON.parse(get1b.body).catalog.find((r: { key: string }) => r.key === 'annex.on');

        const sock1b = tlsLib.connect({ host: '127.0.0.1', port: port1b, rejectUnauthorized: false, ...suiteCredentials() });
        await new Promise<void>((resolve) => sock1b.once('secureConnect', resolve));
        let received1b = '';
        sock1b.on('data', (chunk) => { received1b += chunk.toString('utf8'); });
        const sock1bClosed = new Promise<void>((resolve) => sock1b.once('close', resolve));
        sock1b.write(rawPatchReq({ version: 1, expectedRevision: onRow1b.revision, key: 'annex.on', value: false }));
        await onStopped1b;
        // Pipeline an OPTIONS request on the grace-deferred socket AFTER stop() while save() is still held.
        sock1b.write('OPTIONS /api/v1/app/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
        // The server's request listener fires for a pipelined request as soon as it is parsed, even while the
        // first response is pending, and a stale server (tlsServer is null after stop()) destroys that socket
        // there instead of dispatching. The socket closing while save() is still held therefore proves the
        // server received the OPTIONS bytes and refused them, with no timing guess. If that guard regressed,
        // the socket would instead stay open until the 2s shutdown grace timer (or save() releasing) closed it,
        // and the assertions below on the received bytes are what would catch the regression.
        await sock1bClosed;
        releaseSave1b();
        await sock1bClosed;
        expect(received1b).not.toContain('HTTP/1.1 204');

        // 3) stop() followed immediately by start() (loopbackOnly restart): a follow-up authenticated request
        //    on the OLD server's grace-deferred socket must NEVER be dispatched even though tlsServer is non-null again.
        writeAnnexSettings();
        resetAllSettingsStoresForTests();
        const feedbackStatusSpy = vi.fn(async () => ({
          started: true,
          state: 'disconnected' as const,
          connected: false,
          enrolled: false,
          canCapture: false,
          notice: null,
          expiresAt: null,
          storage: { available: true as const },
          outbox: { state: 'idle', pending: 0, blocked: 0, heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0, heldUnreadableBytes: 0, releaseToken: null, clearToken: null, bytes: 0, maxItems: 10, maxBytes: 1024 },
          received: [],
        }));
        const enabledSpy = vi.spyOn(framebriar, 'isFeedbackEnabled').mockReturnValue(true);
        const svcSpy = vi.spyOn(framebriar, 'getFeedbackService').mockReturnValue({ currentStatus: feedbackStatusSpy } as never);
        try {
          let releaseSave2!: () => void;
          const holdSave2 = new Promise<void>((resolve) => { releaseSave2 = resolve; });
          let restarted2!: () => void;
          const onRestarted2 = new Promise<void>((resolve) => { restarted2 = resolve; });
          setRemoteAnnexSettingsHost({
            save: async (change, precondition) => {
              precondition?.check();
              const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
              const next = change(current);
              fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
              annexServer.stop();
              await annexServer.startVerified();
              restarted2();
              await holdSave2;
              return next;
            },
            reset: async () => {},
          });

          const { port: port2 } = await startAndPair();
          const get2 = await request(port2, 'GET', '/api/v1/app/settings');
          const scopeRow = JSON.parse(get2.body).catalog.find((r: { key: string }) => r.key === 'annex.loopbackOnly');

          const sock2 = tlsLib.connect({ host: '127.0.0.1', port: port2, rejectUnauthorized: false, ...suiteCredentials() });
          await new Promise<void>((resolve) => sock2.once('secureConnect', resolve));
          let received2 = '';
          sock2.on('data', (chunk) => { received2 += chunk.toString('utf8'); });
          const sock2Closed = new Promise<void>((resolve) => sock2.once('close', resolve));
          sock2.write(rawPatchReq({ version: 1, expectedRevision: scopeRow.revision, key: 'annex.loopbackOnly', value: true }));
          await onRestarted2;
          // Send an authenticated request on the OLD server's socket after the NEW server has started.
          sock2.write('GET /api/v1/app/feedback/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
          // The old server is no longer the current one, so its request listener destroys the socket the moment
          // it parses the pipelined GET (even with save() still held) instead of dispatching it. The close
          // while save() is held proves the old server received and refused the request. If that guard
          // regressed, the socket would instead stay open until the 2s shutdown grace timer (or save() releasing)
          // closed it, and the assertions below on the received bytes and the status spy are what would catch it.
          await sock2Closed;
          releaseSave2();
          await sock2Closed;
          expect(received2).not.toContain('HTTP/1.1 200');
          expect(feedbackStatusSpy).not.toHaveBeenCalled();
        } finally {
          enabledSpy.mockRestore();
          svcSpy.mockRestore();
        }

        // 4) Already-destroyed socket: stop() must NOT arm a 2000ms grace timer for a socket that is already destroyed.
        annexServer.stop();
        writeAnnexSettings();
        resetAllSettingsStoresForTests();
        let enterSave3!: () => void;
        const onEnterSave3 = new Promise<void>((resolve) => { enterSave3 = resolve; });
        let stop3Finished!: () => void;
        const onStop3Finished = new Promise<void>((resolve) => { stop3Finished = resolve; });
        let graceTimersArmed = 0;
        // The server-side raw TCP socket for sock3 (the exact socket annex-server tracks in incomingSockets)
        // and whether its 'close' has been emitted.
        let serverRaw3: net.Socket | null = null;
        let serverRaw3Closed = false;

        setRemoteAnnexSettingsHost({
          save: async (change, precondition) => {
            precondition?.check();
            const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
            const next = change(current);
            fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
            enterSave3();
            // The request fence flips as soon as the TLS socket is destroyed, which can be BEFORE the underlying
            // raw TCP socket (the one in the server's tracked set) has closed and been dropped from that set.
            // Calling stop() in that window would find a live tracked socket and arm a grace timer, so first wait
            // for the raw socket's own 'close'. annex-server registered its set-deletion close listener before ours
            // (the capture below calls the original emit first), so the deletion has already run by then.
            // Bounded by vi.waitFor rather than an open-ended wait.
            await vi.waitFor(() => {
              expect(serverRaw3).not.toBeNull();
              expect(serverRaw3Closed).toBe(true);
              expect(serverRaw3?.destroyed).toBe(true);
            }, { timeout: 5_000 });
            await vi.waitFor(() => { expect(() => precondition?.check()).toThrow(); }, { timeout: 5_000 });
            const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
            try {
              annexServer.stop();
              graceTimersArmed = timeoutSpy.mock.calls.filter((call) => call[1] === 2_000).length;
            } finally {
              timeoutSpy.mockRestore();
            }
            stop3Finished();
            return next;
          },
          reset: async () => {},
        });

        const { port: port3 } = await startAndPair();
        const get3 = await request(port3, 'GET', '/api/v1/app/settings');
        const onRow3 = JSON.parse(get3.body).catalog.find((r: { key: string }) => r.key === 'annex.on');

        // Capture the server-side raw TCP socket accepted for sock3. Patch emit only for 'connection' events on the
        // server listening on port3, call the original FIRST so annex-server's own listeners (incl. its close
        // listener) run before ours, and restore the original right after the handshake.
        type EmitFn = (this: net.Server, event: string | symbol, ...args: unknown[]) => boolean;
        const serverProto = net.Server.prototype as unknown as { emit: EmitFn };
        const hadOwnEmit = Object.prototype.hasOwnProperty.call(serverProto, 'emit');
        const originalEmit = serverProto.emit;
        serverProto.emit = function (this: net.Server, event: string | symbol, ...args: unknown[]): boolean {
          const result = originalEmit.call(this, event, ...args);
          const address = event === 'connection' ? this.address() : null;
          if (!serverRaw3 && address && typeof address === 'object' && address.port === port3) {
            const raw = args[0] as net.Socket;
            serverRaw3 = raw;
            raw.once('close', () => { serverRaw3Closed = true; });
          }
          return result;
        };
        const sock3 = tlsLib.connect({ host: '127.0.0.1', port: port3, rejectUnauthorized: false, ...suiteCredentials() });
        try {
          await new Promise<void>((resolve) => sock3.once('secureConnect', resolve));
        } finally {
          if (hadOwnEmit) serverProto.emit = originalEmit;
          else delete (serverProto as { emit?: EmitFn }).emit;
        }
        expect(serverRaw3).not.toBeNull();
        expect((serverRaw3 as net.Socket | null)?.remotePort).toBe(sock3.localPort);
        sock3.write(rawPatchReq({ version: 1, expectedRevision: onRow3.revision, key: 'annex.on', value: false }));
        await onEnterSave3;
        // save() waits for the server-side raw socket to close (after this destroy) before it calls stop().
        sock3.destroy();
        await onStop3Finished;
        expect(graceTimersArmed).toBe(0);
      } finally {
        annexServer.stop();
        getPathSpy.mockRestore();
        resetAllSettingsStoresForTests();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('remote managed eligibility reads', () => {
    it('stops after exactly one mTLS refusal without reading managed status', async () => {
      const status = vi.spyOn(managedAgentService, 'statusFor');
      const resume = vi.fn();
      const end = vi.fn();
      const setHeader = vi.fn();
      const requireMtls = vi.fn(() => { end('unauthorized'); return true; });
      await annexServer._testing.handleManagedRemoteRoute({
        req: { resume }, res: { setHeader, end }, requireMtls,
      } as never);
      expect(end).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(status).not.toHaveBeenCalled();
      expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      const { port } = await startAndPair();
      asUnpaired();
      const refusal = await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'status' });
      expect(refusal.status).toBe(401);
      expect(status).not.toHaveBeenCalled();
      status.mockRestore();
    });

    it('answers authenticated status and working POSTs from host-derived state', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);
      const status = vi.spyOn(managedAgentService, 'statusFor').mockResolvedValue({ managed: true, running: true } as never);
      const working = vi.spyOn(managedAgentService, 'isAgentWorking').mockResolvedValue(true);
      try {
        const { port } = await startAndPair();
        const route = '/api/v1/agents/a/managed';
        const response = await request(port, 'POST', route, { operation: 'status' });
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toEqual({ ok: true, value: { managed: true, running: true } });
        expect(status).toHaveBeenCalledWith('/test/project', 'a');
        const work = await request(port, 'POST', route, { operation: 'working' });
        expect(work.status).toBe(200);
        expect(JSON.parse(work.body)).toEqual({ ok: true, value: true });
        expect(working).toHaveBeenCalledWith('a');
      } finally { status.mockRestore(); working.mockRestore(); }
    });
  });

  describe('batched managed status (#5545)', () => {
    const ROUTE = '/api/v1/agents/managed-status-batch';
    const refused = { ok: false, code: 'failed', message: 'Authorization changed.' };
    const heads = async () => ({});

    function setUp(status: (projectPath: string, agentId: string) => Promise<unknown>) {
      // A project of its own: the server keeps its agent lookup for a while per project list.
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'batch', name: 'Batch', path: '/test/batch' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(['a', 'b', 'c'].map((id) => ({
        id, name: id, color: 'indigo', createdAt: '2026-01-01', ...(id === 'c' && { disposedAt: '2026-01-02' }),
      })) as never);
      return {
        heads: vi.spyOn(managedAgentService, 'statusBatchHeads').mockReturnValue(heads as never),
        status: vi.spyOn(managedAgentService, 'statusFor').mockImplementation(status as never),
      };
    }

    it('refuses an unpaired caller, and stops at the mTLS refusal, without reading an agent', async () => {
      const spies = setUp(async () => ({}));
      const resume = vi.fn();
      const setHeader = vi.fn();
      const requireMtls = vi.fn(() => true);
      await annexServer._testing.handleManagedStatusBatchRoute({ req: { resume }, res: { setHeader }, requireMtls } as never);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      const { port } = await startAndPair();
      asUnpaired();
      expect((await request(port, 'POST', ROUTE, { agentIds: ['a'] })).status).toBe(401);
      expect(spies.heads).not.toHaveBeenCalled();
      expect(spies.status).not.toHaveBeenCalled();
    });

    it('answers each agent in order from one library read, whatever happens to the others', async () => {
      const spies = setUp(async (_path, id) => {
        if (id === 'b') throw new Error('That revision could not be read.');
        return { managed: true, running: true };
      });
      const { port } = await startAndPair();
      const response = await request(port, 'POST', ROUTE, { agentIds: ['missing', 'b', 'c', 'a'] });
      expect(response.status).toBe(200);
      const gone = { ok: false, code: 'failed', message: 'Agent no longer exists.' };
      expect(JSON.parse(response.body)).toEqual({ ok: true, results: [
        gone, { ok: false, code: 'failed', message: 'That revision could not be read.' }, gone, { ok: true, value: { managed: true, running: true } },
      ] });
      expect(spies.heads).toHaveBeenCalledTimes(1);
      expect(spies.status).toHaveBeenCalledTimes(2);
      expect(spies.status).toHaveBeenCalledWith('/test/batch', 'a', heads);
      expect(spies.status).toHaveBeenCalledWith('/test/batch', 'b', heads);
    });

    it('sends no result once the pairing is gone', async () => {
      const spies = setUp(async () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue(null as never);
        return { managed: true, changes: ['PRIVATE'] };
      });
      const { port } = await startAndPair();
      try {
        const response = await request(port, 'POST', ROUTE, { agentIds: ['a', 'missing'] });
        expect(spies.status).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toEqual(refused);
      } finally { vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never); }
    });

    it('sends no result when the computer was paired again during the read', async () => {
      setUp(async () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: '2026-02-02T00:00:00.000Z' } as never);
        return { managed: true };
      });
      const { port } = await startAndPair();
      try {
        expect(JSON.parse((await request(port, 'POST', ROUTE, { agentIds: ['a'] })).body)).toEqual(refused);
      } finally { vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never); }
    });

    it('refuses a body of any other shape with 400, and one over the limit with 413', async () => {
      const spies = setUp(async () => ({}));
      const { port } = await startAndPair();
      const bodies: unknown[] = [
        null, [], 'a', {}, { agentIds: 'a' }, { agentIds: [1] }, { agentIds: [''] }, { agentIds: ['x'.repeat(257)] },
        { agentIds: ['a'], operation: 'working' }, { agentIds: Array.from({ length: 2001 }, () => 'a') },
      ];
      for (const body of bodies) {
        const response = await request(port, 'POST', ROUTE, body);
        expect(response.status, JSON.stringify(body)?.slice(0, 80)).toBe(400);
        expect(JSON.parse(response.body)).toEqual({ ok: false, code: 'failed', message: 'Invalid managed status batch request.' });
      }
      expect((await request(port, 'POST', ROUTE, { agentIds: ['x'.repeat(524_288)] })).status).toBe(413);
      expect(spies.heads).not.toHaveBeenCalled();
      expect(JSON.parse((await request(port, 'POST', ROUTE, { agentIds: [] })).body)).toEqual({ ok: true, results: [] });
      // The most and longest ids allowed fit under the body limit.
      const full = await request(port, 'POST', ROUTE, { agentIds: Array.from({ length: 2000 }, () => 'x'.repeat(256)) });
      expect(full.status).toBe(200);
      expect(JSON.parse(full.body).results).toHaveLength(2000);
    });

    it('leaves the single-agent route\'s response and read as they were', async () => {
      const spies = setUp(async () => ({ managed: true, running: true }));
      const { port } = await startAndPair();
      const response = await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'status' });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ ok: true, value: { managed: true, running: true } });
      expect(spies.status.mock.calls).toEqual([['/test/batch', 'a']]);
      expect(spies.heads).not.toHaveBeenCalled();
    });
  });

  describe('read-only restart status over the existing managed host transport', () => {
    it('returns only the shared selected-host projection and no lifecycle action', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);
      const reader = vi.spyOn(await import('./managed-agents/restart-status'), 'readRestartStatus').mockResolvedValue({ version: 1, observation: 'current' } as never);
      try {
        const { port } = await startAndPair();
        const response = await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'restart-status' });
        expect(JSON.parse(response.body)).toEqual({ ok: true, value: { version: 1, observation: 'current' } });
        expect(reader).toHaveBeenCalledWith('/test/project', 'a');
        reader.mockClear(); asUnpaired();
        expect((await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'restart-status' })).status).toBe(401);
        expect(reader).not.toHaveBeenCalled();
      } finally { reader.mockRestore(); }
    });
    it('never returns private dependency/provider errors from restart inspection', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);
      const reader = vi.spyOn(await import('./managed-agents/restart-status'), 'readRestartStatus').mockRejectedValue(new Error('/private/REVIEW_SECRET'));
      try {
        const { port } = await startAndPair();
        const response = await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'restart-status' });
        expect(JSON.parse(response.body)).toEqual({ ok: false, code: 'failed', message: 'Restart status is unavailable. No lifecycle action was taken.' });
        expect(response.body).not.toContain('REVIEW_SECRET');
      } finally { reader.mockRestore(); }
    });
  });
});
