import { describe, expect, it } from 'vitest';
import { isUpdateRecoveryAction, isUpdateRecovery, summarizeUpdateRecoveryAgents, UPDATE_RECOVERY_MAX_WORKING_AGENTS, type UpdateRecovery } from './annex-update-recovery';
describe('fixed update recovery intent', () => {
  it('offers only check, request and an explicit human update answer', () => {
    for (const action of [{ kind: 'check' }, { kind: 'request' }, { kind: 'answer', requestId: 'r', choice: 'decline' }, { kind: 'answer', requestId: 'r', choice: 'allow_once', updateMode: 'when_idle' }]) expect(isUpdateRecoveryAction(action)).toBe(true);
    for (const action of [{ kind: 'agent.start' }, { kind: 'request', approve: true }, { kind: 'answer', requestId: 'r', choice: 'allow_once' }, { kind: 'answer', requestId: 'r', choice: 'allow_lasting' }, { kind: 'answer', requestId: 'r', choice: 'decline', updateMode: 'now' }]) expect(isUpdateRecoveryAction(action)).toBe(false);
  });
});

describe('host recovery response', () => {
  const state = (): UpdateRecovery => ({
    version: 1, epoch: 'epoch', machine: { fingerprint: 'host', name: 'Studio' }, snapshotVersions: { min: 2, max: 3 },
    update: { state: 'ready', currentVersion: '1', availableVersion: '2', downloadProgress: 100, reason: null, request: null },
    approval: { requestId: 'update', version: '2', workingAgents: [{ agentId: 'a', name: 'Builder' }], expiresAt: '2099-01-01', answers: ['allow_once', 'decline'] },
  });
  it('accepts existing hosts without a total and bounded hosts with a total', () => {
    expect(isUpdateRecovery(state())).toBe(true);
    expect(isUpdateRecovery({ ...state(), approval: null })).toBe(true);
    const value = state();
    value.approval!.workingAgentCount = 1000;
    value.update.request = { requestId: 'update', version: '2', state: 'waiting_for_idle', expiresAt: null, error: null };
    expect(isUpdateRecovery(value)).toBe(true);
  });
  const malformed: Array<[string, unknown]> = [
    ['machine.fingerprint', 123], ['machine.name', null], ['epoch', ''],
    ['snapshotVersions', undefined], ['snapshotVersions.min', 4], ['snapshotVersions.max', 2.5],
    ['update', true], ['update.currentVersion', undefined], ['update.availableVersion', {}],
    ['update.downloadProgress', NaN], ['update.downloadProgress', 101], ['update.reason', 42], ['update.state', 'future'],
    ['update.request', {}], ['update.request', { requestId: 'x', version: '2', state: 'restarting', expiresAt: null }],
    ['approval', {}], ['approval.requestId', ''], ['approval.version', 2], ['approval.expiresAt', undefined],
    ['approval.answers', null], ['approval.answers', [1]], ['approval.workingAgents', {}],
    ['approval.workingAgents', [{ agentId: 'a' }]], ['approval.workingAgentCount', 0],
  ];
  it.each(malformed)('rejects malformed %s before renderer use', (path, replacement) => {
    const value = state() as unknown as Record<string, unknown>;
    const keys = path.split('.');
    let target = value;
    for (const key of keys.slice(0, -1)) target = target[key] as Record<string, unknown>;
    target[keys.at(-1)!] = replacement;
    expect(isUpdateRecovery(value)).toBe(false);
  });
  it('bounds list length and long names while retaining the actual total', () => {
    const agents = Array.from({ length: 1000 }, (_, i) => ({ agentId: `${i}-${'a'.repeat(1000)}`, name: '😀'.repeat(1000) }));
    const summary = summarizeUpdateRecoveryAgents(agents);
    expect(summary.workingAgentCount).toBe(1000);
    expect(summary.workingAgents).toHaveLength(UPDATE_RECOVERY_MAX_WORKING_AGENTS);
    expect(summary.workingAgents[0].agentId).toHaveLength(128);
    expect(summary.workingAgents[0].name).toHaveLength(160);
    const value = state();
    Object.assign(value.approval!, summary);
    expect(isUpdateRecovery(value)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(128 * 1024);
    expect(agents).toHaveLength(1000);
    // Older hosts may send more rows; the transport byte cap still applies.
    value.approval!.workingAgents = agents;
    expect(isUpdateRecovery(value)).toBe(true);
  });
});
