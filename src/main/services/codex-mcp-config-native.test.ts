import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { readCodexMcpConfig, readMcpRawJson, writeMcpRawJson } from './agent-settings-service';
let root: string, file: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-passive-')); file = path.join(root, '.codex/config.toml'); await fs.mkdir(path.dirname(file)); });
afterEach(async () => { await removeTestTempDir(root); });
it('returns null for missing, preserves intentionally empty, and never recovers a backup', async () => {
  await fs.writeFile(file + '.bak', '[mcp_servers.backup]\ncommand="node"');
  expect(await readCodexMcpConfig(root)).toBeNull(); await expect(fs.stat(file)).rejects.toHaveProperty('code', 'ENOENT');
  await fs.writeFile(file, ''); expect(await readCodexMcpConfig(root)).toEqual({ format: 'toml', raw: '', validation: { ok: true, servers: {} } });
});
it.each(['# untouched\r\nmodel="saved"\r\n[mcp_servers.native]\r\ncommand="node"\r\nfuture={ mode="native" }\r\n', '# invalid original\n[mcp_servers.a]\ncommand=7\n', '# invalid TOML\nx="PRIVATE_SOURCE'])('retains native bytes/mtime and directory entries for valid or invalid content: %j', async raw => {
  await fs.writeFile(file, raw); const before = await fs.stat(file, { bigint: true }); const names = await fs.readdir(path.dirname(file));
  const result = await readCodexMcpConfig(root); expect(result?.raw).toBe(raw); expect(result?.format).toBe('toml');
  expect(result?.validation.ok).toBe(raw.includes('future='));
  const after = await fs.stat(file, { bigint: true }); expect(after.mtimeNs).toBe(before.mtimeNs); expect(await fs.readFile(file, 'utf8')).toBe(raw); expect(await fs.readdir(path.dirname(file))).toEqual(names);
});
it('fails on unreadable/directory and invalid UTF8 without substituting an empty document or exposing native errors', async () => {
  await fs.mkdir(file); await expect(readCodexMcpConfig(root)).rejects.toThrow('Could not read Codex TOML'); await fs.rmdir(file);
  await fs.writeFile(file, Buffer.from([0xff, 0xfe])); await expect(readCodexMcpConfig(root)).rejects.toThrow('Could not read Codex TOML'); expect(await fs.readFile(file)).toEqual(Buffer.from([0xff, 0xfe]));
});
it('keeps the existing JSON editor and JSON writes refused for Codex', async () => {
  const raw = '# retained\nmodel="saved"\n[mcp_servers.native]\ncommand="node"\n'; await fs.writeFile(file, raw);
  const conventions = { configDir: '.codex', skillsDir: 'skills', agentTemplatesDir: 'agents', mcpConfigFile: '.codex/config.toml', localSettingsFile: 'config.toml', settingsFormat: 'toml' as const };
  await expect(readMcpRawJson(root, conventions)).rejects.toThrow('non-JSON');
  expect((await writeMcpRawJson(root, '{"mcpServers":{}}', conventions)).ok).toBe(false); expect(await fs.readFile(file, 'utf8')).toBe(raw);
});
