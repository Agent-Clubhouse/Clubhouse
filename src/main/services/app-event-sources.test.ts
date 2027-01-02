import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const configListeners: Array<(projectPath: string) => void> = [];
const exitListeners: Array<(agentId: string, code: number, run?: QuickAgentRun) => void> = [];
let durables: Record<string, Array<Record<string, unknown>>> = {};

vi.mock('./agent-config-queries', () => ({
  listDurableChecked: vi.fn(async (p: string) => ({ agents: durables[p] ?? [], source: 'primary' })),
}));
vi.mock('./agent-config-cache', () => ({
  onAgentConfigChanged: vi.fn((l: (p: string) => void) => { configListeners.push(l); return (): void => undefined; }),
}));
vi.mock('./agent-exit-broadcast', () => ({
  onAgentExit: vi.fn((l: typeof exitListeners[number]) => { exitListeners.push(l); return (): void => undefined; }),
}));
vi.mock('./agent-runtime/chat-event-bus', () => ({ onChatEvent: vi.fn(() => (): void => undefined) }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => [{ id: 'p1', path: '/p1' }]) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { finishHeadlessTurn, onAppEvent, publishAppEvent, publishFromHookEvent, resetAppEventBus, startHeadlessTurn, type AppEvent } from './app-event-bus';
import * as permissionQueue from './annex-permission-queue';
import { knownAgent, knownAgents, settleAgentDiffs, startAppEventSources, stopAppEventSources } from './app-event-sources';
import { beginQuickAgentRun, type QuickAgentRun } from './quick-agent-events';

let events: AppEvent[];
beforeEach(() => {
  durables = { '/p1': [{ id: 'a1', name: 'lead' }, { id: 'h0', parentAgentId: 'a1', disposedAt: 'x' }] };
  events = [];
  configListeners.length = 0;
  exitListeners.length = 0;
});
afterEach(() => {
  permissionQueue.reset();
  stopAppEventSources();
  resetAppEventBus();
});

async function start() {
  await startAppEventSources();
  onAppEvent((e) => events.push(e));
}

describe('app event sources', () => {
  it('does not let the old process exit finish a replacement identity that is still preparing', async () => {
    await start();
    const identity = { agentId: 'q1', name: 'Review', projectPath: '/p1' };
    const old = beginQuickAgentRun(identity);
    beginQuickAgentRun({ ...identity, name: 'Replacement' });
    exitListeners[0]('q1', 1, old);
    expect(events.filter((event) => event.type === 'agent.quick_finished')).toMatchObject([
      { name: 'Review', outcome: 'cancelled' },
    ]);
    expect(events.filter((event) => event.type === 'agent.asleep')).toHaveLength(0);
    exitListeners[0]('q1', 0);
    expect(events.filter((event) => event.type === 'agent.quick_finished')).toMatchObject([
      { name: 'Review', outcome: 'cancelled' }, { name: 'Replacement', outcome: 'completed' },
    ]);
  });

  it('keeps headless dedup after exit and resets outcome for a replacement run', async () => {
    await start();
    const identity = { agentId: 'q1', name: 'Review', projectPath: '/p1' };
    beginQuickAgentRun(identity);
    const old = startHeadlessTurn('q1');
    beginQuickAgentRun(identity);
    finishHeadlessTurn(old, 'interrupted');
    const next = startHeadlessTurn('q1');
    finishHeadlessTurn(next, 'completed');
    exitListeners[0]('q1', 0);
    publishFromHookEvent('q1', { kind: 'stop', rawName: 'Stop' });
    expect(events.filter((event) => event.type === 'turn.ended')).toMatchObject([
      { outcome: 'interrupted' }, { outcome: 'completed' },
    ]);
    expect(events.filter((event) => event.type === 'agent.quick_finished')).toMatchObject([
      { outcome: 'cancelled' }, { outcome: 'completed' },
    ]);
  });
  it('knows quick agents during their turn and exactly-once finish, without treating them as durable helpers', async () => {
    await start();
    beginQuickAgentRun({ agentId: 'q1', name: 'Review', projectPath: '/p1', parentAgentId: 'a1' });
    expect(knownAgent('q1')).toMatchObject({ name: 'Review', projectPath: '/p1', parentAgentId: 'a1', quick: true });
    expect(knownAgents().has('q1')).toBe(true);
    const knownAtFinish: boolean[] = [];
    onAppEvent((event) => { if (event.type === 'agent.quick_finished') knownAtFinish.push(!!knownAgent(event.agentId)); });
    publishAppEvent({ type: 'turn.ended', agentId: 'q1', via: 'headless', outcome: 'failed' });
    exitListeners[0]('q1', 0);
    exitListeners[0]('q1', 0);
    expect(events.filter((event) => event.type === 'agent.quick_finished')).toMatchObject([
      { agentId: 'q1', name: 'Review', outcome: 'failed', parentAgentId: 'a1', owner: { kind: 'user' }, durationMs: expect.any(Number) },
    ]);
    expect(knownAtFinish).toEqual([true]);
    expect(events.filter((event) => event.type === 'helper.finished')).toHaveLength(0);
    expect(knownAgent('q1')).toBeDefined();
  });
  it('publishes nothing for the baseline, then created and deleted on changes', async () => {
    await start();
    expect(events).toEqual([]);
    durables['/p1'] = [
      { id: 'h1', parentAgentId: 'a1' },
      { id: 'c1', creation: { state: 'creating' } },
    ];
    configListeners[0]('/p1');
    await settleAgentDiffs();
    expect(events.map((e) => [e.type, 'agentId' in e && e.agentId])).toEqual([
      ['agent.created', 'h1'],
      ['agent.deleted', 'a1'],
    ]);
    expect(events[0]).toMatchObject({ parentAgentId: 'a1', projectPath: '/p1' });
  });

  it('treats a disposed helper as deleted', async () => {
    durables['/p1'] = [{ id: 'h1', parentAgentId: 'a1' }];
    await start();
    durables['/p1'] = [{ id: 'h1', parentAgentId: 'a1', disposedAt: '2026-11-08' }];
    configListeners[0]('/p1');
    await settleAgentDiffs();
    expect(events.map((e) => e.type)).toEqual(['agent.deleted']);
  });

  it('takes a baseline for a project added later, so its first agent is reported', async () => {
    await start();
    durables['/p2'] = [];
    publishAppEvent({ type: 'project.added', projectId: 'p2', projectPath: '/p2' });
    await settleAgentDiffs();
    durables['/p2'] = [{ id: 'n1', name: 'new' }];
    configListeners[0]('/p2');
    await settleAgentDiffs();
    expect(events.filter((e) => e.type === 'agent.created')).toMatchObject([{ agentId: 'n1', name: 'new', projectPath: '/p2' }]);
  });

  it('publishes asleep on exit', async () => {
    await start();
    exitListeners[0]('a1', 0);
    expect(events).toMatchObject([{ type: 'agent.asleep', agentId: 'a1', exitCode: 0 }]);
  });

  it('clears pending permissions on agent exit even without the Annex listener (#4482)', async () => {
    await start();
    const { decision: exitedDecision } = permissionQueue.createPermission('a1', 'Bash', { command: 'ls' });
    const { requestId: otherId } = permissionQueue.createPermission('a2', 'Edit', { file_path: 'x.ts' });

    exitListeners[0]('a1', 0);

    expect(await exitedDecision).toBe('timeout');
    expect(permissionQueue.listPending().map((p) => p.requestId)).toEqual([otherId]);
  });

  it('does not clear a replacement quick run’s pending permission on a stale exit (#4482)', async () => {
    await start();
    const identity = { agentId: 'q1', name: 'Review', projectPath: '/p1' };
    const stale = beginQuickAgentRun(identity);
    beginQuickAgentRun({ ...identity, name: 'Replacement' });
    const { requestId } = permissionQueue.createPermission('q1', 'Bash', { command: 'pwd' });

    exitListeners[0]('q1', 1, stale);

    expect(permissionQueue.listPending().map((p) => p.requestId)).toEqual([requestId]);
  });

  it('turns a helper’s completed turn into helper finished', async () => {
    durables['/p1'] = [{ id: 'a1' }, { id: 'h1', parentAgentId: 'a1' }];
    await start();
    publishAppEvent({ type: 'turn.ended', agentId: 'h1', via: 'chat', outcome: 'completed' });
    publishAppEvent({ type: 'turn.ended', agentId: 'a1', via: 'chat', outcome: 'completed' });
    publishAppEvent({ type: 'turn.ended', agentId: 'h1', via: 'chat', outcome: 'failed' });
    expect(events.filter((e) => e.type === 'helper.finished')).toMatchObject([
      { agentId: 'h1', parentAgentId: 'a1', projectPath: '/p1' },
    ]);
  });
});
