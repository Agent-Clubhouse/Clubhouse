import { describe, expect, it } from 'vitest';
import {
  autoReserve, defaultAutoBudgetPolicy, isAutoBudgetPolicy, isAutoReserveProvider, isRetainedPercent, readAutoBudgetSetting, type AutoReserves,
} from './helper-auto-budget';

describe('closed, explicit Auto budget configuration', () => {
  it('identifies supported reserve providers and retained percent bounds [0, 100]', () => {
    for (const id of ['claude-code', 'codex-cli', 'antigravity-cli']) {
      expect(isAutoReserveProvider(id), id).toBe(true);
    }
    for (const id of ['copilot-cli', 'auto', 'gemini-cli', '']) {
      expect(isAutoReserveProvider(id), id).toBe(false);
    }
    for (const pct of [0, 1, 50, 100]) {
      expect(isRetainedPercent(pct), String(pct)).toBe(true);
    }
    for (const pct of [-1, 101, 10.5, NaN, Infinity, '10', null, undefined]) {
      expect(isRetainedPercent(pct), String(pct)).toBe(false);
    }
  });

  it('keeps absence legacy and stores both selected reserves only after explicit opt-in', () => {
    expect(readAutoBudgetSetting(undefined)).toBeUndefined();
    const policy = defaultAutoBudgetPolicy();
    expect(policy).toEqual({ version: 1, enabled: true, reserves: { 'claude-code': 10, 'codex-cli': 10, 'antigravity-cli': 10 } });
    expect(isAutoBudgetPolicy(policy)).toBe(true);
    expect(isAutoBudgetPolicy({ version: 1, enabled: true, reserves: { 'claude-code': 0, 'codex-cli': 100, 'antigravity-cli': 0 } })).toBe(true);
    expect(readAutoBudgetSetting({ ...policy, enabled: false })).toEqual({ ...policy, enabled: false });
    const read = readAutoBudgetSetting(policy);
    if (read && read !== 'invalid') read.reserves['claude-code'] = 20;
    expect(policy.reserves['claude-code']).toBe(10);
  });

  it.each([null, {}, [], 'invalid',
    Object.assign([], defaultAutoBudgetPolicy()),
    Object.assign((): void => undefined, defaultAutoBudgetPolicy()),
    { ...defaultAutoBudgetPolicy(), version: 2 },
    { ...defaultAutoBudgetPolicy(), enabled: 'true' }, { ...defaultAutoBudgetPolicy(), relaxation: 5 },
    { ...defaultAutoBudgetPolicy(), reserves: null },
    { ...defaultAutoBudgetPolicy(), reserves: 'bad' },
    { ...defaultAutoBudgetPolicy(), reserves: [] },
    { ...defaultAutoBudgetPolicy(), reserves: Object.assign([], defaultAutoBudgetPolicy().reserves) },
    { ...defaultAutoBudgetPolicy(), reserves: Object.assign((): void => undefined, defaultAutoBudgetPolicy().reserves) },
    { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 10 } },
    { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 10, 'copilot-cli': 10 } },
    { ...defaultAutoBudgetPolicy(), reserves: { ...defaultAutoBudgetPolicy().reserves, 'copilot-cli': 10 } },
    { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': -1, 'codex-cli': 10 } },
    { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 10.5, 'codex-cli': 10 } },
    { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 101, 'codex-cli': 10 } },
    { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 10, 'codex-cli': 10, 'antigravity-cli': 101 } },
    { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 10, 'codex-cli': 10, 'antigravity-cli': -1 } },
  ])('fails closed for unreadable/unsupported configuration %#', (raw) => {
    expect(isAutoBudgetPolicy(raw)).toBe(false);
    expect(readAutoBudgetSetting(raw)).toBe('invalid');
  });
});

it('retains saved policies without migration while applying the new provider default in memory', () => {
  const saved = { version: 1, enabled: true, reserves: { 'claude-code': 15, 'codex-cli': 20 } };
  expect(readAutoBudgetSetting(saved)).toEqual(saved);
  const read = readAutoBudgetSetting(saved);
  if (!read || read === 'invalid') throw new Error('saved policy rejected');
  expect(autoReserve(read.reserves, 'claude-code')).toBe(15);
  expect(autoReserve(read.reserves, 'codex-cli')).toBe(20);
  expect(autoReserve(read.reserves, 'antigravity-cli')).toBe(10);
  expect(autoReserve({ ...read.reserves, 'antigravity-cli': 0 }, 'antigravity-cli')).toBe(0);
  expect(autoReserve({ ...read.reserves, 'antigravity-cli': 25 }, 'antigravity-cli')).toBe(25);
  expect(autoReserve({} as AutoReserves, 'claude-code')).toBeNaN();
  expect(saved.reserves).toEqual({ 'claude-code': 15, 'codex-cli': 20 });
});
