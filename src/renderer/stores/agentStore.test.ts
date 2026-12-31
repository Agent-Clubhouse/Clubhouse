import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';

// Mock window.clubhouse
vi.stubGlobal('window', {
  clubhouse: {
    pty: {
      kill: vi.fn(),
    },
    agent: {
      listDurable: vi.fn().mockResolvedValue([]),
      getRunningStatuses: vi.fn().mockResolvedValue([]),
      renameDurable: vi.fn().mockResolvedValue(undefined),
      updateDurable: vi.fn().mockResolvedValue(undefined),
      deleteDurable: vi.fn().mockResolvedValue(undefined),
      deleteAgent: vi.fn().mockResolvedValue({ ok: true, message: '' }),
      listHelpers: vi.fn().mockResolvedValue([]),
      resolveHelpersForDelete: vi.fn().mockResolvedValue({ ok: true, message: '', helperIds: [] }),
      reorderDurable: vi.fn().mockResolvedValue(undefined),
      readIcon: vi.fn().mockResolvedValue(null),
      getDurableConfig: vi.fn().mockResolvedValue(null),
      spawnAgent: vi.fn().mockResolvedValue(undefined),
      killAgent: vi.fn().mockResolvedValue(undefined),
      getSummaryInstruction: vi.fn().mockResolvedValue('Write summary to /tmp/clubhouse-summary-test.json'),
      getModelOptions: vi.fn().mockResolvedValue([
        { id: 'default', label: 'Default' },
        { id: 'opus', label: 'Opus' },
        { id: 'sonnet', label: 'Sonnet' },
        { id: 'haiku', label: 'Haiku' },
      ]),
    },
  },
});

import { useToastStore } from './toastStore';
import { useAgentStore } from './agentStore';
import { Agent, AgentHookEvent, DurableAgentConfig } from '../../shared/types';

function getState() {
  return useAgentStore.getState();
}

function seedAgent(overrides: Partial<Agent> = {}): Agent {
  const agent: Agent = {
    id: 'agent_1',
    projectId: 'proj_1',
    name: 'test-agent',
    kind: 'durable',
    status: 'running',
    color: 'indigo',
    ...overrides,
  };
  useAgentStore.setState((s) => ({
    agents: { ...s.agents, [agent.id]: agent },
  }));
  return agent;
}

