/** The Runtime group's reads and saves, against a fake `agent` bridge with no view (#4352). */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeContextWindowOptions } from '../../../../shared/context-window';
import type { Agent } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { useOrchestratorStore } from '../../../stores/orchestratorStore';
import { useProjectStore } from '../../../stores/projectStore';
import { useToastStore } from '../../../stores/toastStore';
import { defaultAgent, enableTwoClis, installSettingsBridge, keepDurableConfig, MODEL_OPTION_LIST, resetStores } from '../agent-settings-test-utils';
import { agentConfigWriter } from './agentWrites';
import { useAgentCli } from './useAgentCli';
import { useAgentConfigRead } from './useAgentConfigRead';
import { SAVE_REFUSED, SAVE_UNCONFIRMED, useConfirmedSave } from './useConfirmedSave';
import { useRuntimeSettings } from './useRuntimeSettings';

// useModelOptions is the real one: it reports a `default`-only list while it
// fetches through the bridge, which the split into listed or Custom must wait out.

const PROJECT = '/project';

function useRuntime(agent: Agent) {
  const project = useProjectStore((s) => s.projects.find((p) => p.id === agent.projectId));
  const cli = useAgentCli(agent, project);
  const readConfig = useAgentConfigRead();
  const saves = useConfirmedSave(PROJECT, agent.id);
  return useRuntimeSettings({
    agent, projectPath: PROJECT, cli, managed: false, refreshKey: 0, rereadKey: 0, readConfig,
    writeConfig: agentConfigWriter(PROJECT, agent.id), saves,
  });
}

async function runtimeFor(overrides: Partial<Agent> = {}) {
  const agent = { ...defaultAgent, ...overrides };
  useAgentStore.setState({ agents: { [agent.id]: agent } });
  let hook!: ReturnType<typeof renderHook<ReturnType<typeof useRuntime>, Agent>>;
  await act(async () => { hook = renderHook(useRuntime, { initialProps: agent }); });
  return hook;
}

const bridge = () => window.clubhouse.agent;
const storedAgent = () => useAgentStore.getState().agents[defaultAgent.id];

/** A write that waits to be refused. */
function heldWrite() {
  let reject!: (error: Error) => void;
  const write = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
  return { write, refuse: (message = 'synthetic failure') => act(async () => reject(new Error(message))) };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStores();
  installSettingsBridge();
  useToastStore.setState({ toasts: [] });
});

afterEach(cleanup);

describe('context choice (#2660)', () => {
  it('awake: has the saved next-start choice and reads no catalog', async () => {
    keepDurableConfig({ contextWindow: '500000' });
    const { result } = await runtimeFor({ status: 'running' });
    await waitFor(() => expect(result.current.contextWindow).toBe('500000'));
    expect(result.current.locked).toBe(true);
    expect(bridge().getContextWindowOptions).not.toHaveBeenCalled();
  });

  it('awake with no choice: has none, and reads no catalog', async () => {
    const { result } = await runtimeFor({ status: 'running' });
    await waitFor(() => expect(bridge().getDurableConfig).toHaveBeenCalled());
    expect(result.current.contextWindow).toBeUndefined();
    expect(result.current.contextOptions).toBeNull();
    expect(bridge().getContextWindowOptions).not.toHaveBeenCalled();
  });

  it('asleep: reads the choices and saves one', async () => {
    const config = keepDurableConfig();
    bridge().getContextWindowOptions = vi.fn().mockResolvedValue(claudeContextWindowOptions('opus'));
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.contextOptions?.configurable).toBe(true));
    await act(async () => { void result.current.chooseContextWindow('300000'); });
    await waitFor(() => expect(result.current.contextWindow).toBe('300000'));
    expect(config.write).toHaveBeenCalledWith(PROJECT, 'agent-1', { contextWindow: '300000' });
  });
});

