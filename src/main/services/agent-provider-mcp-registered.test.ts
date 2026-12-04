/** Actual disposable registry/config/provider leases and native JSON, with inert runtime/authority. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
const fixture = vi.hoisted(() => ({ home: '', running: false, deny: vi.fn(() => { throw new Error('No external operation in registered MCP fixture'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: fixture.deny, execSync: fixture.deny, execFile: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', async () => ({ isAgentRunning: () => fixture.running,
  resolveOrchestrator: vi.fn(async (_path: string, id?: string) => (await import('../orchestrators')).getProvider(id || 'claude-code')) }));
import { registerBuiltinProviders, registerProvider, getProvider } from '../orchestrators';
import { CopilotCliProvider } from '../orchestrators/copilot-cli-provider';
import { clearAgentConfigCache, getDurableConfig } from './agent-config';
import { captureAgentProviderMcpFile } from './agent-provider-mcp-files';
import { createAnnexAgentProviderMcp } from './annex-agent-provider-mcp-host';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { MISSING_PROVIDER_MCP_JSON, isAgentProviderMcpReceipt } from '../../shared/remote-agent-provider-mcp';
import type { AnnexPeer } from '../../shared/types';
let root: string, worktree: string, primary: string, file: string, row: Record<string, unknown>;
const target = { projectId: 'project', agentId: 'selected' }, text = (command: string) => JSON.stringify({ mcpServers: { sample: { command } } });
const hosts = new Set<ReturnType<typeof createAnnexAgentProviderMcp>>();
const host = () => { const value = createAnnexAgentProviderMcp(); hosts.add(value); return value; };
beforeEach(async () => {
  fixture.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'registered-mcp-'))); root = path.join(fixture.home, 'project'); worktree = path.join(root, 'agent');
  primary = path.join(root, '.clubhouse', 'agents.json'); file = path.join(worktree, '.github', 'mcp.json');
  await fs.mkdir(path.dirname(primary), { recursive: true }); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  row = { id: 'selected', name: 'Named human agent', color: 'indigo', createdAt: '2026-01-01', orchestrator: 'copilot-cli', worktreePath: worktree };
  await fs.writeFile(primary, JSON.stringify([row])); await fs.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, orchestrator: 'claude-code', addedAt: '2026-01-01' }] }));
  await fs.writeFile(file, text('selected provider')); await fs.writeFile(path.join(worktree, '.mcp.json'), text('project-default namespace'));
  fixture.running = false; clearAgentConfigCache(); registerBuiltinProviders({ antigravity: true }); await getDurableConfig(root, 'selected');
});
afterEach(async () => { for (const item of hosts) item.operations.close(); hosts.clear(); clearAgentConfigCache(); await fs.rm(fixture.home, { recursive: true, force: true }); expect(fixture.deny).not.toHaveBeenCalled(); });
async function settled(owner: string, input: { operation: string; admission: string }, service: ReturnType<typeof host>) {
  let work: Promise<void> | undefined; await service.operations.submit(owner, { operation: input.operation, admission: input.admission }, () => {}, pending => { work = pending; }); await work; return service.operations.status(owner, input.operation, () => {});
}
it('the actual selected override/root and original host engine save Copilot JSON, not the project-default file, without changing bridge policy', async () => {
  const service = host(), read = await service.read(target, 'original human', () => {});
  expect(read.data).toMatchObject({ provider: 'copilot-cli', relative: '.github/mcp.json', content: text('selected provider'), missing: false }); expect(read.data.warning).toContain('.mcp.json also exists');
  const change = { target, revision: read.data.revision, content: text('saved for next start') }, review = await service.operations.admit('original human', change, () => {});
  const result = await settled('original human', review.data, service);
  expect(result).toMatchObject({ state: 'settled', applied: true, result: { saved: true, created: false, cleanupFailed: false } });
  expect(isAgentProviderMcpReceipt(result, target, review.data.operation)).toBe(true);
  expect(await fs.readFile(file, 'utf8')).toBe(change.content); expect(await fs.readFile(path.join(worktree, '.mcp.json'), 'utf8')).toBe(text('project-default namespace'));
  const before = await fs.readFile(file); await service.operations.submit('original human', { operation: review.data.operation, admission: review.data.admission }, () => {}); expect(await fs.readFile(file)).toEqual(before);
});
it('actually creates missing parents/file only after review of the local default, with no file before submit', async () => {
  await fs.rm(path.dirname(file), { recursive: true }); const service = host(), read = await service.read(target, 'human', () => {});
  expect(read.data).toMatchObject({ missing: true, content: MISSING_PROVIDER_MCP_JSON });
  const review = await service.operations.admit('human', { target, revision: read.data.revision, content: text('human created') }, () => {});
  await expect(fs.stat(path.dirname(file))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await settled('human', review.data, service)).toMatchObject({ applied: true, result: { saved: true, created: true } }); expect(await fs.readFile(file, 'utf8')).toBe(text('human created'));
});
it.each(['incarnation', 'provider', 'root', 'managed', 'disposed'] as const)('real primary %s drift retires the original read and write before staging', async kind => {
  const source = await captureAgentProviderMcpFile(root, 'selected', () => {});
  try {
    if (kind === 'incarnation') row.createdAt = 'same-id replacement'; if (kind === 'provider') row.orchestrator = 'claude-code'; if (kind === 'root') row.worktreePath = root;
    if (kind === 'managed') row.managed = { templateId: 'owned elsewhere' }; if (kind === 'disposed') row.disposedAt = 'retired';
    await fs.writeFile(primary, JSON.stringify([row])); expect(source.publicationCurrent).toThrow();
    await expect(source.replace(text('never'), () => {})).rejects.toMatchObject({ fileWritten: false, directoriesCreated: false }); expect(await fs.readFile(file, 'utf8')).toBe(text('selected provider'));
  } finally { await source.close(); }
});
it.each(['registry-object', 'format', 'filename'] as const)('refuses original provider %s replacement without a guessed namespace', async kind => {
  const source = await captureAgentProviderMcpFile(root, 'selected', () => {});
  try {
    if (kind === 'registry-object') registerProvider(new CopilotCliProvider());
    if (kind === 'format') getProvider('copilot-cli')!.conventions.settingsFormat = 'toml';
    if (kind === 'filename') getProvider('copilot-cli')!.conventions.mcpConfigFile = '.mcp.json';
    expect(source.publicationCurrent).toThrow(); await expect(source.replace(text('never'), () => {})).rejects.toThrow(); expect(await fs.readFile(file, 'utf8')).toBe(text('selected provider'));
  } finally { await source.close(); }
});
const codexText = '# Preserve human comments\r\nmodel = "saved"\r\napproval_policy = "on-request"\r\n[mcp_servers.native]\r\ncommand = "inert" # trailing comment\r\nargs = [\'C:\\fixture\\tool.js\']\r\nfuture_date = 1979-05-27\r\n';
async function codex() {
  row.orchestrator = 'codex-cli'; await fs.writeFile(primary, JSON.stringify([row])); clearAgentConfigCache();
  file = path.join(worktree, '.codex', 'config.toml'); await fs.mkdir(path.dirname(file)); await fs.writeFile(file, codexText);
}
it('reads and reviews actual registered Codex TOML, saving only the requested native value and retaining every other byte', async () => {
  await codex(); const service = host(), read = await service.read(target, 'human', () => {});
  expect(read.data).toMatchObject({ provider: 'codex-cli', relative: '.codex/config.toml', content: codexText, missing: false, editable: true });
  const content = codexText.replace('"inert"', '"human replacement"');
  const review = await service.operations.admit('human', { target, revision: read.data.revision, content }, () => {});
  expect(review.data.summary.content).toBe(content); expect(await fs.readFile(file, 'utf8')).toBe(codexText);
  expect(await settled('human', review.data, service)).toMatchObject({ applied: true, result: { saved: true, created: false } });
  expect(await fs.readFile(file, 'utf8')).toBe(content);
});
it.each(['syntax', 'mcp', 'unrelated', 'comment', 'new-field'] as const)('refuses Codex %s proposals at review without changing the primary', async kind => {
  await codex(); const service = host(), read = await service.read(target, 'human', () => {});
  const content = kind === 'syntax' ? codexText + 'PRIVATE_NAME = [' : kind === 'mcp' ? codexText.replace('"inert"', '3')
    : kind === 'unrelated' ? codexText.replace('on-request', 'never') : kind === 'comment' ? codexText.replace('trailing comment', 'changed comment') : codexText + 'required = true\r\n';
  const error = await service.operations.admit('human', { target, revision: read.data.revision, content }, () => {}).catch(value => value);
  expect(String(error)).toBe('Error: agent_provider_mcp_invalid_toml'); expect(await fs.readFile(file, 'utf8')).toBe(codexText);
});
it('rejects an original Codex digest after a native edit, and an admitted change after later drift', async () => {
  await codex(); const service = host(), read = await service.read(target, 'human', () => {}), content = codexText.replace('"inert"', '"next"');
  await fs.writeFile(file, codexText.replace('"inert"', '"other"'));
  await expect(service.operations.admit('human', { target, revision: read.data.revision, content }, () => {})).rejects.toThrow('agent_provider_mcp_stale');
  const fresh = await service.read(target, 'human', () => {}), review = await service.operations.admit('human', { target, revision: fresh.data.revision, content }, () => {});
  await fs.writeFile(file, codexText); expect(await settled('human', review.data, service)).toMatchObject({ applied: false, error: 'agent_provider_mcp_stale' });
  expect(await fs.readFile(file, 'utf8')).toBe(codexText);
});
it('refuses missing and invalid original Codex TOML without creation or JSON fallback', async () => {
  await codex(); await fs.rm(file); await expect(host().read(target, 'human', () => {})).rejects.toThrow('agent_provider_mcp_missing_file');
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  await fs.writeFile(file, 'PRIVATE_NAME = ['); await expect(host().read(target, 'human', () => {})).rejects.toThrow('agent_provider_mcp_invalid_toml');
  expect(await fs.readFile(file, 'utf8')).toBe('PRIVATE_NAME = [');
});
it('real equal-scalar human renewal retires publication and cannot reuse the old read under a fresh owner', async () => {
  const peer: AnnexPeer = { fingerprint: 'human', publicKey: 'synthetic', tlsCertificateFingerprint: 'same-pin', role: 'controller', kind: 'mobile', pairedAt: 'same-time', lastSeen: '', alias: 'Human', color: 'indigo', icon: 'phone' };
  const lifetimes = new HumanPairingLifetimes(() => ({ peer, session: true }), value => JSON.stringify([value.tlsCertificateFingerprint, value.role, value.pairedAt]));
  const original = lifetimes.capture('human'), current = () => { if (!original.current()) throw new Error('authorization_revoked'); }, service = host();
  const read = await service.read(target, original.key, current), change = { target, revision: read.data.revision, content: text('never') };
  lifetimes.renew('human'); expect(read.assertRecoveryCurrent).toThrow('authorization_revoked'); await expect(service.operations.admit(original.key, change, current)).rejects.toThrow();
  await expect(service.operations.admit(lifetimes.capture('human').key, change, () => {})).rejects.toThrow('agent_provider_mcp_stale'); expect(await fs.readFile(file, 'utf8')).toBe(text('selected provider'));
});
it('refuses malformed or encoded-oversize changes before creating a missing source', async () => {
  await fs.rm(path.dirname(file), { recursive: true }); const service = host(), read = await service.read(target, 'human', () => {});
  await expect(service.operations.admit('human', { target, revision: read.data.revision, content: '{"mcpServers":{"PRIVATE_NAME":{"command":3}}}' }, () => {})).rejects.toThrow('agent_provider_mcp_invalid_json');
  await expect(service.operations.admit('human', { target, revision: read.data.revision, content: text('"'.repeat(90 * 1024)) }, () => {})).rejects.toThrow('agent_provider_mcp_too_large');
  await expect(fs.stat(path.dirname(file))).rejects.toMatchObject({ code: 'ENOENT' });
});
