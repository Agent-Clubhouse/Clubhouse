import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GRANT_REQUEST_TTL_MS, MAX_PENDING_GRANT_REQUESTS_PER_AGENT } from '../../shared/grant-requests';
import type { HelperDisposeRequest, HelperStartRequest } from '../../shared/types';
import type { PendingPermission } from './annex-permission-queue';
import type { KnownAgent } from './app-event-sources';
import { _resetGrantRequestsForTesting, recordGrantRequest, takeGrantRequest } from './grant-requests';
import { agentLabel, agentRoots, listPersonAsks, onPersonAsksChanged, spokenDetail } from './person-asks';

const sources = vi.hoisted(() => {
  class Chat {
    constructor(
      readonly agentId: string,
      readonly permissions: { requestId: string; toolName: string }[],
      readonly pendingQuestionIds: string[] = [],
    ) {}
    listPendingPermissions() { return this.permissions; }
    getPendingSnapshot() { return { pendingQuestionIds: this.pendingQuestionIds }; }
  }
  return {
    Chat, chats: new Map<string, Chat>(), agents: new Map<string, Partial<KnownAgent>>(),
    terminal: vi.fn((): Pick<PendingPermission, 'requestId' | 'agentId'>[] => []),
    dispose: vi.fn((): { requestId: string; request: Pick<HelperDisposeRequest, 'orchestratorId' | 'helperId'> }[] => []),
    start: vi.fn((): Pick<HelperStartRequest, 'requestId' | 'orchestratorId'>[] => []),
  };
});

const changes = new EventEmitter();
function subscribe(source: string) {
  return (listener: () => void) => {
    changes.on(source, listener);
    return () => changes.off(source, listener);
  };
}

