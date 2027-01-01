import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fx = vi.hoisted(() => ({ dir: '', generation: 0, pending: false, join: vi.fn(async (_id: string) => {}), release: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => fx.dir, isPackaged: false } }));
vi.mock('./agent-transition', async original => ({ ...await original<typeof import('./agent-transition')>(), AgentResumeError: class extends Error {}, AgentTransitionError: class extends Error {} }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'aa' }) }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => true }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('./project-store', () => ({
  list: async () => [{ id: 'project', name: 'Project', path: path.join(fx.dir, 'project') }],
  projectRegistryMutationState: () => ({ generation: fx.generation, pending: fx.pending }),
}));
vi.mock('./group-project-membership', () => ({ beginAutoJoin: fx.join, releaseMembershipBindings: fx.release, releaseCreationMembershipBindings: fx.release, setCopyToolsHold: vi.fn() }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => [] } }));
vi.mock('./annex-event-bus', async original => ({ ...await original<typeof import('./annex-event-bus')>(), emitGroupProjectChanged: vi.fn() }));
vi.mock('../telemetry/persist', () => ({ persist: { timed: async (_kind: string, run: () => Promise<unknown>) => run() } }));
import { runMobileGroupCreate } from './mobile-group-create';
import { withSettingsSurface } from './settings-audit';
import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting, flushAllBulletinBoards } from './group-project-bulletin';
import { withoutGroupWriteScope } from './group-project-write-authority';
const input = { name: 'Human group', scope: { level: 'project' as const, projectId: 'project', reach: 'local' as const } };
const human = <T>(work: () => T) => withSettingsSurface('mobile', 'paired-phone', work);
beforeEach(() => {
  fx.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-group-create-'));
  fx.generation = 0; fx.pending = false; fx.join.mockReset(); fx.join.mockResolvedValue(undefined); fx.release.mockReset();
  groupProjectRegistry._resetForTesting(); groupProjectHost._resetForTesting(); _resetAllBoardsForTesting();
});
afterEach(() => {
  vi.restoreAllMocks(); groupProjectRegistry._resetForTesting(); groupProjectHost._resetForTesting(); _resetAllBoardsForTesting();
  removeTestTempDirSync(fx.dir);
});
describe('human paired-desktop group creation native boundary', () => {
  it.each(['app', 'project'] as const)('uses local managed creation for registered %s scope, with no extra Ask', async level => {
    const create = { ...input, scope: level === 'app' ? { level, reach: 'local' as const } : input.scope };
    const result = await human(() => runMobileGroupCreate(create, () => {}));
    expect(result).toMatchObject({ version: 1, name: input.name, scope: create.scope });
    expect(result.groupProjectId).toMatch(/^gp_/);
    expect(fx.join).toHaveBeenCalledExactlyOnceWith(result.groupProjectId);
    expect(await groupProjectHost.get(result.groupProjectId)).toMatchObject({ scope: create.scope, host: { machine: 'aa' } });
    const disk = JSON.parse(fs.readFileSync(path.join(fx.dir, '.clubhouse-dev/group-projects/registry.json'), 'utf8'));
    expect(disk).toEqual([expect.objectContaining({ id: result.groupProjectId, name: input.name, scope: create.scope })]);
  });
  it('keeps the record private until managed initialization and native publication complete', async () => {
    fx.join.mockImplementationOnce(async id => {
      expect(await groupProjectHost.get(id)).not.toBeNull();
      await withoutGroupWriteScope(async () => {
        expect(await groupProjectRegistry.get(id)).toBeNull(); expect(await groupProjectRegistry.list()).toEqual([]);
        await groupProjectRegistry.flush();
        expect(fs.existsSync(path.join(fx.dir, '.clubhouse-dev/group-projects/registry.json'))).toBe(false);
      });
    });
    const result = await human(() => runMobileGroupCreate(input, () => {}));
    expect((await groupProjectRegistry.list()).map(p => p.id)).toEqual([result.groupProjectId]);
  });
  it('durably publishes both concurrent creates before reporting either as successful', async () => {
    const publish = groupProjectRegistry.publishCreation.bind(groupProjectRegistry);
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const publication = vi.spyOn(groupProjectRegistry, 'publishCreation').mockImplementation(async id => {
      await ready;
      return publish(id);
    });
    const creates = [input.name, 'Another human group'].map(name => human(() => runMobileGroupCreate({ ...input, name }, () => {})));
    try {
      await vi.waitFor(() => expect(publication).toHaveBeenCalledTimes(2), { timeout: 10_000 });
      release();
      const results = await Promise.all(creates);
      const ids = results.map(result => result.groupProjectId).sort();
      expect(new Set(ids).size).toBe(2);
      expect((await groupProjectRegistry.list()).map(project => project.id).sort()).toEqual(ids);
      const readIds = () => JSON.parse(fs.readFileSync(path.join(fx.dir, '.clubhouse-dev/group-projects/registry.json'), 'utf8'))
        .map((project: { id: string }) => project.id).sort();
      expect(readIds()).toEqual(ids);
      await groupProjectRegistry.flush();
      expect(readIds()).toEqual(ids);
      groupProjectRegistry._resetForTesting();
      expect((await groupProjectRegistry.list()).map(project => project.id).sort()).toEqual(ids);
    } finally {
      release();
      await Promise.allSettled(creates);
    }
  }, 30_000); // two concurrent creates with durable registry writes; the publication wait alone allows 10s
  it.each(['mcp', 'dispatcher', 'system', 'ui'] as const)('refuses %s without a paired human authority', async surface => {
    await expect(withSettingsSurface(surface, surface === 'ui' ? undefined : 'agent', () => runMobileGroupCreate(input, () => {}))).rejects.toThrow('human_required');
    expect(await groupProjectRegistry.list()).toEqual([]); expect(fx.join).not.toHaveBeenCalled();
  });
  it('refuses paths, other hosts, unregistered projects and pending registration before native effects', async () => {
    for (const raw of [{ ...input, host: 'other' }, { ...input, scope: { ...input.scope, path: '/private' } }, { ...input, scope: { ...input.scope, projectId: 'missing' } }]) {
      await expect(human(() => runMobileGroupCreate(raw, () => {}))).rejects.toThrow();
    }
    fx.pending = true; await expect(human(() => runMobileGroupCreate(input, () => {}))).rejects.toThrow('stale');
    expect(await groupProjectRegistry.list()).toEqual([]); expect(fx.join).not.toHaveBeenCalled();
  });
  it('refuses a changed registry snapshot while preserving an unrelated pending local edit', async () => {
    const other = await groupProjectHost.create('Other'); await groupProjectRegistry.flush();
    const originalOpen = fs.promises.open; let changed = false;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (!changed && String(args[0]).includes('.registry.json.tmp-')) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
          await sync(); changed = true;
          await withoutGroupWriteScope(() => groupProjectRegistry.update(other.id, { name: 'Keep this edit' }));
        });
      }
      return handle;
    });
    await expect(human(() => runMobileGroupCreate(input, () => {}))).rejects.toThrow('outcome_unknown');
    await groupProjectRegistry.flush();
    const disk = JSON.parse(fs.readFileSync(path.join(fx.dir, '.clubhouse-dev/group-projects/registry.json'), 'utf8'));
    expect(disk).toEqual([expect.objectContaining({ id: other.id, name: 'Keep this edit' })]);
    expect((await groupProjectRegistry.list()).map(p => p.id)).toEqual([other.id]);
  });
  it('keeps original authority while registry publication waits behind a native commit', async () => {
    const other = await groupProjectHost.create('Keep');
    // create() leaves the registry dirty behind a 500 ms debounce timer that can write it
    // before the hold below exists, leaving the held flush with nothing to write. Drain it
    // first, then dirty the registry and start the held flush in the same turn (the update
    // only awaits already-loaded state), so no timer can run between them.
    await groupProjectRegistry.flush();
    const originalRename = fs.promises.rename;
    let release!: () => void, live = true;
    const held = new Promise<void>(resolve => { release = resolve; });
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (...args) => {
      if (path.basename(String(args[1])) === 'registry.json') await held;
      return originalRename(...args);
    });
    const publish = vi.spyOn(groupProjectRegistry, 'publishCreation');
    await groupProjectRegistry.update(other.id, { description: 'held by a native commit' });
    const blocker = groupProjectRegistry.flush();
    let create: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(rename.mock.calls.some(([, to]) => path.basename(String(to)) === 'registry.json')).toBe(true), { timeout: 10_000 });
      create = human(() => runMobileGroupCreate(input, () => { if (!live) throw new Error('revoked'); }));
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce(), { timeout: 10_000 });
      const rejected = expect(create).rejects.toThrow('outcome_unknown'); live = false; release();
      await blocker; await rejected;
      expect((await groupProjectRegistry.list()).map(p => p.id)).toEqual([other.id]);
      const disk = JSON.parse(fs.readFileSync(path.join(fx.dir, '.clubhouse-dev/group-projects/registry.json'), 'utf8'));
      expect(disk.map((p: { id: string }) => p.id)).toEqual([other.id]);
    } finally { release(); await blocker; await create?.catch(() => {}); }
  }, 30_000); // a held registry rename with two 10s waits before the native commit is released
  it.each(['authority', 'registration'] as const)('rechecks original %s after native temp fsync, before final registry rename', async kind => {
    let live = true, injected = false;
    const originalOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes('.registry.json.tmp-')) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
          await sync(); injected = true; if (kind === 'authority') live = false; else fx.generation++;
        });
      }
      return handle;
    });
    const renamed = vi.spyOn(fs.promises, 'rename');
    await expect(human(() => runMobileGroupCreate(input, () => { if (!live) throw new Error('revoked'); }))).rejects.toThrow('outcome_unknown');
    expect(injected).toBe(true); expect(renamed.mock.calls.some(([, to]) => path.basename(String(to)) === 'registry.json')).toBe(false);
    expect(await groupProjectRegistry.list()).toEqual([]);
    await groupProjectRegistry.flush(); await flushAllBulletinBoards();
    expect(fs.existsSync(path.join(fx.dir, '.clubhouse-dev/group-projects/registry.json'))).toBe(false);
  });
});
