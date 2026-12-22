import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../../test/temp-dir';
import { CLUBHOUSE_MCP_PART_ID } from '../../../shared/managed-agents-types';
import { ClaudeSdkTransport } from '../../chat/claude/sdk-transport';
import { managedActivationFor } from '../managed-agents/activation';
import { deliverManagedSetup, mcpServersOf } from '../managed-agents/delivery';
import {
  carryInstallation, installationDelivery, type AppliedInstallation, type InstallationLaunch,
} from './launch-plan';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../free-agent-settings', () => ({ agentAccess: () => 'ask' }));
vi.mock('../chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({}), resolveRuntimeMode: () => ({ mode: 'chat' }) }));
vi.mock('../agent-runtime/chat-driver-health', () => ({
  driverHealthKey: () => 'fixture', driverPausedReason: () => undefined,
  probeDriver: vi.fn(async () => ({ handshakeOk: false })),
}));
vi.mock('../agent-runtime/chat-version-policy', () => ({
  cliLabel: () => 'fixture', evaluateCliVersion: vi.fn(() => ({ status: 'known_bad', message: 'unsupported' })),
}));
vi.mock('../agent-runtime/chat-drivers', () => ({
  resolveChatDriver: () => ({ id: 'claude_agent_sdk', provider: 'claude-code' }), listChatDrivers: () => [],
}));
vi.mock('../agent-runtime/index', () => ({}));
vi.mock('../agent-runtime/chat-runtime', () => ({ ChatStartCancelledError: class extends Error {} }));
vi.mock('../agent-registry', () => ({ agentRegistry: {} }));
vi.mock('../agent-config', () => ({}));
vi.mock('../clubhouse-mcp/bridge-server', () => ({}));
vi.mock('../clubhouse-mcp/injection', () => ({}));
vi.mock('../clubhouse-mcp/tools/helper-question-tools', () => ({}));
vi.mock('../agent-exit-broadcast', () => ({}));
vi.mock('../config-pipeline', () => ({}));
vi.mock('../pty-manager', () => ({}));
vi.mock('../../util/shell', () => ({ getShellEnvironment: () => ({}), cleanSpawnEnv: () => ({}), buildCliSpawnEnv: () => ({}) }));
vi.mock('./launch-plan', async importOriginal => {
  const actual = await importOriginal<typeof import('./launch-plan')>();
  return { ...actual, installationDelivery: new actual.InstallationDelivery() };
});

const record = {
  kind: 'applied', alias: 'test', tools: ['lookup'],
  receipt: { launch: 'launch', session: 'session', plan: {
    version: 1, provider: 'claude-code', driver: 'claude_agent_sdk', mode: 'chat', adapterBuild: 'build',
    launchPolicyRevision: 1, epoch: { boot: 'boot', policy: 1, authorization: 1 },
    entries: [{ partId: 'part', partRevision: 2, hostInstance: 'host', projectRegistration: 'project',
      agentIncarnation: 'owner', installationId: 'id', generation: 1, revision: 1, enabled: true,
      appliedRevision: 1, profileRevision: 1, brokerPolicyVersion: 1 }],
  } },
  inventory: { native: [], project: [], global: [], file: [], plugin: [], sdk: [], wrapper: [],
    agent: [{ alias: 'other', access: 'independent' }] },
} as unknown as AppliedInstallation;

installationDelivery.connect({
  read: id => id === 'agent' ? record : { kind: 'never' },
  owns: id => id === 'agent', enabled: () => true, admitted: () => true,
  binaryIdentity: () => 'identity',
  evidence: receipt => ({ receipt, identity: 'identity', binaryPath: 'fixture', expiresAt: performance.now() + 60_000,
    result: { handshakeOk: true, cliVersion: '2.1.300' } }),
  open: () => ({} as Query), retire: vi.fn(),
});
const plan = () => installationDelivery.plan('agent', () => ({
  kind: 'durable', managed: true, projectPath: 'project', provider: 'claude-code', mode: 'chat',
}))!;

function part(id: string, serverKey: string, command: string) {
  return { id, name: id, revision: 2, builtin: id === CLUBHOUSE_MCP_PART_ID, droppedEnvValues: [] as string[],
    content: { kind: 'mcp' as const, transport: 'stdio' as const, serverKey, command, args: ['arg'], envVars: ['VAR'] } };
}
const selected = part('part', 'test', 'direct');
const ordinary = part('ordinary', 'other', 'ordinary');
const bridge = part(CLUBHOUSE_MCP_PART_ID, 'clubhouse', 'bridge');
const setup = { blocks: [], skills: [], mcps: [selected, ordinary, bridge], missing: [] };

describe('managed installation delivery', () => {
  it('uses recorded evidence for the version check and probes only ordinary launches', async () => {
    const { tryStartChatAgent } = await import('../agent-runtime/chat-spawn');
    const { probeDriver } = await import('../agent-runtime/chat-driver-health');
    const { evaluateCliVersion } = await import('../agent-runtime/chat-version-policy');
    const provider = { id: 'claude-code', getBinaryPath: () => 'fixture' } as Parameters<typeof tryStartChatAgent>[1];
    const config = { managed: { version: 1, blocks: [], skills: [], mcps: [] } } as Parameters<typeof tryStartChatAgent>[3];
    const params = { projectPath: 'project', cwd: '.', kind: 'durable' as const, permissionMode: 'auto' as const };
    const result = await tryStartChatAgent({ ...params, agentId: 'agent', installation: plan() }, provider, undefined, config);
    expect(result).toBe('failed');
    expect(evaluateCliVersion).toHaveBeenCalledWith('claude_agent_sdk', 'claude-code', '2.1.300');
    expect(probeDriver).not.toHaveBeenCalled();
    const ordinary = await tryStartChatAgent({ ...params, agentId: 'ordinary' }, provider, undefined, config);
    expect(ordinary).toBe('terminal');
    expect(probeDriver).toHaveBeenCalledOnce();
  });

  it('omits only the selected definition, leaving unrelated commands and the ordinary path intact', () => {
    const before = structuredClone(setup);
    const other = { command: 'ordinary', args: ['arg'], env_vars: ['VAR'] };
    expect(mcpServersOf(setup, plan())).toEqual({ other });
    expect(mcpServersOf(setup)).toEqual({ test: { ...other, command: 'direct' }, other });
    expect(setup).toEqual(before);
  });

  it('rejects missing, duplicate, stale, shadowing and unreviewed definitions before flattening', () => {
    for (const mcps of [
      [ordinary], [selected, selected], [{ ...selected, revision: 1 }],
      [selected, part('copy', 'TEST', 'direct')], [selected, part('copy', 'clubhouse', 'direct')],
      [selected, part('copy', 'unknown', 'direct')],
    ]) expect(() => mcpServersOf({ ...setup, mcps }, plan())).toThrow();
  });

  it.each(['agent', 'ordinary'])('delivers custom text and preserves unrelated settings for %s', async id => {
    const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), 'installation-delivery-'));
    try {
      const file = path.join(projectPath, '.mcp.json');
      const existing = '{ "mcpServers": { "local": { "command": "local" } } }\n';
      await fs.writeFile(file, existing);
      const text = 'Custom instructions\nKeep this text.';
      const writeInstructions = vi.fn(async () => {});
      const inputs = {
        projectPath,
        service: {
          headContent: async (key: string) => ({
            entry: { name: key, headRevision: 2, source: { kind: 'user' } }, droppedEnvValues: [],
            content: key === 'custom' ? { kind: 'block', content: text } : setup.mcps.find(m => m.id === key)?.content,
          }),
          latestRestartReceipt: async () => undefined,
        },
        agent: { id, name: id, worktreePath: projectPath, orchestrator: 'claude-code',
          managed: { version: 1, mcps: ['part', 'ordinary'], blocks: ['custom'], skills: [] } },
        provider: { id: 'claude-code', conventions: { configDir: '.claude', skillsDir: 'skills',
          mcpConfigFile: '.mcp.json', legacyInstructionsFile: 'CLAUDE.md', settingsFormat: 'json' }, writeInstructions },
      } as unknown as Parameters<typeof deliverManagedSetup>[0];
      const before = structuredClone(inputs.agent);
      const installation = id === 'agent' ? plan() : undefined;
      if (installation) {
        await expect(deliverManagedSetup(inputs)).rejects.toThrow();
        expect(writeInstructions).not.toHaveBeenCalled();
        expect(await fs.readFile(file, 'utf8')).toBe(existing);
      }
      const materialized = await deliverManagedSetup({ ...inputs, installation });
      expect(writeInstructions).toHaveBeenCalledWith(projectPath, text);
      expect(inputs.agent).toEqual(before);
      expect(await fs.readFile(file, 'utf8')).toBe(installation ? existing :
        JSON.stringify({ mcpServers: mcpServersOf(setup) }, null, 2));
      const status = () => managedActivationFor({ ...inputs, running: true, deliveryFailed: false, materialized,
        report: { driver: 'claude_agent_sdk', nativeSessionId: 'session', inventory: {
          provider: 'claude-code', driver: 'claude_agent_sdk', nativeSessionId: 'session', source: 'system/init',
          mcpTools: ['mcp__test__lookup', 'mcp__other__list', 'mcp__clubhouse__list'],
        } } });
      if (installation) {
        expect((await status()).running.matchesDesired).toBe(false);
        installation.probe('fixture');
        installation.open({ query: vi.fn() }, (async function* () {})(), { pathToClaudeCodeExecutable: 'fixture' });
      }
      expect((await status()).verification.status).toBe('verified');
      installation?.close();
      if (installation) expect((await status()).providerConfirmedLoaded.mcpTools).toBe('not_confirmed');
    } finally {
      await removeTestTempDir(projectPath);
    }
  });
});