describe('agentStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    useAgentStore.setState({
      agents: {},
      activeAgentId: null,
      agentSettingsOpenFor: null,
      deleteDialogAgent: null,
      agentSpawnedAt: {},
      agentTerminalAt: {},
      agentDetailedStatus: {},
      cancelledAgentIds: {},
      projectActiveAgent: {},
      agentIcons: {},
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('retains a terminal prompt through timeout settlement, incidental hooks and stale cleanup until execution resumes', () => {
    useAgentStore.setState({ agents: { a: { id: 'a', projectId: 'p', name: 'a', kind: 'durable', status: 'running' } as any } });
    getState().handleHookEvent('a', { kind: 'permission_resolved', message: 'ask', timestamp: 1,
      terminalPrompt: { state: 'waiting_input', kind: 'permission', label: 'Permission required in terminal' } });
    getState().handleHookEvent('a', { kind: 'notification', timestamp: 2, message: 'incidental' });
    getState().clearStaleStatuses();
    expect(getState().agentDetailedStatus.a).toMatchObject({ state: 'waiting_input', terminalPrompt: { kind: 'permission' } });
    getState().handleHookEvent('a', { kind: 'pre_tool', timestamp: 3 });
    expect(getState().agentDetailedStatus.a.state).toBe('working');
  });

  describe('updateAgentStatus', () => {
    it('sets status on existing agent', () => {
      seedAgent({ id: 'a1', status: 'running' });
      getState().updateAgentStatus('a1', 'sleeping');
      expect(getState().agents['a1'].status).toBe('sleeping');
    });

    it('no-op for unknown agent', () => {
      const before = { ...getState().agents };
      getState().updateAgentStatus('unknown', 'running');
      expect(getState().agents).toEqual(before);
    });

    it('durable sleeping <3s after spawn becomes error with message', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_early', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({
        agentSpawnedAt: { ...s.agentSpawnedAt, a_early: now },
      }));

      vi.setSystemTime(now + 2000); // 2s later
      getState().updateAgentStatus('a_early', 'sleeping');
      expect(getState().agents['a_early'].status).toBe('error');
      expect(getState().agents['a_early'].errorMessage).toContain('exited immediately');
    });

    it('durable sleeping <3s with non-zero exit includes exit code in message', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_code', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({
        agentSpawnedAt: { ...s.agentSpawnedAt, a_code: now },
      }));

      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_code', 'sleeping', 1);
      expect(getState().agents['a_code'].status).toBe('error');
      expect(getState().agents['a_code'].errorMessage).toContain('code 1');
    });

    it('durable sleeping <3s with explicit errorMessage preserves it', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_msg', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({
        agentSpawnedAt: { ...s.agentSpawnedAt, a_msg: now },
      }));

      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_msg', 'sleeping', 1, 'Custom error from binary lookup');
      expect(getState().agents['a_msg'].status).toBe('error');
      expect(getState().agents['a_msg'].errorMessage).toBe('Custom error from binary lookup');
    });

    it('durable sleeping <3s uses PTY output as error message', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_pty', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({
        agentSpawnedAt: { ...s.agentSpawnedAt, a_pty: now },
      }));

      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_pty', 'sleeping', 1, undefined, 'Error: OPENAI_API_KEY not set');
      expect(getState().agents['a_pty'].status).toBe('error');
      expect(getState().agents['a_pty'].errorMessage).toContain('OPENAI_API_KEY');
    });

    it('durable sleeping <3s strips ANSI from PTY output', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_ansi', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({
        agentSpawnedAt: { ...s.agentSpawnedAt, a_ansi: now },
      }));

      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_ansi', 'sleeping', 1, undefined, '\x1B[31mError\x1B[0m: API key missing');
      expect(getState().agents['a_ansi'].status).toBe('error');
      expect(getState().agents['a_ansi'].errorMessage).toBe('Error: API key missing');
      expect(getState().agents['a_ansi'].errorMessage).not.toContain('\x1B');
    });

    it('durable sleeping <3s strips private-mode and OSC sequences, leaving no codes behind (#2088)', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_codes', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({ agentSpawnedAt: { ...s.agentSpawnedAt, a_codes: now } }));

      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_codes', 'sleeping', 1, undefined,
        '0m\x1b[?25h\x1b[?2026l\x1b]0;codex\x07Error: No saved session found\r\n\x1b[?2026h\x1b[?25h');
      expect(getState().agents['a_codes'].errorMessage).toBe('Error: No saved session found');
    });

    it('durable sleeping <3s with only escape codes in the output uses the generic message (#2088)', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_onlycodes', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({ agentSpawnedAt: { ...s.agentSpawnedAt, a_onlycodes: now } }));

      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_onlycodes', 'sleeping', 1, undefined, '\x1b[0m\x1b[?25h\x1b[?2026l\x1b[?2026h\x1b[?25h');
      expect(getState().agents['a_onlycodes'].errorMessage).toBe('Agent process exited immediately (code 1)');
    });

    it('durable sleeping <3s prefers the known launch failure over the PTY output (#2088)', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_known', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({ agentSpawnedAt: { ...s.agentSpawnedAt, a_known: now } }));
      getState().noteLaunchFailure('a_known', 'Codex (app-server) failed to start: no rollout found for thread id 562a');

      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_known', 'sleeping', 1, undefined, '\x1b[?25hsome terminal noise');
      expect(getState().agents['a_known'].errorMessage).toBe('Codex (app-server) failed to start: no rollout found for thread id 562a');
    });

    it('a new wake forgets the previous launch failure (#2088)', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_rewake', kind: 'durable', status: 'error' });
      getState().noteLaunchFailure('a_rewake', 'old reason');
      getState().updateAgentStatus('a_rewake', 'waking');
      expect(getState().agentLaunchFailure['a_rewake']).toBeUndefined();

      useAgentStore.setState((s) => ({ agentSpawnedAt: { ...s.agentSpawnedAt, a_rewake: now } }));
      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_rewake', 'sleeping', 1, undefined, 'fresh output');
      expect(getState().agents['a_rewake'].errorMessage).toBe('fresh output');
    });

    it('a Stop or sleep_agent during the start goes to sleeping, not the error card (#2127)', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);
      for (const id of ['a_stop', 'a_pm']) {
        seedAgent({ id, kind: 'durable', status: 'running' });
        useAgentStore.setState((s) => ({ agentSpawnedAt: { ...s.agentSpawnedAt, [id]: now } }));
      }
      vi.setSystemTime(now + 1000);
      // Main sends the sleep reason just before the exit.
      getState().noteAgentSleep('a_stop', { reason: 'user', at: new Date(now + 900).toISOString() });
      getState().updateAgentStatus('a_stop', 'sleeping', 0);
      getState().noteAgentSleep('a_pm', { reason: 'agent', at: new Date(now + 900).toISOString(), by: 'PM' });
      getState().updateAgentStatus('a_pm', 'sleeping', 0);
      expect(getState().agents['a_stop'].status).toBe('sleeping');
      expect(getState().agents['a_pm'].status).toBe('sleeping');
    });

    it('forgets the last sleep reason once the agent is awake again (#2104)', () => {
      seedAgent({ id: 'a_wake', kind: 'durable', status: 'sleeping', lastSleep: { reason: 'agent', at: '2026-10-17T00:00:00.000Z', by: 'PM' } });
      getState().updateAgentStatus('a_wake', 'waking');
      expect(getState().agents['a_wake'].lastSleep).toBeUndefined();
      seedAgent({ id: 'a_run', kind: 'durable', status: 'sleeping', lastSleep: { reason: 'user', at: '2026-10-17T00:00:00.000Z' } });
      getState().updateAgentStatus('a_run', 'running');
      expect(getState().agents['a_run'].lastSleep).toBeUndefined();
    });

    it('an early crash is still a launch failure, even after an earlier Stop (#2127)', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);
      // A Stop from the previous run doesn't excuse this run's crash.
      seedAgent({ id: 'a_crash', kind: 'durable', status: 'running', lastSleep: { reason: 'user', at: new Date(now - 60_000).toISOString() } });
      useAgentStore.setState((s) => ({ agentSpawnedAt: { ...s.agentSpawnedAt, a_crash: now } }));
      vi.setSystemTime(now + 1000);
      getState().noteAgentSleep('a_crash', { reason: 'crashed', at: new Date(now + 900).toISOString(), exitCode: 1 });
      getState().updateAgentStatus('a_crash', 'sleeping', 1, undefined, 'boom');
      expect(getState().agents['a_crash'].status).toBe('error');

      seedAgent({ id: 'a_old_stop', kind: 'durable', status: 'running', lastSleep: { reason: 'user', at: new Date(now - 60_000).toISOString() } });
      useAgentStore.setState((s) => ({ agentSpawnedAt: { ...s.agentSpawnedAt, a_old_stop: now } }));
      getState().updateAgentStatus('a_old_stop', 'sleeping', 1, undefined, 'boom');
      expect(getState().agents['a_old_stop'].status).toBe('error');
    });

    it('durable sleeping <3s falls back to generic message when no PTY output', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_noptybuf', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({
        agentSpawnedAt: { ...s.agentSpawnedAt, a_noptybuf: now },
      }));

      vi.setSystemTime(now + 1000);
      getState().updateAgentStatus('a_noptybuf', 'sleeping', 1, undefined, '');
      expect(getState().agents['a_noptybuf'].status).toBe('error');
      expect(getState().agents['a_noptybuf'].errorMessage).toContain('exited immediately');
    });

    it('durable sleeping >3s stays sleeping', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_late', kind: 'durable', status: 'running' });
      useAgentStore.setState((s) => ({
        agentSpawnedAt: { ...s.agentSpawnedAt, a_late: now },
      }));

      vi.setSystemTime(now + 5000); // 5s later
      getState().updateAgentStatus('a_late', 'sleeping');
      expect(getState().agents['a_late'].status).toBe('sleeping');
      expect(getState().agents['a_late'].errorMessage).toBeUndefined();
    });

    it('quick agent sleeping <3s stays sleeping (not error)', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'q_early', kind: 'quick', status: 'running' });
      useAgentStore.setState((s) => ({
        agentSpawnedAt: { ...s.agentSpawnedAt, q_early: now },
      }));

      vi.setSystemTime(now + 1000); // 1s later
      getState().updateAgentStatus('q_early', 'sleeping');
      // Quick agents don't have the early-exit-to-error logic
      expect(getState().agents['q_early'].status).toBe('sleeping');
    });

    it('records terminal time for quick agents when they stop', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'q_done', kind: 'quick', status: 'running' });
      getState().updateAgentStatus('q_done', 'sleeping');

      expect(getState().agentTerminalAt['q_done']).toBe(now);
    });

    it('clears detailedStatus when agent stops', () => {
      seedAgent({ id: 'a_stop', status: 'running' });
      useAgentStore.setState((s) => ({
        agentDetailedStatus: {
          ...s.agentDetailedStatus,
          a_stop: { state: 'working', message: 'Reading file', timestamp: Date.now() },
        },
      }));

      getState().updateAgentStatus('a_stop', 'sleeping');
      expect(getState().agentDetailedStatus['a_stop']).toBeUndefined();
    });
  });

  describe('handleHookEvent', () => {
    it('ignores stop events for non-running agents', () => {
      seedAgent({ id: 'a_sleep', status: 'sleeping' });
      getState().handleHookEvent('a_sleep', { kind: 'stop', timestamp: Date.now() });
      expect(getState().agents['a_sleep'].status).toBe('sleeping');
      expect(getState().agentDetailedStatus['a_sleep']).toBeUndefined();
    });

    it('transitions sleeping agent to running on non-stop hook event (annex wake)', () => {
      seedAgent({ id: 'a_wake', status: 'sleeping', kind: 'durable', exitCode: 0 });
      const event: AgentHookEvent = { kind: 'pre_tool', toolName: 'Read', toolVerb: 'Reading file', timestamp: Date.now() };
      getState().handleHookEvent('a_wake', event);
      expect(getState().agents['a_wake'].status).toBe('running');
      expect(getState().agents['a_wake'].exitCode).toBeUndefined();
      expect(getState().agentSpawnedAt['a_wake']).toBeDefined();
      // Should also process the hook event
      expect(getState().agentDetailedStatus['a_wake']).toBeDefined();
      expect(getState().agentDetailedStatus['a_wake'].state).toBe('working');
    });

    it('clears quick-agent terminal time when a sleeping agent wakes', () => {
      seedAgent({ id: 'q_wake', kind: 'quick', status: 'sleeping' });
      useAgentStore.setState((s) => ({
        agentTerminalAt: { ...s.agentTerminalAt, q_wake: 123 },
      }));

      getState().handleHookEvent('q_wake', { kind: 'pre_tool', timestamp: 100 });

      expect(getState().agents['q_wake'].status).toBe('running');
      expect(getState().agentTerminalAt['q_wake']).toBeUndefined();
    });

    it('transitions error agent to running on hook event', () => {
      seedAgent({ id: 'a_err', status: 'error', kind: 'durable', errorMessage: 'launch failed' });
      getState().handleHookEvent('a_err', { kind: 'pre_tool', timestamp: 100 });
      expect(getState().agents['a_err'].status).toBe('running');
      expect(getState().agents['a_err'].errorMessage).toBeUndefined();
    });

    it('pre_tool sets state:working with tool verb', () => {
      seedAgent({ id: 'a_pre', status: 'running' });
      getState().handleHookEvent('a_pre', { kind: 'pre_tool', toolName: 'Read', toolVerb: 'Reading file', timestamp: 100 });
      const status = getState().agentDetailedStatus['a_pre'];
      expect(status.state).toBe('working');
      expect(status.message).toBe('Reading file');
    });

    it('post_tool sets state:idle, "Thinking"', () => {
      seedAgent({ id: 'a_post', status: 'running' });
      getState().handleHookEvent('a_post', { kind: 'post_tool', timestamp: 100 });
      const status = getState().agentDetailedStatus['a_post'];
      expect(status.state).toBe('idle');
      expect(status.message).toBe('Thinking');
    });

    it('tool_error sets state:tool_error', () => {
      seedAgent({ id: 'a_fail', status: 'running' });
      getState().handleHookEvent('a_fail', { kind: 'tool_error', toolName: 'Bash', timestamp: 100 });
      const status = getState().agentDetailedStatus['a_fail'];
      expect(status.state).toBe('tool_error');
      expect(status.message).toContain('Bash');
    });

    it('stop sets state:idle, "Idle"', () => {
      seedAgent({ id: 'a_stop2', status: 'running' });
      getState().handleHookEvent('a_stop2', { kind: 'stop', timestamp: 100 });
      const status = getState().agentDetailedStatus['a_stop2'];
      expect(status.state).toBe('idle');
      expect(status.message).toBe('Idle');
    });

    it('notification sets state:idle with event message', () => {
      seedAgent({ id: 'a_notif', status: 'running' });
      getState().handleHookEvent('a_notif', { kind: 'notification', message: 'Awaiting a response', timestamp: 100 });
      const status = getState().agentDetailedStatus['a_notif'];
      expect(status.state).toBe('idle');
      expect(status.message).toBe('Awaiting a response');
    });

    it('permission_request sets state:needs_permission with toolName', () => {
      seedAgent({ id: 'a_perm', status: 'running' });
      getState().handleHookEvent('a_perm', { kind: 'permission_request', toolName: 'Bash', timestamp: 100 });
      const status = getState().agentDetailedStatus['a_perm'];
      expect(status.state).toBe('needs_permission');
      expect(status.message).toBe('Needs permission');
      expect(status.toolName).toBe('Bash');
    });

    it('unknown event kind causes no state change', () => {
      seedAgent({ id: 'a_unk', status: 'running' });
      getState().handleHookEvent('a_unk', { kind: 'unknown_event' as any, timestamp: 100 });
      expect(getState().agentDetailedStatus['a_unk']).toBeUndefined();
    });

    it('needs_permission is not overwritten by notification events', () => {
      seedAgent({ id: 'a_guard', status: 'running' });
      getState().handleHookEvent('a_guard', { kind: 'permission_request', toolName: 'Bash', timestamp: 100 });
      expect(getState().agentDetailedStatus['a_guard'].state).toBe('needs_permission');

      // A notification arrives while waiting for permission — should be ignored
      getState().handleHookEvent('a_guard', { kind: 'notification', message: 'Waiting', timestamp: 200 });
      expect(getState().agentDetailedStatus['a_guard'].state).toBe('needs_permission');
    });

    it('needs_permission is not overwritten by stop events', () => {
      seedAgent({ id: 'a_guard2', status: 'running' });
      getState().handleHookEvent('a_guard2', { kind: 'permission_request', toolName: 'Edit', timestamp: 100 });

      getState().handleHookEvent('a_guard2', { kind: 'stop', timestamp: 200 });
      expect(getState().agentDetailedStatus['a_guard2'].state).toBe('needs_permission');
    });

    it('needs_permission is not overwritten by post_tool events', () => {
      seedAgent({ id: 'a_guard3', status: 'running' });
      getState().handleHookEvent('a_guard3', { kind: 'permission_request', toolName: 'Bash', timestamp: 100 });

      getState().handleHookEvent('a_guard3', { kind: 'post_tool', timestamp: 200 });
      expect(getState().agentDetailedStatus['a_guard3'].state).toBe('needs_permission');
    });

    it('needs_permission IS cleared by pre_tool (permission granted)', () => {
      seedAgent({ id: 'a_grant', status: 'running' });
      getState().handleHookEvent('a_grant', { kind: 'permission_request', toolName: 'Bash', timestamp: 100 });
      expect(getState().agentDetailedStatus['a_grant'].state).toBe('needs_permission');

      // pre_tool means permission was granted and tool is now executing
      getState().handleHookEvent('a_grant', { kind: 'pre_tool', toolName: 'Bash', toolVerb: 'Running command', timestamp: 200 });
      expect(getState().agentDetailedStatus['a_grant'].state).toBe('working');
    });

    it('needs_permission IS updated by a new permission_request', () => {
      seedAgent({ id: 'a_newperm', status: 'running' });
      getState().handleHookEvent('a_newperm', { kind: 'permission_request', toolName: 'Bash', timestamp: 100 });

      // New permission request replaces old one
      getState().handleHookEvent('a_newperm', { kind: 'permission_request', toolName: 'Edit', timestamp: 200 });
      expect(getState().agentDetailedStatus['a_newperm'].state).toBe('needs_permission');
      expect(getState().agentDetailedStatus['a_newperm'].toolName).toBe('Edit');
    });
  });

  describe('clearStaleStatuses', () => {
    it('clears statuses older than 30s for running agents', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_stale', status: 'running' });
      useAgentStore.setState((s) => ({
        agentDetailedStatus: {
          ...s.agentDetailedStatus,
          a_stale: { state: 'working', message: 'Reading file', timestamp: now - 35000 },
        },
      }));

      getState().clearStaleStatuses();
      expect(getState().agentDetailedStatus['a_stale']).toBeUndefined();
    });

    it('preserves recent statuses', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_fresh', status: 'running' });
      useAgentStore.setState((s) => ({
        agentDetailedStatus: {
          ...s.agentDetailedStatus,
          a_fresh: { state: 'working', message: 'Reading file', timestamp: now - 5000 },
        },
      }));

      getState().clearStaleStatuses();
      expect(getState().agentDetailedStatus['a_fresh']).toBeDefined();
    });

    it('does not notify subscribers when nothing is cleared', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_fresh', status: 'running' });
      useAgentStore.setState((s) => ({
        agentDetailedStatus: {
          ...s.agentDetailedStatus,
          a_fresh: { state: 'working', message: 'Reading file', timestamp: now - 5000 },
        },
      }));

      const listener = vi.fn();
      const unsubscribe = useAgentStore.subscribe(listener);

      getState().clearStaleStatuses();

      expect(listener).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('does not clear needs_permission even if stale', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'a_perm_stale', status: 'running' });
      useAgentStore.setState((s) => ({
        agentDetailedStatus: {
          ...s.agentDetailedStatus,
          a_perm_stale: { state: 'needs_permission', message: 'Needs permission', timestamp: now - 60000 },
        },
      }));

      getState().clearStaleStatuses();
      expect(getState().agentDetailedStatus['a_perm_stale']).toBeDefined();
    });

    it('prunes completed quick agents older than the retention window', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'q_old', kind: 'quick', status: 'sleeping' });
      seedAgent({ id: 'q_recent', kind: 'quick', status: 'sleeping' });
      useAgentStore.setState((s) => ({
        agentTerminalAt: {
          ...s.agentTerminalAt,
          q_old: now - 61_000,
          q_recent: now - 5_000,
        },
      }));

      getState().clearStaleStatuses();

      expect(getState().agents['q_old']).toBeUndefined();
      expect(getState().agents['q_recent']).toBeDefined();
    });

    it('retains only the newest completed quick agents when the cap is exceeded', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      for (let index = 0; index < 22; index += 1) {
        seedAgent({ id: `q_${index}`, kind: 'quick', status: 'sleeping' });
      }
      useAgentStore.setState((s) => ({
        agentTerminalAt: Object.fromEntries(
          Array.from({ length: 22 }, (_, index) => [`q_${index}`, now - index * 1_000]),
        ),
        agentSpawnedAt: s.agentSpawnedAt,
      }));

      getState().clearStaleStatuses();

      expect(Object.keys(getState().agents)).toHaveLength(20);
      expect(getState().agents.q_0).toBeDefined();
      expect(getState().agents.q_19).toBeDefined();
      expect(getState().agents.q_20).toBeUndefined();
      expect(getState().agents.q_21).toBeUndefined();
    });

    it('does not prune a protected completed quick agent', () => {
      vi.useFakeTimers();
      const now = Date.now();
      vi.setSystemTime(now);

      seedAgent({ id: 'q_active', kind: 'quick', status: 'sleeping' });
      useAgentStore.setState((s) => ({
        activeAgentId: 'q_active',
        agentTerminalAt: { ...s.agentTerminalAt, q_active: now - 61_000 },
      }));

      getState().clearStaleStatuses();

      expect(getState().agents['q_active']).toBeDefined();
    });
  });

  describe('toolVerb (tested via handleHookEvent)', () => {
    it('tool verb from event is used as message', () => {
      const mappings: Record<string, string> = {
        Bash: 'Running command',
        Edit: 'Editing file',
        Write: 'Writing file',
        Read: 'Reading file',
        Glob: 'Searching files',
        Grep: 'Searching code',
        Task: 'Running task',
        WebSearch: 'Searching web',
        WebFetch: 'Fetching page',
      };

      for (const [tool, expected] of Object.entries(mappings)) {
        seedAgent({ id: `a_tool_${tool}`, status: 'running' });
        getState().handleHookEvent(`a_tool_${tool}`, { kind: 'pre_tool', toolName: tool, toolVerb: expected, timestamp: 100 });
        expect(getState().agentDetailedStatus[`a_tool_${tool}`].message).toBe(expected);
      }
    });

    it('undefined toolVerb shows "Working"', () => {
      seedAgent({ id: 'a_noname', status: 'running' });
      getState().handleHookEvent('a_noname', { kind: 'pre_tool', timestamp: 100 });
      expect(getState().agentDetailedStatus['a_noname'].message).toBe('Working');
    });
  });

  describe('renameAgent', () => {
    it('updates the agent name in local state', async () => {
      seedAgent({ id: 'a_ren', name: 'old-name' });
      await getState().renameAgent('a_ren', 'new-name', '/proj');
      expect(getState().agents['a_ren'].name).toBe('new-name');
      expect(getState().agents['a_ren'].color).toBe('indigo'); // unchanged
    });

    it('calls renameDurable IPC', async () => {
      seedAgent({ id: 'a_ren_ipc' });
      await getState().renameAgent('a_ren_ipc', 'renamed', '/proj');
      expect(window.clubhouse.agent.renameDurable).toHaveBeenCalledWith('/proj', 'a_ren_ipc', 'renamed');
    });

    it('skips update when agent is missing', async () => {
      const before = { ...getState().agents };
      await getState().renameAgent('nonexistent', 'ghost', '/proj');
      expect(getState().agents).toEqual(before);
      expect(getState().agents['nonexistent']).toBeUndefined();
    });
  });

  describe('updateAgent', () => {
    it('patches name in local state', async () => {
      seedAgent({ id: 'a_upd', name: 'old' });
      await getState().updateAgent('a_upd', { name: 'new' }, '/proj');
      expect(getState().agents['a_upd'].name).toBe('new');
      expect(getState().agents['a_upd'].color).toBe('indigo'); // unchanged
    });

    it('patches color in local state', async () => {
      seedAgent({ id: 'a_color', color: 'indigo' });
      await getState().updateAgent('a_color', { color: 'emerald' }, '/proj');
      expect(getState().agents['a_color'].color).toBe('emerald');
    });

    it('sets icon in local state', async () => {
      seedAgent({ id: 'a_icon' });
      await getState().updateAgent('a_icon', { icon: 'a_icon.png' }, '/proj');
      expect(getState().agents['a_icon'].icon).toBe('a_icon.png');
    });

    it('clears icon (null → undefined) in local state', async () => {
      seedAgent({ id: 'a_clear', icon: 'a_clear.png' });
      await getState().updateAgent('a_clear', { icon: null }, '/proj');
      expect(getState().agents['a_clear'].icon).toBeUndefined();
    });

    it('calls updateDurable IPC', async () => {
      seedAgent({ id: 'a_ipc' });
      await getState().updateAgent('a_ipc', { name: 'x', color: 'amber' }, '/proj');
      expect(window.clubhouse.agent.updateDurable).toHaveBeenCalledWith('/proj', 'a_ipc', { name: 'x', color: 'amber' });
    });
  });

  describe('removeAgent', () => {
    it('removes from agents map', () => {
      seedAgent({ id: 'a_rem' });
      getState().removeAgent('a_rem');
      expect(getState().agents['a_rem']).toBeUndefined();
    });

    it('clears activeAgentId if it was removed agent', () => {
      seedAgent({ id: 'a_active' });
      useAgentStore.setState({ activeAgentId: 'a_active' });
      getState().removeAgent('a_active');
      expect(getState().activeAgentId).toBeNull();
    });

    it('preserves activeAgentId if different agent', () => {
      seedAgent({ id: 'a_other' });
      seedAgent({ id: 'a_keep_active' });
      useAgentStore.setState({ activeAgentId: 'a_keep_active' });
      getState().removeAgent('a_other');
      expect(getState().activeAgentId).toBe('a_keep_active');
    });

    it('clears per-agent metadata when an agent is removed', () => {
      seedAgent({ id: 'a_cleanup', projectId: 'proj_1' });
      useAgentStore.setState({
        activeAgentId: 'a_cleanup',
        agentSettingsOpenFor: 'a_cleanup',
        deleteDialogAgent: 'a_cleanup',
        agentSpawnedAt: { a_cleanup: 11, keep: 21 },
        agentTerminalAt: { a_cleanup: 12, keep: 22 },
        agentDetailedStatus: {
          a_cleanup: { state: 'idle', message: 'Idle', timestamp: 1 },
          keep: { state: 'working', message: 'Reading', timestamp: 2 },
        },
        cancelledAgentIds: { a_cleanup: true, keep: true },
        agentIcons: { a_cleanup: 'icon-cleanup', keep: 'icon-keep' },
        projectActiveAgent: { proj_1: 'a_cleanup', proj_2: 'keep' },
      });

      getState().removeAgent('a_cleanup');

      expect(getState().agentSpawnedAt['a_cleanup']).toBeUndefined();
      expect(getState().agentTerminalAt['a_cleanup']).toBeUndefined();
      expect(getState().agentDetailedStatus['a_cleanup']).toBeUndefined();
      expect(getState().cancelledAgentIds['a_cleanup']).toBeUndefined();
      expect(getState().agentIcons['a_cleanup']).toBeUndefined();
      expect(getState().activeAgentId).toBeNull();
      expect(getState().agentSettingsOpenFor).toBeNull();
      expect(getState().deleteDialogAgent).toBeNull();
      expect(getState().projectActiveAgent.proj_1).toBeUndefined();
      expect(getState().projectActiveAgent.proj_2).toBe('keep');
      expect(getState().agentSpawnedAt.keep).toBe(21);
      expect(getState().agentIcons.keep).toBe('icon-keep');
    });
  });

  describe('per-project active agent persistence', () => {
    it('setActiveAgent with projectId saves to projectActiveAgent', () => {
      seedAgent({ id: 'a1', projectId: 'proj_1' });
      getState().setActiveAgent('a1', 'proj_1');
      expect(getState().projectActiveAgent['proj_1']).toBe('a1');
    });

    it('setActiveAgent without projectId does not save', () => {
      seedAgent({ id: 'a1' });
      getState().setActiveAgent('a1');
      expect(getState().projectActiveAgent).toEqual({});
    });

    it('setActiveAgent(null) clears active agent for project', () => {
      useAgentStore.setState({ projectActiveAgent: { proj_1: 'a1' } });
      getState().setActiveAgent(null, 'proj_1');
      expect(getState().projectActiveAgent['proj_1']).toBeNull();
    });

    it('restoreProjectAgent restores saved agent for project', () => {
      seedAgent({ id: 'a1', projectId: 'proj_1' });
      useAgentStore.setState({ projectActiveAgent: { proj_1: 'a1' } });
      getState().restoreProjectAgent('proj_1');
      expect(getState().activeAgentId).toBe('a1');
    });

    it('restoreProjectAgent sets null if saved agent belongs to different project', () => {
      seedAgent({ id: 'a1', projectId: 'proj_2' });
      useAgentStore.setState({ projectActiveAgent: { proj_1: 'a1' }, activeAgentId: 'a1' });
      getState().restoreProjectAgent('proj_1');
      expect(getState().activeAgentId).toBeNull();
    });

    it('restoreProjectAgent sets null if no saved agent', () => {
      useAgentStore.setState({ activeAgentId: 'some_agent' });
      getState().restoreProjectAgent('proj_new');
      expect(getState().activeAgentId).toBeNull();
    });

    it('restoreProjectAgent sets null if saved agent no longer exists', () => {
      useAgentStore.setState({ projectActiveAgent: { proj_1: 'deleted_agent' }, activeAgentId: 'something' });
      getState().restoreProjectAgent('proj_1');
      expect(getState().activeAgentId).toBeNull();
    });

    it('removeAgent clears projectActiveAgent for the removed agent', () => {
      seedAgent({ id: 'a_rem', projectId: 'proj_1' });
      useAgentStore.setState({ projectActiveAgent: { proj_1: 'a_rem' }, activeAgentId: 'a_rem' });
      getState().removeAgent('a_rem');
      expect(getState().projectActiveAgent['proj_1']).toBeUndefined();
    });

    it('removeAgent preserves projectActiveAgent for other projects', () => {
      seedAgent({ id: 'a_rem', projectId: 'proj_1' });
      seedAgent({ id: 'a_keep', projectId: 'proj_2' });
      useAgentStore.setState({ projectActiveAgent: { proj_1: 'a_rem', proj_2: 'a_keep' } });
      getState().removeAgent('a_rem');
      expect(getState().projectActiveAgent['proj_2']).toBe('a_keep');
    });

    it('openAgentSettings saves to projectActiveAgent', () => {
      seedAgent({ id: 'a_settings', projectId: 'proj_1' });
      getState().openAgentSettings('a_settings');
      expect(getState().projectActiveAgent['proj_1']).toBe('a_settings');
    });

    it('different projects maintain independent active agents', () => {
      seedAgent({ id: 'a1', projectId: 'proj_1' });
      seedAgent({ id: 'a2', projectId: 'proj_2' });
      getState().setActiveAgent('a1', 'proj_1');
      getState().setActiveAgent('a2', 'proj_2');
      expect(getState().projectActiveAgent['proj_1']).toBe('a1');
      expect(getState().projectActiveAgent['proj_2']).toBe('a2');
    });
  });

  describe('spawnQuickAgent with quick agent defaults', () => {
    const mockAgent = window.clubhouse.agent as any;

    beforeEach(() => {
      mockAgent.spawnAgent.mockResolvedValue(undefined);
      mockAgent.getSummaryInstruction.mockResolvedValue('Write summary to /tmp/clubhouse-summary-test.json');
      mockAgent.getDurableConfig.mockResolvedValue(null);
    });

    it('parent with systemPrompt — included in spawnAgent systemPrompt', async () => {
      seedAgent({ id: 'parent_1', kind: 'durable', worktreePath: '/wt/parent' });
      mockAgent.getDurableConfig.mockResolvedValue({
        id: 'parent_1',
        name: 'parent',
        quickAgentDefaults: { systemPrompt: 'Be concise and focused' },
      });

      await getState().spawnQuickAgent('proj_1', '/project', 'do stuff', undefined, 'parent_1');

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.systemPrompt).toContain('Be concise and focused');
      expect(spawnCall.systemPrompt).toContain('clubhouse-summary');
    });

    it('passes a template to main with the generated name, and nothing without one (D25)', async () => {
      const projectPath = path.join(path.sep, 'work', 'proj');
      const id = await getState().spawnQuickAgent('proj_1', projectPath, 'do stuff', undefined, undefined, 'codex-cli', undefined, undefined, undefined, { managedTemplateId: 'tpl-1' });
      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.managedTemplate).toEqual({ id: 'tpl-1', agentName: getState().agents[id].name });
      // Kept on the agent, so its finished record can retry from the same template.
      expect(getState().agents[id].managedTemplateId).toBe('tpl-1');
      const plain = await getState().spawnQuickAgent('proj_1', projectPath, 'again');
      expect(mockAgent.spawnAgent.mock.calls[1][0]).not.toHaveProperty('managedTemplate');
      expect(getState().agents[plain]).not.toHaveProperty('managedTemplateId');
    });

    it('passes one launch\'s part changes to main and keeps them on the agent, and only that launch (#2928)', async () => {
      const projectPath = path.join(path.sep, 'work', 'proj');
      const id = await getState().spawnQuickAgent('proj_1', projectPath, 'do stuff', undefined, undefined, undefined, undefined, undefined, undefined, { managedTemplateId: 'tpl-1', addParts: ['p-a'], removeParts: ['p-b'] });
      expect(mockAgent.spawnAgent.mock.calls[0][0].managedTemplate).toEqual({ id: 'tpl-1', agentName: getState().agents[id].name, addParts: ['p-a'], removeParts: ['p-b'] });
      expect(getState().agents[id].managedQuickChanges).toEqual({ added: ['p-a'], removed: ['p-b'] });
      const next = await getState().spawnQuickAgent('proj_1', projectPath, 'again', undefined, undefined, undefined, undefined, undefined, undefined, { managedTemplateId: 'tpl-1' });
      expect(mockAgent.spawnAgent.mock.calls[1][0].managedTemplate).toEqual({ id: 'tpl-1', agentName: getState().agents[next].name });
      expect(getState().agents[next]).not.toHaveProperty('managedQuickChanges');
    });

    it('parent with allowedTools — passes to spawnAgent', async () => {
      seedAgent({ id: 'parent_2', kind: 'durable', worktreePath: '/wt/parent' });
      mockAgent.getDurableConfig.mockResolvedValue({
        id: 'parent_2',
        name: 'parent',
        quickAgentDefaults: { allowedTools: ['Bash(npm test:*)', 'Edit'] },
      });

      await getState().spawnQuickAgent('proj_1', '/project', 'do stuff', undefined, 'parent_2');

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.allowedTools).toEqual(['Bash(npm test:*)', 'Edit']);
    });

    it('parent with defaultModel, no explicit model — uses parent model', async () => {
      seedAgent({ id: 'parent_3', kind: 'durable', worktreePath: '/wt/parent' });
      mockAgent.getDurableConfig.mockResolvedValue({
        id: 'parent_3',
        name: 'parent',
        quickAgentDefaults: { defaultModel: 'haiku' },
      });

      await getState().spawnQuickAgent('proj_1', '/project', 'do stuff', undefined, 'parent_3');

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.model).toBe('haiku');
    });

    it('explicit model overrides parent defaultModel', async () => {
      seedAgent({ id: 'parent_4', kind: 'durable', worktreePath: '/wt/parent' });
      mockAgent.getDurableConfig.mockResolvedValue({
        id: 'parent_4',
        name: 'parent',
        quickAgentDefaults: { defaultModel: 'haiku' },
      });

      await getState().spawnQuickAgent('proj_1', '/project', 'do stuff', 'opus', 'parent_4');

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.model).toBe('opus');
    });

    it('orphan quick agent — no getDurableConfig call', async () => {
      await getState().spawnQuickAgent('proj_1', '/project', 'do stuff');

      expect(mockAgent.getDurableConfig).not.toHaveBeenCalled();
    });

    it('calls spawnAgent with correct params', async () => {
      await getState().spawnQuickAgent('proj_1', '/project', 'do stuff', 'sonnet');

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.projectPath).toBe('/project');
      expect(spawnCall.cwd).toBe('/project');
      expect(spawnCall.kind).toBe('quick');
      expect(spawnCall.model).toBe('sonnet');
      expect(spawnCall.mission).toBe('do stuff');
    });

    it('does not create malformed agent entry if agent was removed before catch', async () => {
      mockAgent.spawnAgent.mockImplementation(async ({ agentId }: { agentId: string }) => {
        // Simulate concurrent removal of the agent before the error
        useAgentStore.setState((s) => {
          const { [agentId]: _, ...rest } = s.agents;
          return { agents: rest };
        });
        throw new Error('spawn failed');
      });

      await expect(getState().spawnQuickAgent('proj_1', '/project', 'do stuff')).rejects.toThrow('spawn failed');

      // The agents map should be empty — no malformed entry
      const agents = getState().agents;
      expect(Object.keys(agents)).toHaveLength(0);
    });
  });

  describe('reorderAgents', () => {
    it('calls reorderDurable IPC with correct args', async () => {
      await getState().reorderAgents('/project', ['id_b', 'id_a', 'id_c']);
      expect(window.clubhouse.agent.reorderDurable).toHaveBeenCalledWith('/project', ['id_b', 'id_a', 'id_c']);
    });
  });

  describe('spawnDurableAgent', () => {
    const mockAgent = window.clubhouse.agent as any;

    beforeEach(() => {
      mockAgent.spawnAgent.mockResolvedValue(undefined);
    });

    it('never starts a deleted helper (#2224)', async () => {
      const config = {
        id: 'durable_disposed', name: 'gone', color: 'indigo', createdAt: '2024-01-01',
        parentAgentId: 'durable_parent', disposedAt: '2026-10-18T00:00:00.000Z',
      };
      await expect(getState().spawnDurableAgent('proj_1', '/project', config, false)).rejects.toThrow(/deleted/);
      expect(mockAgent.spawnAgent).not.toHaveBeenCalled();
      expect(getState().agents['durable_disposed']).toBeUndefined();
    });

    // The Sleeping view's wake with a task (#2038) resumes AND sends a new task;
    // unlike the restart resume queue (#2074), it must keep the mission.
    it('wake with a task resumes the last session and delivers the task', async () => {
      const config = {
        id: 'durable_wake', name: 'wake-agent', color: 'indigo', worktreePath: '/wt/wake',
        branch: 'wake/standby', createdAt: '2024-01-01', lastSessionId: 'sess-9',
      };
      await getState().spawnDurableAgent('proj_1', '/project', config, true, 'Fix the flaky test');
      expect(mockAgent.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'durable_wake', kind: 'durable', resume: true, sessionId: 'sess-9', mission: 'Fix the flaky test',
      }));
    });

    it('does not mark a start running when it was killed before the spawn returned (#2087)', async () => {
      const config = { id: 'durable_killed', name: 'killed-agent', color: 'indigo', createdAt: '2024-01-01' };
      // Main cancels the chat start on kill: the exit (sleeping) lands before spawnAgent resolves.
      mockAgent.spawnAgent.mockImplementationOnce(async () => {
        useAgentStore.setState((s) => ({ agents: { ...s.agents, durable_killed: { ...s.agents.durable_killed, status: 'sleeping' } } }));
      });
      await getState().spawnDurableAgent('proj_1', '/project', config, false);
      expect(getState().agents['durable_killed'].status).toBe('sleeping');
    });

    it('preserves icon from config so avatar does not reset to initials', async () => {
      const config = {
        id: 'durable_icon',
        name: 'icon-agent',
        color: 'indigo',
        icon: 'durable_icon.png',
        worktreePath: '/wt/icon-agent',
        branch: 'icon-agent/standby',
        createdAt: '2024-01-01',
        model: 'sonnet',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, true);

      const agent = getState().agents['durable_icon'];
      expect(agent).toBeDefined();
      expect(agent.icon).toBe('durable_icon.png');
      expect(agent.status).toBe('running');
    });

    it('works without icon in config', async () => {
      const config = {
        id: 'durable_noicon',
        name: 'no-icon-agent',
        color: 'emerald',
        createdAt: '2024-01-01',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, true);

      const agent = getState().agents['durable_noicon'];
      expect(agent).toBeDefined();
      expect(agent.icon).toBeUndefined();
    });

    it('passes resume=true to spawnAgent when waking agent', async () => {
      const config = {
        id: 'durable_resume',
        name: 'resume-agent',
        color: 'indigo',
        worktreePath: '/wt/resume-agent',
        createdAt: '2024-01-01',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, true);

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.resume).toBe(true);
    });

    it('passes resume=false to spawnAgent when cold starting', async () => {
      const config = {
        id: 'durable_cold',
        name: 'cold-agent',
        color: 'indigo',
        createdAt: '2024-01-01',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, false);

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.resume).toBe(false);
    });

    it('passes lastSessionId when resume=true and config has lastSessionId', async () => {
      const config = {
        id: 'durable_sessid',
        name: 'sessid-agent',
        color: 'indigo',
        createdAt: '2024-01-01',
        lastSessionId: 'sess-abc-123',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, true);

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.resume).toBe(true);
      expect(spawnCall.sessionId).toBe('sess-abc-123');
    });

    it('does not pass sessionId when resume=false even if config has lastSessionId', async () => {
      const config = {
        id: 'durable_nosess',
        name: 'nosess-agent',
        color: 'indigo',
        createdAt: '2024-01-01',
        lastSessionId: 'sess-abc-123',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, false);

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.resume).toBe(false);
      expect(spawnCall.sessionId).toBeUndefined();
    });

    it('passes undefined sessionId when resume=true but config has no lastSessionId', async () => {
      const config = {
        id: 'durable_nolast',
        name: 'nolast-agent',
        color: 'indigo',
        createdAt: '2024-01-01',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, true);

      const spawnCall = mockAgent.spawnAgent.mock.calls[0][0];
      expect(spawnCall.resume).toBe(true);
      expect(spawnCall.sessionId).toBeUndefined();
    });

    it('sets resuming=true on agent when resume=true', async () => {
      const config = {
        id: 'durable_resuming',
        name: 'resuming-agent',
        color: 'indigo',
        createdAt: '2024-01-01',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, true);
      expect(getState().agents['durable_resuming'].resuming).toBe(true);
    });

    it('does not set resuming when resume=false', async () => {
      const config = {
        id: 'durable_noresume',
        name: 'noresume-agent',
        color: 'indigo',
        createdAt: '2024-01-01',
      };

      await getState().spawnDurableAgent('proj_1', '/project', config, false);
      expect(getState().agents['durable_noresume'].resuming).toBeUndefined();
    });

    it('does not create malformed agent entry if agent was removed before catch', async () => {
      mockAgent.spawnAgent.mockImplementation(async ({ agentId }: { agentId: string }) => {
        // Simulate concurrent removal of the agent before the error
        useAgentStore.setState((s) => {
          const { [agentId]: _, ...rest } = s.agents;
          return { agents: rest };
        });
        throw new Error('spawn failed');
      });

      const config = {
        id: 'durable_removed',
        name: 'removed-agent',
        color: 'indigo',
        createdAt: '2024-01-01',
      };

      await expect(getState().spawnDurableAgent('proj_1', '/project', config, false)).rejects.toThrow('spawn failed');

      // The agents map should not contain the removed agent
      expect(getState().agents['durable_removed']).toBeUndefined();
    });
  });

  describe('clearResuming', () => {
    it('clears the resuming flag on an agent', () => {
      seedAgent({ id: 'a_res', resuming: true });
      getState().clearResuming('a_res');
      expect(getState().agents['a_res'].resuming).toBeUndefined();
    });

    it('no-op if agent is not resuming', () => {
      seedAgent({ id: 'a_nores' });
      const before = getState().agents;
      getState().clearResuming('a_nores');
      // Should return same state reference (no mutation)
      expect(getState().agents).toBe(before);
    });

    it('no-op for unknown agent', () => {
      const before = getState().agents;
      getState().clearResuming('nonexistent');
      expect(getState().agents).toBe(before);
    });
  });

  describe('syncDurableDisplay (#2597)', () => {
    it('leaves an agent alone when its record is a disposed helper\'s short row', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'h1', name: 'helper', color: 'rose', emoji: '🐙', projectId: 'p1', status: 'sleeping', kind: 'durable' });
      const before = getState().agents;
      mockAgent.listDurable.mockResolvedValue([{ id: 'h1', name: 'helper', color: 'rose', createdAt: 'x', disposedAt: 'y' }]);

      await getState().syncDurableDisplay('/project');

      expect(getState().agents).toBe(before);
    });

    const config = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, color: 'indigo', createdAt: '2024-01-01', ...extra });

    it('takes how loaded durable agents look, while they run too, and adds nothing', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'running', name: 'running', color: 'indigo', projectId: 'proj_1', status: 'running', kind: 'durable' });
      mockAgent.listDurable.mockResolvedValue([config('running', { color: 'rose', emoji: '🦊' }), config('not_loaded')]);

      await getState().syncDurableDisplay('/project');

      expect(getState().agents['running']).toMatchObject({ color: 'rose', emoji: '🦊', status: 'running' });
      expect(getState().agents['not_loaded']).toBeUndefined();
    });

    it('updates the Dispatcher, which is in no project (#2645)', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'dispatcher', name: 'Dispatcher', color: 'indigo', icon: 'dispatcher.1.png', projectId: '__dispatcher__', status: 'running', kind: 'durable' });
      useAgentStore.setState({ agentIcons: { dispatcher: 'data:old' } });
      mockAgent.listDurable.mockResolvedValue([config('dispatcher', { name: 'Dispatcher', color: 'rose', icon: 'dispatcher.2.png' })]);
      mockAgent.readIcon.mockResolvedValue('data:new');

      await getState().syncDurableDisplay('/base/dispatcher');

      expect(mockAgent.listDurable).toHaveBeenCalledWith('/base/dispatcher', { briefDisposed: true });
      expect(getState().agents['dispatcher']).toMatchObject({ color: 'rose', icon: 'dispatcher.2.png', projectId: '__dispatcher__', status: 'running' });
      expect(getState().agentIcons['dispatcher']).toBe('data:new');
    });

    it('leaves the state alone when nothing changed', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'same', name: 'same', color: 'indigo', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      const before = getState().agents;
      mockAgent.listDurable.mockResolvedValue([config('same')]);
      await getState().syncDurableDisplay('/project');
      expect(getState().agents).toBe(before);
    });

    it('refreshes creation state without changing a running or first-start-failed agent', async () => {
      seedAgent({ id: 'creating', status: 'creating' });
      seedAgent({ id: 'failed', status: 'error', creationFailed: true, errorMessage: 'Old failure.' });
      seedAgent({ id: 'running', status: 'running' });
      seedAgent({ id: 'start_failed', status: 'error', errorMessage: 'Login expired.' });
      const worktreePath = path.resolve('project', 'ready');
      vi.mocked(window.clubhouse.agent.listDurable).mockResolvedValue(
        ['creating', 'failed', 'running', 'start_failed'].map((id) => config(id, { worktreePath, branch: 'ready/standby' })),
      );
      await getState().syncDurableDisplay(path.resolve('project'));
      expect(getState().agents.creating).toMatchObject({ status: 'sleeping', worktreePath, branch: 'ready/standby' });
      expect(getState().agents.failed).toMatchObject({ status: 'sleeping', creationFailed: undefined, errorMessage: undefined });
      expect(getState().agents.running.status).toBe('running');
      expect(getState().agents.start_failed).toMatchObject({ status: 'error', errorMessage: 'Login expired.' });
    });

    it('loads a new image and forgets a removed one', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'swap', name: 'swap', color: 'indigo', icon: 'swap.1.png', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      seedAgent({ id: 'drop', name: 'drop', color: 'indigo', icon: 'drop.1.png', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      useAgentStore.setState({ agentIcons: { swap: 'data:old', drop: 'data:old' } });
      mockAgent.listDurable.mockResolvedValue([config('swap', { icon: 'swap.2.png' }), config('drop', { emoji: '🦊' })]);
      mockAgent.readIcon.mockResolvedValue('data:new');

      await getState().syncDurableDisplay('/project');

      expect(mockAgent.readIcon).toHaveBeenCalledWith('swap.2.png');
      expect(getState().agentIcons['swap']).toBe('data:new');
      expect(getState().agentIcons['drop']).toBeUndefined();
    });
  });

  describe('syncDurableMembership (#3183)', () => {
    const config = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, color: 'indigo', createdAt: '2024-01-01', ...extra });

    it('adds an agent created in main (e.g. by the Dispatcher over MCP), with its icon and live status', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'existing', name: 'existing', projectId: 'proj_1', status: 'running', kind: 'durable' });
      mockAgent.listDurable.mockResolvedValue([config('existing'), config('created', { icon: 'created.png', worktreePath: '/p/created', branch: 'created/standby' })]);
      mockAgent.getRunningStatuses.mockResolvedValue(['created']);
      mockAgent.readIcon.mockResolvedValue('data:icon');

      await getState().syncDurableMembership('proj_1', '/project');

      expect(mockAgent.listDurable).toHaveBeenCalledWith('/project', { briefDisposed: true });
      expect(mockAgent.getRunningStatuses).toHaveBeenCalledWith(['created']);
      expect(getState().agents['created']).toMatchObject({
        projectId: 'proj_1', kind: 'durable', name: 'created', status: 'running', worktreePath: '/p/created', branch: 'created/standby',
      });
      expect(getState().agentIcons['created']).toBe('data:icon');
      expect(getState().agents['existing']).toMatchObject({ status: 'running' });
    });

    it('drops a durable agent of the project whose config is gone or deleted', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'kept', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      seedAgent({ id: 'deleted', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      seedAgent({ id: 'disposed', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      seedAgent({ id: 'other_project', projectId: 'proj_2', status: 'sleeping', kind: 'durable' });
      seedAgent({ id: 'quick', projectId: 'proj_1', status: 'running', kind: 'quick' });
      mockAgent.listDurable.mockResolvedValue([config('kept'), config('disposed', { disposedAt: '2024-01-02' })]);

      await getState().syncDurableMembership('proj_1', '/project');

      expect(Object.keys(getState().agents).sort()).toEqual(['kept', 'other_project', 'quick']);
    });

    it('detaches live quick agents and prunes only finished children when a parent disappears (#3182)', async () => {
      seedAgent({ id: 'kept', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      seedAgent({ id: 'deleted', projectId: 'proj_1', status: 'running', kind: 'durable' });
      seedAgent({ id: 'quick_of_deleted', projectId: 'proj_1', status: 'running', kind: 'quick', parentAgentId: 'deleted' });
      seedAgent({ id: 'quick_of_kept', projectId: 'proj_1', status: 'running', kind: 'quick', parentAgentId: 'kept' });
      seedAgent({ id: 'quick_alone', projectId: 'proj_1', status: 'running', kind: 'quick' });
      seedAgent({ id: 'quick_finished', projectId: 'proj_1', status: 'sleeping', kind: 'quick', parentAgentId: 'deleted' });
      useAgentStore.setState({ activeAgentId: 'quick_of_deleted' });
      vi.mocked(window.clubhouse.agent.listDurable).mockResolvedValue([config('kept')]);

      await getState().syncDurableMembership('proj_1', '/project');

      expect(Object.keys(getState().agents).sort()).toEqual(['kept', 'quick_alone', 'quick_of_deleted', 'quick_of_kept']);
      expect(getState().agents.quick_of_deleted.status).toBe('running');
      expect(getState().agents.quick_of_deleted.parentAgentId).toBeUndefined();
      expect(getState().agents.quick_of_kept.parentAgentId).toBe('kept');
      expect(getState().activeAgentId).toBe('quick_of_deleted');
      expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
    });

    it("keeps a creating placeholder and an agent added while the list was read", async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'creating_1_ab12', projectId: 'proj_1', status: 'creating', kind: 'durable' });
      let resolveList: (configs: unknown[]) => void = () => {};
      mockAgent.listDurable.mockReturnValue(new Promise((resolve) => { resolveList = resolve; }));

      const sync = getState().syncDurableMembership('proj_1', '/project');
      seedAgent({ id: 'just_made', projectId: 'proj_1', status: 'running', kind: 'durable' });
      resolveList([]);
      await sync;

      expect(getState().agents['creating_1_ab12']).toBeDefined();
      expect(getState().agents['just_made']).toBeDefined();
    });

    it.each(['managed', 'plain'])('replaces only the correlated placeholder during a slow %s creation', async (kind) => {
      const placeholderId = getState().registerCreatingAgent('proj_1', 'scout', 'indigo', 'copilot-cli');
      const otherId = getState().registerCreatingAgent('proj_2', 'scout', 'indigo', 'copilot-cli');
      useAgentStore.setState({ activeAgentId: placeholderId });
      const record = config('real_scout', {
        name: 'scout', orchestrator: 'copilot-cli',
        creation: { state: 'creating', startedAt: '2026-11-10T00:00:00Z', requestId: placeholderId },
        ...(kind === 'managed' && { managed: { version: 1, blocks: [], skills: [], mcps: [] } }),
      });
      vi.mocked(window.clubhouse.agent.listDurable).mockResolvedValue([record]);
      await getState().syncDurableMembership('proj_1', path.resolve('project'));
      expect(Object.keys(getState().agents).sort()).toEqual([otherId, 'real_scout'].sort());
      expect(getState().agents.real_scout).toMatchObject({ status: 'creating', orchestrator: 'copilot-cli' });
      expect(getState().activeAgentId).toBe('real_scout');
      expect(getState().projectActiveAgent.proj_1).toBe('real_scout');
      expect(getState().projectActiveAgent.proj_2).toBe(otherId);
    });

    it('refreshes an MCP-created row after creation completes without creation events', async () => {
      const mockAgent = window.clubhouse.agent;
      mockAgent.listDurable = vi.fn().mockResolvedValue([config('external', {
        creation: { state: 'creating', startedAt: '2026-11-10T00:00:00Z' },
      })]);
      await getState().syncDurableMembership('proj_1', path.resolve('project'));
      expect(getState().agents.external.status).toBe('creating');
      const worktreePath = path.resolve('project', 'external');
      vi.mocked(mockAgent.listDurable).mockResolvedValue([config('external', { worktreePath, branch: 'external/standby' })]);
      await getState().syncDurableMembership('proj_1', path.resolve('project'));
      expect(getState().agents.external).toMatchObject({ status: 'sleeping', worktreePath, branch: 'external/standby' });
    });

    it.each(['display', 'membership', 'load'] as const)('ignores a stale creating snapshot after an MCP creation is ready (%s)', async (sync) => {
      seedAgent({ id: 'external', status: 'creating' });
      let resolveList!: (configs: DurableAgentConfig[]) => void;
      vi.mocked(window.clubhouse.agent.listDurable).mockImplementationOnce(() => new Promise((resolve) => { resolveList = resolve; }));
      const projectPath = path.resolve('project');
      const stale = sync === 'display' ? getState().syncDurableDisplay(projectPath)
        : sync === 'membership' ? getState().syncDurableMembership('proj_1', projectPath)
          : getState().loadDurableAgents('proj_1', projectPath);
      const worktreePath = path.join(projectPath, 'external');
      vi.mocked(window.clubhouse.agent.listDurable).mockResolvedValue([config('external', { worktreePath, branch: 'external/standby' })]);
      await getState().syncDurableMembership('proj_1', projectPath);
      expect(getState().agents.external.status).toBe('sleeping');

      resolveList([config('external', { creation: { state: 'creating', startedAt: '2026-11-10T00:00:00Z' } })]);
      await stale;

      expect(getState().agents.external).toMatchObject({ status: 'sleeping', worktreePath, branch: 'external/standby' });
    });

    it('drops a real id shown as creating once main no longer lists it, as after a failed creation rolled back (#3246)', async () => {
      const mockAgent = window.clubhouse.agent as any;
      // The config change for the new record arrived mid-create: the row came in as creating.
      mockAgent.listDurable.mockResolvedValue([{ ...config('durable_new'), creation: { state: 'creating', startedAt: '2026-11-09T00:00:00Z' } }]);
      mockAgent.getRunningStatuses.mockResolvedValue([]);
      await getState().syncDurableMembership('proj_1', '/project');
      expect(getState().agents['durable_new']?.status).toBe('creating');
      // The creation failed and main removed the record; the next change lists it no more.
      mockAgent.listDurable.mockResolvedValue([]);
      await getState().syncDurableMembership('proj_1', '/project');
      expect(getState().agents['durable_new']).toBeUndefined();
    });

    it('leaves the state alone when nothing changed', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'same', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      const before = getState().agents;
      mockAgent.listDurable.mockResolvedValue([config('same')]);
      await getState().syncDurableMembership('proj_1', '/project');
      expect(getState().agents).toBe(before);
      expect(mockAgent.getRunningStatuses).not.toHaveBeenCalled();
    });
  });

  describe('loadDurableAgents', () => {
    it('loads the emoji from durable config', async () => {
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_e1', name: 'emoji-agent', color: 'indigo', emoji: '🦊', createdAt: '2024-01-01' },
      ]);
      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_e1'].emoji).toBe('🦊');
    });

    it('leaves deleted helpers off the rail (#2224)', async () => {
      const mockAgent = window.clubhouse.agent as any;
      seedAgent({ id: 'durable_gone', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_live', name: 'live', color: 'indigo', createdAt: '2024-01-01' },
        { id: 'durable_gone', name: 'gone', color: 'indigo', createdAt: '2024-01-01', parentAgentId: 'durable_live', disposedAt: '2026-10-18T00:00:00.000Z' },
      ]);
      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_live']).toBeDefined();
      expect(getState().agents['durable_gone']).toBeUndefined();
    });

    it('loads model from durable config', async () => {
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_m1', name: 'model-agent', color: 'indigo', model: 'opus', createdAt: '2024-01-01' },
      ]);

      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_m1'].model).toBe('opus');
    });

    it('loads the last sleep reason, and a live update replaces it (#2104)', async () => {
      const mockAgent = window.clubhouse.agent as any;
      const lastSleep = { reason: 'idle', at: '2026-10-18T03:01:06.000Z', idleMinutes: 30 };
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_s1', name: 'sleepy', color: 'indigo', createdAt: '2024-01-01', lastSleep },
      ]);
      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_s1'].lastSleep).toEqual(lastSleep);

      const stopped = { reason: 'user' as const, at: '2026-10-18T04:00:00.000Z' };
      getState().noteAgentSleep('durable_s1', stopped);
      expect(getState().agents['durable_s1'].lastSleep).toEqual(stopped);
      // A reload keeps the newer live value over the file's.
      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_s1'].lastSleep).toEqual(stopped);
    });

    it('loads agent without model (undefined)', async () => {
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_nomodel', name: 'no-model', color: 'emerald', createdAt: '2024-01-01' },
      ]);

      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_nomodel'].model).toBeUndefined();
    });

    it('loads icons in parallel via Promise.all', async () => {
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'icon_a', name: 'agent-a', color: 'indigo', icon: 'icon_a.png', createdAt: '2024-01-01' },
        { id: 'icon_b', name: 'agent-b', color: 'emerald', icon: 'icon_b.png', createdAt: '2024-01-01' },
        { id: 'no_icon', name: 'agent-c', color: 'amber', createdAt: '2024-01-01' },
      ]);
      mockAgent.readIcon.mockImplementation((iconPath: string) => {
        if (iconPath === 'icon_a.png') return Promise.resolve('data:image/png;base64,aaaa');
        if (iconPath === 'icon_b.png') return Promise.resolve('data:image/png;base64,bbbb');
        return Promise.resolve(null);
      });

      await getState().loadDurableAgents('proj_1', '/project');

      // Both icons should be loaded
      expect(getState().agentIcons['icon_a']).toBe('data:image/png;base64,aaaa');
      expect(getState().agentIcons['icon_b']).toBe('data:image/png;base64,bbbb');
      // Agent without icon should not have an entry
      expect(getState().agentIcons['no_icon']).toBeUndefined();
      // readIcon should have been called exactly twice (not for no_icon)
      expect(mockAgent.readIcon).toHaveBeenCalledTimes(2);
    });

    it('updates projectId when same agent is loaded under a different project', async () => {
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_dup', name: 'dup-agent', color: 'indigo', createdAt: '2024-01-01' },
      ]);

      // First load under project A
      await getState().loadDurableAgents('proj_A', '/shared-path');
      expect(getState().agents['durable_dup'].projectId).toBe('proj_A');

      // Second load under project B (same path, different store ID)
      await getState().loadDurableAgents('proj_B', '/shared-path');
      expect(getState().agents['durable_dup'].projectId).toBe('proj_B');
    });

    it('reconciles status to running for agents the main process reports live', async () => {
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_live', name: 'live', color: 'indigo', createdAt: '2024-01-01' },
        { id: 'durable_idle', name: 'idle', color: 'emerald', createdAt: '2024-01-01' },
      ]);
      // Main process reports only the first agent as having a live session.
      mockAgent.getRunningStatuses.mockResolvedValue(['durable_live']);

      await getState().loadDurableAgents('proj_1', '/project');

      // Running agent reconciled immediately; genuinely-idle one stays sleeping.
      expect(getState().agents['durable_live'].status).toBe('running');
      expect(getState().agents['durable_idle'].status).toBe('sleeping');
      expect(mockAgent.getRunningStatuses).toHaveBeenCalledWith(['durable_live', 'durable_idle']);
    });

    it('leaves all agents sleeping when none are reported running', async () => {
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_s1', name: 's1', color: 'indigo', createdAt: '2024-01-01' },
      ]);
      mockAgent.getRunningStatuses.mockResolvedValue([]);

      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_s1'].status).toBe('sleeping');
    });

    it('does not downgrade an agent already marked running', async () => {
      seedAgent({ id: 'durable_run', projectId: 'proj_1', status: 'running' });
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_run', name: 'run', color: 'indigo', createdAt: '2024-01-01' },
      ]);
      // Main reports it as not live (e.g. a transient snapshot) — must not flip it.
      mockAgent.getRunningStatuses.mockResolvedValue([]);

      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_run'].status).toBe('running');
    });

    it('survives a getRunningStatuses failure (non-fatal)', async () => {
      const mockAgent = window.clubhouse.agent as any;
      mockAgent.listDurable.mockResolvedValue([
        { id: 'durable_err', name: 'err', color: 'indigo', createdAt: '2024-01-01' },
      ]);
      mockAgent.getRunningStatuses.mockRejectedValue(new Error('ipc down'));

      await getState().loadDurableAgents('proj_1', '/project');
      expect(getState().agents['durable_err'].status).toBe('sleeping');
    });
  });

  describe('openAgentSettings', () => {
    it('sets agentSettingsOpenFor and activeAgentId', () => {
      seedAgent({ id: 'settings_agent', projectId: 'proj_1' });
      getState().openAgentSettings('settings_agent');
      expect(getState().agentSettingsOpenFor).toBe('settings_agent');
      expect(getState().activeAgentId).toBe('settings_agent');
    });

    it('works for agents without worktreePath', () => {
      seedAgent({ id: 'no_wt_agent', projectId: 'proj_1', worktreePath: undefined });
      getState().openAgentSettings('no_wt_agent');
      expect(getState().agentSettingsOpenFor).toBe('no_wt_agent');
      expect(getState().activeAgentId).toBe('no_wt_agent');
    });
  });

  // ── TC-C04: Agent deletion modes ──────────────────────────────────

  describe('killAgent (#3246)', () => {
    it('does not bring back as sleeping an agent removed while main stopped it', async () => {
      seedAgent({ id: 'ghost', projectId: 'proj_1', status: 'creating', kind: 'durable' });
      // The failed creation's rollback reaches the store while the kill is in flight.
      vi.mocked(window.clubhouse.agent.killAgent).mockImplementationOnce(async () => { getState().removeAgent('ghost'); });
      await getState().killAgent('ghost', '/tmp/project');
      expect(getState().agents['ghost']).toBeUndefined();
    });

    it('still marks a present agent asleep', async () => {
      seedAgent({ id: 'awake', projectId: 'proj_1', status: 'running', kind: 'durable' });
      vi.mocked(window.clubhouse.agent.killAgent).mockResolvedValueOnce(undefined);
      await getState().killAgent('awake', '/tmp/project');
      expect(getState().agents['awake']?.status).toBe('sleeping');
    });
  });

  describe('executeDelete', () => {
    const projectPath = '/tmp/project';

    beforeEach(() => {
      // Re-set delete IPC mocks (cleared by vi.clearAllMocks in outer beforeEach)
      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValue({ ok: true, message: '', deleted: true });
      vi.mocked(window.clubhouse.agent.killAgent).mockResolvedValue(undefined);
      seedAgent({ id: 'target', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      useAgentStore.setState({ deleteDialogAgent: 'target' });
    });

    it('deletes the explicit agent without an open delete dialog', async () => {
      useAgentStore.setState({ deleteDialogAgent: null });
      const result = await getState().executeDelete('target', 'force', projectPath);
      expect(result.ok).toBe(true);
      expect(getState().agents.target).toBeUndefined();
      expect(window.clubhouse.agent.deleteAgent).toHaveBeenCalledWith(projectPath, 'target', 'force', undefined);
    });

    it('does not clear another agent’s delete dialog', async () => {
      useAgentStore.setState({ deleteDialogAgent: 'another-agent' });
      await getState().executeDelete('target', 'force', projectPath);
      expect(getState().deleteDialogAgent).toBe('another-agent');
    });

    describe.each(['commit-push', 'cleanup-branch', 'save-patch', 'force', 'unregister'] as const)('mode: %s', (mode) => {
      it('deletes in main with that mode and removes agent on success', async () => {
        const result = await getState().executeDelete('target', mode, projectPath);
        expect(window.clubhouse.agent.deleteAgent).toHaveBeenCalledWith(projectPath, 'target', mode, undefined);
        expect(result.ok).toBe(true);
        expect(getState().agents['target']).toBeUndefined();
        expect(getState().deleteDialogAgent).toBeNull();
      });

      it('keeps agent in store when the delete fails', async () => {
        vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({ ok: false, message: 'git error' });
        const result = await getState().executeDelete('target', mode, projectPath);
        expect(result).toEqual({ ok: false, message: 'git error' });
        expect(getState().agents['target']).toBeDefined();
      });
    });

    it('tells the person about a commit the delete could not keep, and nothing otherwise', async () => {
      useToastStore.setState({ toasts: [] });
      const { name } = getState().agents.target;
      seedAgent({ id: 'other', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      await getState().executeDelete('other', 'trash', projectPath);
      expect(useToastStore.getState().toasts).toEqual([]);

      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({ ok: true, message: '', notice: 'Its commit abc is on no branch.' });
      await getState().executeDelete('target', 'trash', projectPath);
      expect(useToastStore.getState().toasts).toMatchObject([{ message: `${name} was deleted. Its commit abc is on no branch.`, type: 'error', sticky: true }]);
    });

    it.each(['commit-push', 'cleanup-branch', 'save-patch'] as const)('tells the person that a folder was kept after %s', async mode => {
      useToastStore.setState({ toasts: [] });
      const { name } = getState().agents.target;
      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({ ok: true, message: 'Pushed. Its folder was kept.', notice: 'Its folder was kept.' });
      await getState().executeDelete('target', mode, projectPath);
      expect(useToastStore.getState().toasts).toMatchObject([{ message: `${name} was deleted. Its folder was kept.`, sticky: true }]);
    });

    it('tells the person what is left of the folders of helpers deleted with it', async () => {
      useToastStore.setState({ toasts: [] });
      const { name } = getState().agents.target;
      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({
        ok: true, message: '', helpers: { ok: true, message: 'Deleted 1 helper(s)', helperIds: ['h1'], folderNotes: 'scout: Its folder was kept.' },
      });
      await getState().executeDelete('target', 'trash', projectPath, 'dispose');
      expect(useToastStore.getState().toasts).toMatchObject([{ message: `${name} was deleted. scout: Its folder was kept.`, sticky: true }]);
    });

    it.each([
      ['a helper could not go', { ok: false, message: 'Deleted 1 of 2 helpers', helperIds: ['h1'], failed: [{ agentId: 'h2', name: 'fixer', reason: 'EBUSY' }], folderNotes: 'scout: Its folder was kept.' }],
      ['the agent itself could not go', { ok: true, message: 'Deleted 1 helper(s)', helperIds: ['h1'], folderNotes: 'scout: Its folder was kept.' }],
    ])('tells the person what is left of the folders of helpers when %s', async (_why, helpers) => {
      useToastStore.setState({ toasts: [] });
      const { name } = getState().agents.target;
      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({ ok: false, message: 'Not deleted.', helpers });
      expect((await getState().executeDelete('target', 'trash', projectPath, 'dispose')).ok).toBe(false);
      expect(getState().agents.target).toBeDefined();
      expect(useToastStore.getState().toasts).toMatchObject([
        { message: `${name} was not deleted, but some of its helpers were. scout: Its folder was kept.`, type: 'error', sticky: true },
      ]);
    });

    it('leaves stopping the agent itself to main', async () => {
      useAgentStore.setState({
        agents: { target: { ...getState().agents['target'], status: 'running' } as Agent },
      });
      await getState().executeDelete('target', 'force', projectPath);
      expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
      expect(window.clubhouse.agent.deleteAgent).toHaveBeenCalledWith(projectPath, 'target', 'force', undefined);
    });

    it.each(['running', 'spawning', 'waking'] as const)('leaves a %s quick agent visible when keeping the files', async status => {
      seedAgent({ id: 'live', projectId: 'proj_1', status, kind: 'quick', parentAgentId: 'target', runCwd: '/tmp/work' });
      seedAgent({ id: 'done', projectId: 'proj_1', status: 'sleeping', kind: 'quick', parentAgentId: 'target' });
      useAgentStore.setState({ activeAgentId: 'live' });
      expect((await getState().executeDelete('target', 'unregister', projectPath)).ok).toBe(true);
      expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
      expect(getState().agents.target).toBeUndefined();
      expect(getState().agents.done).toBeUndefined();
      expect(getState().agents.live).toMatchObject({ status, runCwd: '/tmp/work' });
      expect(getState().agents.live.parentAgentId).toBeUndefined();
      expect(getState().activeAgentId).toBe('live');
    });

    it.each(['commit-push', 'cleanup-branch', 'save-patch', 'force'] as const)('%s stops and removes child quick agents only after main accepts deletion', async mode => {
      seedAgent({ id: 'child_1', projectId: 'proj_1', status: 'running', kind: 'quick', parentAgentId: 'target' });
      seedAgent({ id: 'child_2', projectId: 'proj_1', status: 'sleeping', kind: 'quick', parentAgentId: 'target' });
      vi.mocked(window.clubhouse.agent.deleteAgent).mockImplementationOnce(async () => {
        expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
        expect(getState().agents.child_1.status).toBe('running');
        expect(getState().agents.child_2).toBeDefined();
        return { ok: true, message: '', deleted: true };
      });
      await getState().executeDelete('target', mode, projectPath);
      // Running child should be killed
      expect(window.clubhouse.agent.killAgent).toHaveBeenCalledWith('child_1', projectPath, true);
      // Both children removed from store
      expect(getState().agents['child_1']).toBeUndefined();
      expect(getState().agents['child_2']).toBeUndefined();
    });

    it('continues accepted deletion after a child stop rejects and reports the retained child', async () => {
      vi.useFakeTimers();
      const failed = seedAgent({ id: 'child_1', name: 'Scout', kind: 'quick', parentAgentId: 'target', mission: 'inspect' });
      seedAgent({ id: 'child_2', name: 'Fixer', kind: 'quick', parentAgentId: 'target' });
      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({ ok: true, message: 'Deleted', deleted: true });
      vi.mocked(window.clubhouse.agent.killAgent).mockRejectedValueOnce(new Error('IPC transport failed'));

      expect(await getState().executeDelete('target', 'force', projectPath)).toEqual({
        ok: true,
        message: 'Deleted Could not stop 1 quick agent: Scout. Their rows were kept so you can try stopping them again.',
      });
      expect(window.clubhouse.agent.killAgent).toHaveBeenNthCalledWith(1, 'child_1', projectPath, true);
      expect(window.clubhouse.agent.killAgent).toHaveBeenNthCalledWith(2, 'child_2', projectPath, true);
      expect(getState().agents.target).toBeUndefined();
      expect(getState().deleteDialogAgent).toBeNull();
      expect(getState().agents.child_2).toBeUndefined();
      vi.advanceTimersByTime(1_000);
      expect(getState().agents.child_1).toBe(failed);
      expect(getState().agents.child_1.status).toBe('running');
    });

    it.each([false, true])('prunes a stopped quick run without an exit event, even when selected (headless: %s)', async headless => {
      vi.useFakeTimers();
      seedAgent({ id: 'child', kind: 'quick', parentAgentId: 'target', headless, mission: headless ? undefined : 'inspect' });
      useAgentStore.setState({ activeAgentId: 'child', agentSpawnedAt: { child: 1_000 } });

      expect(await getState().executeDelete('target', 'force', projectPath)).toEqual({ ok: true, message: '' });
      expect(window.clubhouse.agent.killAgent).toHaveBeenCalledWith('child', projectPath, true);
      expect(getState().agents.child.status).toBe('sleeping');
      vi.advanceTimersByTime(999);
      expect(getState().agents.child).toBeDefined();
      vi.advanceTimersByTime(1);
      expect(getState().agents.child).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears the quick-delete fallback when a child is removed early', async () => {
      vi.useFakeTimers();
      seedAgent({ id: 'child', kind: 'quick', parentAgentId: 'target', mission: 'inspect' });
      await getState().executeDelete('target', 'force', projectPath);
      expect(vi.getTimerCount()).toBe(1);

      getState().removeAgent('child');
      expect(getState().agents.child).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not prune a child restarted during the exit grace period', async () => {
      vi.useFakeTimers();
      seedAgent({ id: 'child', kind: 'quick', parentAgentId: 'target', mission: 'inspect' });
      useAgentStore.setState({ agentSpawnedAt: { child: 1_000 } });
      await getState().executeDelete('target', 'force', projectPath);
      // A subsequent run may already have gone back to sleep before fallback.
      useAgentStore.setState({ agentSpawnedAt: { child: 2_000 } });
      vi.advanceTimersByTime(1_000);
      expect(getState().agents.child).toBeDefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['commit-push', 'cleanup-branch', 'save-patch', 'force', 'unregister'] as const)('%s refusal preserves running and sleeping child quick agents', async mode => {
      const message = 'preflight refused';
      seedAgent({ id: 'child_1', projectId: 'proj_1', status: 'running', kind: 'quick', parentAgentId: 'target' });
      seedAgent({ id: 'child_2', projectId: 'proj_1', status: 'sleeping', kind: 'quick', parentAgentId: 'target' });
      const running = getState().agents.child_1, sleeping = getState().agents.child_2;
      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({ ok: false, message });
      expect(await getState().executeDelete('target', mode, projectPath)).toEqual({ ok: false, message });
      expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
      expect(getState().agents.child_1).toBe(running); expect(getState().agents.child_1.status).toBe('running');
      expect(getState().agents.child_2).toBe(sleeping); expect(getState().agents.target).toBeDefined(); expect(getState().deleteDialogAgent).toBe('target');
    });

    it('save-patch returns cancelled without removing agent', async () => {
      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({ ok: false, message: 'cancelled' });
      const result = await getState().executeDelete('target', 'save-patch', projectPath);
      expect(result.ok).toBe(false);
      expect(result.message).toBe('cancelled');
      expect(getState().agents['target']).toBeDefined();
    });

    it('preserves deleteDialogAgent on failed deletion', async () => {
      vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({ ok: false, message: 'error' });
      await getState().executeDelete('target', 'force', projectPath);
      expect(getState().deleteDialogAgent).toBe('target');
    });

    describe('helpers (#2224, #3182)', () => {
      const helperConfigs = [
        { id: 'helper_1', name: 'scout', color: 'blue', createdAt: 'x', parentAgentId: 'target' },
        { id: 'helper_2', name: 'fixer', color: 'red', createdAt: 'x', parentAgentId: 'target' },
      ];

      beforeEach(() => {
        vi.mocked(window.clubhouse.agent.listHelpers).mockResolvedValue(helperConfigs.map((config) => ({ projectId: 'proj_1', projectPath, config })));
        vi.mocked(window.clubhouse.agent.resolveHelpersForDelete).mockResolvedValue({ ok: true, message: '', helperIds: ['helper_1', 'helper_2'] });
        vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValue({
          ok: true, message: 'Deleted the agent and its worktree', deleted: true, helpers: { ok: true, message: 'Deleted 2 helper(s)', helperIds: ['helper_1', 'helper_2'] },
        });
        seedAgent({ id: 'helper_1', projectId: 'proj_1', status: 'running', kind: 'durable' });
        seedAgent({ id: 'helper_2', projectId: 'proj_1', status: 'sleeping', kind: 'durable' });
      });

      it('refuses to delete an orchestrator until a helper choice is made', async () => {
        const result = await getState().executeDelete('target', 'force', projectPath);
        expect(result.ok).toBe(false);
        expect(window.clubhouse.agent.deleteAgent).not.toHaveBeenCalled();
        expect(window.clubhouse.agent.resolveHelpersForDelete).not.toHaveBeenCalled();
        expect(getState().agents['target']).toBeDefined();
      });

      it('delete: checks first, then main deletes the helpers and deletes the orchestrator in one call', async () => {
        const result = await getState().executeDelete('target', 'force', projectPath, 'dispose');

        expect(result.ok).toBe(true);
        expect(vi.mocked(window.clubhouse.agent.resolveHelpersForDelete).mock.calls).toEqual([[projectPath, 'target', 'dispose', true]]);
        expect(window.clubhouse.agent.deleteAgent).toHaveBeenCalledWith(projectPath, 'target', 'force', 'dispose');
        // Main stops running helpers, in whatever project they are in.
        expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
        expect(getState().agents['helper_1']).toBeUndefined();
        expect(getState().agents['helper_2']).toBeUndefined();
        expect(getState().agents['target']).toBeUndefined();
        expect(getState().deleteDialogAgent).toBeNull();
      });

      it('delete: dirty, unpushed or unchecked helpers block the whole delete before anything stops', async () => {
        seedAgent({ id: 'child_1', projectId: 'proj_1', status: 'running', kind: 'quick', parentAgentId: 'target' });
        vi.mocked(window.clubhouse.agent.resolveHelpersForDelete).mockResolvedValueOnce({
          ok: false,
          message: 'blocked',
          blocked: [
            { agentId: 'helper_1', name: 'scout', checks: { dirty: 2, unpushed: 0, unmerged: 0 } },
            { agentId: 'helper_2', name: 'fixer', checks: { dirty: 0, unpushed: 1, unmerged: 4, unfinished: 'rebase', nested: [{ path: '.clubhouse/tmp', dirty: 0, unpushed: 1 }] } },
            { agentId: 'helper_4', name: 'mover', checks: { dirty: 0, unpushed: 4210, unmerged: 4210 } },
            { agentId: 'helper_3', name: 'mapper', checks: { dirty: 0, unpushed: 0, unmerged: null, error: "couldn't check, fatal: bad object" } },
          ],
        });

        const result = await getState().executeDelete('target', 'force', projectPath, 'dispose');

        expect(result.ok).toBe(false);
        expect(result.message).toBe(
          "Nothing was deleted. Deleting would lose work in scout (2 uncommitted files), fixer (1 unpushed commit, an unfinished rebase, including in .clubhouse/tmp, inside its folder), mover (more than 99 unpushed commits) and mapper (couldn't check, fatal: bad object). Keep the helpers, or commit and push their work first.",
        );
        expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
        expect(window.clubhouse.agent.deleteAgent).not.toHaveBeenCalled();
        expect(getState().agents['target']).toBeDefined();
        expect(getState().agents['helper_1']).toBeDefined();
        expect(getState().agents['child_1']).toBeDefined();
      });

      it('delete: a helper that fails part way keeps the orchestrator, and the deleted ones leave the rail', async () => {
        vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({
          ok: false,
          message: 'Deleted 1 of 2 helpers',
          helpers: {
            ok: false,
            message: 'Deleted 1 of 2 helpers',
            helperIds: ['helper_2'],
            failed: [{ agentId: 'helper_1', name: 'scout', reason: 'EBUSY: resource busy or locked' }],
          },
        });

        const result = await getState().executeDelete('target', 'force', projectPath, 'dispose');

        expect(result).toEqual({
          ok: false,
          message: 'Deleted 1 helper, but couldn\'t delete scout (EBUSY: resource busy or locked), so the orchestrator was not deleted.',
        });
        expect(getState().agents['helper_2']).toBeUndefined();
        expect(getState().agents['helper_1']).toBeDefined();
        expect(getState().agents['target']).toBeDefined();
        expect(getState().deleteDialogAgent).toBe('target');
      });

      it('delete: helpers deleted before the orchestrator\'s own delete failed still leave the rail', async () => {
        vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({
          ok: false,
          message: 'The agent is changing state. Refresh before trying again.',
          helpers: { ok: true, message: 'Deleted 2 helper(s)', helperIds: ['helper_1', 'helper_2'] },
        });

        const result = await getState().executeDelete('target', 'force', projectPath, 'dispose');

        expect(result).toEqual({ ok: false, message: 'The agent is changing state. Refresh before trying again.' });
        expect(getState().agents['helper_1']).toBeUndefined();
        expect(getState().agents['helper_2']).toBeUndefined();
        expect(getState().agents['target']).toBeDefined();
      });

      it('keep: main releases the helpers without stopping them, then deletes', async () => {
        vi.mocked(window.clubhouse.agent.deleteAgent).mockResolvedValueOnce({
          ok: true, message: 'Deleted the agent and its worktree', deleted: true, helpers: { ok: true, message: 'Kept 2 helper(s)', helperIds: ['helper_1', 'helper_2'] },
        });

        const result = await getState().executeDelete('target', 'force', projectPath, 'keep');

        expect(result.ok).toBe(true);
        expect(window.clubhouse.agent.resolveHelpersForDelete).not.toHaveBeenCalled();
        expect(window.clubhouse.agent.deleteAgent).toHaveBeenCalledWith(projectPath, 'target', 'force', 'keep');
        expect(getState().agents['helper_1']).toBeDefined();
        expect(getState().agents['helper_2']).toBeDefined();
        expect(getState().agents['target']).toBeUndefined();
      });
    });
  });
});
