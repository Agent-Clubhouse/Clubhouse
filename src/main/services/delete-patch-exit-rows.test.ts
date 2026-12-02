import { expect, it } from 'vitest';
import { compareStoppedPatchRows } from './delete-patch-exit-rows';
import type { DurableAgentConfig } from '../../shared/types';
const original = [{ projectPath: '/registered', agents: [{ id: 'root', name: 'Original', createdAt: 'original', color: 'blue' }, { id: 'helper', name: 'Helper', createdAt: 'helper-original', color: 'blue', parentAgentId: 'root' }] }];
it('keeps exit bookkeeping only on the positively stopped original row and detaches it', () => {
  const actual = structuredClone(original); Object.assign(actual[0].agents[1], { lastSleep: { reason: 'user', at: '2026-12-01T00:00:00.000Z' }, sessionHistory: [] });
  const result = compareStoppedPatchRows(original, actual, [{ projectPath: '/registered', agentId: 'helper' }]);
  expect(result).toEqual(actual); expect(original[0].agents[1]).not.toHaveProperty('lastSleep'); result[0].agents[0].name = 'caller mutation'; expect(actual[0].agents[0].name).toBe('Original');
});
it.each(['added', 'advanced', 'cleared', 'null'] as const)('accepts a stopped original pointer only with %s exit evidence', kind => {
  const before = structuredClone(original) as Array<{ projectPath: string; agents: DurableAgentConfig[] }>;
  Object.assign(before[0].agents[1], { lastSessionId: 'prior', sessionHistory: [{ sessionId: 'next', startedAt: '2026-12-01T00:00:00Z', lastActiveAt: '2026-12-01T00:00:00Z' }] });
  if (kind === 'added') before[0].agents[1].sessionHistory = [];
  const after = structuredClone(before);
  after[0].agents[1].lastSessionId = ['cleared', 'null'].includes(kind) ? undefined : 'next';
  if (kind === 'null') Object.assign(after[0].agents[1], { lastSessionId: null });
  if (!['cleared', 'null'].includes(kind)) after[0].agents[1].sessionHistory = [{ sessionId: 'next', startedAt: '2026-12-01T00:00:00Z', lastActiveAt: '2026-12-01T00:01:00Z' }];
  expect(compareStoppedPatchRows(before, after, [{ projectPath: '/registered', agentId: 'helper' }])).toEqual(after);
  expect(() => compareStoppedPatchRows(before, after, [])).toThrow('patch_stopped_rows_changed');
});
it.each(['unchanged-history', 'other-history', 'quarantine', 'quarantined-pointer', 'name-only-history'] as const)('refuses %s as a stopped pointer explanation', kind => {
  const before = structuredClone(original) as Array<{ projectPath: string; agents: DurableAgentConfig[] }>;
  Object.assign(before[0].agents[1], { lastSessionId: 'prior', quarantinedSessionIds: ['blocked'], sessionHistory: [{ sessionId: 'next', startedAt: '2026-12-01T00:00:00Z', lastActiveAt: '2026-12-01T00:00:00Z' }] });
  const after = structuredClone(before); after[0].agents[1].lastSessionId = 'next';
  if (kind === 'other-history') after[0].agents[1].sessionHistory!.push({ sessionId: 'other', startedAt: '2026-12-01T00:00:00Z', lastActiveAt: '2026-12-01T00:01:00Z' });
  if (kind === 'name-only-history') after[0].agents[1].sessionHistory![0].friendlyName = 'renamed';
  if (kind === 'quarantine') { after[0].agents[1].quarantinedSessionIds = []; after[0].agents[1].sessionHistory![0].lastActiveAt = '2026-12-01T00:01:00Z'; }
  if (kind === 'quarantined-pointer') { after[0].agents[1].lastSessionId = 'blocked'; after[0].agents[1].sessionHistory!.push({ sessionId: 'blocked', startedAt: '2026-12-01T00:00:00Z', lastActiveAt: '2026-12-01T00:01:00Z' }); }
  expect(() => compareStoppedPatchRows(before, after, [{ projectPath: '/registered', agentId: 'helper' }])).toThrow('patch_stopped_rows_changed');
});
it.each(['root', 'name', 'parent', 'pointer', 'replacement'] as const)('refuses unreviewed %s drift rather than adopting it after a stop', kind => {
  const actual = structuredClone(original);
  if (kind === 'root') Object.assign(actual[0].agents[0], { lastSleep: { reason: 'user' } });
  if (kind === 'name') actual[0].agents[1].name = 'Later human name';
  if (kind === 'parent') actual[0].agents[1].parentAgentId = 'another-parent';
  if (kind === 'pointer') Object.assign(actual[0].agents[1], { lastSessionId: 'new-native-session' });
  if (kind === 'replacement') actual[0].agents[1].createdAt = 'replacement';
  expect(() => compareStoppedPatchRows(original, actual, [{ projectPath: '/registered', agentId: 'helper' }])).toThrow('patch_stopped_rows_changed');
});
