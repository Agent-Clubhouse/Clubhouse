/** Actual registered target + native writer through local human IPC, with inert provider/runtime. */
import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ home: '', running: false, provider: 'codex-cli', resolve: vi.fn() }));
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
  app: { getPath: () => state.home, isPackaged: false, on: vi.fn(), once: vi.fn() },
}));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn() }));
vi.mock('fs/promises', async original => ({ ...await original<typeof import('fs/promises')>() }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/agent-system', () => ({ isAgentRunning: () => state.running, resolveOrchestrator: (...args: unknown[]) => state.resolve(...args) }));
import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { CodexMcpValuesView } from '../../shared/codex-mcp-values';
import { clearAgentConfigCache } from '../services/agent-config';
import { registerAgentSettingsHandlers } from './agent-settings-handlers';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
let root: string, worktree: string, file: string, primary: string, handlers: Map<string, (...args: unknown[]) => Promise<unknown>>;
let sender: EventEmitter & { mainFrame: { processId?: number; routingId?: number; url: string }; isDestroyed(): boolean; getType(): string }, event: { sender: typeof sender; senderFrame: object };
const raw = '# keep model and comments\nmodel="private-model"\n[mcp_servers.a]\ncommand="node" # retained\nfuture={x=1}\n';
const changes = [{ id: JSON.stringify(['mcp_servers', 'a', 'command']), value: '"new"' }];
beforeEach(async () => {
  vi.clearAllMocks(); installTestHostEntryUrl(); state.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-ipc-')));
  root = path.join(state.home, 'project'); worktree = path.join(root, 'agent'); primary = path.join(root, '.clubhouse/agents.json'); file = path.join(worktree, '.codex/config.toml');
  await fs.mkdir(path.dirname(primary), { recursive: true }); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.mkdir(path.join(state.home, '.clubhouse-dev'));
  await fs.writeFile(path.join(state.home, '.clubhouse-dev/projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01' }] }));
  await fs.writeFile(primary, JSON.stringify([{ id: 'agent', name: 'Saved agent', color: 'blue', createdAt: '2026-01-01', worktreePath: worktree, orchestrator: 'codex-cli' }]));
  await fs.writeFile(file, raw); state.running = false; state.provider = 'codex-cli'; clearAgentConfigCache();
  state.resolve.mockImplementation(async () => ({ id: state.provider, conventions: { settingsFormat: 'toml', mcpConfigFile: '.codex/config.toml' } }));
  handlers = new Map(); vi.mocked(ipcMain.handle).mockImplementation((name, handler) => { handlers.set(name, handler as never); });
  registerAgentSettingsHandlers(); sender = Object.assign(new EventEmitter(), { mainFrame: { processId: 1, routingId: 2, url: TEST_HOST_ENTRY_URL }, isDestroyed: () => false, getType: () => 'window' }); event = { sender, senderFrame: sender.mainFrame };
});
afterEach(async () => { sender.emit('destroyed'); clearAgentConfigCache(); vi.restoreAllMocks(); await fs.rm(state.home, { recursive: true, force: true }); });
const read = (work = worktree, agent = 'agent') => handlers.get(IPC.AGENT.READ_CODEX_MCP_VALUES)!(event, work, root, agent) as Promise<CodexMcpValuesView>;
const save = (token: string, patch: unknown = changes, other = event) => handlers.get(IPC.AGENT.SAVE_CODEX_MCP_VALUES)!(other, token, patch) as Promise<{ status: string }>;
it('writes only the original registered Codex MCP target and accepts no caller destination', async () => {
  const view = await read(); expect(await save(view.token)).toEqual({ status: 'saved' });
  expect(await fs.readFile(file, 'utf8')).toBe(raw.replace('"node"', '"new"'));
  expect(await save(view.token)).toEqual({ status: 'read_retired' });
});
it.each(['provider', 'wrong-agent', 'wrong-root', 'subframe'])('refuses %s before source mutation', async kind => {
  if (kind === 'provider') state.provider = 'claude-code'; if (kind === 'subframe') event.senderFrame = {};
  await expect(async () => read(kind === 'wrong-root' ? root : worktree, kind === 'wrong-agent' ? 'other' : 'agent')).rejects.toThrow();
  expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
it('keeps read tokens private to their original physical document and retires same-frame navigation', async () => {
  const view = await read(), otherSender = Object.assign(new EventEmitter(), { mainFrame: { url: TEST_HOST_ENTRY_URL }, isDestroyed: () => false, getType: () => 'window' });
  expect(await save(view.token, changes, { sender: otherSender, senderFrame: otherSender.mainFrame } as typeof event)).toEqual({ status: 'read_retired' });
  sender.emit('did-start-navigation'); expect(await save(view.token)).toEqual({ status: 'read_retired' }); expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
it('refuses a pending read after document navigation before any token can publish', async () => {
  let release!: () => void;
  state.resolve.mockImplementationOnce(async () => { await new Promise<void>(r => { release = r; }); return { id: 'codex-cli', conventions: { settingsFormat: 'toml', mcpConfigFile: '.codex/config.toml' } }; });
  const pending = read(), refused = expect(pending).rejects.toThrow(); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  sender.emit('did-start-navigation'); release(); await refused; expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
it('allows reading while running but refuses writes at the host boundary', async () => {
  state.running = true; const view = await read(); expect(await save(view.token)).toEqual({ status: 'stale' }); expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
it('rechecks running state after native async staging begins', async () => {
  const view = await read(), open = fs.open;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => { const output = await open(...args); state.running = true; return output; });
  expect((await save(view.token)).status).toBe('stale'); expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
it('rejects a same-ID provider/config change after original read', async () => {
  const view = await read(); const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows[0].orchestrator = 'claude-code'; await fs.writeFile(primary, JSON.stringify(rows)); state.provider = 'claude-code';
  expect(await save(view.token)).toEqual({ status: 'stale' }); expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
it('refuses injected paths, fields and malformed changes without an effect', async () => {
  const view = await read(); expect(await save(view.token, [{ ...changes[0], path: '/private/config' }])).toEqual({ status: 'not_applied' }); expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
it.each(['did-start-navigation', 'destroyed'])('retires the original native save during staging on %s', async name => {
  const view = await read(), open = fs.open;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => { const out = await open(...args); sender.emit(name); return out; });
  expect((await save(view.token)).status).toBe('stale'); expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
it('does not refresh away an original expected-content conflict before saving', async () => {
  const view = await read(), edited = raw + '# external change\n'; await fs.writeFile(file, edited);
  expect((await save(view.token)).status).toBe('stale'); expect(await fs.readFile(file, 'utf8')).toBe(edited);
});
it.each(['env', 'http_headers', 'env_http_headers'])('never publishes stored %s values and preserves them byte-for-byte during unrelated edits', async container => {
  const original = raw + `${container} = { API_TOKEN = 'REVIEW_EXISTING_SECRET' } # preserve exact spelling\n`; await fs.writeFile(file, original);
  const view = await read(), secret = view.values.find(value => value.path[2] === container)!;
  expect(JSON.stringify(view)).not.toContain('REVIEW_EXISTING_SECRET');
  expect(secret).toMatchObject({ value: '', replaceOnly: true, editable: true });
  expect(await save(view.token)).toEqual({ status: 'saved' });
  expect(await fs.readFile(file, 'utf8')).toBe(original.replace('"node"', '"new"'));
});
it.each(['env', 'http_headers', 'env_http_headers'])('replaces an explicitly changed %s value while keeping the original private', async container => {
  const original = raw + `${container} = { API_TOKEN = 'REVIEW_EXISTING_SECRET' }\n`; await fs.writeFile(file, original);
  const view = await read(), value = view.values.find(value => value.path[2] === container)!;
  expect(JSON.stringify(view)).not.toContain('REVIEW_EXISTING_SECRET');
  expect(await save(view.token, [{ id: value.id, value: '"replacement-value"' }])).toEqual({ status: 'saved' });
  expect(await fs.readFile(file, 'utf8')).toBe(original.replace("'REVIEW_EXISTING_SECRET'", '"replacement-value"'));
  const fresh = await read(); expect(JSON.stringify(fresh)).not.toContain('replacement-value'); expect(JSON.stringify(fresh)).not.toContain('REVIEW_EXISTING_SECRET');
});
it('keeps a completely untouched private value and never saves a mask placeholder', async () => {
  const original = raw + 'env={API_TOKEN="REVIEW_EXISTING_SECRET"}\n'; await fs.writeFile(file, original);
  const view = await read(); expect(await save(view.token, [])).toEqual({ status: 'unchanged' }); expect(await fs.readFile(file, 'utf8')).toBe(original);
});
