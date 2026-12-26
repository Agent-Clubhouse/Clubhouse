import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { generateQuickAgentId } from '../../shared/agent-id';
import { generateQuickName } from '../../shared/name-generator';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { isChatAgent } from './agent-runtime';
import { isHeadlessAgent, spawnAgent } from './agent-system';
import { observeQuickAgents, startQuickAgent, type QuickAgentObserver } from './quick-agent-service';

vi.mock('../../shared/agent-id', () => ({ generateQuickAgentId: vi.fn() }));
vi.mock('../../shared/name-generator', () => ({ generateQuickName: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('./agent-runtime', () => ({ isChatAgent: vi.fn() }));
vi.mock('./agent-system', () => ({ isHeadlessAgent: vi.fn(), spawnAgent: vi.fn() }));

const project = { id: 'project', path: path.resolve('repo') };
const request = { project, prompt: 'Check the build', orchestrator: 'codex' };
const unsubscribe: (() => void)[] = [];
function watch(observer: QuickAgentObserver) {
  const stop = observeQuickAgents(observer);
  unsubscribe.push(stop);
  return stop;
}

beforeEach(() => {
  vi.mocked(generateQuickAgentId).mockReturnValue('quick-1');
  vi.mocked(generateQuickName).mockReturnValue('Blue');
  vi.mocked(isChatAgent).mockReturnValue(false);
  vi.mocked(isHeadlessAgent).mockReturnValue(false);
  vi.spyOn(Date, 'now').mockReturnValue(12345);
});

afterEach(() => {
  for (const stop of unsubscribe.splice(0)) stop();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('quick agent lifecycle', () => {
  it('announces the same entry before and after spawn, then publishes a sidebar snapshot', async () => {
    const starting = vi.fn();
    const started = vi.fn();
    const failed = vi.fn();
    watch({ starting, started, failed });
    let release!: () => void;
    vi.mocked(spawnAgent).mockReturnValue(new Promise<void>(resolve => { release = resolve; }));

    const pending = startQuickAgent(request);
    const entry = starting.mock.calls[0][0];
    expect(entry).toStrictEqual({
      id: 'quick-1', name: 'Blue', kind: 'quick', status: 'starting', spawnedAt: 12345,
      prompt: request.prompt, orchestrator: 'codex', projectId: project.id,
      model: null, parentAgentId: null, freeAgentMode: false,
    });
    expect(starting).toHaveBeenCalledBefore(vi.mocked(spawnAgent));
    expect(vi.mocked(spawnAgent).mock.calls).toStrictEqual([[{
      agentId: 'quick-1', projectPath: project.path, cwd: project.path, name: 'Blue',
      kind: 'quick', mission: request.prompt, orchestrator: 'codex', model: undefined, quickOwner: { kind: 'user' },
    }]]);
    expect(started).not.toHaveBeenCalled();
    expect(broadcastToAllWindows).not.toHaveBeenCalled();
    release();
    expect(await pending).toBe(entry);
    expect(entry.status).toBe('running');
    expect(started.mock.calls[0][0]).toBe(entry);
    expect(started).toHaveBeenCalledBefore(vi.mocked(broadcastToAllWindows));
    expect(broadcastToAllWindows).toHaveBeenCalledExactlyOnceWith(IPC.ANNEX.AGENT_SPAWNED, { ...entry, headless: false });
    expect(failed).not.toHaveBeenCalled();
  });

  it('keeps overlapping starts independent when the later one fails first', async () => {
    vi.mocked(generateQuickAgentId).mockReturnValueOnce('slow').mockReturnValueOnce('fast');
    let finish!: () => void;
    const refusal = new Error('unavailable');
    vi.mocked(spawnAgent)
      .mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(refusal);
    const events: string[] = [];
    const record = ({ id, status }: { id: string; status: string }) => { events.push(id + '/' + status); };
    watch({ starting: record, started: record, failed: record });
    const first = startQuickAgent(request);
    await expect(startQuickAgent(request)).rejects.toBe(refusal);
    finish();
    const running = await first;
    expect(events).toEqual(['slow/starting', 'fast/starting', 'fast/failed', 'slow/running']);
    expect(broadcastToAllWindows).toHaveBeenCalledExactlyOnceWith(IPC.ANNEX.AGENT_SPAWNED, { ...running, headless: false });
  });

  it('deduplicates observers and permits repeated unsubscribe without dropping others', async () => {
    const observer = { started: vi.fn() };
    const starting = vi.fn();
    const stop = watch(observer);
    watch(observer);
    watch({ starting });
    await startQuickAgent(request);
    stop();
    stop();
    await startQuickAgent(request);
    expect(observer.started).toHaveBeenCalledTimes(1);
    expect(starting).toHaveBeenCalledTimes(2);
  });

  it('isolates a throwing observer in every phase and preserves the spawn rejection', async () => {
    const broken = () => { throw new Error('observer'); };
    watch({ starting: broken, started: broken, failed: broken });
    const starting = vi.fn();
    const started = vi.fn();
    const failed = vi.fn();
    watch({ starting, started, failed });
    const refusal = new Error('revoked');
    vi.mocked(spawnAgent).mockRejectedValueOnce(refusal);
    await expect(startQuickAgent(request)).rejects.toBe(refusal);
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'failed' }), refusal);
    expect(failed.mock.calls[0][0]).toBe(starting.mock.calls[0][0]);
    expect(started).not.toHaveBeenCalled();
    expect(broadcastToAllWindows).not.toHaveBeenCalled();
    expect(isChatAgent).not.toHaveBeenCalled();
    const next = await startQuickAgent(request);
    expect(next).not.toBe(failed.mock.calls[0][0]);
    expect(started).toHaveBeenCalledExactlyOnceWith(next);
  });
});

describe('launch options', () => {
  it('distinguishes an explicit empty name from absent display fields and falls back to project cwd', async () => {
    const entry = await startQuickAgent({
      ...request, name: '', parentAgentId: '', model: '', orchestrator: '', cwd: '',
      effort: '', systemPrompt: '', interactive: false, headless: false,
    });
    expect(entry).toMatchObject({ name: '', model: null, orchestrator: null, parentAgentId: null });
    expect(vi.mocked(spawnAgent).mock.calls[0][0]).toStrictEqual({
      agentId: entry.id, projectPath: project.path, cwd: project.path, name: '', kind: 'quick',
      mission: request.prompt, orchestrator: '', model: '', quickOwner: { kind: 'user' },
    });
  });

  it('forwards ownership, explicit false settings, access and the late creation guard', async () => {
    const cwd = path.join(project.path, 'sub');
    const beforeCreate = vi.fn();
    const quickOwner = { kind: 'agent', agentId: 'parent' } as const;
    const entry = await startQuickAgent({
      ...request, name: 'Check', cwd, quickOwner, chain: ['base'], parentAgentId: 'parent',
      model: 'm', effort: 'high', access: 'auto', freeAgentMode: false, systemPrompt: 'Review',
      requiresClubhouseTools: false, interactive: true, beforeCreate,
    });
    expect(entry).toMatchObject({ name: 'Check', parentAgentId: 'parent', model: 'm', freeAgentMode: false });
    expect(generateQuickName).not.toHaveBeenCalled();
    expect(beforeCreate).not.toHaveBeenCalled();
    expect(vi.mocked(spawnAgent).mock.calls[0][0]).toStrictEqual({
      agentId: entry.id, projectPath: project.path, cwd, kind: 'quick', name: 'Check',
      mission: request.prompt, orchestrator: 'codex', parentAgentId: 'parent', quickOwner, chain: ['base'],
      model: 'm', effort: 'high', access: 'auto', freeAgentMode: false, systemPrompt: 'Review',
      requiresClubhouseTools: false, interactive: true, beforeCreate,
    });
  });

  it('derives phone access without overriding defaults and reports the actual runtime', async () => {
    vi.mocked(isHeadlessAgent).mockReturnValue(true);
    const entry = await startQuickAgent({ ...request, access: 'full_access', headless: true, requiresClubhouseTools: true });
    expect(entry.freeAgentMode).toBe(true);
    expect(spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ access: 'full_access', headless: true, requiresClubhouseTools: true }));
    expect(vi.mocked(spawnAgent).mock.calls[0][0]).not.toHaveProperty('freeAgentMode');
    expect(isChatAgent).toHaveBeenCalledWith(entry.id);
    expect(isHeadlessAgent).toHaveBeenCalledWith(entry.id);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.AGENT_SPAWNED, { ...entry, headless: true });
  });

  it('does not classify a chat as headless', async () => {
    vi.mocked(isChatAgent).mockReturnValue(true);
    vi.mocked(isHeadlessAgent).mockReturnValue(true);
    const entry = await startQuickAgent(request);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.AGENT_SPAWNED, { ...entry, headless: false });
    expect(isHeadlessAgent).not.toHaveBeenCalled();
  });
});
