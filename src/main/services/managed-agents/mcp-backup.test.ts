import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { backupMcpFile, hasMcpFileToKeep, MCP_BACKUP_DIR, mcpBackupPath } from './mcp-backup';

const json = { settingsFormat: 'json', mcpConfigFile: '.mcp.json' } as const;
let root: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-backup-')));
});

afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

describe('MCP backup', () => {
  it('uses the excluded folder and forward slashes even for Windows paths', () => {
    expect(MCP_BACKUP_DIR).toBe('.clubhouse-before-managed');
    expect(mcpBackupPath(json)).toBe('.clubhouse-before-managed/.mcp.json');
    expect(mcpBackupPath({ mcpConfigFile: '.agents\\mcp_config.json' }))
      .toBe('.clubhouse-before-managed/.agents/mcp_config.json');
    expect(mcpBackupPath({ mcpConfigFile: '.agents\\local\\mcp_config.json' }))
      .toBe('.clubhouse-before-managed/.agents/local/mcp_config.json');
  });

  it('skips existing TOML-provider files and empty config paths', async () => {
    fs.writeFileSync(path.join(root, json.mcpConfigFile), 'original');
    const toml = { ...json, settingsFormat: 'toml' } as const;
    const empty = { ...json, mcpConfigFile: '' };
    for (const conv of [toml, empty]) {
      expect(await hasMcpFileToKeep(root, conv)).toBe(false);
      expect(await backupMcpFile(root, conv)).toBeNull();
    }
    expect(fs.existsSync(path.join(root, MCP_BACKUP_DIR))).toBe(false);
  });

  it('creates no backup folder for a missing file or a directory', async () => {
    expect(await hasMcpFileToKeep(root, json)).toBe(false);
    expect(await backupMcpFile(root, json)).toBeNull();
    fs.mkdirSync(path.join(root, json.mcpConfigFile));
    expect(await hasMcpFileToKeep(root, json)).toBe(false);
    expect(await backupMcpFile(root, json)).toBeNull();
    expect(fs.existsSync(path.join(root, MCP_BACKUP_DIR))).toBe(false);
  });

  it('copies a nested config byte for byte and keeps the source in place', async () => {
    const conv = { mcpConfigFile: path.join('.agents', 'mcp_config.json') };
    fs.mkdirSync(path.join(root, '.agents'));
    const source = path.join(root, conv.mcpConfigFile);
    const bytes = Buffer.from('\ufeff{}\r\n', 'utf16le');
    fs.writeFileSync(source, bytes);

    expect(await hasMcpFileToKeep(root, conv)).toBe(true);
    const relative = '.clubhouse-before-managed/.agents/mcp_config.json';
    expect(await backupMcpFile(root, conv)).toBe(relative);
    expect(fs.readFileSync(path.join(root, relative))).toEqual(bytes);
    expect(fs.readFileSync(source)).toEqual(bytes);
  });

  it('uses the unsuffixed path when the backup folder contains only another config', async () => {
    const folder = path.join(root, MCP_BACKUP_DIR);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'other.json'), 'unrelated');
    fs.writeFileSync(path.join(root, json.mcpConfigFile), 'current');
    expect(await backupMcpFile(root, json)).toBe('.clubhouse-before-managed/.mcp.json');
    expect(fs.readFileSync(path.join(folder, '.mcp.json'), 'utf8')).toBe('current');
    expect(fs.readFileSync(path.join(folder, 'other.json'), 'utf8')).toBe('unrelated');
  });

  it('preserves the first copy and timestamps the next one', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1700000000123);
    const source = path.join(root, json.mcpConfigFile);
    const first = '.clubhouse-before-managed/.mcp.json';
    fs.writeFileSync(source, 'first');
    expect(await backupMcpFile(root, json)).toBe(first);
    fs.writeFileSync(source, 'second');
    expect(await backupMcpFile(root, json)).toBe(`${first}.1700000000123`);
    expect(fs.readFileSync(path.join(root, first), 'utf8')).toBe('first');
    expect(fs.readFileSync(path.join(root, `${first}.1700000000123`), 'utf8')).toBe('second');
    expect(fs.readFileSync(source, 'utf8')).toBe('second');
  });
});
