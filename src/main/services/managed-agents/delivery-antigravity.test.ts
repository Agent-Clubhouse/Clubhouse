import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';

const h = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => h.home } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { createAssetCatalogStore } from '../asset-catalog/store';
import { withSettingsSurface, _resetSettingsAuditForTesting } from '../settings-audit';
import { createManagedStateStore } from './state-store';
import { createManagedAgentsService, type ManagedAgentsService } from './service';
import { deliverManagedSetup } from './delivery';
import { ANTIGRAVITY_BLOCK_BEGIN, ANTIGRAVITY_BLOCK_END, commitAntigravityInstructions, planAntigravityInstructions } from './antigravity-instructions';
import { memoryReceiptStore, setAntigravityReceiptStore } from '../../orchestrators/antigravity/workspace-json';
import { isManagedStartRefused } from './start-refused';
import { ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES, ANTIGRAVITY_PATHS, ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import type { OrchestratorProvider } from '../../orchestrators/types';

const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);

let root: string;
let project: string;
let wt: string;
let service: ManagedAgentsService;
let agent: DurableAgentConfig;

/** Conventions as the Antigravity provider declares them; writeInstructions must never be used for it. */
function antigravity(): OrchestratorProvider {
  return {
    id: ANTIGRAVITY_PROVIDER_ID,
    displayName: 'Antigravity CLI',
    conventions: {
      configDir: ANTIGRAVITY_PATHS.configDir, localInstructionsFile: ANTIGRAVITY_PATHS.instructions, legacyInstructionsFile: ANTIGRAVITY_PATHS.instructions,
      mcpConfigFile: ANTIGRAVITY_PATHS.mcpConfig, skillsDir: 'skills', skillsRoot: ANTIGRAVITY_PATHS.skillsRoot, agentTemplatesDir: 'agents',
      localSettingsFile: 'hooks.json', hooksFile: 'hooks.json', settingsFormat: 'json',
    },
    writeInstructions: async () => { throw new Error('writeInstructions must not be used for Antigravity'); },
  } as unknown as OrchestratorProvider;
}

function other(id: 'claude-code' | 'codex-cli'): OrchestratorProvider {
  const conventions = id === 'claude-code'
    ? { configDir: '.claude', skillsDir: 'skills', mcpConfigFile: '.mcp.json', legacyInstructionsFile: 'CLAUDE.md', settingsFormat: 'json' }
    : { configDir: '.codex', skillsDir: 'skills', skillsRoot: '.agents/skills', previousSkillsRoots: ['.codex/skills'], mcpConfigFile: '.codex/config.toml', legacyInstructionsFile: 'AGENTS.md', settingsFormat: 'toml' };
  return {
    id, displayName: id, conventions,
    writeInstructions: async (dir: string, content: string) => { fs.writeFileSync(path.join(dir, conventions.legacyInstructionsFile), content); },
  } as unknown as OrchestratorProvider;
}

const agentsMd = () => path.join(wt, 'AGENTS.md');
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function blockPart(content: string) {
  return user(() => service.createPart({ name: `Rules ${Math.random()}`, content: { kind: 'block', content } }));
}

async function deliver(provider: OrchestratorProvider = antigravity()) {
  return user(() => deliverManagedSetup({ service, projectPath: project, agent, provider, backupRoot: path.join(root, 'backup') }));
}

