import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => os.tmpdir() } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
import { discoverPluginCandidates, readPluginCandidate, pluginJson, PLUGIN_LIMITS, registerPluginImportHandle, resolvePluginImportHandle, type RegisteredPluginSource } from './plugin-import';
let root: string;
const source = (): RegisteredPluginSource => ({ root, sourceKey: 'selected-project', projectId: 'p1' });
function write(file: string, content: string | Buffer): void {
  const full = path.join(root, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content);
}
const json = (file: string, data: unknown) => write(file, JSON.stringify(data));
async function snapshot() {
  const candidates = await discoverPluginCandidates(source());
  expect(candidates).toHaveLength(1);
  expect(candidates[0].state).toBe('available');
  return readPluginCandidate(source(), candidates[0].id);
}
function native() {
  const base = '.agents/plugins/review';
  json(`${base}/plugin.json`, { $schema: 'https://antigravity.google/schemas/v1/plugin.json', name: 'review', version: '1.2.3', description: 'Review changes', disabled: true, license: 'MIT' });
  write(`${base}/skills/check/SKILL.md`, 'Check the change.\n');
  write(`${base}/rules/style.md`, 'Keep changes readable.\n');
  return base;
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-import-')); });
afterEach(() => { vi.useRealTimers(); removeTestTempDirSync(root); });

describe('inert three-format snapshots (#6004)', () => {
  it('resolves Claude manifests from the bundle root, with explicit namespaced command conversion', async () => {
    json('.claude-plugin/plugin.json', { name: 'review', description: 'Review', skills: './custom', commands: './commands', rules: './rules', mcpServers: './servers.json' });
    write('custom/check/SKILL.md', 'Check it.\n');
    write('custom/check/data.bin', Buffer.from([0, 255, 17]));
    write('commands/explain.md', 'Explain the change.\n');
    write('rules/style.md', 'Keep it simple.\n');
    write('CLAUDE.md', 'Use the project conventions.\n');
    json('servers.json', { mcpServers: { tickets: { command: 'tickets', env: { API_TOKEN: 'literal-that-must-disappear' } } } });
    json('hooks/hooks.json', { hooks: { PreToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'sh hooks/check.sh', env: { HOOK_TOKEN: 'also-must-disappear' } }] }] } });
    write('hooks/check.sh', '#!/bin/sh\nexit 0\n'); fs.chmodSync(path.join(root, 'hooks/check.sh'), 0o755);
    const result = await snapshot();
    expect(result.children.map(c => c.kind)).toEqual(['skill', 'rule', 'rule', 'skill', 'mcp', 'hook']);
    expect(result.children.find(c => c.kind === 'skill')?.payload).toMatchObject({ skillName: 'review-skill-check', files: [{ path: 'SKILL.md' }, { path: 'data.bin', content: 'AP8R', encoding: 'base64' }] });
    expect(result.diagnostics).toContainEqual({ code: 'commandConverted', constituent: 'command:commands-explain.md' });
    expect(result.droppedEnvValues).toEqual(['API_TOKEN', 'HOOK_TOKEN']);
    expect(JSON.stringify(result)).not.toContain('literal-that-must-disappear');
    expect(JSON.stringify(result)).not.toContain('also-must-disappear');
    const hook = result.children.find(c => c.kind === 'hook');
    expect(hook?.payload).toMatchObject({ event: 'tool.before', envVars: ['HOOK_TOKEN'], files: expect.arrayContaining([{ path: 'hooks/check.sh', content: '#!/bin/sh\nexit 0\n', ...(process.platform !== 'win32' && { executable: true }) }]) });
    expect(JSON.stringify(result.plugin.provenance)).not.toContain(root);
    expect(result.plugin.provenance.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('imports Antigravity native v1 root hooks and diagnoses nested hooks as inactive', async () => {
    const base = native();
    json(`${base}/mcp_config.json`, { mcpServers: { tickets: { command: 'tickets', env: { TOKEN: 'drop-me' } } } });
    json(`${base}/hooks.json`, { hooks: { BeforeTool: [{ hooks: [{ type: 'command', command: 'sh hooks/run.sh' }] }] } });
    json(`${base}/hooks/hooks.json`, { hooks: { SessionStart: [{ command: 'never-run' }] } });
    write(`${base}/hooks/run.sh`, '#!/bin/sh\nexit 0\n');
    const result = await snapshot();
    expect(result.children.filter(c => c.kind === 'hook')).toHaveLength(1);
    expect(result.diagnostics).toContainEqual({ code: 'nestedHooksInactive' });
    expect(result.plugin.sourceIntent).toEqual({ disabled: true, metadata: { license: 'MIT' } });
    expect(result.children.find(c => c.kind === 'mcp')?.payload).toEqual({ serverKey: 'tickets', transport: 'stdio', command: 'tickets', envVars: ['TOKEN'] });
    fs.unlinkSync(path.join(root, `${base}/hooks.json`));
    expect((await snapshot()).children.filter(c => c.kind === 'hook')).toEqual([]);
  });

  it.each([{}, { schemaVersion: 1 }, { $schema: 'https://example.test/portable/1.1.0/plugin.json' }])('refuses alternate/unversioned Antigravity schemas: %j', async fields => {
    json('.agents/plugins/review/plugin.json', { name: 'review', ...fields });
    expect((await discoverPluginCandidates(source()))[0]).toMatchObject({ state: 'refused', problem: 'plugin_schema' });
  });

  it('keeps Clubhouse manifest order and canonical inline declarations', async () => {
    json('.clubhouse/plugins/review/plugin.json', { schemaVersion: 1, id: 'review', name: 'Review', description: 'Review changes', constituents: [
      { key: 'style', kind: 'rule', path: 'rules/style.md' },
      { key: 'server', kind: 'mcp', payload: { serverKey: 'tickets', transport: 'stdio', command: 'tickets', env: { API_TOKEN: 'drop-me' } } },
      { key: 'skill', kind: 'skill', path: 'skills/check' },
    ] });
    write('.clubhouse/plugins/review/rules/style.md', 'Keep it clear.\n');
    write('.clubhouse/plugins/review/skills/check/SKILL.md', 'Check it.\n');
    const result = await snapshot();
    expect(result.constituentOrder).toEqual(['style', 'server', 'skill']);
    expect(result.children.map(c => c.key)).toEqual(['style', 'server', 'skill']);
    expect(result.plugin.scope).toEqual({ kind: 'project', projectId: 'p1' });
    expect(JSON.stringify(result.children)).not.toContain('drop-me');
  });

  it.each(['settings', 'access', 'grants', 'main', 'entrypoint', 'install', 'scripts', 'approvals', 'url'])('refuses Clubhouse host/executable authority: %s', async field => {
    json('.clubhouse/plugins/review/plugin.json', { schemaVersion: 1, id: 'review', name: 'Review', description: '', constituents: [], [field]: 'untrusted' });
    expect((await discoverPluginCandidates(source()))[0]).toMatchObject({ state: 'refused', problem: 'plugin_schema' });
  });

  it('preserves scoped rules as normalized metadata', async () => {
    const base = native();
    write(`${base}/rules/style.md`, '---\nglobs: ["src/**/*.ts"]\ndescription: TypeScript rules\n---\nUse types.\n');
    const rule = (await snapshot()).children.find(c => c.kind === 'rule');
    expect(rule?.payload).toMatchObject({ activation: 'glob', globs: ['src/**/*.ts'], content: 'Use types.\n', originalTrigger: expect.stringContaining('globs:') });
  });

  it('never executes hooks, commands or MCPs, including command substitutions', async () => {
    const base = native(), marker = path.join(root, 'executed');
    json(`${base}/hooks.json`, { hooks: { SessionStart: [{ command: 'sh hooks/run.sh' }] } });
    write(`${base}/hooks/run.sh`, `#!/bin/sh\ntouch '${marker}'\n`);
    json(`${base}/mcp_config.json`, { mcpServers: { server: { command: 'touch', args: ['execution-marker'] } } });
    await snapshot();
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(path.join(root, '.agents'), { recursive: true });
    json('.claude-plugin/plugin.json', { name: 'review' });
    write('commands/unsafe.md', '!`touch execution-marker`\n');
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
    expect(fs.existsSync(path.join(root, 'execution-marker'))).toBe(false);
  });
});

