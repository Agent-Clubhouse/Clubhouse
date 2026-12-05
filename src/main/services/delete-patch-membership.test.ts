/** Real disposable primary metadata; cache/currentness and removal reports are deliberately modeled. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import type { CachedDurableConfigsSnapshot } from './agent-config';
import type { PatchOutcomeTarget } from './delete-patch-outcomes';
import type { PatchRemovalProgressReceipt } from './delete-patch-removal';
import { createDeletePatchMembershipReader, type PatchMembershipInventory, type PatchMembershipTransition } from './delete-patch-membership';

vi.mock('./agent-config', () => ({ peekCachedDurableConfigs: vi.fn() }));
let root: string, p: string, q: string, allowed: boolean, registered: boolean;
let inventories: PatchMembershipInventory[], transitions: PatchMembershipTransition[], reports: PatchRemovalProgressReceipt[];
type Entry = { agents: DurableAgentConfig[]; revision: number };
let entries: Map<string, Entry>, oversized: Set<string>;
const current = () => { if (!allowed) throw new Error('original_authority_retired'); };
const registration = () => { if (!registered) throw new Error('original_registration_retired'); };
const file = (project: string) => path.join(project, '.clubhouse/agents.json');
const clone = <T,>(value: T): T => structuredClone(value);
const agent = (id: string, project: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({
  id, name: id, color: 'blue', createdAt: `original-${id}`, worktreePath: path.join(project, 'inert-worktrees', id),
  branch: `owned/${id}`, permissions: { allow: ['custom'] }, ...extra,
});
const cache = vi.fn((project: string): CachedDurableConfigsSnapshot => {
  if (oversized.has(project)) return { state: 'too_large' };
  const entry = entries.get(project), revision = entry?.revision, content = JSON.stringify(entry?.agents);
  let retired = false;
  const check = () => {
    retired ||= entries.get(project) !== entry || entry?.revision !== revision || JSON.stringify(entry?.agents) !== content;
    return !retired;
  };
  return entry ? { state: 'loaded', agents: clone(entry.agents), current: check } : { state: 'unloaded', current: check };
});
const reader = () => createDeletePatchMembershipReader(inventories, transitions, registration, { cache });
const target = (index = 0) => transitions[index].target;
const report = (index = 0): PatchRemovalProgressReceipt => ({ original: clone(target(index).original),
  removal: { state: 'observed', gone: true, effects: ['folder'] }, membership: 'writes_acknowledged', acknowledged: clone(target(index).membership) });
async function disk(project: string, agents: readonly DurableAgentConfig[]) { await fs.writeFile(file(project), JSON.stringify(agents)); }
function live(project: string, agents: readonly DurableAgentConfig[]) { entries.set(project, { agents: clone([...agents]), revision: (entries.get(project)?.revision ?? 0) + 1 }); }
const before = (project: string) => clone(inventories.find(view => view.projectPath === project)!.agents) as DurableAgentConfig[];
const removedRoot = () => before(p).filter(row => row.id !== 'root');
const disposedHelper = () => before(q).map(row => row.id !== 'helper' ? row : { ...row, worktreePath: undefined, disposedAt: '2026-12-01T00:00:00.000Z' });
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-membership-')); p = path.join(root, 'p'); q = path.join(root, 'q');
  allowed = registered = true; entries = new Map(); oversized = new Set(); cache.mockClear();
  inventories = [{ projectPath: p, agents: [agent('root', p), agent('unrelated-p', p)] },
    { projectPath: q, agents: [agent('helper', q, { parentAgentId: 'root', parentProjectPath: p }), agent('unrelated-q', q)] }];
  transitions = inventories.map((view, index) => {
    const row = view.agents[0];
    return { target: { target: { projectId: index ? 'q' : 'p', agentId: row.id }, original: { projectPath: view.projectPath,
      agentId: row.id, createdAt: row.createdAt, path: row.worktreePath!, branch: row.branch, head: 'a'.repeat(40), registration: String(index).repeat(64) },
    membership: [{ projectPath: view.projectPath, agentIds: [row.id] }] }, changes: [{ projectPath: view.projectPath, agentId: row.id, kind: index ? 'dispose' : 'delete' }] };
  });
  for (const view of inventories) { await fs.mkdir(path.join(view.projectPath, '.clubhouse'), { recursive: true }); await disk(view.projectPath, view.agents); live(view.projectPath, view.agents); }
  reports = [report(), report(1)];
});
afterEach(async () => { await removeTestTempDir(root); });

it('observes root absence only when the original removal and both live/disk membership agree', async () => {
  const read = reader(); await disk(p, removedRoot()); live(p, removedRoot());
  const result = await read(target(), current, reports); expect(result.state).toBe('observed'); result.check();
  expect(await fs.readFile(file(p), 'utf8')).toBe(JSON.stringify(removedRoot()));
});
it.each(['disk', 'cache', 'both'] as const)('keeps %s-before state pending despite cache-write acknowledgements', async which => {
  const read = reader();
  if (which !== 'disk' && which !== 'both') await disk(p, removedRoot());
  if (which !== 'cache' && which !== 'both') live(p, removedRoot());
  expect((await read(target(), current, reports)).state).toBe('pending');
});
it('distinguishes an unloaded cache from a loaded empty inventory and witnesses any later load', async () => {
  inventories[0].agents = inventories[0].agents.slice(0, 1); await disk(p, before(p)); live(p, before(p));
  const read = reader(); await disk(p, []); live(p, []);
  const empty = await read(target(), current, reports); expect(empty.state).toBe('observed'); empty.check();
  entries.delete(p);
  expect(() => empty.check()).toThrow();
  const unloaded = await read(target(), current, reports); expect(unloaded.state).toBe('observed'); unloaded.check();
  live(p, []); expect(() => unloaded.check()).toThrow();
});
it.each(['missing', 'refused', 'already_absent', 'partial'] as const)('does not adopt an after-state with %s original removal evidence', async state => {
  const read = reader(); await disk(p, removedRoot()); live(p, removedRoot());
  const observation = report();
  if (state !== 'missing') observation.removal = { state, gone: state === 'already_absent', effects: state === 'partial' ? ['git'] : [] };
  observation.membership = 'pending'; observation.acknowledged = [];
  expect((await read(target(), current, state === 'missing' ? [] : [observation])).state).toBe('conflict');
});
it('keeps observed removal with unfinished metadata acknowledgements pending', async () => {
  const read = reader(); await disk(p, removedRoot()); live(p, removedRoot());
  const observation = report(); observation.membership = 'pending'; observation.acknowledged = [];
  expect((await read(target(), current, [observation])).state).toBe('pending');
});
it.each(['replacement', 'permission', 'parent', 'unrelated-missing', 'unrelated-extra'] as const)('refuses %s drift without adopting a replacement inventory', async kind => {
  const read = reader(), rows = removedRoot();
  if (kind === 'replacement') rows[0].createdAt = 'same-id-replacement';
  if (kind === 'permission') rows[0].permissions = { allow: ['new-access'] };
  if (kind === 'parent') rows[0].parentAgentId = 'different-parent';
  if (kind === 'unrelated-missing') rows.pop();
  if (kind === 'unrelated-extra') rows.push(agent('unreviewed', p));
  await disk(p, rows); live(p, rows);
  expect((await read(target(), current, reports)).state).toBe('conflict');
});
it('accepts only the original helper disposal fields and preserves its parent and other custom data', async () => {
  const read = reader(); await disk(q, disposedHelper()); live(q, disposedHelper());
  expect((await read(target(1), current, reports)).state).toBe('observed');
  const changed = disposedHelper(); changed[0].parentProjectPath = p + '-other'; await disk(q, changed); live(q, changed);
  expect((await read(target(1), current, reports)).state).toBe('conflict');
});
it('does not equate differing valid disposal timestamps in cache and disk', async () => {
  const read = reader(); await disk(q, disposedHelper());
  const changed = disposedHelper(); changed[0].disposedAt = '2026-12-01T00:00:01.000Z'; live(q, changed);
  expect((await read(target(1), current, reports)).state).toBe('pending');
});
it('models keep with exact cross-project release while leaving grandchild and access data unchanged', async () => {
  const helper = inventories[1].agents[0];
  Object.assign(helper, { disposable: true, handoff: { custom: 'original' }, pendingTask: 'custom', requestedAccess: 'x', effort: 'high', routing: {} });
  inventories[1].agents.push(agent('grandchild', q, { parentAgentId: 'helper' }));
  transitions.splice(1); transitions[0].changes = [...transitions[0].changes, { projectPath: q, agentId: 'helper', kind: 'release' }];
  transitions[0].target.membership = [{ projectPath: p, agentIds: ['root'] }, { projectPath: q, agentIds: ['helper'] }];
  await disk(q, before(q)); live(q, before(q)); const read = reader();
  const changed = before(q), released = changed[0] as unknown as Record<string, unknown>;
  for (const field of ['parentAgentId', 'parentProjectPath', 'disposable', 'handoff', 'pendingTask', 'requestedAccess', 'effort', 'routing']) delete released[field];
  await disk(p, removedRoot()); live(p, removedRoot()); await disk(q, changed); live(q, changed);
  expect((await read(target(), current, [report()])).state).toBe('observed');
  changed[1].name = 'unrelated edit'; await disk(q, changed); live(q, changed);
  expect((await read(target(), current, [report()])).state).toBe('conflict');
});
it.each(['missing', 'corrupt', 'linked', 'backup-only'] as const)('keeps a %s primary unknown without repair', async kind => {
  const read = reader(); live(p, removedRoot());
  if (kind === 'corrupt') await fs.writeFile(file(p), '{');
  else { await fs.unlink(file(p)); if (kind === 'backup-only') await fs.writeFile(file(p) + '.bak', JSON.stringify(removedRoot())); }
  if (kind === 'linked') { const source = path.join(root, 'other.json'); await fs.writeFile(source, JSON.stringify(removedRoot())); await fs.symlink(source, file(p)); }
  expect((await read(target(), current, reports)).state).toBe('unknown');
  if (kind === 'corrupt') expect(await fs.readFile(file(p), 'utf8')).toBe('{');
  if (kind === 'backup-only') await expect(fs.stat(file(p))).rejects.toMatchObject({ code: 'ENOENT' });
});
it.each(['cache-entry', 'cache-content', 'primary', 'authority', 'registration'] as const)('retires an observed result on later %s drift', async kind => {
  const read = reader(); await disk(p, removedRoot()); live(p, removedRoot());
  const result = await read(target(), current, reports); expect(result.state).toBe('observed');
  if (kind === 'cache-entry') live(p, removedRoot());
  if (kind === 'cache-content') entries.get(p)!.agents[0].name = 'changed';
  if (kind === 'primary') await disk(p, [...removedRoot(), agent('late', p)]);
  if (kind === 'authority') allowed = false;
  if (kind === 'registration') registered = false;
  expect(() => result.check()).toThrow();
  allowed = registered = true; if (kind === 'cache-content') entries.get(p)!.agents[0].name = 'unrelated-p';
  expect(() => result.check()).toThrow();
});
it('withholds reads after authority retirement, including the unknown/missing-primary path', async () => {
  const read = reader(); await fs.unlink(file(p));
  cache.mockImplementationOnce(() => { allowed = false; return { state: 'unloaded', current: () => true }; });
  await expect(read(target(), current, reports)).rejects.toThrow('original_authority_retired');
});
it('refuses initial cache/disk disagreement before creating a post-effect reader', () => {
  entries.get(p)!.agents[0].createdAt = 'replacement'; expect(reader).toThrow('original_plan_changed');
});
it('bounds later cache observations without returning a partial acceptance', async () => {
  const read = reader(); oversized.add(p);
  expect((await read(target(), current, reports)).state).toBe('unknown');
});
it.each(['target', 'owner', 'scope'] as const)('refuses a forged %s without reading a new scope', async kind => {
  const read = reader(), selected: PatchOutcomeTarget = clone(target()), observations = clone(reports); cache.mockClear();
  if (kind === 'target') selected.original.registration = 'f'.repeat(64);
  if (kind === 'owner') observations[0].original.createdAt = 'replacement';
  if (kind === 'scope') observations[0].acknowledged = [{ projectPath: q, agentIds: ['root'] }];
  await expect(read(selected, current, observations)).rejects.toThrow('original_plan_changed'); expect(cache).not.toHaveBeenCalled();
});
