import { expect, it } from 'vitest';
import { compareStoppedPatchRows } from './delete-patch-exit-rows';
const original = [{ projectPath: '/registered', agents: [{ id: 'root', name: 'Original', createdAt: 'original', color: 'blue' }, { id: 'helper', name: 'Helper', createdAt: 'helper-original', color: 'blue', parentAgentId: 'root' }] }];
it('keeps exit bookkeeping only on the positively stopped original row and detaches it', () => {
  const actual = structuredClone(original); Object.assign(actual[0].agents[1], { lastSleep: { reason: 'user', at: '2026-12-01T00:00:00.000Z' }, sessionHistory: [] });
  const result = compareStoppedPatchRows(original, actual, [{ projectPath: '/registered', agentId: 'helper' }]);
  expect(result).toEqual(actual); expect(original[0].agents[1]).not.toHaveProperty('lastSleep'); result[0].agents[0].name = 'caller mutation'; expect(actual[0].agents[0].name).toBe('Original');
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
