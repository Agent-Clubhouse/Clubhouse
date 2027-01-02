import { beforeEach, expect, it, vi } from 'vitest';
import type { resolveAutoLevel } from '../helper-routing';
import type { DispatcherSettings, updateSettings } from './dispatcher-settings';
import {
  _resetDispatcherBehaviorForTesting, behaviorAuto, getDispatcherBehavior, getDispatcherBehaviorPlan,
  onDispatcherBehaviorChanged, resolveDispatcherModels, saveDispatcherBehavior,
} from './dispatcher-behavior';

const { save, resolve } = vi.hoisted(() => ({
  save: vi.fn<typeof updateSettings>(), resolve: vi.fn<typeof resolveAutoLevel>(),
}));
let settings: DispatcherSettings;
vi.mock('./dispatcher-settings', () => ({ getSettings: () => settings, updateSettings: save }));
vi.mock('../helper-routing', () => ({ resolveAutoLevel: resolve }));

beforeEach(() => {
  _resetDispatcherBehaviorForTesting();
  settings = {};
  save.mockImplementation(async change => {
    settings = change(settings);
    return settings;
  });
});

it('persists an explicit standard choice even when the effective default is standard', async () => {
  expect(getDispatcherBehavior()).toBe('standard');
  expect(await saveDispatcherBehavior('standard')).toBe(true);
  expect(settings.behavior).toBe('standard');
});

it('rejects unknown levels before saving', async () => {
  await expect(saveDispatcherBehavior('fast')).rejects.toThrow('Unknown Behavior: fast. Use light, standard or thorough.');
  expect(save).not.toHaveBeenCalled();
});

it('preserves other settings and notifies subscribers with the new plan only after a change', async () => {
  settings = { enabled: false };
  const listener = vi.fn(() => getDispatcherBehaviorPlan());
  const unsubscribe = onDispatcherBehaviorChanged(listener);
  expect(await saveDispatcherBehavior('thorough')).toBe(true);
  expect(settings).toEqual({ enabled: false, behavior: 'thorough' });
  expect(listener).toHaveReturnedWith({
    models: { chat: 'medium', work: 'maximum' }, checkIns: 'frequently', upkeep: 'nightly_and_each_idle',
  });
  expect(await saveDispatcherBehavior('thorough')).toBe(false);
  expect(save).toHaveBeenCalledOnce();
  unsubscribe();
  await saveDispatcherBehavior('light');
  expect(listener.mock.calls).toEqual([['thorough']]);
});

it('does not notify listeners when persistence fails', async () => {
  const listener = vi.fn();
  onDispatcherBehaviorChanged(listener);
  save.mockRejectedValueOnce(new Error('write failed'));
  await expect(saveDispatcherBehavior('light')).rejects.toThrow('write failed');
  expect(listener).not.toHaveBeenCalled();
});

it('distinguishes a missing provider from one with no Auto mapping without a lookup', () => {
  expect(behaviorAuto(null)).toEqual({ ready: true });
  expect(behaviorAuto('custom')).toEqual({ ready: false, code: 'auto_not_supported' });
  expect(behaviorAuto('codex-cli')).toEqual({ ready: true });
  expect(resolve).not.toHaveBeenCalled();
});

const failure = { ok: false, code: 'no_valid_mapping', message: 'unavailable' } as const;

it('isolates failures by provider and selected level until both roles resolve again', async () => {
  settings = { behavior: 'thorough' };
  const chat = { model: 'balanced', effort: 'medium' };
  const work = { model: 'strong', effort: 'high' };
  const mapped = { ok: true, provider: 'codex-cli', source: 'builtin_mapping', fallback: 'none' } as const;
  resolve.mockResolvedValueOnce({ ...mapped, level: 'medium', ...chat }).mockResolvedValueOnce(failure);
  expect(await resolveDispatcherModels('codex-cli')).toEqual(failure);
  expect(resolve.mock.calls).toEqual([['codex-cli', 'medium'], ['codex-cli', 'maximum']]);
  expect(behaviorAuto('codex-cli')).toEqual({ ready: false, code: 'no_valid_mapping' });
  expect(behaviorAuto('codex-cli', 'standard')).toEqual({ ready: true });
  expect(behaviorAuto('claude-code', 'thorough')).toEqual({ ready: true });
  expect(resolve).toHaveBeenCalledTimes(2);

  resolve.mockResolvedValueOnce({ ...mapped, level: 'medium', ...chat })
    .mockResolvedValueOnce({ ...mapped, level: 'maximum', ...work });
  expect(await resolveDispatcherModels('codex-cli', 'thorough')).toEqual({ ok: true, models: { chat, work } });
  expect(behaviorAuto('codex-cli')).toEqual({ ready: true });
});

it('resets both remembered failures and subscribers between sessions', async () => {
  const listener = vi.fn();
  onDispatcherBehaviorChanged(listener);
  resolve.mockResolvedValueOnce(failure);
  await resolveDispatcherModels('codex-cli', 'light');
  _resetDispatcherBehaviorForTesting();
  await saveDispatcherBehavior('light');
  expect(listener).not.toHaveBeenCalled();
  expect(behaviorAuto('codex-cli')).toEqual({ ready: true });
});

it('isolates throwing behavior change listeners so remaining listeners and save succeed', async () => {
  const surviving = vi.fn();
  onDispatcherBehaviorChanged(() => { throw new Error('broken behavior listener'); });
  onDispatcherBehaviorChanged(surviving);
  await expect(saveDispatcherBehavior('thorough')).resolves.toBe(true);
  expect(surviving).toHaveBeenCalledExactlyOnceWith('thorough');
});