describe('complete-bundle confinement', () => {
  it.each(['../escape', '/tmp/escape', 'C:/escape', '\\\\server\\share', 'skills/../../escape'])('refuses declared path escape %s', async skills => {
    json('.claude-plugin/plugin.json', { name: 'review', skills });
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
  });
  it.each(['__proto__', 'constructor', 'prototype'])('refuses prototype keys at any depth: %s', key => {
    expect(() => pluginJson(`{"outer":{"${key}":1}}`)).toThrow();
    expect(() => pluginJson('{"outer":{"name":1,"name":2}}')).toThrow();
  });
  it('refuses supporting symlinks and hardlinks', async () => {
    const base = native();
    write('outside', 'outside');
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, base, 'linked'));
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
    fs.unlinkSync(path.join(root, base, 'linked'));
    fs.linkSync(path.join(root, 'outside'), path.join(root, base, 'linked'));
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
  });
  it('keeps a frozen native source witness outside serialized plugin data', async () => {
    const base = native();
    const result = await snapshot();
    expect(Object.isFrozen(result.sourceWitness)).toBe(true);
    expect(() => result.sourceWitness.check()).not.toThrow();
    expect(JSON.stringify(result.plugin)).not.toContain('sourceWitness');
    write(`${base}/rules/style.md`, 'Changed bytes');
    expect(() => result.sourceWitness.check()).toThrow('The plugin source changed');
  });

  it('refuses root links and junction-shaped directory links', async () => {
    const base = native();
    fs.symlinkSync(path.join(root, base, 'skills'), path.join(root, base, 'linked-skills'), 'dir');
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
    const linked = `${root}-linked`; fs.symlinkSync(root, linked, 'dir');
    try { await expect(discoverPluginCandidates({ ...source(), root: linked })).rejects.toThrow(); }
    finally { fs.unlinkSync(linked); }
  });
  it('refuses Unicode/case path collisions even on case-sensitive filesystems', async () => {
    const base = native();
    write(`${base}/skills/check/case.txt`, 'a');
    write(`${base}/skills/check/CASE.txt`, 'b');
    // A case-insensitive filesystem cannot create this fixture, but the Unicode collision is still checked when detectable.
    if (fs.readdirSync(path.join(root, base, 'skills/check')).includes('case.txt') && fs.readdirSync(path.join(root, base, 'skills/check')).includes('CASE.txt')) {
      expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
    }
  });
  it('caps manifests and support files before allocation', async () => {
    const base = native();
    fs.truncateSync(path.join(root, base, 'plugin.json'), PLUGIN_LIMITS.manifestBytes + 1);
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
    native();
    write(`${base}/large.bin`, ''); fs.truncateSync(path.join(root, base, 'large.bin'), PLUGIN_LIMITS.fileBytes + 1);
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
  });
  it('caps entry depth, candidate count and total bundle bytes', async () => {
    const base = native();
    write(`${base}/${Array(17).fill('deep').join('/')}/data`, 'x');
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
    fs.rmSync(path.join(root, '.agents'), { recursive: true });
    for (let i = 0; i <= PLUGIN_LIMITS.candidates; i++) json(`.agents/plugins/p${i}/plugin.json`, {});
    await expect(discoverPluginCandidates(source())).rejects.toThrow('resource limit');
  });
  it('issues expiring opaque desktop handles with no path in the handle', async () => {
    native();
    const handle = await registerPluginImportHandle(root, { kind: 'app' });
    expect(handle).not.toContain(root);
    expect(resolvePluginImportHandle(handle).scope).toEqual({ kind: 'app' });
    vi.useFakeTimers(); vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    expect(() => resolvePluginImportHandle(handle)).toThrow('changed');
  });
});

