/** list_pending_approvals (#4011, #5871): what Needs you shows, read-only, with only the agreed fields. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingPermissionRequest } from '../../agent-runtime/chat-runtime';

interface MockChatRuntime {
  agentId: string;
  isRunning: () => boolean;
  listPendingPermissions: () => PendingPermissionRequest[];
}

const registered = vi.hoisted(() => new Map<string, { handler: (agentId: string, args: Record<string, unknown>) => Promise<unknown>; options: unknown }>());
const env = vi.hoisted(() => ({
  registrations: new Map<string, { projectPath: string; runtime: 'pty' | 'chat' | 'headless' }>(),
  names: new Map<string, string>(),
  chatRuntimes: new Map<string, MockChatRuntime>(),
  runningTerminalIds: new Set<string>(),
  knownAgents: new Map<string, { projectPath?: string; targetProjectPath?: string; controllerHelper?: true; name?: string }>(),
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp' }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('../../agent-config', () => ({ getDurableConfig: vi.fn() }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: (id: string) => env.registrations.get(id) } }));
vi.mock('../ask-first', () => ({ agentNameOf: async (id: string) => env.names.get(id) ?? id }));
vi.mock('../grant-check', () => ({ callerGrants: () => [] }));
vi.mock('../../agent-runtime', () => ({
  listChatRuntimes: () => [...env.chatRuntimes.values()],
  hasChatRuntime: (id: string) => env.chatRuntimes.has(id),
  getAgentRuntime: (id: string) => {
    const chat = env.chatRuntimes.get(id);
    if (chat) return chat;
    if (env.runningTerminalIds.has(id)) return { isRunning: () => true };
    return undefined;
  },
}));
vi.mock('../../app-event-sources', () => ({
  knownAgent: (id: string) => env.knownAgents.get(id),
  peekKnownAgentName: (id: string) => env.knownAgents.get(id)?.name,
}));
const places = vi.hoisted(() => ({ projects: [{ id: 'p1', path: '/p' }, { id: 'q1', path: '/q' }] }));
vi.mock('../../project-store', () => ({ list: async () => places.projects }));
vi.mock('../../dispatcher/dispatcher-service', () => ({ getDispatcherState: () => ({ enabled: false, running: false }), getDispatcherPath: () => '/dispatcher', getDispatcherChatPath: () => '/dispatcher-chat' }));
const remote = vi.hoisted(() => ({ caller: undefined as unknown, computers: [] as unknown[] }));
vi.mock('../../annex-agent-calls', () => ({ currentRemoteCaller: () => remote.caller }));
vi.mock('./remote-snapshots', () => ({ cachedComputers: () => remote.computers }));
vi.mock('../tool-registry', () => ({
  registerGlobalTool: (name: string, _definition: unknown, handler: (agentId: string, args: Record<string, unknown>) => Promise<unknown>, options: unknown) => registered.set(name, { handler, options }),
}));

import { registerGrantRequestTools } from './grant-request-tools';
import { recordGrantRequest, _resetGrantRequestsForTesting } from '../../grant-requests';
import * as permissionQueue from '../../annex-permission-queue';
import { GRANT_REQUEST_TTL_MS } from '../../../../shared/grant-requests';

const list = async () => JSON.parse(((await registered.get('list_pending_approvals')!.handler('dispatcher', {})) as { content: Array<{ text: string }> }).content[0].text);

describe('list_pending_approvals', () => {
  beforeEach(() => {
    remote.caller = undefined;
    remote.computers = [];
    env.registrations.clear();
    env.names.clear();
    env.chatRuntimes.clear();
    env.runningTerminalIds.clear();
    env.knownAgents.clear();
    registered.clear();
    _resetGrantRequestsForTesting();
    permissionQueue.reset();
    registerGrantRequestTools();
  });
  afterEach(() => {
    permissionQueue.reset();
    _resetGrantRequestsForTesting();
    vi.useRealTimers();
  });

  it('needs agent.read on the app in the Dispatcher group', () => {
    expect(registered.get('list_pending_approvals')!.options).toEqual({ group: 'dispatcher', grant: { actions: ['agent.read'], target: 'app' } });
  });

  it('projects only the agreed fields, oldest first', async () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse('2026-12-01T10:00:00Z'));
    recordGrantRequest('first', {
      kind: 'call', agentId: 'a1', agentName: 'Scout', projectPath: '/p', actions: ['agent.create'], where: '/p', toolName: 'start_helper',
      details: 'SECRET-DETAILS', detail: 'Start a helper in Atlas.', argumentsText: '{"SECRET":"ARGS"}', reason: 'SECRET-REASON',
      callerContext: { address: 'x@y', toolName: 'start_helper', argsDigest: 'SECRET-DIGEST' },
    });
    vi.setSystemTime(Date.parse('2026-12-01T10:00:01Z'));
    recordGrantRequest('second', { kind: 'grant', agentId: 'a2', agentName: 'Builder', projectPath: '/q', actions: ['settings.app.read'], where: 'the app', reason: 'SECRET-REASON-2' });
    const { approvals } = await list();
    expect(approvals.map((row: { agentName: string }) => row.agentName)).toEqual(['Scout', 'Builder']);
    expect(Object.keys(approvals[0]).sort()).toEqual(['actions', 'agentName', 'createdAt', 'detail', 'expiresAt', 'kind', 'requestId', 'toolName', 'where']);
    expect(Object.keys(approvals[1]).sort()).toEqual(['actions', 'agentName', 'createdAt', 'expiresAt', 'kind', 'requestId', 'where']);
    expect(JSON.stringify(approvals)).not.toMatch(/SECRET/);
  });

  it('lists only what Needs you shows, and caps each detail', async () => {
    recordGrantRequest('unplaced', { kind: 'grant', agentId: 'a3', agentName: 'Ghost', projectPath: '/not-registered', actions: ['agent.read'], where: '/x' });
    recordGrantRequest('long', { kind: 'call', agentId: 'a1', agentName: 'Scout', projectPath: '/p', actions: ['agent.read'], where: '/p', toolName: 't', detail: 'd'.repeat(2000) });
    const { approvals } = await list();
    expect(approvals.map((row: { agentName: string }) => row.agentName)).toEqual(['Scout']);
    expect(approvals[0].detail.length).toBeLessThanOrEqual(501);
  });

  it('keeps the local expiry sweep: an expired request is not listed', async () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse('2026-12-01T10:00:00Z'));
    recordGrantRequest('old', { kind: 'grant', agentId: 'a1', agentName: 'Scout', projectPath: '/p', actions: ['agent.read'], where: '/p' });
    expect((await list()).approvals).toHaveLength(1);
    vi.setSystemTime(Date.parse('2026-12-01T10:00:00Z') + GRANT_REQUEST_TTL_MS + 1);
    expect((await list()).approvals).toEqual([]);
  });

  it('adds each other computer\'s Needs you with its age, unreported as null, expired dropped; never for a remote read', async () => {
    const now = Date.now(), freshness = { connection: 'connected', snapshot: { source: 'connected', as_of: null, age_seconds: null } };
    const row = (requestId: string, expiresAt: string) => ({ requestId, kind: 'call', agent: { agentId: 'x', name: 'Scout' }, where: '/p', actions: ['agent.create'],
      toolName: 'start_helper', detail: 'd'.repeat(900), arguments: '{"SECRET":1}', reason: 'SECRET', requestedAt: new Date(now).toISOString(), expiresAt });
    remote.computers = [
      { machine: { fingerprint: 'aa', name: 'Mini' }, freshness, data: null },
      { machine: { fingerprint: 'bb', name: 'Studio' }, freshness, data: { grantRequests: [row('live', new Date(now + 60_000).toISOString()), row('gone', new Date(now - 1).toISOString())] } },
    ];
    const body = await list();
    expect(body.other_computers[0]).toEqual({ machine: { fingerprint: 'aa', name: 'Mini' }, ...freshness, approvals: null });
    expect(body.other_computers[1].approvals.map((r: { requestId: string }) => r.requestId)).toEqual(['live']);
    expect(body.other_computers[1].approvals[0].detail.length).toBeLessThanOrEqual(501);
    expect(body.cli_prompts_note).toContain('this computer only');
    expect(JSON.stringify(body)).not.toMatch(/SECRET/);
    remote.caller = { agentId: 'theirs', machineId: 'bb' };
    expect(await list()).not.toHaveProperty('other_computers');
  });

  it('includes live chat and terminal CLI prompts once each with only safe fields, never command text or tool arguments (#5871)', async () => {
    vi.useFakeTimers();
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    const t1 = Date.parse('2026-12-01T10:00:01.000Z');
    const t2 = Date.parse('2026-12-01T10:00:02.000Z');
    vi.setSystemTime(t0);

    // Chat agent in registered project /p waiting on a CLI permission, ALSO mirrored in annex-permission-queue
    // and with an extra unlinked queue entry (must appear ONCE).
    env.registrations.set('chat-1', { projectPath: '/p', runtime: 'chat' });
    env.knownAgents.set('chat-1', { projectPath: '/p', name: 'ChatScout' });
    const chatPending: PendingPermissionRequest[] = [{
      provider: 'claude-code',
      requestId: 'chat-perm-1',
      title: 'SECRET-CHAT-TITLE rm -rf /tmp/secret',
      description: 'SECRET-CHAT-DESC',
      toolName: 'Bash',
      rawInput: { command: 'SECRET-CHAT-COMMAND', token: 'SECRET-CHAT-ARG' },
      options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
      reason: { type: 'policy', summary: 'SECRET-CHAT-REASON' },
      createdAt: t0,
    }];
    env.chatRuntimes.set('chat-1', {
      agentId: 'chat-1',
      isRunning: () => true,
      listPendingPermissions: () => chatPending,
    });
    const chatOrigin = permissionQueue.capturePermission({ kind: 'ordinary', agentId: 'chat-1' });
    expect(chatOrigin).toBeDefined();
    permissionQueue.createChatPermission(
      chatOrigin!,
      'chat-perm-1',
      'Bash',
      { command: 'SECRET-MIRROR-COMMAND' },
      'SECRET-MIRROR-TITLE',
      60_000,
    );
    permissionQueue.createPermission('chat-1', 'Bash', { command: 'SECRET-HOOK-DUP' }, 'SECRET-HOOK-MSG', 60_000);

    // Clubhouse grant request at t1 (unchanged).
    vi.setSystemTime(t1);
    recordGrantRequest('grant-1', {
      kind: 'grant',
      agentId: 'g1',
      agentName: 'Grantor',
      projectPath: '/p',
      actions: ['agent.read'],
      where: '/p',
      reason: 'SECRET-GRANT-REASON',
    });

    // Terminal agent in registered project /q waiting on a CLI permission at t2.
    vi.setSystemTime(t2);
    env.registrations.set('term-1', { projectPath: '/q', runtime: 'pty' });
    env.names.set('term-1', 'TermBuilder');
    env.runningTerminalIds.add('term-1');
    permissionQueue.createPermission(
      'term-1',
      'Edit',
      { file_path: '/secret/path.ts', new_string: 'SECRET-TERM-ARG' },
      'SECRET-TERM-BODY',
      60_000,
    );

    const { approvals } = await list();
    expect(approvals).toHaveLength(3);
    expect(approvals[0]).toEqual({
      kind: 'cli_permission',
      agentId: 'chat-1',
      agentName: 'ChatScout',
      toolName: 'Bash',
      createdAt: new Date(t0).toISOString(),
    });
    expect(approvals[1]).toMatchObject({
      kind: 'grant',
      agentName: 'Grantor',
      actions: ['agent.read'],
      where: '/p',
      createdAt: new Date(t1).toISOString(),
    });
    expect(approvals[2]).toEqual({
      kind: 'cli_permission',
      agentId: 'term-1',
      agentName: 'TermBuilder',
      toolName: 'Edit',
      createdAt: new Date(t2).toISOString(),
    });
    expect(Object.keys(approvals[0]).sort()).toEqual(['agentId', 'agentName', 'createdAt', 'kind', 'toolName']);
    expect(Object.keys(approvals[2]).sort()).toEqual(['agentId', 'agentName', 'createdAt', 'kind', 'toolName']);
    expect(JSON.stringify(approvals)).not.toMatch(/SECRET/);
  });

  it('drops CLI prompts when answered, cancelled, expired, or when the agent stops, and respects Needs you visibility (#5871)', async () => {
    vi.useFakeTimers();
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    vi.setSystemTime(t0);

    // Chat agent: active initially, then answered, then stopped.
    let chatRunning = true;
    let chatPending: PendingPermissionRequest[] = [{
      provider: 'claude-code',
      requestId: 'chat-p1',
      title: 'Run command',
      toolName: 'Bash',
      options: [],
      createdAt: t0,
    }];
    env.registrations.set('chat-1', { projectPath: '/p', runtime: 'chat' });
    env.knownAgents.set('chat-1', { projectPath: '/p', name: 'ChatScout' });
    env.chatRuntimes.set('chat-1', {
      agentId: 'chat-1',
      isRunning: () => chatRunning,
      listPendingPermissions: () => chatPending,
    });

    // Terminal agents: answered, cancelled, stopped, and unregistered-project (hidden).
    env.registrations.set('term-ans', { projectPath: '/p', runtime: 'pty' });
    env.names.set('term-ans', 'AnsweredTerm');
    env.runningTerminalIds.add('term-ans');
    const answered = permissionQueue.createPermission('term-ans', 'Bash', { command: 'echo 1' }, 'msg', 60_000);

    env.registrations.set('term-can', { projectPath: '/p', runtime: 'pty' });
    env.names.set('term-can', 'CancelledTerm');
    env.runningTerminalIds.add('term-can');
    const cancelled = permissionQueue.createPermission('term-can', 'Write', { path: 'a.ts' }, 'msg', 60_000);

    env.registrations.set('term-stop', { projectPath: '/p', runtime: 'pty' });
    env.names.set('term-stop', 'StoppedTerm');
    env.runningTerminalIds.add('term-stop');
    permissionQueue.createPermission('term-stop', 'Edit', { path: 'b.ts' }, 'msg', 60_000);

    // Unregistered project agent and provider question tool must be omitted.
    env.registrations.set('term-hidden', { projectPath: '/not-registered', runtime: 'pty' });
    env.names.set('term-hidden', 'GhostTerm');
    env.runningTerminalIds.add('term-hidden');
    permissionQueue.createPermission('term-hidden', 'Bash', { command: 'hidden' }, 'msg', 60_000);
    permissionQueue.createPermission('term-ans', 'AskUserQuestion', { q: 'hi' }, 'Has a question', 60_000);

    expect((await list()).approvals.map((r: { agentId: string }) => r.agentId)).toEqual(['chat-1', 'term-ans', 'term-can', 'term-stop']);

    // Answer terminal prompt -> disappears.
    permissionQueue.resolvePermission(answered.requestId, 'allow');
    expect((await list()).approvals.map((r: { agentId: string }) => r.agentId)).toEqual(['chat-1', 'term-can', 'term-stop']);

    // Cancel terminal prompt -> disappears.
    permissionQueue.cancelPermission(cancelled.requestId, 'cancelled by test');
    expect((await list()).approvals.map((r: { agentId: string }) => r.agentId)).toEqual(['chat-1', 'term-stop']);

    // Stop terminal agent (even without clearForAgent) -> disappears.
    env.runningTerminalIds.delete('term-stop');
    expect((await list()).approvals.map((r: { agentId: string }) => r.agentId)).toEqual(['chat-1']);

    // Stop chat agent while permission is still in array -> disappears.
    chatRunning = false;
    expect((await list()).approvals).toEqual([]);

    // Resume chat agent, then settle/answer its permission -> disappears.
    chatRunning = true;
    expect((await list()).approvals.map((r: { agentId: string }) => r.agentId)).toEqual(['chat-1']);
    chatPending = [];
    expect((await list()).approvals).toEqual([]);

    // Expired terminal prompt disappears once its deadline passes.
    permissionQueue.createPermission('term-ans', 'Bash', { command: 'expiring' }, 'msg', 5_000);
    expect((await list()).approvals.map((r: { agentId: string }) => r.agentId)).toEqual(['term-ans']);
    vi.setSystemTime(t0 + 5_000);
    expect((await list()).approvals).toEqual([]);
  });
});
