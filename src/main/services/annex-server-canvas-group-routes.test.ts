/**
 * Annex server canvas and group project routes: canvas mutations over the control
 * socket, the deprecated group messaging endpoints and the bulletin digest.
 * Split from annex-server.test.ts (#4519), whose mocks it shares.
 *
 * The shared fixture's listDurable answers synchronously, unlike the app's: its
 * cached lookups call .find and .some on the answer.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { mockBroadcastToAllWindows, suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { app } from 'electron';
import { EventEmitter } from 'events';
import fs from 'fs';
import { IPC } from '../../shared/ipc-channels';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as projectStore from './project-store';
import * as agentConfigModule from './agent-config';
import * as permissionQueue from './annex-permission-queue';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as pluginStorage from './plugin-storage';
import { appLog } from './log-service';
import { TEST_CONTROLLER, authHeaders, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

const { suiteCredentials, request, startAndPair } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});
suiteTls.credentials = suiteCredentials;

/** The shared fixture's synchronous listDurable answer for a project with no agents. */
const noDurableAgents = [] as unknown as ReturnType<typeof agentConfigModule.listDurable>;

describe('annex-server', () => {
  // The app always has userData. The electron mock's folder is never created: in
  // annex-server.test.ts, these cases ran after ones that made it.
  beforeAll(() => { fs.mkdirSync(app.getPath('userData'), { recursive: true }); });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  describe('canvas mutation over the control socket', () => {
    const canvasP = { id: 'c1', name: 'Old', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null };
    const renameCanvas = { type: 'canvas:mutation', payload: { projectId: 'p', canvasId: 'c1', mutation: { type: 'renameCanvas', canvasId: 'c1', name: 'Renamed' } } };
    const rendererSyncs = () => mockBroadcastToAllWindows.mock.calls.filter(([channel]) => channel === IPC.WINDOW.REQUEST_CANVAS_MUTATION);
    const framesOf = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map(([data]) => JSON.parse(String(data)) as { type: string; payload?: any });

    beforeEach(async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(noDurableAgents);
      // A snapshot build reads these, and the suite's mock reset leaves them returning nothing.
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
    });

    /** A paired controller, registered to receive broadcasts. Its connection-time snapshot is returned and its frames cleared. */
    async function connectController() {
      await startAndPair();
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
      annexServer._testing.wsAuthTypes.set(ws as any, 'mtls');
      annexServer._testing.registerPeerSocket(ws as any, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      // A failed first build would hold this socket's frames back and block later snapshots.
      const connectSnapshot = framesOf(ws)[0];
      expect(connectSnapshot.type).toBe('snapshot');
      ws.send.mockClear();
      annexServer._testing.wss!.clients.add(ws as never);
      return Object.assign(ws, { connectSnapshot });
    }

    /**
     * Plugin storage as a map, so a written canvas is what the next read, and so the next snapshot, sees.
     * Reads and writes copy, so the handler changing what it read in place does not change storage: only a write does.
     */
    function canvasStorage() {
      const stored = new Map<string, unknown>([['canvas-instances', [structuredClone(canvasP)]], ['canvas-active-id', 'c1']]);
      vi.mocked(pluginStorage.readKey).mockImplementation((async (req: { scope: string; key: string }) => (
        req.scope === 'project-local' && stored.has(req.key) ? structuredClone(stored.get(req.key)) : null
      )) as never);
      vi.mocked(pluginStorage.writeKey).mockImplementation((async (req: { key: string; value: unknown }) => { stored.set(req.key, structuredClone(req.value)); }) as never);
      return stored;
    }

    it.each([
      ['an error', new Error('storage offline'), 'storage offline'],
      ['something that is not an error', 'offline', 'canvas_mutation_failed'],
    ])('a mutation that fails on %s is reported back to the sender and logged, and nothing is written or synced', async (_name, failure, message) => {
      const ws = await connectController();
      try {
        vi.mocked(pluginStorage.readKey).mockRejectedValue(failure as never);
        vi.mocked(pluginStorage.writeKey).mockResolvedValue(undefined);
        vi.mocked(appLog).mockClear();
        mockBroadcastToAllWindows.mockClear();

        ws.emit('message', JSON.stringify(renameCanvas));
        await vi.waitFor(() => expect(framesOf(ws).some((frame) => frame.type === 'canvas:mutation:error')).toBe(true));

        // The sender is told which mutation failed, rather than the failure being swallowed.
        expect(framesOf(ws)).toEqual([
          { type: 'canvas:mutation:error', payload: { projectId: 'p', canvasId: 'c1', mutationType: 'renameCanvas', message } },
        ]);
        expect(vi.mocked(appLog).mock.calls.filter(([, , logged]) => logged === 'Canvas mutation failed server-side')).toEqual([
          ['core:annex', 'error', 'Canvas mutation failed server-side', { meta: { projectId: 'p', canvasId: 'c1', mutationType: 'renameCanvas', error: message } }],
        ]);
        // The failed mutation neither changed storage nor reached the renderer.
        expect(pluginStorage.writeKey).not.toHaveBeenCalled();
        expect(rendererSyncs()).toEqual([]);
      } finally { annexServer._testing.wss!.clients.delete(ws as never); }
    });

    it('a successful mutation is written, synced to the renderer, and followed by a fresh snapshot that shows it', async () => {
      const stored = canvasStorage();
      const ws = await connectController();
      try {
        // What the controller was sent when it connected, before the mutation.
        expect(ws.connectSnapshot.payload.canvasState.p.canvases.map((canvas: { name: string }) => canvas.name)).toEqual(['Old']);
        expect(stored.get('canvas-instances')).toEqual([canvasP]);
        vi.mocked(appLog).mockClear();
        mockBroadcastToAllWindows.mockClear();

        ws.emit('message', JSON.stringify(renameCanvas));
        await vi.waitFor(() => expect(framesOf(ws).some((frame) => frame.type === 'snapshot')).toBe(true));

        expect(stored.get('canvas-instances')).toEqual([{ ...canvasP, name: 'Renamed' }]);
        expect(rendererSyncs()).toEqual([[IPC.WINDOW.REQUEST_CANVAS_MUTATION, 'c1', 'project', renameCanvas.payload.mutation, 'p']]);
        const frames = framesOf(ws);
        // The controller is sent the new canvas, and then a snapshot read after the write.
        expect(frames.find((frame) => frame.type === 'canvas:state')?.payload).toMatchObject({
          projectId: 'p',
          state: { canvasId: 'c1', name: 'Renamed', activeCanvasId: 'c1', allCanvasTabs: [{ id: 'c1', name: 'Renamed' }] },
        });
        const snapshot = frames.find((frame) => frame.type === 'snapshot')!;
        expect(snapshot.payload.canvasState.p).toMatchObject({ activeCanvasId: 'c1', canvases: [{ id: 'c1', name: 'Renamed' }] });
        // Nothing failed on the way.
        expect(frames.filter((frame) => frame.type === 'canvas:mutation:error')).toEqual([]);
        expect(vi.mocked(appLog).mock.calls.filter(([, , logged]) => logged === 'Canvas mutation failed server-side')).toEqual([]);
      } finally { annexServer._testing.wss!.clients.delete(ws as never); }
    });

    describe('selectView and updateView', () => {
      const view = (id: string, extra: Record<string, unknown> = {}) => ({
        id, type: 'agent', position: { x: 0, y: 0 }, size: { width: 480, height: 480 }, title: id, displayName: id, zIndex: 0, metadata: {}, ...extra,
      });
      /** Stores a canvas of views `v1` and `v2` with `v1` selected, connects a controller, sends it one mutation, and returns what came of it. */
      async function mutate(mutation: Record<string, unknown>) {
        const stored = canvasStorage();
        stored.set('canvas-instances', [{ ...canvasP, views: [view('v1'), view('v2')], selectedViewId: 'v1' }]);
        const ws = await connectController();
        try {
          mockBroadcastToAllWindows.mockClear();
          ws.emit('message', JSON.stringify({ type: 'canvas:mutation', payload: { projectId: 'p', canvasId: 'c1', mutation } }));
          await vi.waitFor(() => expect(framesOf(ws).some((frame) => frame.type === 'snapshot')).toBe(true));
          const [canvas] = stored.get('canvas-instances') as Array<{ views: unknown[]; selectedViewId: unknown }>;
          return { frames: framesOf(ws), canvas, connectSnapshot: ws.connectSnapshot };
        } finally { annexServer._testing.wss!.clients.delete(ws as never); }
      }

      it('selecting a view is stored, synced to the renderer, and sent to the controller in its canvas state and refreshed snapshot', async () => {
        const mutation = { type: 'selectView', viewId: 'v2' };
        const { frames, canvas, connectSnapshot } = await mutate(mutation);

        expect(connectSnapshot.payload.canvasState.p.canvases[0].selectedViewId).toBe('v1');
        expect(canvas.selectedViewId).toBe('v2');
        expect(rendererSyncs()).toEqual([[IPC.WINDOW.REQUEST_CANVAS_MUTATION, 'c1', 'project', mutation, 'p']]);
        expect(frames.find((frame) => frame.type === 'canvas:state')?.payload).toMatchObject({ projectId: 'p', state: { canvasId: 'c1', selectedViewId: 'v2' } });
        expect(frames.find((frame) => frame.type === 'snapshot')!.payload.canvasState.p.canvases[0].selectedViewId).toBe('v2');
      });

      it('updating a view stores the original agent and project ids for namespaced ones, top-level and in metadata', async () => {
        const remote = (id: string) => `remote||sat-1||${id}`;
        const { frames, canvas } = await mutate({
          type: 'updateView',
          viewId: 'v2',
          updates: {
            agentId: remote('a9'),
            projectId: remote('p9'),
            metadata: { agentId: remote('a9'), projectId: remote('p9'), note: 'kept' },
          },
        });

        const views = [view('v1'), view('v2', { agentId: 'a9', projectId: 'p9', metadata: { agentId: 'a9', projectId: 'p9', note: 'kept' } })];
        expect(canvas.views).toEqual(views);
        expect(frames.find((frame) => frame.type === 'canvas:state')?.payload.state.views).toEqual(views);
      });

      it('updating a view keeps ordinary ids, and anything that is not a three-part remote id, as sent', async () => {
        const updates = {
          agentId: 'agent-1',
          projectId: 'local||sat-1||proj-1',
          title: 'remote||sat-1||not-an-id',
          metadata: { agentId: 'remote||only-two', projectId: 'remote||a||b||c', other: 'remote||sat-1||x', count: 3 },
        };
        const { canvas } = await mutate({ type: 'updateView', viewId: 'v1', updates });

        expect(canvas.views).toEqual([view('v1', updates), view('v2')]);
      });
    });

    it.each([
      ['unknown mutation type', { type: 'noop' }, 'noop'],
      ['malformed position coordinates', { type: 'moveView', viewId: 'v1', position: { x: 'bad', y: 0 } }, 'moveView'],
      ['non-object mutation payload', null, 'unknown'],
    ])('refuses %s with canvas:mutation:error without writing storage or syncing the renderer', async (_label, mutation, expectedType) => {
      canvasStorage();
      const ws = await connectController();
      try {
        vi.mocked(pluginStorage.writeKey).mockClear();
        mockBroadcastToAllWindows.mockClear();

        ws.emit('message', JSON.stringify({ type: 'canvas:mutation', payload: { projectId: 'p', canvasId: 'c1', mutation } }));

        await vi.waitFor(() => expect(framesOf(ws)).toContainEqual({
          type: 'canvas:mutation:error',
          payload: { projectId: 'p', canvasId: 'c1', mutationType: expectedType, message: 'invalid_canvas_mutation' },
        }));
        expect(pluginStorage.writeKey).not.toHaveBeenCalled();
        expect(rendererSyncs()).toEqual([]);
      } finally { annexServer._testing.wss!.clients.delete(ws as never); }
    });
  });

  describe('deprecated group messaging compatibility endpoints', () => {
    it.each([null, 'dev'])('posts old tap requests to the board for target=%s', async targetAgentId => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      const { groupProjectHost } = await import('./group-project-host');
      vi.mocked(groupProjectRegistry.get).mockResolvedValueOnce({ id: 'gp_1', name: 'Team', metadata: {} } as never);
      const members = vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: 'dev', name: 'Dev' }] as never);
      const inbox = vi.spyOn(groupProjectHost, 'ensureInbox').mockResolvedValue('inbox-dev');
      const post = vi.spyOn(groupProjectHost, 'post').mockResolvedValue({ id: 'post1', topic: targetAgentId ? 'inbox-dev' : 'general', body: 'Hello', sender: 'user', timestamp: 'now' });
      try {
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/group-projects/gp_1/shoulder-tap', { targetAgentId, sender: 'user', message: 'Hello' }, authHeaders(token));
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body)).toMatchObject({ taskId: 'post1', deprecated: true });
        expect(post).toHaveBeenCalledWith('gp_1', 'user', targetAgentId ? 'inbox-dev' : 'general', 'Hello', { author: { label: 'user' }, urgent: true });
        if (targetAgentId) expect(inbox).toHaveBeenCalledWith('gp_1', 'Dev', 'dev');
      } finally { members.mockRestore(); inbox.mockRestore(); post.mockRestore(); }
    });

    it('POST /api/v1/group-projects/:id/polling returns notices without changing settings', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.get).mockResolvedValueOnce({ id: 'gp_1', name: 'Team', metadata: {} } as never);
      const { port, token } = await startAndPair();

      const res = await request(port, 'POST', '/api/v1/group-projects/gp_1/polling', { enabled: true }, authHeaders(token));
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ pollingEnabled: false, mode: 'notices', deprecated: true });
      // The paired person's toggle is explicitly a person write (#3664).
    });

    it('returns 400 when enabled is not a boolean', async () => {
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/group-projects/gp_1/polling', {}, authHeaders(token));
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toContain('enabled');
    });

    it('returns 404 for an unknown group project', async () => {
      const { port, token } = await startAndPair();

      const res = await request(port, 'POST', '/api/v1/group-projects/gp_missing/polling', { enabled: false }, authHeaders(token));
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body).error).toBe('group_project_not_found');
    });
  });

  describe('group project bulletin digest endpoint', () => {
    const ISO = '2026-07-25T10:00:00.000Z';

    async function setupDigest() {
      const { groupProjectRegistry } = await import('./group-project-registry');
      const { getBulletinBoard } = await import('./group-project-bulletin');
      vi.mocked(groupProjectRegistry.get).mockResolvedValue({ id: 'gp_1', name: 'GP' } as any);
      const getDigest = vi.fn().mockResolvedValue([]);
      vi.mocked(getBulletinBoard).mockReturnValue({ getDigest } as any);
      return { getDigest, ...(await startAndPair()) };
    }

    it('passes a plain `since` through — an older controller keeps working', async () => {
      const { port, token, getDigest } = await setupDigest();

      const res = await request(
        port, 'GET', `/api/v1/group-projects/gp_1/bulletin/digest?since=${encodeURIComponent(ISO)}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(getDigest).toHaveBeenCalledWith(ISO);
    });

    it('decodes `sinceChannels` into a per-channel map', async () => {
      const { port, token, getDigest } = await setupDigest();
      const map = { general: ISO, tasks: '2026-07-25T11:00:00.000Z' };

      const res = await request(
        port, 'GET',
        `/api/v1/group-projects/gp_1/bulletin/digest?sinceChannels=${encodeURIComponent(JSON.stringify(map))}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(getDigest).toHaveBeenCalledWith(map);
    });

    it('requests no cutoff when neither param is sent', async () => {
      const { port, token, getDigest } = await setupDigest();

      const res = await request(
        port, 'GET', '/api/v1/group-projects/gp_1/bulletin/digest',
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(getDigest).toHaveBeenCalledWith(undefined);
    });

    it('rejects malformed JSON in sinceChannels with 400', async () => {
      const { port, token, getDigest } = await setupDigest();

      const res = await request(
        port, 'GET', '/api/v1/group-projects/gp_1/bulletin/digest?sinceChannels=not-json',
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toBe('invalid_since');
      expect(getDigest).not.toHaveBeenCalled();
    });

    it('rejects prototype-polluting keys from a paired peer with 400', async () => {
      const { port, token, getDigest } = await setupDigest();
      const payload = '{"__proto__": {"polluted": true}}';

      const res = await request(
        port, 'GET',
        `/api/v1/group-projects/gp_1/bulletin/digest?sinceChannels=${encodeURIComponent(payload)}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(400);
      expect(getDigest).not.toHaveBeenCalled();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('rejects an over-long sinceChannels param with 400 rather than doing the work', async () => {
      const { port, token, getDigest } = await setupDigest();
      // Past MAX_SINCE_PARAM_LENGTH but still inside Node's ~16KB request-line
      // limit, so the handler's own guard is what rejects it. Anything larger
      // never reaches us — Node answers 431 — which is why the controller caps
      // the encoded length before sending (see encodeDigestSince).
      const huge: Record<string, string> = {};
      for (let i = 0; i < 200; i++) huge[`t${i}`] = ISO;

      const res = await request(
        port, 'GET',
        `/api/v1/group-projects/gp_1/bulletin/digest?sinceChannels=${encodeURIComponent(JSON.stringify(huge))}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(400);
      expect(getDigest).not.toHaveBeenCalled();
    });

    it('accepts exactly what the controller\'s encoder produces', async () => {
      const { encodeDigestSince } = await import('../../shared/digest-since');
      const { port, token, getDigest } = await setupDigest();
      const map = { general: ISO, 'inbox-warm-alpaca': '2026-07-25T11:30:00.000Z' };

      // Build the query with the same function annex-client uses, then send it
      // through the real HTTP route. Closes the encode/decode loop across the
      // two halves without needing a live satellite pair.
      const { params } = encodeDigestSince(map);
      const qs = new URLSearchParams(params).toString();

      const res = await request(
        port, 'GET', `/api/v1/group-projects/gp_1/bulletin/digest?${qs}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(getDigest).toHaveBeenCalledWith(map);
    });

    it('documents the compat contract: a pre-#1556 satellite ignores sinceChannels', async () => {
      const { encodeDigestSince } = await import('../../shared/digest-since');
      const { params } = encodeDigestSince({ general: ISO });
      const qs = new URLSearchParams(params).toString();

      // This is verbatim how the old handler read the query string. It yields
      // no cutoff — everything unread, the pre-#1555 behaviour — rather than
      // misparsing JSON as a date or erroring. Asserted here because running an
      // actual older satellite build isn't possible in CI.
      const oldParsed = new URLSearchParams(qs).get('since') || undefined;
      expect(oldParsed).toBeUndefined();
    });

    it('still 404s for an unknown group project', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(null as any);
      const { port, token } = await startAndPair();

      const res = await request(
        port, 'GET', '/api/v1/group-projects/gp_missing/bulletin/digest',
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(404);
      expect(JSON.parse(res.body).error).toBe('group_project_not_found');
    });
  });
});
