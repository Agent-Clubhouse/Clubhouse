import { describe, expect, it, vi } from 'vitest';
import { finishHumanGroupRoleChange, isHumanGroupRoleChange, isHumanGroupRoleOutcome, isHumanGroupRolesView, type HumanGroupRoleChange } from './human-group-roles';
const change: HumanGroupRoleChange = { version: 1, operation: '17551191-93a4-4c8b-82d2-22629701d891', groupProjectId: 'group', agentId: 'member', role: 'lead', mode: 'ask', revision: 'a'.repeat(64) };
const view = { version: 1, capability: 'human-group-roles-v1', revision: 'b'.repeat(64), groupProjectId: 'group', own: { deliver: 'allow', wake: 'off', actions: 'allow' }, holders: [{ agentId: 'member', lead: 'ask', admin: 'off' }] };
const receipt = { version: 1, operation: change.operation, change, state: 'settled', applied: true, observed: { lead: 'ask', admin: 'off', revision: 'saved-revision' } };
describe('versioned exact human role change contract', () => {
  it('accepts only the current capability and precise allow/ask/off change DTO', () => {
    expect(isHumanGroupRolesView(view, 'group')).toBe(true); expect(isHumanGroupRoleChange(change)).toBe(true); expect(isHumanGroupRoleOutcome(receipt, change)).toBe(true);
    for (const bad of [{ ...change, version: 2 }, { ...change, mode: 'auto' }, { ...change, machine: 'other-host' }, { ...change, agentId: '' }, { ...change, agentId: 'agent\u0000' }, { ...change, agentId: 'agent\u007f' }, { ...change, revision: 'unchecked' }]) expect(isHumanGroupRoleChange(bad)).toBe(false);
    expect(isHumanGroupRolesView({ ...view, capability: 'legacy' }, 'group')).toBe(false);
    expect(isHumanGroupRolesView(view, 'another-group')).toBe(false);
  });
  it.each(['groupProjectId', 'agentId', 'role', 'mode', 'revision'] as const)('rejects an outcome for a different %s', key => {
    expect(isHumanGroupRoleOutcome({ ...receipt, change: { ...change, [key]: key === 'role' ? 'admin' : key === 'mode' ? 'off' : key === 'revision' ? 'c'.repeat(64) : 'other' } }, change)).toBe(false);
  });
  it('does not infer success from a POST acknowledgement or state without an observed mode', async () => {
    const get = vi.fn(async () => ({ ...receipt, observed: undefined })), read = vi.fn(async () => view), post = vi.fn(async () => ({ version: 1, operation: change.operation, state: 'submitted' }));
    await expect(finishHumanGroupRoleChange(change, post, get, read)).rejects.toThrow('invalid_outcome');
    expect(get).toHaveBeenCalledOnce(); expect(post).toHaveBeenCalledOnce(); expect(read).not.toHaveBeenCalled();
  });
  it('recovers a lost POST reply with one original GET, then reads the current roles', async () => {
    const post = vi.fn(async () => { throw new Error('lost response'); }), get = vi.fn(async () => receipt), read = vi.fn(async () => view);
    expect(await finishHumanGroupRoleChange(change, post, get, read)).toEqual(view);
    expect(post).toHaveBeenCalledOnce(); expect(get).toHaveBeenCalledOnce(); expect(read).toHaveBeenCalledOnce();
  });
  it.each([false, null])('never retries when the host reports applied=%s', async applied => {
    const post = vi.fn(async () => ({})), read = vi.fn(async () => view);
    await expect(finishHumanGroupRoleChange(change, post, async () => ({ ...receipt, applied, error: 'group_roles_outcome_unknown' }), read)).rejects.toThrow('outcome_unknown');
    expect(post).toHaveBeenCalledOnce(); expect(read).not.toHaveBeenCalled();
  });
});
