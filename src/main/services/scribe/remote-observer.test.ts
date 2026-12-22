import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SatelliteConnection, SatelliteSnapshot } from '../annex-client';
import { parseRemoteAgentState, type RemoteAgentFeedEvent, type RemoteAgentState } from '../remote-agent-event-feed';
import type { AppEvent } from '../app-event-bus';
import {
  DEFAULT_REMOTE_POLL_INTERVAL_MS,
  MAX_REMOTE_POLL_TARGETS_PER_CYCLE,
  ScribeRemoteObserver,
  type RemoteObserveReadResult,
  type ScribeRemoteObserverDeps,
} from './remote-observer';
import { ScribeEventCollector, type ScribeCollectorDeps } from './event-collector';

function makeSnapshot(agents: Record<string, unknown[]>, over: Partial<SatelliteSnapshot> = {}): SatelliteSnapshot {
  return {
    projects: [{ id: 'rproj-1', name: 'RemoteApp', path: '/remote/app' }],
    agents,
    quickAgents: {},
    theme: {},
    orchestrators: {},
    pendingPermissions: [],
    lastSeq: 1,
    ...over,
  };
}

function makeSatellite(fp: string, snapshot: SatelliteSnapshot | null, state: SatelliteConnection['state'] = 'connected'): SatelliteConnection {
  return {
    id: fp,
    alias: 'MacMini',
    icon: '',
    color: 'blue',
    fingerprint: fp,
    state,
    host: '10.0.0.2',
    mainPort: 4444,
    pairingPort: 4445,
    snapshot,
    lastError: null,
  };
}

