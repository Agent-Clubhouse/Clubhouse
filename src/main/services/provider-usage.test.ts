import { beforeEach, expect, it, vi } from 'vitest';
import type { UsageSummary } from '../../shared/usage-summary';
import { BUILTIN_PROVIDER_IDS } from '../../shared/providers/descriptors';
import { PROVIDER_USAGE_MAX_BYTES, PROVIDER_USAGE_MAX_MODEL_WINDOWS, PROVIDER_USAGE_MAX_OTHER_WINDOWS } from '../../shared/provider-usage';
const state = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('./usage-summary', () => ({ readUsageSummary: state.read }));
import { readProviderUsage } from './provider-usage';

const AS_OF = '2026-12-04T06:00:00.000Z';
const RESET = '2026-12-06T06:00:00.000Z';
const SECRET = 'sk-FAKE-CREDENTIAL-DO-NOT-RETURN';
const EMAIL = 'private-account@example.test';
const ACCOUNT = 'private-account-id';
const FILE = '/private/credentials/auth.json';
const summary = (): UsageSummary => ({ days: 7, since: '2026-11-28', noLines: false, linesRecorded: true, roles: [], otherProviders: [], providers: [{
  id: 'claude-code', name: 'Claude Code', quotaKind: 'reader',
  quota: { state: 'known', source: 'cli_query', asOf: AS_OF,
    weekly: { usedPercent: 41, resetsAt: RESET }, fiveHour: { usedPercent: 0, resetsAt: RESET },
    modelWindows: [{ name: 'Fable', usedPercent: 13, resetsAt: RESET }, { name: 'sonnet', usedPercent: null, resetsAt: null }] },
  usage: { turns: 2, turnsWithoutId: 0, turnsWithoutUsage: 1, input: 14, cachedInput: null, cacheWrite: null, uncachedInput: null, output: 0, reasoning: null, missing: { output: 1 }, sources: { provider_turn: 2 } },
}] });
beforeEach(() => { vi.clearAllMocks(); state.read.mockResolvedValue(summary()); });

it('uses the existing summary once and reports all provider descriptors, weekly all-model and Claude model figures', async () => {
  const result = await readProviderUsage(7);
  expect(state.read).toHaveBeenCalledExactlyOnceWith(7);
  expect(result.providers.map((p) => p.provider)).toEqual([...BUILTIN_PROVIDER_IDS]);
  expect(result.since).toBe('2026-11-28');
  const claude = result.providers[0];
  expect(claude.quota).toMatchObject({ state: 'known', source: 'cli_query', asOf: AS_OF,
    weekly: { state: 'reported', usedPercent: 41, remainingPercent: 59, resetsAt: RESET },
    fiveHour: { usedPercent: 0, remainingPercent: 100 },
    modelWindows: { state: 'reported', items: [
      { model: 'Fable', state: 'reported', usedPercent: 13, remainingPercent: 87, resetsAt: RESET },
      { model: 'Sonnet', state: 'unknown', reason: 'not_reported', usedPercent: null, remainingPercent: null, resetsAt: null },
    ] } });
  expect(claude.usage).toMatchObject({ state: 'reported', turns: 2, figures: { input: 14, cachedInput: null, output: 0 } });
});

it('excludes credential fields and arbitrary labels at every level instead of serializing underlying results', async () => {
  const data = summary();
  const secrets = { accessToken: SECRET, apiKey: SECRET, email: EMAIL, accountId: ACCOUNT, filePath: FILE, raw: { token: SECRET } };
  Object.assign(data, secrets);
  Object.assign(data.providers[0], secrets, { name: EMAIL });
  Object.assign(data.providers[0].quota!, secrets);
  Object.assign(data.providers[0].quota!.weekly!, secrets);
  Object.assign(data.providers[0].usage!, secrets, { sources: { [SECRET]: 2 } });
  data.providers[0].quota!.modelWindows!.push({ name: SECRET, usedPercent: 10, resetsAt: EMAIL });
  Object.assign(data.providers[0].quota!.modelWindows![0], secrets);
  data.otherProviders.push({ ...data.providers[0].usage!, provider: ACCOUNT });
  data.roles.push({ ...data.providers[0].usage!, role: EMAIL });
  state.read.mockResolvedValue(data);
  const result = await readProviderUsage(1);
  const text = JSON.stringify(result);
  for (const secret of [SECRET, EMAIL, ACCOUNT, FILE, 'accessToken', 'apiKey', 'accountId', 'filePath', 'raw']) expect(text).not.toContain(secret);
  expect(result.providers[0].quota.modelWindows.items[2]).toMatchObject({ model: null, modelNameReason: 'unrecognized_public_family', usedPercent: 10, resetsAt: null });
  expect(state.read).toHaveBeenCalledExactlyOnceWith(1);
});

it.each(['not_read', 'read_failed', 'stale', 'not_applicable'] as const)('keeps %s quota and unlogged usage unknown, including their provenance', async (unknownReason) => {
  const data = summary();
  data.noLines = true;
  data.linesRecorded = false;
  data.providers[0] = { id: 'claude-code', name: 'Claude Code', quotaKind: 'reader', quota: { state: 'unknown', unknownReason, source: 'none', asOf: unknownReason === 'stale' ? AS_OF : null } };
  state.read.mockResolvedValue(data);
  const result = await readProviderUsage(7);
  expect(result.providers[0].quota).toMatchObject({ state: 'unknown', reason: unknownReason, asOf: unknownReason === 'stale' ? AS_OF : null,
    weekly: { state: 'unknown', usedPercent: null, remainingPercent: null, reason: unknownReason },
    modelWindows: { state: 'unknown', reason: 'not_reported', items: [] } });
  expect(result.providers[0].usage).toMatchObject({ state: 'unknown', reason: 'logging_disabled', turns: null,
    figures: { input: null, cachedInput: null, cacheWrite: null, uncachedInput: null, output: null, reasoning: null } });
  expect(result.providers.find((p) => p.provider === 'copilot-cli')?.quota).toMatchObject({ state: 'unknown', reason: 'not_supported', asOf: null });
});

it('caps provider windows, marks omissions, and never guesses missing or malformed numeric fields', async () => {
  const data = summary();
  data.providers[0].quota!.modelWindows = Array.from({ length: 1000 }, () => ({ name: 'Fable', usedPercent: NaN, resetsAt: RESET }));
  data.providers[0].quota!.otherWindows = Array.from({ length: 1000 }, () => ({ usedPercent: 101, resetsAt: null }));
  data.providers[0].usage!.input = -1;
  state.read.mockResolvedValue(data);
  const result = await readProviderUsage(7);
  expect(result.providers[0].quota.modelWindows.items).toHaveLength(PROVIDER_USAGE_MAX_MODEL_WINDOWS);
  expect(result.providers[0].quota.otherWindows).toHaveLength(PROVIDER_USAGE_MAX_OTHER_WINDOWS);
  expect(result.providers[0].quota.truncated).toBe(true);
  expect(result.providers[0].quota.modelWindows.items[0]).toMatchObject({ usedPercent: null, remainingPercent: null, reason: 'invalid_reading' });
  expect(result.providers[0].quota.otherWindows[0].remainingPercent).toBeNull();
  expect(result.providers[0].usage.figures.input).toBeNull();
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(PROVIDER_USAGE_MAX_BYTES);
});