vi.mock('./agent-runtime/chat-runtime', () => ({ ChatAgentRuntime: sources.Chat }));
vi.mock('./agent-runtime', () => ({
  listChatRuntimes: () => [...sources.chats.values()],
  getAgentRuntime: (id: string) => sources.chats.get(id),
}));
vi.mock('./agent-runtime/chat-event-bus', () => ({ onChatEvent: subscribe('chat') }));
vi.mock('./app-event-sources', () => ({ knownAgent: (id: string) => sources.agents.get(id) }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  dispatcherDisplayName: () => 'River Stone',
  getDispatcherAgentId: () => 'controller',
  getDispatcherChatAgentId: () => 'speaker',
}));
vi.mock('./annex-permission-queue', () => ({ listPending: sources.terminal, onChange: subscribe('terminal') }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('./helper-dispose-requests', () => ({ listDisposeRequests: sources.dispose, onDisposeRequestsChanged: subscribe('dispose') }));
vi.mock('./helper-start-requests', () => ({ listStartRequests: sources.start, onStartRequestsChanged: subscribe('start') }));

afterEach(() => {
  changes.removeAllListeners();
  sources.chats.clear();
  sources.agents.clear();
  _resetGrantRequestsForTesting();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('spoken identity', () => {
  it('scrubs credentials and markup before speaking details', () => {
    expect(spokenDetail(' **build**  [Bearer private123] ')).toBe('build Bearer redacted');
    expect(spokenDetail('  **' + 'x'.repeat(80) + '** ')).toBe('x'.repeat(80));
    expect(spokenDetail('x'.repeat(81))).toBeNull();
  });

  it('uses dispatcher IDs for first person and the target project for a helper', () => {
    sources.agents.set('child', {
      name: 'Ada', parentAgentId: 'controller', projectPath: '/private/control', targetProjectPath: '/projects/Client',
    });
    expect(agentLabel('speaker')).toEqual({ self: true, who: 'I' });
    expect(agentLabel('child')).toEqual({ self: false, who: 'My helper Ada', project: 'Client' });
  });

  it('withholds names that sound like the speaker, contain credentials or exceed the limit', () => {
    for (const name of ["D'ispatcher", 'West River', 'My agent', 'Bearer secret123', 'x'.repeat(33), 'Ada!']) {
      sources.agents.set('other', { name });
      expect(agentLabel('other'), name).toEqual({ self: false, who: 'An agent' });
    }
    sources.agents.set('other', { name: 'x'.repeat(32) });
    expect(agentLabel('other').who).toBe('x'.repeat(32));
  });

  it('retains all validation roots but never speaks the internal controller directory', () => {
    const helper = { name: 'Max', parentAgentId: 'lead', controllerHelper: true, projectPath: '/private/control' } as const;
    sources.agents.set('lead', { name: 'Ada' });
    sources.agents.set('child', helper);
    expect(agentLabel('child')).toEqual({ self: false, who: "Ada's helper Max" });
    sources.agents.set('child', { ...helper, worktreePath: '/tree', targetProjectPath: '/client' });
    expect(agentRoots('child')).toEqual(['/tree', '/client', '/private/control']);
    expect(agentRoots('unknown')).toEqual([]);
  });
});

type GrantFields = Partial<Parameters<typeof recordGrantRequest>[1]>;

function request(key: string, fields: GrantFields = {}) {
  const result = recordGrantRequest(key, {
    agentId: 'controller', agentName: 'private', projectPath: '/private', where: 'private',
    kind: 'call', actions: ['agent.wake'], ...fields,
  });
  if (!result.ok) throw new Error('Unexpected grant queue refusal');
  return result.request.requestId;
}

describe('pending person asks', () => {
  it('routes chat cards once, even when Annex mirrors a skipped chat request', () => {
    sources.chats.set('a', new sources.Chat('a', [
      { requestId: 'edit', toolName: 'fileChange' }, { requestId: 'skip', toolName: 'Bash' },
    ], ['q']));
    sources.terminal.mockReturnValue([
      { agentId: 'a', requestId: 'mirror' }, { agentId: 'b', requestId: 'term' },
    ]);
    const asks = listPersonAsks((id, request) => id === 'a' && request.requestId === 'skip');
    expect(asks).toEqual([
      { agentId: 'a', key: 'chat:a:edit', requestId: 'edit', cardKind: 'chat_permission', line: expect.stringContaining('change files') },
      { agentId: 'a', key: 'question:a:q', requestId: 'q', cardKind: 'chat_question', line: expect.stringContaining('cannot answer') },
      { agentId: 'b', key: 'terminal:term', requestId: 'term', cardKind: 'permission', line: expect.stringContaining('cannot approve') },
    ]);
  });

  it('uses generic descriptions across providers and scopes duplicate request IDs by agent', () => {
    for (const [id, toolName] of [['a', 'commandExecution'], ['b', 'Write'], ['c', 'privateTool']]) {
      sources.chats.set(id, new sources.Chat(id, [{ requestId: 'same', toolName }]));
    }
    const asks = listPersonAsks();
    expect(asks.map(({ key }) => key)).toEqual(['chat:a:same', 'chat:b:same', 'chat:c:same']);
    expect(asks[0].line).toContain('run a command');
    expect(asks[1].line).toContain('change files');
    expect(asks[2].line).toContain('use a tool or change its access');
    for (const { line } of asks) {
      expect(line).not.toMatch(/commandExecution|Write|privateTool|same/);
      expect(line).toContain('A spoken yes cannot approve it');
    }
  });

  it('reads the grant queue without consuming, duplicating or retaining resolved and expired cards', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const ids = Array.from({ length: MAX_PENDING_GRANT_REQUESTS_PER_AGENT }, (_, i) => request(String(i)));
    expect(request('0')).toBe(ids[0]);
    const pending = listPersonAsks();
    expect(pending.map((ask) => ask.requestId)).toEqual(ids);
    expect(listPersonAsks()).toEqual(pending);
    takeGrantRequest(ids[0], false);
    expect(listPersonAsks().map((ask) => ask.requestId)).toEqual(ids.slice(1));
    vi.advanceTimersByTime(GRANT_REQUEST_TTL_MS);
    expect(listPersonAsks()).toEqual([]);
  });

  it('distinguishes persistent permissions from calls and speaks only resolved connection endpoints', () => {
    sources.agents.set('target', { name: 'Blue-Jay', projectPath: '/projects/App' });
    const connection: GrantFields = {
      actions: ['connection.manage'], toolName: 'connect_agents',
      argumentsText: JSON.stringify({ from: 'speaker', to: 'target', secret: 'private' }),
    };
    const grant = request('grant', { ...connection, kind: 'grant' });
    request('connect', connection);
    request('malformed', { ...connection, argumentsText: '{private' });
    const [persistent, once, fallback] = listPersonAsks();
    expect(persistent).toEqual({
      agentId: 'controller', key: 'grant:' + grant, requestId: grant, cardKind: 'grant',
      line: expect.stringContaining('I am waiting for approval to make and remove connections. Approving adds this to its Clubhouse permissions until you remove it.'),
    });
    expect(once.line).toContain('connect me with Blue Jay in App. Approving lets this reviewed action happen once');
    expect(fallback.line).toContain('make and remove connections');
    for (const { line } of [persistent, once, fallback]) {
      expect(line).not.toMatch(/private|connection\.manage|connect_agents|target/);
      expect(line).toContain('A spoken yes cannot approve it');
    }
  });

  it('describes update and import reviews instead of their underlying permissions', () => {
    request('update', { update: { version: '1.2.3', workingAgents: [] } });
    request('import', { agentReview: {
      importId: 'id', projectId: 'p', projectPath: '/private', name: 'private',
      settings: {}, connectToDispatcher: false, effects: [],
    } });
    const [update, imported] = listPersonAsks();
    expect(update.line).toContain('update Clubhouse. Review the restart choices on screen.');
    expect(imported.line).toContain('import the projects or agents in the review');
  });

  it('routes both helper cards to the orchestrator without speaking ID-like labels', () => {
    sources.agents.set('owner', { name: 'owner', projectPath: '/work/durable_123' });
    sources.agents.set('helper', { name: 'Blue-Jay' });
    sources.dispose.mockReturnValue([{ requestId: 'd', request: { orchestratorId: 'owner', helperId: 'helper' } }]);
    sources.start.mockReturnValue([{ requestId: 's', orchestratorId: 'owner' }]);
    expect(listPersonAsks()).toEqual([
      { agentId: 'owner', key: 'dispose:d', requestId: 'd', cardKind: 'helper_dispose',
        line: expect.stringContaining('An agent is waiting for approval to remove Blue Jay.') },
      { agentId: 'owner', key: 'start:s', requestId: 's', cardKind: 'helper_start',
        line: expect.stringContaining('An agent is waiting for approval to start a helper.') },
    ]);
  });

  it('filters chat changes independently for each listener and detaches all sources', () => {
    const listener = vi.fn();
    const custom = vi.fn();
    const off = onPersonAsksChanged(listener);
    const offCustom = onPersonAsksChanged(custom, ['turn_started']);
    changes.emit('chat', { type: 'permission_resolved' });
    changes.emit('chat', { type: 'question_resolved' });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(custom).not.toHaveBeenCalled();
    changes.emit('chat', { type: 'turn_started' });
    expect(custom).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(2);
    offCustom();
    request('new');
    for (const source of ['terminal', 'dispose', 'start']) changes.emit(source);
    expect(listener).toHaveBeenCalledTimes(6);
    expect(custom).toHaveBeenCalledTimes(1);
    off();
    expect(changes.eventNames()).toEqual([]);
    request('after');
    expect(listener).toHaveBeenCalledTimes(6);
  });
});
