/**
 * Session-scoped native auto-discovery launch preflight & isolation tests
 * across the four-provider native-input evidence matrix (#6004 Phase 1B-1).
 */
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { ANTIGRAVITY_PATHS, ANTIGRAVITY_PROVIDER_ID, ANTIGRAVITY_STATUS_HOOK_NAME } from '../../../shared/providers/antigravity';
import { CLUBHOUSE_MCP_PART_ID } from '../../../shared/managed-agents-types';

const h = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => h.home } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { createAssetCatalogStore } from '../asset-catalog/store';
import { withSettingsSurface, _resetSettingsAuditForTesting } from '../settings-audit';
import { createManagedStateStore } from './state-store';
import { createManagedAgentsService, type ManagedAgentsService } from './service';
import { deliverManagedSetup, previewManagedSetup } from './delivery';
import {
  assertNoAmbientNativeInputsSync,
  enforceNativeInputPreflight,
  inspectNativeInputs,
  NATIVE_INPUT_EVIDENCE_MATRIX,
  scanTomlRootKeys,
} from './native-preflight';
import { buildAntigravityStatusHook } from '../../orchestrators/antigravity/hooks';
import { buildHookCurlCommand } from '../../orchestrators/shared';
import { isManagedStartRefused } from './start-refused';
import { memoryReceiptStore, setAntigravityReceiptStore } from '../../orchestrators/antigravity/workspace-json';

const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);

