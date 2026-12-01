import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
const fx = vi.hoisted(() => {
  const fs = require('node:fs'); const path = require('node:path');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'remote-projects-')));
  return { root, base: path.join(root, 'home'), mode: 'ask', shown: true, running: new Map() };
});
vi.mock('./base-dir', () => ({ getBaseDirPath: () => fx.base }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./badge-settings', () => ({ getSettings: () => ({}), saveSettings: vi.fn() }));
vi.mock('./sound-service', () => ({ getSettings: () => ({}), saveSettings: vi.fn() }));
vi.mock('./agent-config', () => ({ initializeDurableProjects: vi.fn(), ensureGitignore: async () => false, listDurable: async () => [], isSameProject: async (a: string, b: string) => a === b }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => fx.running } }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => 'receiver', getDispatcherState: () => ({ enabled: fx.shown, running: false, chatAgentId: fx.shown ? 'receiver-chat' : null }) }));
vi.mock('./agent-grants-service', () => ({ grantsFromFacts: () => fx.mode === 'off' ? [] : ['project.add', 'project.remove', 'project.display', 'project.configure'].map(action => ({ action, target: { kind: 'project', project: 'any' }, mode: fx.mode, source: 'structural' })) }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
import { manageRemoteProject } from './remote-project-management';
import { listGrantRequests, _resetGrantRequestsForTesting } from './grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import * as store from './project-store';
const principal = { fingerprint: 'paired-desktop', pin: 'pinned-public-certificate', role: 'member' as const, via: 'direct' as const };
let serial = 0;
const folder = () => { const dir = path.join(fx.root, `project-${++serial}`); fs.mkdirSync(dir); return dir; };
const invoke = (operation: Parameters<typeof manageRemoteProject>[1], projectId: string | undefined, input: Record<string, unknown> = {}, authorized = () => true) => manageRemoteProject(principal, operation, projectId, input, authorized);
beforeEach(() => { fx.mode = 'ask'; fx.shown = true; fx.running.clear(); _resetGrantRequestsForTesting(); });
afterAll(() => fs.rmSync(fx.root, { recursive: true, force: true }));
it('validates the host path and requires its own human approval; a retry reports the actual result', async () => {
  const dir = folder(); const input = { path: dir, operationId: 'add-one', displayName: 'Remote choice' };
  expect((await invoke('add', undefined, { ...input, approved: true })).reason).toBe('invalid_arguments');
  const waiting = await invoke('add', undefined, input);
  expect(waiting.status).toBe('needs_approval'); expect(await store.findByPath(dir)).toBeUndefined();
  expect(listGrantRequests()[0]).toMatchObject({ agentId: 'receiver', actions: ['project.add'] });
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

it('pins the empty-host placement dependency without ever answering implicitly', async () => {
  fs.rmSync(fx.base, { recursive: true, force: true }); fx.shown = false;
  const dir = folder(); const input = { path: dir, operationId: 'empty-host' };
  const waiting = await invoke('add', undefined, input);
  expect(waiting.status).toBe('queued'); expect(waiting.message).toContain('#3990');
  expect(listGrantRequests().some(r => r.requestId === waiting.requestId)).toBe(true);
  expect(await store.findByPath(dir)).toBeUndefined();
  const again = await invoke('add', undefined, input);
  expect(again.status).toBe('queued'); expect(again.requestId).toBe(waiting.requestId);
  expect(await store.findByPath(dir)).toBeUndefined();
});