describe('confirmed Access and Context saves (#4259)', () => {
  it('keeps the confirmed Access while saving, shows failure, and permits a verified retry', async () => {
    const config = keepDurableConfig({ access: 'ask' });
    const held = heldWrite();
    bridge().updateDurableConfig = held.write;
    const { result } = await runtimeFor();
    await act(async () => { void result.current.chooseAccess('auto'); });
    expect(result.current.access).toBe('ask');
    expect(result.current.accessStatus).toMatchObject({ pending: true, text: 'Saving…' });
    await held.refuse();
    expect(result.current.access).toBe('ask');
    expect(result.current.accessStatus).toMatchObject({ pending: false, text: SAVE_UNCONFIRMED });
    bridge().updateDurableConfig = config.write;
    await act(async () => { void result.current.chooseAccess('auto'); });
    await waitFor(() => expect(result.current.access).toBe('auto'));
    expect(result.current.accessStatus?.text).toBe('Saved for the next start.');
    expect(storedAgent().access).toBe('auto');
  });

  it('does not confirm Access after a flush rejection even when the cache would match (#4259 B1)', async () => {
    const config = keepDurableConfig({ access: 'ask' });
    bridge().updateDurableConfig = vi.fn(async (path, id, updates) => {
      await config.write(path, id, updates);
      throw new Error('synthetic disk full from flushAgentConfig');
    });
    const { result } = await runtimeFor();
    await act(async () => { void result.current.chooseAccess('auto'); });
    await waitFor(() => expect(result.current.accessStatus?.text).toBe(SAVE_UNCONFIRMED));
    expect(result.current.access).toBe('ask');
  });

  it('handles a rejected Context save without a false selection or unhandled rejection', async () => {
    keepDurableConfig({ contextWindow: '500000' });
    bridge().getContextWindowOptions = vi.fn().mockResolvedValue(claudeContextWindowOptions('opus'));
    bridge().updateDurableConfig = vi.fn().mockRejectedValue(new Error('synthetic refusal'));
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.contextWindow).toBe('500000'));
    await act(async () => { void result.current.chooseContextWindow('300000'); });
    await waitFor(() => expect(result.current.contextWindowStatus?.text).toBe(SAVE_UNCONFIRMED));
    expect(result.current.contextWindow).toBe('500000');
    expect(result.current.contextWindowStatus?.pending).toBe(false);
  });

  it('reads external Access and Context changes without writing them back', async () => {
    const listeners: Array<() => void> = [];
    const off = vi.spyOn(window.clubhouse.managed, 'onChanged').mockImplementation((callback) => { listeners.push(() => callback({} as never)); return () => {}; });
    const config = keepDurableConfig({ access: 'ask', contextWindow: '500000' });
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.contextWindow).toBe('500000'));
    config.change({ access: 'auto', contextWindow: '300000' });
    await act(async () => listeners.forEach((read) => read()));
    await waitFor(() => expect(result.current.contextWindow).toBe('300000'));
    expect(result.current.access).toBe('auto');
    expect(config.write).not.toHaveBeenCalled();
    off.mockRestore();
  });

  it('does not call a save successful when durable readback differs', async () => {
    bridge().getDurableConfig = vi.fn().mockResolvedValue({ id: 'agent-1', access: 'ask' });
    const { result } = await runtimeFor();
    await act(async () => { void result.current.chooseAccess('full_access'); });
    await waitFor(() => expect(result.current.accessStatus?.text).toBe(SAVE_UNCONFIRMED));
    expect(result.current.access).toBe('ask');
  });

  it('saves the picked level as access', async () => {
    const config = keepDurableConfig({ access: 'auto', freeAgentMode: true });
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.access).toBe('auto'));
    await act(async () => { void result.current.chooseAccess('full_access'); });
    await waitFor(() => expect(config.write).toHaveBeenCalledWith(PROJECT, 'agent-1', { access: 'full_access' }));
  });

  it('narrows the Access levels to the saved view', async () => {
    keepDurableConfig({ runtimeMode: 'terminal' });
    const { result } = await runtimeFor({ orchestrator: 'copilot-cli' });
    await waitFor(() => expect(result.current.accessRuntime).toBe('terminal'));
  });
});

