import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as path from 'path';
const fixture = vi.hoisted(() => ({ home: '', fingerprint: 'aa', network: true, links: 0, returnerProject: '/a', projectChanged: () => {},
  members: [{ address: 'leaver', name: 'Leaver', projectId: 'b' }, { address: 'second', name: 'Second', projectId: 'b' }] }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fixture.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('./annex-identity', () => ({ getIdentity: () => fixture.fingerprint ? { fingerprint: fixture.fingerprint } : null }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => fixture.network }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => [{ id: 'a', name: 'Host A', path: '/a' }, { id: 'b', name: 'Host B', path: '/b' }]),
  onProjectsChanged: (callback: () => void) => { fixture.projectChanged = callback; return () => {}; } }));
const links = vi.hoisted(() => ({ records: () => [], view: () => ({ revision: fixture.links }) }));
vi.mock('./project-links-store', () => ({ projectLinksStore: () => links }));
vi.mock('./agent-config', () => ({ listDurable: vi.fn(async (dir: string) => dir === '/a' ? [{ id: 'returner', name: 'Returning' }] : []),
  peekDurableConfigsChecked: vi.fn(async (dir: string) => ({ agents: dir === fixture.returnerProject ? [{ id: 'returner', name: 'Returning' }] : [], readable: true })) }));
