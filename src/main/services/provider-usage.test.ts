import { beforeEach, expect, it, vi } from 'vitest';
import type { UsageSummary } from '../../shared/usage-summary';
import { BUILTIN_PROVIDER_IDS } from '../../shared/providers/descriptors';
import { classifyQuota, QUOTA_STALE_MS } from '../../shared/helper-routing';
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

it('review #4353 covers secret injection in every additional nested window', async () => {
  const data = summary();
  const poisoned = { usedPercent: SECRET, resetsAt: FILE, limitReached: EMAIL, raw: { token: SECRET }, accountId: ACCOUNT };
  Object.assign(data.providers[0].quota!.fiveHour!, poisoned);
  data.providers[0].quota!.otherWindows = [poisoned as never];
  state.read.mockResolvedValue(data);
  const text = JSON.stringify(await readProviderUsage(7));
  for (const secret of [SECRET, FILE, EMAIL, ACCOUNT]) expect(text).not.toContain(secret);
});

it('review #4353 preserves evidence that a reported weekly window is incomplete', async () => {
  const now = Date.now();
  const data = summary();
  data.providers[0].quota = {
    ...classifyQuota([
      { name: 'week', usedPercent: 42, asOf: now - QUOTA_STALE_MS - 1 },
      { name: '5h', usedPercent: 10, asOf: now },
    ], now), source: 'cli_query',
  };
  expect(data.providers[0].quota.incompleteWindows).toEqual(['weekly']);
  state.read.mockResolvedValue(data);
  const result = await readProviderUsage(7);
  expect(result.providers[0].quota.weekly.reason).not.toBe('not_reported');
  expect(result.providers[0].quota.weekly).toMatchObject({ state: 'unknown', reason: 'incomplete', usedPercent: null, remainingPercent: null });
  expect(result.providers[0].quota.fiveHour).toMatchObject({ state: 'reported', usedPercent: 10, remainingPercent: 90 });
});

it.each(['expired', 'invalid'] as const)('marks %s weekly evidence incomplete without guessing a cause', async (kind) => {
  const now = Date.now();
  const data = summary();
  data.providers[0].quota = { ...classifyQuota([
    { name: 'week', usedPercent: kind === 'invalid' ? 101 : 42, asOf: now, ...(kind === 'expired' && { resetsAt: now - 1 }) },
    { name: '5h', usedPercent: 10, asOf: now },
  ], now), source: 'cli_query' };
  state.read.mockResolvedValue(data);
  const quota = (await readProviderUsage(7)).providers[0].quota;
  expect(quota.incompleteWindows).toEqual(['weekly']);
  expect(quota.weekly).toMatchObject({ state: 'unknown', reason: 'incomplete', usedPercent: null, remainingPercent: null });
});

it('keeps bounded incomplete categories for five-hour, model and other windows without exporting their labels', async () => {
  const now = Date.now();
  const data = summary();
  data.providers[0].quota = { ...classifyQuota([
    { name: 'week', usedPercent: 10, asOf: now },
    { name: '5h', usedPercent: 42, asOf: now - QUOTA_STALE_MS - 1 },
    { name: `week:${SECRET}`, usedPercent: 42, asOf: now - QUOTA_STALE_MS - 1 },
    { name: 'week:Fable', usedPercent: 13, asOf: now },
    { name: '1d', usedPercent: 42, asOf: now, resetsAt: now - 1 },
    { name: '2d', usedPercent: 30, asOf: now },
  ], now), source: 'cli_query' };
  state.read.mockResolvedValue(data);
  const result = await readProviderUsage(7);
  const quota = result.providers[0].quota;
  expect(quota.incompleteWindows).toEqual(['fiveHour', 'other']);
  // classifyQuota counts model incompleteness only when the model was selected.
  // Preserve that existing service contract; do not derive extra classifications.
  data.providers[0].quota.incompleteWindows!.push(`model:${SECRET}`);
  const withModel = (await readProviderUsage(7)).providers[0].quota;
  expect(withModel.incompleteWindows).toEqual(['fiveHour', 'model', 'other']);
  expect(withModel.fiveHour).toMatchObject({ state: 'unknown', reason: 'incomplete', usedPercent: null });
  expect(withModel.modelWindows).toMatchObject({ state: 'reported', reason: 'incomplete', items: [{ model: 'Fable', usedPercent: 13 }] });
  expect(withModel.otherWindows).toMatchObject([{ usedPercent: 30, remainingPercent: 70 }]);
  expect(JSON.stringify(withModel)).not.toContain(SECRET);
});

it('reports generic Antigravity buckets with their public names and reset times', async () => {
  const data = summary();
  data.providers.push({ id: 'antigravity-cli', name: 'Antigravity CLI', quotaKind: 'reader', quota: {
    state: 'known', source: 'cli_query', asOf: AS_OF,
    buckets: [{ group: 'Gemini Models', bucket: 'Gemini limit', window: 'weekly', usedPercent: 4, resetsAt: RESET }],
  } });
  state.read.mockResolvedValue(data);
  expect((await readProviderUsage(7)).providers.find((p) => p.provider === 'antigravity-cli')?.quota.buckets).toEqual([
    { group: 'Gemini Models', bucket: 'Gemini limit', window: 'weekly', state: 'reported', reason: null, usedPercent: 4, remainingPercent: 96, resetsAt: RESET, limitReached: null },
  ]);
});

it('passes on where history starts and whether it is partial, and leaves out what an older summary does not say', async () => {
  state.read.mockResolvedValue({ ...summary(), coverageStart: '2026-12-02', partialHistory: true });
  expect(await readProviderUsage(7)).toMatchObject({ since: '2026-11-28', coverageStart: '2026-12-02', partialHistory: true });
  state.read.mockResolvedValue({ ...summary(), coverageStart: FILE, partialHistory: false });
  const odd = await readProviderUsage(7);
  expect(odd.partialHistory).toBe(false);
  expect(odd).not.toHaveProperty('coverageStart');
  state.read.mockResolvedValue(summary());
  const older = await readProviderUsage(7);
  expect(older).not.toHaveProperty('coverageStart');
  expect(older).not.toHaveProperty('partialHistory');
});