// SIMULATED SDK. No provider process or network access.
function transportFixture(failure: string, installed = true) {
  const marker = 'synthetic-provider-detail';
  const error = new Error(marker);
  let resume: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let closed = false;
  const closeQuery = vi.fn(() => { closed = true; resume(); });
  const query = {
    initializationResult: async () => {
      if (failure === 'init') throw error;
      return failure === 'post-init' ? { marker } : {};
    },
    close: closeQuery,
    async *[Symbol.asyncIterator]() {
      await held;
      if (closed) return;
      if (failure === 'provider') throw error;
      yield { type: 'system', subtype: 'init', session_id: marker, tools: [marker] };
    },
  } as unknown as Query;
  const check = vi.fn(() => {
    if (failure === 'post-init' || (failure === 'stream' && check.mock.calls.length > 1)) throw error;
  });
  const close = vi.fn();
  const open = vi.fn(() => query);
  const direct = vi.fn(() => query);
  const log = vi.fn();
  const installation = { check, open, close } as unknown as InstallationLaunch;
  const transport = new ClaudeSdkTransport({
    binary: 'fixture', cwd: '.', permissionMode: 'default', log, ...carryInstallation(installed ? installation : undefined),
  }, async () => ({ query: direct }));
  return { transport, close, closeQuery, direct, open, check, log, marker, resume, error };
}

