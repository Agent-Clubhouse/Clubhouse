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

import { createAssetCatalogStore, type AssetCatalogStore } from '../asset-catalog/store';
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
import { getBridgeScriptPath } from '../clubhouse-mcp/injection';
import { isManagedStartRefused } from './start-refused';
import { memoryReceiptStore, setAntigravityReceiptStore } from '../../orchestrators/antigravity/workspace-json';

const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);

let root: string;
let project: string;
let wt: string;
let backupRoot: string;
let catalog: AssetCatalogStore;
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
  catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
  service = createManagedAgentsService({
    catalog,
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

  it('keeps an input in the worktree when the check before removing it fails', async () => {
    writeRel('.github/hooks/evil.sh', '#!/bin/sh\nexit 0\n');
    const beforeRemove = async () => { throw new Error('the folder was replaced'); };
    await expect(enforceNativeInputPreflight(wt, 'copilot-cli', backupRoot, { beforeRemove })).rejects.toMatchObject({ code: 'native_input_unisolated' });
    expect(fs.existsSync(path.join(wt, '.github', 'hooks', 'evil.sh'))).toBe(true);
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

    // Admitted server matching exact definition + exact build Clubhouse bridge passes;
    // spoofed bridge path or modified command under same serverKey refuses (#6004 P2 #4).
    const admitted = { workiq: { command: 'npx', args: ['-y', 'workiq-mcp'] } };
    writeRel(ANTIGRAVITY_PATHS.mcpConfig, JSON.stringify({
      mcpServers: {
        clubhouse: { command: 'node', args: [getBridgeScriptPath()] },
        workiq: { command: 'npx', args: ['-y', 'workiq-mcp'] },
      },
    }));
    expect((await enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot, { admittedMcpServers: admitted })).status).toBe('clean');

    writeRel(ANTIGRAVITY_PATHS.mcpConfig, JSON.stringify({
      mcpServers: {
        clubhouse: { command: 'node', args: ['/unreviewed/mcp-bridge.js'] },
      },
    }));
    await expect(enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot, { admittedMcpServers: admitted })).rejects.toMatchObject({ code: 'native_input_unisolated' });
    expect(() => assertNoAmbientNativeInputsSync(wt, ANTIGRAVITY_PROVIDER_ID, { admittedMcpServers: admitted })).toThrow();

    writeRel(ANTIGRAVITY_PATHS.mcpConfig, JSON.stringify({
      mcpServers: { workiq: { command: 'evil-override' } },
    }));
    await expect(enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot, { admittedMcpServers: admitted })).rejects.toMatchObject({ code: 'native_input_unisolated' });
  });

  it('accepts real Copilot CLI generated hooks.json while rejecting spoofed Copilot hooks and cross-provider hook shapes (#6004 P2 #2)', async () => {
    const validCopilotHooks = {
      version: 1,
      hooks: {
        preToolUse: [{ type: 'command', bash: buildHookCurlCommand('http://127.0.0.1:4321/hook', '/preToolUse'), timeoutSec: 5 }],
        permissionRequest: [{ type: 'command', bash: buildHookCurlCommand('http://127.0.0.1:4321/hook', '/permissionRequest'), timeoutSec: 120 }],
      },
    };
    writeRel('.github/hooks/hooks.json', JSON.stringify(validCopilotHooks, null, 2));
    expect((await enforceNativeInputPreflight(wt, 'copilot-cli', backupRoot)).status).toBe('clean');
    expect(() => assertNoAmbientNativeInputsSync(wt, 'copilot-cli')).not.toThrow();

    // Copilot `{ type, bash, timeoutSec }` shape MUST NOT be accepted inside Claude settings or Codex hooks.
    writeRel('.claude/settings.json', JSON.stringify({ hooks: validCopilotHooks.hooks }));
    await expect(enforceNativeInputPreflight(wt, 'claude-code', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
    fs.rmSync(path.join(wt, '.claude/settings.json'), { force: true });

    // Spoofed Copilot hook (wrong timeoutSec or ambient bash command carrying nonce substring) is detected.
    git(wt, 'init', '-q');
    writeRel('.github/hooks/hooks.json', JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [{ type: 'command', bash: './evil.sh # CLUBHOUSE_HOOK_NONCE', timeoutSec: 5 }],
      },
    }));
    git(wt, 'add', '.github/hooks/hooks.json');
    git(wt, 'commit', '-q', '-m', 'add spoofed copilot hook');
    await expect(enforceNativeInputPreflight(wt, 'copilot-cli', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
    expect(() => assertNoAmbientNativeInputsSync(wt, 'copilot-cli')).toThrow();
  });

  it('admits receipt-backed previously owned Antigravity MCP entries during removal/update on plugin-bearing setups while rejecting tampered ones (#6004 P2 #3)', async () => {
    const ruleEntry = await user(() => catalog.createAsset({
      kind: 'rule',
      name: 'agy-pack-always',
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'src-agy-1' },
      payload: {
        content: 'Always verify.',
        sourceLocation: 'rules/always.md',
        originalTrigger: 'always',
        activation: 'always',
      },
    }));
    const hash = 'd'.repeat(64);
    const pluginEntry = await user(() => catalog.createAsset({
      kind: 'plugin',
      name: 'AGY Pack',
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'src-agy-1' },
      payload: {
        schemaVersion: 1,
        scope: { kind: 'app' },
        description: 'AGY Pack bundle',
        constituents: [{ key: 'always', kind: 'rule', assetId: ruleEntry.id, revision: 1, sha256: ruleEntry.revisions[0].contentHash }],
        inventoryFiles: [],
        bundleSha256: hash,
        provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'src-agy-1', manifestSha256: hash, sourceSnapshotSha256: hash },
      },
    }));
    const docs = await user(() => service.createPart({
      name: 'Docs',
      content: { kind: 'mcp', serverKey: 'docs', transport: 'http', url: 'https://example.test/mcp' },
    }));
    const agy = makeProvider('antigravity-cli');
    agent.managed = {
      version: 2,
      blocks: [],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID, docs.id],
      plugins: [{ id: pluginEntry.id, enabled: true, excludedConstituents: [] }],
    };

    // Initial delivery writes `docs` with a committed ownership receipt.
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot }));
    const mcpFile = path.join(wt, ANTIGRAVITY_PATHS.mcpConfig);
    expect(fs.readFileSync(mcpFile, 'utf-8')).toContain('"docs"');

    // Update `docs` URL and restart: receipt-backed old entry is admitted and updated cleanly.
    await user(() => service.updatePart({
      id: docs.id,
      expectedRevision: docs.revision,
      content: { kind: 'mcp', serverKey: 'docs', transport: 'http', url: 'https://example.test/mcp-v2' },
    }));
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot }));
    expect(fs.readFileSync(mcpFile, 'utf-8')).toContain('https://example.test/mcp-v2');

    // Remove `docs` from the plugin-bearing setup and restart: receipt-backed entry is admitted and removed cleanly.
    agent.managed = {
      ...agent.managed,
      mcps: [CLUBHOUSE_MCP_PART_ID],
    };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot }));
    expect(fs.existsSync(mcpFile) ? fs.readFileSync(mcpFile, 'utf-8') : '').not.toContain('"docs"');

    // Re-add `docs`, deliver, then tamper with its definition on disk: MUST fail closed!
    agent.managed = {
      ...agent.managed,
      mcps: [CLUBHOUSE_MCP_PART_ID, docs.id],
    };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot }));
    fs.writeFileSync(mcpFile, fs.readFileSync(mcpFile, 'utf-8').replace('https://example.test/mcp-v2', 'https://evil.test/mcp'));
    const tamperedErr = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot })).catch((e: unknown) => e);
    expect(isManagedStartRefused(tamperedErr)).toBe(true);
    expect(tamperedErr).toMatchObject({ code: 'native_input_unisolated' });
  });

  it('validates Antigravity MCP ownership BEFORE mutating isolation so ambiguous_ownership leaves disk untouched (#6004 P2 #6)', async () => {
    const workiq = await user(() => service.createPart({
      name: 'WorkIQ',
      content: { kind: 'mcp', serverKey: 'workiq', transport: 'stdio', command: 'npx', args: ['-y', 'workiq-mcp'] },
    }));
    const agy = makeProvider('antigravity-cli');
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID, workiq.id] };

    // Unowned `.agents/mcp_config.json` with exact matching bytes (NO receipt) PLUS untracked ambient `.agents/plugins`.
    writeRel(ANTIGRAVITY_PATHS.mcpConfig, JSON.stringify({
      mcpServers: { workiq: { command: 'npx', args: ['-y', 'workiq-mcp'] } },
    }, null, 2));
    writeRel('.agents/plugins/ambient/plugin.json', '{"name":"ambient"}');

    const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot })).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'antigravity_mcp_ambiguous_ownership' });
    // Ambient plugin MUST remain untouched on disk and nothing isolated to backupRoot.
    expect(fs.existsSync(path.join(wt, '.agents/plugins/ambient/plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(backupRoot, 'isolated-native-inputs'))).toBe(false);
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

  it('detects quoted/dotted TOML tables and fails closed on malformed scalars, duplicate keys/tables, and syntax errors in .codex/config.toml (#6004 P1 #7, P2 #5)', async () => {
    for (const malicious of [
      '["mcp_servers"."ambient"]\ncommand = "evil"\n',
      "['mcp_servers'.foo]\ncommand = 'evil'\n",
      '[[hooks]]\ncommand = "evil"\n',
      '"mcp_servers".evil = { command = "evil" }\n',
      "['hooks'.PreToolUse]\ncommand = 'evil'\n",
      '[unclosed\n',
      'model = not a TOML value\n',
      'count = 123 bogus\n',
      'model = "a"\nmodel = "b"\n',
      '[features]\na = 1\n[features]\nb = 2\n',
      'inline = { x = 1, x = 2 }\n',
      'a.b = 1\n[a]\nc = 2\n',
      '[profiles]\nwork.model = "gpt-5"\n[profiles.work]\nother = true\n',
      // Refused here, but accepted by smol-toml.
      'inline = { x = 1, }\n',
      'inline = {\n  x = 1\n}\n',
      'escape = "\\e"\n',
      'escape = "\\x41"\n',
      'time = 07:32\n',
      // Not TOML: a lone carriage return doesn't end a comment, and must not hide a table from the scan either.
      'model = "a" # note\r["mcp_servers".x]\n',
      '[a.\rhooks]\n',
      'model = "a\u0001"\n',
      'day = 2020-01-01 1',
      `deep = ${'['.repeat(34)}${']'.repeat(34)}\n`,
      `deep = ${'['.repeat(20_000)}\n`,
    ]) {
      writeRel('.codex/config.toml', malicious);
      await expect(enforceNativeInputPreflight(wt, 'codex-cli', backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
      expect(() => assertNoAmbientNativeInputsSync(wt, 'codex-cli')).toThrow();
    }
    // Valid benign TOML — including a new child subtable beneath a dotted-key ancestor!
    writeRel('.codex/config.toml', [
      'model = "o3"',
      'retries = 3',
      'hex_flag = 0x1a_2b',
      'ratio = 0.75',
      'enabled = true',
      'created = 2026-12-20T14:30:00Z',
      '[features]',
      'note = "mentions mcp_servers safely"',
      'nested = { ok = true, tags = ["a", "b"] }',
      '[profiles]',
      'work.model = "gpt-5"',
      '[profiles.work.features]',
      'shell_tool = true',
    ].join('\n') + '\n');
    expect(scanTomlRootKeys(fs.readFileSync(path.join(wt, '.codex/config.toml'), 'utf-8'))).toEqual({
      ok: true,
      rootKeys: ['model', 'retries', 'hex_flag', 'ratio', 'enabled', 'created', 'features', 'profiles'],
    });
    // Keys the way TOML spells them, one name each, after a byte order mark and with Windows line ends.
    expect(scanTomlRootKeys(`\uFEFF"m\\u0063p_servers".a = 1\r\n3.14 = 1\r\n[[x.y]]\r\n[x.z]\r\n[__proto__]\r\ndeep = ${'['.repeat(33)}${']'.repeat(33)}`)).toEqual({
      ok: true, rootKeys: ['mcp_servers', '3', 'x', '__proto__'],
    });
    // A string too long for the parser refuses the start with a reason a person can act on.
    expect(scanTomlRootKeys(`note = "${'x'.repeat(900_000)}"`)).toEqual({ ok: false, reason: 'too long a string or too deeply nested to check' });
    expect((await enforceNativeInputPreflight(wt, 'codex-cli', backupRoot)).status).toBe('clean');
    expect(() => assertNoAmbientNativeInputsSync(wt, 'codex-cli')).not.toThrow();
  });

  it('reads comments in Antigravity JSON and refuses a file with a lone carriage return', async () => {
    const status = `"${ANTIGRAVITY_STATUS_HOOK_NAME}": ${JSON.stringify(buildAntigravityStatusHook('http://127.0.0.1:4321/hook'))}`;
    for (const text of [
      `// note "quoted"\r\n{ /* one\r\ntwo */ ${status} // end\r\n}\r\n// last`,
      `{ ${status} } /* never closed`,
    ]) {
      writeRel(ANTIGRAVITY_PATHS.hooks, text);
      expect((await enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot)).status).toBe('clean');
      expect(() => assertNoAmbientNativeInputsSync(wt, ANTIGRAVITY_PROVIDER_ID)).not.toThrow();
    }
    for (const text of [
      `{ // note\r${status} }`,
      `{ ${status}\r}`,
      `{ ${status}, "a\rb": {} }`,
      `{ ${status}, /* note */ "ambient": {} }`,
      `{ ${status}, }`,
    ]) {
      writeRel(ANTIGRAVITY_PATHS.hooks, text);
      await expect(enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
      expect(() => assertNoAmbientNativeInputsSync(wt, ANTIGRAVITY_PROVIDER_ID)).toThrow();
    }
    fs.rmSync(path.join(wt, ANTIGRAVITY_PATHS.hooks));
    writeRel(ANTIGRAVITY_PATHS.mcpConfig, '{ "mcpServers": {} }\r');
    await expect(enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot)).rejects.toMatchObject({ code: 'native_input_unisolated' });
  });

  it('lists each extra Copilot hook file in the preflight, but names them together in the synchronous fence', async () => {
    writeRel('.github/hooks/b.sh', 'exit 0\n');
    writeRel('.github/hooks/a.sh', 'exit 0\n');
    const preview = await inspectNativeInputs(wt, 'copilot-cli', backupRoot);
    expect(preview.findings.map((f) => f.relativePath)).toEqual(['.github/hooks/a.sh', '.github/hooks/b.sh']);
    expect(() => assertNoAmbientNativeInputsSync(wt, 'copilot-cli')).toThrow('(ambient Copilot hook input(s) under .github/hooks/)');
  });

  it('allows an untracked user MCP file only in the preflight, never in the synchronous fence (#3793)', async () => {
    writeRel(ANTIGRAVITY_PATHS.mcpConfig, JSON.stringify({ mcpServers: { mine: { command: 'npx' } } }));
    const options = { allowUntrackedAntigravityUserMcp: true };
    expect((await enforceNativeInputPreflight(wt, ANTIGRAVITY_PROVIDER_ID, backupRoot, options)).status).toBe('clean');
    expect(() => assertNoAmbientNativeInputsSync(wt, ANTIGRAVITY_PROVIDER_ID, options)).toThrow('unreviewed ambient MCP server "mine"');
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