describe('changing the CLI', () => {
  beforeEach(enableTwoClis);

  it('patches the agent store after a change, so the controlled dropdown reflects the new value (regression: dropdown stuck on previous value)', async () => {
    const { result } = await runtimeFor({ orchestrator: 'claude-code' });
    await act(async () => { await result.current.requestCliChange('github-copilot'); });
    expect(bridge().updateDurableConfig).toHaveBeenCalledWith(PROJECT, 'agent-1', { orchestrator: 'github-copilot', model: 'default' });
    // The parent panel re-derives the `agent` prop from the store, so without
    // this the dropdown shows the old CLI although the next start uses the new one.
    expect(storedAgent().orchestrator).toBe('github-copilot');
  });

  it('resets the model along with the CLI, in the store and the Model choice (#2593)', async () => {
    bridge().getDurableConfig = vi.fn().mockResolvedValue({ model: 'sonnet' });
    const { result } = await runtimeFor({ orchestrator: 'claude-code', model: 'sonnet' });
    await waitFor(() => expect(result.current.modelChoice).toBe('sonnet'));
    await act(async () => { await result.current.requestCliChange('github-copilot'); });
    expect(storedAgent().model).toBeUndefined();
    await waitFor(() => expect(result.current.modelChoice).toBe('default'));
  });

  it.each([false, true])('does not save an unavailable recovery CLI (check rejects: %s)', async (rejects) => {
    useOrchestratorStore.setState({ availability: { 'github-copilot': { available: true } } });
    const check = vi.fn();
    if (rejects) check.mockRejectedValue(new Error('Availability check failed.'));
    else check.mockResolvedValue({ available: false, error: 'Copilot is not installed.' });
    bridge().checkOrchestrator = check;
    const { result } = await runtimeFor({ status: 'error' });
    await act(async () => { await result.current.requestCliChange('github-copilot'); });
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: expect.stringContaining("Couldn't change the CLI:") }),
    ]);
    expect(check).toHaveBeenCalledWith(PROJECT, 'github-copilot');
    expect(bridge().updateDurableConfig).not.toHaveBeenCalled();
    expect(storedAgent().orchestrator).toBeUndefined();
  });
});

describe('view override', () => {
  it('is not offered when Chat is saved off', async () => {
    window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ chat: false });
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.viewReady).toBe(true));
    expect(window.clubhouse.app.getExperimentalSettings).toHaveBeenCalled();
    expect(result.current.viewOffered).toBe(false);
  });

  it('is the CLI default when no override is saved', async () => {
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.viewReady).toBe(true));
    expect(result.current.viewOffered).toBe(true);
    expect(result.current.view).toBe('');
    expect(result.current.accessRuntime).toBeUndefined();
  });

  it('loads and persists the override, using null for CLI default', async () => {
    const config = keepDurableConfig({ runtimeMode: 'terminal' });
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.view).toBe('terminal'));
    await act(async () => { result.current.chooseView('chat'); });
    await waitFor(() => expect(result.current.viewStatus?.pending).toBe(false));
    expect(config.write).toHaveBeenLastCalledWith(PROJECT, 'agent-1', { runtimeMode: 'chat' });
    expect(result.current.view).toBe('chat');
    await act(async () => { result.current.chooseView(''); });
    await waitFor(() => expect(config.write).toHaveBeenLastCalledWith(PROJECT, 'agent-1', { runtimeMode: null }));
    await waitFor(() => expect(result.current.view).toBe(''));
  });

  it('keeps an unknown view unchangeable after a load failure and permits an explicit retry', async () => {
    bridge().getDurableConfig = vi.fn().mockRejectedValue(new Error('read failed'));
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.viewLoadFailed).toBe(true));
    expect(result.current.viewReady).toBe(false);
    await act(async () => { result.current.chooseView('chat'); });
    expect(bridge().updateDurableConfig).not.toHaveBeenCalled();
    vi.mocked(bridge().getDurableConfig).mockResolvedValue({ runtimeMode: 'terminal' } as never);
    await act(async () => { result.current.reloadView(); });
    await waitFor(() => expect(result.current.viewReady).toBe(true));
    expect(result.current.view).toBe('terminal');
  });

  it('ignores a previous agent’s configuration arriving after the current one loads', async () => {
    let resolveOld!: (value: unknown) => void;
    bridge().getDurableConfig = vi.fn().mockImplementation((_path, id) => (id === 'agent-1'
      ? new Promise((resolve) => { resolveOld = resolve; }) : Promise.resolve({ runtimeMode: 'chat' })));
    const { result, rerender } = await runtimeFor();
    await act(async () => { rerender({ ...defaultAgent, id: 'agent-2' }); });
    await waitFor(() => expect(result.current.viewReady).toBe(true));
    expect(result.current.view).toBe('chat');
    await act(async () => resolveOld({ runtimeMode: 'terminal' }));
    expect(result.current.view).toBe('chat');
  });

  it('rolls back a failed save, prevents overlap, and permits retry', async () => {
    const config = keepDurableConfig({ runtimeMode: 'terminal' });
    const held = heldWrite();
    bridge().updateDurableConfig = held.write;
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.view).toBe('terminal'));
    await act(async () => { result.current.chooseView('chat'); });
    expect(result.current.viewStatus?.pending).toBe(true);
    await act(async () => { result.current.chooseView(''); });
    expect(held.write).toHaveBeenCalledTimes(1);
    await held.refuse();
    expect(result.current.view).toBe('terminal');
    expect(result.current.viewStatus).toMatchObject({ failed: true, text: SAVE_REFUSED });
    bridge().updateDurableConfig = config.write;
    await act(async () => { result.current.chooseView('chat'); });
    await waitFor(() => expect(result.current.viewStatus?.pending).toBe(false));
    expect(result.current.view).toBe('chat');
    expect(result.current.viewStatus).toMatchObject({ failed: false, text: '' });
  });

  it('ignores a rejected save after switching to another agent', async () => {
    bridge().getDurableConfig = vi.fn().mockImplementation(async (_path, id) => ({ runtimeMode: id === 'agent-1' ? 'terminal' : 'chat' }));
    const held = heldWrite();
    bridge().updateDurableConfig = held.write;
    const { result, rerender } = await runtimeFor();
    await waitFor(() => expect(result.current.view).toBe('terminal'));
    await act(async () => { result.current.chooseView('chat'); });
    await act(async () => { rerender({ ...defaultAgent, id: 'agent-2' }); });
    await waitFor(() => expect(result.current.viewReady).toBe(true));
    expect(result.current.view).toBe('chat');
    await held.refuse('old target failure');
    expect(result.current.view).toBe('chat');
    expect(result.current.viewStatus).toBeUndefined();
  });
});

