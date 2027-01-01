import * as syncFs from 'fs';
import { writeMembershipFile } from './group-project-membership-file';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const fixture = vi.hoisted(() => ({ home: '', bindings: [] as Array<{ agentId: string; agentName: string; targetId: string; targetKind: string }> }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fixture.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('./project-links-store', () => ({ projectLinksStore: () => links }));
const links = { records: () => [], view: () => ({ revision: 1 }) };
vi.mock('./annex-settings', () => ({ networkEnabled: () => true }));
vi.mock('./group-project-management', () => ({ groupProjectDeletion: { executeReviewed: vi.fn() } }));
vi.mock('./canvas-flush', () => ({ flushOpenCanvases: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'aa' }) }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => []), peekProjectsChecked: vi.fn(async () => ({ readable: true, projects: [] })), onProjectsChanged: () => () => {} }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => fixture.bindings } }));
vi.mock('../telemetry/persist', () => ({ persist: { timed: async (_kind: string, operation: () => Promise<unknown>) => operation() } }));
vi.mock('./actions', async () => {
  const store = await import('./actions/actions-store');
  return { groupProjectActions: store.storedGroupProjectActions, purgeGroupProjectActions: store.purgeStoredGroupProjectActions };
});

import { withoutGroupWriteScope } from './group-project-write-authority';
import { createAnnexGroupDelete } from './annex-group-delete-host';
import { GROUP_DELETE_STAGES } from '../../shared/remote-group-delete';
const owner = JSON.stringify(['asker', 'pin', 'controller', 'original-pair', 1]);
const engines: ReturnType<typeof createAnnexGroupDelete>[] = [];
function engine(release: (id: string) => void) {
  const service = createLocalGroupProjectDeleteService(release);
  const e = createAnnexGroupDelete({ allowed: async () => true, execute: service.executeReviewed, flush: async () => ({ complete: true }) });
  engines.push(e); return e;
}
async function review(e: ReturnType<typeof engine>, id: string) {
  const target = { groupProjectId: id };
  const view = await e.read(target, owner, 'asker', () => {});
  return (await e.operations.admit(owner, { target, revision: view.data.revision }, () => {})).data;
}
import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting } from './group-project-bulletin';
import { groupProjectHost } from './group-project-host';
import { createLocalGroupProjectDeleteService } from './group-project-delete-service';
import { globalCanvasKvDir } from './canvas-store-reader';
import { resetAllSettingsStoresForTests } from './settings-store';