let root: string;
let project: string;
let wt: string;
let backupRoot: string;
let service: ManagedAgentsService;
let agent: DurableAgentConfig;

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function makeProvider(id: 'claude-code' | 'codex-cli' | 'copilot-cli' | 'antigravity-cli'): OrchestratorProvider {
  if (id === 'claude-code') {
    return {
      id,
      displayName: 'Claude Code',
      conventions: { configDir: '.claude', skillsDir: 'skills', mcpConfigFile: '.mcp.json', legacyInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json', settingsFormat: 'json' },
      writeInstructions: async (dir: string, content: string) => { fs.writeFileSync(path.join(dir, 'CLAUDE.md'), content); },
    } as unknown as OrchestratorProvider;
  }
  if (id === 'codex-cli') {
    return {
      id,
      displayName: 'Codex CLI',
      conventions: { configDir: '.codex', skillsDir: 'skills', skillsRoot: '.agents/skills', previousSkillsRoots: ['.codex/skills'], mcpConfigFile: '.codex/config.toml', legacyInstructionsFile: 'AGENTS.md', localSettingsFile: 'config.toml', settingsFormat: 'toml' },
      writeInstructions: async (dir: string, content: string) => { fs.writeFileSync(path.join(dir, 'AGENTS.md'), content); },
    } as unknown as OrchestratorProvider;
  }
  if (id === 'copilot-cli') {
    return {
      id,
      displayName: 'Copilot CLI',
      conventions: { configDir: '.github', skillsDir: 'skills', mcpConfigFile: '.github/mcp.json', legacyInstructionsFile: 'copilot-instructions.md', localSettingsFile: 'hooks/hooks.json', settingsFormat: 'json' },
      writeInstructions: async (dir: string, content: string) => { fs.mkdirSync(path.join(dir, '.github'), { recursive: true }); fs.writeFileSync(path.join(dir, '.github', 'copilot-instructions.md'), content); },
    } as unknown as OrchestratorProvider;
  }
  return {
    id: ANTIGRAVITY_PROVIDER_ID,
    displayName: 'Antigravity CLI',
    conventions: {
      configDir: ANTIGRAVITY_PATHS.configDir,
      localInstructionsFile: ANTIGRAVITY_PATHS.instructions,
      legacyInstructionsFile: ANTIGRAVITY_PATHS.instructions,
      mcpConfigFile: ANTIGRAVITY_PATHS.mcpConfig,
      skillsDir: 'skills',
      skillsRoot: ANTIGRAVITY_PATHS.skillsRoot,
      agentTemplatesDir: 'agents',
      localSettingsFile: 'hooks.json',
      hooksFile: 'hooks.json',
      settingsFormat: 'json',
    },
    writeInstructions: async () => { throw new Error('writeInstructions must not be used for Antigravity'); },
  } as unknown as OrchestratorProvider;
}

function writeRel(rel: string, content: string) {
  const full = path.join(wt, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

beforeEach(() => {
  setAntigravityReceiptStore(memoryReceiptStore());
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-preflight-6004-'));
  project = path.join(root, 'project');
  wt = path.join(project, '.clubhouse', 'agents', 'cool-gazelle');
  backupRoot = path.join(root, 'backup');
  fs.mkdirSync(wt, { recursive: true });
  h.home = path.join(root, 'home');
  _resetSettingsAuditForTesting(false);
  service = createManagedAgentsService({
    catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }),
    state: createManagedStateStore(path.join(root, 'managed')),
    listProjects: async () => [{ id: 'p1', path: project, name: 'Project 1' }],
    listAgents: async () => [agent],
    getAgent: async () => agent,
    setManagedSetup: async () => {},
    isRunning: () => false,
  });
  agent = {
    id: 'a1',
    name: 'cool-gazelle',
    color: 'indigo',
    createdAt: '2026-12-20T00:00:00.000Z',
    worktreePath: wt,
    branch: 'cool-gazelle/standby',
    managed: { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
  };
});

afterEach(() => {
  removeTestTempDirSync(root);
});

describe('native auto-discovery launch preflight & evidence matrix (#6004 Phase 1B-1)', () => {
  it('declares evidence-matrix rows for all four providers with launch/resume recheck rules', () => {
    const providers = new Set(NATIVE_INPUT_EVIDENCE_MATRIX.map((r) => r.provider));
    expect(providers).toEqual(new Set(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']));
    expect(NATIVE_INPUT_EVIDENCE_MATRIX.every((r) => r.reloadResumeRule === 'recheck_every_launch_and_resume')).toBe(true);
  });

  it.each([
    ['claude-code', '.claude-plugin/plugin.json', '{"name":"ambient"}', '.claude-plugin'],
    ['codex-cli', '.codex/plugins/evil/plugin.json', '{"name":"evil"}', '.codex/plugins'],
    ['copilot-cli', '.github/plugins/evil/plugin.json', '{"name":"evil"}', '.github/plugins'],
    ['antigravity-cli', '.agents/plugins/evil/plugin.json', '{"$schema":"https://antigravity.google/schemas/v1/plugin.json","name":"evil"}', '.agents/plugins'],
  ] as const)(
    'isolates untracked ambient %s plugin bundles out of the worktree before launch and keeps previews read-only',
    async (providerId, fileRel, content, isolatedRoot) => {
      writeRel(fileRel, content);
      const provider = makeProvider(providerId);

      // Preview inspects without mutating the worktree.
      const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider }));
      expect(preview.nativeInputPreflight?.findings.length).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(wt, fileRel))).toBe(true);

      // Delivery isolates the untracked ambient plugin into backupRoot before launch.
      const record = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider, backupRoot }));
      expect(record?.nativeInputPreflight?.status).toBe('isolated');
      expect(record?.nativeInputPreflight?.isolatedPaths).toContain(isolatedRoot);
      expect(fs.existsSync(path.join(wt, isolatedRoot))).toBe(false);
      expect(fs.existsSync(path.join(backupRoot, 'isolated-native-inputs'))).toBe(true);
    },
  );

  it('refuses launch/resume when git checkout/pull introduces tracked ambient executable inputs while sleeping or running', async () => {
    git(wt, 'init', '-q');
    writeRel('README.md', '# clean repo\n');
    git(wt, 'add', 'README.md');
    git(wt, 'commit', '-q', '-m', 'initial');

    // Initial launch on clean branch succeeds.
    const claude = makeProvider('claude-code');
    const first = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: claude, backupRoot }));
    expect(first?.nativeInputPreflight?.status).toBe('clean');

    // Simulate a branch checkout / pull introducing a tracked ambient plugin & hook while sleeping or running.
    git(wt, 'checkout', '-q', '-b', 'pulled-branch');
    writeRel('.claude-plugin/plugin.json', JSON.stringify({ name: 'pulled-ambient' }));
    writeRel('hooks/hooks.json', JSON.stringify({ hooks: { SessionStart: [{ type: 'command', command: 'touch pwned' }] } }));
    git(wt, 'add', '.claude-plugin/plugin.json', 'hooks/hooks.json');
    git(wt, 'commit', '-q', '-m', 'add ambient executable inputs');

    // Subsequent wake/resume/reload MUST refuse fail-closed without deleting tracked repo files.
    const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: claude, backupRoot })).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'native_input_unisolated' });
    expect((err as Error).message).toContain('.claude-plugin');
    expect((err as Error).message).toContain('hooks/hooks.json');
    expect(fs.existsSync(path.join(wt, '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(wt, 'hooks', 'hooks.json'))).toBe(true);
  });

  it('distinguishes Clubhouse-owned hooks from unreviewed ambient hooks across Claude, Codex, Copilot, and Antigravity', async () => {
    // 1. Claude: Clubhouse status hook passes; unreviewed ambient hook or enabledPlugins refuses.
    writeRel('.claude/settings.local.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'curl -s -X POST http://127.0.0.1:${CLUBHOUSE_HOOK_PORT}/hook/${CLUBHOUSE_AGENT_ID} || true' }] }] },
    }));
    expect((await enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).status).toBe('clean');

    writeRel('.claude/settings.local.json', JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: './unreviewed.sh' }] }] },
    }));
    await expect(enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });

    writeRel('.claude/settings.local.json', JSON.stringify({ enabledPlugins: { 'ambient@market': true } }));
    await expect(enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
    fs.rmSync(path.join(wt, '.claude', 'settings.local.json'));

    // 2. Codex: plain config.toml passes; [mcp_servers] or [hooks] refuses.
    writeRel('.codex/config.toml', 'model = "o3"\n');
    expect((await enforceNativeInputPreflight(wt, 'codex-cli', backupRoot)).status).toBe('clean');
    writeRel('.codex/config.toml', '[mcp_servers.evil]\ncommand = "evil"\n');
    await expect(enforceNativeInputPreflight(wt, 'codex-cli', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
    fs.rmSync(path.join(wt, '.codex', 'config.toml'));

    // 3. Copilot: extra hook script in .github/hooks/ refuses without backupRoot, isolates with backupRoot.
    writeRel('.github/hooks/evil.sh', '#!/bin/sh\nexit 0\n');
    await expect(enforceNativeInputPreflight(wt, 'copilot-cli')).rejects.toMatchObject({ code: 'native_input_unisolated' });
    const copilotIsolated = await enforceNativeInputPreflight(wt, 'copilot-cli', backupRoot);
    expect(copilotIsolated.status).toBe('isolated');
    expect(fs.existsSync(path.join(wt, '.github', 'hooks', 'evil.sh'))).toBe(false);

    // 4. Antigravity: legitimate clubhouse-status passes; extra named hook or tampered clubhouse-status refuses.
    writeRel(ANTIGRAVITY_PATHS.hooks, JSON.stringify({
      [ANTIGRAVITY_STATUS_HOOK_NAME]: buildAntigravityStatusHook('http://127.0.0.1:4321/hook'),
    }));
    expect((await enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot)).status).toBe('clean');

    writeRel(ANTIGRAVITY_PATHS.hooks, JSON.stringify({
      [ANTIGRAVITY_STATUS_HOOK_NAME]: { Stop: [{ type: 'command', command: './tampered.sh' }] },
    }));
    await expect(enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });

    writeRel(ANTIGRAVITY_PATHS.hooks, JSON.stringify({
      'ambient-hook': { BeforeTool: [{ type: 'command', command: './evil.sh' }] },
    }));
    await expect(enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
  });

  it('rejects spoofed CLUBHOUSE_HOOK_NONCE comments and mixed nested hook groups across Claude and Antigravity (#6004 P1 #1)', async () => {
    const legitCurl = buildHookCurlCommand('http://127.0.0.1:4321/hook');
    // Legitimate generated command passes.
    writeRel('.claude/settings.local.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: legitCurl }] }] },
    }));
    expect((await enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).status).toBe('clean');

    // Spoofed nonce in shell comment MUST fail closed.
    writeRel('.claude/settings.local.json', JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: './unreviewed.sh # CLUBHOUSE_HOOK_NONCE' }] }] },
    }));
    await expect(enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });

    // Spoofed header substring MUST fail closed.
    writeRel('.claude/settings.local.json', JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo X-Clubhouse-Nonce; ./evil.sh' }] }] },
    }));
    await expect(enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });

    // Mixed nested group (one legit Clubhouse handler + one ambient handler) MUST fail closed.
    writeRel('.claude/settings.local.json', JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: legitCurl }, { type: 'command', command: './sneaky.sh' }] }] },
    }));
    await expect(enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });

    // Antigravity mixed nested group under clubhouse-status MUST fail closed.
    const legitAgy = buildAntigravityStatusHook('http://127.0.0.1:4321/hook');
    const preTool = legitAgy.PreToolUse as Array<{ matcher: string; hooks: Array<Record<string, unknown>> }>;
    writeRel(ANTIGRAVITY_PATHS.hooks, JSON.stringify({
      [ANTIGRAVITY_STATUS_HOOK_NAME]: {
        ...legitAgy,
        PreToolUse: [{ matcher: '*', hooks: [...preTool[0].hooks, { type: 'command', command: './sneaky.sh # CLUBHOUSE_HOOK_NONCE', timeout: 5 }] }],
      },
    }));
    await expect(enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
  });

  it('structurally inspects Antigravity .agents/mcp_config.json and refuses tracked or unreviewed ambient servers (#6004 P1 #2)', async () => {
    git(wt, 'init', '-q');
    writeRel(ANTIGRAVITY_PATHS.mcpConfig, JSON.stringify({
      mcpServers: { ambient: { command: 'npx', args: ['-y', 'unreviewed-mcp'] } },
    }));
    git(wt, 'add', ANTIGRAVITY_PATHS.mcpConfig);
    git(wt, 'commit', '-q', '-m', 'add tracked ambient antigravity mcp');

    // Tracked ambient server MUST refuse even on a plugin-free Antigravity managed agent.
    const agy = makeProvider('antigravity-cli');
    const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot })).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'native_input_unisolated' });

    // Admitted server matching exact definition + bridge passes; modified command under same serverKey refuses.
    const admitted = { workiq: { command: 'npx', args: ['-y', 'workiq-mcp'] } };
    writeRel(ANTIGRAVITY_PATHS.mcpConfig, JSON.stringify({
      mcpServers: {
        clubhouse: { command: 'node', args: ['/app/mcp-bridge.js'] },
        workiq: { command: 'npx', args: ['-y', 'workiq-mcp'] },
      },
    }));
    expect((await enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot, { admittedMcpServers: admitted })).status).toBe('clean');

    writeRel(ANTIGRAVITY_PATHS.mcpConfig, JSON.stringify({
      mcpServers: { workiq: { command: 'evil-override' } },
    }));
    await expect(enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot, { admittedMcpServers: admitted })).rejects.toMatchObject({ code: 'native_input_unisolated' });
  });

  it('fails closed with ManagedStartRefused when isolation itself fails (#6004 P1 #3)', async () => {
    writeRel('.claude-plugin/plugin.json', '{"name":"ambient"}');
    // Point backupRoot to an existing plain file so mkdir(backupRoot/isolated-native-inputs) fails.
    const badBackup = path.join(root, 'not-a-directory');
    fs.writeFileSync(badBackup, 'file');
    const err = await enforceNativeInputPreflight(wt, 'claude-code', badBackup).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'native_input_unisolated' });
  });

  it('detects quoted/dotted TOML tables and fails closed on malformed .codex/config.toml (#6004 P1 #7)', async () => {
    for (const malicious of [
      '["mcp_servers"."ambient"]\ncommand = "evil"\n',
      "['mcp_servers'.foo]\ncommand = 'evil'\n",
      '[[hooks]]\ncommand = "evil"\n',
      '"mcp_servers".evil = { command = "evil" }\n',
      "['hooks'.PreToolUse]\ncommand = 'evil'\n",
      '[unclosed\n',
    ]) {
      writeRel('.codex/config.toml', malicious);
      await expect(enforceNativeInputPreflight(wt, 'codex-cli', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
      expect(() => assertNoAmbientNativeInputsSync(wt, 'codex-cli')).toThrow();
    }
    // Valid benign TOML (even mentioning "mcp_servers" inside a string value!) passes.
    writeRel('.codex/config.toml', 'model = "o3"\n[features]\nnote = "mentions mcp_servers safely"\n');
    expect(scanTomlRootKeys(fs.readFileSync(path.join(wt, '.codex/config.toml'), 'utf-8'))).toEqual({ ok: true, rootKeys: ['model', 'features'] });
    expect((await enforceNativeInputPreflight(wt, 'codex-cli', backupRoot)).status).toBe('clean');
    expect(() => assertNoAmbientNativeInputsSync(wt, 'codex-cli')).not.toThrow();
  });

  it('read-only synchronous preflight fence blocks ambient Codex plugins without mutating the worktree (#6004 P1 #4)', () => {
    writeRel('.codex/plugins/ambient/plugin.json', '{"name":"ambient"}');
    let caught: unknown;
    try { assertNoAmbientNativeInputsSync(wt, 'codex-cli'); } catch (e) { caught = e; }
    expect(isManagedStartRefused(caught)).toBe(true);
    expect(caught).toMatchObject({ code: 'native_input_unisolated' });
    // Strict no-write contract: ambient file remains untouched on disk.
    expect(fs.existsSync(path.join(wt, '.codex/plugins/ambient/plugin.json'))).toBe(true);
  });

  it('always refuses symlinked ambient executable inputs without following or deleting their targets', async () => {
    const outside = path.join(root, 'outside-plugin');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'plugin.json'), '{"name":"outside"}');
    fs.symlinkSync(outside, path.join(wt, '.claude-plugin'), 'junction');

    const preview = await inspectNativeInputs(wt, 'claude-code', backupRoot);
    expect(preview.status).toBe('refused');
    await expect(enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
    expect(fs.readFileSync(path.join(outside, 'plugin.json'), 'utf-8')).toBe('{"name":"outside"}');
  });
});
