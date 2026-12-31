import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as readOnlyFile from './read-only-worktree-file';
import { cleanupStaleJsonInTomlConfigs, stripLegacyClubhouseBridgeToml } from './toml-config-cleanup';
import { MCP_CONFIG_MAX_BYTES } from './workspace-config-path';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const conventions = {
  configDir: '.codex',
  localInstructionsFile: 'AGENTS.md',
  legacyInstructionsFile: 'AGENTS.md',
  mcpConfigFile: '.codex/config.toml',
  localSettingsFile: 'config.toml',
  settingsFormat: 'toml' as const,
  skillsDir: 'skills',
  agentTemplatesDir: 'agents',
};

describe('bounded TOML launch cleanup', () => {
  let root: string;
  let workspace: string;
  let file: string;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(process.env.CLUBHOUSE_SCRATCH_DIR ?? os.tmpdir(), 'toml-cleanup-'));
    workspace = path.join(root, 'workspace');
    file = path.join(workspace, conventions.mcpConfigFile);
    await fsp.mkdir(path.dirname(file), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('removes stale JSON at the deduplicated path once', async () => {
    const read = vi.spyOn(readOnlyFile, 'readOnlyWorktreeFile');
    await fsp.writeFile(file, '  \n  {"mcpServers": {}}');
    await cleanupStaleJsonInTomlConfigs(workspace, conventions);
    expect(read).toHaveBeenCalledExactlyOnceWith(workspace, '.codex/config.toml', MCP_CONFIG_MAX_BYTES, { strictMissing: true });
    await expect(fsp.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['[{"test": true}]', '[mcp_servers.fixture]\ncommand = "fixture"'])('keeps files that do not begin with a JSON object', async (contents) => {
    await fsp.writeFile(file, contents);
    await cleanupStaleJsonInTomlConfigs(workspace, conventions);
    expect(await fsp.readFile(file, 'utf8')).toBe(contents);
  });

  it('handles an absent config', async () => {
    await cleanupStaleJsonInTomlConfigs(workspace, conventions);
    expect(await fsp.readdir(path.dirname(file))).toEqual([]);
  });

  it('keeps an oversized config even if it begins with a JSON object', async () => {
    const contents = '{"old":true}' + ' '.repeat(MCP_CONFIG_MAX_BYTES);
    await fsp.writeFile(file, contents);
    await cleanupStaleJsonInTomlConfigs(workspace, conventions);
    await expect(stripLegacyClubhouseBridgeToml(workspace, conventions)).resolves.toBe(false);
    expect(await fsp.readFile(file, 'utf8')).toBe(contents);
  });

  it('refuses a symlinked config file in both migrations', async () => {
    const target = path.join(root, 'outside.toml');
    const contents = '{"old":true}';
    await fsp.writeFile(target, contents);
    await fsp.symlink(target, file, 'file');
    await expect(cleanupStaleJsonInTomlConfigs(workspace, conventions)).rejects.toThrow('safely prepare a workspace config');
    await expect(stripLegacyClubhouseBridgeToml(workspace, conventions)).rejects.toThrow('safely prepare a workspace config');
    expect((await fsp.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fsp.readFile(target, 'utf8')).toBe(contents);
  });

  it('rechecks the parent before unlinking a config read earlier from a regular folder', async () => {
    const contents = '{"old":true}';
    await fsp.writeFile(file, contents);
    const moved = path.join(root, 'moved-config');
    const read = readOnlyFile.readOnlyWorktreeFile;
    vi.spyOn(readOnlyFile, 'readOnlyWorktreeFile').mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      await fsp.rename(path.dirname(file), moved);
      await fsp.symlink(moved, path.dirname(file), 'junction');
      return result;
    });
    await expect(cleanupStaleJsonInTomlConfigs(workspace, conventions)).rejects.toThrow('safely prepare a workspace config');
    expect(await fsp.readFile(path.join(moved, 'config.toml'), 'utf8')).toBe(contents);
  });
});
