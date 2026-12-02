import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { CLI_CONFIG_MAX_BYTES, cliConfigSources, projectCliConfig, readCliConfigFile, readCliConfigScopes } from './cli-config-scopes';
import type { CliConfigProvider } from '../../shared/cli-config-scopes';
vi.mock('../orchestrators/shared', () => ({ cliStateDir: (_key: string, fallback: string) => path.join(root, fallback), launchEnvValue: () => undefined }));
vi.mock('../util/shell', () => ({ isShellEnvironmentCached: () => true }));
vi.mock('fs/promises', async original => ({ ...await original<typeof import('fs/promises')>() }));
let root: string;
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cli-scopes-'))); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });
const source = (name = 'settings.json', format: 'json' | 'jsonc' | 'toml' = 'json') => ({ file: path.join(root, name), format, scope: 'global' as const, owner: 'user' as const, readOnly: true as const, label: 'Global user configuration' });
const fixtures: { provider: CliConfigProvider; format: 'json' | 'toml' | 'jsonc'; raw: string; safe: string }[] = [
  { provider: 'claude-code', format: 'json', raw: JSON.stringify({ model: 'sk-secret-canary', theme: 'dark', env: { PRIVATE_ENV: 'ENV_CANARY' }, auth: { token: 'AUTH_CANARY' }, mcpServers: { private: { env: { SECRET: 'MCP_CANARY' } } }, hooks: { private: 'HOOK_CANARY' }, unknown: 'UNKNOWN_CANARY' }), safe: 'theme' },
  { provider: 'codex-cli', format: 'toml', raw: 'model="ghp_secret_canary"\npersonality="pragmatic"\n[env]\nPRIVATE_ENV="ENV_CANARY"\n[auth]\ntoken="AUTH_CANARY"\n[mcp_servers.private]\ncommand="MCP_CANARY"\n[hooks]\nprivate="HOOK_CANARY"\n[unknown]\nprivate="UNKNOWN_CANARY"\n', safe: 'personality' },
  { provider: 'copilot-cli', format: 'jsonc', raw: '{/* comment */"model":"Bearer private-canary","theme":"dark","env":{"PRIVATE_ENV":"ENV_CANARY"},"auth":{"token":"AUTH_CANARY"},"mcpServers":{"private":{"command":"MCP_CANARY"}},"hooks":{"private":"HOOK_CANARY"},"unknown":"UNKNOWN_CANARY",}', safe: 'theme' },
];
it.each(fixtures)('$provider: projects an explicit allowlist and redacts secrets before any renderer payload exists', async ({ provider, format, raw, safe }) => {
  const selected = source(format === 'toml' ? 'config.toml' : 'settings.json', format); await fs.writeFile(selected.file, raw);
  const before = await fs.stat(selected.file, { bigint: true }); const out = await readCliConfigFile(provider, selected);
  expect(out.state).toBe('ok'); expect(out.values.map(row => row.key)).toEqual(['model', safe]); expect(out.values[0]).toEqual({ key: 'model', value: '[redacted]' });
  const wire = JSON.stringify(out);
  for (const blocked of ['ENV_CANARY', 'AUTH_CANARY', 'MCP_CANARY', 'HOOK_CANARY', 'UNKNOWN_CANARY', 'sk-secret', 'ghp_secret', 'Bearer private', 'PRIVATE_ENV', 'mcpServers', 'mcp_servers', '"auth"', '"env"']) expect(wire).not.toContain(blocked);
  expect(out).toMatchObject({ scope: 'global', owner: 'user', readOnly: true, file: selected.file });
  expect(await fs.readFile(selected.file, 'utf8')).toBe(raw); expect((await fs.stat(selected.file, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
  expect(await fs.readdir(root)).toEqual([path.basename(selected.file)]);
});
it.each(['password=hunter2', 'https://user:pass@example.org', 'https://example.org?token=abc', 'github_pat_hidden', '-----BEGIN PRIVATE KEY-----', 'x'.repeat(50), 'secret', 'normal\nvalue'])('redacts secret-looking or control-bearing allowed values: %j', model => {
  expect(projectCliConfig('codex-cli', { model })).toEqual([{ key: 'model', value: '[redacted]' }]);
});
it('never traverses complex values even at allowed keys, or inherited/unknown keys', () => {
  const object = Object.assign(Object.create({ model: 'INHERITED' }), { theme: { auth: 'NESTED' }, unknown: 'UNKNOWN', env: 'ENV' });
  expect(projectCliConfig('claude-code', object)).toEqual([]);
  expect(projectCliConfig('codex-cli', { allowed_sandbox_modes: ['read-only', 'secret-canary'] })).toEqual([{ key: 'allowed_sandbox_modes', value: '[redacted]' }]);
});
it.each(['read-only\nprivate', 'read-only\rprivate', 'read-only\tprivate', 'read-only\u007fprivate'])('redacts controls in each original array string before serialization: %j', value => {
  expect(projectCliConfig('codex-cli', { allowed_sandbox_modes: [value] })).toEqual([{ key: 'allowed_sandbox_modes', value: '[redacted]' }]);
});
it.each(['claude-code', 'codex-cli', 'copilot-cli'] as const)('%s source inventory separates scopes and never selects credentials', provider => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    const sources = cliConfigSources(provider, { platform, claudeHome: '/user/claude', codexHome: '/user/codex', copilotHome: '/user/copilot', programFiles: '/programs', programData: '/data' });
    expect(sources.some(s => s.scope === 'managed' && s.owner === 'admin')).toBe(true); expect(sources.filter(s => s.scope === 'global')).toHaveLength(1);
    expect(sources.every(s => s.readOnly)).toBe(true);
    if (provider === 'copilot-cli') { expect(sources.map(s => path.basename(s.file))).toEqual(['managed-settings.json', 'settings.json']); expect(sources.map(s => s.file).join()).not.toMatch(/(?:auth|config\.json)/); }
    if (provider === 'codex-cli' && platform === 'win32') expect(sources).toHaveLength(3);
  }
});
it.each(['invalid', 'too-large', 'directory', 'missing', 'unsafe', 'invalid-utf8'] as const)('shows %s as an explicit empty failure state without recovering a backup', async state => {
  const selected = source();
  if (state === 'directory') await fs.mkdir(selected.file);
  else if (state === 'unsafe') { await fs.writeFile(path.join(root, 'target'), '{"model":"PRIVATE"}'); await fs.symlink(path.join(root, 'target'), selected.file); }
  else if (state !== 'missing') await fs.writeFile(selected.file, state === 'too-large' ? 'x'.repeat(CLI_CONFIG_MAX_BYTES + 1) : state === 'invalid-utf8' ? Buffer.from([0xff]) : '{PRIVATE_BAD_SOURCE');
  await fs.writeFile(selected.file + '.bak', '{"model":"BACKUP_PRIVATE"}');
  expect(await readCliConfigFile('claude-code', selected)).toMatchObject({ state: state === 'invalid-utf8' ? 'invalid' : state, values: [] });
});
it('pins source contents and refuses same-length edits during the bounded descriptor read', async () => {
  const selected = source(); await fs.writeFile(selected.file, '{"model":"old"}'); const open = fs.open;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
    const fd = await open(...args), read = fd.read.bind(fd);
    vi.spyOn(fd, 'read').mockImplementationOnce(async (...input: Parameters<typeof fd.read>) => {
      const result = await read(...input); await fs.writeFile(selected.file, '{"model":"new"}'); return result;
    }); return fd;
  });
  expect(await readCliConfigFile('claude-code', selected)).toMatchObject({ state: 'unreadable', values: [] });
});
it('refuses relative CLI roots instead of guessing a cwd', async () => {
  expect(await readCliConfigFile('codex-cli', { ...source(), file: 'relative/config.toml' })).toMatchObject({ state: 'unavailable', values: [] });
});
it('resolves the configured global settings file without opening Copilot auth state', async () => {
  const dir = path.join(root, '.copilot'); await fs.mkdir(dir); await fs.writeFile(path.join(dir, 'settings.json'), '{"model":"safe"}'); await fs.writeFile(path.join(dir, 'config.json'), 'DO_NOT_OPEN_AUTH');
  const open = vi.spyOn(fs, 'open'); const out = await readCliConfigScopes('copilot-cli');
  expect(out.scopes.find(s => s.scope === 'global')?.values).toEqual([{ key: 'model', value: '"safe"' }]);
  expect(open.mock.calls.some(args => String(args[0]).endsWith('/config.json'))).toBe(false);
});