/** Everything under the worktree, as relative path → sha256, for "nothing changed" checks. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) out[path.relative(dir, p)] = `link:${fs.readlinkSync(p)}`;
      else if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = sha(p);
    }
  };
  walk(dir);
  return out;
}

beforeEach(() => {
  // MCP ownership receipts stay in memory, never in the real app data.
  setAntigravityReceiptStore(memoryReceiptStore());
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-agy-'));
  project = path.join(root, 'project');
  wt = path.join(project, '.clubhouse', 'agents', 'cool-gazelle');
  fs.mkdirSync(wt, { recursive: true });
  h.home = path.join(root, 'home');
  _resetSettingsAuditForTesting(false);
  service = createManagedAgentsService({
    catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }),
    state: createManagedStateStore(path.join(root, 'managed')),
    listProjects: async () => [], listAgents: async () => [], getAgent: async () => agent,
    setManagedSetup: async () => {}, isRunning: () => false,
  });
  agent = { id: 'a1', name: 'cool-gazelle', color: 'indigo', createdAt: '2026-11-23T00:00:00.000Z', worktreePath: wt, branch: 'cool-gazelle/standby' };
});
afterEach(() => { removeTestTempDirSync(root); });

describe('Antigravity managed delivery (#3792, #5893)', () => {
  it('writes managed instructions cleanly to AGENTS.md (without markers) and skills to .agents/skills, records the per-file receipt, and writes no GEMINI.md', async () => {
    const rules = await blockPart('Work on @@StandbyBranch.');
    const skill = await user(() => service.createPart({ name: 'Ship', content: { kind: 'skill', skillName: 'ship', files: [{ path: 'SKILL.md', content: '# Ship' }] } }));
    agent.managed = { version: 1, blocks: [rules.id], skills: [skill.id], mcps: [] };
    const record = await deliver();
    const text = fs.readFileSync(agentsMd(), 'utf-8');
    expect(text).toBe('Work on cool-gazelle/standby.');
    expect(record?.instructionsLimit).toEqual({ file: 'AGENTS.md', bytes: Buffer.byteLength(text), maxBytes: 24_000, status: 'within_per_file_limit_aggregate_unverified' });
    expect(record?.provider).toBe(ANTIGRAVITY_PROVIDER_ID);
    expect(fs.readFileSync(path.join(wt, '.agents', 'skills', 'ship', 'SKILL.md'), 'utf-8')).toBe('# Ship');
    expect(JSON.parse(fs.readFileSync(path.join(wt, '.agents', 'skills', '.clubhouse-managed-skills.json'), 'utf-8'))).toEqual({ skills: ['ship'] });
    expect(fs.existsSync(path.join(wt, 'GEMINI.md'))).toBe(false);
    expect(fs.existsSync(path.join(wt, '.agents', 'rules'))).toBe(false);
    expect(fs.existsSync(path.join(wt, '.agents', 'mcp_config.json'))).toBe(false);
  });

  it('replaces any prior AGENTS.md cleanly on managed agents (unmarked, legacy marked, or broken markers) and writes nothing when unchanged', async () => {
    const rules = await blockPart('one');
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    for (const prior of [
      '# Prior text\nshould not be merged\n',
      `${ANTIGRAVITY_BLOCK_BEGIN}\nold\n${ANTIGRAVITY_BLOCK_END}\nleftover\n`,
      `${ANTIGRAVITY_BLOCK_BEGIN} edited\nold\n${ANTIGRAVITY_BLOCK_END}\n`,
      `${ANTIGRAVITY_BLOCK_BEGIN}\na\n${ANTIGRAVITY_BLOCK_END}\n${ANTIGRAVITY_BLOCK_BEGIN}\nb\n${ANTIGRAVITY_BLOCK_END}\n`,
    ]) {
      fs.writeFileSync(agentsMd(), prior);
      await deliver();
      expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('one');
    }

    await user(() => service.updatePart({ id: rules.id, expectedRevision: rules.revision, content: { kind: 'block', content: 'two' } }));
    await deliver();
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('two');

    // The same setup again writes nothing.
    const mtime = fs.statSync(agentsMd()).mtimeMs;
    await deliver();
    expect(fs.statSync(agentsMd()).mtimeMs).toBe(mtime);
  });

  it('replaces prior unmarked Codex AGENTS.md on Codex → Antigravity switch without doubling past 24,000 bytes (#5893)', async () => {
    // 15,000 bytes fits under 24,000 bytes on its own, but doubling it (30,000 bytes) would fail.
    const body = 'a'.repeat(15_000);
    const rules = await blockPart(body);
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };

    await deliver(other('codex-cli'));
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe(body);

    const record = await deliver();
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe(body);
    expect(fs.statSync(agentsMd()).size).toBe(15_000);
    expect(record?.instructionsLimit?.bytes).toBe(15_000);

    // Updating the managed block after the switch overwrites the prior Codex file cleanly too.
    const updated = 'b'.repeat(18_000);
    await user(() => service.updatePart({ id: rules.id, expectedRevision: rules.revision, content: { kind: 'block', content: updated } }));
    const nextRecord = await deliver();
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe(updated);
    expect(nextRecord?.instructionsLimit?.bytes).toBe(18_000);
  });

  it('delivers exactly 24,000 bytes and refuses 24,001, counting multibyte text in bytes, with nothing written', async () => {
    expect(ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES).toBe(24_000);
    // 1,000 emoji (4,000 bytes) + 10,000 two-byte chars (20,000 bytes) = 24,000 bytes.
    const exact = '😀'.repeat(1_000) + 'é'.repeat(10_000);
    expect(Buffer.byteLength(exact)).toBe(24_000);
    const at = await blockPart(exact);
    agent.managed = { version: 1, blocks: [at.id], skills: [], mcps: [] };
    const record = await deliver();
    expect(fs.statSync(agentsMd()).size).toBe(24_000);
    expect(record?.instructionsLimit?.bytes).toBe(24_000);
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe(exact);

    // One byte more: refused, the file exactly as it was, skills not written, no record.
    const skill = await user(() => service.createPart({ name: 'Ship', content: { kind: 'skill', skillName: 'ship', files: [{ path: 'SKILL.md', content: '# Ship' }] } }));
    await user(() => service.updatePart({ id: at.id, expectedRevision: at.revision, content: { kind: 'block', content: `${exact}x` } }));
    agent.managed = { version: 1, blocks: [at.id], skills: [skill.id], mcps: [] };
    const before = snapshot(wt);
    const err = await deliver().catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'antigravity_instructions_too_large' });
    const message = (err as Error).message;
    expect(message).toContain('24,001 bytes');
    expect(message).toContain('24,000-byte per-file limit');
    expect(message).not.toContain('text outside Clubhouse\'s block');
    expect(message).toMatch(/Shorten the agent's instruction blocks/);
    expect(message).toMatch(/never cuts text/);
    expect(snapshot(wt)).toEqual(before);
    expect(fs.existsSync(path.join(wt, '.agents', 'skills', 'ship'))).toBe(false);
  });

  it('refuses when multibyte managed instructions pass the limit in bytes though not in characters', async () => {
    fs.writeFileSync(agentsMd(), 'prior content');
    const rules = await blockPart('é'.repeat(12_001)); // 12,001 characters, 24,002 bytes
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    const hash = sha(agentsMd());
    await expect(deliver()).rejects.toMatchObject({ code: 'antigravity_instructions_too_large' });
    expect(sha(agentsMd())).toBe(hash);
  });

  it('refuses a linked AGENTS.md and leaves its target alone', async () => {
    const target = path.join(root, 'elsewhere.md');
    fs.writeFileSync(target, 'outside');
    try { fs.symlinkSync(target, agentsMd()); } catch { return; /* no symlink rights (Windows without developer mode) */ }
    const rules = await blockPart('x');
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    await expect(deliver()).rejects.toMatchObject({ code: 'antigravity_instructions_unsafe' });
    expect(fs.readFileSync(target, 'utf-8')).toBe('outside');
    expect(fs.lstatSync(agentsMd()).isSymbolicLink()).toBe(true);
  });

  it('leaves an unmanaged/plain agent\'s AGENTS.md completely untouched (#5893)', async () => {
    const userContent = '# My own AGENTS.md\nDo not touch this.\n';
    fs.writeFileSync(agentsMd(), userContent);
    delete agent.managed;
    const record = await deliver();
    expect(record).toBeNull();
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe(userContent);
  });

  it('merges managed MCP servers into the person\'s MCP file, keeping their entries, and removes ones taken out of the setup', async () => {
    const mcpFile = path.join(wt, '.agents', 'mcp_config.json');
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
    const mine = '{\n  // my servers\n  "mcpServers": {\n    "mine": { "command": "mine" }\n  }\n}\n';
    fs.writeFileSync(mcpFile, mine);
    const workiq = await user(() => service.createPart({ name: 'WorkIQ', content: { kind: 'mcp', serverKey: 'workiq', transport: 'stdio', command: 'npx', args: ['-y', 'workiq-mcp'] } }));
    const docs = await user(() => service.createPart({ name: 'Docs', content: { kind: 'mcp', serverKey: 'docs', transport: 'http', url: 'https://example.test/mcp' } }));
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [workiq.id, docs.id] };
    const first = await deliver();
    const merged = fs.readFileSync(mcpFile, 'utf-8');
    expect(merged).toContain('// my servers');
    expect(merged).toContain('"mine": { "command": "mine" }');
    expect(merged).toContain('"workiq": {"command":"npx","args":["-y","workiq-mcp"]}');
    expect(merged).toContain('"docs": {"type":"http","url":"https://example.test/mcp"}');
    expect(first?.provider).toBe(ANTIGRAVITY_PROVIDER_ID);

    // Docs taken out of the setup: its line goes (by the ownership receipt), the person's text and WorkIQ stay.
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [workiq.id] };
    await deliver();
    const after = fs.readFileSync(mcpFile, 'utf-8');
    expect(after).not.toContain('"docs"');
    expect(after).toContain('"workiq"');
    expect(after).toContain('// my servers');
    expect(after).toContain('"mine": { "command": "mine" }');

    // A start on another CLI takes Clubhouse's servers out and leaves the person's file as it was.
    await deliver(other('claude-code'));
    expect(fs.readFileSync(mcpFile, 'utf-8')).toBe(mine);
  });

  it('refuses the start, writing nothing, when a managed MCP server name is already the person\'s', async () => {
    const mcpFile = path.join(wt, '.agents', 'mcp_config.json');
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
    fs.writeFileSync(mcpFile, '{ "mcpServers": { "workiq": { "command": "my-own" } } }\n');
    const workiq = await user(() => service.createPart({ name: 'WorkIQ', content: { kind: 'mcp', serverKey: 'workiq', transport: 'stdio', command: 'npx' } }));
    const rules = await blockPart('x');
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [workiq.id] };
    const before = snapshot(wt);
    const err = await deliver().catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'antigravity_mcp_ambiguous_ownership' });
    expect((err as Error).message).toMatch(/did not start/);
    expect(snapshot(wt)).toEqual(before);
  });

  it('refuses the start when a write fails after the checks, and returns no record', async () => {
    fs.mkdirSync(path.join(wt, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.agents', 'skills'), 'a file where the skills folder goes');
    const rules = await blockPart('x');
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    const err = await deliver().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'antigravity_delivery_incomplete' });
    expect((err as Error).message).not.toContain('text outside Clubhouse\'s block');
    expect(isManagedStartRefused(err)).toBe(true);
  });

  it('switching Antigravity → Claude Code removes untracked AGENTS.md (unmarked or legacy marked) and leaves symlinks untouched (#5893)', async () => {
    const rules = await blockPart('managed text');
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };

    // Normal Antigravity delivery followed by switch to Claude Code: stale untracked AGENTS.md is removed.
    await deliver();
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('managed text');
    await deliver(other('claude-code'));
    expect(fs.existsSync(agentsMd())).toBe(false);
    expect(fs.readFileSync(path.join(wt, 'CLAUDE.md'), 'utf-8')).toBe('managed text');

    // Legacy marked or broken-marker untracked AGENTS.md is also cleaned up without refusing.
    for (const legacy of [
      `${ANTIGRAVITY_BLOCK_BEGIN}\nold\n${ANTIGRAVITY_BLOCK_END}\n`,
      `${ANTIGRAVITY_BLOCK_BEGIN} edited\nold\n${ANTIGRAVITY_BLOCK_END}\n`,
    ]) {
      fs.writeFileSync(agentsMd(), legacy);
      await deliver(other('claude-code'));
      expect(fs.existsSync(agentsMd())).toBe(false);
    }

    // A symlink AGENTS.md is never deleted or modified through the link.
    const target = path.join(root, 'outside.md');
    fs.writeFileSync(target, 'outside');
    try { fs.symlinkSync(target, agentsMd()); } catch { return; /* no symlink rights (Windows without developer mode) */ }
    await deliver(other('claude-code'));
    expect(fs.lstatSync(agentsMd()).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).toBe('outside');
  });

  it('keeps a git-tracked AGENTS.md when switching to Claude Code and strips any legacy Clubhouse block', async () => {
    execFileSync('git', ['init', '-q'], { cwd: wt });
    fs.writeFileSync(agentsMd(), `${ANTIGRAVITY_BLOCK_BEGIN}\nold\n${ANTIGRAVITY_BLOCK_END}\n`);
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: wt });
    const rules = await blockPart('x');
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    await deliver(other('claude-code'));
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('');

    // A tracked AGENTS.md without legacy markers stays intact when switching to Claude Code.
    fs.writeFileSync(agentsMd(), 'tracked repo instructions');
    await deliver(other('claude-code'));
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('tracked repo instructions');
  }, 15_000); // Real Git plus managed delivery took 5,250ms on Windows CI.

  it('switching Antigravity → Codex replaces AGENTS.md cleanly without refusing on prior markers (#5893)', async () => {
    const rules = await blockPart('codex text');
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };

    // Fresh Antigravity delivery → Codex.
    await deliver();
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('codex text');
    const record = await deliver(other('codex-cli'));
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('codex text');
    expect(record?.instructionsLimit).toBeUndefined();

    // Legacy valid or malformed markers in AGENTS.md never block a managed Codex start.
    for (const legacy of [
      `${ANTIGRAVITY_BLOCK_BEGIN}\nold\n${ANTIGRAVITY_BLOCK_END}\nextra\n`,
      `${ANTIGRAVITY_BLOCK_BEGIN} edited\nold\n${ANTIGRAVITY_BLOCK_END}\n`,
      `${ANTIGRAVITY_BLOCK_BEGIN}\na\n${ANTIGRAVITY_BLOCK_END}\n${ANTIGRAVITY_BLOCK_BEGIN}\nb\n${ANTIGRAVITY_BLOCK_END}\n`,
    ]) {
      fs.writeFileSync(agentsMd(), legacy);
      await deliver(other('codex-cli'));
      expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('codex text');
    }
  });

  it('never writes over a concurrent change between planning AGENTS.md and committing it', async () => {
    fs.writeFileSync(agentsMd(), 'before\n');
    const plan = await planAntigravityInstructions(wt, 'managed');
    fs.writeFileSync(agentsMd(), 'changed meanwhile\n');
    await expect(commitAntigravityInstructions(plan)).rejects.toMatchObject({ code: 'antigravity_instructions_changed' });
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('changed meanwhile\n');
    // Created meanwhile, where there was no file.
    fs.rmSync(agentsMd());
    const fresh = await planAntigravityInstructions(wt, 'managed');
    fs.writeFileSync(agentsMd(), 'new file\n');
    await expect(commitAntigravityInstructions(fresh)).rejects.toMatchObject({ code: 'antigravity_instructions_changed' });
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('new file\n');
    expect(fs.readdirSync(wt).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});
