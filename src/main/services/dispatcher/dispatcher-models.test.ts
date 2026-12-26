import { describe, expect, it, vi } from 'vitest';
import type { DispatcherModelsState, DispatcherRoleModel } from '../../../shared/dispatcher-models';
import { getSettings, updateSettings, type DispatcherSettings } from './dispatcher-settings';
import {
  getDispatcherModels, getModelsBefore, modelsChosenByHand, saveDispatcherModels, saveModelsBefore,
} from './dispatcher-models';

vi.mock('./dispatcher-settings', () => ({ getSettings: vi.fn(), updateSettings: vi.fn() }));

const chat: DispatcherRoleModel = { provider: 'copilot', model: 'fast', effort: 'low', contextWindow: '32k' };
const work: DispatcherRoleModel = { provider: 'codex-cli', model: 'deep', effort: 'high', contextWindow: '128k' };
const off: DispatcherModelsState = { byHand: false, chat: null, work: null };
const before = { provider: 'claude-code', contextWindow: '64k' };

// A queued update can receive newer settings than the snapshot returned by getSettings.
function mockStore(snapshot: DispatcherSettings, latest = snapshot) {
  vi.mocked(getSettings).mockReturnValue(snapshot);
  vi.mocked(updateSettings).mockImplementation(async (update) => {
    const saved = update(latest);
    vi.mocked(getSettings).mockReturnValue(saved);
    return saved;
  });
}

describe('Dispatcher model selection', () => {
  it('defaults to automatic selection when nothing was saved', () => {
    vi.mocked(getSettings).mockReturnValue({});
    expect(getDispatcherModels()).toStrictEqual(off);
    expect(modelsChosenByHand()).toBe(false);
    expect(getModelsBefore()).toBeNull();
  });

  it('normalizes each saved role independently of the manual switch', () => {
    vi.mocked(getSettings).mockReturnValue({
      models: {
        byHand: true, chat: { ...chat, model: '', effort: 'invalid effort', contextWindow: '' },
        work: { ...work, provider: '' },
      },
    });
    const expected: DispatcherModelsState = {
      byHand: true, chat: { provider: chat.provider, model: 'default', effort: null, contextWindow: null }, work: null,
    };
    expect(getDispatcherModels()).toStrictEqual(expected);
    expect(modelsChosenByHand()).toBe(true);
  });

  it('skips writes when the saved picks normalize to the requested state', async () => {
    mockStore({ models: { chat: { ...chat, model: '' } } });
    const next = { ...off, chat: { ...chat, model: 'default' } };
    expect(await saveDispatcherModels(next)).toBe(false);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('saves both picks against the latest settings when manual selection is enabled', async () => {
    mockStore({ enabled: false }, { enabled: true, behavior: 'thorough', modelsBefore: before });
    const next = { byHand: true, chat, work };
    expect(await saveDispatcherModels(next)).toBe(true);
    expect(updateSettings).toHaveBeenCalledOnce();
    expect(getSettings()).toStrictEqual({
      enabled: true, behavior: 'thorough', modelsBefore: before, models: next,
    });
  });

  it('turns off manual selection without discarding either saved pick', async () => {
    const current = { models: { byHand: true, chat, work } };
    mockStore(current);
    expect(getDispatcherModels()).toStrictEqual(current.models);
    const next = { byHand: false, chat, work };
    expect(await saveDispatcherModels(next)).toBe(true);
    expect(updateSettings).toHaveBeenCalledOnce();
    expect(getSettings()).toStrictEqual({ models: next });
  });

  it.each(['chat', 'work'] as const)('retains just the %s pick when the other is cleared', async (role) => {
    const current = { models: { byHand: false, chat, work }, enabled: true };
    mockStore(current);
    const pick = { [role]: current.models[role] };
    expect(await saveDispatcherModels({ ...off, ...pick })).toBe(true);
    expect(updateSettings).toHaveBeenCalledOnce();
    expect(getSettings()).toStrictEqual({ enabled: true, models: { byHand: false, ...pick } });
  });
});

describe('models before manual selection', () => {
  it('reads a valid provider, normalizes blank context, and rejects a missing provider', () => {
    vi.mocked(getSettings)
      .mockReturnValueOnce({ modelsBefore: before })
      .mockReturnValueOnce({ modelsBefore: { ...before, contextWindow: '' } })
      .mockReturnValueOnce({ modelsBefore: { ...before, provider: '' } });
    expect(getModelsBefore()).toStrictEqual(before);
    expect(getModelsBefore()).toStrictEqual({ provider: before.provider, contextWindow: null });
    expect(getModelsBefore()).toBeNull();
  });

  it('replaces a previous snapshot without losing intervening settings', async () => {
    const current = { enabled: true, models: { chat }, modelsBefore: { ...before, provider: 'copilot' } };
    mockStore({ enabled: false }, current);
    await saveModelsBefore(before);
    expect(updateSettings).toHaveBeenCalledOnce();
    expect(getSettings()).toStrictEqual({ ...current, modelsBefore: before });
  });

  it('removes the snapshot property entirely when cleared', async () => {
    const rest = { enabled: false, models: { byHand: false, work } };
    mockStore({ ...rest, modelsBefore: before });
    await saveModelsBefore(null);
    expect(updateSettings).toHaveBeenCalledOnce();
    expect(getSettings()).toStrictEqual(rest);
  });
});

it('propagates persistence failures from both settings writes', async () => {
  vi.mocked(getSettings).mockReturnValue({});
  const failure = new Error('settings write failed');
  vi.mocked(updateSettings).mockRejectedValue(failure);
  await expect(saveDispatcherModels({ byHand: true, chat, work })).rejects.toBe(failure);
  await expect(saveModelsBefore(before)).rejects.toBe(failure);
});
