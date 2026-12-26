import { describe, expect, it, vi } from 'vitest';
import type { AgentRuntime } from '../../shared/chat/runtime';
import { agentRegistry, type AgentRegistration } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { peekProjectsChecked } from './project-store';
import { knownQuickAgents, quickRuntimeIsCurrent, type QuickAgentRun } from './quick-agent-events';
import { captureReadOnlyProjectWitness } from './read-only-agent-target-witness';
import { resolveReadOnlyQuickChatTarget, resolveReadOnlyQuickTarget } from './read-only-quick-target';

vi.mock('./agent-registry', () => ({ agentRegistry: { get: vi.fn() } }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('./project-store', () => ({ peekProjectsChecked: vi.fn() }));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: vi.fn(), quickRuntimeIsCurrent: vi.fn() }));
vi.mock('./read-only-agent-target-witness', () => ({ captureReadOnlyProjectWitness: vi.fn() }));

const agentId = 'quick-1';
const project = { id: 'p1', path: '/work/app', name: 'App' };
const other = { id: 'p2', path: '/work/app-old', name: 'Old' };
const lookupRuntime = vi.mocked(getAgentRuntime, { partial: true });

function fixture() {
  const authorized = vi.fn(() => true);
  const run: QuickAgentRun = {
    agentId, name: 'Builder', projectPath: project.path, owner: { kind: 'user' }, startedAt: 10, chain: [],
  };
  const earlier = { ...run, agentId: 'quick-0', startedAt: 5 };
  const runs = new Map([[earlier.agentId, earlier], [agentId, run]]);
  const witness = { current: vi.fn(() => true) };
  vi.mocked(knownQuickAgents).mockReturnValue(runs);
  vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: true, projects: [other, project] });
  vi.mocked(captureReadOnlyProjectWitness).mockReturnValue(witness);

  const registration: AgentRegistration = { projectPath: project.path, runtime: 'chat', orchestrator: 'claude-code', nonce: 'n1' };
  const runtime = {
    agentId,
    kind: 'chat' as AgentRuntime['kind'],
    isRunning: vi.fn(() => true),
    getState: vi.fn<AgentRuntime['getState']>(() => 'running'),
    getSessionId: vi.fn(() => 'session-1'),
    getNativeSessionId: vi.fn<AgentRuntime['getNativeSessionId']>(() => 'native-1'),
    getDisplayRunId: vi.fn(() => 'display-1'),
  };
  vi.mocked(agentRegistry.get).mockImplementation((id) => id === agentId ? registration : undefined);
  lookupRuntime.mockImplementation((id) => id === agentId ? runtime : undefined);
  vi.mocked(quickRuntimeIsCurrent).mockReturnValue(true);
  return { authorized, run, runs, witness, registration, runtime };
}

type Change = [string, (f: ReturnType<typeof fixture>) => void];