beforeEach(async () => {
  fixture.home = await fs.mkdtemp(path.join(os.tmpdir(), 'group-project-stores-'));
  fixture.bindings = [];
  resetAllSettingsStoresForTests();
  groupProjectRegistry._resetForTesting(); _resetAllBoardsForTesting(); groupProjectHost._resetForTesting();
});
afterEach(async () => {
  for (const e of engines) e.operations.close(); engines.length = 0;
  groupProjectRegistry._resetForTesting(); _resetAllBoardsForTesting(); groupProjectHost._resetForTesting();
  // Retried: on Windows a store's folder can still be held open briefly after the run (ENOTEMPTY, #4086).
  await fs.rm(fixture.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it('remote execution removes exactly the local cascade stores while preserving unrelated data', async () => {
  const project = await groupProjectHost.create('Delete me');
  const other = await groupProjectHost.create('Keep me');
  const action = (id: string, groupProjectId: string) => ({ id, name: id, owner: { kind: 'group_project', groupProjectId }, enabled: true, trigger: { kind: 'once', at: Date.now() + 60_000 }, steps: [{ kind: 'group_post', topic: 'general', text: 'Ready' }], overlap: 'skip', createdAt: 1, updatedAt: 1 });
  await fs.writeFile(path.join(fixture.home, 'actions.json'), JSON.stringify({ version: 1, actions: [action('Delete action', project.id), action('Keep action', other.id)], state: { nextAt: {}, waits: [] } }));
  await groupProjectHost.post(project.id, 'Ada', 'plans', 'A board message');
  await groupProjectHost.updateMembership(project.id, (m) => { m.excluded.push({ address: 'other-agent', excludedAt: new Date().toISOString() }); });
  fixture.bindings = [{ agentId: 'ada', agentName: 'Ada', targetId: project.id, targetKind: 'group-project' }];
  const card = (id: string, target: string) => ({ id, type: 'plugin', pluginWidgetType: 'plugin:group-project:group-project', metadata: { groupProjectId: target } });
  const canvases = [{ id: 'one', name: 'One', views: [card('a', project.id), card('keep', other.id)] }, { id: 'two', name: 'Two', views: [card('b', project.id)] }];
  const wires = [{ agentId: 'ada', targetId: project.id, targetKind: 'group-project', label: 'Ada' }];
  const dir = globalCanvasKvDir();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'canvas-instances.json'), JSON.stringify(canvases));
  await fs.writeFile(path.join(dir, 'canvas-wires.json'), JSON.stringify(wires));
  await fs.writeFile(path.join(dir, 'canvas-instances-recovery-123.json'), JSON.stringify([null, ...canvases]));
  await fs.writeFile(path.join(dir, 'canvas-instances-recovery-456.json'), '{ malformed');
  const guidanceFile = path.join(fixture.home, 'connection-instructions.json');
  const guidance = (key: string) => ({ key, instructions: { '*': 'Keep this guidance' }, revision: 'r', sourceRevision: 's' });
  await fs.writeFile(guidanceFile, JSON.stringify({ version: 1, entries: [
    guidance(`group-project:/ada>/${project.id}`), guidance(`group-project:/ada>/${other.id}`),
  ] }));
  const release = vi.fn((id: string) => { fixture.bindings = fixture.bindings.filter((b) => b.targetId !== id); });
  const e = engine(release), admission = await review(e, project.id);
  expect(admission.summary.impact).toMatchObject({ members: ['Ada (ada)'], canvases: ['Home / One', 'Home / Two'], actions: ['Delete action (Delete action)'] });
  const result = await e.operations.submit(owner, { operation: admission.operation, admission: admission.admission }, () => {});
  expect(result.applied).toBe(true);
  expect(result.result?.members).toEqual([{ address: 'ada', binding: 'observed_unbound' }]);
  const storedActions = JSON.parse(await fs.readFile(path.join(fixture.home, 'actions.json'), 'utf8'));
  expect(storedActions.actions.map((entry: { id: string }) => entry.id)).toEqual(['Keep action']);
  for (const file of ['canvas-instances.json', 'canvas-instances.json.bak', 'canvas-wires.json', 'canvas-wires.json.bak']) {
    const contents = await fs.readFile(path.join(dir, file), 'utf8');
    expect(contents).not.toContain(project.id);
    if (file.startsWith('canvas-instances')) expect(contents).toContain(other.id);
  }
  expect(fixture.bindings).toEqual([]);
  const recovery = await fs.readFile(path.join(dir, 'canvas-instances-recovery-123.json'), 'utf8');
  expect(recovery).not.toContain(project.id);
  expect(recovery).toContain(other.id);
  const savedGuidance = await fs.readFile(guidanceFile, 'utf8');
  expect(savedGuidance).not.toContain(project.id);
  expect(savedGuidance).toContain(other.id);
  expect(await groupProjectHost.get(project.id)).toBeNull();
  expect(await groupProjectHost.get(other.id)).not.toBeNull();
  await expect(fs.stat(path.join(fixture.home, '.clubhouse-dev', 'group-projects', project.id))).rejects.toMatchObject({ code: 'ENOENT' });
// The whole real cascade (board, membership, Actions, canvases, guidance), each store saved durably:
// past the 15s default on hosted Windows (#4086).
}, 60_000); // runs the real delete cascade over tempdir stores (board, membership, Actions, canvases, guidance), each saved durably; slow on hosted Windows (#4086)


it('a real membership change after review deletes zero stores, bindings or board data', async () => {
  const project = await groupProjectHost.create('Keep me');
  await groupProjectHost.post(project.id, 'Ada', 'general', 'Keep this message');
  fixture.bindings = [{ agentId: 'ada', agentName: 'Ada', targetId: project.id, targetKind: 'group-project' }];
  const release = vi.fn(), e = engine(release), admission = await review(e, project.id);
  await groupProjectHost.updateMembership(project.id, m => { m.excluded.push({ address: 'new-exclusion', excludedAt: 'now' }); });
  const result = await e.operations.submit(owner, { operation: admission.operation, admission: admission.admission }, () => {});
  expect(result.applied).toBe(false); expect(release).not.toHaveBeenCalled();
  expect(await groupProjectHost.listPendingDeletes()).toEqual([]);
  expect(await groupProjectHost.get(project.id)).not.toBeNull();
  expect((await groupProjectHost.readTopic(project.id, 'general')).some(m => m.body === 'Keep this message')).toBe(true);
  expect(fixture.bindings).toHaveLength(1);
});
it('partial native release reports the first member removed and the second unknown, without replay', async () => {
  const project = await groupProjectHost.create('Partial');
  fixture.bindings = ['ada', 'bob'].map(agentId => ({ agentId, agentName: agentId, targetId: project.id, targetKind: 'group-project' }));
  const release = vi.fn(() => { fixture.bindings = fixture.bindings.filter(b => b.agentId !== 'ada'); throw new Error('bob release failed'); });
  const e = engine(release), admission = await review(e, project.id), commit = { operation: admission.operation, admission: admission.admission };
  const result = await e.operations.submit(owner, commit, () => {});
  expect(result.applied).toBeNull();
  expect(result.result?.members).toEqual([{ address: 'ada', binding: 'observed_unbound' }, { address: 'bob', binding: 'unresolved' }]);
  expect(result.result?.stages.map(s => s.stage)).toEqual([...GROUP_DELETE_STAGES]);
  expect(result.result?.stages.find(s => s.stage === 'bindings')?.state).toBe('unresolved');
  await e.operations.submit(owner, commit, () => {}); e.operations.status(owner, admission.operation, () => {});
  expect(release).toHaveBeenCalledTimes(1);
});
it.each(['record', 'authority'])('a late %s change during native tombstone preparation causes zero effects', async kind => {
  const project = await groupProjectHost.create('Keep late');
  fixture.bindings = [{ agentId: 'ada', agentName: 'Ada', targetId: project.id, targetKind: 'group-project' }];
  const release = vi.fn(), e = engine(release), admission = await review(e, project.id);
  const original = groupProjectHost.beginDelete.bind(groupProjectHost);
  let current = true;
  const spy = vi.spyOn(groupProjectHost, 'beginDelete').mockImplementationOnce(async (...args) => {
    if (kind === 'record') await withoutGroupWriteScope(() => groupProjectRegistry.update(project.id, { description: 'changed during native preparation' }));
    else current = false;
    return original(...args);
  });
  const fence = () => { if (!current) throw new Error('retired original request'); };
  try { await e.operations.submit(owner, { operation: admission.operation, admission: admission.admission }, fence); }
  catch { /* The retired request cannot publish; the same owner's new GET can inspect its receipt. */ }
  spy.mockRestore();
  expect(e.operations.status(owner, admission.operation, () => {}).applied).toBe(false);
  expect(release).not.toHaveBeenCalled(); expect(await groupProjectHost.listPendingDeletes()).toEqual([]);
  expect(await groupProjectHost.get(project.id)).not.toBeNull(); expect(fixture.bindings).toHaveLength(1);
});

it.each(['membership', 'group authority', 'binding'])('a %s change during the tombstone temp write is rechecked before rename', async kind => {
  const project = await groupProjectHost.create('Keep until final rename');
  await groupProjectHost.post(project.id, 'Ada', 'general', 'Keep the board');
  fixture.bindings = [{ agentId: 'ada', agentName: 'Ada', targetId: project.id, targetKind: 'group-project' }];
  const release = vi.fn(), e = engine(release), admission = await review(e, project.id);
  const tombstone = path.join(fixture.home, '.clubhouse-dev', 'group-projects', 'tombstones.json');
  const originalOpen = syncFs.promises.open.bind(syncFs.promises);
  const rename = vi.spyOn(syncFs.promises, 'rename');
  let injected = false;
  const open = vi.spyOn(syncFs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await originalOpen(...args);
    if (String(args[0]).startsWith(path.join(path.dirname(tombstone), '.tombstones.json.tmp-'))) {
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async (...writeArgs) => {
        await write(...writeArgs);
        injected = true;
        await withoutGroupWriteScope(async () => {
          if (kind === 'membership') {
            const membership = await groupProjectHost.getMembership(project.id);
            membership.explicit.push({ address: 'new-member', kind: 'durable', addedAt: 'during temp write' });
            await writeMembershipFile(project.id, membership);
          } else if (kind === 'group authority') {
            await groupProjectRegistry.setScope(project.id, { ...project.scope!, reach: 'network' });
          } else {
            fixture.bindings.push({ agentId: 'new-member', agentName: 'Unreviewed member', targetId: project.id, targetKind: 'group-project' });
          }
        });
      });
    }
    return handle;
  });
  try {
    const result = await e.operations.submit(owner, { operation: admission.operation, admission: admission.admission }, () => {});
    expect(injected).toBe(true);
    // The generic writer records attempted IO conservatively; no success or rollback is invented.
    expect(result.applied).toBeNull(); expect(result.error).toBe('group_delete_outcome_unknown');
    expect(rename.mock.calls.some(([, to]) => String(to) === tombstone)).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(await groupProjectHost.listPendingDeletes()).toEqual([]);
    expect(await groupProjectHost.get(project.id)).not.toBeNull();
    expect((await groupProjectHost.readTopic(project.id, 'general')).some(m => m.body === 'Keep the board')).toBe(true);
    expect((await fs.readdir(path.dirname(tombstone))).some(name => name.startsWith('.tombstones.json.tmp-'))).toBe(false);
    expect(fixture.bindings.map(b => b.agentId)).toEqual(kind === 'binding' ? ['ada', 'new-member'] : ['ada']);
  } finally { open.mockRestore(); rename.mockRestore(); }
});