import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting } from './group-project-bulletin';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { currentGroupWriteScope } from './group-project-write-authority';
import { createAnnexGroupScopeApply } from './annex-group-scope-apply-host';
import { HostOperationError } from './annex-host-operations';
import type { GroupScopeApplyAdmission } from '../../shared/remote-group-scope-apply';
import type { GroupProjectScope } from '../../shared/group-project-types';
const OWNER = JSON.stringify(['asker', 'pin', 'controller', 'original-pair', 1]);
const live = () => {};
const narrow: GroupProjectScope = { level: 'project', projectId: 'a', reach: 'local' };
let engines: ReturnType<typeof createAnnexGroupScopeApply>[] = [];
function engine() { const e = createAnnexGroupScopeApply({ allowed: async () => true }); engines.push(e); return e; }
async function reset() {
  await groupProjectRegistry.flush(); await groupProjectHost.flushBoards();
  groupProjectRegistry._resetForTesting(); groupProjectHost._resetForTesting(); _resetAllBoardsForTesting(); bindingManager._resetForTesting();
}
beforeEach(async () => {
  await fsp.mkdir(path.join(process.cwd(), 'node_modules/.cache'), { recursive: true });
  fixture.home = await fsp.mkdtemp(path.join(process.cwd(), 'node_modules/.cache/scope-apply-'));
  fixture.fingerprint = 'aa'; fixture.network = true; fixture.links = 0; fixture.returnerProject = '/a';
  fixture.members = [{ address: 'leaver', name: 'Leaver', projectId: 'b' }, { address: 'second', name: 'Second', projectId: 'b' }];
  await reset();
});
afterEach(async () => {
  vi.restoreAllMocks(); for (const e of engines) e.operations.close(); engines = [];
  await reset(); await removeTestTempDir(fixture.home);
});
async function seeded(unpinned = false) {
  if (unpinned) fixture.fingerprint = '';
  const p = await groupProjectHost.create('Scope', { scope: { level: 'app', reach: unpinned ? 'local' : 'network' } });
  fixture.fingerprint = 'aa';
  groupProjectHost.setMemberResolver(async (_p, membership) => fixture.members.filter(m => !membership.excluded.some(e => e.address === m.address)));
  await groupProjectHost.updateMembership(p.id, draft => { draft.excluded = [{ address: 'returner', excludedAt: 'original', reason: 'scope' }]; });
  for (const member of fixture.members) bindingManager.bind(member.address, { targetKind: 'group-project', targetId: p.id, label: 'Scope' });
  await groupProjectRegistry.flush();
  return { p, target: { groupProjectId: p.id } };
}
async function reviewed(e: ReturnType<typeof engine>, target: { groupProjectId: string }, scope = narrow) {
  const read = await e.read(target, scope, OWNER, 'asker', live);
  const admission = await e.operations.admit(OWNER, { target, scope, revision: read.data.revision }, live);
  return admission.data as GroupScopeApplyAdmission;
}
async function settle(e: ReturnType<typeof engine>, admission: GroupScopeApplyAdmission, current = live) {
  let work: Promise<void> | undefined;
  try { await e.operations.submit(OWNER, { operation: admission.operation, admission: admission.admission }, current, task => { work = task; }); }
  catch (error) { if (!work) throw error; /* A dead original request cannot publish; its owner can GET status. */ }
  await work;
  return e.operations.status(OWNER, admission.operation, live);
}
describe('human remote scope APPLY (#3999)', () => {
  it('reviews host names and current projects, saves scope/departures and reports actual removals and returning eligibility separately', async () => {
    const { p, target } = await seeded(), e = engine();
    const view = await e.read(target, narrow, OWNER, 'asker', live);
    expect(view.data.projects).toEqual([{ id: 'a', name: 'Host A' }, { id: 'b', name: 'Host B' }]);
    expect(view.data.leaving[0].name).toBe('Leaver (Host B)');
    const a = await reviewed(e, target);
    expect(a.summary.returning).toEqual([{ address: 'returner', name: 'Returning (Host A)', projectId: 'a' }]);
    const result = await settle(e, a);
    expect(result).toMatchObject({ applied: true, result: { members: [
      { address: 'leaver', kind: 'leaving', membership: 'saved', binding: 'observed_unbound' },
      { address: 'second', kind: 'leaving', membership: 'saved', binding: 'observed_unbound' },
      { address: 'returner', kind: 'returning', membership: 'saved', binding: 'not_applicable' },
    ] } });
    expect((await groupProjectHost.getMembership(p.id)).excluded.map(m => m.address)).toEqual(['leaver', 'second']);
    expect(bindingManager.getBindingsForAgent('returner')).toEqual([]);
    expect(JSON.parse(await fsp.readFile(path.join(fixture.home, '.clubhouse-dev/group-projects/registry.json'), 'utf8'))).toBeTruthy();
    await expect(e.operations.submit(OWNER, a, live)).rejects.toThrow('invalid');
    expect(() => e.operations.status('another-owner', a.operation, live)).toThrow('outcome_unknown');
  });
  it.each(['membership', 'record', 'links', 'projects', 'binding', 'returning'] as const)('a %s change after review refuses with zero apply effects', async kind => {
    const { p, target } = await seeded(), e = engine(), a = await reviewed(e, target);
    if (kind === 'membership') await groupProjectHost.updateMembership(p.id, d => { d.autoJoin = !d.autoJoin; });
    if (kind === 'record') await groupProjectRegistry.update(p.id, { description: 'changed' });
    if (kind === 'links') fixture.links++;
    if (kind === 'projects') fixture.projectChanged();
    if (kind === 'binding') bindingManager.unbind('leaver', p.id);
    if (kind === 'returning') fixture.returnerProject = '/b';
    const seq = (await groupProjectHost.get(p.id))?.seq, pin = vi.spyOn(groupProjectRegistry, 'pinHost'), scope = vi.spyOn(groupProjectRegistry, 'setScope');
    const result = await settle(e, a);
    expect(result.applied).toBe(false); expect(pin).not.toHaveBeenCalled(); expect(scope).not.toHaveBeenCalled();
    expect((await groupProjectHost.get(p.id))?.seq).toBe(seq);
  });
  it('rejects a changed draft revision and changed target at review', async () => {
    const { target } = await seeded(), e = engine(), read = await e.read(target, narrow, OWNER, 'asker', live);
    await expect(e.operations.admit(OWNER, { target, scope: { ...narrow, reach: 'network' }, revision: read.data.revision }, live)).rejects.toThrow('stale');
    await expect(e.operations.admit(OWNER, { target: { groupProjectId: 'gp_other' }, scope: narrow, revision: read.data.revision }, live)).rejects.toThrow();
  });
  it.each(['authority', 'record identity'] as const)('retires %s at the registry await before the first pin: zero pin, reservation or scope effects', async kind => {
    const { p, target } = await seeded(true), e = engine(), a = await reviewed(e, target, { ...narrow, reach: 'network' });
    const registry = groupProjectRegistry as unknown as { ensureLoaded(): Promise<void> };
    const original = registry.ensureLoaded.bind(registry);
    const pin = groupProjectRegistry.pinHost.bind(groupProjectRegistry);
    let current = true;
    vi.spyOn(groupProjectRegistry, 'pinHost').mockImplementation(async (...args) => {
      vi.spyOn(registry, 'ensureLoaded').mockImplementationOnce(async () => {
        await original();
        if (kind === 'authority') current = false;
        else groupProjectRegistry._setForTesting(structuredClone(groupProjectRegistry.getSync(p.id)!));
      });
      return pin(...args);
    });
    const seq = (await groupProjectHost.get(p.id))?.seq;
    const result = await settle(e, a, () => { if (!current) throw new HostOperationError('group_scope_apply_authorization_revoked'); });
    expect(result.applied).toBe(false); expect(groupProjectRegistry.getSync(p.id)?.host?.machine).toBeNull();
    expect((await groupProjectHost.get(p.id))?.seq).toBe(seq);
  });
  it('keeps per-member partial evidence when a listener retires authority after the first real removal', async () => {
    const { p, target } = await seeded(), e = engine(), a = await reviewed(e, target);
    let current = true, inherited = false;
    bindingManager.onChange(() => { inherited ||= !!currentGroupWriteScope(p.id); current = false; });
    const result = await settle(e, a, () => { if (!current) throw new HostOperationError('group_scope_apply_authorization_revoked'); });
    expect(inherited).toBe(false);
    expect(result).toMatchObject({ applied: null, error: 'group_scope_apply_outcome_unknown', result: { members: [
      { address: 'leaver', membership: 'saved', binding: 'observed_unbound' },
      { address: 'second', membership: 'saved', binding: 'unresolved' },
      { address: 'returner', membership: 'saved', binding: 'not_applicable' },
    ] } });
    expect(bindingManager.getBindingsForAgent('second')).toHaveLength(1);
    expect(e.operations.status(OWNER, a.operation, live)).toEqual(result);
  });
  it('never treats a void unbind return or the membership write as a removed binding', async () => {
    const { target } = await seeded(), e = engine(), a = await reviewed(e, target);
    vi.spyOn(bindingManager, 'unbind').mockImplementation(() => {});
    const result = await settle(e, a);
    expect(result.applied).toBeNull();
    expect(result.result?.members.filter(m => m.kind === 'leaving').every(m => m.binding === 'unresolved')).toBe(true);
  });
  it('recomputes returning as well as leaving inside native setScope before any pin or reservation', async () => {
    const { p, target } = await seeded(true), e = engine(), a = await reviewed(e, target, { ...narrow, reach: 'network' });
    const apply = groupProjectHost.setScope.bind(groupProjectHost);
    vi.spyOn(groupProjectHost, 'setScope').mockImplementation(async (...args) => { fixture.returnerProject = '/b'; return apply(...args); });
    const seq = (await groupProjectHost.get(p.id))?.seq, pin = vi.spyOn(groupProjectRegistry, 'pinHost');
    expect((await settle(e, a)).applied).toBe(false); expect(pin).not.toHaveBeenCalled();
    expect((await groupProjectHost.get(p.id))?.seq).toBe(seq);
  });
  it('reports no applicable binding separately from an observed removal', async () => {
    const { p, target } = await seeded(); bindingManager.unbind('leaver', p.id);
    const e = engine(), a = await reviewed(e, target), result = await settle(e, a);
    expect(result.result?.members).toEqual([
      { address: 'leaver', kind: 'leaving', membership: 'saved', binding: 'no_applicable_binding' },
      { address: 'second', kind: 'leaving', membership: 'saved', binding: 'observed_unbound' },
      { address: 'returner', kind: 'returning', membership: 'saved', binding: 'not_applicable' },
    ]);
  });
  it('does not remove a replacement binding installed by the first removal listener', async () => {
    const { p, target } = await seeded(), e = engine(), a = await reviewed(e, target);
    let replaced = false;
    bindingManager.onChange(() => {
      if (replaced) return; replaced = true;
      bindingManager.unbind('second', p.id); bindingManager.bind('second', { targetId: p.id, targetKind: 'group-project', label: 'Replacement' });
    });
    const result = await settle(e, a);
    expect(result.applied).toBeNull();
    expect(result.result?.members[0].binding).toBe('observed_unbound'); expect(result.result?.members[1].binding).toBe('unresolved');
    expect(bindingManager.getBindingsForAgent('second')[0].label).toBe('Replacement');
  });
  it('keeps the original submit request alive through native settlement and publishes only its settled receipt', async () => {
    const { target } = await seeded(), e = engine(), a = await reviewed(e, target);
    let release!: () => void;
    const apply = groupProjectHost.setScope.bind(groupProjectHost);
    vi.spyOn(groupProjectHost, 'setScope').mockImplementationOnce(async (...args) => { await new Promise<void>(resolve => { release = resolve; }); return apply(...args); });
    let resolved = false;
    const pending = e.operations.submit(OWNER, { operation: a.operation, admission: a.admission }, live).then(result => { resolved = true; return result; });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(resolved).toBe(false); expect(e.operations.status(OWNER, a.operation, live).state).toBe('pending');
    release(); expect(await pending).toMatchObject({ state: 'settled', applied: true });
  });
  it('refuses before admission when the full per-member outcome would exceed the response bound', async () => {
    const { target } = await seeded(), e = engine();
    fixture.members = Array.from({ length: 490 }, (_, i) => ({ address: `${'a'.repeat(450)}${i}`, name: 'X', projectId: 'b' }));
    const read = await e.read(target, narrow, OWNER, 'asker', live);
    await expect(e.operations.admit(OWNER, { target, scope: narrow, revision: read.data.revision }, live)).rejects.toThrow('too_large');
  });
});
