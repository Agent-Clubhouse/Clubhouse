import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
const fx = vi.hoisted(() => {
  const fs = require('node:fs'); const path = require('node:path');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'remote-projects-')));
  return { imports: [] as import('../../shared/project-import').ImportStatus[], cancels: [] as string[][], root, base: path.join(root, 'home'), mode: 'ask', shown: true, running: new Map() };
});
vi.mock('./base-dir', () => ({ getBaseDirPath: () => fx.base }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./badge-settings', () => ({ getSettings: () => ({}), saveSettings: vi.fn() }));
vi.mock('./sound-service', () => ({ getSettings: () => ({}), saveSettings: vi.fn() }));
vi.mock('./agent-config', () => ({ initializeDurableProjects: vi.fn(), ensureGitignore: async () => false, listDurable: async () => [], isSameProject: async (a: string, b: string) => a === b }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => fx.running } }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => 'receiver', getDispatcherState: () => ({ enabled: fx.shown, running: false, chatAgentId: fx.shown ? 'receiver-chat' : null }) }));
vi.mock('./agent-grants-service', () => ({ grantsFromFacts: () => fx.mode === 'off' ? [] : ['project.add', 'project.remove', 'project.display', 'project.configure'].map(action => ({ action, target: { kind: 'project', project: 'any' }, mode: fx.mode, source: 'structural' })) }));
vi.mock('./project-import/user-operations', () => ({ listProjectImportsForUser: async () => ({ ok: true, value: fx.imports }), cancelProjectImportForUser: async (id: string, destination: string) => { fx.cancels.push([id, destination]); return { ok: true, value: { status: 'cancellation_requested', receipt: fx.imports.find(item => item.id === id) } }; } }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
import { manageRemoteProject } from './remote-project-management';
import { listGrantRequests, recordGrantRequest, dropGrantRequestsFor, _resetGrantRequestsForTesting } from './grant-requests';
import { answerGrantRequest as answerOnHost } from './grant-request-answers';
import { withSettingsSurface } from './settings-audit';
import { deliverHelperUpdate } from './clubhouse-mcp/tools/helper-delivery';
import { REMOTE_PROJECT_ICON_MAX_BYTES, REMOTE_PROJECT_ICON_MAX_DATA_URL_CHARS } from '../../shared/remote-project-management';
import * as store from './project-store';
const principal = { fingerprint: 'paired-desktop', pin: 'pinned-public-certificate', role: 'member' as const, via: 'direct' as const };
let serial = 0;
const folder = () => { const dir = path.join(fx.root, `project-${++serial}`); fs.mkdirSync(dir); return dir; };
const invoke = (operation: Parameters<typeof manageRemoteProject>[1], projectId: string | undefined, input: Record<string, unknown> = {}, authorized = () => true) => manageRemoteProject(principal, operation, projectId, input, authorized);
const answerGrantRequest = (id: string, allow: boolean) => withSettingsSurface('ui', undefined, () => answerOnHost(id, allow));
beforeEach(() => { vi.clearAllMocks(); fx.mode = 'ask'; fx.shown = true; fx.running.clear(); fx.imports = []; fx.cancels = []; _resetGrantRequestsForTesting(); });
afterAll(() => removeTestTempDirSync(fx.root));
it('validates the host path and requires its own human approval; a retry reports the actual result', async () => {
  const dir = folder(); const input = { path: dir, operationId: 'add-one', displayName: 'Remote choice' };
  expect((await invoke('add', undefined, { ...input, approved: true })).reason).toBe('invalid_arguments');
  const waiting = await invoke('add', undefined, input);
  expect(waiting.status).toBe('needs_approval'); expect(await store.findByPath(dir)).toBeUndefined();
  expect(listGrantRequests()[0]).toMatchObject({ agentId: '__app__', projectPath: '__app__', remoteProjectManagement: true, actions: ['project.add'] });
  expect(await answerGrantRequest(waiting.requestId!, true)).toEqual({ ok: true });
  const completed = await invoke('add', undefined, input);
  expect(completed.status).toBe('completed'); expect(completed.project?.displayName).toBe('Remote choice');
  expect(await invoke('add', undefined, input)).toEqual(completed);
  fx.mode = 'off'; expect((await invoke('add', undefined, { path: folder(), operationId: 'off' })).reason).toBe('no_grant');
});
it('refuses declined, expired, unpaired and internal-folder requests without writes', async () => {
  const dir = folder(); const input = { path: dir, operationId: 'declined' };
  const waiting = await invoke('add', undefined, input); await answerGrantRequest(waiting.requestId!, false);
  expect((await invoke('add', undefined, input)).reason).toBe('approval_not_allowed_or_expired');
  expect((await invoke('add', undefined, input, () => false)).reason).toBe('authorization_revoked');
  expect((await invoke('add', undefined, { path: path.join(dir, 'missing'), operationId: 'missing' })).reason).toBe('not_found');
  expect(await store.findByPath(dir)).toBeUndefined();
});
it('previews without changing files, refuses awake/risky agents, and invalidates stale force consent', async () => {
  const dir = folder(); execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' }); execFileSync('git', ['-C', dir, 'config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(dir, 'first'), 'work'); const project = await store.add(dir);
  const preview = await invoke('preview', project.id); expect(preview.status).toBe('completed'); expect(fs.readFileSync(path.join(dir, 'first'), 'utf8')).toBe('work');
  fx.running.set('awake', { projectPath: dir }); expect((await invoke('close', project.id, { operationId: 'awake' })).reason).toBe('agents_awake'); fx.running.clear();
  expect((await invoke('close', project.id, { operationId: 'risk' })).reason).toBe('work_at_risk');
  const input = { operationId: 'force', force: true }; const waiting = await invoke('close', project.id, input);
  expect(waiting.status).toBe('needs_approval'); await answerGrantRequest(waiting.requestId!, true);
  fs.writeFileSync(path.join(dir, 'second'), 'later'); const changed = await invoke('close', project.id, input);
  expect(changed.status).toBe('needs_approval'); expect(changed.requestId).not.toBe(waiting.requestId);
  await answerGrantRequest(changed.requestId!, true); const closed = await invoke('close', project.id, input);
  expect(closed.status).toBe('completed'); expect(fs.existsSync(path.join(dir, 'second'))).toBe(true);
  expect(await invoke('close', project.id, input)).toEqual(closed);
});
it('reads and saves only project settings with the receiver policy', async () => {
  const project = await store.add(folder()); const read = await invoke('settings', project.id);
  expect(read.project?.id).toBe(project.id);
  expect((await invoke('update', project.id, { operationId: 'app', appSettings: true })).reason).toBe('invalid_arguments');
  const input = { operationId: 'settings', displayName: 'Renamed', color: 'emerald' }; const waiting = await invoke('update', project.id, input);
  expect(waiting.status).toBe('needs_approval'); await answerGrantRequest(waiting.requestId!, true);
  expect((await invoke('update', project.id, input)).project).toMatchObject({ displayName: 'Renamed', color: 'emerald' });
});

it.each(['#123456', 'not-a-color'])('refuses a non-palette project color before asking or saving: %s', async color => {
  const project = await store.add(folder());
  expect((await invoke('update', project.id, { operationId: 'invalid-color', color })).reason).toBe('invalid_color');
  expect(listGrantRequests()).toHaveLength(0);
  expect((await store.findByPath(project.path))?.color).toBeUndefined();
});

it('places review on the app even on an empty host with the Dispatcher off, without answering implicitly', async () => {
  fs.rmSync(fx.base, { recursive: true, force: true }); fx.shown = false;
  const dir = folder(); const input = { path: dir, operationId: 'empty-host' };
  const waiting = await invoke('add', undefined, input);
  expect(waiting.status).toBe('needs_approval');
  expect(listGrantRequests()[0]).toMatchObject({ agentId: '__app__', projectPath: '__app__' });
  expect(listGrantRequests().some(r => r.requestId === waiting.requestId)).toBe(true);
  expect(await store.findByPath(dir)).toBeUndefined();
  const again = await invoke('add', undefined, input);
  expect(again.status).toBe('needs_approval'); expect(again.requestId).toBe(waiting.requestId);
  expect(await store.findByPath(dir)).toBeUndefined();
});

it('keeps app project reviews separate from Dispatcher quotas and withdrawal', async () => {
  for (let i = 0; i < 3; i++) expect(recordGrantRequest(`dispatcher-${i}`, { kind: 'call', agentId: 'receiver', agentName: 'Dispatcher', projectPath: '/dispatcher', actions: ['project.add'], where: 'app' }).ok).toBe(true);
  const first = await invoke('add', undefined, { path: folder(), operationId: 'own-cap-1' });
  const second = await invoke('add', undefined, { path: folder(), operationId: 'own-cap-2' });
  const third = await invoke('add', undefined, { path: folder(), operationId: 'own-cap-3' });
  expect([first.status, second.status, third.status]).toEqual(['needs_approval', 'needs_approval', 'needs_approval']);
  expect((await invoke('add', undefined, { path: folder(), operationId: 'own-cap-4' })).reason).toBe('too_many_requests');
  expect(dropGrantRequestsFor('receiver')).toHaveLength(3);
  expect(listGrantRequests().map(r => r.requestId)).toEqual([first.requestId, second.requestId, third.requestId]);
});

it.each([true, false])('only a human answers app project review; answer %s never tells an agent to retry', async allow => {
  const waiting = await invoke('add', undefined, { path: folder(), operationId: `human-${allow}` });
  expect(await withSettingsSurface('mcp', 'receiver', () => answerOnHost(waiting.requestId!, allow))).toMatchObject({ ok: false });
  expect(listGrantRequests()).toHaveLength(1);
  expect(await answerGrantRequest(waiting.requestId!, allow)).toEqual({ ok: true });
  expect(deliverHelperUpdate).not.toHaveBeenCalled();
});

it('retains a real trailing space in an added folder path', async () => {
  // Windows normalizes trailing spaces in directory names; this case belongs to hosts that support them.
  if (process.platform === 'win32') return;
  fx.mode = 'allow';
  const dir = folder() + ' '; fs.mkdirSync(dir);
  const result = await invoke('add', undefined, { path: dir, operationId: 'trailing-space' });
  expect(result.status).toBe('completed'); expect(result.project?.path).toBe(dir);
});

it('uses the local project store’s existing empty-name clear behavior', async () => {
  fx.mode = 'allow';
  const project = await store.add(folder()); await store.update(project.id, { displayName: 'Custom' });
  const result = await invoke('update', project.id, { displayName: '   ', operationId: 'clear-name' });
  expect(result.status).toBe('completed'); expect(result.project).not.toHaveProperty('displayName');
});

it('fits the largest dialog icon into the REST body and refuses larger data URLs before asking', async () => {
  fx.mode = 'allow';
  const project = await store.add(folder());
  const icon = 'data:image/webp;base64,' + Buffer.alloc(REMOTE_PROJECT_ICON_MAX_BYTES).toString('base64');
  const input = { operationId: 'max-icon', icon, displayName: 'Name' };
  expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThan(1024 * 1024);
  expect((await invoke('update', project.id, input)).status).toBe('completed');
  expect((await invoke('update', project.id, { ...input, operationId: 'over-icon', icon: icon + 'A'.repeat(REMOTE_PROJECT_ICON_MAX_DATA_URL_CHARS - icon.length + 1) })).reason).toBe('invalid_icon');
  expect(listGrantRequests()).toHaveLength(0);
});

it('resets only after the reviewed project name and current filesystem preview match', async () => {
  const dir = folder(); const project = await store.add(dir); fs.mkdirSync(path.join(dir, '.clubhouse')); fs.writeFileSync(path.join(dir, '.clubhouse', 'owned'), 'before'); fs.writeFileSync(path.join(dir, 'outside'), 'keep');
  const first = await invoke('reset-preview', project.id); expect(first.reset?.files).toContain('owned');
  const input = { operationId: 'reset', confirmName: first.reset!.projectName, expectedDigest: first.reset!.digest };
  expect((await invoke('reset', project.id, { ...input, confirmName: 'wrong' })).reason).toBe('confirmation_required');
  const review = await invoke('reset', project.id, input); expect(review.status).toBe('needs_approval'); expect(fs.existsSync(path.join(dir, '.clubhouse'))).toBe(true);
  await answerGrantRequest(review.requestId!, true); fs.writeFileSync(path.join(dir, '.clubhouse', 'changed'), 'later');
  expect((await invoke('reset', project.id, input)).reason).toBe('preview_changed');
  const next = await invoke('reset-preview', project.id); const fresh = { ...input, operationId: 'reset-fresh', expectedDigest: next.reset!.digest };
  const approved = await invoke('reset', project.id, fresh); await answerGrantRequest(approved.requestId!, true);
  expect((await invoke('reset', project.id, fresh)).status).toBe('completed');
  expect(fs.existsSync(path.join(dir, '.clubhouse'))).toBe(false); expect(fs.readFileSync(path.join(dir, 'outside'), 'utf8')).toBe('keep'); expect(await store.findByPath(dir)).toBeUndefined();
});
it('changes only editable environment defaults and keeps legacy/plugin settings', async () => {
  const dir = folder(); const project = await store.add(dir); fs.mkdirSync(path.join(dir, '.clubhouse'));
  fs.writeFileSync(path.join(dir, '.clubhouse', 'settings.json'), JSON.stringify({ agentDefaults: { instructions: 'legacy stays', sourceControlProvider: 'github' }, mcpCatalog: [{ id: 'known', name: 'Known', description: '' }], defaultMcps: [], unrelated: 'keep' }));
  const read = await invoke('defaults', project.id); expect(read.defaults?.agentDefaults.instructions).toBe('legacy stays');
  expect((await invoke('save-defaults', project.id, { operationId: 'bad-default', patch: { agentDefaults: { instructions: 'overwrite' } } })).reason).toBe('invalid_defaults');
  expect((await invoke('save-defaults', project.id, { operationId: 'bad-mcp', patch: { defaultMcps: ['unknown'] } })).reason).toBe('invalid_defaults');
  const input = { operationId: 'defaults', patch: { agentDefaults: { sourceControlProvider: 'azure-devops' }, defaultMcps: ['known'] } };
  const review = await invoke('save-defaults', project.id, input); expect(review.status).toBe('needs_approval'); await answerGrantRequest(review.requestId!, true);
  const saved = await invoke('save-defaults', project.id, input); expect(saved.defaults?.agentDefaults).toMatchObject({ instructions: 'legacy stays', sourceControlProvider: 'azure-devops' }); expect(saved.defaults?.defaultMcps).toEqual(['known']);
  expect(JSON.parse(fs.readFileSync(path.join(dir, '.clubhouse', 'settings.json'), 'utf8')).unrelated).toBe('keep');
});
it('lists and requests cancellation only for the exact host import receipt/destination', async () => {
  const destination = folder(); fx.imports = [{ id: 'import-one', plan: { destination, url: 'https://github.com/example/project.git' }, phase: 'fetching' } as import('../../shared/project-import').ImportStatus];
  expect((await invoke('imports', undefined)).imports?.[0].id).toBe('import-one');
  expect((await invoke('cancel-import', undefined, { operationId: 'wrong', importId: 'import-one', destination: path.join(destination, 'other') })).reason).toBe('import_not_found');
  const input = { operationId: 'cancel-one', importId: 'import-one', destination }; const review = await invoke('cancel-import', undefined, input);
  expect(review.status).toBe('needs_approval'); expect(fx.cancels).toEqual([]); await answerGrantRequest(review.requestId!, true);
  const result = await invoke('cancel-import', undefined, input); expect(result.importCancellation?.status).toBe('cancellation_requested'); expect(result.message).toContain('final outcome'); expect(fx.cancels).toEqual([['import-one', destination]]);
});

it('reviews wrapper removal separately and preserves unrelated settings', async () => {
  const dir = folder(); const project = await store.add(dir); fs.mkdirSync(path.join(dir, '.clubhouse'));
  const file = path.join(dir, '.clubhouse', 'settings.json');
  const original = JSON.stringify({ launchWrapper: { binary: 'wrapper', separator: '--', orchestratorMap: {}, env: { SECRET_KEY: 'do-not-echo-in-defaults' } }, mcpCatalog: [{ id: 'known', name: 'Known', description: '' }], defaultMcps: ['known'], wrapperCatalogSnapshot: { lastSeenCatalog: [], lastSeenAt: '2026-01-01T00:00:00Z' }, unrelated: 'keep' });
  fs.writeFileSync(file, original);
  const readDefaults = await invoke('defaults', project.id);
  expect(readDefaults.defaults?.wrapper).toEqual({ binary: 'wrapper', separator: '--', orchestratorMap: {} });
  expect(JSON.stringify(readDefaults)).not.toContain('do-not-echo-in-defaults');
  expect((await invoke('save-defaults', project.id, { operationId: 'mixed-removal', patch: { removeWrapper: true, defaultMcps: [] } })).reason).toBe('invalid_defaults');
  const input = { operationId: 'remove-wrapper', patch: { removeWrapper: true } };
  const review = await invoke('save-defaults', project.id, input); expect(review.status).toBe('needs_approval'); expect(fs.readFileSync(file, 'utf8')).toBe(original);
  await answerGrantRequest(review.requestId!, true);
  const saved = await invoke('save-defaults', project.id, input); expect(saved.defaults).toMatchObject({ wrapper: null, catalog: [], defaultMcps: [], catalogSnapshot: null });
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).unrelated).toBe('keep');
});
