import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '', generation: 0, members: ['member'], replica: false, beforeResolve: async () => {}, exclusive: async <T>(_id: string, work: () => Promise<T>) => work() }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir, isPackaged: false } }));
vi.mock('./agent-config', () => ({ agentConfigGeneration: () => state.generation }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./clubhouse-mcp/orchestration-gate', () => ({ notifyToolGateChange: vi.fn() }));
vi.mock('./group-project-host', () => ({ groupProjectHost: {
  get: async (id: string) => id === 'group' ? { id, scope: { reach: 'app' }, metadata: {} } : null,
  isReplica: () => state.replica,
  resolveMembers: async () => { await state.beforeResolve(); return state.members.map(address => ({ address })); },
  scopeApplyState: async () => {
    const generation = state.generation, members = JSON.stringify(state.members);
    return { key: JSON.stringify([generation, members]), check() { if (generation !== state.generation || members !== JSON.stringify(state.members)) throw new Error('membership changed'); } };
  },
  exclusive: <T>(id: string, work: () => Promise<T>) => state.exclusive(id, work),
} }));
import { createHumanGroupRoles } from './human-group-roles';
import { roleModeOf } from './group-project-roles';
import { getAgentGrantRevision, updateAgentGrantChanges } from './agent-grants-store';
import * as grantStore from './agent-grants-store';
import { withSettingsSurface } from './settings-audit';
import type { HumanGroupRoleChange } from '../../shared/human-group-roles';
let service: ReturnType<typeof createHumanGroupRoles>;
const human = <T>(work: () => T) => withSettingsSurface('mobile', 'paired-phone', work);
const waitWithDeadline = (signal: Promise<void>, ms: number, label: string): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    signal,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
    }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
};
const change = async (mode: 'allow' | 'ask' | 'off' = 'allow'): Promise<HumanGroupRoleChange> => ({ version: 1, operation: randomUUID(), groupProjectId: 'group', agentId: 'member', role: 'lead', mode, revision: (await service.read('original-pairing', 'group', () => {})).revision });
beforeEach(async () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'human-group-roles-'));
  state.generation = 0; state.members = ['member']; state.replica = false; state.beforeResolve = async () => {};
  state.exclusive = async (_id, work) => work(); service = createHumanGroupRoles();
  await updateAgentGrantChanges('member', () => undefined);
});
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(state.dir); });
describe('one native guarded human role-change service', () => {
  it.each(['ui', 'mobile', 'annex_desktop'] as const)('uses the same exact native writer and GET-only outcome for %s', async surface => {
    const intent = await change();
    const ack = await withSettingsSurface(surface, surface === 'ui' ? undefined : 'paired-human', () => service.submit('original-pairing', intent, () => {}));
    expect(ack).toEqual({ version: 1, operation: intent.operation, state: 'submitted' });
    expect(ack).not.toHaveProperty('applied'); expect(ack).not.toHaveProperty('observed');
    const receipt = service.outcome('original-pairing', 'group', intent.operation, () => {});
    expect(receipt).toMatchObject({ state: 'settled', applied: true, change: intent, observed: { lead: 'allow', admin: 'off' } });
    const disk = JSON.parse(fs.readFileSync(path.join(state.dir, 'agent-grants.json'), 'utf8'));
    expect(disk.agents.member.changes).toContainEqual(expect.objectContaining({ action: 'group_project.lead', mode: 'allow', target: { kind: 'group_project', id: 'group' } }));
    expect((await service.read('original-pairing', 'group', () => {})).holders[0].lead).toBe('allow');
  });
  it.each(['mcp', 'dispatcher', 'system'] as const)('refuses %s even when it knows an exact revision', async surface => {
    const intent = await change();
    await expect(withSettingsSurface(surface, 'agent', () => service.submit('original-pairing', intent, () => {}))).rejects.toThrow('human_required');
    expect(roleModeOf('member', 'group', 'lead')).toBe('off');
  });
  it.each(['membership', 'group', 'grants', 'pairing'] as const)('refuses a stale %s before a role effect', async kind => {
    const intent = await change();
    if (kind === 'membership') state.members = [];
    if (kind === 'group') state.generation++;
    if (kind === 'grants') await updateAgentGrantChanges('member', s => s);
    const owner = kind === 'pairing' ? 'renewed-pairing' : 'original-pairing';
    await human(() => service.submit(owner, intent, () => {}));
    expect(service.outcome(owner, 'group', intent.operation, () => {})).toMatchObject({ applied: false, error: 'group_roles_stale' });
    expect(roleModeOf('member', 'group', 'lead')).toBe('off');
  });
  it('does not join a different role/mode/member or owner under a reused operation id', async () => {
    const intent = await change(); await human(() => service.submit('original-pairing', intent, () => {}));
    for (const drift of [{ role: 'admin' }, { mode: 'ask' }, { agentId: 'other' }]) await expect(human(() => service.submit('original-pairing', { ...intent, ...drift }, () => {}))).rejects.toThrow('operation_conflict');
    await expect(human(() => service.submit('other-pairing', intent, () => {}))).rejects.toThrow('operation_conflict');
    expect(() => service.outcome('other-pairing', 'group', intent.operation, () => {})).toThrow('outcome_unknown');
    expect(() => service.outcome('original-pairing', 'other-group', intent.operation, () => {})).toThrow('outcome_unknown');
  });
  it('replays a lost acknowledgement once and never reapplies during outcome reads', async () => {
    const intent = await change();
    await human(() => Promise.all([service.submit('original-pairing', intent, () => {}), service.submit('original-pairing', intent, () => {})]));
    const revision = getAgentGrantRevision('member');
    for (let i = 0; i < 3; i++) expect(service.outcome('original-pairing', 'group', intent.operation, () => {}).applied).toBe(true);
    await human(() => service.submit('original-pairing', intent, () => {}));
    expect(getAgentGrantRevision('member')).toBe(revision);
  });
  it('keeps the native non-member rule, while taking a departed member’s role away is allowed', async () => {
    const intent = await change(); state.members = [];
    const fresh = { ...intent, revision: (await service.read('original-pairing', 'group', () => {})).revision };
    await human(() => service.submit('original-pairing', fresh, () => {}));
    expect(service.outcome('original-pairing', 'group', fresh.operation, () => {})).toMatchObject({ applied: false, error: 'group_roles_not_member' });
    const off = { ...fresh, operation: randomUUID(), mode: 'off' as const };
    await human(() => service.submit('original-pairing', off, () => {}));
    expect(service.outcome('original-pairing', 'group', off.operation, () => {}).applied).toBe(true);
  });
  it('refuses replica groups instead of forwarding a phone’s change to another host', async () => {
    state.replica = true; await expect(service.read('original-pairing', 'group', () => {})).rejects.toThrow('target_unavailable');
  });
  it.each(['authority', 'membership'] as const)('rechecks %s when a role update reaches the native commit queue', async kind => {
    const intent = await change(); let live = true, release!: () => void, markRenamed!: () => void;
    const rename = fs.promises.rename;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const atRename = new Promise<void>(resolve => { markRenamed = resolve; });
    let first = true;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (...args) => {
      if (first) { first = false; markRenamed(); await hold; }
      return rename(...args);
    });
    const blocker = updateAgentGrantChanges('unrelated', () => undefined);
    let work: Promise<unknown> | undefined;
    let restoreQueued: (() => void) | undefined;
    try {
      await waitWithDeadline(atRename, 10_000, 'unrelated grant commit to reach rename');
      let markQueued!: () => void;
      const atQueue = new Promise<void>(resolve => { markQueued = resolve; });
      const originalUpdate = grantStore.updateAgentGrantChanges;
      const queued = vi.spyOn(grantStore, 'updateAgentGrantChanges').mockImplementation((...args) => {
        markQueued();
        return originalUpdate(...args);
      });
      restoreQueued = () => queued.mockRestore();
      work = human(() => service.submit('original-pairing', intent, () => { if (!live) throw new Error('revoked'); }));
      // The native update has queued behind the unrelated file commit.
      await waitWithDeadline(atQueue, 10_000, 'role update to reach native commit queue');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(queued).toHaveBeenCalledTimes(1);
      if (kind === 'authority') live = false; else state.members = [];
      const finished = kind === 'authority' ? expect(work).rejects.toThrow('revoked') : work;
      release(); await blocker; await finished;
      expect(spy).toHaveBeenCalledTimes(1);
      expect(roleModeOf('member', 'group', 'lead')).toBe('off');
      const disk = JSON.parse(fs.readFileSync(path.join(state.dir, 'agent-grants.json'), 'utf8'));
      expect(disk.agents.member).toBeUndefined();
    } finally { release(); await blocker; await work?.catch(() => {}); restoreQueued?.(); spy.mockRestore(); }
  });
  it.each(['authority', 'membership'] as const)('rechecks %s at the native pre-rename boundary after fsync', async kind => {
    const intent = await change(); let live = true;
    const original = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await original(...args), sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
        await sync();
        if (kind === 'authority') live = false;
        if (kind === 'membership') state.members = [];
      });
      return handle;
    });
    const rename = vi.spyOn(fs.promises, 'rename');
    const current = () => { if (!live) throw new Error('revoked'); };
    try {
      const work = human(() => service.submit('original-pairing', intent, current));
      if (kind === 'authority') await expect(work).rejects.toThrow('revoked'); else await work;
      expect(rename).not.toHaveBeenCalled();
      expect(roleModeOf('member', 'group', 'lead')).toBe('off');
      const disk = JSON.parse(fs.readFileSync(path.join(state.dir, 'agent-grants.json'), 'utf8'));
      expect(disk.agents.member).toBeUndefined();
    } finally { spy.mockRestore(); rename.mockRestore(); }
  });
});
