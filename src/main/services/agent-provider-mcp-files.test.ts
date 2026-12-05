/** Disposable provider files and inert target/authority callbacks. No provider/agent startup or real configuration. */
import { removeTestTempDir } from '../../../test/temp-dir';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() } }));
vi.mock('./agent-provider-mcp-target', () => ({ captureAgentProviderMcpTarget: () => { throw new Error('Use modeled target dependency'); } }));
vi.mock('./agent-transition', () => ({ withAgentTransition: (_id: string, action: () => unknown) => action() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs', async original => { const real = await original<typeof import('fs')>(); return { ...real, mkdirSync: vi.fn(real.mkdirSync), linkSync: vi.fn(real.linkSync), renameSync: vi.fn(real.renameSync) }; });
vi.mock('fs/promises', async original => { const real = await original<typeof import('fs/promises')>(); return { ...real, open: vi.fn(real.open) }; });
import { captureAgentProviderMcpFile, type ProviderMcpFileDeps } from './agent-provider-mcp-files';
import { getMcpShadowWarning } from './agent-settings-service';
import { MISSING_PROVIDER_MCP_JSON, AGENT_PROVIDER_MCP_LIMITS } from '../../shared/remote-agent-provider-mcp';
import { createAnnexAgentProviderMcp } from './annex-agent-provider-mcp-host';
const realFs = await vi.importActual<typeof import('fs')>('fs'), real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
let root: string, file: string, external: string, live: boolean, targetLive: boolean, running: boolean, deps: ProviderMcpFileDeps;
const content = (value = 'command') => JSON.stringify({ mcpServers: { ordinary: { command: value, args: ['--inert'] } } });
const current = () => { if (!live) throw new Error('original_authority_retired'); };
beforeEach(async () => {
  root = await real.realpath(await real.mkdtemp(path.join(os.tmpdir(), 'provider-mcp-native-'))); external = root + '-external'; file = path.join(root, '.github', 'mcp.json');
  await real.mkdir(path.dirname(file)); await real.writeFile(file, content()); live = targetLive = true; running = false;
  const target = () => { if (!targetLive) throw new Error('target_changed'); };
  deps = { capture: vi.fn(async () => ({ root, project: { id: 'project', path: root }, agent: { id: 'selected', createdAt: 'original', orchestrator: 'copilot-cli' },
    provider: { id: 'copilot-cli', conventions: { mcpConfigFile: '.github/mcp.json', configDir: '.github' } }, scope: 'agent-worktree', current: target, publicationCurrent: target, running: () => running, close: vi.fn(async () => {}) })) as unknown as ProviderMcpFileDeps['capture'],
    transition: vi.fn(async (_id, action) => action()) as ProviderMcpFileDeps['transition'], warning: getMcpShadowWarning };
  vi.mocked(fs.mkdirSync).mockImplementation(realFs.mkdirSync); vi.mocked(fs.linkSync).mockImplementation(realFs.linkSync); vi.mocked(fs.renameSync).mockImplementation(realFs.renameSync); vi.mocked(fsp.open).mockImplementation(real.open);
});
afterEach(async () => { await removeTestTempDir(root); await removeTestTempDir(external); });
const capture = () => captureAgentProviderMcpFile(root, 'selected', current, deps);
it('edits full provider-local JSON over 32 KiB without changing another provider file or executing a server', async () => {
  const large = content('x'.repeat(48 * 1024)); await real.writeFile(file, large); await real.writeFile(path.join(root, '.mcp.json'), content('other provider'));
  const source = await capture();
  try { expect(source.content).toBe(large); expect(source.provider).toBe('copilot-cli'); expect(source.relative).toBe('.github/mcp.json');
    expect(await source.replace(content('y'.repeat(64 * 1024)), () => {})).toMatchObject({ saved: true, created: false, cleanupFailed: false });
    expect(await real.readFile(file, 'utf8')).toBe(content('y'.repeat(64 * 1024))); expect(await real.readFile(path.join(root, '.mcp.json'), 'utf8')).toBe(content('other provider'));
  } finally { await source.close(); }
});
it.each(['parents-missing', 'leaf-missing'] as const)('uses the exact local default and exclusively creates a genuinely %s definition', async mode => {
  await real.rm(mode === 'parents-missing' ? path.dirname(file) : file, { recursive: true }); const source = await capture();
  try { expect(source.missing).toBe(true); expect(source.content).toBe(MISSING_PROVIDER_MCP_JSON);
    expect(await source.replace(content('human choice'), () => {})).toEqual({ saved: true, created: true, cleanupFailed: false });
    expect(await real.readFile(file, 'utf8')).toBe(content('human choice')); expect(() => source.publicationCurrent()).toThrow();
  } finally { await source.close(); }
});
it('preserves invalid source JSON for repair, validates replacement before any new file or directory, and exposes no private parser value', async () => {
  await real.writeFile(file, '{ broken original'); const source = await capture();
  try { expect(source.content).toBe('{ broken original');
    const error = await source.replace('{"mcpServers":{"PRIVATE_SERVER_NAME":{"command":1}}}', () => {}).catch(value => value);
    expect(String(error)).toBe('Error: agent_provider_mcp_invalid_json'); expect(fs.renameSync).not.toHaveBeenCalled(); expect(fsp.open).toHaveBeenCalledOnce();
    expect(await source.replace(content('repair'), () => {})).toMatchObject({ saved: true });
  } finally { await source.close(); }
});
it('refuses encoded oversize below 256 KiB raw before staging, and refuses a too-large primary before reading', async () => {
  const source = await capture();
  try { vi.mocked(fsp.open).mockClear(); const encodedLarge = content('"'.repeat(90 * 1024)); expect(Buffer.byteLength(encodedLarge)).toBeLessThan(AGENT_PROVIDER_MCP_LIMITS.encodedBytes);
    await expect(source.replace(encodedLarge, () => {})).rejects.toThrow('agent_provider_mcp_too_large'); expect(fsp.open).not.toHaveBeenCalled(); expect(fs.mkdirSync).not.toHaveBeenCalled(); expect(fs.renameSync).not.toHaveBeenCalled();
  } finally { await source.close(); }
  await real.writeFile(file, 'a'.repeat(AGENT_PROVIDER_MCP_LIMITS.encodedBytes + 1)); await expect(capture()).rejects.toThrow('agent_provider_mcp_too_large'); expect(fsp.open).not.toHaveBeenCalled();
});
it.each(['authority', 'target', 'running', 'file'] as const)('refuses %s drift before native staging with zero primary mutation', async kind => {
  const source = await capture(); vi.mocked(fsp.open).mockClear();
  try { if (kind === 'authority') live = false; if (kind === 'target') targetLive = false; if (kind === 'running') running = true; if (kind === 'file') await real.writeFile(file, content('intervening'));
    await expect(source.replace(content('never'), () => {})).rejects.toMatchObject({ fileWritten: false, directoriesCreated: false }); expect(fsp.open).not.toHaveBeenCalled(); expect(fs.renameSync).not.toHaveBeenCalled();
  } finally { await source.close(); }
});
it('leaves an exclusively created directory but no file when original authority retires during mkdir', async () => {
  await real.rm(path.dirname(file), { recursive: true }); const source = await capture();
  vi.mocked(fs.mkdirSync).mockImplementation((...args) => { const answer = realFs.mkdirSync(...args); live = false; return answer; });
  try { await expect(source.replace(content('never'), () => {})).rejects.toMatchObject({ code: 'agent_provider_mcp_directory_created_file_unwritten', directoriesCreated: true, fileWritten: false });
    expect(await real.readdir(path.dirname(file))).toEqual([]); expect(fs.linkSync).not.toHaveBeenCalled();
  } finally { await source.close(); }
});
it('retains a directory-only partial in the actual host receipt and never replays it from status or duplicate submit', async () => {
  await real.rm(path.dirname(file), { recursive: true });
  const service = createAnnexAgentProviderMcp({ projects: async () => ({ readable: true, projects: [{ id: 'project', path: root }] }) as never,
    capture: (_path, agentId, authorized) => captureAgentProviderMcpFile(root, agentId, authorized, deps) });
  const target = { projectId: 'project', agentId: 'selected' };
  try {
    const read = await service.read(target, 'original human', current), review = await service.operations.admit('original human', { target, revision: read.data.revision, content: content('never') }, current);
    vi.mocked(fs.mkdirSync).mockImplementation((...args) => { const answer = realFs.mkdirSync(...args); live = false; return answer; });
    const commit = { operation: review.data.operation, admission: review.data.admission }; let work: Promise<void> | undefined;
    await service.operations.submit('original human', commit, current, pending => { work = pending; }); await work;
    const receipt = service.operations.status('original human', commit.operation, () => {});
    expect(receipt).toMatchObject({ state: 'settled', applied: null, error: 'agent_provider_mcp_directory_created_file_unwritten', result: { saved: false, directoriesCreated: true, fileWritten: false } });
    expect(await service.operations.submit('original human', commit, () => {})).toEqual(receipt); expect(fs.mkdirSync).toHaveBeenCalledOnce(); expect(fs.linkSync).not.toHaveBeenCalled();
    expect(await real.readdir(path.dirname(file))).toEqual([]);
  } finally { service.operations.close(); }
});
it('preserves a leaf that appears after directory creation without overwriting it', async () => {
  await real.rm(path.dirname(file), { recursive: true }); const source = await capture();
  vi.mocked(fs.mkdirSync).mockImplementation((...args) => { const answer = realFs.mkdirSync(...args); realFs.writeFileSync(file, 'appeared human file'); return answer; });
  try { await expect(source.replace(content('never'), () => {})).rejects.toMatchObject({ directoriesCreated: true, fileWritten: false }); expect(await real.readFile(file, 'utf8')).toBe('appeared human file'); expect(fs.linkSync).not.toHaveBeenCalled(); }
  finally { await source.close(); }
});
it('exclusively refuses an appearing target at native link dispatch and retains its bytes', async () => {
  await real.rm(file); const source = await capture();
  vi.mocked(fs.linkSync).mockImplementation((from, to) => { realFs.writeFileSync(to, 'external file'); realFs.linkSync(from, to); });
  try { await expect(source.replace(content('never'), () => {})).rejects.toMatchObject({ directoriesCreated: false, fileWritten: false }); expect(await real.readFile(file, 'utf8')).toBe('external file'); }
  finally { await source.close(); }
});
it('checks staged identity after the native fence, so observed temp drift is determinately not applied', async () => {
  const source = await capture();
  try { await expect(source.replace(content('never'), () => {
    const temporary = realFs.readdirSync(path.dirname(file)).find(name => name.startsWith('.clubhouse-mcp-'))!; realFs.writeFileSync(path.join(path.dirname(file), temporary), 'changed stage');
  })).rejects.toMatchObject({ code: 'agent_provider_mcp_changed', directoriesCreated: false, fileWritten: false }); expect(await real.readFile(file, 'utf8')).toBe(content()); expect(fs.renameSync).not.toHaveBeenCalled(); }
  finally { await source.close(); }
});
it('keeps an actual replacement followed by syscall failure indeterminate and redacts the native message', async () => {
  const source = await capture(); vi.mocked(fs.renameSync).mockImplementation((from, to) => { realFs.renameSync(from, to); throw new Error('PRIVATE_MCP_VALUE /private/native'); });
  try { const error = await source.replace(content('applied'), () => {}).catch(value => value); expect(error).toMatchObject({ code: 'agent_provider_mcp_outcome_unknown', fileWritten: null }); expect(String(error)).not.toContain('PRIVATE_MCP'); expect(await real.readFile(file, 'utf8')).toBe(content('applied')); }
  finally { await source.close(); }
});
it.skipIf(process.platform === 'win32').each(['symlink', 'hardlink'] as const)('refuses a %s primary without reading or modifying its external bytes', async kind => {
  await real.writeFile(external, content('external')); await real.rm(file); if (kind === 'symlink') await real.symlink(external, file); else await real.link(external, file);
  await expect(capture()).rejects.toThrow('agent_provider_mcp_linked_file'); expect(fsp.open).not.toHaveBeenCalled(); expect(await real.readFile(external, 'utf8')).toBe(content('external'));
});
it('uses the exact local Copilot warning and retires the original shadow witness at publication', async () => {
  const shadow = path.join(root, '.mcp.json'); await real.writeFile(shadow, content('shadow')); const source = await capture();
  try { expect(source.warning).toBe(await getMcpShadowWarning(root, { mcpConfigFile: '.github/mcp.json' } as never)); await real.writeFile(shadow, content('changed shadow')); expect(source.publicationCurrent).toThrow('agent_provider_mcp_changed'); await expect(source.replace(content('never'), () => {})).rejects.toThrow(); expect(fs.renameSync).not.toHaveBeenCalled(); }
  finally { await source.close(); }
});
it.skipIf(process.platform === 'win32')('withholds cleanup after ancestor replacement instead of following it outside the original folder', async () => {
  const source = await capture(); await real.mkdir(external); await real.writeFile(path.join(external, 'mcp.json'), 'external bytes');
  try { await expect(source.replace(content('never'), () => { realFs.renameSync(path.dirname(file), path.dirname(file) + '-old'); realFs.symlinkSync(external, path.dirname(file)); })).rejects.toMatchObject({ fileWritten: false, cleanupFailed: true }); expect(await real.readFile(path.join(external, 'mcp.json'), 'utf8')).toBe('external bytes'); expect(fs.renameSync).not.toHaveBeenCalled(); }
  finally { await source.close(); }
});

it('reports withheld cleanup when a created stage cannot be identified, without claiming a primary write', async () => {
  const source = await capture();
  vi.mocked(fsp.open).mockImplementation(async (...args) => {
    const handle = await real.open(...args); vi.spyOn(handle, 'stat').mockRejectedValueOnce(new Error('PRIVATE_STAT_VALUE')); return handle;
  });
  try {
    const error = await source.replace(content('never'), () => {}).catch(value => value);
    expect(error).toMatchObject({ directoriesCreated: false, fileWritten: false, cleanupFailed: true });
    expect(String(error)).not.toContain('PRIVATE_STAT_VALUE'); expect(await real.readFile(file, 'utf8')).toBe(content()); expect(fs.renameSync).not.toHaveBeenCalled();
  } finally { await source.close(); }
});

const toml = '# keep comments\nmodel="saved"\n[mcp_servers.native]\ncommand="original" # suffix\n';
async function codexFile() {
  const native = await deps.capture(root, 'selected');
  vi.mocked(deps.capture).mockResolvedValue({ ...native, provider: { ...native.provider, id: 'codex-cli', conventions: { ...native.provider.conventions, mcpConfigFile: '.codex/config.toml', settingsFormat: 'toml' } } });
  file = path.join(root, '.codex', 'config.toml'); await real.mkdir(path.dirname(file)); await real.writeFile(file, toml);
}
it('rechecks the exact primary digest at the final Codex rename fence even if metadata appears unchanged', async () => {
  await codexFile(); const source = await capture(), original = realFs.lstatSync(file, { bigint: true });
  let lstat: ReturnType<typeof vi.spyOn> | undefined, fstat: ReturnType<typeof vi.spyOn> | undefined;
  try {
    await expect(source.replace(toml.replace('original', 'approved'), () => {
      realFs.writeFileSync(file, toml.replace('original', 'external'));
      lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(((name: fs.PathLike, options: unknown) => String(name) === file && options ? original : realFs.lstatSync(name, options as never)) as typeof fs.lstatSync);
      fstat = vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options: unknown) => {
        const value = realFs.fstatSync(fd, options as never); return value.ino === original.ino ? original : value;
      }) as typeof fs.fstatSync);
    })).rejects.toMatchObject({ code: 'agent_provider_mcp_changed', fileWritten: false });
    expect(fs.renameSync).not.toHaveBeenCalled(); expect(await real.readFile(file, 'utf8')).toBe(toml.replace('original', 'external'));
  } finally { lstat?.mockRestore(); fstat?.mockRestore(); await source.close(); }
});
it('enforces the same encoded 256 KB cap for Codex reads and proposals before staging', async () => {
  await codexFile(); const source = await capture(); vi.mocked(fsp.open).mockClear();
  try {
    const next = toml.replace('original', '\\"'.repeat(90 * 1024));
    await expect(source.replace(next, () => {})).rejects.toThrow('agent_provider_mcp_too_large'); expect(fsp.open).not.toHaveBeenCalled();
    expect(fs.renameSync).not.toHaveBeenCalled();
  } finally { await source.close(); }
  await real.writeFile(file, '#'.repeat(AGENT_PROVIDER_MCP_LIMITS.encodedBytes + 1));
  await expect(capture()).rejects.toThrow('agent_provider_mcp_too_large'); expect(fsp.open).not.toHaveBeenCalled();
});
it.each(['symlink', 'hardlink', 'parent-link'] as const)('refuses Codex %s paths without opening or modifying their target', async kind => {
  if (kind !== 'hardlink' && process.platform === 'win32') return; // Windows symlinks require a host privilege.
  await codexFile(); await real.writeFile(external, toml); await real.rm(file);
  if (kind === 'hardlink') await real.link(external, file);
  else if (kind === 'symlink') await real.symlink(external, file);
  else { await real.rm(path.dirname(file), { recursive: true }); await real.mkdir(external + '-dir'); await real.writeFile(path.join(external + '-dir', 'config.toml'), toml); await real.symlink(external + '-dir', path.dirname(file), 'dir'); }
  vi.mocked(fsp.open).mockClear();
  try { await expect(capture()).rejects.toThrow('agent_provider_mcp_linked_file'); expect(fsp.open).not.toHaveBeenCalled(); expect(await real.readFile(external, 'utf8')).toBe(toml); }
  finally { await real.rm(external + '-dir', { recursive: true, force: true }); }
});
