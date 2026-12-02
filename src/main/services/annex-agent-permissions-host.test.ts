/** Disposable primary stores and real local settings writes; no live configuration or CLI. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
const fixture = vi.hoisted(() => ({ home: '', deny: vi.fn(() => { throw new Error('No external operation'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: fixture.deny, execSync: fixture.deny, execFile: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), mkdir: vi.fn(actual.mkdir) };
});
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn(async (_path: string, id?: string) => (await import('../orchestrators')).getProvider(id || 'claude-code')) }));
import { registerBuiltinProviders, registerProvider, getProvider } from '../orchestrators';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { clearAgentConfigCache, getDurableConfig } from './agent-config';
import { createAnnexAgentPermissions } from './annex-agent-permissions-host';
import { captureAgentPermissions } from './agent-permissions-source';
import { readPermissions, writePermissions } from './agent-settings-service';
import { isAgentPermissionsReceipt } from '../../shared/remote-agent-permissions';
let root: string, worktree: string, primary: string, file: string, row: Record<string, unknown>;
const target = { projectId: 'project', agentId: 'selected' }, rules = { allow: ['Read(**)', 'Bash(git:*)'], deny: ['WebFetch'] };
const hosts = new Set<ReturnType<typeof createAnnexAgentPermissions>>();
const host = () => { const service = createAnnexAgentPermissions(); hosts.add(service); return service; };
beforeEach(async () => {
  fixture.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'permission-rules-'))); root = path.join(fixture.home, 'project'); worktree = path.join(root, 'agent');
  primary = path.join(root, '.clubhouse', 'agents.json'); file = path.join(worktree, '.claude', 'settings.local.json');
  await fs.mkdir(path.dirname(primary), { recursive: true }); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  row = { id: 'selected', name: 'Named agent', color: 'indigo', createdAt: '2026-01-01', orchestrator: 'claude-code', worktreePath: worktree };
  await fs.writeFile(primary, JSON.stringify([row])); await fs.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, orchestrator: 'copilot-cli', addedAt: '2026-01-01' }] }));
  await fs.writeFile(file, JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { custom: 'PRIVATE_HOOK' }, env: { KEEP: 'PRIVATE_ENV' } }));
  clearAgentConfigCache(); registerBuiltinProviders({ antigravity: true }); await getDurableConfig(root, 'selected');
});
afterEach(async () => { for (const service of hosts) service.operations.close(); hosts.clear(); clearAgentConfigCache(); await fs.rm(fixture.home, { recursive: true, force: true }); expect(fixture.deny).not.toHaveBeenCalled(); });
async function settled(service: ReturnType<typeof host>, admission: { operation: string; admission: string }, owner = 'human') {
  let work: Promise<void> | undefined;
  await service.operations.submit(owner, { operation: admission.operation, admission: admission.admission }, () => {}, value => { work = value; });
  await work; return service.operations.status(owner, admission.operation, () => {});
}
async function review(service: ReturnType<typeof host>, content = JSON.stringify(rules)) {
  const view = await service.read(target, 'human', () => {});
  return service.operations.admit('human', { target, revision: view.data.revision, content }, () => {});
}
it('reviews only rule text, merges with hooks/env using the local writer, and submits once', async () => {
  const service = host(), view = await service.read(target, 'human', () => {});
  expect(view.data).toMatchObject({ provider: 'claude-code', relative: '.claude/settings.local.json', content: '{"allow":["Read"]}', editable: true });
  expect(JSON.stringify(view)).not.toContain('PRIVATE_');
  const admitted = await review(service); expect(JSON.stringify(admitted.data)).not.toContain('PRIVATE_');
  expect(await readPermissions(worktree)).toEqual({ allow: ['Read'], deny: undefined });
  const outcome = await settled(service, admitted.data);
  expect(outcome).toMatchObject({ state: 'settled', applied: true, result: { saved: true } }); expect(isAgentPermissionsReceipt(outcome, target, admitted.data.operation)).toBe(true);
  expect(await readPermissions(worktree)).toEqual(rules);
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ permissions: rules, hooks: { custom: 'PRIVATE_HOOK' }, env: { KEEP: 'PRIVATE_ENV' } });
  const before = await fs.stat(file); await settled(service, admitted.data); expect((await fs.stat(file)).mtimeMs).toBe(before.mtimeMs);
});
it('distinguishes missing/empty from invalid or unreadable without exposing private native errors', async () => {
  const service = host(); await fs.rm(file); expect((await service.read(target, 'human', () => {})).data).toMatchObject({ content: '{}', missing: true });
  for (const text of ['PRIVATE_BROKEN_JSON', 'null', '[]', '{"permissions":{"allow":[12]}}']) {
    await fs.writeFile(file, text); await expect(service.read(target, 'human', () => {})).rejects.toThrow('agent_permissions_unavailable'); expect(await fs.readFile(file, 'utf8')).toBe(text);
  }
  await fs.rm(file); await fs.mkdir(file); await expect(service.read(target, 'human', () => {})).rejects.toThrow('agent_permissions_unavailable');
});
it('creates missing parents and file only at submit; an empty save removes the rules key', async () => {
  await fs.rm(path.dirname(file), { recursive: true }); const service = host(), admitted = await review(service);
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' }); expect(await settled(service, admitted.data)).toMatchObject({ applied: true });
  expect(await readPermissions(worktree)).toEqual(rules); const empty = await review(service, '{}'); expect(await settled(service, empty.data)).toMatchObject({ applied: true });
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({});
});
it.each(['settings', 'incarnation', 'provider', 'root', 'disposed'] as const)('rejects %s drift between review and submit', async kind => {
  const service = host(), admitted = await review(service);
  if (kind === 'settings') await fs.writeFile(file, JSON.stringify({ hooks: { changed: true } }));
  else {
    if (kind === 'incarnation') row.createdAt = 'replacement'; if (kind === 'provider') row.orchestrator = 'copilot-cli';
    if (kind === 'root') row.worktreePath = root; if (kind === 'disposed') row.disposedAt = 'retired';
    await fs.writeFile(primary, JSON.stringify([row]));
  }
  const before = await fs.readFile(file); expect(await settled(service, admitted.data)).toMatchObject({ applied: false }); expect(await fs.readFile(file)).toEqual(before);
});
it.each(['provider-object', 'conventions', 'file', 'pair'] as const)('retires private read/review publication after %s changes', async kind => {
  const service = host(); let active = true; const current = () => { if (!active) throw new Error('authorization_revoked'); };
  const view = await service.read(target, 'human', current), admission = await service.operations.admit('human', { target, revision: view.data.revision, content: JSON.stringify(rules) }, current);
  if (kind === 'provider-object') registerProvider(new ClaudeCodeProvider());
  if (kind === 'conventions') getProvider('claude-code')!.conventions.localSettingsFile = 'changed.json';
  if (kind === 'file') await fs.writeFile(file, '{}'); if (kind === 'pair') active = false;
  expect(view.assertRecoveryCurrent).toThrow(); expect(admission.assertRecoveryCurrent).toThrow();
});
it('does not add managed-agent or symbolic/hard-link policy gates beyond the local writer', async () => {
  row.managed = { templateId: 'owned' }; await fs.writeFile(primary, JSON.stringify([row])); clearAgentConfigCache();
  const backing = path.join(worktree, 'shared-settings.json'); await fs.rename(file, backing); await fs.symlink(backing, file);
  const service = host(), admission = await review(service); expect(await settled(service, admission.data)).toMatchObject({ applied: true }); expect(await readPermissions(worktree)).toEqual(rules);
  await fs.rm(file); await fs.link(backing, file); const empty = await review(service, '{}'); expect(await settled(service, empty.data)).toMatchObject({ applied: true }); expect(await readPermissions(worktree)).toEqual({});
});
it('uses identical local/remote rule validation and preserves file contents on invalid input', async () => {
  const service = host(), view = await service.read(target, 'human', () => {}), before = await fs.readFile(file);
  for (const value of [{ allow: [3] }, { deny: 'not a list' }, [], null]) {
    await expect(writePermissions(worktree, value as never)).rejects.toThrow('Invalid allow/deny');
    await expect(service.operations.admit('human', { target, revision: view.data.revision, content: JSON.stringify(value) }, () => {})).rejects.toThrow('agent_permissions_invalid_rules');
    expect(await fs.readFile(file)).toEqual(before);
  }
});
it('binds owner read proofs and refuses renewal, competing settings and revoked authority', async () => {
  const service = host(), view = await service.read(target, 'human', () => {}), change = { target, revision: view.data.revision, content: JSON.stringify(rules) };
  await expect(service.operations.admit('other-human', change, () => {})).rejects.toThrow('agent_permissions_stale');
  const admission = await service.operations.admit('human', change, () => {});
  await expect(service.operations.submit('other-human', { operation: admission.data.operation, admission: admission.data.admission }, () => {})).rejects.toThrow('admission_invalid');
  const before = await fs.readFile(file); await expect(service.operations.submit('human', { operation: admission.data.operation, admission: admission.data.admission }, () => { throw new Error('revoked'); })).rejects.toThrow(); expect(await fs.readFile(file)).toEqual(before);
});
it('retains a synchronous current witness for the original file even after its registration lease closes', async () => {
  const source = await captureAgentPermissions(root, 'selected', () => {}); await source.close(); source.publicationCurrent();
  await fs.writeFile(file, '{}'); expect(source.publicationCurrent).toThrow();
});
it('reports a native write rejection as uncertain after directory dispatch, never as unapplied', async () => {
  const service = host(), admitted = await review(service), before = await fs.readFile(file);
  vi.mocked(fs.writeFile).mockRejectedValueOnce(new Error('PRIVATE_NATIVE_WRITE_ERROR'));
  const receipt = await settled(service, admitted.data);
  expect(receipt).toMatchObject({ state: 'settled', applied: null, error: 'agent_permissions_outcome_unknown' });
  expect(JSON.stringify(receipt)).not.toContain('PRIVATE_'); expect(await fs.readFile(file)).toEqual(before);
  expect(service.operations.status('human', admitted.data.operation, () => {})).toEqual(receipt);
});
it('does not write the rules after authority retires during parent creation; the possible directory effect remains uncertain', async () => {
  await fs.rm(path.dirname(file), { recursive: true });
  const service = host(); let live = true; const current = () => { if (!live) throw new Error('retired'); };
  const read = await service.read(target, 'human', current), admitted = await service.operations.admit('human', { target, revision: read.data.revision, content: JSON.stringify(rules) }, current);
  const original = (await vi.importActual<typeof import('fs/promises')>('fs/promises')).mkdir;
  vi.mocked(fs.mkdir).mockImplementationOnce(async (...args) => { const result = await original(...args); live = false; return result; });
  let work: Promise<void> | undefined;
  await service.operations.submit('human', { operation: admitted.data.operation, admission: admitted.data.admission }, current, value => { work = value; }); await work;
  expect(service.operations.status('human', admitted.data.operation, () => {})).toMatchObject({ applied: null, error: 'agent_permissions_outcome_unknown' });
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' }); expect((await fs.stat(path.dirname(file))).isDirectory()).toBe(true);
});
