import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const fixture = vi.hoisted(() => ({ home: '', bindings: [] as Array<{ agentId: string; agentName: string; targetId: string; targetKind: string }> }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fixture.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('./annex-identity', () => ({ getIdentity: () => null }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => []), peekProjectsChecked: vi.fn(async () => ({ readable: true, projects: [] })) }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => fixture.bindings } }));
vi.mock('../telemetry/persist', () => ({ persist: { timed: async (_kind: string, operation: () => Promise<unknown>) => operation() } }));
vi.mock('./actions', async () => {
  const store = await import('./actions/actions-store');
  return { groupProjectActions: store.storedGroupProjectActions, purgeGroupProjectActions: store.purgeStoredGroupProjectActions };
});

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
  groupProjectRegistry._resetForTesting(); _resetAllBoardsForTesting(); groupProjectHost._resetForTesting();
  await removeTestTempDir(fixture.home);
});

it.each(['local', 'reviewed'])('%s deletion removes only the local cascade stores, bindings and canvas references', async mode => {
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
  const service = createLocalGroupProjectDeleteService(release);
  const preview = await service.preview(project.id, 1);
  expect(preview.canvases).toEqual(['Home / One', 'Home / Two']);
  expect(preview.members).toEqual(['Ada (ada)']);
  expect(preview.exclusions).toEqual(['other-agent']);
  expect(preview.actions).toEqual(['Delete action (Delete action)']);
  expect(preview.messages).toBeGreaterThanOrEqual(1);
  if (mode === 'local') await service.confirm(project.id, 1, preview.token);
  else {
    const { token: _token, ...expected } = preview;
    await service.executeReviewed(project.id, expected, { check() {}, started() {}, completed() {} });
  }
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
}, 20_000); // runs the real local delete cascade over tempdir stores (board, membership, Actions, canvases, guidance), each saved durably

it.each(['{ malformed', JSON.stringify({ version: 99, entries: [] })])('rejects impact before tombstoning when guidance is unreadable or newer', async (guidance) => {
  const project = await groupProjectHost.create('Keep on failure');
  await fs.writeFile(path.join(fixture.home, 'connection-instructions.json'), guidance);
  const service = createLocalGroupProjectDeleteService(vi.fn());
  await expect(service.preview(project.id, 1)).rejects.toThrow(/guidance/i);
  expect(await groupProjectHost.get(project.id)).not.toBeNull();
  expect(await groupProjectHost.listPendingDeletes()).toEqual([]);
});
