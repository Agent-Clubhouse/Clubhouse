import { removeTestTempDir } from '../../../test/temp-dir';
import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ home: '', read: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, app: { getPath: () => state.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn() }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/cli-config-scopes', () => ({ readCliConfigScopes: (...args: unknown[]) => state.read(...args) }));
import { ipcMain } from 'electron';
import { clearAgentConfigCache } from '../services/agent-config';
import { registerCliConfigScopesHandlers } from './cli-config-scopes-handlers';
import { IPC } from '../../shared/ipc-channels';
let project: string, primary: string, invoke: (...args: unknown[]) => Promise<unknown>;
let sender: EventEmitter & { mainFrame: object; isDestroyed(): boolean }, event: { sender: typeof sender; senderFrame: object };
beforeEach(async () => {
  vi.clearAllMocks(); state.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cli-config-ipc-'))); project = path.join(state.home, 'project'); primary = path.join(project, '.clubhouse/agents.json');
  await fs.mkdir(path.dirname(primary), { recursive: true }); await fs.mkdir(path.join(state.home, '.clubhouse-dev'));
  await fs.writeFile(path.join(state.home, '.clubhouse-dev/projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: project, addedAt: '2026-01-01' }] }));
  await fs.writeFile(primary, JSON.stringify([{ id: 'agent', name: 'Saved agent', color: 'blue', createdAt: '2026-01-01', worktreePath: project, orchestrator: 'codex-cli' }]));
  clearAgentConfigCache(); state.read.mockResolvedValue({ status: 'ok', scopes: [] });
  vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => { if (channel === IPC.AGENT.READ_CLI_CONFIG_SCOPES) invoke = handler as never; });
  registerCliConfigScopesHandlers(); sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false }); event = { sender, senderFrame: sender.mainFrame };
});
afterEach(async () => { clearAgentConfigCache(); await removeTestTempDir(state.home); });
it.each(['claude-code', 'codex-cli', 'copilot-cli'])('reads only main-resolved %s for the selected registered agent', async provider => {
  const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows[0].orchestrator = provider; await fs.writeFile(primary, JSON.stringify(rows)); expect(await invoke(event, project, 'agent')).toEqual({ status: 'ok', scopes: [] }); expect(state.read).toHaveBeenCalledExactlyOnceWith(provider);
  expect(sender.listenerCount('did-start-navigation')).toBe(0); expect(sender.listenerCount('destroyed')).toBe(0);
});
it.each(['project', 'agent', 'subframe', 'disposed'])('refuses an invalid %s without global file reads', async kind => {
  if (kind === 'subframe') event.senderFrame = {};
  if (kind === 'disposed') { const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows[0].disposedAt = '2026-01-02'; await fs.writeFile(primary, JSON.stringify(rows)); }
  expect(await invoke(event, kind === 'project' ? state.home : project, kind === 'agent' ? 'other' : 'agent')).toEqual({ status: 'unavailable', scopes: [] }); expect(state.read).not.toHaveBeenCalled();
});
it('does not try another provider for unsupported agents', async () => {
  const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows[0].orchestrator = 'other'; await fs.writeFile(primary, JSON.stringify(rows)); expect(await invoke(event, project, 'agent')).toEqual({ status: 'unsupported', scopes: [] }); expect(state.read).not.toHaveBeenCalled();
});
it.each(['navigation', 'provider-drift'])('withholds a pending snapshot after %s', async kind => {
  let release!: (value: unknown) => void; state.read.mockReturnValueOnce(new Promise(r => { release = r; }));
  const pending = invoke(event, project, 'agent'); await vi.waitFor(() => expect(state.read).toHaveBeenCalledOnce());
  if (kind === 'navigation') sender.emit('did-start-navigation');
  else { const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows[0].orchestrator = 'claude-code'; await fs.writeFile(primary, JSON.stringify(rows)); }
  release({ status: 'ok', scopes: [{ private: 'OLD_SOURCE' }] }); expect(await pending).toEqual({ status: 'unavailable', scopes: [] });
});
it.each(['project', 'legacy', 'default', 'corrupt'])('passively resolves the %s fallback without recovering or creating anything', async kind => {
  const rows = JSON.parse(await fs.readFile(primary, 'utf8')); delete rows[0].orchestrator; await fs.writeFile(primary, JSON.stringify(rows));
  const settings = path.join(project, '.clubhouse/settings.json');
  if (kind === 'legacy') await fs.writeFile(settings, '{"orchestrator":"copilot-cli"}');
  if (kind === 'corrupt') { await fs.writeFile(settings, 'CORRUPT_PRIVATE'); await fs.writeFile(settings + '.bak', '{"orchestrator":"codex-cli"}'); }
  if (kind === 'project') {
    const registry = path.join(state.home, '.clubhouse-dev/projects.json'), value = JSON.parse(await fs.readFile(registry, 'utf8')); value.projects[0].orchestrator = 'codex-cli'; await fs.writeFile(registry, JSON.stringify(value));
  }
  const before = await fs.readdir(path.dirname(primary));
  expect(await invoke(event, project, 'agent')).toEqual({ status: kind === 'corrupt' ? 'unavailable' : 'ok', scopes: [] });
  if (kind === 'corrupt') expect(state.read).not.toHaveBeenCalled();
  else expect(state.read).toHaveBeenCalledExactlyOnceWith(kind === 'legacy' ? 'copilot-cli' : kind === 'project' ? 'codex-cli' : 'claude-code');
  expect(await fs.readdir(path.dirname(primary))).toEqual(before);
});
