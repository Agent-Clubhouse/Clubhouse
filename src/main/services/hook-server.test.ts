import { installationDelivery } from './mcp-installations/launch-plan';
import * as signals from '../telemetry/agent-signals';
import { terminalPromptState } from './terminal-prompt-state';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import { agentRegistry as realRegistry } from './agent-registry';
import { accessLevelOf } from '../../shared/orchestration-policy';
import { recentGitCommands, resetGitCommandLog } from './git-command-log';
import { CopilotCliProvider } from '../orchestrators/copilot-cli-provider';
import { forgetHookTurn, isHookWaiting, onAppEvent, type AppEvent } from './app-event-bus';

// Track what gets sent to BrowserWindow
const mockSend = vi.fn();
const mockGetAllWindows = vi.fn(() => [{
  isDestroyed: () => false,
  webContents: { send: mockSend },
}]);

vi.mock('electron', async (importOriginal) => {
  const { app } = await importOriginal<typeof import('electron')>();
  return {
    app: {
      getPath: app.getPath,
    },
    BrowserWindow: {
      getAllWindows: () => mockGetAllWindows(),
    },
  };
});

// Mock agent-registry functions (hook-server imports from agent-registry, not agent-system)
const mockGetAgentProjectPath = vi.fn<(id: string) => string | undefined>();
const mockGetAgentOrchestrator = vi.fn<(id: string) => string | undefined>();
const mockResolveOrchestrator = vi.fn();

// The real registry, so the spawn cap is enforced as in the app; only the lookups the server uses are stubbed.
vi.mock('./agent-registry', async (importActual) => {
  const actual = await importActual<typeof import('./agent-registry')>();
  return {
    getAgentProjectPath: (id: string) => mockGetAgentProjectPath(id),
    getAgentOrchestrator: (id: string) => mockGetAgentOrchestrator(id),
    resolveOrchestrator: (...args: unknown[]) => mockResolveOrchestrator(...args),
    agentRegistry: actual.agentRegistry,
  };
});

vi.mock('../orchestrators', () => ({
  isHookCapable: vi.fn((provider: any) => typeof provider.parseHookEvent === 'function'),
}));

vi.mock('../../shared/ipc-channels', () => ({
  IPC: {
    AGENT: {
      HOOK_EVENT: 'agent:hook-event',
      PERMISSION_PENDING: 'agent:permission-pending',
      PERMISSION_SETTLED: 'agent:permission-settled',
    },
  },
}));

const mockAppLog = vi.fn();
vi.mock('./log-service', () => ({
  appLog: (...args: unknown[]) => mockAppLog(...args),
}));

const mockCreatePermission = vi.fn();
const mockCancelPermission = vi.fn();
const mockPending = vi.fn((): unknown[] => []);
vi.mock('./annex-permission-queue', () => ({
  createPermission: (...args: unknown[]) => mockCreatePermission(...args),
  cancelPermission: (...args: unknown[]) => mockCancelPermission(...args),
  listPendingForAgent: () => mockPending(),
  PERMISSION_QUEUE_TIMEOUT_MS: 110_000,
}));

const mockEmitHookEvent = vi.fn();
vi.mock('./annex-event-bus', () => ({
  emitHookEvent: (...args: unknown[]) => mockEmitHookEvent(...args),
}));

import { start, stop, getPort, waitReady, setEnabled, isEnabled, managedHookChannelGeneration, HOOK_SUMMARY_IDLE_MS } from './hook-server';

// The real response is a completion barrier: non-permission processing and
// refusal happen before handleRequest ends it. No post-response sleep needed.
function postToServer(port: number, path: string, body: unknown, extraHeaders?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...extraHeaders },
    }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function postToServerWithBody(port: number, urlPath: string, body: unknown, extraHeaders?: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...extraHeaders },
    }, (res) => {
      let responseBody = '';
      res.on('data', (chunk: Buffer) => { responseBody += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: responseBody }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function getFromServer(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'GET',
    }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.on('error', reject);
    req.end();
  });
}

/** POST a body in two separate socket writes, split at the given byte offset. */
function postSplitBody(port: number, urlPath: string, data: Buffer, splitAt: number, extraHeaders?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, ...extraHeaders },
    }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.on('error', reject);
    req.write(data.subarray(0, splitAt));
    setTimeout(() => req.end(data.subarray(splitAt)), 20);
  });
}