describe('resolveReadOnlyQuickTarget', () => {
  it('checks authority before reading the runs or inventory', async () => {
    await expect(resolveReadOnlyQuickTarget(agentId, () => false)).rejects.toThrow(new Error('revoked'));
    expect(knownQuickAgents).not.toHaveBeenCalled();
    expect(peekProjectsChecked).not.toHaveBeenCalled();
  });

  it('does not resolve a name as a retained ID or read projects for it', async () => {
    const { run, authorized } = fixture();
    expect(await resolveReadOnlyQuickTarget(run.name, authorized)).toBeNull();
    expect(peekProjectsChecked).not.toHaveBeenCalled();
  });

  it('rechecks authority after the strict peek before interpreting its result', async () => {
    const { authorized } = fixture();
    vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: false, projects: [] });
    const result = resolveReadOnlyQuickTarget(agentId, authorized);
    authorized.mockReturnValue(false);
    await expect(result).rejects.toThrow(new Error('revoked'));
    expect(peekProjectsChecked).toHaveBeenCalledWith({ strict: true });
    expect(captureReadOnlyProjectWitness).not.toHaveBeenCalled();
  });

  it('refuses unreadable inventory even with a matching project', async () => {
    const { authorized } = fixture();
    vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: false, projects: [project] });
    await expect(resolveReadOnlyQuickTarget(agentId, authorized)).rejects.toThrow(new Error('Project inventory unreadable.'));
    expect(captureReadOnlyProjectWitness).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'only a prefix match', projects: [other] },
    { reason: 'duplicate paths', projects: [project, { ...project, id: 'p3' }] },
  ])('requires one exact registered path given $reason', async ({ projects }) => {
    const { authorized } = fixture();
    vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: true, projects });
    await expect(resolveReadOnlyQuickTarget(agentId, authorized)).rejects.toThrow(new Error('Quick project is not registered.'));
    expect(captureReadOnlyProjectWitness).not.toHaveBeenCalled();
  });

  it('rejects a run that finishes while the inventory is being read', async () => {
    const { run, authorized } = fixture();
    const result = resolveReadOnlyQuickTarget(agentId, authorized);
    run.finishedAt = 20;
    await expect(result).rejects.toThrow(new Error('Quick target changed.'));
  });

  it('pins the exact retained run, finish time and matching project', async () => {
    const { run, authorized } = fixture();
    run.finishedAt = 20;
    const target = await resolveReadOnlyQuickTarget(agentId, authorized);
    expect(target?.kind).toBe('quick');
    expect(target?.run).toBe(run);
    expect(target?.project).toBe(project);
    expect(vi.mocked(captureReadOnlyProjectWitness).mock.calls[0][0]).toBe(project);
    expect(target.current()).toBe(true);
    run.finishedAt = 21;
    expect(target.current()).toBe(false);
  });

  const changes: Change[] = [
    ['authority revoked', ({ authorized }) => { authorized.mockReturnValue(false); }],
    ['run replaced under the same ID', ({ runs, run }) => { runs.set(agentId, { ...run }); }],
    ['run finished', ({ run }) => { run.finishedAt = 20; }],
    ['project witness invalidated', ({ witness }) => { witness.current.mockReturnValue(false); }],
  ];

  it.each(changes)('rejects a change during admission (%s)', async (_, change) => {
    const f = fixture();
    vi.mocked(captureReadOnlyProjectWitness).mockImplementationOnce(() => {
      change(f);
      return f.witness;
    });
    await expect(resolveReadOnlyQuickTarget(agentId, f.authorized)).rejects.toThrow(new Error('Quick target changed.'));
  });

  it.each(changes)('invalidates the returned target after %s', async (_, change) => {
    const f = fixture();
    const target = await resolveReadOnlyQuickTarget(agentId, f.authorized);
    expect(target.current()).toBe(true);
    change(f);
    expect(target.current()).toBe(false);
  });
});

