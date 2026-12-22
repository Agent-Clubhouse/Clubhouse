import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntimeMode, ChatRuntimeSettings } from '../../../shared/chat';
import type { DurableAgentConfig } from '../../../shared/types';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { RUNTIME_PREFERENCE_CASES, type RuntimePreferenceCase } from '../dispatcher/__fixtures__/runtime-preference-cases';
import { createPluginHookHost } from './plugin-hook-host';
import { createPluginMcpHost } from './plugin-mcp-host';
import { PluginMcpGovernance } from './plugin-mcp-governance';
import type { LoadedPluginBundle } from './projection';
import { resolveManagedRuntimePreference } from './runtime-preference';
import type { ManagedAgentsDeps } from './service';

const prefs = vi.hoisted(() => ({ enabled: true, providerRuntime: {} as ChatRuntimeSettings, reads: 0 }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => os.tmpdir() } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../chat-runtime-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../chat-runtime-settings')>(),
  isChatEnabled: () => prefs.enabled,
  getSettings: () => { prefs.reads++; return prefs.providerRuntime; },
}));

const PROVIDERS = [...new Set(RUNTIME_PREFERENCE_CASES.map((c) => c.provider))];
const casesFor = (provider: string) => RUNTIME_PREFERENCE_CASES.filter((c) => c.provider === provider);
/** The exact object: no `driver` key when there is none. */
const expected = (c: RuntimePreferenceCase) => (c.driver ? { mode: c.mode, driver: c.driver } : { mode: c.mode });

function use(enabled: boolean, providerRuntime: ChatRuntimeSettings): void {
  prefs.enabled = enabled; prefs.providerRuntime = providerRuntime; prefs.reads = 0;
}
beforeEach(() => use(true, {}));

const PROJECT = { id: 'project', path: path.join(os.tmpdir(), 'runtime-preference-project'), name: 'Project' };
const CALLER = 'renderer:1';
const definition = { serverKey: 'search', transport: 'stdio' as const, command: 'node', args: ['server.js'] };
const constituent = { key: 'mcp:search', kind: 'mcp' as const, assetId: 'search', revision: 1, sha256: canonicalHash(definition) };
const bundle: LoadedPluginBundle = {
  id: 'plugin', name: 'Search', revision: 1,
  payload: {
    schemaVersion: 1, scope: { kind: 'app' }, description: '', constituents: [constituent], inventoryFiles: [], bundleSha256: canonicalHash('bundle'),
    provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'fixture', manifestSha256: canonicalHash('manifest'), sourceSnapshotSha256: canonicalHash('source') },
  },
  children: [{ constituent, kind: 'mcp', name: 'Search', payload: definition }],
};

function agentOn(provider: string, runtimeMode?: AgentRuntimeMode): DurableAgentConfig {
  return {
    id: 'agent', name: 'agent', color: 'blue', createdAt: '2026-01-01T00:00:00.000Z', orchestrator: provider, ...(runtimeMode && { runtimeMode }),
    // Never created: there are no native inputs to find.
    worktreePath: path.join(PROJECT.path, 'agent'),
    managed: { version: 2, blocks: [], skills: [], mcps: [], plugins: [{ id: bundle.id, enabled: true, excludedConstituents: [constituent.key] }] },
  };
}
function depsFor(agent: DurableAgentConfig): ManagedAgentsDeps {
  const deps: Partial<ManagedAgentsDeps> = {
    pluginConsumerFence: () => Object.assign(() => {}, { executionGeneration: 'policy-1' }),
    listProjectsChecked: async () => ({ readable: true, projects: [PROJECT] }),
    listAgentsChecked: async () => ({ readable: true, agents: [agent] }),
  };
  return deps as ManagedAgentsDeps;
}
const hookHost = (agent: DurableAgentConfig) => createPluginHookHost(depsFor(agent), async () => bundle, async () => { throw new Error('No projection is needed.'); });
const mcpHost = (agent: DurableAgentConfig) => createPluginMcpHost(depsFor(agent), async () => bundle);

describe('resolveManagedRuntimePreference (#5462)', () => {
  it.each(PROVIDERS)('keeps the exact shape and hash for every preference on %s', (provider) => {
    const cases = casesFor(provider);
    expect(cases).toHaveLength(24);
    for (const c of cases) {
      use(c.chatEnabled, c.providerRuntime);
      const runtime = resolveManagedRuntimePreference(provider, c.runtimeMode);
      // Strict: `driver: undefined` would fail here, though canonicalHash drops it.
      expect(runtime, c.name).toStrictEqual(expected(c));
      expect(JSON.stringify(runtime), c.name).toBe(JSON.stringify(expected(c)));
      expect(canonicalHash(runtime), c.name).toBe(canonicalHash(expected(c)));
      expect(prefs.reads, c.name).toBe(c.chatEnabled ? 1 : 0);
    }
  });

  it('keeps a saved driver with Chat, and defaults a CLI with no setting to Chat', () => {
    use(true, { 'claude-code': { mode: 'chat', driver: 'claude_agent_sdk' } });
    expect(resolveManagedRuntimePreference('claude-code')).toStrictEqual({ mode: 'chat', driver: 'claude_agent_sdk' });
    expect(resolveManagedRuntimePreference('another-cli')).toStrictEqual({ mode: 'chat' });
  });
});