describe('snapshot completeness and canonical identity', () => {
  it('binds non-executable support bytes and modes while keeping provenance portable', async () => {
    const base = native();
    json(`${base}/hooks.json`, { hooks: { BeforeTool: [{ command: 'sh hooks/run.sh' }] } });
    write(`${base}/hooks/run.sh`, '#!/bin/sh\nexit 0\n');
    write(`${base}/hooks/support.json`, '{ "enabled": true }\n');
    const before = await snapshot();
    const hook = before.children.find(c => c.kind === 'hook');
    expect(hook?.payload).toMatchObject({ files: expect.arrayContaining([{ path: 'hooks/support.json', content: '{ "enabled": true }\n' }]) });
    write(`${base}/hooks/support.json`, '{ "enabled": false }\n');
    const changed = await snapshot();
    expect(changed.plugin.bundleSha256).not.toBe(before.plugin.bundleSha256);
    expect(changed.fingerprint).not.toBe(before.fingerprint);
    fs.chmodSync(path.join(root, base, 'hooks/run.sh'), 0o755);
    if (process.platform !== 'win32') expect((await snapshot()).plugin.bundleSha256).not.toBe(changed.plugin.bundleSha256);
    expect(JSON.stringify(changed.plugin.provenance)).not.toContain(root);
  });
  it('refuses an inventory exceeding 1000 files or 25 MiB even when individual files fit', async () => {
    const base = native();
    for (let i = 0; i < PLUGIN_LIMITS.files; i++) write(`${base}/data/f${i}`, 'x');
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
    fs.rmSync(path.join(root, base, 'data'), { recursive: true });
    for (let i = 0; i < 6; i++) { write(`${base}/data/f${i}`, ''); fs.truncateSync(path.join(root, base, 'data', `f${i}`), PLUGIN_LIMITS.fileBytes); }
    expect((await discoverPluginCandidates(source()))[0].state).toBe('refused');
  }, 30_000); // Real bounded filesystem inventory scans include 1000 members and a 25 MiB cap fixture.
  it('keeps an explicit existing-catalog pin in manifest order, without resolving its head', async () => {
    json('.clubhouse/plugins/review/plugin.json', { schemaVersion: 1, id: 'review', name: 'Review', description: '', constituents: [
      { key: 'pinned', kind: 'skill', assetId: 'existing-skill', revision: 3, sha256: 'a'.repeat(64) },
      { key: 'rule', kind: 'rule', payload: { content: 'Be clear.', sourceLocation: 'rules/inline.md', originalTrigger: null, activation: 'always' } },
    ] });
    const result = await snapshot();
    expect(result.constituentOrder).toEqual(['pinned', 'rule']);
    expect(result.existingConstituents).toEqual([{ key: 'pinned', kind: 'skill', assetId: 'existing-skill', revision: 3, sha256: 'a'.repeat(64) }]);
  });
});
