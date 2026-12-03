/** Disposable native files, registered targets and real strict reader; no launch/probe. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { clearAgentConfigCache } from './agent-config';
import { createAnnexAgentLaunchCatalog } from './annex-agent-launch-catalog-host';
import { readMcpCatalog } from './agent-settings-service';
let root: string, file: string, primary: string;
const target = { projectId: 'project', agentId: 'selected' };
const catalog = [{ id: 'ado', name: 'ADO', description: 'Metadata', args: [{ name: '--org', required: true, description: 'Organization' }] }];
const settings = { mcpCatalog: catalog, defaultMcps: ['ado'], launchWrapper: { binary: 'private-command', separator: '--', orchestratorMap: {}, env: { PRIVATE_ENV: 'hidden' } }, mcpConfigs: { ado: { '--org': 'PRIVATE_ARGUMENT' } } };
beforeEach(async () => {
  fixture.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'launch-catalog-'))); root = path.join(fixture.home, 'project');
  file = path.join(root, '.clubhouse/settings.json'); primary = path.join(root, '.clubhouse/agents.json');
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  await fs.writeFile(path.join(fixture.home, '.clubhouse-dev/projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01' }] }));
  await fs.writeFile(primary, JSON.stringify([{ id: 'selected', name: 'Saved agent', color: 'indigo', createdAt: '2026-01-01' }]));
  await fs.writeFile(file, JSON.stringify(settings)); clearAgentConfigCache();
});
afterEach(async () => { clearAgentConfigCache(); await fs.rm(fixture.home, { recursive: true, force: true }); });
const read = () => createAnnexAgentLaunchCatalog().read(target, () => {});
it('reads saved sleeping metadata without provider/runtime facts, env, command or argument values', async () => {
  const before = await fs.readFile(file), result = await read(); result.assertRecoveryCurrent();
  expect(result.data).toEqual({ version: 1, target, editable: false, wrapperConfigured: true, catalog, defaultMcpIds: ['ado'], agentMcpIds: null, nextStartMcpIds: ['ado'] });
  expect(JSON.stringify(result.data)).not.toMatch(/PRIVATE|private-command|hidden/); expect(await fs.readFile(file)).toEqual(before);
});
it('honors explicit-empty agent selection and permits managed saved agents', async () => {
  const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows[0].mcpIds = []; rows[0].managed = { setupId: 'saved' }; await fs.writeFile(primary, JSON.stringify(rows));
  expect((await read()).data).toMatchObject({ agentMcpIds: [], nextStartMcpIds: [], defaultMcpIds: ['ado'] });
});
it.each(['malformed', 'bad-catalog', 'missing-with-backup', 'bad-defaults'])('refuses %s without repair or backup mutation', async kind => {
  if (kind === 'missing-with-backup') await fs.unlink(file);
  else await fs.writeFile(file, kind === 'malformed' ? '{broken' : JSON.stringify({ ...settings, ...(kind === 'bad-catalog' ? { mcpCatalog: [{ id: 'bad' }] } : { defaultMcps: 'bad' }) }));
  const backup = JSON.stringify(settings); await fs.writeFile(file + '.bak', backup);
  const before = await fs.readFile(file).catch(() => null), names = await fs.readdir(path.dirname(file));
  await expect(read()).rejects.toThrow('agent_launch_catalog_unavailable');
  expect(await fs.readFile(file).catch(() => null)).toEqual(before); expect(await fs.readFile(file + '.bak', 'utf8')).toBe(backup); expect(await fs.readdir(path.dirname(file))).toEqual(names);
});
it('keeps strict validation optional and never changes the existing default catalog reader', async () => {
  await fs.writeFile(file, JSON.stringify({ mcpCatalog: [{ id: 'legacy' }] }));
  expect(await readMcpCatalog(root)).toEqual([{ id: 'legacy' }]); await expect(readMcpCatalog(root, { strict: true })).rejects.toThrow('unreadable');
});
it('shows an empty catalog only for genuinely missing settings with no backup', async () => {
  await fs.unlink(file); expect((await read()).data).toMatchObject({ catalog: [], defaultMcpIds: [], wrapperConfigured: false });
  await expect(fs.stat(file)).rejects.toHaveProperty('code', 'ENOENT');
});
it.each(['settings', 'agent', 'project', 'backup'])('withholds publication after %s drift', async kind => {
  const result = await read();
  if (kind === 'settings') await fs.writeFile(file, JSON.stringify({ ...settings, defaultMcps: [] }));
  if (kind === 'agent') { const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows[0].name = 'Replacement'; await fs.writeFile(primary, JSON.stringify(rows)); }
  if (kind === 'project') await fs.writeFile(path.join(fixture.home, '.clubhouse-dev/projects.json'), JSON.stringify({ version: 1, projects: [] }));
  if (kind === 'backup') await fs.writeFile(file + '.bak', '{}');
  expect(result.assertRecoveryCurrent).toThrow('agent_launch_catalog_target_changed');
});
it('retains original controller checks after the registration read lease closes', async () => {
  let allowed = true; const result = await createAnnexAgentLaunchCatalog().read(target, () => { if (!allowed) throw new Error('revoked'); });
  allowed = false; expect(result.assertRecoveryCurrent).toThrow('revoked');
});

it('refuses linked or oversized sources without returning private native errors', async () => {
  const other = path.join(root, 'private.json'); await fs.rename(file, other); await fs.symlink(other, file);
  await expect(read()).rejects.toThrow('agent_launch_catalog_unavailable');
  await fs.unlink(file); await fs.writeFile(file, ' '.repeat(4 * 1024 * 1024 + 1));
  await expect(read()).rejects.toThrow('agent_launch_catalog_too_large');
});