describe('plugin hook host runtime fence (#5462)', () => {
  it.each(PROVIDERS)('binds the exact runtime for every preference on %s', async (provider) => {
    for (const c of casesFor(provider)) {
      use(c.chatEnabled, c.providerRuntime);
      const context = await hookHost(agentOn(provider, c.runtimeMode)).resolveHookBinding(PROJECT.path, 'agent');
      expect(context.runtime, c.name).toStrictEqual(expected(c));
      expect(context.binding.adapter, c.name).toBe(canonicalHash([provider, expected(c)]));
      expect(context.binding.nativeIsolation, c.name).toBe(canonicalHash([provider, expected(c), 'isolate-or-refuse-v1']));
      expect(() => context.current(), c.name).not.toThrow();
      expect(prefs.reads, c.name).toBe(c.chatEnabled ? 2 : 0); // Once to bind, once to check.
    }
  });

  it('refuses a binding once the runtime changes, and only then', async () => {
    const saved: ChatRuntimeSettings = { 'claude-code': { mode: 'chat', driver: 'claude_agent_sdk' } };
    use(true, saved);
    const { current } = await hookHost(agentOn('claude-code')).resolveHookBinding(PROJECT.path, 'agent');
    const refused = 'Hook target evidence is unavailable.';

    use(true, { 'claude-code': { mode: 'chat', driver: 'claude_stream_json' } }); expect(current).toThrow(refused);
    use(true, { 'claude-code': { mode: 'chat' } }); expect(current).toThrow(refused);
    use(true, { 'claude-code': { mode: 'terminal', driver: 'claude_agent_sdk' } }); expect(current).toThrow(refused);
    use(false, saved); expect(current).toThrow(refused);
    use(true, { ...saved, 'codex-cli': { mode: 'terminal' } }); expect(current).not.toThrow();
  });

  it('holds an agent set to the terminal through a mode change, but not a driver change', async () => {
    use(true, { 'claude-code': { mode: 'chat' } });
    const { current } = await hookHost(agentOn('claude-code', 'terminal')).resolveHookBinding(PROJECT.path, 'agent');
    use(true, { 'claude-code': { mode: 'terminal' } }); expect(current).not.toThrow();
    use(false, {}); expect(current).not.toThrow();
    use(true, { 'claude-code': { mode: 'chat', driver: 'claude_agent_sdk' } }); expect(current).toThrow('Hook target evidence is unavailable.');
  });
});

describe('plugin MCP host runtime evidence (#5462)', () => {
  it.each(PROVIDERS)('gives the ledger the exact runtime for every preference on %s', async (provider) => {
    const status = vi.spyOn(PluginMcpGovernance.prototype, 'status');
    for (const c of casesFor(provider)) {
      use(c.chatEnabled, c.providerRuntime);
      const agent = agentOn(provider, c.runtimeMode);
      expect(await mcpHost(agent).listPluginMcpGovernance(PROJECT.path, 'agent', CALLER), c.name).toHaveLength(1);
      expect(status, c.name).toHaveBeenLastCalledWith(expect.objectContaining({
        provider, runtime: c.mode, driver: c.driver ?? null, authorizationDigest: canonicalHash({ agent, runtime: expected(c) }),
      }));
      expect(prefs.reads, c.name).toBe(c.chatEnabled ? 1 : 0);
    }
  });

  it('retires earlier reviews when the runtime changes, and only then', async () => {
    const retire = vi.spyOn(PluginMcpGovernance.prototype, 'retire');
    const host = mcpHost(agentOn('claude-code'));
    const retiredBy = async (enabled: boolean, providerRuntime: ChatRuntimeSettings): Promise<number> => {
      use(enabled, providerRuntime); retire.mockClear();
      await host.listPluginMcpGovernance(PROJECT.path, 'agent', CALLER);
      return retire.mock.calls.length;
    };
    expect(await retiredBy(true, {})).toBe(0);
    expect(await retiredBy(true, { 'claude-code': { mode: 'chat' }, 'codex-cli': { mode: 'terminal' } })).toBe(0); // Still Chat, no driver.
    expect(await retiredBy(true, { 'claude-code': { mode: 'chat', driver: 'claude_agent_sdk' } })).toBe(1);
    expect(await retiredBy(true, { 'claude-code': { mode: 'terminal', driver: 'claude_agent_sdk' } })).toBe(1);
    expect(await retiredBy(true, { 'claude-code': { mode: 'terminal' } })).toBe(1);
    expect(await retiredBy(false, { 'claude-code': { mode: 'chat' } })).toBe(0); // Chat off is the terminal too.
  });
});