describe('SIMULATED installation query lifecycle', () => {
  it.each(['init', 'post-init', 'stream', 'provider'])('closes exactly once after %s failure', async failure => {
    const f = transportFixture(failure);
    const startup = failure === 'init' || failure === 'post-init';
    if (startup) {
      await expect(f.transport.start()).rejects.toEqual(new Error('MCP installation unavailable for this launch'));
      expect(f.closeQuery).toHaveBeenCalledOnce();
    } else {
      await f.transport.start();
      f.resume();
    }
    const events = [];
    for await (const event of f.transport.events) events.push(event);
    await f.transport.close();
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.direct).not.toHaveBeenCalled();
    expect(f.closeQuery).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.check).toHaveBeenCalledTimes(failure === 'init' ? 0 : failure === 'stream' ? 2 : 1);
    expect(events.map(event => event.kind)).toEqual(startup ? ['session_ended'] : ['initialized', 'session_ended']);
    expect(JSON.stringify([events, f.log.mock.calls])).not.toContain(f.marker);
  });

  it('preserves the exact initialization error and query factory without an installation', async () => {
    const f = transportFixture('init', false);
    await expect(f.transport.start()).rejects.toBe(f.error);
    expect(f.direct).toHaveBeenCalledOnce();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.closeQuery).not.toHaveBeenCalled();
    f.closeQuery();
    await f.transport.close();
    expect(f.close).not.toHaveBeenCalled();
  });
});
