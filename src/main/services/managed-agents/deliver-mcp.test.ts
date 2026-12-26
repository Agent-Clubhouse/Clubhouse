import * as fs from 'node:fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { ANTIGRAVITY_PATHS } from '../../../shared/providers/antigravity';
import { AntigravityMcpConfigError, CLUBHOUSE_MCP_SERVER_NAME } from '../../orchestrators/antigravity/mcp-config';
import { memoryReceiptStore, setAntigravityReceiptStore } from '../../orchestrators/antigravity/workspace-json';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { withRemoteManagementAuthority } from '../remote-management-authority';
import { mergeAntigravityMcp, planAntigravityMcpMerge, writeMcpFile } from './deliver-mcp';
import { ManagedStartRefused } from './start-refused';

vi.mock('fs/promises', async original => ({ ...await original<typeof import('fs/promises')>() }));
vi.mock('os', async original => ({ ...await original<typeof import('os')>() }));

const servers = { docs: { command: 'node', args: ['docs.js'] } };
let home: string, worktree: string;

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-')));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  worktree = path.join(home, '.gemini-other');
  fs.mkdirSync(worktree);
});
afterEach(() => { removeTestTempDirSync(home); });

describe('writeMcpFile', () => {
  const mcpConfigFile = 'config/nested\\servers.json';

  function delivery(settingsFormat: 'json' | 'toml') {
    const provider = { conventions: { mcpConfigFile, settingsFormat } } as OrchestratorProvider;
    const verify = vi.fn(async () => {});
    const record = vi.fn(async () => {});
    const check = vi.fn();
    const mkdir = vi.spyOn(fsp, 'mkdir');
    const write = vi.spyOn(fsp, 'writeFile');
    const run = () => withRemoteManagementAuthority(check, () => writeMcpFile(worktree, provider, servers, { verify, record }));
    return { run, verify, record, check, mkdir, write };
  }

  it('does nothing for TOML providers', async () => {
    const { run, ...effects } = delivery('toml');
    await run();
    for (const effect of Object.values(effects)) expect(effect).not.toHaveBeenCalled();
  });

  it('checks both boundaries in order and records the exact JSON bytes under the portable path', async () => {
    const { run, verify, record, check, mkdir, write } = delivery('json');
    const file = path.join(worktree, mcpConfigFile);
    const content = JSON.stringify({ mcpServers: servers }, null, 2);
    await run();
    expect(mkdir).toHaveBeenCalledExactlyOnceWith(path.dirname(file), { recursive: true });
    expect(write).toHaveBeenCalledExactlyOnceWith(file, content, 'utf-8');
    expect(fs.readFileSync(file, 'utf8')).toBe(content);
    expect(record).toHaveBeenCalledExactlyOnceWith('config/nested/servers.json', content);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledTimes(2);
    const [first, second] = verify.mock.invocationCallOrder;
    const [before, after] = check.mock.invocationCallOrder;
    const order = [first, before, ...mkdir.mock.invocationCallOrder, after, second,
      ...write.mock.invocationCallOrder, ...record.mock.invocationCallOrder];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('does not recreate a removed worktree or record an unverified write', async () => {
    const { run, verify, mkdir, record, write } = delivery('json');
    const gone = new Error('gone');
    verify.mockRejectedValueOnce(gone);
    await expect(run()).rejects.toBe(gone);
    expect(mkdir).not.toHaveBeenCalled();
    verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(gone);
    await expect(run()).rejects.toBe(gone);
    expect(write).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('stops before writing if authority was revoked while making the folder', async () => {
    const { run, check, write, record } = delivery('json');
    const revoked = new Error('authority changed');
    check.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw revoked; });
    await expect(run()).rejects.toBe(revoked);
    expect(write).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });
});

describe('Antigravity MCP', () => {
  let dir: string, file: string;
  beforeEach(() => {
    dir = path.join(worktree, ANTIGRAVITY_PATHS.configDir);
    file = path.join(worktree, ANTIGRAVITY_PATHS.mcpConfig);
    const previous = setAntigravityReceiptStore(memoryReceiptStore());
    const handles: fsp.FileHandle[] = [];
    vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      const handle = await fs.promises.open(...args);
      handles.push(handle);
      return handle;
    });
    return async () => {
      setAntigravityReceiptStore(previous);
      const leaked = handles.filter(handle => handle.fd !== -1);
      for (const handle of leaked) await handle.close();
      expect(leaked).toHaveLength(0);
    };
  });

  const plan = () => planAntigravityMcpMerge(worktree, servers);

  async function refused(work: Promise<void>, code: AntigravityMcpConfigError['code'], reason: string) {
    const error = await work.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ManagedStartRefused);
    const cause = (error as ManagedStartRefused).cause;
    expect(cause).toBeInstanceOf(AntigravityMcpConfigError);
    expect(cause).toMatchObject({ code, message: expect.stringContaining(reason) });
    expect(error).toMatchObject({
      code: 'antigravity_mcp_' + code, message: (cause as Error).message + ' The agent did not start.',
    });
  }

  it('rejects the reserved server before looking up the worktree', async () => {
    const lookup = vi.spyOn(fsp, 'realpath');
    await refused(planAntigravityMcpMerge(worktree, { [CLUBHOUSE_MCP_SERVER_NAME]: {} }), 'collision', '"clubhouse"');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('resolves aliases on both sides of the profile boundary', async () => {
    const profile = path.join(home, 'profile');
    const target = path.join(profile, 'project');
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(profile, path.join(home, '.gemini'), 'junction');
    worktree = path.join(home, 'alias');
    fs.symlinkSync(target, worktree, 'junction');
    await refused(plan(), 'unsafe_path', 'inside the Antigravity profile folder');
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it.each(['junction', 'file'])('refuses a %s in place of the config directory', async kind => {
    if (kind === 'junction') {
      const other = path.join(home, 'other');
      fs.mkdirSync(other);
      fs.symlinkSync(other, dir, 'junction');
    } else fs.writeFileSync(dir, 'plain');
    await refused(plan(), 'unsafe_path', '.agents is a link or not a folder');
  });

  it('short-circuits missing directories and files without creating them', async () => {
    const open = vi.mocked(fsp.open);
    await plan();
    expect(open).not.toHaveBeenCalled();
    expect(fs.readdirSync(worktree)).toEqual([]);
    fs.mkdirSync(dir);
    await plan();
    expect(open).toHaveBeenCalledExactlyOnceWith(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('maps ELOOP to an unsafe link without requiring permission to create file symlinks', async () => {
    fs.mkdirSync(dir);
    vi.mocked(fsp.open).mockRejectedValueOnce(Object.assign(new Error(), { code: 'ELOOP' }));
    await refused(plan(), 'unsafe_path', 'file is a link');
  });

  it.each(['lstat', 'open'] as const)('preserves unrelated %s errors', async operation => {
    fs.mkdirSync(dir);
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    vi.spyOn(fsp, operation).mockRejectedValueOnce(denied);
    await expect(plan()).rejects.toBe(denied);
  });

  it('closes a non-regular handle without reading it', async () => {
    fs.mkdirSync(dir);
    const close = vi.fn(), readFile = vi.fn();
    vi.mocked(fsp.open).mockResolvedValueOnce({
      stat: async () => ({ isFile: () => false }), readFile, close,
    } as unknown as fsp.FileHandle);
    await refused(plan(), 'unsafe_path', 'not a regular file');
    expect(readFile).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('leaves unparsable input in place', async () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(file, '{');
    await refused(plan(), 'unparsable', 'not valid JSON');
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
  });

  it('preflights ownership without writing and honors the receipt of a real merge', async () => {
    fs.mkdirSync(dir);
    const original = '{"mcpServers":{"personal":{"command":"keep"}}}';
    fs.writeFileSync(file, original);
    await plan();
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    await mergeAntigravityMcp(worktree, servers);
    const merged = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(merged)).toEqual({ mcpServers: { personal: { command: 'keep' }, ...servers } });
    await plan();
    expect(fs.readFileSync(file, 'utf8')).toBe(merged);
  });

  it('refuses unowned names during preflight and merge without changing user bytes', async () => {
    fs.mkdirSync(dir);
    const original = '{"mcpServers":{"docs":{"command":"user"}}}';
    fs.writeFileSync(file, original);
    await refused(plan(), 'ambiguous_ownership', '"docs"');
    await refused(mergeAntigravityMcp(worktree, servers), 'ambiguous_ownership', '"docs"');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });
});
