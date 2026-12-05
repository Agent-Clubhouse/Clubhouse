/** The reads and saves behind identity, instructions and quick agent defaults, against a fake bridge with no view (#4352). */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { KeyboardEvent } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { useDefaultAccessStore } from '../../../stores/defaultAccessStore';
import { defaultAgent, installSettingsBridge, keepDurableConfig, MODEL_OPTION_LIST, resetStores } from '../agent-settings-test-utils';
import { agentConfigWriter } from './agentWrites';
import { pickQuickAccess } from './quickDefaultsDraft';
import { useAgentConfigRead } from './useAgentConfigRead';
import { useAgentIdentity } from './useAgentIdentity';
import { useConfirmedSave } from './useConfirmedSave';
import { useInstructionsSettings } from './useInstructionsSettings';
import { useQuickDefaults } from './useQuickDefaults';

const PROJECT = '/project';
const TOKEN = 'a'.repeat(64);

beforeEach(() => {
  vi.clearAllMocks();
  resetStores();
  installSettingsBridge();
});

afterEach(cleanup);

describe('useAgentIdentity', () => {
  const identityFor = () => renderHook(() => useAgentIdentity({
    agent: defaultAgent, projectPath: PROJECT, iconPickerPath: PROJECT, saves: useConfirmedSave(PROJECT, defaultAgent.id),
  }));

  it('saves a new name when it is confirmed', async () => {
    const updateAgent = vi.fn().mockResolvedValue(undefined);
    useAgentStore.setState({ updateAgent });
    const { result } = identityFor();
    await act(async () => { result.current.editName('calm-heron'); });
    await act(async () => { result.current.confirmName(); });
    await waitFor(() => expect(updateAgent).toHaveBeenCalledWith('agent-1', { name: 'calm-heron' }, PROJECT));
  });

  it('restores the name on Escape without saving', async () => {
    const updateAgent = vi.fn();
    useAgentStore.setState({ updateAgent });
    const { result } = identityFor();
    await act(async () => { result.current.editName('calm-heron'); });
    const escape = { key: 'Escape', preventDefault: vi.fn() } as unknown as KeyboardEvent<HTMLInputElement>;
    await act(async () => { result.current.nameKeyDown(escape); });
    expect(result.current.name).toBe('bold-falcon');
    expect(updateAgent).not.toHaveBeenCalled();
  });
});

describe('useInstructionsSettings', () => {
  const next: Agent = { ...defaultAgent, id: 'agent-next', worktreePath: '/project/next' };

  async function instructionsFor() {
    let hook!: ReturnType<typeof renderHook<ReturnType<typeof useInstructionsSettings>, Agent>>;
    await act(async () => {
      hook = renderHook((agent: Agent) => useInstructionsSettings({
        agent, orchestrator: 'claude-code', worktreePath: agent.worktreePath!, projectPath: PROJECT, refreshKey: 0,
      }), { initialProps: defaultAgent });
    });
    return hook;
  }

  it('keeps a late read from the previous selected agent out of the new draft', async () => {
    let finish!: (view: { text: string; token: string }) => void;
    vi.mocked(window.clubhouse.agentSettings.readInstructions)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ text: 'Next selected text', token: TOKEN });
    const { result, rerender } = await instructionsFor();
    await act(async () => { rerender(next); });
    await waitFor(() => expect(result.current.value).toBe('Next selected text'));
    await act(async () => { finish({ text: 'Retired private text', token: TOKEN }); });
    expect(result.current.value).toBe('Next selected text');
    expect(window.clubhouse.agentSettings.readInstructions).toHaveBeenLastCalledWith('/project/next', PROJECT, 'agent-next');
  });

  it('does not let an old save clear the new selected draft or replace its discard base', async () => {
    let finish!: (result: unknown) => void;
    vi.mocked(window.clubhouse.agentSettings.saveInstructions).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve as never; }));
    const { result, rerender } = await instructionsFor();
    await act(async () => { result.current.edit('Old selected draft'); });
    let saving!: Promise<void>;
    await act(async () => { saving = result.current.save(); });
    expect(window.clubhouse.agentSettings.saveInstructions).toHaveBeenCalledOnce();
    vi.mocked(window.clubhouse.agentSettings.readInstructions).mockResolvedValueOnce({ text: 'Next selected base', token: TOKEN });
    await act(async () => { rerender(next); });
    await waitFor(() => expect(result.current.value).toBe('Next selected base'));
    await act(async () => { result.current.edit('Next selected draft'); });
    await act(async () => { finish({ status: 'saved', view: { text: 'Old selected draft', token: 'b'.repeat(64) } }); await saving; });
    expect(result.current.value).toBe('Next selected draft');
    expect(result.current.dirty).toBe(true);
    await act(async () => { result.current.discard(); });
    expect(result.current.value).toBe('Next selected base');
  });

  it.each(['stale', 'unknown'])('keeps the draft on a %s token-save refusal and asks for a new read', async (status) => {
    vi.mocked(window.clubhouse.agentSettings.saveInstructions).mockResolvedValueOnce({ status } as never);
    const { result } = await instructionsFor();
    await act(async () => { result.current.edit('Keep this draft'); });
    await act(async () => { await expect(result.current.save()).rejects.toThrow('Your draft is still here'); });
    expect(result.current.saveError).toContain('Read current instructions');
    expect(result.current.value).toBe('Keep this draft');
    expect(result.current.dirty).toBe(true);
  });
});

