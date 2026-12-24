/**
 * Annex server selected-host operation routes: views, reviews, submits, status
 * lookups and private publication for host-managed settings and files, staged
 * skill and MCP transfers, received artifact previews and the private settings
 * reads. Split from annex-server.test.ts (#4519), whose mocks it shares.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  otherPreferencesReadFixture,
  notificationReadFixture,
  libraryReadFixture,
  appDefaultsReadFixture,
  launchCatalogFixture,
  helperSettingsHostFixture,
  humanArtifactFixture,
  agentHelperTemplateFixture,
  hostPickFixture,
  deletePatchCommandFixture,
  actionsHostFixture,
  suiteTls,
} from './__fixtures__/annex-server-parent-mocks';
import {
  setupAgentHelperTemplateFixture,
  artifactPreviewId,
  artifactPreviewRoute,
  setupArtifactPreviewFixture,
  setupHostPickFixture,
} from './__fixtures__/annex-server-host-setup';
import { app } from 'electron';
import fs from 'fs';
import http from 'http';
import https from 'https';
import { EventEmitter } from 'events';
import * as fsp from 'fs/promises';
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), readdir: vi.fn(actual.readdir), writeFile: vi.fn(actual.writeFile), realpath: vi.fn(actual.realpath) };
});
import * as tlsLib from 'tls';
import { ArtifactPreviewNotReadyError } from './artifact-preview-content';
import { ZipPreviewError, ZipPreviewBusyError } from './zip-preview';
import { HandoffArtifactError } from './handoff-artifact-files';
import { ZIP_LISTING_CAPS, RECEIVED_ARTIFACT_PREVIEW_LIMITS } from '../../shared/received-artifact-previews';
import { currentSettingsOrigin } from './settings-audit';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import * as annexControl from './annex-control';
import * as permissionQueue from './annex-permission-queue';
import { appLog } from './log-service';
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

  describe('per-agent helper template option1 H', () => {
    const route = '/api/v1/projects/project/agents/agent/helper-template';
    beforeEach(setupAgentHelperTemplateFixture);
    it('uses human authority and original pairing for read/review/submit/status without substituting a persisted success', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      expect((await request(port, 'POST', route + '/reviews', { revision: 'a'.repeat(64), expected: null, value: 'chosen' })).status).toBe(200);
      expect(agentHelperTemplateFixture.admit).toHaveBeenCalledWith(expect.any(String), { target: { projectId: 'project', agentId: 'agent' }, revision: 'a'.repeat(64), expected: null, value: 'chosen' }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-helper-template/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      const owner = agentHelperTemplateFixture.submit.mock.calls[0][0], fence = agentHelperTemplateFixture.submit.mock.calls[0][2];
      expect(() => fence()).not.toThrow();
      const status = await request(port, 'GET', '/api/v1/agent-helper-template/operations/fixture');
      expect(JSON.parse(status.body)).toMatchObject({ applied: true, persistence: 'unknown' }); expect(agentHelperTemplateFixture.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function));
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); expect(() => fence()).toThrow('agent_helper_template_authorization_revoked');
      expect((await request(port, 'POST', '/api/v1/agent-helper-template/operations', {})).status).toBe(401); expect(agentHelperTemplateFixture.submit).toHaveBeenCalledTimes(1);
    });
    it('captures original pairing before deferred review resolution and refuses replacement before any submit', async () => {
      const { port } = await startAndPair(); let release!: () => void;
      agentHelperTemplateFixture.admit.mockImplementation(async (_owner, _raw, current) => { await new Promise<void>(resolve => { release = resolve; }); current(); return {}; });
      const response = request(port, 'POST', route + '/reviews', { value: 'chosen' });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'replacement-same-pin' }); release();
      expect((await response).status).toBe(403); expect(agentHelperTemplateFixture.submit).not.toHaveBeenCalled();
    });
    it('rejects caller paths/settings/actor and an oversized review before host admission', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ target: { projectId: 'other' } }, { path: '/private' }, { settings: {} }, { actor: 'Dispatcher' }]) expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      expect((await request(port, 'POST', route + '/reviews', { value: 'x'.repeat(5000) })).status).toBe(413); expect(agentHelperTemplateFixture.admit).not.toHaveBeenCalled();
    });
  });

  describe('group board host operation routes (#3999)', () => {
    const route = '/api/v1/group-projects/gp_board/board-retention';
    beforeEach(setupHostPickFixture);
    it('binds view and review to private reads with the host owner and URL target; submit and status stay bounded receipts', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body)).toMatchObject({ target: { groupProjectId: 'gp_board' }, messageCount: 3 });
      expect(hostPickFixture.board.read).toHaveBeenCalledWith({ groupProjectId: 'gp_board' }, expect.any(String), expect.any(Function));
      const owner = hostPickFixture.board.read.mock.calls[0][1];
      const review = await request(port, 'POST', route + '/reviews', { revision: 'a'.repeat(64), action: 'clear' });
      expect(review.status).toBe(200); expect(review.body).toContain('INERT_PRIVATE_TOPIC');
      expect(hostPickFixture.board.operations.admit).toHaveBeenCalledWith(owner, { revision: 'a'.repeat(64), action: 'clear', target: { groupProjectId: 'gp_board' } }, expect.any(Function));
      const submit = await request(port, 'POST', '/api/v1/group-board/operations', { operation: 'fixture', admission: 'inert' });
      expect(submit.status).toBe(202); expect(submit.body).not.toContain('INERT_PRIVATE_TOPIC');
      expect(hostPickFixture.board.operations.submit.mock.calls[0].slice(0, 3)).toEqual([owner, { operation: 'fixture', admission: 'inert' }, expect.any(Function)]);
      expect((await request(port, 'GET', '/api/v1/group-board/operations/fixture')).status).toBe(200);
      expect(hostPickFixture.board.operations.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function));
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/group-board/operations'], ['GET', '/api/v1/group-board/operations/fixture']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      // The other group-project rows keep their own handlers.
      expect(annexServer.resolveAnnexHttpRoute('GET', '/api/v1/group-projects/gp_board')?.handler.privateRead).toBeUndefined();
    });
    it('rejects a body that names its own target or extra fields, and an oversize review, before admitting', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ target: { groupProjectId: 'other' } }, { readProof: 'private-local-proof' }, { agentId: 'agent' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { revision: 'x'.repeat(5000) })).status).toBe(413);
      expect(hostPickFixture.board.operations.admit).not.toHaveBeenCalled();
    });
  });

  describe('reviewed group delete routes (#3999)', () => {
    const route = '/api/v1/group-projects/gp_delete/delete-impact';
    beforeEach(setupHostPickFixture);
    it('uses private impact and review with single guarded submit and GET-only status', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200); expect(view.body).toContain('PRIVATE_GROUP_DELETE');
      expect(hostPickFixture.groupDelete.read).toHaveBeenCalledWith({ groupProjectId: 'gp_delete' }, expect.any(String), TEST_CONTROLLER.fingerprint, expect.any(Function));
      const review = await request(port, 'POST', `${route}/reviews`, { revision: 'a'.repeat(64) }); expect(review.status).toBe(200); expect(review.body).toContain('PRIVATE_DELETE_REVIEW');
      expect((await request(port, 'POST', '/api/v1/group-delete/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/group-delete/operations/fixture')).status).toBe(200);
      for (const [method, url] of [['GET', route], ['POST', `${route}/reviews`]]) expect(annexServer.resolveAnnexHttpRoute(method, url)?.handler.privateRead).toBe(true);
      for (const url of [`${route}/reviews`, '/api/v1/group-delete/operations']) expect(annexServer.resolveAnnexHttpRoute('POST', url)?.responseClass).toBe('guarded-group-write');
      expect((await request(port, 'POST', `${route}/reviews`, { revision: 'a', force: true })).status).toBe(400);
    });
    it('does not publish private impact after original pairing retirement', async () => {
      const { port } = await startAndPair(); let release!: () => void;
      hostPickFixture.groupDelete.read.mockImplementationOnce(async (_target, _owner, _asker, current) => {
        await new Promise<void>(resolve => { release = resolve; }); current(); return { data: { private: 'MUST_NOT_PUBLISH' }, assertRecoveryCurrent: current };
      });
      const pending = request(port, 'GET', route); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'renewed' }); release();
      const result = await pending; expect(result.status).toBe(403); expect(result.body).not.toContain('MUST_NOT_PUBLISH');
    });
  });

  describe('group scope APPLY routes (#3999)', () => {
    const route = '/api/v1/group-projects/gp_scope/scope-change';
    beforeEach(setupHostPickFixture);
    it('registers four literal rows, private view/review and guarded group writes without changing the legacy preview', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', `${route}?level=app&reach=local`);
      expect(view.status).toBe(200); expect(view.body).toContain('PRIVATE_SCOPE_APPLY');
      expect(hostPickFixture.scopeApply.read).toHaveBeenCalledWith({ groupProjectId: 'gp_scope' }, { level: 'app', reach: 'local' }, expect.any(String), TEST_CONTROLLER.fingerprint, expect.any(Function));
      const review = await request(port, 'POST', `${route}/reviews`, { revision: 'a'.repeat(64), scope: { level: 'app', reach: 'local' } });
      expect(review.status).toBe(200); expect(review.body).toContain('PRIVATE_SCOPE_REVIEW');
      expect((await request(port, 'POST', '/api/v1/group-scope/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/group-scope/operations/fixture')).status).toBe(200);
      for (const [method, url] of [['GET', `${route}?level=app&reach=local`], ['POST', `${route}/reviews`]]) expect(annexServer.resolveAnnexHttpRoute(method, url)?.handler.privateRead).toBe(true);
      for (const url of [`${route}/reviews`, '/api/v1/group-scope/operations']) expect(annexServer.resolveAnnexHttpRoute('POST', url)?.responseClass).toBe('guarded-group-write');
      expect(hostPickFixture.scope.read).not.toHaveBeenCalled();
    });
    it('refuses malformed queries/bodies and original-pair retirement before publication', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', `${route}?level=app&reach=local&level=app`)).status).toBe(400);
      expect((await request(port, 'POST', `${route}/reviews`, { revision: 'a', scope: {}, agentId: 'forbidden' })).status).toBe(400);
      expect(hostPickFixture.scopeApply.read).not.toHaveBeenCalled(); expect(hostPickFixture.scopeApply.operations.admit).not.toHaveBeenCalled();
      let release!: () => void;
      hostPickFixture.scopeApply.read.mockImplementationOnce(async (_target, _scope, _owner, _asker, current) => {
        await new Promise<void>(resolve => { release = resolve; }); current(); return { data: { private: 'MUST_NOT_PUBLISH' }, assertRecoveryCurrent: current };
      });
      const pending = request(port, 'GET', `${route}?level=app&reach=local`);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'renewed' }); release();
      const result = await pending; expect(result.status).toBe(403); expect(result.body).not.toContain('MUST_NOT_PUBLISH');
    });
  });

  describe('group scope preview route (#3999)', () => {
    const route = '/api/v1/group-projects/gp_scope/scope-preview';
    beforeEach(setupHostPickFixture);
    it('is one private GET row: the host owner, the URL target and the strictly parsed scope reach the native preview', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', `${route}?level=project&reach=network&projectId=host%20proj`);
      expect(view.status).toBe(200); expect(view.body).toContain('INERT_PRIVATE_MEMBER');
      expect(hostPickFixture.scope.read).toHaveBeenCalledWith({ groupProjectId: 'gp_scope' }, { level: 'project', reach: 'network', projectId: 'host proj' }, expect.any(String), TEST_CONTROLLER.fingerprint, expect.any(Function));
      expect(annexServer.resolveAnnexHttpRoute('GET', `${route}?level=app&reach=local`)?.handler.privateRead).toBe(true);
      // No review, submit or status rows exist for it.
      for (const [method, path] of [['POST', route], ['POST', `${route}/reviews`], ['POST', '/api/v1/group-scope/operations'], ['GET', '/api/v1/group-scope/operations/fixture']]) {
        expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      }
    });
    it('rejects an unknown, repeated, missing or contradictory query key before the host reads anything', async () => {
      const { port } = await startAndPair();
      for (const query of ['', '?', '?level=app', '?level=app&reach=local&level=app', '?level=app&reach=local&extra=1', '?level=app&reach=local&projectId=p',
        '?level=project&reach=local', '?level=app&reach=everywhere', '?level=app&reach=%E0%A4%A', `?level=app&reach=local&x=${'y'.repeat(600)}`]) {
        const result = await request(port, 'GET', route + query);
        expect([query, result.status, JSON.parse(result.body)]).toEqual([query, 400, { error: 'group_scope_invalid' }]);
      }
      expect(hostPickFixture.scope.read).not.toHaveBeenCalled();
    });
    it('an unpaired requester or a replaced pairing gets zero private bytes', async () => {
      const { port } = await startAndPair(); let release!: () => void;
      hostPickFixture.scope.read.mockImplementationOnce(async (target, scope, _owner, _asker, current) => {
        await new Promise<void>(resolve => { release = resolve; });
        current(); return { data: { version: 1, target, scope, leaving: [{ address: 'a', name: 'PRIVATE_AFTER_REPAIR' }], returning: [] }, assertRecoveryCurrent: current };
      });
      const pending = request(port, 'GET', `${route}?level=app&reach=local`);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'replacement-same-pin' }); release();
      const result = await pending;
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_AFTER_REPAIR');
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      const unpaired = await request(port, 'GET', `${route}?level=app&reach=local`);
      expect(unpaired.status).toBe(401); expect(unpaired.body).not.toContain('INERT_PRIVATE_MEMBER');
    });
    it('a group record that changed after the preview (stale host witness) gets zero private bytes at the final direct write', async () => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.scope.read.mockImplementationOnce(async (target, scope, _owner, _asker, current) => {
        current();
        return { data: { version: 1, target, scope, returning: [], leaving: { toJSON() { live = false; return [{ address: 'a', name: 'PRIVATE_STALE_SCOPE' }]; } } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('group_scope_stale'); } };
      });
      const result = await request(port, 'GET', `${route}?level=app&reach=network`);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_STALE_SCOPE'); expect(assertions).toBe(1);
    });
  });

  describe('notification settings private read', () => {
    const route = '/api/v1/app/notification-settings';
    it('registers GET-only private metadata and returns bounded unavailable without false defaults', async () => {
      notificationReadFixture.read.mockImplementation(current => { current(); return { data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }; });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toEqual({ version: 1, state: 'unavailable', reason: 'invalid' });
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route)).toBeUndefined();
    });
    it('publishes no private bytes if the final source witness retires during serialization', async () => {
      notificationReadFixture.read.mockImplementation(current => {
        let live = true; return { data: { toJSON() { live = false; return { private: 'PRIVATE_NOTIFICATION' }; } }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('stale'); } };
      });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_NOTIFICATION');
    });
  });

  describe('managed library private read', () => {
    const route = '/api/v1/app/managed-library?kind=block';
    it('registers GET-only private metadata and returns bounded unavailable without false defaults', async () => {
      libraryReadFixture.read.mockImplementation((_query, current) => { current(); return { data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }; });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toEqual({ version: 1, state: 'unavailable', reason: 'invalid' });
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route)).toBeUndefined();
    });
    it('publishes no private bytes if the final source witness retires during serialization', async () => {
      libraryReadFixture.read.mockImplementation((_query, current) => {
        let live = true; return { data: { toJSON() { live = false; return { private: 'PRIVATE_LIBRARY' }; } }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('stale'); } };
      });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_LIBRARY');
    });
  });

  describe('agent app defaults private read', () => {
    const route = '/api/v1/app/agent-defaults';
    it('registers GET-only private metadata and returns bounded unavailable without false defaults', async () => {
      appDefaultsReadFixture.read.mockImplementation(current => { current(); return { data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }; });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toEqual({ version: 1, state: 'unavailable', reason: 'invalid' });
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route)).toBeUndefined();
    });
    it('publishes no private bytes if the final source witness retires during serialization', async () => {
      appDefaultsReadFixture.read.mockImplementation(current => {
        let live = true; return { data: { toJSON() { live = false; return { private: 'PRIVATE_APP_DEFAULTS' }; } }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('stale'); } };
      });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_APP_DEFAULTS');
    });
  });

  describe('other app preferences private read', () => {
    const route = '/api/v1/app/other-preferences';
    it('registers GET-only private metadata and returns bounded unavailable without false defaults', async () => {
      otherPreferencesReadFixture.read.mockImplementation(current => { current(); return { data: { version: 1, update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } }, assertRecoveryCurrent: current }; });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toEqual({ version: 1, update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } });
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route)).toBeUndefined();
    });
    it('publishes no private bytes if the final source witness retires during serialization', async () => {
      otherPreferencesReadFixture.read.mockImplementation(current => {
        let live = true; return { data: { toJSON() { live = false; return { private: 'PRIVATE_OTHER_PREFERENCES' }; } }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('stale'); } };
      });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_OTHER_PREFERENCES');
    });
  });

  describe('instruction host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/instructions';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).content).toBe('INERT_PRIVATE_INSTRUCTIONS');
      expect(hostPickFixture.instructions.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), content: '\uFEFFHuman proposal🙂' };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.instructions.read.mock.calls[0][1];
      expect(hostPickFixture.instructions.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-instructions/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/agent-instructions/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/agent-instructions/operations'], ['GET', '/api/v1/agent-instructions/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/instructions')).status).toBe(200);
      expect(hostPickFixture.instructions.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations' });
      expect(hostPickFixture.instructions.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.instructions.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.instructions.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.instructions.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.instructions.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.instructions.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });
  describe('launch catalog passive private GET', () => {
    const route = '/api/v1/projects/project/agents/agent/launch-catalog';
    it('uses the selected target and exposes no review or mutation route', async () => {
      const { port } = await startAndPair();
      launchCatalogFixture.read.mockImplementationOnce(async (target, current) => { current(); return { data: { target, editable: false }, assertRecoveryCurrent: current }; });
      expect((await request(port, 'GET', route)).status).toBe(200);
      expect(launchCatalogFixture.read).toHaveBeenLastCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(Function));
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')).toBeUndefined();
      expect(annexServer.resolveAnnexHttpRoute('POST', '/api/v1/agent-launch-catalog/operations')).toBeUndefined();
    });
    it('withholds private catalog bytes if its original source retires during serialization', async () => {
      const { port } = await startAndPair(); let live = true;
      launchCatalogFixture.read.mockImplementationOnce(async () => ({ data: { toJSON() { live = false; return { catalog: 'PRIVATE_RETIRED_CATALOG' }; } },
        assertRecoveryCurrent: () => { if (!live) throw new Error('private source error'); } }));
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_RETIRED_CATALOG');
    });
  });
  describe('provider MCP host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/mcp-config';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).content).toBe('INERT_PRIVATE_MCP');
      expect(hostPickFixture.providerMcp.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), content: '\uFEFFHuman proposal🙂' };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.providerMcp.read.mock.calls[0][1];
      expect(hostPickFixture.providerMcp.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-provider-mcp/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/agent-provider-mcp/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/agent-provider-mcp/operations'], ['GET', '/api/v1/agent-provider-mcp/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/mcp-config')).status).toBe(200);
      expect(hostPickFixture.providerMcp.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations' });
      expect(hostPickFixture.providerMcp.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.providerMcp.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.providerMcp.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.providerMcp.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.providerMcp.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.providerMcp.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });
  describe('permission rules host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/permission-rules';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).content).toBe('INERT_PRIVATE_PERMISSIONS');
      expect(hostPickFixture.permissions.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), content: '\uFEFFHuman proposal🙂' };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.permissions.read.mock.calls[0][1];
      expect(hostPickFixture.permissions.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-permissions/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/agent-permissions/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/agent-permissions/operations'], ['GET', '/api/v1/agent-permissions/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/permission-rules')).status).toBe(200);
      expect(hostPickFixture.permissions.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations' });
      expect(hostPickFixture.permissions.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.permissions.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.permissions.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.permissions.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.permissions.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.permissions.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });
  describe('provider skill host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/skills/review';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const collection = route.slice(0, -'/review'.length);
      const inventory = await request(port, 'GET', collection);
      expect(inventory.status).toBe(200); expect(JSON.parse(inventory.body).rows).toEqual([{ name: 'review', managed: false }]);
      expect(hostPickFixture.providerSkills.inventory).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      expect(annexServer.resolveAnnexHttpRoute('GET', collection)?.handler.privateRead).toBe(true);
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).content).toBe('INERT_PRIVATE_SKILL');
      expect(hostPickFixture.providerSkills.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent', name: 'review' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), content: '\uFEFFHuman proposal🙂' };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.providerSkills.read.mock.calls[0][1];
      expect(hostPickFixture.providerSkills.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent', name: 'review' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-provider-skills/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/agent-provider-skills/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/agent-provider-skills/operations'], ['GET', '/api/v1/agent-provider-skills/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/skills/review')).status).toBe(200);
      expect(hostPickFixture.providerSkills.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations', name: 'review' });
      expect(hostPickFixture.providerSkills.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.providerSkills.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.providerSkills.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.providerSkills.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.providerSkills.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.providerSkills.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });

  describe('managed setup host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/managed-setup';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).setup.blocks).toEqual(['INERT_PRIVATE_SETUP']);
      expect(hostPickFixture.managedSetup.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), setup: { blocks: [], skills: [], mcps: [] } };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.managedSetup.read.mock.calls[0][1];
      expect(hostPickFixture.managedSetup.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/managed-setup/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-setup/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/managed-setup/operations'], ['GET', '/api/v1/managed-setup/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/managed-setup')).status).toBe(200);
      expect(hostPickFixture.managedSetup.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations' });
      expect(hostPickFixture.managedSetup.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.managedSetup.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.managedSetup.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.managedSetup.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.managedSetup.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.managedSetup.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });

  describe('managed block host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/managed-blocks/parts/block';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).part.content).toBe('INERT_PRIVATE_BLOCK');
      expect(hostPickFixture.managedParts.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent', partId: 'block' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), action: 'update', draft: { name: 'Block', description: '', content: '\uFEFFHuman body🙂' } };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.managedParts.read.mock.calls[0][1];
      expect(hostPickFixture.managedParts.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent', partId: 'block' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/managed-parts/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-parts/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/managed-parts/operations'], ['GET', '/api/v1/managed-parts/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/managed-blocks/parts/operations')).status).toBe(200);
      expect(hostPickFixture.managedParts.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations', partId: 'operations' });
      expect(hostPickFixture.managedParts.operations.status).toHaveBeenCalledTimes(1);
      const creator = '/api/v1/projects/project/agents/agent/managed-blocks/new';
      const empty = await request(port, 'GET', creator); expect(empty.status).toBe(200); expect(JSON.parse(empty.body).part).toBeNull();
      expect(hostPickFixture.managedParts.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'project', agentId: 'agent' });
      expect((await request(port, 'POST', creator + '/reviews', { ...change, action: 'create' })).status).toBe(200);
      expect(hostPickFixture.managedParts.operations.admit.mock.calls.at(-1)![1]).toEqual({ ...change, action: 'create', target: { projectId: 'project', agentId: 'agent' } });

    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(8 * 1024 * 1024) })).status).toBe(413);
      expect(hostPickFixture.managedParts.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.managedParts.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.managedParts.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.managedParts.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.managedParts.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });

  describe('private staged managed skill routes', () => {
    const route = '/api/v1/projects/project/agents/agent/managed-skills/parts/skill', session = '12345678-1234-4000-8000-123456789abc';
    beforeEach(setupHostPickFixture);
    it('keeps every chunk-bearing path private, derives owner/target from the host and separates native submit/status', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      const stage = { revision: 'a'.repeat(64), bytes: 3, digest: 'd'.repeat(64) };
      expect((await request(port, 'POST', route + '/stages', stage)).status).toBe(200);
      const owner = hostPickFixture.managedSkills.read.mock.calls[0][1];
      expect(hostPickFixture.managedSkills.begin).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent', partId: 'skill' }, owner, stage, expect.any(Function));
      expect((await request(port, 'GET', `${route}/stages/${session}/chunks?offset=0`)).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/chunks`, { offset: 0, data: 'YWJj' })).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/seal`, {})).status).toBe(200);
      expect((await request(port, 'GET', `${route}/stages/${session}`)).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/discard`, {})).status).toBe(200);
      const proposal = { revision: stage.revision, action: 'update', stage: { session, digest: stage.digest } };
      expect((await request(port, 'POST', route + '/reviews', proposal)).status).toBe(200);
      expect(hostPickFixture.managedSkills.operations.admit).toHaveBeenCalledWith(owner, { ...proposal, target: { projectId: 'project', agentId: 'agent', partId: 'skill' } }, expect.any(Function));
      for (const [method, path] of [['GET', route], ['POST', route + '/reviews'], ['POST', route + '/stages'], ['GET', `${route}/stages/${session}/chunks?offset=0`], ['POST', `${route}/stages/${session}/chunks`], ['POST', `${route}/stages/${session}/seal`], ['GET', `${route}/stages/${session}`], ['POST', `${route}/stages/${session}/discard`]]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBe(true);
      expect((await request(port, 'POST', '/api/v1/managed-skills/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-skills/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('POST', '/api/v1/managed-skills/operations')?.handler.privateRead).toBeUndefined();
    });
    it('rejects caller paths/identities/nonces, malformed chunks and a body over the staging byte cap before host effects', async () => {
      const { port } = await startAndPair();
      for (const extra of [{ path: '/private/host' }, { target: { agentId: 'other' } }, { owner: 'other' }, { nonce: 'page' }, { readProof: 'page' }]) expect((await request(port, 'POST', route + '/stages', { revision: 'a'.repeat(64), bytes: 3, digest: 'd'.repeat(64), ...extra })).status).toBe(409);
      expect(hostPickFixture.managedSkills.begin).not.toHaveBeenCalled();
      expect((await request(port, 'POST', `${route}/stages/${session}/chunks`, { offset: 0, data: 'x'.repeat(512 * 1024) })).status).toBe(413);
      expect(hostPickFixture.managedSkills.append).not.toHaveBeenCalled();
      expect((await request(port, 'GET', `${route}/stages/${session}/chunks?offset=9007199254740992`)).status).toBe(409);
      expect(hostPickFixture.managedSkills.chunk).not.toHaveBeenCalled(); expect(hostPickFixture.managedSkills.operations.submit).not.toHaveBeenCalled();
    });
    it('withholds a late private chunk after original source retirement at direct publication', async () => {
      const { port } = await startAndPair(); let live = true;
      hostPickFixture.managedSkills.chunk.mockImplementationOnce(() => ({ data: { toJSON() { live = false; return { data: 'PRIVATE_RETIRED_SKILL_CHUNK' }; } }, assertRecoveryCurrent: () => { if (!live) throw new Error('PRIVATE_SOURCE'); } }));
      const response = await request(port, 'GET', `${route}/stages/${session}/chunks?offset=0`);
      expect(response.status).toBe(403); expect(response.body).not.toContain('PRIVATE_RETIRED_SKILL_CHUNK');
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_SOURCE');
    });
  });

  describe('received artifact phone previews', () => {
    beforeEach(setupArtifactPreviewFixture);
    function get(port: number, path = artifactPreviewRoute): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
      return new Promise((resolve, reject) => {
        https.get({ hostname: '127.0.0.1', port, path, ...suiteCredentials(), rejectUnauthorized: false, agent: false }, res => {
          let body = ''; res.on('data', chunk => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
        }).on('error', reject);
      });
    }
    it('advertises bounded ZIP and received previews and reads only an existing private stage, with no-store', async () => {
      const { port } = await startAndPair();
      const caps = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      expect(caps.richContent.zipListing).toEqual({ version: 1, caps: ZIP_LISTING_CAPS });
      expect(caps.receivedArtifacts).toEqual({ version: 1, enabled: true, listPath: '/api/v1/mobile/artifacts', contentPath: '/api/v1/mobile/artifacts/{id}/content', previewStagingMaxBytes: RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes });
      const result = await get(port); expect(result.status).toBe(200); expect(JSON.parse(result.body).text).toBe('PRIVATE');
      expect(result.headers['cache-control']).toBe('no-store');
      expect(humanArtifactFixture.readPreview).toHaveBeenCalledExactlyOnceWith(artifactPreviewId, expect.any(Function), 'phone');
      expect(JSON.parse((await get(port, '/api/v1/mobile/artifacts')).body)).toEqual({ version: 1, artifacts: [] });
      expect(humanArtifactFixture.transfer).not.toHaveBeenCalled();
      expect((await request(port, 'POST', `/api/v1/mobile/artifacts/${artifactPreviewId}/preview`, {})).status).toBe(404);
      expect(annexServer.resolveAnnexHttpRoute('GET', artifactPreviewRoute)?.handler.privateRead).toBe(true);
    });
    it('requires a pinned certificate and refuses caller-selected paths, identities and queries before any stage read', async () => {
      const { port } = await startAndPair(); asUnpaired(); const refused = await get(port);
      expect(refused.status).toBe(403); expect(refused.headers['cache-control']).toBe('no-store');
      for (const query of ['path=/private', 'actor=other', 'id=other', 'offset=0']) expect((await get(port, artifactPreviewRoute + '?' + query)).status).toBe(400);
      expect((await get(port, '/api/v1/mobile/artifacts/not-an-id/content')).status).toBe(400);
      expect(humanArtifactFixture.readPreview).not.toHaveBeenCalled();
    });
    it.each([
      [new ArtifactPreviewNotReadyError(), 409, { error: 'artifact_not_ready' }],
      [new ZipPreviewError('encrypted'), 422, { error: 'zip_preview_unavailable', reason: 'encrypted' }],
      [new ZipPreviewBusyError(), 429, { error: 'preview_busy' }],
      [new HandoffArtifactError('refused'), 404, { error: 'artifact_unavailable' }],
      [new Error('PRIVATE_NATIVE_PATH'), 503, { error: 'content_unavailable' }],
    ])('bounds native refusal details (%s)', async (error, status, body) => {
      const { port } = await startAndPair(); humanArtifactFixture.readPreview.mockRejectedValueOnce(error);
      const result = await get(port); expect(result.status).toBe(status); expect(JSON.parse(result.body)).toEqual(body);
      expect(result.headers['cache-control']).toBe('no-store'); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_NATIVE_PATH');
    });
    it('withholds bytes if the original peer retires during IO', async () => {
      const { port } = await startAndPair();
      humanArtifactFixture.readPreview.mockImplementationOnce(async () => { vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); return { text: 'PRIVATE_RETIRED_CONTENT' }; });
      const result = await get(port); expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_RETIRED_CONTENT');
    });
    it('checks the original source again after serialization and never publishes a retired stage', async () => {
      const { port } = await startAndPair(); let live = true;
      humanArtifactFixture.previewPublicationCurrent.mockImplementationOnce((_id, current) => () => { current(); if (!live) throw new Error('PRIVATE_SOURCE'); });
      humanArtifactFixture.readPreview.mockResolvedValueOnce({ kind: 'text', text: { toJSON() { live = false; return 'PRIVATE_RETIRED_CONTENT'; } } });
      const result = await get(port); expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_RETIRED_CONTENT');
    });
    it('withholds even a bounded refusal if its original offer authority retires during IO', async () => {
      const { port } = await startAndPair(); let live = true;
      humanArtifactFixture.previewPublicationCurrent.mockImplementation((_id, current) => () => { current(); if (!live) throw new Error('PRIVATE_SOURCE'); });
      humanArtifactFixture.readPreview.mockImplementationOnce(async () => { live = false; throw new ArtifactPreviewNotReadyError(); });
      const result = await get(port); expect(result.status).toBe(403); expect(result.body).not.toContain('artifact_not_ready');
    });
    it('base64 encodes whole bounded binary content without serializing native byte arrays', async () => {
      const { port } = await startAndPair(); humanArtifactFixture.readPreview.mockResolvedValueOnce({ kind: 'pdf', name: 'a.pdf', size: 3, data: new Uint8Array([1, 2, 3]), reportedType: 'pdf' });
      const result = JSON.parse((await get(port)).body); expect(result.base64).toBe('AQID'); expect(result).not.toHaveProperty('data');
      humanArtifactFixture.readPreview.mockResolvedValueOnce({ kind: 'pdf', size: 8 * 1024 * 1024 + 1, data: new Uint8Array(8 * 1024 * 1024 + 1) });
      expect(JSON.parse((await get(port)).body)).toEqual({ kind: 'pdf', size: 8 * 1024 * 1024 + 1, tooLarge: true });
    });
  });

  describe('private staged managed MCP routes', () => {
    const route = '/api/v1/projects/project/agents/agent/managed-mcps/parts/mcp', session = '12345678-1234-4000-8000-123456789abc';
    beforeEach(setupHostPickFixture);
    it('keeps every chunk-bearing path private, derives owner/target from the host and separates native submit/status', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      const stage = { revision: 'a'.repeat(64), bytes: 3, digest: 'd'.repeat(64) };
      expect((await request(port, 'POST', route + '/stages', stage)).status).toBe(200);
      const owner = hostPickFixture.managedMcps.read.mock.calls[0][1];
      expect(hostPickFixture.managedMcps.begin).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent', partId: 'mcp' }, owner, stage, expect.any(Function));
      expect((await request(port, 'GET', `${route}/stages/${session}/chunks?offset=0`)).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/chunks`, { offset: 0, data: 'YWJj' })).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/seal`, {})).status).toBe(200);
      expect((await request(port, 'GET', `${route}/stages/${session}`)).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/discard`, {})).status).toBe(200);
      const proposal = { revision: stage.revision, action: 'update', stage: { session, digest: stage.digest } };
      expect((await request(port, 'POST', route + '/reviews', proposal)).status).toBe(200);
      expect(hostPickFixture.managedMcps.operations.admit).toHaveBeenCalledWith(owner, { ...proposal, target: { projectId: 'project', agentId: 'agent', partId: 'mcp' } }, expect.any(Function));
      for (const [method, path] of [['GET', route], ['POST', route + '/reviews'], ['POST', route + '/stages'], ['GET', `${route}/stages/${session}/chunks?offset=0`], ['POST', `${route}/stages/${session}/chunks`], ['POST', `${route}/stages/${session}/seal`], ['GET', `${route}/stages/${session}`], ['POST', `${route}/stages/${session}/discard`]]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBe(true);
      expect((await request(port, 'POST', '/api/v1/managed-mcps/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-mcps/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('POST', '/api/v1/managed-mcps/operations')?.handler.privateRead).toBeUndefined();
    });
    it('rejects caller paths/identities/nonces, malformed chunks and a body over the staging byte cap before host effects', async () => {
      const { port } = await startAndPair();
      for (const extra of [{ path: '/private/host' }, { target: { agentId: 'other' } }, { owner: 'other' }, { nonce: 'page' }, { readProof: 'page' }]) expect((await request(port, 'POST', route + '/stages', { revision: 'a'.repeat(64), bytes: 3, digest: 'd'.repeat(64), ...extra })).status).toBe(409);
      expect(hostPickFixture.managedMcps.begin).not.toHaveBeenCalled();
      expect((await request(port, 'POST', `${route}/stages/${session}/chunks`, { offset: 0, data: 'x'.repeat(512 * 1024) })).status).toBe(429);
      expect(hostPickFixture.managedMcps.append).not.toHaveBeenCalled();
      expect((await request(port, 'GET', `${route}/stages/${session}/chunks?offset=9007199254740992`)).status).toBe(409);
      expect(hostPickFixture.managedMcps.chunk).not.toHaveBeenCalled(); expect(hostPickFixture.managedMcps.operations.submit).not.toHaveBeenCalled();
    });
    it('withholds a late private chunk after original source retirement at direct publication', async () => {
      const { port } = await startAndPair(); let live = true;
      hostPickFixture.managedMcps.chunk.mockImplementationOnce(() => ({ data: { toJSON() { live = false; return { data: 'PRIVATE_RETIRED_MCP_CHUNK' }; } }, assertRecoveryCurrent: () => { if (!live) throw new Error('PRIVATE_SOURCE'); } }));
      const response = await request(port, 'GET', `${route}/stages/${session}/chunks?offset=0`);
      expect(response.status).toBe(403); expect(response.body).not.toContain('PRIVATE_RETIRED_MCP_CHUNK');
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_SOURCE');
    });
  });

  describe('managed template host operation routes and direct publication', () => {
    const route = '/api/v1/app/managed-templates/templates/template';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).template.name).toBe('INERT_PRIVATE_TEMPLATE');
      expect(hostPickFixture.managedTemplates.read).toHaveBeenCalledWith({ templateId: 'template' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), action: 'save', draft: { name: 'Human template', description: '\uFEFFHuman body🙂', setup: { blocks: [], skills: [], mcps: [] }, settings: { model: 'Literal model' } } };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.managedTemplates.read.mock.calls[0][1];
      expect(hostPickFixture.managedTemplates.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { templateId: 'template' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/managed-templates/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-templates/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/managed-templates/operations'], ['GET', '/api/v1/managed-templates/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/app/managed-templates/templates/operations')).status).toBe(200);
      expect(hostPickFixture.managedTemplates.read.mock.calls.at(-1)![0]).toEqual({ templateId: 'operations' });
      expect(hostPickFixture.managedTemplates.operations.status).toHaveBeenCalledTimes(1);
      expect(annexServer.resolveAnnexHttpRoute('GET', '/api/v1/projects/project/agents/agent/managed-templates')).toBeUndefined();
      const creator = '/api/v1/app/managed-templates/new';
      const empty = await request(port, 'GET', creator); expect(empty.status).toBe(200); expect(JSON.parse(empty.body).template).toBeNull();
      expect(hostPickFixture.managedTemplates.read.mock.calls.at(-1)![0]).toEqual({});
      expect((await request(port, 'POST', creator + '/reviews', { ...change, action: 'create' })).status).toBe(200);
      expect(hostPickFixture.managedTemplates.operations.admit.mock.calls.at(-1)![1]).toEqual({ ...change, action: 'create', target: {} });

    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(8 * 1024 * 1024) })).status).toBe(413);
      expect(hostPickFixture.managedTemplates.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.managedTemplates.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.managedTemplates.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.managedTemplates.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.managedTemplates.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });

  describe('checkpoint review, submit and recovery routes (#4094)', () => {
    const route = '/api/v1/projects/project/agents/agent/checkpoints';
    beforeEach(setupHostPickFixture);
    it('binds read and review to the URL target, submits once and gets the original outcome', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      expect(hostPickFixture.checkpoint.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(Function));
      const review = { revision: 'a'.repeat(64), action: 'revert', force: true };
      expect((await request(port, 'POST', route + '/reviews', review)).status).toBe(200);
      expect(hostPickFixture.checkpoint.operations.admit).toHaveBeenCalledWith(expect.any(String), { ...review, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      const commit = { operation: 'fixture', admission: 'inert' };
      expect((await request(port, 'POST', '/api/v1/checkpoint/operations', commit)).status).toBe(202);
      const [owner, submitted, current] = hostPickFixture.checkpoint.operations.submit.mock.calls[0];
      expect(submitted).toEqual(commit); expect(current()).toBeUndefined();
      expect(JSON.parse((await request(port, 'GET', '/api/v1/checkpoint/operations/fixture')).body)).toMatchObject({ state: 'settled', applied: true });
      expect(hostPickFixture.checkpoint.operations.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function));
      expect(hostPickFixture.checkpoint.operations.submit).toHaveBeenCalledTimes(1);
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect(() => current()).toThrow('checkpoint_authorization_revoked');
    });
    it('rejects caller-selected targets and paths before admission, and preserves safe refusals', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ target: { projectId: 'other', agentId: 'other' } }, { path: '/host/path' }, { actor: 'agent' }]) {
        const response = await request(port, 'POST', route + '/reviews', raw);
        expect(response.status).toBe(400); expect(JSON.parse(response.body)).toEqual({ error: 'checkpoint_invalid' });
      }
      expect(hostPickFixture.checkpoint.operations.admit).not.toHaveBeenCalled();
      const { HostOperationError } = await import('./annex-host-operations');
      hostPickFixture.checkpoint.operations.admit.mockRejectedValueOnce(new HostOperationError('checkpoint_stale'));
      expect(await request(port, 'POST', route + '/reviews', { revision: 'a'.repeat(64), action: 'undo' })).toMatchObject({ status: 409 });
      hostPickFixture.checkpoint.operations.admit.mockRejectedValueOnce(new Error('/private/host/path'));
      const failure = await request(port, 'POST', route + '/reviews', { revision: 'a'.repeat(64), action: 'revert' });
      expect(failure.status).toBe(503); expect(JSON.parse(failure.body)).toEqual({ error: 'checkpoint_unavailable' });
    });
    it('requires paired authentication for every route before checkpoint work', async () => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect((await request(port, 'POST', route + '/reviews', {})).status).toBe(401);
      expect((await request(port, 'POST', '/api/v1/checkpoint/operations', {})).status).toBe(401);
      expect((await request(port, 'GET', '/api/v1/checkpoint/operations/fixture')).status).toBe(401);
      expect(hostPickFixture.checkpoint.read).not.toHaveBeenCalled();
      expect(hostPickFixture.checkpoint.operations.admit).not.toHaveBeenCalled();
      expect(hostPickFixture.checkpoint.operations.submit).not.toHaveBeenCalled();
      expect(hostPickFixture.checkpoint.operations.status).not.toHaveBeenCalled();
    });
  });

  describe('HOST-15 agent icon and folder setting routes', () => {
    const iconRoute = '/api/v1/projects/project/agents/agent/icon';
    beforeEach(setupHostPickFixture);
    it('reads, reviews against the URL target, submits once and recovers by GET with the original pairing', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', iconRoute)).status).toBe(200);
      expect(hostPickFixture.icon.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(Function));
      const review = { revision: 'a'.repeat(64), action: 'set', image: 'data:image/png;base64,AAAA' };
      expect((await request(port, 'POST', iconRoute + '/reviews', review)).status).toBe(200);
      expect(hostPickFixture.icon.operations.admit).toHaveBeenCalledWith(expect.any(String), { ...review, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-icon/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      const owner = hostPickFixture.icon.operations.submit.mock.calls[0][0], fence = hostPickFixture.icon.operations.submit.mock.calls[0][2];
      expect(() => fence()).not.toThrow();
      expect(JSON.parse((await request(port, 'GET', '/api/v1/agent-icon/operations/fixture')).body)).toMatchObject({ state: 'settled', applied: true });
      expect(hostPickFixture.icon.operations.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function));
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); expect(() => fence()).toThrow('agent_icon_authorization_revoked');
      expect(hostPickFixture.icon.operations.submit).toHaveBeenCalledTimes(1);
    });
    it('refuses a review that names its own target, path or actor, before the host sees it', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ target: { projectId: 'other', agentId: 'x' } }, { path: '/private' }, { actor: 'Dispatcher' }]) {
        const response = await request(port, 'POST', iconRoute + '/reviews', raw);
        expect(response.status).toBe(400); expect(JSON.parse(response.body)).toEqual({ error: 'agent_icon_invalid' });
      }
      expect(hostPickFixture.icon.operations.admit).not.toHaveBeenCalled();
    });
    it('maps host refusals to safe coded statuses', async () => {
      const { port } = await startAndPair();
      const { HostOperationError } = await import('./annex-host-operations');
      hostPickFixture.icon.operations.admit.mockRejectedValueOnce(new HostOperationError('agent_icon_too_large'));
      expect(await request(port, 'POST', iconRoute + '/reviews', { revision: 'a'.repeat(64), action: 'remove' })).toMatchObject({ status: 413 });
      hostPickFixture.icon.operations.admit.mockRejectedValueOnce(new Error('/private/path'));
      const unexpected = await request(port, 'POST', iconRoute + '/reviews', { revision: 'a'.repeat(64), action: 'remove' });
      expect(unexpected.status).toBe(503); expect(unexpected.body).not.toContain('private');
    });
    it('serves the folder catalog and the same review, submit and GET-only flow', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', '/api/v1/folder-settings')).status).toBe(200);
      const change = { target: { kind: 'plugin.directory', pluginId: 'dirs', scope: 'app', key: 'dir' }, revision: 'a'.repeat(64), expected: '', value: '/host/path' };
      expect((await request(port, 'POST', '/api/v1/folder-settings/reviews', change)).status).toBe(200);
      expect(hostPickFixture.folder.operations.admit).toHaveBeenCalledWith(expect.any(String), change, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/folder-settings/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/folder-settings/operations/fixture')).status).toBe(200);
      expect((await request(port, 'POST', '/api/v1/folder-settings/reviews', { ...change, cwd: '/x' })).status).toBe(400);
      expect(hostPickFixture.folder.operations.submit).toHaveBeenCalledTimes(1);
    });
    it('requires a paired controller', async () => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'POST', '/api/v1/folder-settings/operations', {})).status).toBe(401);
    });
  });

  describe('selected-host helper settings routes (#4000)', () => {
    beforeEach(() => {
      helperSettingsHostFixture.read.mockResolvedValue({ defaultTemplate: 'host-template', templateChoice: false, globalHelperCap: 6, templates: [{ id: 'host-template', name: 'Host template' }] });
      helperSettingsHostFixture.admission.mockReturnValue({ operation: 'host-operation', admission: 'inert-host-admission' });
      helperSettingsHostFixture.submit.mockImplementation(async (_owner, raw, current) => { current(); return { operation: raw.operation, state: 'completed' }; });
      helperSettingsHostFixture.status.mockReturnValue({ operation: 'host-operation', state: 'completed' });
    });
    it.each(['desktop', 'phone'] as const)('uses current %s human pairing and fixed host audit surface without caller actor', async kind => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind });
      expect((await request(port, 'GET', '/api/v1/helper-settings')).status).toBe(200);
      expect(JSON.parse((await request(port, 'GET', '/api/v1/helper-settings/admission')).body)).toEqual({ operation: 'host-operation', admission: 'inert-host-admission' });
      expect(helperSettingsHostFixture.submit).not.toHaveBeenCalled();
      let origin: ReturnType<typeof currentSettingsOrigin> | undefined;
      helperSettingsHostFixture.submit.mockImplementation(async (_owner, raw, current) => { current(); await Promise.resolve(); origin = currentSettingsOrigin(); return { operation: raw.operation, state: 'completed' }; });
      const intent = { operation: 'host-operation', admission: 'inert-host-admission', change: { key: 'globalHelperCap', expected: 6, value: 7 } };
      expect((await request(port, 'POST', '/api/v1/helper-settings/operations', intent)).status).toBe(200);
      expect(origin).toEqual({ surface: kind === 'desktop' ? 'annex_desktop' : 'mobile' });
      const owner = helperSettingsHostFixture.submit.mock.calls[0][0];
      expect((await request(port, 'GET', '/api/v1/helper-settings/operations/host-operation')).status).toBe(200);
      expect(helperSettingsHostFixture.status).toHaveBeenCalledWith(owner, 'host-operation', expect.any(Function));
    });
    it('rejects original pairing retirement before a queued mocked helper write', async () => {
      const { port } = await startAndPair(); let release!: () => void; const effect = vi.fn();
      helperSettingsHostFixture.submit.mockImplementation(async (_owner, _raw, current) => { await new Promise<void>(resolve => { release = resolve; }); current(); effect(); return { state: 'completed' }; });
      const pending = request(port, 'POST', '/api/v1/helper-settings/operations', { operation: 'fixture', change: {} });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'replacement-pair' }); release();
      const response = await pending; expect(response.status).toBe(403); expect(response.body).toContain('helper_settings_authorization_revoked'); expect(effect).not.toHaveBeenCalled();
    });
  });

  describe('host operation route selection (#4104)', () => {
    type Kind = typeof hostPickFixture.icon;
    const kinds: Array<{ name: string; fixture: () => Kind; view: string; review: string; reviewBody: Record<string, unknown>; submit: string; status: string }> = [
      { name: 'agent icon', fixture: () => hostPickFixture.icon, view: '/api/v1/projects/p/agents/a/icon', review: '/api/v1/projects/p/agents/a/icon/reviews', reviewBody: { revision: 'a'.repeat(64), action: 'remove' }, submit: '/api/v1/agent-icon/operations', status: '/api/v1/agent-icon/operations/fixture' },
      { name: 'checkpoint', fixture: () => hostPickFixture.checkpoint, view: '/api/v1/projects/p/agents/a/checkpoints', review: '/api/v1/projects/p/agents/a/checkpoints/reviews', reviewBody: { revision: 'a'.repeat(64), action: 'undo' }, submit: '/api/v1/checkpoint/operations', status: '/api/v1/checkpoint/operations/fixture' },
      { name: 'folder settings', fixture: () => hostPickFixture.folder, view: '/api/v1/folder-settings', review: '/api/v1/folder-settings/reviews', reviewBody: { revision: 'a'.repeat(64), expected: '', value: '' }, submit: '/api/v1/folder-settings/operations', status: '/api/v1/folder-settings/operations/fixture' },
    ];
    beforeEach(setupHostPickFixture);
    it.each(kinds)('$name: view, review, submit and status each reach their own step, and no other', async ({ fixture, view, review, reviewBody, submit, status }) => {
      const { port } = await startAndPair(); const f = fixture();
      const calls = () => [f.read, f.operations.admit, f.operations.submit, f.operations.status].map(m => m.mock.calls.length);
      expect((await request(port, 'GET', view)).status).toBe(200); expect(calls()).toEqual([1, 0, 0, 0]);
      // The owner is offered to a kind's read, and these kinds ignore it: what they pass to the host is unchanged.
      expect(f.read.mock.calls[0].some((argument: unknown) => typeof argument === 'string')).toBe(false);
      expect((await request(port, 'POST', review, reviewBody)).status).toBe(200); expect(calls()).toEqual([1, 1, 0, 0]);
      expect((await request(port, 'POST', submit, { operation: 'fixture', admission: 'inert' })).status).toBe(202); expect(calls()).toEqual([1, 1, 1, 0]);
      expect((await request(port, 'GET', status)).status).toBe(200); expect(calls()).toEqual([1, 1, 1, 1]);
    }, 20_000); // Starts the real loopback TLS listener, then makes four TLS requests.
    it('routes a project or agent named "operations" as a view or review, not as a status lookup or a submit', async () => {
      const { port } = await startAndPair();
      for (const [kind, noun] of [[hostPickFixture.checkpoint, 'checkpoints'], [hostPickFixture.icon, 'icon']] as const) {
        expect((await request(port, 'GET', `/api/v1/projects/operations/agents/operations/${noun}`)).status).toBe(200);
        expect(kind.read).toHaveBeenCalledWith({ projectId: 'operations', agentId: 'operations' }, expect.any(Function));
        expect((await request(port, 'POST', `/api/v1/projects/operations/agents/operations/${noun}/reviews`, { revision: 'a'.repeat(64), action: noun === 'icon' ? 'remove' : 'undo' })).status).toBe(200);
        expect(kind.operations.admit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ target: { projectId: 'operations', agentId: 'operations' } }), expect.any(Function));
        expect(kind.operations.status).not.toHaveBeenCalled(); expect(kind.operations.submit).not.toHaveBeenCalled();
      }
    }, 20_000); // Starts the real loopback TLS listener, then makes four TLS requests.
    it('answers an unregistered action or method of a kind with 404, and reaches no host step', async () => {
      const { port } = await startAndPair();
      for (const [method, url] of [['POST', '/api/v1/checkpoint/reviews'], ['GET', '/api/v1/checkpoint/operations'], ['GET', '/api/v1/agent-icon/reviews'],
        ['POST', '/api/v1/folder-settings/operations/fixture'], ['POST', '/api/v1/projects/p/agents/a/checkpoints/operations']] as const) {
        expect((await request(port, method, url, method === 'POST' ? {} : undefined)).status, `${method} ${url}`).toBe(404);
      }
      for (const f of [hostPickFixture.icon, hostPickFixture.folder, hostPickFixture.checkpoint]) {
        expect(f.read).not.toHaveBeenCalled(); expect(f.operations.admit).not.toHaveBeenCalled(); expect(f.operations.submit).not.toHaveBeenCalled(); expect(f.operations.status).not.toHaveBeenCalled();
      }
    }, 20_000); // Starts the real loopback TLS listener, then makes five TLS requests.
  });

  describe('human retained-patch review/status routes (#4003)', () => {
    const path = '/api/v1/delete-with-patch/reviews', headers = { 'x-clubhouse-approval-features': 'delete-review-mode' };
    beforeEach(() => {
      deletePatchCommandFixture.enabled = true;
      const agreed = annexControl.peerAgreedFeature;
      vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((fp, feature) => (feature as string) === 'delete-save-patch' ? true : agreed(fp, feature));
    });
    async function body() {
      const { deletePatchPreviewFixture } = await import('../../shared/__test-utils__/delete-patch-fixture');
      const preview = deletePatchPreviewFixture(); preview.epoch = JSON.parse((await request(annexServer.getStatus().port, 'GET', '/api/v1/mobile/capabilities')).body).epoch;
      return preview;
    }
    it('does not advertise or accept mutation support merely because read/prepare routes exist', async () => {
      deletePatchCommandFixture.enabled = false;
      const { port } = await startAndPair(), capabilities = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      expect(capabilities.commands).not.toContain('agent.deleteWithPatch'); expect(capabilities.deleteSavePatch).toBeUndefined();
      const result = await request(port, 'POST', '/api/v1/mobile/commands?receiptVersion=1', { version: 1, type: 'agent.deleteWithPatch', commandId: 'unreleased', epoch: capabilities.epoch,
        ...((await body()).selection), reviewId: 'host-issued-review', reviewedDigest: 'a'.repeat(64) }, headers);
      expect(result.status).toBe(400); expect(JSON.parse(result.body).error.code).toBe('invalid_command'); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.status).not.toHaveBeenCalled();
    });
    it.each(['release', 'agreement'] as const)('refuses a spoofed viewer header before body, files, Git or scratch admission when %s is absent', async gate => {
      const { port } = await startAndPair();
      if (gate === 'release') deletePatchCommandFixture.enabled = false;
      else vi.mocked(annexControl.peerAgreedFeature).mockReturnValue(false);
      const attachments = await import('./mobile-attachments'), commands = await import('./delete-patch-command-host');
      const readBody = vi.spyOn(attachments, 'readCappedBody');
      vi.mocked(commands.hostDeletePatchCommands).mockClear(); vi.mocked(fsp.mkdir).mockClear(); vi.mocked(fsp.writeFile).mockClear();
      const raw = await new Promise<string>((resolve, reject) => {
        let data = ''; const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          // Deliberately never send the body. The pre-body refusal must still arrive.
          socket.write([`POST ${path} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close', 'Content-Type: application/json', 'x-clubhouse-approval-features: delete-review-mode,delete-save-patch', 'Content-Length: 4096', '', ''].join('\r\n'));
        }); socket.on('data', chunk => { data += chunk; }); socket.on('error', reject); socket.on('close', () => resolve(data));
      });
      expect(raw).toContain('409'); expect(raw).toContain('delete_patch_executor_unavailable'); expect(readBody).not.toHaveBeenCalled();
      // No service construction means no plan/Git reads, files, or scratch reservations can be reached.
      expect(commands.hostDeletePatchCommands).not.toHaveBeenCalled(); expect(fsp.mkdir).not.toHaveBeenCalled(); expect(fsp.writeFile).not.toHaveBeenCalled();
      expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.status).not.toHaveBeenCalled();
    });
    it.each(['desktop', 'phone'] as const)('returns the host-built %s review under the original effective pairing without submitting a command', async kind => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind }); const preview = await body();
      deletePatchCommandFixture.prepare.mockImplementationOnce(async caller => { caller.current(); return preview; });
      const result = await request(port, 'POST', path, { epoch: preview.epoch, commandId: preview.commandId, selection: preview.selection }, headers);
      expect(result.status, result.body).toBe(200); expect(JSON.parse(result.body)).toEqual(preview); expect(deletePatchCommandFixture.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ owner: { host: expect.any(String), requester: TEST_CONTROLLER.fingerprint, pairing: expect.any(String) } }), preview.selection, preview.commandId); expect(deletePatchCommandFixture.status).not.toHaveBeenCalled();
    });
    it.each([null, 1, [], 'primitive'])('returns structured 400 for %j without host work', async invalid => {
      const { port } = await startAndPair(), result = await request(port, 'POST', path, invalid, headers); expect(result.status).toBe(400); expect(JSON.parse(result.body)).toEqual({ error: 'invalid_delete_patch_request' }); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled();
    });
    it('requires the viewer contract and pinned human before reading/preparing', async () => {
      const { port } = await startAndPair(); expect((await request(port, 'POST', path, {})).status).toBe(409); asUnpaired(); expect((await request(port, 'POST', path, {}, headers)).status).toBe(401); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled();
    });
    it('retains the original pairing through the host await and never returns a private review to its replacement', async () => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation'); const original = freshSavedPairing({ ...TEST_CONTROLLER }); vi.mocked(annexPeers.getPeer).mockReturnValue(original);
      const { port } = await startAndPair(), preview = await body(); let release!: () => void;
      deletePatchCommandFixture.prepare.mockImplementationOnce(async caller => { await new Promise<void>(done => { release = done; }); caller.current(); return preview; });
      const pending = request(port, 'POST', path, { epoch: preview.epoch, commandId: preview.commandId, selection: preview.selection }, headers); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...original })); release(); const result = await pending; expect(result.status).toBe(403); expect(result.body).not.toContain('/host/worktree');
    });
    it('keeps status read-only after target removal and refuses a stale host epoch without service lookup', async () => {
      const { port } = await startAndPair(), preview = await body(); deletePatchCommandFixture.status.mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
      const result = await request(port, 'GET', `/api/v1/delete-with-patch/operations/${preview.epoch}/${preview.commandId}`); expect(result.status).toBe(200); expect(JSON.parse(result.body).state).toBe('unknown');
      expect((await request(port, 'GET', '/api/v1/delete-with-patch/operations/old-host/intent')).status).toBe(409); expect(deletePatchCommandFixture.status).toHaveBeenCalledOnce(); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled();
    });
    it.each(['review', 'status'] as const)('guards final reverse %s publication without retaining/bulking its body', async kind => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation');
      const peer = freshSavedPairing({ ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const }); vi.mocked(annexPeers.getPeer).mockReturnValue(peer); await startAndPair();
      const preview = await body(), method = kind === 'review' ? 'POST' : 'GET', route = kind === 'review' ? path : `/api/v1/delete-with-patch/operations/${preview.epoch}/${preview.commandId}`;
      deletePatchCommandFixture.prepare.mockResolvedValue(preview); deletePatchCommandFixture.status.mockResolvedValue({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
      const frames: Array<{ id?: string; type?: string; status?: number; code?: string; body?: string }> = [];
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send(data: string, done?: () => void) { frames.push(JSON.parse(data)); if (done) queueMicrotask(done); }, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexControl._attachForTesting(ws as never, peer.fingerprint, peer.tlsCertificateFingerprint!, 'out'); annexControl._sendHelloForTesting(peer.fingerprint);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'bulk'] })), false);
      const input = { method, path: route, ...(kind === 'review' && { headers, body: JSON.stringify({ epoch: preview.epoch, commandId: preview.commandId, selection: preview.selection }) }) };
      const ask = async (id: string) => { ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id, ...input })), false); await vi.waitFor(() => expect(frames.filter(frame => frame.id === id)).toHaveLength(1)); return frames.find(frame => frame.id === id)!; };
      try {
        expect((await ask('original-patch-' + kind)).status).toBe(200);
        let retire = true; Object.defineProperty(ws, 'bufferedAmount', { get() { if (retire) { retire = false; vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...peer })); } return 0; } });
        const retiredId = 'retired-patch-' + kind; expect(await ask(retiredId)).toMatchObject({ type: 'error', code: 'authorization_revoked' });
        expect(frames.filter(frame => frame.id === retiredId && frame.type === 'response')).toEqual([]); expect(frames.some(frame => frame.type === 'bulk')).toBe(false);
        expect(annexControl._activeRunsForTesting(peer.fingerprint, peer.tlsCertificateFingerprint!)).toBe(0);
        // F keeps a POST not_retained marker for dedupe, but neither a body nor its publication witness. GET has no seen entry.
        expect(await annexControl._seenShapeForTesting({ fingerprint: peer.fingerprint, pin: peer.tlsCertificateFingerprint! }, input, retiredId)).toEqual(kind === 'review' ? ['kind'] : null);
      } finally { ws.readyState = 3; ws.emit('close', 1000, Buffer.from('inert fixture cleanup')); }
    });
  });

  describe('selected-host human Actions routes (#4000)', () => {
    beforeEach(() => {
      actionsHostFixture.catalog.mockResolvedValue({ actions: [], usage: [], context: { projects: [], agents: [], devices: [], groupProjects: [], orchestrators: [] } });
      actionsHostFixture.history.mockReturnValue([]);
      actionsHostFixture.admission.mockReturnValue({ operation: 'fixture-operation', admission: 'inert-host-admission' });
      actionsHostFixture.submit.mockImplementation(async (_owner, raw, current) => { current(); return { operation: raw.operation, state: 'completed', runId: 'mock-run' }; });
      actionsHostFixture.status.mockReturnValue({ operation: 'fixture-operation', state: 'completed', runId: 'mock-run' });
    });
    it('issues admission over no-store GET without submitting any Action', async () => {
      const { port } = await startAndPair();
      const cache = await new Promise<string | undefined>((resolve, reject) => {
        const req = https.get({ hostname: '127.0.0.1', port, path: '/api/v1/actions/admission', ...suiteCredentials(), rejectUnauthorized: false, agent: false }, res => {
          res.resume(); res.on('end', () => resolve(res.headers['cache-control']));
        });
        req.on('error', reject);
      });
      expect(cache).toBe('no-store'); expect(actionsHostFixture.admission).toHaveBeenCalledTimes(1); expect(actionsHostFixture.submit).not.toHaveBeenCalled();
    });
    it.each(['desktop', 'phone'] as const)('uses existing pinned human authority for %s catalog/history/change/status', async kind => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind });
      expect((await request(port, 'GET', '/api/v1/actions/catalog')).status).toBe(200);
      expect(JSON.parse((await request(port, 'GET', '/api/v1/actions/admission')).body)).toEqual({ operation: 'fixture-operation', admission: 'inert-host-admission' });
      expect(actionsHostFixture.submit).not.toHaveBeenCalled();
      expect((await request(port, 'GET', '/api/v1/actions/history/action%2Fid')).status).toBe(200);
      expect(actionsHostFixture.history).toHaveBeenCalledWith('action/id', expect.any(Function));
      const change = { operation: 'fixture-operation', admission: 'inert-host-admission', change: { type: 'run', id: 'host-action', expected: 'a'.repeat(64) } };
      expect(JSON.parse((await request(port, 'POST', '/api/v1/actions/operations', change)).body)).toMatchObject({ state: 'completed', runId: 'mock-run' });
      const owner = actionsHostFixture.submit.mock.calls[0][0];
      expect(owner).toContain(TEST_CONTROLLER.fingerprint);
      expect((await request(port, 'GET', '/api/v1/actions/operations/fixture-operation')).status).toBe(200);
      expect(actionsHostFixture.status).toHaveBeenCalledWith(owner, 'fixture-operation', expect.any(Function));
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'POST', '/api/v1/actions/operations', change)).status).toBe(401);
      expect(actionsHostFixture.submit).toHaveBeenCalledTimes(1);
    });
    it('refuses original pairing replacement after an awaited host lock before its mocked effect', async () => {
      const { port } = await startAndPair();
      let release!: () => void; const effect = vi.fn();
      actionsHostFixture.submit.mockImplementation(async (_owner, _raw, current) => {
        await new Promise<void>(resolve => { release = resolve; }); current(); effect(); return { state: 'completed' };
      });
      const pending = request(port, 'POST', '/api/v1/actions/operations', { operation: 'fixture', change: {} });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'replacement-pairing' }); release();
      const response = await pending;
      expect(response.status).toBe(403); expect(JSON.parse(response.body)).toEqual({ error: 'action_authorization_revoked' }); expect(effect).not.toHaveBeenCalled();
    });
  });
});