describe('ScribeRemoteObserver & bus event coverage (#4752 PR 2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function pushHarness(current: boolean) {
    const snapshots = new Set<(machine: string) => void>(), feed = new Set<(event: RemoteAgentFeedEvent) => void>();
    const state = (runtime: RemoteAgentState['runtime'], running: boolean, turnState: RemoteAgentState['turnState']): RemoteAgentState => ({
      runtime, running, turnState, pendingQuestions: [], pendingPermissions: [],
    });
    const states: Record<string, RemoteAgentState> = { chat: state(null, false, 'idle'), pty: state(null, false, 'idle') };
    const rows = ['chat', 'pty'].map(id => ({ id, kind: 'durable', status: 'sleeping' }));
    const sat = makeSatellite('peer', makeSnapshot({ 'rproj-1': rows }, current ? { agentObservation: { version: 1, lastSeq: 0, states } } : {}));
    sat.snapshotReceipt = 'receipt-1';
    const read = vi.fn(async (_machine: string, id: string): Promise<RemoteObserveReadResult> => ({ ok: true, status: states[id] }));
    const events: import('./remote-observer').RemoteObservedEvent[] = [];
    const observer = new ScribeRemoteObserver({ now: () => 123, localMachineId: () => 'local',
      onSatelliteSnapshot: listener => { snapshots.add(listener); return () => { snapshots.delete(listener); }; },
      onRemoteAgentEvent: listener => { feed.add(listener); return () => { feed.delete(listener); }; },
      getSatellite: () => sat, getSatellites: () => [sat], readRemoteStatus: read, inspectRemoteHelper: read,
    }, event => { events.push(event); });
    const notify = () => { for (const listener of snapshots) listener('peer'); };
    const publish = (event: RemoteAgentFeedEvent) => { for (const listener of feed) listener(event); };
    observer.syncTargets([{ id: 's', kind: 'scribe', targets: [{ kind: 'machine', machineId: 'peer' }] }]);
    const update = async (id: string, next: RemoteAgentState) => {
      states[id] = next;
      if (current) publish({ machineId: 'peer', kind: 'agent:observation', agentId: id, state: parseRemoteAgentState(next)! });
      else {
        rows.find(row => row.id === id)!.status = next.running ? 'running' : 'sleeping';
        notify();
      }
      await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS);
    };
    return { sat, states, rows, read, events, observer, update, notify, publish, state };
  }

  it('delivers identical chat/PTY awake, asleep, turn and waiting events with zero current-peer status requests', async () => {
    const run = async (current: boolean) => {
      const timers = vi.getTimerCount();
      const h = pushHarness(current);
      if (current) expect(vi.getTimerCount()).toBe(timers);
      for (const runtime of ['chat', 'pty'] as const) {
        await h.update(runtime, h.state(runtime, true, 'running'));
        await h.update(runtime, h.state(runtime, true, 'idle'));
        await h.update(runtime, h.state(runtime, true, 'running'));
        await h.update(runtime, { ...h.state(runtime, true, 'waiting_permission'),
          pendingPermissions: [{ title: 'Read repository', detail: 'Bearer syntheticSecret123456' }] });
        // A second card must survive unchanged detailed status / unchanged waiting state.
        await h.update(runtime, { ...h.state(runtime, true, 'waiting_permission'), pendingPermissions: [{ title: 'Write repository' }] });
        await h.update(runtime, { ...h.state(runtime, true, 'waiting_input'), pendingQuestions: [{ questions: [{
          prompt: 'Deploy with token ghp_1234567890abcdefghij1234567890?', multiSelect: false, allowFreeText: true,
        }] }] });
        await h.update(runtime, { ...h.state(runtime, true, 'waiting_input'), pendingQuestions: [{ questions: [{
          prompt: 'Choose a branch', multiSelect: false, allowFreeText: true,
        }] }] });
        await h.update(runtime, h.state(runtime, true, 'running'));
        await h.update(runtime, h.state(runtime, true, 'idle'));
        await h.update(runtime, h.state(null, false, 'idle'));
      }
      await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS * 3);
      if (current) expect(h.read).not.toHaveBeenCalled();
      else expect(h.read.mock.calls.length).toBeGreaterThan(0);
      h.observer.reset();
      return h.events;
    };
    const pushed = await run(true), polled = await run(false);
    expect(pushed).toEqual(polled);
    expect(pushed.map(event => event.type)).toEqual(Array.from({ length: 2 }, () => [
      'agent.awake', 'turn.started', 'turn.ended', 'turn.started', 'agent.waiting', 'agent.waiting',
      'agent.waiting', 'agent.waiting', 'turn.started', 'turn.ended', 'agent.asleep',
    ]).flat());
    expect(pushed.filter(event => event.reason === 'question').map(event => event.via)).toEqual(['chat', 'chat', 'hook', 'hook']);
    expect(JSON.stringify(pushed)).not.toContain('syntheticSecret123456');
    expect(JSON.stringify(pushed)).not.toContain('ghp_1234567890abcdefghij1234567890');
  });

  it('seeds newly registered targets from the accepted complete cache without another snapshot or polling', async () => {
    const h = pushHarness(true);
    try {
      h.observer.reset();
      h.states.chat = h.state('chat', true, 'idle'); h.rows[0].status = 'running';
      h.states.pty = h.state('pty', true, 'idle'); h.rows[1].status = 'running';
      const targets = (ids: string[]): import('./event-collector').ScribeTargetRegistration[] => [{
        id: 's', kind: 'scribe', targets: ids.map(agentId => ({ kind: 'agent' as const, machineId: 'peer', agentId })),
      }];
      h.observer.syncTargets(targets(['chat']));
      expect(h.events).toEqual([]);
      h.observer.syncTargets(targets(['chat', 'pty']));
      expect(h.events).toEqual([]); // No synthetic create/awake/asleep on a registration change.
      await h.update('pty', h.state('pty', true, 'running'));
      await h.update('pty', { ...h.state('pty', true, 'waiting_input'), pendingQuestions: [{ questions: [{
        prompt: 'Newly covered question', allowFreeText: true, multiSelect: false,
      }] }] });
      await h.update('pty', h.state('pty', true, 'running'));
      await h.update('pty', { ...h.state('pty', true, 'waiting_permission'), pendingPermissions: [{ title: 'Newly covered approval' }] });
      expect(h.events.map(event => [event.agentId, event.type, event.reason])).toEqual([
        ['pty', 'turn.started', undefined], ['pty', 'agent.waiting', 'question'],
        ['pty', 'turn.started', undefined], ['pty', 'agent.waiting', 'permission'],
      ]);
      expect(h.read).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { h.observer.reset(); }
  });

  it('retains the 30-second poll and unchanged events for an older peer without the additive contract', async () => {
    const h = pushHarness(false);
    h.rows[0].status = 'running'; h.states.chat = h.state('chat', true, 'running'); h.notify();
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS - 1);
    expect(h.read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.events.map(event => event.type)).toEqual(['agent.awake', 'turn.started']);
    h.states.chat = h.state('chat', true, 'idle');
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS);
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.events.map(event => event.type)).toEqual(['agent.awake', 'turn.started', 'turn.ended']);
    h.observer.reset();
  });

  it.each(['disconnect', 'authorization', 'audience'] as const)('requires fresh snapshot admission after %s and ignores cached/unknown pushed state', async reason => {
    const h = pushHarness(true);
    await h.update('chat', h.state('chat', true, 'running'));
    const count = h.events.length;
    if (reason === 'disconnect') h.sat.state = 'disconnected';
    h.sat.snapshotReceipt = undefined;
    h.publish({ machineId: 'peer', kind: 'connection', agentId: null });
    h.sat.state = 'connected'; // A transport alone cannot re-admit the retained snapshot.
    h.publish({ machineId: 'peer', kind: 'agent:observation', agentId: 'chat', state: h.state('chat', true, 'idle') });
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS * 2);
    expect(h.events).toHaveLength(count); expect(h.read).not.toHaveBeenCalled();
    h.sat.snapshotReceipt = 'receipt-2';
    h.states.chat = h.state('chat', true, 'idle'); h.rows[0].status = 'running';
    h.notify();
    await h.update('chat', h.state('chat', true, 'running'));
    expect(h.events[h.events.length - 1].type).toBe('turn.started');
    const before = h.events.length;
    h.publish({ machineId: 'peer', kind: 'agent:observation', agentId: 'quick-or-denied', state: h.state('chat', true, 'running') });
    expect(h.events).toHaveLength(before);
    // A new audience catalog removes the target; later events cannot resurrect it.
    h.sat.snapshot!.agents = {}; h.sat.snapshot!.agentObservation = { version: 1, lastSeq: 0, states: {} }; h.notify();
    expect(h.events[h.events.length - 1].type).toBe('agent.deleted');
    const removed = h.events.length;
    h.publish({ machineId: 'peer', kind: 'agent:observation', agentId: 'chat', state: h.state('chat', true, 'running') });
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS * 3);
    expect(h.events).toHaveLength(removed); expect(h.read).not.toHaveBeenCalled();
    h.observer.reset();
  });

  it.each([undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('retains polling when the observation baseline is invalid (%s)', async lastSeq => {
    const h = pushHarness(true);
    try {
      h.states.chat = h.state('chat', true, 'idle'); h.rows[0].status = 'running';
      h.sat.snapshot!.agentObservation = { version: 1, lastSeq, states: h.states };
      h.notify();
      await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS);
      expect(h.read).toHaveBeenCalledTimes(1);
    } finally { h.observer.reset(); }
  });

  it('restores polling for incomplete snapshots or a malformed advertised state', async () => {
    const h = pushHarness(true);
    await h.update('chat', h.state('chat', true, 'running'));
    h.rows[0].status = 'running';
    h.publish({ machineId: 'peer', kind: 'agent:observation', agentId: 'chat' });
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS);
    expect(h.read).toHaveBeenCalled();
    h.sat.snapshot!.agentObservation = { version: 1, states: { chat: { running: true } } }; h.notify();
    const calls = h.read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS);
    expect(h.read.mock.calls.length).toBeGreaterThan(calls);
    h.observer.reset();
  });

  it('coalesces feed invalidations, retains legacy polls, ignores quick agents and cleans up', async () => {
    const listeners = new Set<(event: RemoteAgentFeedEvent) => void>();
    const sat = makeSatellite('peer', makeSnapshot({ 'rproj-1': [{ id: 'a', status: 'running' }] }));
    let turnState: 'running' | 'waiting_input' | 'idle' = 'running';
    const read = vi.fn(async (): Promise<RemoteObserveReadResult> => ({ ok: true, status: {
      running: true, runtime: 'chat', turnState, pendingQuestions: [], pendingPermissions: [],
    } }));
    const events: string[] = [];
    const observer = new ScribeRemoteObserver({
      now: () => Date.now(), localMachineId: () => 'local',
      onRemoteAgentEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      onSatelliteSnapshot: () => () => {}, getSatellites: () => [sat], getSatellite: () => sat,
      readRemoteStatus: read, inspectRemoteHelper: read,
    }, event => { events.push(event.type); });
    const send = (agentId: string): void => {
      for (const listener of listeners) listener({ machineId: 'peer', kind: 'hook:event', agentId });
    };
    observer.syncTargets([{ id: 's', kind: 'scribe', targets: [{ kind: 'machine', machineId: 'peer' }] }]);
    send('quick');
    await vi.advanceTimersByTimeAsync(250);
    expect(read).not.toHaveBeenCalled();
    send('a'); send('a');
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['turn.started']);
    turnState = 'waiting_input';
    send('a');
    await vi.advanceTimersByTimeAsync(250);
    expect(events).toEqual(['turn.started', 'agent.waiting']);
    sat.state = 'disconnected';
    send('a');
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(2);
    sat.state = 'connected';
    turnState = 'idle';
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS * 2);
    expect(read).toHaveBeenCalledTimes(4);
    send('a');
    observer.reset();
    expect(listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS * 2);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('does zero remote polling and attaches zero satellite listeners when no remote targets are registered', async () => {
    const snapshotListeners = new Set<(machine: string) => void>();
    const readStatusSpy = vi.fn(async (): Promise<RemoteObserveReadResult> => ({ ok: false, reason: 'unused' }));
    const inspectHelperSpy = vi.fn(async (): Promise<RemoteObserveReadResult> => ({ ok: false, reason: 'unused' }));

    const remoteDeps: ScribeRemoteObserverDeps = {
      now: () => 1_700_000_000_000,
      localMachineId: () => 'local-fp',
      onSatelliteSnapshot: (fn) => { snapshotListeners.add(fn); return () => { snapshotListeners.delete(fn); }; },
      getSatellites: () => [makeSatellite('peer-fp', makeSnapshot({ 'rproj-1': [{ id: 'ra1', kind: 'durable', status: 'running' }] }))],
      getSatellite: () => null,
      readRemoteStatus: readStatusSpy,
      inspectRemoteHelper: inspectHelperSpy,
    };

    const emitted: unknown[] = [];
    const observer = new ScribeRemoteObserver(remoteDeps, (evt) => emitted.push(evt));

    // Local-only target: zero remote listeners and zero polling.
    observer.syncTargets([{ id: 's-local', kind: 'scribe', targets: [{ kind: 'agent', agentId: 'a1' }] }]);
    expect(snapshotListeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS * 3);
    expect(readStatusSpy).not.toHaveBeenCalled();
    expect(inspectHelperSpy).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);

    // Register remote target, then unregister: listeners attach and detach cleanly.
    observer.syncTargets([{ id: 's-remote', kind: 'scribe', targets: [{ kind: 'machine', machineId: 'peer-fp' }] }]);
    expect(snapshotListeners.size).toBe(1);
    observer.syncTargets([]);
    expect(snapshotListeners.size).toBe(0);
  });

  it('observes remote satellite snapshot transitions and enriches waiting agents via bounded read-only READ_TOOLS polling with #4751 pending-question summaries', async () => {
    const snapshotListeners = new Set<(machine: string) => void>();
    let now = 1_700_000_000_000;
    const satellites = new Map<string, SatelliteConnection>();
    satellites.set('peer-a', makeSatellite('peer-a', makeSnapshot({
      'rproj-1': [
        {
          id: 'ra1',
          name: 'RemoteLead',
          kind: 'durable',
          status: 'sleeping',
          orchestrator: 'claude-code',
          model: 'claude-sonnet-4-5',
          effort: 'high',
          contextWindow: '200000',
        },
        {
          id: 'rh1',
          name: 'RemoteHelper',
          kind: 'durable',
          parentAgentId: 'ra1',
          status: 'running',
          orchestrator: 'codex-cli',
          model: 'gpt-5',
          routing: { mode: 'auto', reason: 'lower_pressure' },
        },
      ],
    })));

    const readStatusSpy = vi.fn(async (machineId: string, agentId: string): Promise<RemoteObserveReadResult> => {
      if (machineId === 'peer-a' && agentId === 'ra1') {
        return {
          ok: true,
          status: {
            running: true,
            runtime: 'chat',
            turnState: 'waiting_input',
            pendingQuestions: [
              {
                questions: [
                  {
                    header: 'Deploy',
                    prompt: 'Deploy with token ghp_1234567890abcdefghij1234567890?',
                    options: [{ label: 'Yes' }, { label: 'No' }],
                    multiSelect: false,
                    allowFreeText: false,
                  },
                ],
              },
            ],
            pendingPermissions: [],
          },
        };
      }
      return { ok: false, reason: 'not_connected' };
    });

    const inspectHelperSpy = vi.fn(async (machineId: string, helperId: string): Promise<RemoteObserveReadResult> => {
      if (machineId === 'peer-a' && helperId === 'rh1') {
        return {
          ok: true,
          status: {
            running: true,
            runtime: 'chat',
            turnState: 'waiting_permission',
            pendingQuestions: [],
            pendingPermissions: [{ title: 'Run git push', toolName: 'Bash', detail: 'Bearer secretToken999999' }],
          },
        };
      }
      return { ok: false, reason: 'unavailable' };
    });

    const appListeners = new Set<(event: AppEvent) => void>();
    const collectorDeps: ScribeCollectorDeps = {
      now: () => now,
      machineId: () => 'local-fp',
      onAppEvent: (fn) => { appListeners.add(fn); return () => { appListeners.delete(fn); }; },
      subscribeRunUsage: () => () => {},
      onProjectsChanged: () => () => {},
      listProjects: async () => [{ id: 'proj-local', path: '/local/repo' }],
      projectPathKey: (p) => p,
      knownAgent: () => undefined,
      getRegistration: () => undefined,
      registeredAt: () => null,
      peekDurableConfig: () => null,
      getLedgerEntry: () => undefined,
      getChatDriver: () => undefined,
      getDisposeChecks: async () => ({ dirty: 0, unpushed: 0, unmerged: 0 }),
      transcriptExists: () => false,
      readChatTranscriptTail: async () => [],
      remoteObserverDeps: {
        now: () => now,
        localMachineId: () => 'local-fp',
        onSatelliteSnapshot: (fn) => { snapshotListeners.add(fn); return () => { snapshotListeners.delete(fn); }; },
        getSatellites: () => [...satellites.values()],
        getSatellite: (fp) => satellites.get(fp.toLowerCase()) ?? null,
        readRemoteStatus: readStatusSpy,
        inspectRemoteHelper: inspectHelperSpy,
      },
    };

    const collector = new ScribeEventCollector(collectorDeps);
    collector.registerTargets('scribe-remote', [{ kind: 'machine', machineId: 'PEER-A' }]);
    await Promise.resolve();

    // Baseline snapshot establishes initial state; now transition ra1 from sleeping -> running and push snapshot.
    now += 5_000;
    satellites.set('peer-a', makeSatellite('peer-a', makeSnapshot({
      'rproj-1': [
        {
          id: 'ra1',
          name: 'RemoteLead',
          kind: 'durable',
          status: 'running',
          orchestrator: 'claude-code',
          model: 'claude-sonnet-4-5',
          effort: 'high',
          contextWindow: '200000',
          detailedStatus: { state: 'needs_permission', message: 'Has a question' },
        },
        {
          id: 'rh1',
          name: 'RemoteHelper',
          kind: 'durable',
          parentAgentId: 'ra1',
          status: 'running',
          orchestrator: 'codex-cli',
          model: 'gpt-5',
          routing: { mode: 'auto', reason: 'lower_pressure' },
        },
      ],
    })));
    for (const fn of snapshotListeners) fn('peer-a');
    await collector.pollRemoteTargetsNow();

    const events = collector.readEvents().events;
    const awake = events.find((e) => e.type === 'agent.awake' && e.agentId === 'ra1');
    expect(awake).toMatchObject({
      type: 'agent.awake',
      agentId: 'ra1',
      projectId: 'rproj-1',
      machineId: 'peer-a',
      metadata: {
        provider: 'claude-code',
        model: 'claude-sonnet-4-5',
        effort: 'high',
      },
      matchedRegistrationIds: ['scribe-remote'],
    });

    const qWait = events.find((e) => e.type === 'agent.waiting' && e.agentId === 'ra1' && e.reason === 'question');
    expect(qWait?.type === 'agent.waiting' && qWait.pendingQuestion?.questions[0]?.header).toBe('Deploy');
    expect(qWait?.type === 'agent.waiting' && qWait.pendingQuestion?.questions[0]?.prompt).not.toContain('ghp_1234567890abcdefghij1234567890');
    expect(qWait?.type === 'agent.waiting' && qWait.pendingQuestion?.questions[0]?.prompt).toContain('<redacted>');

    const pWait = events.find((e) => e.type === 'agent.waiting' && e.agentId === 'rh1' && e.reason === 'permission');
    expect(pWait?.type === 'agent.waiting' && pWait.pendingPermission?.title).toBe('Run git push');
    expect(pWait?.type === 'agent.waiting' && pWait.pendingPermission?.detail).not.toContain('secretToken999999');
    expect(pWait?.metadata).toMatchObject({
      provider: 'codex-cli',
      model: 'gpt-5',
      routingMode: 'auto',
      routingReason: 'lower_pressure',
    });

    // Polling again with unchanged waiting state must NOT emit duplicate agent.waiting events.
    const countBefore = collector.readEvents().events.length;
    await collector.pollRemoteTargetsNow();
    expect(collector.readEvents().events.length).toBe(countBefore);

    // Offline peer is skipped without calling remote READ_TOOLS.
    readStatusSpy.mockClear();
    inspectHelperSpy.mockClear();
    satellites.set('peer-a', makeSatellite('peer-a', null, 'disconnected'));
    await collector.pollRemoteTargetsNow();
    expect(readStatusSpy).not.toHaveBeenCalled();
    expect(inspectHelperSpy).not.toHaveBeenCalled();

    collector.reset();
  });

  it('bounds remote READ_TOOLS polls per cycle to MAX_REMOTE_POLL_TARGETS_PER_CYCLE', async () => {
    const manyAgents = Array.from({ length: MAX_REMOTE_POLL_TARGETS_PER_CYCLE + 10 }, (_, i) => ({
      id: `ra-${i}`,
      name: `Remote-${i}`,
      kind: 'durable',
      status: 'running',
      orchestrator: 'claude-code',
    }));
    const sat = makeSatellite('peer-many', makeSnapshot({ 'rproj-1': manyAgents }));
    const readStatusSpy = vi.fn(async (): Promise<RemoteObserveReadResult> => ({
      ok: true,
      status: { running: true, runtime: 'chat', turnState: 'idle', pendingQuestions: [], pendingPermissions: [] },
    }));

    const observer = new ScribeRemoteObserver({
      now: () => 1_700_000_000_000,
      localMachineId: () => 'local-fp',
      onSatelliteSnapshot: () => () => {},
      getSatellites: () => [sat],
      getSatellite: () => sat,
      readRemoteStatus: readStatusSpy,
      inspectRemoteHelper: async () => ({ ok: false, reason: 'unused' }),
    }, () => {});

    observer.syncTargets([{ id: 's-many', kind: 'scribe', targets: [{ kind: 'machine', machineId: 'peer-many' }] }]);
    await observer.pollNow();
    expect(readStatusSpy).toHaveBeenCalledTimes(MAX_REMOTE_POLL_TARGETS_PER_CYCLE);
    observer.reset();
  });

  it('collects git.*, device.*, and group_project.* bus events for matching registrations', async () => {
    const appListeners = new Set<(event: AppEvent) => void>();
    const collector = new ScribeEventCollector({
      now: () => 1_700_000_000_000,
      machineId: () => 'local-fp',
      onAppEvent: (fn) => { appListeners.add(fn); return () => { appListeners.delete(fn); }; },
      subscribeRunUsage: () => () => {},
      onProjectsChanged: () => () => {},
      listProjects: async () => [{ id: 'proj-1', path: '/repo/one' }],
      projectPathKey: (p) => p,
      knownAgent: () => undefined,
      getRegistration: () => undefined,
      registeredAt: () => null,
      peekDurableConfig: () => null,
      getLedgerEntry: () => undefined,
      getChatDriver: () => undefined,
      getDisposeChecks: async () => ({ dirty: 0, unpushed: 0, unmerged: 0 }),
      transcriptExists: () => false,
      readChatTranscriptTail: async () => [],
    });

    collector.registerTargets('rule-remote-agent', [{ kind: 'agent', agentId: 'ra1', machineId: 'peer-x' }], 'inactivity_rule');
    collector.registerTargets('scribe-proj', [{ kind: 'project', projectId: 'proj-1' }], 'scribe');
    collector.registerTargets('scribe-all', [{ kind: 'all_readable' }], 'scribe');
    await Promise.resolve();

    const emit = (e: AppEvent) => { for (const fn of appListeners) fn(e); };
    emit({ type: 'git.commit', repoPath: '/repo/one', branch: 'feat/scribe', agentId: 'a1', at: 100 });
    emit({ type: 'git.branch_switched', repoPath: '/repo/one', branch: 'main', previousBranch: 'feat/scribe', agentId: 'a1', at: 101 });
    emit({ type: 'git.remote_updated', repoPath: '/repo/one', branch: 'main', remote: 'origin', at: 102 });
    emit({ type: 'device.offline', device: { id: 'PEER-X', name: 'MacMini', kind: 'computer' }, at: 103 });
    emit({ type: 'device.online', device: { id: 'PEER-X', name: 'MacMini', kind: 'computer' }, at: 104 });
    emit({ type: 'group_project.message_posted', groupProjectId: 'gp-1', topic: 'status sk-secret1234567890abcdef', at: 105 });
    emit({ type: 'group_project.member_joined', groupProjectId: 'gp-1', memberAddress: 'a1', at: 106 });
    emit({ type: 'group_project.member_left', groupProjectId: 'gp-1', memberAddress: 'a1', at: 107 });

    const events = collector.readEvents().events;
    expect(events.map((e) => e.type)).toEqual([
      'git.commit',
      'git.branch_switched',
      'git.remote_updated',
      'device.offline',
      'device.online',
      'group_project.message_posted',
      'group_project.member_joined',
      'group_project.member_left',
    ]);

    const gitCommit = events[0];
    expect(gitCommit).toMatchObject({
      type: 'git.commit',
      projectId: 'proj-1',
      agentId: 'a1',
      branch: 'feat/scribe',
    });
    expect(JSON.stringify(gitCommit)).not.toContain('/repo/one');

    // device.offline for peer-x MUST match rule-remote-agent watching an agent on peer-x!
    const devOffline = events[3];
    expect(devOffline).toMatchObject({
      type: 'device.offline',
      machineId: 'peer-x',
      deviceKind: 'computer',
    });
    expect(devOffline.matchedRegistrationIds).toContain('rule-remote-agent');

    const gpPost = events[5];
    expect(gpPost.type === 'group_project.message_posted' && gpPost.topic).not.toContain('sk-secret1234567890abcdef');
    expect(gpPost.type === 'group_project.message_posted' && gpPost.topic).toContain('<redacted>');

    collector.reset();
  });
});