describe('useQuickDefaults', () => {
  async function quickFor() {
    let hook!: ReturnType<typeof renderHook<ReturnType<typeof useQuickDefaults>, unknown>>;
    await act(async () => {
      hook = renderHook(() => useQuickDefaults({
        projectPath: PROJECT, agentId: defaultAgent.id, refreshKey: 0, readConfig: useAgentConfigRead(),
        writeConfig: agentConfigWriter(PROJECT, defaultAgent.id), models: MODEL_OPTION_LIST, modelsLoading: false,
      }));
    });
    await waitFor(() => expect(hook.result.current.source).toBe('ready'));
    return hook;
  }

  it('shows a saved model the list doesn’t have as Custom', async () => {
    keepDurableConfig({ quickAgentDefaults: { defaultModel: 'exotic-model-7b' } });
    const { result } = await quickFor();
    expect(result.current.custom).toBe(true);
    expect(result.current.customText).toBe('exotic-model-7b');
  });

  it('has the app’s Default access until a level is picked, then saves the level', async () => {
    const config = keepDurableConfig({ access: 'auto_edit', quickAgentDefaults: { systemPrompt: 'Hi' } });
    const defaultAccess = vi.spyOn(window.clubhouse.app, 'getDefaultAccess').mockResolvedValue('plan');
    const { result } = await quickFor();
    await waitFor(() => expect(result.current.defaultAccess).toBe('plan'));
    expect(result.current.value.access).toBeUndefined();
    await act(async () => { result.current.edit(pickQuickAccess('full_access')); });
    await act(async () => { await result.current.save(); });
    expect(config.write).toHaveBeenCalledWith(PROJECT, 'agent-1', { quickAgentDefaults: { systemPrompt: 'Hi', access: 'full_access', freeAgentMode: true } });
    expect(result.current.dirty).toBe(false);
    defaultAccess.mockRestore();
    act(() => { useDefaultAccessStore.setState({ defaultAccess: 'ask' }); });
  });

  it('keeps a legacy default as saved when the level is untouched', async () => {
    const config = keepDurableConfig({ quickAgentDefaults: { freeAgentMode: true } });
    const { result } = await quickFor();
    await act(async () => { result.current.edit({ systemPrompt: 'Be brief.' }); });
    await act(async () => { await result.current.save(); });
    expect(config.write).toHaveBeenCalledWith(PROJECT, 'agent-1', { quickAgentDefaults: { systemPrompt: 'Be brief.', freeAgentMode: true } });
  });
});