describe('hook-server', () => {
  let port: number;

  beforeEach(async () => {
    vi.clearAllMocks();
    port = await start();
  });

  afterEach(() => {
    stop();
    terminalPromptState.clear('agent-1');
    forgetHookTurn('agent-1');
    realRegistry.untrack('agent-1');
    realRegistry.untrack('agent-2');
  });

  describe('the CLI routes (#2598)', () => {
    it('sends them to the CLI endpoint, whatever the method and the hook toggle', async () => {
      setEnabled(false);
      try {
        // Nothing has been published here, so the endpoint refuses it; a hook route would answer 200.
        expect((await postToServerWithBody(port, '/cli/v1/projects/update', {})).status).toBe(403);
      } finally {
        setEnabled(true);
      }
    });

    it('leaves other routes as they were', async () => {
      expect((await postToServerWithBody(port, '/other', {})).status).toBe(404);
    });
  });

  it('tracks registry nonce rotation without a named nonce export or credential exposure', () => {
    realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: 'first-private-callback' });
    const before = managedHookChannelGeneration('agent-1');
    expect(managedHookChannelGeneration('agent-1')).toBe(before);
    realRegistry.setNonce('agent-1', 'rotated-private-callback');
    const after = managedHookChannelGeneration('agent-1');
    expect(after).not.toBe(before);
    expect(before).not.toContain('first-private-callback');
    expect(after).not.toContain('rotated-private-callback');
    realRegistry.untrack('agent-1');
    expect(managedHookChannelGeneration('agent-1')).not.toBe(after);
  });

  describe('start/stop/getPort', () => {
    it('starts on a random port', () => {
      expect(port).toBeGreaterThan(0);
      expect(getPort()).toBe(port);
    });

    it('waitReady resolves with port after start', async () => {
      const p = await waitReady();
      expect(p).toBe(port);
    });

    it('resets port after stop', () => {
      stop();
      expect(getPort()).toBe(0);
    });
  });

  describe('request routing', () => {
    it('returns 404 for non-POST requests', async () => {
      const status = await getFromServer(port, '/hook/agent-1');
      expect(status).toBe(404);
    });

    it('returns 404 for non-hook paths', async () => {
      const status = await postToServer(port, '/other', {});
      expect(status).toBe(404);
    });

    it('returns 400 for empty agentId', async () => {
      const status = await postToServer(port, '/hook/', {});
      expect(status).toBe(400);
    });

    it('returns 200 for valid hook POST', async () => {
      mockGetAgentProjectPath.mockReturnValue(undefined);
      const status = await postToServer(port, '/hook/agent-1', { hook_event_name: 'Stop' });
      expect(status).toBe(200);
    });
  });

  describe('event normalization with known agent', () => {
    const mockNormalized = {
      kind: 'pre_tool' as const,
      toolName: 'Bash',
      toolInput: { command: 'ls' },
      message: undefined,
    };
    const VALID_NONCE = 'test-nonce-abc';

    beforeEach(() => {
      mockGetAgentProjectPath.mockReturnValue('/my/project');
      mockGetAgentOrchestrator.mockReturnValue('claude-code');
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => mockNormalized),
        toolVerb: vi.fn((name: string) => name === 'Bash' ? 'Running command' : undefined),
      });
    });

    it('normalizes event via provider and sends to renderer', async () => {
      await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockSend).toHaveBeenCalledWith(
        'agent:hook-event',
        'agent-1',
        expect.objectContaining({
          kind: 'pre_tool',
          toolName: 'Bash',
          toolVerb: 'Running command',
          timestamp: expect.any(Number),
        })
      );
    });

    it('notes a shell git command for the git watcher\'s attribution (#2955)', async () => {
      resetGitCommandLog();
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({ ...mockNormalized, toolInput: { command: 'git commit -m x' } })),
        toolVerb: vi.fn(),
      });
      const body = { hook_event_name: 'PreToolUse', cwd: '/my/project/sub', tool_use_id: 'toolu_1' };
      await postToServer(port, '/hook/agent-1', body, { 'X-Clubhouse-Nonce': VALID_NONCE });
      // The post hook of the same call is not noted again.
      await postToServer(port, '/hook/agent-1', { ...body, hook_event_name: 'PostToolUse' }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(recentGitCommands().map((r) => [r.agentId, r.verb, r.cwd])).toEqual([['agent-1', 'commit', '/my/project/sub']]);
      resetGitCommandLog();
    });

    describe('reported permission levels and the spawn cap (#2228)', () => {
      async function hook(level: string): Promise<void> {
        mockResolveOrchestrator.mockResolvedValue({
          parseHookEvent: vi.fn(() => ({ ...mockNormalized, permissionLevel: level })),
          toolVerb: vi.fn(),
        });
        await postToServer(port, '/hook/agent-1', { hook_event_name: 'PreToolUse' }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      }
      const access = () => realRegistry.get('agent-1')?.launchAccess;

      beforeEach(() => {
        realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      });
      afterEach(() => realRegistry.untrack('agent-1'));

      it('a hook can\'t raise above the spawn cap', async () => {
        realRegistry.setLaunchCap('agent-1', { freeAgentMode: false, permissionMode: 'skip-all' });
        // The agent's own shell posts a forged bypassPermissions hook.
        await hook('full_access');
        expect(accessLevelOf(access())).toBe('standard');
        // Nor can a second cap be set after spawn.
        realRegistry.setLaunchCap('agent-1', { freeAgentMode: true, permissionMode: 'skip-all' });
        await hook('full_access');
        expect(accessLevelOf(access())).toBe('standard');
      });

      it('a hook lowers the record and restores it up to the cap', async () => {
        realRegistry.setLaunchCap('agent-1', { freeAgentMode: true, permissionMode: 'skip-all' });
        await hook('plan');
        expect(accessLevelOf(access())).toBe('standard');
        await hook('auto');
        expect(accessLevelOf(access())).toBe('auto');
        await hook('full_access');
        expect(accessLevelOf(access())).toBe('bypass');
      });

      it('leaves a chat agent\'s level to its driver events', async () => {
        realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'chat', nonce: VALID_NONCE });
        realRegistry.setLaunchCap('agent-1', { freeAgentMode: true, permissionMode: 'skip-all' });
        await hook('plan');
        expect(accessLevelOf(access())).toBe('bypass');
      });
    });

    it('decodes multi-byte UTF-8 characters split across request chunks', async () => {
      const parseHookEvent = vi.fn(() => mockNormalized);
      mockResolveOrchestrator.mockResolvedValue({ parseHookEvent, toolVerb: vi.fn() });

      const data = Buffer.from(JSON.stringify({ hook_event_name: 'PreToolUse', tool_input: { command: 'echo €🎉' } }));
      const splitAt = data.indexOf(Buffer.from('🎉')) + 2;
      await postSplitBody(port, '/hook/agent-1', data, splitAt, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(parseHookEvent).toHaveBeenCalledWith(
        expect.objectContaining({ tool_input: { command: 'echo €🎉' } }),
      );
    });

    it('resolves orchestrator with correct project path', async () => {
      await postToServer(port, '/hook/agent-1', { hook_event_name: 'Stop' }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockResolveOrchestrator).toHaveBeenCalledWith('/my/project', 'claude-code');
    });

    it('injects event hint from URL path when hook_event_name is missing (GHCP format)', async () => {
      const parseHookEvent = vi.fn((raw: Record<string, unknown>) => ({
        kind: 'pre_tool' as const,
        toolName: raw.toolName as string,
        toolInput: undefined,
        message: undefined,
      }));
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent,
        toolVerb: vi.fn(() => 'Running command'),
      });

      // POST to /hook/{agentId}/{eventHint} — simulates GHCP hook that doesn't include hook_event_name
      await postToServer(port, '/hook/agent-1/preToolUse', {
        toolName: 'shell',
        toolArgs: '{"command": "ls"}',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      // parseHookEvent should receive the injected hook_event_name
      expect(parseHookEvent).toHaveBeenCalledWith(
        expect.objectContaining({ hook_event_name: 'preToolUse', toolName: 'shell' })
      );
      expect(mockSend).toHaveBeenCalledWith(
        'agent:hook-event',
        'agent-1',
        expect.objectContaining({ kind: 'pre_tool', toolName: 'shell' })
      );
    });

    it('delivers Copilot agentStop hints as one completed Actions event per prompt', async () => {
      mockGetAgentOrchestrator.mockReturnValue('copilot-cli');
      mockResolveOrchestrator.mockResolvedValue(new CopilotCliProvider());
      const events: AppEvent[] = [];
      const off = onAppEvent((event) => events.push(event));
      forgetHookTurn('agent-1');
      const post = (event: string, payload: Record<string, unknown> = {}) =>
        postToServer(port, `/hook/agent-1/${event}`, {
          sessionId: 'session-1', timestamp: Date.now(), cwd: '/my/project', ...payload,
        }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      try {
        await post('userPromptSubmitted', { prompt: 'first' });
        await post('errorOccurred', { error: 'recoverable', recoverable: true });
        await post('sessionEnd', { reason: 'complete' });
        await post('agentStop', { stopReason: 'end_turn' });
        await post('agentStop', { stopReason: 'end_turn' });
        await post('userPromptSubmitted', { prompt: 'second' });
        await post('agentStop', { stopReason: 'end_turn' });
        expect(events.map((event) => event.type)).toEqual([
          'turn.started', 'turn.ended', 'turn.started', 'turn.ended',
        ]);
        expect(events.filter((event) => event.type === 'turn.ended')).toEqual([
          expect.objectContaining({ agentId: 'agent-1', via: 'hook', outcome: 'completed' }),
          expect.objectContaining({ agentId: 'agent-1', via: 'hook', outcome: 'completed' }),
        ]);
      } finally {
        off();
        forgetHookTurn('agent-1');
      }
    });

    it('keeps the first session id of a run when its hooks report another', async () => {
      const { clearHookSessionIds, takeHookSessionId } = await import('./hook-session-ids');
      clearHookSessionIds();
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code',
        parseHookEvent: (raw: { session_id: string }) => ({ kind: 'pre_tool', toolName: 'Bash', sessionId: raw.session_id, keepsFirstSessionId: true }),
      });
      for (const session_id of ['own', 'other']) await postToServer(port, '/hook/agent-1', { session_id }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      expect(takeHookSessionId('agent-1', 'claude-code', 0)).toBe('own');

      const KINDS: Record<string, string> = { UserPromptSubmit: 'notification', Notification: 'notification', PreToolUse: 'pre_tool', Stop: 'stop' };
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code',
        parseHookEvent: (raw: { session_id: string; hook_event_name: string }) => ({ kind: KINDS[raw.hook_event_name], sessionId: raw.session_id, keepsFirstSessionId: true }),
      });
      const post = (hook_event_name: string, session_id: string) => postToServer(port, '/hook/agent-1', { hook_event_name, session_id }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      for (const [event, id] of [['UserPromptSubmit', 'own'], ['PreToolUse', 'own'], ['UserPromptSubmit', 'nested'], ['Stop', 'nested'], ['UserPromptSubmit', 'nested-2'],
        ['Stop', 'own'], ['Notification', 'own'], ['UserPromptSubmit', 'after-clear'], ['PreToolUse', 'after-clear']]) await post(event, id);
      expect(takeHookSessionId('agent-1', 'claude-code', 0)).toBe('after-clear');
    });

    it('does not override existing hook_event_name with URL hint', async () => {
      const parseHookEvent = vi.fn(() => mockNormalized);
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent,
        toolVerb: vi.fn(() => 'Running command'),
      });

      // URL says postToolUse, but payload says PreToolUse — payload wins
      await postToServer(port, '/hook/agent-1/postToolUse', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(parseHookEvent).toHaveBeenCalledWith(
        expect.objectContaining({ hook_event_name: 'PreToolUse' })
      );
    });

    it('uses fallback verb when provider returns undefined', async () => {
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'pre_tool',
          toolName: 'CustomTool',
        })),
        toolVerb: vi.fn(() => undefined),
      });

      await postToServer(port, '/hook/agent-1', { hook_event_name: 'PreToolUse', tool_name: 'CustomTool' }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockSend).toHaveBeenCalledWith(
        'agent:hook-event',
        'agent-1',
        expect.objectContaining({
          toolVerb: 'Using CustomTool',
        })
      );
    });

    it('rejects events with wrong nonce', async () => {
      const status = await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
      }, { 'X-Clubhouse-Nonce': 'wrong-nonce' });

      expect(status).toBe(200);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      ['of the same length', `${VALID_NONCE.slice(0, -1)}x`],
      ['that is only a prefix', VALID_NONCE.slice(0, -1)],
      ['that is empty', ''],
    ])('rejects a wrong nonce %s', async (_case, nonce) => {
      const status = await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
      }, { 'X-Clubhouse-Nonce': nonce });

      expect(status).toBe(200);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('rejects events with missing nonce', async () => {
      const status = await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
      });

      expect(status).toBe(200);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('rejects events when agent has no nonce registered', async () => {
      delete realRegistry.get('agent-1')!.nonce;
      const status = await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
      });

      expect(status).toBe(200);
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockAppLog).toHaveBeenCalledWith(
        'core:hook-server', 'warn', 'Rejected hook event — no nonce registered for agent',
        expect.objectContaining({ meta: { agentId: 'agent-1' } }),
      );
    });
  });

  describe('unknown agent events are discarded', () => {
    beforeEach(() => {
      mockGetAgentProjectPath.mockReturnValue(undefined);
    });

    it('returns 200 but does not forward event to renderer', async () => {
      const status = await postToServer(port, '/hook/unknown-agent', {
        hook_event_name: 'Stop',
        message: 'finished',
      });

      expect(status).toBe(200);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('silently discards pre_tool events from untracked agents', async () => {
      const status = await postToServer(port, '/hook/x', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
      });

      expect(status).toBe(200);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('body size limit', () => {
    it('returns 413 for requests exceeding 1MB', async () => {
      const status = await new Promise<number>((resolve, _reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: '/hook/agent-1',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }, (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        });
        req.on('error', () => {
          // Connection may be destroyed before we get a response
          resolve(413);
        });
        // Send just over 1MB of data
        const chunk = Buffer.alloc(64 * 1024, 'x');
        for (let i = 0; i < 17; i++) {
          req.write(chunk);
        }
        req.end();
      });

      expect(status).toBe(413);
    });

    it('accepts requests under 1MB', async () => {
      mockGetAgentProjectPath.mockReturnValue(undefined);
      const status = await postToServer(port, '/hook/agent-1', { hook_event_name: 'Stop' });
      expect(status).toBe(200);
    });
  });

  describe('error handling', () => {
    it('ignores malformed JSON without crashing', async () => {
      // Send raw string that's not JSON
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: '/hook/agent-1',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }, (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        });
        req.on('error', reject);
        req.write('not json at all');
        req.end();
      });

      expect(status).toBe(200); // Still returns 200

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('handles no BrowserWindow gracefully', async () => {
      mockGetAgentProjectPath.mockReturnValue(undefined);
      mockGetAllWindows.mockReturnValue([]);

      const status = await postToServer(port, '/hook/agent-1', { hook_event_name: 'Stop' });
      expect(status).toBe(200);

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('handles parseHookEvent throwing an error', async () => {
      const VALID_NONCE = 'parse-error-nonce';
      mockGetAgentProjectPath.mockReturnValue('/my/project');
      mockGetAgentOrchestrator.mockReturnValue('claude-code');
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => { throw new Error('Parse error'); }),
        toolVerb: vi.fn(),
      });

      const status = await postToServer(port, '/hook/agent-1', { hook_event_name: 'PreToolUse' }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      expect(status).toBe(200);

      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('permission request handling', () => {
    const VALID_NONCE = 'perm-nonce';

    beforeEach(() => {
      mockGetAgentProjectPath.mockReturnValue('/my/project');
      mockGetAgentOrchestrator.mockReturnValue('claude-code');
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
    });

    afterEach(() => {
      realRegistry.untrack('agent-1');
    });

    it.each([
      ['pty', 'absent'], ['pty', 'replaced'], ['pty', 'nonce'], ['pty', 'missing nonce'], ['pty', 'unknown'],
      ['headless', 'absent'], ['headless', 'replaced'], ['headless', 'nonce'], ['headless', 'missing nonce'],
      ['headless', 'unknown'], ['headless', 'runtime change'], ['chat', 'chat owner'],
    ] as const)('requires current ordinary permission admission (%s, %s)', async (runtime, change) => {
      realRegistry.setRuntime('agent-1', runtime);
      const canary = 'synthetic-hook-prompt';
      const telemetry = vi.spyOn(signals, 'recordHookEvent');
      const decisions = vi.spyOn(signals, 'recordPermission');
      const events: AppEvent[] = [];
      const off = onAppEvent(event => events.push(event));
      const admission = vi.spyOn(installationDelivery, 'require');
      try {
        if (change === 'unknown') admission.mockImplementation(() => { throw new Error(canary); });
        mockResolveOrchestrator.mockImplementationOnce(async () => {
          await Promise.resolve();
          if (change === 'absent') realRegistry.untrack('agent-1');
          if (change === 'replaced') realRegistry.register('agent-1', { ...realRegistry.get('agent-1')! });
          if (change === 'nonce') realRegistry.get('agent-1')!.nonce = 'new';
          if (change === 'missing nonce') delete realRegistry.get('agent-1')!.nonce;
          if (change === 'runtime change') realRegistry.setRuntime('agent-1', 'pty');
          return { id: 'claude-code', parseHookEvent: () => ({ kind: 'permission_request', toolName: canary, message: canary }) };
        });
        const response = await postToServerWithBody(port, '/hook/agent-1', { hook_event_name: 'PermissionRequest' },
          { 'X-Clubhouse-Nonce': VALID_NONCE });
        expect(JSON.parse(response.body).hookSpecificOutput.permissionDecision).toBe('deny');
        expect([telemetry, decisions, mockSend, mockEmitHookEvent, mockCreatePermission].map(fn => fn.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
        expect(events).toEqual([]);
        expect(JSON.stringify(mockAppLog.mock.calls)).not.toContain(canary);
      } finally {
        off();
        admission.mockRestore();
        telemetry.mockRestore();
        decisions.mockRestore();
      }
    });

    it.each(['pty', 'headless'] as const)('rejects a %s agent untracked before the POST before resolving its provider', async runtime => {
      realRegistry.setRuntime('agent-1', runtime);
      realRegistry.untrack('agent-1');
      const canary = 'synthetic-untracked-hook-prompt';
      const telemetry = vi.spyOn(signals, 'recordHookEvent');
      const decisions = vi.spyOn(signals, 'recordPermission');
      const admission = vi.spyOn(installationDelivery, 'require');
      const events: AppEvent[] = [];
      const off = onAppEvent(event => events.push(event));
      try {
        mockAppLog.mockClear();
        const response = await postToServerWithBody(port, '/hook/agent-1', {
          hook_event_name: 'PermissionRequest', tool_input: { command: canary },
        }, { 'X-Clubhouse-Nonce': VALID_NONCE });
        // The native hook transport acknowledges ignored requests; nonce refusal has no decision body.
        expect(response).toEqual({ status: 200, body: '' });
        expect([mockResolveOrchestrator, admission, telemetry, decisions, mockSend, mockEmitHookEvent, mockCreatePermission]
          .map(fn => fn.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0, 0]);
        expect(events).toEqual([]);
        expect(mockAppLog.mock.calls).toEqual([[
          'core:hook-server', 'warn', 'Rejected hook event — no nonce registered for agent', { meta: { agentId: 'agent-1' } },
        ]]);
        expect(JSON.stringify(mockAppLog.mock.calls)).not.toContain(canary);
        expect(JSON.stringify(mockAppLog.mock.calls)).not.toContain(VALID_NONCE);
      } finally {
        off();
        admission.mockRestore();
        telemetry.mockRestore();
        decisions.mockRestore();
      }
    });

    it.each(['replaced', 'untracked', 'nonce'])('checks the admitted hook again at enqueue (%s)', async change => {
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code', parseHookEvent: () => ({ kind: 'permission_request', toolName: 'fixture' }), toolVerb: vi.fn(),
      });
      const events: AppEvent[] = [];
      const off = onAppEvent(event => {
        events.push(event);
        if (change === 'replaced') realRegistry.register('agent-1', { ...realRegistry.get('agent-1')! });
        if (change === 'untracked') realRegistry.untrack('agent-1');
        if (change === 'nonce') realRegistry.setNonce('agent-1', 'changed');
      });
      const response = await postToServerWithBody(port, '/hook/agent-1', { hook_event_name: 'PermissionRequest' },
        { 'X-Clubhouse-Nonce': VALID_NONCE }).finally(off);
      expect(events.map(event => event.type)).toEqual(['agent.waiting']);
      expect(JSON.parse(response.body)).toEqual({ hookSpecificOutput: { permissionDecision: 'deny' } });
      expect(mockCreatePermission).not.toHaveBeenCalled();
      expect(mockEmitHookEvent).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls.map(([channel]) => channel)).toEqual(['agent:hook-event']);
      forgetHookTurn('agent-1');
    });

    it.each(['pty', 'headless'] as const)('holds the %s permission_request until the queued decision resolves with allow', async runtime => {
      realRegistry.setRuntime('agent-1', runtime);
      let resolveDecision!: (value: string) => void;
      const decisionPromise = new Promise<string>((resolve) => { resolveDecision = resolve; });

      mockCreatePermission.mockReturnValue({
        requestId: 'req-1',
        decision: decisionPromise,
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Bash',
          toolInput: { command: 'rm -rf /' },
          message: 'Allow dangerous command?',
        })),
        toolVerb: vi.fn(() => 'Running command'),
      });

      // Start the request — it should block until we resolve
      const responsePromise = postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      // Wait for the real HTTP handler to reach the held decision.
      await vi.waitFor(() => expect(mockCreatePermission).toHaveBeenCalled(), { interval: 1 });

      // Verify createPermission was called
      expect(mockCreatePermission).toHaveBeenCalledWith(
        'agent-1',
        'Bash',
        { command: 'rm -rf /' },
        'Allow dangerous command?',
      );

      // Resolve the decision
      resolveDecision('allow');
      const response = await responsePromise;

      expect(response.status).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.hookSpecificOutput.permissionDecision).toBe('allow');
    });

    it('returns deny decision when permission is denied', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-2',
        decision: Promise.resolve('deny'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Bash',
          toolInput: undefined,
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Running command'),
      });

      const response = await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      const body = JSON.parse(response.body);
      expect(body.hookSpecificOutput.permissionDecision).toBe('deny');
      // Answered from Clubhouse: the agent no longer waits on the person (#5482).
      expect(isHookWaiting('agent-1')).toBe(false);
    });

    it('returns "ask" fallback when permission times out', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-3',
        decision: Promise.resolve('timeout'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Write',
          toolInput: { path: '/tmp/test' },
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Writing file'),
      });

      const response = await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      const body = JSON.parse(response.body);
      expect(body.hookSpecificOutput.permissionDecision).toBe('ask');
      // The CLI now asks in its own terminal, so the wait goes on.
      expect(isHookWaiting('agent-1')).toBe(true);
    });

    it('uses "unknown" as tool name when normalized event has no toolName', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-4',
        decision: Promise.resolve('allow'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: undefined,
          toolInput: undefined,
          message: undefined,
        })),
        toolVerb: vi.fn(() => undefined),
      });

      await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockCreatePermission).toHaveBeenCalledWith(
        'agent-1',
        'unknown',
        undefined,
        undefined,
      );
    });

    // ── Desktop approve/deny path (issue #1553) ──────────────────────
    it('broadcasts the pending permission with its requestId so the desktop can resolve it', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-desktop-1',
        decision: new Promise(() => { /* stays pending */ }),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Skill',
          toolInput: { skill: 'deploy' },
          message: 'Run the deploy skill?',
        })),
        toolVerb: vi.fn(() => 'Running skill'),
      });

      postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      await vi.waitFor(() => expect(mockCreatePermission).toHaveBeenCalled(), { interval: 1 });

      // The generic hook event carries no requestId — this one must.
      expect(mockSend).toHaveBeenCalledWith(
        'agent:permission-pending',
        'agent-1',
        expect.objectContaining({
          requestId: 'req-desktop-1',
          agentId: 'agent-1',
          toolName: 'Skill',
          toolInput: { skill: 'deploy' },
          message: 'Run the deploy skill?',
          timeoutMs: 110_000,
        }),
      );
    });

    it('broadcasts permission-settled when a decision arrives', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-desktop-2',
        decision: Promise.resolve('allow'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request', toolName: 'Skill', toolInput: undefined, message: undefined,
        })),
        toolVerb: vi.fn(() => 'Running skill'),
      });

      await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockSend).toHaveBeenCalledWith(
        'agent:permission-settled',
        'agent-1',
        { requestId: 'req-desktop-2', agentId: 'agent-1', decision: 'allow' },
      );
    });

    it('broadcasts permission-settled with the ask fallback on timeout', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-desktop-3',
        decision: Promise.resolve('timeout'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request', toolName: 'AskUserQuestion', toolInput: undefined, message: undefined,
        })),
        toolVerb: vi.fn(() => 'Asking'),
      });

      await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      // The prompt must clear even when nobody answered, or the UI keeps a
      // dead prompt for a request the orchestrator has already given up on.
      expect(mockSend).toHaveBeenCalledWith(
        'agent:permission-settled',
        'agent-1',
        { requestId: 'req-desktop-3', agentId: 'agent-1', decision: 'ask' },
      );
    });

    // #4448: the agent can be stopped while its permission is still held. The
    // release then settles after the exit, and a hook event would read as a wake.
    it.each([
      ['its registration was removed', () => realRegistry.untrack('agent-1')],
      ['it was started again', () => realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE })],
    ])('settles the prompt but sends no hook event once %s', async (_why, change) => {
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      let release!: (value: string) => void;
      mockCreatePermission.mockReturnValue({
        requestId: 'req-gone',
        decision: new Promise<string>((resolve) => { release = resolve; }),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({ kind: 'permission_request', toolName: 'Bash' })),
        toolVerb: vi.fn(() => 'Running command'),
      });
      try {
        const response = postToServerWithBody(port, '/hook/agent-1', {
          hook_event_name: 'PermissionRequest',
        }, { 'X-Clubhouse-Nonce': VALID_NONCE });
        await vi.waitFor(() => expect(mockCreatePermission).toHaveBeenCalled(), { interval: 1 });
        mockSend.mockClear();
        mockEmitHookEvent.mockClear();

        change();
        release('timeout');
        expect(JSON.parse((await response).body).hookSpecificOutput.permissionDecision).toBe('ask');

        expect(mockSend).toHaveBeenCalledWith(
          'agent:permission-settled',
          'agent-1',
          { requestId: 'req-gone', agentId: 'agent-1', decision: 'ask' },
        );
        expect(mockSend).not.toHaveBeenCalledWith('agent:hook-event', expect.anything(), expect.anything());
        expect(mockEmitHookEvent).not.toHaveBeenCalled();
      } finally {
        realRegistry.untrack('agent-1');
      }
    });

    it('broadcasts permission_resolved after allow decision', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-resolved-allow',
        decision: Promise.resolve('allow'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Bash',
          toolInput: undefined,
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Running command'),
      });

      await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      // After decision resolves, a permission_resolved event should be broadcast
      expect(mockSend).toHaveBeenCalledWith(
        'agent:hook-event',
        'agent-1',
        expect.objectContaining({ kind: 'permission_resolved', toolName: 'Bash', message: 'allow' }),
      );
      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'agent-1',
        expect.objectContaining({ kind: 'permission_resolved', message: 'allow' }),
      );
    });

    it('broadcasts permission_resolved after deny decision', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-resolved-deny',
        decision: Promise.resolve('deny'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Write',
          toolInput: undefined,
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Writing file'),
      });

      await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockSend).toHaveBeenCalledWith(
        'agent:hook-event',
        'agent-1',
        expect.objectContaining({ kind: 'permission_resolved', toolName: 'Write', message: 'deny' }),
      );
    });

    it('keeps a terminal waiting for input when the 110 s hook window returns ask', async () => {
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      mockCreatePermission.mockImplementation(() => {
        now += 110_000;
        return { requestId: 'req-resolved-timeout', decision: Promise.resolve('timeout') };
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({ kind: 'permission_request', toolName: 'Bash' })),
        toolVerb: vi.fn(() => 'Running command'),
      });
      try {
        const response = await postToServerWithBody(port, '/hook/agent-1', {
          hook_event_name: 'PermissionRequest',
        }, { 'X-Clubhouse-Nonce': VALID_NONCE });
        expect(JSON.parse(response.body).hookSpecificOutput.permissionDecision).toBe('ask');
        expect(terminalPromptState.get('agent-1')).toMatchObject({ state: 'waiting_input', terminalPrompt: { kind: 'permission' } });
        expect(mockSend).toHaveBeenCalledWith('agent:hook-event', 'agent-1', expect.objectContaining({
          kind: 'permission_resolved', message: 'ask', terminalPrompt: { state: 'waiting_input', kind: 'permission', label: 'Permission required in terminal' },
        }));
        expect(mockEmitHookEvent).toHaveBeenCalledWith('agent-1', expect.objectContaining({ terminalPrompt: expect.objectContaining({ kind: 'permission' }) }));
      } finally {
        realRegistry.untrack('agent-1');
        clock.mockRestore();
      }
    });

    it('keeps the wait when one request is allowed and another then falls back to the CLI prompt (#5482)', async () => {
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const answers: Array<(result: string) => void> = [];
      mockCreatePermission.mockImplementation(() => ({
        requestId: `req-two-${answers.length}`,
        decision: new Promise<string>((resolve) => { answers.push(resolve); }),
      }));
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({ kind: 'permission_request', toolName: 'Bash' })),
        toolVerb: vi.fn(() => 'Running command'),
      });
      const request = () => postToServerWithBody(port, '/hook/agent-1', { hook_event_name: 'PermissionRequest' }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      try {
        const first = request();
        await vi.waitFor(() => expect(answers).toHaveLength(1));
        const second = request();
        await vi.waitFor(() => expect(answers).toHaveLength(2));
        answers[0]('allow');
        await first;
        now += 110_000;
        answers[1]('timeout');
        await second;
        expect(isHookWaiting('agent-1')).toBe(true);
      } finally {
        realRegistry.untrack('agent-1');
        clock.mockRestore();
      }
    });

    it('withdraws a request whose hook connection the CLI closed, and waits for its screen', async () => {
      let settle!: (result: string) => void;
      mockCreatePermission.mockReturnValue({ requestId: 'req-closed', decision: new Promise<string>((resolve) => { settle = resolve; }) });
      mockCancelPermission.mockReset();
      mockCancelPermission.mockImplementation(() => { settle('timeout'); return true; });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({ kind: 'permission_request', toolName: 'Bash' })), toolVerb: vi.fn(),
      });
      const req = http.request({ hostname: '127.0.0.1', port, path: '/hook/agent-1', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Clubhouse-Nonce': VALID_NONCE } });
      req.on('error', () => { /* closed below */ });
      req.end(JSON.stringify({ hook_event_name: 'PermissionRequest' }));
      try {
        await vi.waitFor(() => expect(mockCreatePermission).toHaveBeenCalled());
        expect(mockCancelPermission).not.toHaveBeenCalled();
        req.destroy();
        await vi.waitFor(() => expect(mockCancelPermission).toHaveBeenCalledWith('req-closed', 'hook_closed', 'agent-1'));
        // The prompt itself may still be open.
        await vi.waitFor(() => expect(terminalPromptState.isWaiting('agent-1')).toBe(true));
      } finally { terminalPromptState.clear('agent-1'); }
    });

    it('does not withdraw a request that was answered', async () => {
      mockCancelPermission.mockReset();
      mockCreatePermission.mockReturnValue({ requestId: 'req-done', decision: Promise.resolve('allow') });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({ kind: 'permission_request', toolName: 'Bash' })), toolVerb: vi.fn(),
      });
      await postToServerWithBody(port, '/hook/agent-1', { hook_event_name: 'PermissionRequest' }, { 'X-Clubhouse-Nonce': VALID_NONCE, Connection: 'close' });
      expect(mockCancelPermission).not.toHaveBeenCalled();
      expect(terminalPromptState.isWaiting('agent-1')).toBe(false);
    });

    describe('when the turn that asked is over before the request is answered', () => {
      const asked = 1_000_000;
      let now = asked;
      let settle: (result: string) => void;
      const post = (body: Record<string, unknown>) => postToServerWithBody(port, '/hook/agent-1', body, { 'X-Clubhouse-Nonce': VALID_NONCE });
      beforeEach(() => {
        now = asked;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
        mockCancelPermission.mockReset();
        mockCreatePermission.mockReset();
        mockCreatePermission.mockImplementation(() => ({ requestId: 'req-late', decision: new Promise<string>((resolve) => { settle = resolve; }) }));
        mockResolveOrchestrator.mockResolvedValue({
          parseHookEvent: vi.fn((raw: { hook_event_name: string }) => (raw.hook_event_name === 'Stop'
            ? { kind: 'stop' } : { kind: 'permission_request', toolName: 'Bash' })),
          toolVerb: vi.fn(() => 'Running command'),
        });
      });
      afterEach(() => { vi.mocked(Date.now).mockRestore(); realRegistry.untrack('agent-1'); terminalPromptState.clear('agent-1'); });

      it('withdraws the request, and does not record a wait at its deadline', async () => {
        const request = post({ hook_event_name: 'PermissionRequest' });
        await vi.waitFor(() => expect(mockCreatePermission).toHaveBeenCalled());
        now += 5_000;
        await post({ hook_event_name: 'Stop' });
        expect(mockCancelPermission).toHaveBeenCalledWith('req-late', 'turn_moved_on', 'agent-1');
        now = asked + 110_000;
        settle('timeout');
        await request;
        expect(terminalPromptState.isWaiting('agent-1')).toBe(false);
        expect(isHookWaiting('agent-1')).toBe(false);
      });

      it('keeps a subagent\'s request, which can outlast the turn', async () => {
        const request = post({ hook_event_name: 'PermissionRequest', agent_id: 'sub-1' });
        await vi.waitFor(() => expect(mockCreatePermission).toHaveBeenCalled());
        now += 5_000;
        await post({ hook_event_name: 'Stop' });
        expect(mockCancelPermission).not.toHaveBeenCalled();
        settle('allow');
        expect(JSON.parse((await request).body).hookSpecificOutput.permissionDecision).toBe('allow');
      });

      it('records a subagent\'s wait at its deadline, although the agent\'s turn is over', async () => {
        const request = post({ hook_event_name: 'PermissionRequest', agent_id: 'sub-1' });
        await vi.waitFor(() => expect(mockCreatePermission).toHaveBeenCalled());
        now += 5_000;
        await post({ hook_event_name: 'Stop' });
        now = asked + 110_000;
        settle('timeout');
        await request;
        expect(terminalPromptState.isWaiting('agent-1')).toBe(true);
      });
    });

    it('keeps an open prompt while the agent or a subagent uses other tools, until it leaves the screen', async () => {
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn((raw: { tool_name: string }) => ({ kind: 'pre_tool', toolName: raw.tool_name })), toolVerb: vi.fn(),
      });
      const tool = (body: Record<string, unknown>) => postToServerWithBody(port, '/hook/agent-1', { hook_event_name: 'PreToolUse', ...body }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      try {
        await tool({ tool_name: 'AskUserQuestion', tool_use_id: 'q1' });
        terminalPromptState.observe('agent-1', 'claude-code', 'Do you want to proceed?\n❯ 1. Yes\n  2. No');
        await tool({ tool_name: 'Bash', tool_use_id: 'b1', agent_id: 'sub-1' });
        expect(terminalPromptState.get('agent-1')).toBeDefined();
        await tool({ tool_name: 'Bash', tool_use_id: 'b2' });
        expect(terminalPromptState.get('agent-1')).toBeDefined();
        expect(isHookWaiting('agent-1')).toBe(true);
      } finally { realRegistry.untrack('agent-1'); }
    });

    it('does not treat withdrawal before the deadline as a CLI prompt', async () => {
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      mockCreatePermission.mockReturnValue({ requestId: 'withdrawn', decision: Promise.resolve('timeout') });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({ kind: 'permission_request', toolName: 'Bash' })), toolVerb: vi.fn(),
      });
      try {
        await postToServerWithBody(port, '/hook/agent-1', {}, { 'X-Clubhouse-Nonce': VALID_NONCE });
        expect(terminalPromptState.get('agent-1')).toBeUndefined();
      } finally { realRegistry.untrack('agent-1'); }
    });

    it('broadcasts hook event to renderer before holding for permission', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-5',
        decision: Promise.resolve('allow'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Bash',
          toolInput: undefined,
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Running command'),
      });

      await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      // Should broadcast the event before holding for permission
      expect(mockSend).toHaveBeenCalledWith(
        'agent:hook-event',
        'agent-1',
        expect.objectContaining({ kind: 'permission_request', toolName: 'Bash' }),
      );
    });

    it('catches rejected decision promise without crashing', async () => {
      let rejectDecision!: (err: Error) => void;
      const decisionPromise = new Promise<string>((_resolve, reject) => { rejectDecision = reject; });

      mockCreatePermission.mockReturnValue({
        requestId: 'req-err',
        decision: decisionPromise,
      });
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Bash',
          toolInput: undefined,
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Running command'),
      });

      // Fire the request but don't wait for a full response — the rejected
      // decision means the server may close the connection unexpectedly.
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/hook/agent-1',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Clubhouse-Nonce': VALID_NONCE,
        },
      });
      req.on('error', () => { /* expected — connection may reset */ });
      req.on('response', (res) => { res.resume(); });
      const data = JSON.stringify({ hook_event_name: 'PermissionRequest' });
      req.write(data);
      req.end();

      // The handler attaches its decision rejection path in this same turn.
      await vi.waitFor(() => expect(mockCreatePermission).toHaveBeenCalled(), { interval: 1 });
      rejectDecision(new Error('connection closed'));
      await vi.waitFor(() => expect(mockAppLog).toHaveBeenCalledWith(
        'core:hook-server', 'error', 'Permission decision promise rejected',
        expect.objectContaining({
          meta: expect.objectContaining({ agentId: 'agent-1', error: 'connection closed' }),
        }),
      ), { interval: 1 });
    });
  });

  describe('parseHookEvent returning null', () => {
    const VALID_NONCE = 'null-nonce';

    beforeEach(() => {
      mockGetAgentProjectPath.mockReturnValue('/my/project');
      mockGetAgentOrchestrator.mockReturnValue('claude-code');
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
    });

    it('returns 200 but does not broadcast when parseHookEvent returns null', async () => {
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => null),
        toolVerb: vi.fn(),
      });

      const status = await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'UnknownEvent',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(status).toBe(200);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('does not call toolVerb when parseHookEvent returns null', async () => {
      const mockToolVerb = vi.fn();
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => null),
        toolVerb: mockToolVerb,
      });

      await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'SomeEvent',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockToolVerb).not.toHaveBeenCalled();
    });
  });

  describe('waitReady edge cases', () => {
    it('rejects when server has not been started', async () => {
      stop(); // Make sure server is stopped
      // Need to re-import to get a fresh module state — but since we share
      // module state, just verify the rejection
      // The server was stopped in this test, so waitReady should reject
      // after stop() sets readyPromise to null
      await expect(waitReady()).rejects.toThrow('Hook server not started');
    });
  });

  describe('hook event observability', () => {
    const VALID_NONCE = 'log-nonce';

    beforeEach(() => {
      mockGetAgentProjectPath.mockReturnValue('/my/project');
      mockGetAgentOrchestrator.mockReturnValue('claude-code');
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
    });

    afterEach(() => {
      realRegistry.untrack('agent-1');
    });

    it('logs each received hook event at DEBUG, not INFO (#1927)', async () => {
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code',
        parseHookEvent: vi.fn(() => ({
          kind: 'pre_tool',
          toolName: 'Bash',
          toolInput: { command: 'ls' },
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Running command'),
      });

      await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockAppLog).toHaveBeenCalledWith(
        'core:hook-server', 'debug', 'Hook event received',
        expect.objectContaining({
          meta: expect.objectContaining({
            agentId: 'agent-1',
            kind: 'pre_tool',
            toolName: 'Bash',
            orchestrator: 'claude-code',
          }),
        }),
      );
      expect(mockAppLog).not.toHaveBeenCalledWith('core:hook-server', 'info', 'Hook event received', expect.anything());
    });

    it('logs WARN when parseHookEvent returns null (unknown event)', async () => {
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code',
        parseHookEvent: vi.fn(() => null),
        toolVerb: vi.fn(),
      });

      await postToServer(port, '/hook/agent-1/UnknownEvent', {
        hook_event_name: 'UnknownEvent',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockAppLog).toHaveBeenCalledWith(
        'core:hook-server', 'warn', 'Hook event ignored (unknown event for orchestrator)',
        expect.objectContaining({
          meta: expect.objectContaining({
            agentId: 'agent-1',
            rawEventName: 'UnknownEvent',
          }),
        }),
      );
    });

    it('logs WARN when agent has no project path registered', async () => {
      mockGetAgentProjectPath.mockReturnValue(undefined);

      await postToServer(port, '/hook/orphan-agent/preToolUse', {
        tool_name: 'Bash',
      });

      expect(mockAppLog).toHaveBeenCalledWith(
        'core:hook-server', 'warn', 'Hook event ignored (no project path for agent)',
        expect.objectContaining({
          meta: expect.objectContaining({
            agentId: 'orphan-agent',
            eventHint: 'preToolUse',
          }),
        }),
      );
    });

    it('logs INFO when permission decision is sent back to the orchestrator', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-log-1',
        decision: Promise.resolve('allow'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code',
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Bash',
          toolInput: undefined,
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Running command'),
      });

      await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockAppLog).toHaveBeenCalledWith(
        'core:hook-server', 'info', 'Permission hook decision sent to orchestrator',
        expect.objectContaining({
          meta: expect.objectContaining({
            agentId: 'agent-1',
            requestId: 'req-log-1',
            decision: 'allow',
            queueResult: 'allow',
          }),
        }),
      );
    });

    it('maps queue timeout to ask in the decision-sent log', async () => {
      mockCreatePermission.mockReturnValue({
        requestId: 'req-log-2',
        decision: Promise.resolve('timeout'),
      });
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code',
        parseHookEvent: vi.fn(() => ({
          kind: 'permission_request',
          toolName: 'Write',
          toolInput: undefined,
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Writing file'),
      });

      await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockAppLog).toHaveBeenCalledWith(
        'core:hook-server', 'info', 'Permission hook decision sent to orchestrator',
        expect.objectContaining({
          meta: expect.objectContaining({
            decision: 'ask',
            queueResult: 'timeout',
          }),
        }),
      );
    });
  });

  describe('per-run hook summary (#1927)', () => {
    const VALID_NONCE = 'summary-nonce';
    const summaryCalls = () => mockAppLog.mock.calls.filter((c: unknown[]) => c[2] === 'Hook event summary');
    let kind = 'pre_tool';

    beforeEach(() => {
      kind = 'pre_tool';
      mockGetAgentProjectPath.mockReturnValue('/my/project');
      mockGetAgentOrchestrator.mockReturnValue('claude-code');
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code',
        parseHookEvent: vi.fn(() => ({ kind, toolName: 'Bash', toolInput: { command: 'cat secret.txt' }, message: 'a hook body' })),
        toolVerb: vi.fn(() => 'Running command'),
      });
    });

    afterEach(() => {
      vi.useRealTimers();
      realRegistry.untrack('agent-1');
    });

    async function send(k: string, agentId = 'agent-1'): Promise<void> {
      kind = k;
      if (!realRegistry.get(agentId)) realRegistry.register(agentId, { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      await postToServer(port, `/hook/${agentId}`, { hook_event_name: 'X', tool_input: { command: 'cat secret.txt' } }, { 'X-Clubhouse-Nonce': VALID_NONCE });
    }

    it('writes one INFO line with counts by kind when the run ends, then forgets the agent', async () => {
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      await send('pre_tool');
      await send('post_tool');
      await send('pre_tool');
      await send('stop');
      expect(summaryCalls()).toHaveLength(0);

      realRegistry.untrack('agent-1');

      expect(summaryCalls()).toHaveLength(1);
      const [ns, level, , opts] = summaryCalls()[0];
      expect(ns).toBe('core:hook-server');
      expect(level).toBe('info');
      expect(opts.meta).toEqual({
        agentId: 'agent-1',
        orchestrator: 'claude-code',
        reason: 'run-ended',
        total: 4,
        counts: { pre_tool: 2, post_tool: 1, stop: 1 },
        durationMs: expect.any(Number),
      });
      // Metadata only: never the hook body or tool input.
      expect(JSON.stringify(opts)).not.toContain('secret');
      expect(JSON.stringify(opts)).not.toContain('a hook body');

      // State was cleared: a second end-of-run writes nothing more.
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      realRegistry.untrack('agent-1');
      expect(summaryCalls()).toHaveLength(1);
    });

    it('writes the summary when the hook stream goes quiet, and starts afresh after', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await send('pre_tool');
      await send('post_tool');

      vi.advanceTimersByTime(HOOK_SUMMARY_IDLE_MS - 1);
      expect(summaryCalls()).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(summaryCalls()).toHaveLength(1);
      expect(summaryCalls()[0][3].meta).toMatchObject({ agentId: 'agent-1', reason: 'idle', total: 2, counts: { pre_tool: 1, post_tool: 1 } });

      await send('notification');
      vi.advanceTimersByTime(HOOK_SUMMARY_IDLE_MS);
      expect(summaryCalls()).toHaveLength(2);
      expect(summaryCalls()[1][3].meta).toMatchObject({ reason: 'idle', total: 1, counts: { notification: 1 } });
    });

    it('restarts the quiet window on each event', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await send('pre_tool');
      vi.advanceTimersByTime(HOOK_SUMMARY_IDLE_MS - 10);
      await send('post_tool');
      vi.advanceTimersByTime(HOOK_SUMMARY_IDLE_MS - 10);
      expect(summaryCalls()).toHaveLength(0);
      vi.advanceTimersByTime(10);
      expect(summaryCalls()).toHaveLength(1);
      expect(summaryCalls()[0][3].meta).toMatchObject({ total: 2 });
    });

    it('keeps each agent separate and writes pending summaries when the server stops', async () => {
      await send('pre_tool', 'agent-1');
      await send('stop', 'agent-2');
      stop();
      const metas = summaryCalls().map((c: unknown[]) => (c[3] as { meta: Record<string, unknown> }).meta);
      expect(metas).toEqual(expect.arrayContaining([
        expect.objectContaining({ agentId: 'agent-1', reason: 'server-stopped', counts: { pre_tool: 1 } }),
        expect.objectContaining({ agentId: 'agent-2', reason: 'server-stopped', counts: { stop: 1 } }),
      ]));
      expect(metas).toHaveLength(2);
    });

    it('bounds the distinct kinds it counts per agent', async () => {
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      for (let i = 0; i < 20; i++) await send(`kind-${i}`);
      realRegistry.untrack('agent-1');
      const meta = summaryCalls()[0][3].meta;
      expect(Object.keys(meta.counts)).toHaveLength(17);
      expect(meta.counts.other).toBe(4);
      expect(meta.total).toBe(20);
    });

    it('writes nothing for events refused before normalization', async () => {
      await postToServer(port, '/hook/agent-1', { hook_event_name: 'X' }, { 'X-Clubhouse-Nonce': 'wrong' });
      stop();
      expect(summaryCalls()).toHaveLength(0);
    });
  });

  describe('disabled mode (escape hatch)', () => {
    const VALID_NONCE = 'disabled-nonce';

    beforeEach(() => {
      mockGetAgentProjectPath.mockReturnValue('/my/project');
      mockGetAgentOrchestrator.mockReturnValue('claude-code');
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
      mockResolveOrchestrator.mockResolvedValue({
        id: 'claude-code',
        parseHookEvent: vi.fn(() => ({ kind: 'pre_tool', toolName: 'Bash' })),
        toolVerb: vi.fn(() => 'Running command'),
      });
    });

    afterEach(() => {
      // Re-enable so other test groups aren't affected by ordering
      setEnabled(true);
    });

    it('isEnabled defaults to true', () => {
      expect(isEnabled()).toBe(true);
    });

    it('setEnabled(false) makes /hook routes return 200 immediately without dispatching', async () => {
      setEnabled(false);
      const status = await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(status).toBe(200);
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockResolveOrchestrator).not.toHaveBeenCalled();
      expect(mockCreatePermission).not.toHaveBeenCalled();
    });

    it('setEnabled(false) short-circuits permission_request hooks too', async () => {
      setEnabled(false);
      const response = await postToServerWithBody(port, '/hook/agent-1', {
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });
      expect(response.status).toBe(200);
      // Empty body — no permissionDecision, no holding response open
      expect(mockCreatePermission).not.toHaveBeenCalled();
    });

    it('setEnabled(true) restores normal processing', async () => {
      setEnabled(false);
      setEnabled(true);
      await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockSend).toHaveBeenCalled();
    });

    it('setEnabled is idempotent and only logs on actual transitions', () => {
      setEnabled(true); // already enabled — no-op
      setEnabled(false); // transition: enabled → disabled
      setEnabled(false); // already disabled — no-op
      const transitions = mockAppLog.mock.calls.filter(
        (c: unknown[]) => c[2] === 'Hook server enabled' || c[2] === 'Hook server disabled',
      );
      // One transition log: 'Hook server disabled'.  No log for the no-op
      // calls before/after.
      expect(transitions).toHaveLength(1);
      expect(transitions[0][2]).toBe('Hook server disabled');
    });
  });

  describe('annex event bus integration', () => {
    const VALID_NONCE = 'bus-nonce';

    beforeEach(() => {
      mockGetAgentProjectPath.mockReturnValue('/my/project');
      mockGetAgentOrchestrator.mockReturnValue('claude-code');
      realRegistry.register('agent-1', { projectPath: '/my/project', orchestrator: 'claude-code', runtime: 'pty', nonce: VALID_NONCE });
    });

    it('emits hook event to annex event bus', async () => {
      mockResolveOrchestrator.mockResolvedValue({
        parseHookEvent: vi.fn(() => ({
          kind: 'pre_tool',
          toolName: 'Read',
          toolInput: { path: '/tmp/file' },
          message: undefined,
        })),
        toolVerb: vi.fn(() => 'Reading file'),
      });

      await postToServer(port, '/hook/agent-1', {
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
      }, { 'X-Clubhouse-Nonce': VALID_NONCE });

      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'agent-1',
        expect.objectContaining({
          kind: 'pre_tool',
          toolName: 'Read',
          toolVerb: 'Reading file',
        }),
      );
    });
  });
});
