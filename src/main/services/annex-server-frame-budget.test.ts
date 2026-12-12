/**
 * Annex server frame budget: every frame a paired controller receives, whatever
 * sent it, stays within the transport limit (terminal buffers, broadcasts,
 * replays, chat events, tool output and input). Split from annex-server.test.ts
 * (#4519), whose mocks it shares.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { deletePatchCommandFixture, suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { app } from 'electron';
import { EventEmitter } from 'events';
import http from 'http';
import https from 'https';
import fs from 'fs';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import { TEST_CONTROLLER, authHeaders, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';
import * as annexEventBus from './annex-event-bus';
import * as projectStore from './project-store';
import * as ptyManagerModule from './pty-manager';
import * as _eventReplay from './annex-event-replay';
import * as permissionQueue from './annex-permission-queue';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import { appLog } from './log-service';
import { ANNEX_FRAME_MAX_BYTES } from '../../shared/icon-limits';
import { registerChatRuntime, clearChatRuntimes, publishChatEvent } from './agent-runtime';

const { suiteCredentials, request, startAndPair, waitForListeners } = createAnnexServerTestHarness({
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

  // ---------------------------------------------------------------------------
  // Every frame, whatever sent it, within the budget
  // ---------------------------------------------------------------------------

  const MIB = 1024 * 1024;
  const overLimitLog = () => vi.mocked(appLog).mock.calls.filter(([, , message]) => message === 'A frame was over its limit');

  describe('frame budget', () => {
    const liveSocket = async (auth: 'mtls' | 'bearer' = 'mtls') => {
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(ws as never, auth);
      if (auth === 'mtls') annexServer._testing.registerPeerSocket(ws as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      ws.send.mockClear();
      return ws;
    };

    beforeEach(async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      vi.mocked(projectStore.list).mockReturnValue([]);
      vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);
      annexServer.start();
      await waitForListeners();
    });

    function attach(ws: { emit: (event: string, data: string) => void }) {
      ws.emit('message', JSON.stringify({ type: 'pty:attach', payload: { agentId: 'agent_pty' } }));
    }

    it('asks the terminal for a buffer that fits a frame, and says scrollback was left out', async () => {
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'screen', seq: 7, cols: 80, rows: 24, scrollbackLines: 120 } as never);
      const ws = await liveSocket();

      attach(ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

      expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledWith('agent_pty', { maxEncodedBytes: expect.any(Number) });
      const limit = vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mock.lastCall![1]!.maxEncodedBytes;
      expect(limit).toBeLessThan(ANNEX_FRAME_MAX_BYTES);
      expect(JSON.parse(ws.send.mock.calls[0][0] as string)).toEqual({
        type: 'pty:attach:ack', payload: { agentId: 'agent_pty', buffer: 'screen', outputSeq: 7, cols: 80, rows: 24, scrollbackLines: 120 },
      });
    });

    it('answers an attach it can not fit with terminal_unavailable and no ack', async () => {
      // Over even after the terminal has done what it can.
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: '\x1b'.repeat(2 * MIB), seq: 7, cols: 80, rows: 24 } as never);
      const ws = await liveSocket();

      attach(ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

      expect(ws.send.mock.calls.map(([d]) => JSON.parse(d as string))).toEqual([
        { type: 'error', payload: { message: 'terminal_unavailable', op: 'pty:attach', agentId: 'agent_pty' } },
      ]);
      expect(ws.close).not.toHaveBeenCalled();
      const line = overLimitLog()[0];
      expect(line?.[3]?.meta).toMatchObject({ type: 'pty:attach:ack', action: 'fallback' });
      expect(JSON.stringify(line)).not.toContain('\\u001b');
    });

    describe('GET /api/v1/agents/:id/buffer', () => {
      // The parent hook has started the server; startAndPair() reuses those listeners.
      const getBuffer = (port: number, token: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        https.get({ hostname: '127.0.0.1', port, ...suiteCredentials(), rejectUnauthorized: false, agent: false, path: '/api/v1/agents/agent_pty/buffer', headers: authHeaders(token) }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
      });

      it('answers 503 for a buffer it can not fit, over a real connection', async () => {
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'r'.repeat(19 * MIB), seq: 7, cols: 80, rows: 24 } as never);
        const { port, token } = await startAndPair();

        const res = await getBuffer(port, token);

        expect(res.status).toBe(503);
        expect(JSON.parse(res.body.toString())).toEqual({ error: 'terminal_unavailable' });
      }, 30_000);

      it('says how much scrollback it kept when the terminal left some out', async () => {
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'screen', seq: 7, cols: 80, rows: 24, scrollbackLines: 120 } as never);
        const { port, token } = await startAndPair();

        const res = await getBuffer(port, token);

        expect(res.body.toString()).toBe('screen');
        expect(res.headers['x-clubhouse-scrollback-lines']).toBe('120');
      }, 30_000);

      it('counts bytes on the wire, not characters', async () => {
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: '€'.repeat(3 * MIB), seq: 7 } as never);
        const { port, token } = await startAndPair();
        expect((await getBuffer(port, token)).status).toBe(503);
      }, 30_000);

      it('leaves an ordinary buffer alone, with no new headers', async () => {
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'hello', seq: 7 } as never);
        const { port, token } = await startAndPair();
        const res = await getBuffer(port, token);
        expect(res.body.toString()).toBe('hello');
        expect(res.headers).not.toHaveProperty('x-clubhouse-scrollback-lines');
      }, 30_000);
    });

    it('covers a broadcast and a replayed frame the same way as a direct one', async () => {
      const ws = await liveSocket();
      const seq = _eventReplay.pushEvent('hook:event', { text: 'x'.repeat(9 * MIB) });
      ws.emit('message', JSON.stringify({ type: 'replay', since: seq - 1 }));
      expect(overLimitLog().map(([, , , o]) => (o?.meta as { type: string }).type)).toEqual(['hook:event']);

      vi.mocked(appLog).mockClear();
      annexServer._testing.resetFrameLogs();
      annexServer._testing.broadcastForTest({ type: 'canvas:state', payload: { text: 'x'.repeat(9 * MIB) } });
      expect(overLimitLog().map(([, , , o]) => (o?.meta as { type: string }).type)).toEqual(['canvas:state']);
    });

    describe('the last resort', () => {
      const chat = (type: string, seq: number, data: object) => ({ v: 2, type, agentId: 'a', sessionId: 's', seq, ts: 0, data });
      const sent = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map(([data]) => JSON.parse(data as string));

      it('sends a canvas over the limit as a marker naming it', async () => {
        const ws = await liveSocket();
        annexServer.broadcastCanvasStateToClients('proj_1', { canvasId: 'c', views: 'x'.repeat(9 * MIB) });
        annexServer.broadcastAppCanvasStateToClients({ canvasId: 'c', views: 'x'.repeat(9 * MIB) });
        const [project, app] = sent(ws).filter((f) => f.type === 'canvas:state');
        expect(project.payload).toMatchObject({ projectId: 'proj_1', stateOmitted: { version: 1, reason: 'frame_limit' } });
        expect(project.payload).not.toHaveProperty('state');
        expect(project.payload.stateOmitted.bytes).toBeGreaterThan(9 * MIB);
        expect(app.payload).toMatchObject({ projectId: null, scope: 'global', stateOmitted: {} });
      });

      it('leaves a canvas under the limit as it is', async () => {
        const ws = await liveSocket();
        annexServer.broadcastCanvasStateToClients('proj_1', { canvasId: 'c' });
        expect(sent(ws).find((f) => f.type === 'canvas:state').payload.state).toEqual({ canvasId: 'c' });
      });

      it.each(['agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk'])('omits a %s over the limit, with its seq, live and on replay', async (type) => {
        const ws = await liveSocket();
        const before = _eventReplay.getLastSeq();
        publishChatEvent(chat(type, 7, { messageId: 'm', text: 'x'.repeat(9 * MIB) }) as never);
        const frame = sent(ws).find((f) => f.type === 'frame:omitted');
        expect(frame.seq).toBe(before + 1);
        expect(frame.payload).toMatchObject({ originalType: 'chat:event', eventType: type, agentId: 'a', sessionId: 's', eventSeq: 7 });
        expect(frame.payload.bytes).toBeGreaterThan(9 * MIB);
        expect(JSON.stringify(frame)).not.toContain('xxxx');
        expect(_eventReplay.getEventsSince(before)![0]).toMatchObject({ type: 'frame:omitted', seq: before + 1 });
      });

      it('restores an omitted chunk\'s text with a final message that fits, and omits one that does not', async () => {
        const ws = await liveSocket();
        publishChatEvent(chat('agent_message_chunk', 7, { messageId: 'm', text: 'x'.repeat(9 * MIB) }) as never);
        publishChatEvent(chat('agent_message', 8, { messageId: 'm', text: 'y'.repeat(3 * MIB) }) as never);
        publishChatEvent(chat('agent_message', 9, { messageId: 'n', text: 'z'.repeat(9 * MIB) }) as never);
        publishChatEvent(chat('turn_ended', 10, { stopReason: 'end_turn' }) as never);
        expect(sent(ws).filter((f) => f.type === 'frame:omitted' || f.type === 'chat:event').map((f) => [f.type, f.payload.event?.type ?? f.payload.eventType])).toEqual([
          ['frame:omitted', 'agent_message_chunk'],
          ['chat:event', 'agent_message'],
          ['frame:omitted', 'agent_message'],
          ['chat:event', 'turn_ended'],
        ]);
        expect(sent(ws).find((f) => f.type === 'chat:event').payload.event.data.text).toHaveLength(3 * MIB);
      });

      describe('with a critical event a phone can not receive', () => {
        const SIXTEEN = 16 * MIB;
        const hugeQuestion = (seq: number) => chat('question', seq, { requestId: 'q', questions: [{ id: 'a', prompt: 'x'.repeat(SIXTEEN + MIB), header: 'H', options: [] }] });
        const frameSeq = (ws: { send: ReturnType<typeof vi.fn> }) => sent(ws).find((f) => f.type === 'chat:event' && f.payload.event.type === 'question').seq;

        it('is sent once live, and a new connection starts past it, so its replay has nothing to send', async () => {
          const ws = await liveSocket();
          publishChatEvent(hugeQuestion(7) as never);
          expect(sent(ws).filter((f) => f.type === 'chat:event')).toHaveLength(1);
          const seq = frameSeq(ws);

          const next = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.registerPeerSocket(next as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
          annexServer._testing.wss!.clients.add(next as never);
          annexServer._testing.wss!.emit('connection', next);
          await vi.waitFor(() => expect(sent(next).some((f) => f.type === 'snapshot')).toBe(true));
          const { lastSeq } = sent(next).find((f) => f.type === 'snapshot').payload;
          expect(lastSeq).toBeGreaterThanOrEqual(seq);
          next.send.mockClear();
          next.emit('message', JSON.stringify({ type: 'replay', since: lastSeq }));
          expect(sent(next).map((f) => f.type)).toEqual(['replay:start', 'replay:end']);
        });

        it.each(['replay', 'mobile:replay'])('is never sent again on %s from before it, which gets a gap', async (kind) => {
          const ws = await liveSocket();
          publishChatEvent(chat('notice', 6, { level: 'info', code: 'c', message: 'small' }) as never);
          const before = _eventReplay.getLastSeq();
          publishChatEvent(hugeQuestion(7) as never);
          publishChatEvent(chat('notice', 8, { level: 'info', code: 'c', message: 'after' }) as never);
          ws.send.mockClear();

          const epoch = annexServer._testing.mobileEpoch();
          ws.emit('message', JSON.stringify({ type: kind, since: before, ...(kind === 'mobile:replay' && { epoch }) }));

          const frames = sent(ws);
          expect(frames.map((f) => f.type)).toEqual(['replay:gap']);
          expect(frames[0].lastSeq).toBe(_eventReplay.getLastSeq());
          // The cursor a gap gives is past it, so the next replay can't reach it.
          ws.send.mockClear();
          ws.emit('message', JSON.stringify({ type: kind, since: frames[0].lastSeq, ...(kind === 'mobile:replay' && { epoch }) }));
          expect(sent(ws).map((f) => f.type)).toEqual(['replay:start', 'replay:end']);
        });

        it('still replays one a phone can receive, whole, up to the transport limit', async () => {
          const ws = await liveSocket();
          const before = _eventReplay.getLastSeq();
          publishChatEvent(chat('question', 7, { requestId: 'q', questions: [{ id: 'a', prompt: 'x'.repeat(9 * MIB), header: 'H', options: [] }] }) as never);
          ws.send.mockClear();
          ws.emit('message', JSON.stringify({ type: 'replay', since: before }));
          const replayed = sent(ws).find((f) => f.type === 'chat:event');
          expect(replayed.payload.event.data.questions[0].prompt).toHaveLength(9 * MIB);
          expect(replayed.replayed).toBe(true);
        });
      });

      it('leaves one that fits', async () => {
        const ws = await liveSocket();
        publishChatEvent(chat('agent_message', 7, { messageId: 'm', text: 'x'.repeat(3 * MIB) }) as never);
        expect(sent(ws).some((f) => f.type === 'frame:omitted')).toBe(false);
        expect(sent(ws).find((f) => f.type === 'chat:event').payload.event.data.text).toHaveLength(3 * MIB);
      });

      it.each([
        ['question', { requestId: 'q', questions: [{ id: 'a', prompt: 'x'.repeat(9 * MIB), header: 'H', options: [] }] }],
        ['question_resolved', { requestId: 'q', answers: { a: 'x'.repeat(9 * MIB) } }],
        ['user_message', { messageId: 'm', source: 'user', delivery: 'queued', content: [{ type: 'text', text: 'x'.repeat(9 * MIB) }] }],
        ['queue_state', { queuedMessageIds: ['x'.repeat(9 * MIB)], transition: { messageIds: [], status: 'queued' } }],
        ['plan_document', { planId: 'p', markdown: 'x'.repeat(9 * MIB), status: 'ready' }],
        ['some_future_event', { value: 'x'.repeat(9 * MIB) }],
      ])('never omits a %s, and reports it', async (type, data) => {
        const ws = await liveSocket();
        publishChatEvent(chat(type, 7, data) as never);
        expect(sent(ws).some((f) => f.type === 'frame:omitted')).toBe(false);
        expect(sent(ws).find((f) => f.type === 'chat:event').payload.event.type).toBe(type);
        expect(overLimitLog()[0]?.[3]?.meta).toMatchObject({ type: 'chat:event', action: 'sent_over_limit' });
      });
    });

    describe('tool output', () => {
      const toolUpdate = (data: Record<string, unknown>) => ({ type: 'tool_call_update', agentId: 'a', seq: 1, ts: 0, sessionId: 's', data: { toolCallId: 't1', ...data } });
      const chatFrames = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map(([d]) => JSON.parse(d as string)).filter((f) => f.type === 'chat:event');

      beforeEach(() => {
        registerChatRuntime('a', { getState: () => 'idle' } as never);
      });
      afterEach(() => clearChatRuntimes());

      it('sends a preview that keeps the id and final status, and replaces the content', async () => {
        const ws = await liveSocket();
        const output = `start\n${'o'.repeat(20 * MIB)}\nend\n`;
        publishChatEvent(toolUpdate({ status: 'completed', durationMs: 12, contentMode: 'append', content: [{ type: 'terminal', command: 'ls', output, exitCode: 0 }], rawOutput: { stdout: output } }) as never);

        const frame = ws.send.mock.calls.at(-1)![0] as string;
        expect(Buffer.byteLength(frame)).toBeLessThan(2 * MIB);
        const { data } = chatFrames(ws).at(-1).payload.event;
        expect(data).toMatchObject({ toolCallId: 't1', status: 'completed', durationMs: 12, contentMode: 'replace' });
        expect(data.content[0]).toMatchObject({ type: 'terminal', command: 'ls', exitCode: 0 });
        expect(data.content[0].output.startsWith('start\n')).toBe(true);
        expect(data.content[0].output.endsWith('end\n')).toBe(true);
        expect(data.content[0].output).toMatch(/earlier|omitted/i);
        expect(data).not.toHaveProperty('rawOutput');
        expect(data.truncated.originalBytes).toBeGreaterThan(20 * MIB);
      });

      it('stores the preview for replay, so a reconnect can not bring the large one back', async () => {
        const ws = await liveSocket();
        const before = _eventReplay.getLastSeq();
        publishChatEvent(toolUpdate({ status: 'completed', content: [{ type: 'text', text: 'x'.repeat(20 * MIB) }] }) as never);

        const [stored] = _eventReplay.getEventsSince(before)!;
        expect(Buffer.byteLength(JSON.stringify(stored.payload))).toBeLessThan(2 * MIB);
        ws.send.mockClear();
        ws.emit('message', JSON.stringify({ type: 'replay', since: before }));
        expect(chatFrames(ws).map((f) => f.seq)).toEqual([before + 1]);
        expect(Buffer.byteLength(ws.send.mock.calls.find(([d]) => (d as string).includes('chat:event'))![0] as string)).toBeLessThan(2 * MIB);
      });

      it('leaves tool output under the limit exactly as it was', async () => {
        const ws = await liveSocket();
        const data = { status: 'in_progress', contentMode: 'append', content: [{ type: 'terminal', output: 'small' }], rawOutput: { a: 1 } };
        publishChatEvent(toolUpdate(data) as never);
        expect(chatFrames(ws).at(-1).payload.event.data).toEqual({ toolCallId: 't1', ...data });
      });

      it('keeps seq, key order and trace context on an ordinary frame', async () => {
        const ws = await liveSocket();
        publishChatEvent(toolUpdate({ status: 'in_progress' }) as never);
        const raw = ws.send.mock.calls.at(-1)![0] as string;
        expect(raw.startsWith('{"type":"chat:event","payload":{')).toBe(true);
        expect(JSON.parse(raw).seq).toBe(_eventReplay.getLastSeq());
      });
    });

    describe('tool input', () => {
      const big = 'c'.repeat(2 * MIB);

      it('stores and sends a bounded hook:event, keeping its status', async () => {
        const ws = await liveSocket();
        const before = _eventReplay.getLastSeq();
        const onHook = vi.mocked(annexEventBus.onHookEvent).mock.lastCall![0];
        onHook('a', { kind: 'pre_tool', toolName: 'Write', toolInput: { file_path: '/x', content: big }, timestamp: 1 } as never);

        const frame = ws.send.mock.calls.map(([d]) => d as string).find((d) => d.includes('hook:event'))!;
        expect(Buffer.byteLength(frame)).toBeLessThan(70 * 1024);
        const { payload } = JSON.parse(frame);
        expect(payload.agentId).toBe('a');
        expect(payload.detailedStatus).toBeDefined();
        expect(payload.event).toMatchObject({ toolName: 'Write', toolInput: { file_path: '/x' }, toolInputTruncated: { originalBytes: expect.any(Number) } });
        expect(payload.event.toolInput).not.toHaveProperty('content');
        expect(JSON.stringify(_eventReplay.getEventsSince(before)).length).toBeLessThan(70 * 1024);
      });

      it('bounds the catalog and outer permission paths, and keeps the queue whole', async () => {
        const input = { file_path: '/x', content: big };
        const ws = await liveSocket();
        const before = _eventReplay.getLastSeq();
        const { requestId } = permissionQueue.createPermission('a', 'Write', input);

        const snapshot = await annexServer._testing.buildSnapshot() as { pendingPermissions: Array<Record<string, any>> };
        const row = snapshot.pendingPermissions.find((p) => p.requestId === requestId)!;
        expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(70 * 1024);
        expect(row).toMatchObject({ requestId, toolName: 'Write', toolInput: { file_path: '/x' }, toolInputTruncated: { originalBytes: expect.any(Number) } });
        // The queue's own copy, which decides what the agent gets, is whole.
        expect(permissionQueue.listPending().find((p) => p.requestId === requestId)!.toolInput).toEqual(input);

        const frames = (_eventReplay.getEventsSince(before) ?? []).filter((f) => f.type === 'permission:request');
        for (const frame of frames) expect(Buffer.byteLength(JSON.stringify(frame.payload))).toBeLessThan(70 * 1024);
        expect(ws.close).not.toHaveBeenCalled();
        permissionQueue.resolvePermissionDetailed(requestId, 'deny', { expectedAgentId: 'a', source: 'annex' });
      });

      it('keeps a large Write small on every path, live and on replay', async () => {
        registerChatRuntime('a', { getState: () => 'idle' } as never);
        try {
          const ws = await liveSocket();
          const before = _eventReplay.getLastSeq();
          const rawInput = { file_path: '/work/big.ts', content: big };
          const envelope = (type: string, seq: number, data: object) => ({ v: 1, type, agentId: 'a', sessionId: 's', seq, ts: 1, data }) as never;

          publishChatEvent(envelope('tool_call', 1, { toolCallId: 't1', title: 'Write big.ts', kind: 'edit', status: 'pending', rawInput, content: [{ type: 'diff', path: 'big.ts', newText: big }] }));
          publishChatEvent(envelope('permission_request', 2, { requestId: 'p1', title: 'Write big.ts', toolCallId: 't1', toolName: 'Write', rawInput, options: [] }));
          const onHook = vi.mocked(annexEventBus.onHookEvent).mock.lastCall![0];
          onHook('a', { kind: 'pre_tool', toolName: 'Write', toolInput: rawInput, timestamp: 1 } as never);

          const live = ws.send.mock.calls.map(([d]) => d as string);
          expect(live).toHaveLength(3);
          for (const frame of live) expect(Buffer.byteLength(frame)).toBeLessThan(300 * 1024);
          const [toolCall, permission] = live.map((d) => JSON.parse(d));
          expect(toolCall.payload.event.data).toMatchObject({ toolCallId: 't1', status: 'pending', title: 'Write big.ts', rawInput: { file_path: '/work/big.ts' }, truncated: { originalBytes: expect.any(Number) } });
          expect(toolCall.payload.event.data.rawInput).not.toHaveProperty('content');
          expect(permission.payload.event.data.description.startsWith('Incomplete input:')).toBe(true);

          ws.send.mockClear();
          ws.emit('message', JSON.stringify({ type: 'replay', since: before }));
          const replayed = ws.send.mock.calls.map(([d]) => d as string).filter((d) => d.includes('"replayed":true'));
          expect(replayed).toHaveLength(3);
          for (const frame of replayed) expect(Buffer.byteLength(frame)).toBeLessThan(300 * 1024);
        } finally {
          clearChatRuntimes();
        }
      });

      it('refuses allow on the outer path for a call it only sent part of, and allows deny', async () => {
        annexServer.stop();
        const { port, token } = await startAndPair();
        const large = permissionQueue.createPermission('durable_1', 'Write', { file_path: '/x', content: big });
        const post = (requestId: string, decision: string) => request(port, 'POST', '/api/v1/agents/durable_1/permission-response', { requestId, decision }, authHeaders(token));

        const refused = await post(large.requestId, 'allow');
        expect(refused.status).toBe(409);
        expect(JSON.parse(refused.body)).toEqual({ error: 'incomplete_representation' });
        expect((await post(large.requestId, 'deny')).status).toBe(200);
        await expect(large.decision).resolves.toBe('deny');

        const small = permissionQueue.createPermission('durable_1', 'Bash', { command: 'ls' });
        expect((await post(small.requestId, 'allow')).status).toBe(200);
      }, 30_000);
    });
  });
});