describe('resolveReadOnlyQuickChatTarget', () => {
  const unconfirmed = new Error('Quick runtime read is unconfirmed.');

  it('skips runtime lookups for an unknown quick ID', async () => {
    const { authorized } = fixture();
    expect(await resolveReadOnlyQuickChatTarget('missing', authorized)).toBeNull();
    expect(agentRegistry.get).not.toHaveBeenCalled();
    expect(getAgentRuntime).not.toHaveBeenCalled();
  });

  it('confirms the retained run and registration and returns the exact runtime and chat session', async () => {
    const { authorized, run, registration, runtime } = fixture();
    const chat = await resolveReadOnlyQuickChatTarget(agentId, authorized);
    expect(chat.target.run).toBe(run);
    expect(chat.runtime).toBe(runtime);
    expect(chat.sessionId).toBe('session-1');
    const [observedRun, observedRegistration] = vi.mocked(quickRuntimeIsCurrent).mock.calls[0];
    expect(observedRun).toBe(run);
    expect(observedRegistration).toBe(registration);
    expect(chat.current()).toBe(true);
  });

  it('allows an absent native ID but detects one appearing', async () => {
    const { authorized, runtime } = fixture();
    runtime.getNativeSessionId.mockReturnValue(undefined);
    const chat = await resolveReadOnlyQuickChatTarget(agentId, authorized);
    expect(chat.current()).toBe(true);
    runtime.getNativeSessionId.mockReturnValue('native-2');
    expect(chat.current()).toBe(false);
  });

  it('refuses a terminal without querying its chat session identifiers', async () => {
    const { runtime, authorized } = fixture();
    runtime.kind = 'pty';
    await expect(resolveReadOnlyQuickChatTarget(agentId, authorized)).rejects.toThrow(unconfirmed);
    expect(runtime.getSessionId).not.toHaveBeenCalled();
    expect(runtime.getNativeSessionId).not.toHaveBeenCalled();
  });

  const missing: Change[] = [
    ['missing runtime', () => { lookupRuntime.mockReturnValue(undefined); }],
    ['empty session ID', ({ runtime }) => { runtime.getSessionId.mockReturnValue(''); }],
    ['empty display run ID', ({ runtime }) => { runtime.getDisplayRunId.mockReturnValue(''); }],
    ['missing session getter', ({ runtime }) => { delete runtime.getSessionId; }],
    ['missing display getter', ({ runtime }) => { delete runtime.getDisplayRunId; }],
  ];

  it.each(missing)('refuses an unconfirmed chat (%s)', async (_, change) => {
    const f = fixture();
    change(f);
    await expect(resolveReadOnlyQuickChatTarget(agentId, f.authorized)).rejects.toThrow(unconfirmed);
  });

  const changes: Change[] = [
    ['underlying target invalidated', ({ witness }) => { witness.current.mockReturnValue(false); }],
    ['registration replaced', ({ registration }) => { vi.mocked(agentRegistry.get).mockReturnValue({ ...registration }); }],
    ['runtime observation revoked', () => { vi.mocked(quickRuntimeIsCurrent).mockReturnValue(false); }],
    ['runtime replaced', ({ runtime }) => { lookupRuntime.mockReturnValue({ ...runtime }); }],
    ['kind changed', ({ runtime }) => { runtime.kind = 'pty'; }],
    ['process stopped', ({ runtime }) => { runtime.isRunning.mockReturnValue(false); }],
    ['sleeping', ({ runtime }) => { runtime.getState.mockReturnValue('sleeping'); }],
    ['error', ({ runtime }) => { runtime.getState.mockReturnValue('error'); }],
    ['session changed', ({ runtime }) => { runtime.getSessionId.mockReturnValue('session-2'); }],
    ['native session changed', ({ runtime }) => { runtime.getNativeSessionId.mockReturnValue('native-2'); }],
    ['display run changed', ({ runtime }) => { runtime.getDisplayRunId.mockReturnValue('display-2'); }],
    ['session ID cleared', ({ runtime }) => { runtime.getSessionId.mockReturnValue(''); }],
    ['display run ID cleared', ({ runtime }) => { runtime.getDisplayRunId.mockReturnValue(''); }],
    ['session getter removed', ({ runtime }) => { delete runtime.getSessionId; }],
    ['display getter removed', ({ runtime }) => { delete runtime.getDisplayRunId; }],
  ];

  it.each(changes)('rechecks the chat snapshot during admission (%s)', async (_, change) => {
    const f = fixture();
    // Change one fact at the last snapshot read, before the first current() check.
    f.runtime.getDisplayRunId.mockImplementationOnce(() => {
      change(f);
      return 'display-1';
    });
    await expect(resolveReadOnlyQuickChatTarget(agentId, f.authorized)).rejects.toThrow(unconfirmed);
  });

  it.each(changes)('invalidates the live chat after drift (%s)', async (_, change) => {
    const f = fixture();
    const chat = await resolveReadOnlyQuickChatTarget(agentId, f.authorized);
    expect(chat.current()).toBe(true);
    change(f);
    expect(chat.current()).toBe(false);
  });
});
