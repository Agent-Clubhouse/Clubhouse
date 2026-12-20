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
import { enforceNativeInputPreflight, inspectNativeInputs, NATIVE_INPUT_EVIDENCE_MATRIX } from './native-preflight';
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
      [ANTIGRAVITY_STATUS_HOOK_NAME]: {
        Stop: [{ type: 'command', command: 'curl -s -H "X-Clubhouse-Nonce: ${CLUBHOUSE_HOOK_NONCE}" http://127.0.0.1:${CLUBHOUSE_HOOK_PORT}/hook/${CLUBHOUSE_AGENT_ID}' }],
      },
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
