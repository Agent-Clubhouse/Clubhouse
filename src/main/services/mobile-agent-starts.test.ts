import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, Project } from '../../shared/types';

const system = vi.hoisted(() => ({ spawnAgent: vi.fn(), killAgent: vi.fn(), resolveOrchestrator: vi.fn() }));
vi.mock('./agent-system', () => system);
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('./agent-config', () => ({ agentConfigGeneration: () => 1, getDurableConfig: vi.fn() }));
vi.mock('./agent-config-reader', () => ({ resolveAgentConfigTarget: vi.fn() }));
vi.mock('./agent-provider-control', () => ({ verifyProviderStartPreview: vi.fn(async () => ({ config: AGENT, assertBeforeCreate: () => {} })), providerNextWake: () => null }));
vi.mock('./free-agent-settings', () => ({ getDefaultAccess: () => 'ask', quickAgentAccess: () => 'ask' }));
vi.mock('./managed-provider-platform', () => ({ assertManagedProviderPlatform: vi.fn() }));
vi.mock('./pty-manager', () => ({ processIdentity: () => 'process-1' }));
vi.mock('./read-only-agent-target-witness', () => ({ captureReadOnlyProjectWitness: () => ({ current: () => true }), captureReadOnlyAgentTargetWitness: vi.fn() }));
vi.mock('./session-capture-barrier', () => ({ hasSessionCaptureFailure: () => false }));
const store = vi.hoisted(() => ({ peekProjectsChecked: vi.fn(), projectRegistryMutationState: () => ({ generation: 1, pending: false }) }));
vi.mock('./project-store', () => store);

import { MobileAgentStarts } from './mobile-agent-starts';

const PROJECT = { id: 'p', name: 'Project', path: '/project' } as Project;
const AGENT = { id: 'a', name: 'Agent', orchestrator: 'claude-code' } as DurableAgentConfig;
const base = { version: 1, epoch: 'e', commandId: 'c' } as const;

describe('MobileAgentStarts', () => {
  const running = new Set<string>();
  const deps = {
    isRunning: (id: string) => running.has(id), executionMode: () => 'pty' as const, trustOf: vi.fn(() => 'trusted' as string | undefined),
    quickStarting: vi.fn(), quickStarted: vi.fn(), quickFailed: vi.fn(), savedStarted: vi.fn(),
  };
  let starts: MobileAgentStarts;

  beforeEach(() => {
    vi.clearAllMocks();
    running.clear();
    system.spawnAgent.mockReset().mockResolvedValue(undefined);
    system.resolveOrchestrator.mockResolvedValue({ id: 'claude-code', getCapabilities: () => ({ permissions: true }) });
    store.peekProjectsChecked.mockResolvedValue({ readable: true, projects: [PROJECT] });
    deps.trustOf.mockReturnValue('trusted');
    starts = new MobileAgentStarts(deps);
  });

  const saved = (extra: object = {}) => starts.saved({ ...base, type: 'agent.start', agentId: 'a', ...extra }, { project: PROJECT, config: AGENT }, 'phone', () => {});
  const quick = () => starts.quick({ ...base, type: 'agent.spawn', projectId: 'p', prompt: 'Task' }, 'phone', () => {});
  /** Holds the next start until it is told to go on. */
  function holdSpawn() {
    let goOn!: () => void;
    const held = new Promise<void>((resolve) => { goOn = resolve; });
    system.spawnAgent.mockImplementationOnce(() => held);
    return goOn;
  }

  describe('a saved agent', () => {
    it('is known as starting until it settles, and is not started twice', async () => {
      const goOn = holdSpawn();
      const first = saved();
      expect(starts.isStarting('a')).toBe(true);
      await expect(saved()).rejects.toMatchObject({ code: 'agent_already_running' });
      goOn();
      await expect(first).resolves.toEqual({ agentId: 'a', executionMode: 'pty' });
      expect(starts.isStarting('a')).toBe(false);
      expect(deps.savedStarted).toHaveBeenCalledExactlyOnceWith('p', 'a');
      running.add('a');
      await expect(saved()).rejects.toMatchObject({ code: 'agent_already_running' });
      expect(system.spawnAgent).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['it is stopped', () => starts.cancel('a')],
      ['this computer stops taking requests', () => starts.cancelAll()],
    ])('is stopped as soon as it has started when %s meanwhile', async (_name, callOff) => {
      const goOn = holdSpawn();
      const start = saved();
      callOff();
      goOn();
      await expect(start).rejects.toMatchObject({ code: 'start_cancelled', outcome: 'failed' });
      expect(system.killAgent).toHaveBeenCalledExactlyOnceWith('a', '/project', 'claude-code');
      expect(deps.savedStarted).not.toHaveBeenCalled();
    });

    it('can be started again after a start that failed', async () => {
      system.spawnAgent.mockRejectedValueOnce(new Error('no CLI'));
      await expect(saved()).rejects.toThrow('no CLI');
      await expect(saved()).resolves.toMatchObject({ agentId: 'a' });
    });

    it.each([
      ['before', undefined, 'start_failed', 'rejected', 'refused_before_creation'],
      ['after', 'process-1', 'start_post_create_failed', 'failed', 'failed_after_creation'],
    ])('says whether a start with a receipt failed %s the agent was created', async (_name, created, code, outcome, status) => {
      system.spawnAgent.mockImplementationOnce(async ({ onRuntimeCreated }: { onRuntimeCreated(identity: string): void }) => {
        if (created) onRuntimeCreated(created);
        throw new Error('lost');
      });
      await expect(saved({ contractVersion: 2, expectedProvider: 'claude-code', expectedState: 's', expectedNextWake: {} }))
        .rejects.toMatchObject({ code, outcome, extra: { contract: { result: { status } } } });
    });
  });

  describe('a quick agent', () => {
    it('is stopped as soon as it has started when it is stopped meanwhile, and is forgotten', async () => {
      const goOn = holdSpawn();
      const start = quick();
      await vi.waitFor(() => expect(system.spawnAgent).toHaveBeenCalled());
      const { id } = deps.quickStarting.mock.calls[0][0];
      expect(starts.isStarting(id)).toBe(true);
      starts.cancel(id);
      goOn();
      await expect(start).rejects.toMatchObject({ code: 'start_cancelled' });
      expect(system.killAgent).toHaveBeenCalledExactlyOnceWith(id, '/project', 'claude-code');
      expect(deps.quickFailed).toHaveBeenCalledExactlyOnceWith(id);
      expect(deps.quickStarted).not.toHaveBeenCalled();
      expect(starts.isStarting(id)).toBe(false);
    });

    it('is not started while the saved projects can\'t be read, or once the phone\'s access has changed', async () => {
      store.peekProjectsChecked.mockResolvedValueOnce({ readable: false, projects: [] });
      await expect(quick()).rejects.toMatchObject({ code: 'project_unavailable' });
      system.resolveOrchestrator.mockImplementationOnce(async () => { deps.trustOf.mockReturnValue('changed'); return { id: 'claude-code' }; });
      await expect(quick()).rejects.toMatchObject({ code: 'authorization_revoked' });
      expect(deps.quickStarting).not.toHaveBeenCalled();
      expect(system.spawnAgent).not.toHaveBeenCalled();
    });
  });
});