describe('model', () => {
  /** Holds the model list back until released. */
  function heldModelList() {
    let release!: (options: typeof MODEL_OPTION_LIST) => void;
    bridge().getModelOptions = vi.fn().mockReturnValue(new Promise((resolve) => { release = resolve; }));
    return () => act(async () => release(MODEL_OPTION_LIST));
  }

  it('waits for text when Custom is chosen', async () => {
    const { result } = await runtimeFor();
    await act(async () => { result.current.chooseModel('custom'); });
    expect(result.current.modelChoice).toBe('custom');
    expect(result.current.customModel).toBe('');
    expect(bridge().updateDurableConfig).not.toHaveBeenCalled();
  });

  it('loads a saved model the list doesn’t have as Custom with its text', async () => {
    keepDurableConfig({ model: 'my-special-model-v3' });
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.customModel).toBe('my-special-model-v3'));
    expect(result.current.modelChoice).toBe('custom');
  });

  it('loads a listed saved model as itself, not Custom', async () => {
    keepDurableConfig({ model: 'sonnet' });
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.modelChoice).toBe('sonnet'));
    expect(result.current.customModel).toBe('');
  });

  it('does not latch a listed model as Custom when the list resolves last', async () => {
    keepDurableConfig({ model: 'sonnet' });
    const release = heldModelList();
    const { result } = await runtimeFor();
    // The config has landed while the list is still loading.
    await waitFor(() => expect(result.current.savedModel).toBe('sonnet'));
    expect(result.current.modelChoice).not.toBe('custom');
    await release();
    await waitFor(() => expect(result.current.modelChoice).toBe('sonnet'));
    expect(result.current.customModel).toBe('');
  });

  it('still classifies a genuinely unlisted model as Custom once the list loads', async () => {
    keepDurableConfig({ model: 'claude-opus-4-6' });
    const release = heldModelList();
    const { result } = await runtimeFor();
    await waitFor(() => expect(result.current.savedModel).toBe('claude-opus-4-6'));
    await release();
    await waitFor(() => expect(result.current.modelChoice).toBe('custom'));
    expect(result.current.customModel).toBe('claude-opus-4-6');
  });

  it('fetches model options for the agent’s own CLI', async () => {
    await runtimeFor({ orchestrator: 'codex-cli' });
    await waitFor(() => expect(bridge().getModelOptions).toHaveBeenCalledWith(PROJECT, 'codex-cli'));
  });

  it('persists a custom model when asked to save it', async () => {
    const config = keepDurableConfig();
    const { result } = await runtimeFor();
    await act(async () => { result.current.chooseModel('custom'); });
    await act(async () => { result.current.editCustomModel('claude-opus-4-6'); });
    await act(async () => { result.current.saveCustomModel(); });
    await waitFor(() => expect(config.write).toHaveBeenCalledWith(PROJECT, 'agent-1', { model: 'claude-opus-4-6' }));
  });
});
