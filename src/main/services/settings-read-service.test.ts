import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';
import { ACCESS_LEVELS, legacyLaunchFor } from '../../shared/agent-access';
import type { DurableAgentConfig } from '../../shared/types';
import type { AgentRuntime, ChatDetailsEvidence, ChatDetailsValues } from '../../shared/chat';
import * as contextCatalog from './context-window';
import { getAllProviders, registerBuiltinProviders } from '../orchestrators';
import { resolveLaunchRuntimePreference } from './agent-runtime/launch-runtime-preference';
import { RUNTIME_PREFERENCE_CASES } from './dispatcher/__fixtures__/runtime-preference-cases';

const dirs = vi.hoisted(() => ({ userData: '', base: '' }));

vi.mock('electron', () => ({ app: { getPath: () => dirs.userData, isPackaged: false, getVersion: () => '0.0.0' } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => dirs.base }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
const spawnAgent = vi.hoisted(() => vi.fn());
const getModelOptions = vi.hoisted(() => vi.fn());
const checkAvailability = vi.hoisted(() => vi.fn());
const choices = vi.hoisted(() => ({ runtime: undefined as import('../../shared/chat').AgentRuntime | undefined,
  driver: true, clis: undefined as Array<{ id: string; capabilities: { permissions: boolean } }> | undefined }));
vi.mock('./agent-system', () => ({
  spawnAgent,
  checkAvailability,
  isAgentRunning: () => false,
  killAgent: vi.fn(),
  getAvailableOrchestrators: () => choices.clis ?? [
    { id: 'claude-code', capabilities: { permissions: true } },
    { id: 'codex-cli', capabilities: { permissions: false } },
  ],
  // agent-registry's precedence, without needing the providers registered.
  resolveOrchestrator: vi.fn(async (projectPath: string, id?: string) => {
    const { readProjectOrchestrator } = await import('./agent-registry');
    return { id: id ?? await readProjectOrchestrator(projectPath) ?? 'claude-code', getModelOptions };
  }),
}));
vi.mock('./agent-creation', () => ({ parseStartCreationParams: vi.fn(), startDurableCreation: vi.fn() }));
vi.mock('./agent-runtime/chat-drivers', () => ({ resolveChatDriver: () => (choices.driver ? {} : undefined) }));
vi.mock('./agent-runtime', () => ({ isChatAgent: () => false, getAgentRuntime: () => choices.runtime }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(), getBranchChanges: vi.fn() }));
vi.mock('./mobile-control', () => ({ MobileControlError: class extends Error {} }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  isDispatcherAgentId: (id: string) => id === 'dispatcher',
  getDispatcherAgentId: () => 'dispatcher',
  getDispatcherChatAgentId: () => null,
  isDispatcherChatAgentId: () => false,
  isDispatcherIdentityAgentId: (id: string) => id === 'dispatcher',
  getDispatcherState: () => ({ enabled: true, flagOn: true, agentId: 'dispatcher', path: path.join(dirs.base, 'dispatcher'), config: null }),
}));

import { agentRegistry } from './agent-registry';
import { readRemoteSettings } from './remote-settings-reader';
import * as agentConfig from './agent-config';
import { isOrchestrationEnabled, onOrchestrationGateChange, setOrchestrationEnabled } from './clubhouse-mcp/orchestration-gate';
import { getOrchestrationPolicy } from './orchestration-policy';
import { peekProjects } from './project-store';
import { resetAllSettingsStoresForTests } from './settings-store';
import { resetNewChromeCacheForTests } from '../window-chrome';
import {
  KEY_ALIASES, listSettings, MAX_PAGE, MAX_PAGE_CHARS, MAX_SELECT, readSettings, SettingsReadError,
  type ReadSettingsRequest, type SettingsActor,
} from './settings-read-service';

const CANARY = 'CANARY_SECRET_VALUE';
let root: string;
let one: string;
let two: string;

const ordinary = (agentId = 'a1'): SettingsActor => ({ scope: 'own', agentId, projectPath: one });
const dispatcher: SettingsActor = { scope: 'all', agentId: 'dispatcher' };

const agent = (id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig =>
  ({ id, name: `${id}-name`, color: 'indigo', createdAt: '2026-01-01', ...extra });

function writeAgents(project: string, agents: unknown[]): void {
  fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify(agents));
}

function writeProjectSettings(project: string, settings: unknown): void {
  fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(project, '.clubhouse', 'settings.json'), JSON.stringify(settings));
}

function writeApp(filename: string, value: unknown): void {
  fs.writeFileSync(path.join(dirs.userData, filename), typeof value === 'string' ? value : JSON.stringify(value));
}

/** Every file under a folder with its bytes and mtime, and every folder. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out[`${full}/`] = '';
      Object.assign(out, snapshot(full));
    } else {
      out[full] = `${fs.statSync(full).mtimeMs}:${fs.readFileSync(full, 'utf-8')}`;
    }
  }
  return out;
}

async function refusal(promise: Promise<unknown>): Promise<SettingsReadError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof SettingsReadError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

type Row = { target: string; id?: string; error?: string; truncated?: boolean; omitted?: string[]; not_applicable?: string[]; name?: string; project_id?: string; settings: Record<string, { stored?: unknown; effective: unknown; source: string; applies?: boolean }> };
const read = async (actor: SettingsActor, request: ReadSettingsRequest) => {
  const result = await readSettings(actor, request);
  return { ...result, targets: result.targets as Row[] };
};

beforeEach(() => {
  choices.runtime = undefined; choices.driver = true; choices.clis = undefined;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-read-'));
  dirs.userData = path.join(root, 'user-data');
  dirs.base = path.join(root, 'base');
  one = path.join(root, 'one');
  two = path.join(root, 'two');
  for (const dir of [dirs.userData, dirs.base, one, two]) fs.mkdirSync(dir, { recursive: true });
  resetAllSettingsStoresForTests();
  spawnAgent.mockClear();
  getModelOptions.mockClear();
  checkAvailability.mockClear();
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  fs.writeFileSync(path.join(dirs.base, 'projects.json'), JSON.stringify({
    version: 1,
    projects: [
      { id: 'p1', name: 'one', path: one, displayName: 'Project One' },
      { id: 'p2', name: 'two', path: two },
    ],
  }));
  writeAgents(one, [agent('a1'), agent('peer'), agent('helper', { parentAgentId: 'a1' })]);
  writeAgents(two, [agent('b1')]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  // A loaded project keeps a watcher open, which holds its folder on Windows.
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* the OS clears its temp folder */ }
});

describe('remote single-agent settings adapter (#3656)', () => {
  it('reads real model and orchestration settings through the existing redacted service without writing', async () => {
    writeAgents(one, [agent('a1', {
      model: 'opus', orchestration: { orchestrate: true, maxHelpers: 3 },
      mcpConfigs: { ado: { token: CANARY } }, lastSessionId: CANARY,
    })]);
    const before = snapshot(root);
    const keys = await readRemoteSettings('a1', 'list_settings', {}) as Awaited<ReturnType<typeof listSettings>>;
    expect(keys.sections.flatMap((s) => s.keys)).toContain('agent.cli.model');
    const result = await readRemoteSettings('a1', 'read_settings', {
      select: ['agent.cli.model', 'agent.orchestration'], detail: true,
    }) as Awaited<ReturnType<typeof readSettings>>;
    expect(result.targets).toContainEqual(expect.objectContaining({ id: 'a1', settings: expect.objectContaining({
      'agent.cli.model': expect.objectContaining({ stored: 'opus', effective: 'opus' }),
      'agent.orchestration.max_helpers': expect.objectContaining({ stored: 3, effective: 3 }),
    }) }));
    expect(JSON.stringify(result)).not.toContain(CANARY);
    await expect(readRemoteSettings('a1', 'read_settings', { select: ['app.system'] })).rejects.toMatchObject({ code: 'invalid' });
    expect(snapshot(root)).toEqual(before);
  });
});

describe('the allowlist', () => {
  it('reports the effective discovery policy rather than the inverse of a saved loopback switch', async () => {
    writeApp('annex-settings.json', { enableServer: true, enableClient: true, loopbackOnly: false });
    const discovery = async () => (await read(dispatcher, { select: ['app.system.annex_discovery_enabled'] })).targets[0].settings['app.system.annex_discovery_enabled'].effective;
    expect(await discovery()).toBe(true);
    vi.stubEnv('CLUBHOUSE_ANNEX_LOOPBACK_ONLY', '1');
    expect(await discovery()).toBe(false);
    vi.stubEnv('CLUBHOUSE_ANNEX_LOOPBACK_ONLY', '');
    writeApp('annex-settings.json', { enableServer: false, enableClient: false, loopbackOnly: false });
    resetAllSettingsStoresForTests();
    expect(await discovery()).toBe(false);
  });

  it('is exactly these keys: adding one is a decision this test makes you state', async () => {
    const { sections } = await listSettings(dispatcher);
    expect(Object.fromEntries(sections.map((s) => [s.section, s.keys.map((k) => k.slice(s.section.length + 1))]))).toEqual({
      'agent.identity': ['name', 'color', 'emoji', 'has_image'],
      'agent.cli': ['provider', 'model', 'runtime', 'context_window', 'effort'],
      'agent.access': ['access', 'permission_mode'],
      'agent.mcp': ['mcp_ids'],
      'agent.idle': ['idle_sleep'],
      'agent.orchestration': ['orchestrate', 'helper_access', 'helper_approvals', 'max_helpers', 'cross_project_helpers', 'connect_to_dispatcher', 'auto_helpers'],
      'project.identity': ['name', 'display_name', 'color', 'emoji', 'has_image'],
      'project.defaults': ['provider', 'source_control_provider', 'default_mcps'],
      'project.modes': ['permission_mode'],
      'app.defaults': ['idle_timeout_minutes', 'chat_enabled', 'provider_runtime', 'permission_mode', 'default_access', 'global_helper_cap', 'enabled_providers'],
      'app.system': ['dispatcher_enabled', 'experimental_chat', 'experimental_copilot_sdk', 'annex_server_enabled', 'annex_client_enabled', 'annex_network_enabled', 'annex_loopback_only', 'annex_discovery_enabled'],
    });
  });

  it('keeps the older names readable but lists only the new ones (#2775)', async () => {
    expect(KEY_ALIASES).toEqual({
      'agent.cli.orchestrator': 'agent.cli.provider',
      'agent.orchestration.access': 'agent.orchestration.helper_access',
      'agent.orchestration.control': 'agent.orchestration.helper_approvals',
      'project.defaults.orchestrator': 'project.defaults.provider',
      'app.defaults.enabled_orchestrators': 'app.defaults.enabled_providers',
    });
    for (const actor of [dispatcher, ordinary()]) {
      const listed = (await listSettings(actor)).sections.flatMap((s) => s.keys);
      for (const [old, key] of Object.entries(KEY_ALIASES)) {
        expect(listed, key).toContain(key);
        expect(listed, old).not.toContain(old);
      }
    }
  });

  it('reads each older name with the same value as its new one, under the name asked for (#2775)', async () => {
    writeProjectSettings(one, { orchestrator: 'codex-cli' });
    writeApp('orchestrator-settings.json', { enabled: ['claude-code', 'codex-cli'] });
    writeAgents(one, [agent('a1', { orchestrator: 'claude-code', orchestration: { orchestrate: true, access: 'auto_edit', control: 'ask-everything' } })]);
    for (const [old, key] of Object.entries(KEY_ALIASES)) {
      const { targets } = await read(ordinary(), { select: [old, key], detail: true });
      expect(targets, old).toHaveLength(1);
      const { settings } = targets[0];
      expect(Object.keys(settings), old).toEqual([key, old]);
      expect(settings[old], old).toEqual(settings[key]);
      expect(settings[key].stored, key).not.toBeNull();
      const alone = (await read(ordinary(), { select: [old], detail: true })).targets[0].settings;
      expect(alone, old).toEqual({ [old]: settings[key] });
    }
  });

  it('reads a whole section under the new names only, and the Dispatcher reads the older ones too (#2775)', async () => {
    const sections = await read(ordinary(), { select: ['agent.cli', 'agent.orchestration', 'project.defaults', 'app.defaults'] });
    const keys = sections.targets.flatMap((t) => [...Object.keys(t.settings), ...(t.not_applicable ?? [])]);
    for (const [old, key] of Object.entries(KEY_ALIASES)) {
      expect(keys, key).toContain(key);
      expect(keys, old).not.toContain(old);
    }
    const { targets } = await read(dispatcher, { select: ['agent.cli.orchestrator', 'project.defaults.orchestrator'], project: 'p1', agentIds: ['a1'] });
    expect(targets.map((t) => Object.keys(t.settings))).toEqual([['project.defaults.orchestrator'], ['agent.cli.orchestrator']]);
  });

  it('fails if a key that looks sensitive is ever listed', async () => {
    const { sections } = await listSettings(dispatcher);
    const sensitive = /token|secret|nonce|password|credential|api.?key|(^|[._])keys?($|[._])|(^|[._])env($|[._])|header|pairing|pin$|tls|cert|fingerprint|wrapper|prefix|telemetry|session|command|instructions|permissions|mcp_?json|mcp_?configs/i;
    for (const key of sections.flatMap((s) => s.keys)) expect(key).not.toMatch(sensitive);
  });

  it('never lets out a secret planted anywhere it could be, with detail on', async () => {
    writeAgents(one, [agent('a1', {
      mcpConfigs: { ado: { token: CANARY } },
      lastSessionId: CANARY,
      sessionHistory: [{ sessionId: CANARY, startedAt: '', lastActiveAt: '', friendlyName: CANARY }],
      buildCommand: `API_KEY=${CANARY} make`,
      testCommand: CANARY,
      lintCommand: CANARY,
      pendingTask: CANARY,
      agentFile: CANARY,
      agentSource: CANARY,
      handoff: { how: 'pushed', note: CANARY, at: '' },
      ...{ env: { TOKEN: CANARY }, nonce: CANARY, apiKey: CANARY, futureSecretSetting: CANARY },
    })]);
    writeProjectSettings(one, {
      agentDefaults: {
        instructions: CANARY,
        mcpJson: JSON.stringify({ mcpServers: { x: { env: { TOKEN: CANARY }, headers: { Authorization: CANARY } } } }),
        permissions: { allow: [CANARY] },
        commandPrefix: `export TOKEN=${CANARY} &&`,
        buildCommand: CANARY,
        testCommand: CANARY,
        lintCommand: CANARY,
        futureSecretSetting: CANARY,
      },
      launchWrapper: { binary: CANARY, separator: '--', orchestratorMap: {}, env: { TOKEN: CANARY } },
      futureSecretSetting: CANARY,
    });
    writeApp('annex-settings.json', { enableServer: true, enableClient: false, deviceName: CANARY, pairingPin: CANARY, tlsKey: CANARY });
    writeApp('telemetry-settings.json', { salt: CANARY, destinations: [{ otlp: { headers: { Authorization: CANARY } } }] });
    writeApp('mcp-settings.json', { enabled: true, futureSecretSetting: CANARY });
    writeApp('chat-runtime-settings.json', { 'claude-code': { mode: 'chat', apiKey: CANARY } });
    writeApp('orchestrator-settings.json', { enabled: ['claude-code'], futureSecretSetting: CANARY });
    writeApp('experimental-settings.json', { chat: true, futureSecretSetting: CANARY });
    resetAllSettingsStoresForTests();

    const { sections } = await listSettings(dispatcher);
    const select = sections.map((s) => s.section);
    const seen = [
      await readSettings(dispatcher, { select, agentIds: ['a1'], project: 'p1', detail: true }),
      await readSettings(ordinary(), { select: select.filter((s) => s !== 'app.system'), detail: true }),
      await listSettings(ordinary()),
    ];
    expect(JSON.stringify(seen)).not.toContain(CANARY);
    // And the read really did cover the planted records.
    expect(JSON.stringify(seen)).toContain('a1');
  });
});

describe('settings derived off, with a reason', () => {
  const dispatcherEnabled = async () => (await read(dispatcher, { select: ['app.system.dispatcher_enabled'], detail: true })).targets[0].settings['app.system.dispatcher_enabled'];
  const layout = (on: boolean) => {
    writeApp('experimental-settings.json', { newChrome: on });
    resetNewChromeCacheForTests();
    resetAllSettingsStoresForTests();
  };
  afterEach(() => {
    fs.rmSync(path.join(dirs.userData, 'experimental-settings.json'), { force: true });
    fs.rmSync(path.join(dirs.userData, 'dispatcher-settings.json'), { force: true });
    fs.rmSync(path.join(dirs.userData, 'mcp-settings.json'), { force: true });
    fs.rmSync(path.join(dirs.userData, 'clubhouse-mode-settings.json'), { force: true });
    resetNewChromeCacheForTests();
    resetAllSettingsStoresForTests();
  });

  it('reports the Dispatcher on by default in the new layout, and off by default on the classic', async () => {
    layout(true);
    expect(await dispatcherEnabled()).toEqual({ stored: null, effective: true, source: 'default' });
    layout(false);
    expect(await dispatcherEnabled()).toEqual({ stored: null, effective: false, source: 'default', reason: 'classic_layout' });
  });

  it('reports a saved switch as the app\'s, on either layout', async () => {
    writeApp('dispatcher-settings.json', { enabled: true });
    layout(false);
    expect(await dispatcherEnabled()).toEqual({ stored: true, effective: true, source: 'app' });
    writeApp('dispatcher-settings.json', { enabled: false });
    layout(true);
    expect(await dispatcherEnabled()).toEqual({ stored: false, effective: false, source: 'app', reason: 'switch_off' });
  });

  it('reads a saved experimental false', async () => {
    writeApp('experimental-settings.json', { newChrome: true, dispatcher: false });
    resetNewChromeCacheForTests();
    resetAllSettingsStoresForTests();
    expect(await dispatcherEnabled()).toEqual({ stored: null, effective: false, source: 'app', reason: 'experimental_off' });
  });

  it('no longer lists the experimental flag', async () => {
    expect((await refusal(read(dispatcher, { select: ['app.system.experimental_dispatcher'] }))).code).toBe('invalid');
  });

  const orchestrated = () => agent('a1', { orchestration: { orchestrate: true, crossProjectHelpers: true, autoHelpers: true, connectToDispatcher: true } });
  const policy = async () => (await read(ordinary('a1'), { select: ['agent.orchestration'], detail: true })).targets[0].settings;

  it('with MCP on, reads the connection off while the Dispatcher\'s switch is', async () => {
    writeAgents(one, [orchestrated()]);
    writeApp('dispatcher-settings.json', { enabled: false });
    layout(true);
    expect((await policy())['agent.orchestration.connect_to_dispatcher']).toEqual({ stored: true, effective: false, source: 'app', reason: 'dispatcher_off' });
  });

  it('applies every saved value, whatever an old MCP setting or mcpOverride says', async () => {
    writeAgents(one, [{ ...orchestrated(), mcpOverride: false } as never]);
    writeApp('mcp-settings.json', { enabled: false, projectOverrides: { [one]: false } });
    layout(true);
    const settings = await policy();
    for (const key of ['orchestrate', 'cross_project_helpers', 'connect_to_dispatcher']) {
      expect(settings[`agent.orchestration.${key}`]).toEqual({ stored: true, effective: true, source: 'agent' });
    }
  });

  it('a helper orchestrates as saved and is never connected', async () => {
    writeAgents(one, [agent('a1'), agent('h1', { parentAgentId: 'a1', orchestration: { orchestrate: true, connectToDispatcher: true } })]);
    writeApp('mcp-settings.json', { enabled: false });
    layout(true);
    const { settings } = (await read(ordinary('h1'), { select: ['agent.orchestration.orchestrate', 'agent.orchestration.connect_to_dispatcher'], detail: true })).targets[0];
    expect(settings['agent.orchestration.orchestrate']).toEqual({ stored: true, effective: true, source: 'agent' });
    expect(settings['agent.orchestration.connect_to_dispatcher']).toMatchObject({ effective: false });
  });
});

describe('a preview-only flag in a stable build', () => {
  const packaged = (on: boolean) => { (app as { isPackaged: boolean }).isPackaged = on; };
  afterEach(() => { packaged(false); resetAllSettingsStoresForTests(); });

  it('reports what is saved, and that the build does not honour it', async () => {
    writeApp('experimental-settings.json', { chat: true, copilotSdk: true });
    resetAllSettingsStoresForTests();
    packaged(true);

    const { targets } = await read(dispatcher, { select: ['app.defaults.chat_enabled', 'app.system.experimental_copilot_sdk'], detail: true });
    const off = { stored: true, effective: false, source: 'app' };
    expect(targets[0].settings).toMatchObject({
      // Graduated: a stable build honours it as saved.
      'app.defaults.chat_enabled': { stored: true, effective: true, source: 'app' },
      'app.system.experimental_copilot_sdk': off,
    });
  });

  it('reads the retired SDK flag as saved, and no longer lists the removed legacy ACP choice (#2868, #3958)', async () => {
    writeApp('experimental-settings.json', { copilotSdk: false, copilotLegacyAcp: true });
    resetAllSettingsStoresForTests();
    packaged(false);
    const result = await read(dispatcher, { select: ['app.system.experimental_copilot_sdk'], detail: true });
    expect(result.targets[0].settings).toEqual({
      'app.system.experimental_copilot_sdk': { stored: false, effective: false, source: 'app' },
    });
  });

  it('reads Chat as off, and uncertain, while the file can\'t be read', async () => {
    writeApp('experimental-settings.json', '{ "chat": fal');
    resetAllSettingsStoresForTests();
    const { targets } = await read(dispatcher, { select: ['app.defaults.chat_enabled'], detail: true });
    expect(targets[0].settings['app.defaults.chat_enabled']).toMatchObject({ effective: false, source: 'uncertain' });
  });

  it('reads Chat as on by default, and off once saved off, in a stable build', async () => {
    packaged(true);
    const missing = await read(dispatcher, { select: ['app.defaults.chat_enabled', 'app.system.experimental_chat'], detail: true });
    expect(missing.targets[0].settings).toMatchObject({
      'app.defaults.chat_enabled': { stored: null, effective: true, source: 'default' },
      'app.system.experimental_chat': { stored: null, effective: true, source: 'default' },
    });

    writeApp('experimental-settings.json', { chat: false });
    resetAllSettingsStoresForTests();
    const saved = await read(dispatcher, { select: ['app.defaults.chat_enabled'], detail: true });
    expect(saved.targets[0].settings['app.defaults.chat_enabled']).toEqual({ stored: false, effective: false, source: 'app' });
  });

  it('agrees with what the same flags read as in a preview build', async () => {
    writeApp('experimental-settings.json', { chat: true });
    resetAllSettingsStoresForTests();

    const { targets } = await read(dispatcher, { select: ['app.defaults.chat_enabled'], detail: true });
    expect(targets[0].settings['app.defaults.chat_enabled']).toEqual({ stored: true, effective: true, source: 'app' });
  });
});

describe('scope', () => {
  it('lets an agent read itself, its own project and the app defaults', async () => {
    const { targets } = await read(ordinary(), { select: ['agent.identity.name', 'project.identity.display_name', 'app.defaults.idle_timeout_minutes'] });
    expect(targets.map((t) => [t.target, t.id])).toEqual([['app', undefined], ['project', 'p1'], ['agent', 'a1']]);
    expect(targets[2].settings['agent.identity.name']).toEqual({ effective: 'a1-name', source: 'agent' });
  });

  it('accepts its own project by id, name or path, and its own id', async () => {
    for (const project of ['p1', 'Project One', one]) {
      const { targets } = await read(ordinary(), { select: ['project.identity.name'], project, agentIds: undefined });
      expect(targets[0].id).toBe('p1');
    }
    const { targets } = await read(ordinary(), { select: ['agent.identity.name'], agentIds: ['a1'] });
    expect(targets[0].id).toBe('a1');
  });

  it('refuses another agent the same way whether or not it exists', async () => {
    const select = ['agent.identity.name'];
    const peer = await refusal(readSettings(ordinary(), { select, agentIds: ['peer'] }));
    const elsewhere = await refusal(readSettings(ordinary(), { select, agentIds: ['b1'] }));
    const madeUp = await refusal(readSettings(ordinary(), { select, agentIds: ['no-such-agent'] }));
    expect(peer.code).toBe('out_of_scope');
    expect(peer.message).toBe(madeUp.message);
    expect(elsewhere.message).toBe(madeUp.message);
    expect(madeUp.message).not.toContain('no-such-agent');
  });

  it('refuses another project the same way whether or not it exists', async () => {
    const select = ['project.identity.name'];
    const real = await refusal(readSettings(ordinary(), { select, project: 'p2' }));
    const byPath = await refusal(readSettings(ordinary(), { select, project: two }));
    const madeUp = await refusal(readSettings(ordinary(), { select, project: 'no-such-project' }));
    expect(real.code).toBe('out_of_scope');
    expect(real.message).toBe(madeUp.message);
    expect(byPath.message).toBe(madeUp.message);
  });

  it('refuses the all-target forms for an ordinary agent', async () => {
    expect((await refusal(readSettings(ordinary(), { select: ['agent.identity.name'], allAgents: true, project: 'p1' }))).code).toBe('out_of_scope');
    expect((await refusal(readSettings(ordinary(), { select: ['project.identity.name'], allProjects: true }))).code).toBe('out_of_scope');
  });

  it('treats a helper as an ordinary agent: not its parent, not a sibling', async () => {
    const helper = ordinary('helper');
    expect((await read(helper, { select: ['agent.identity.name'] })).targets[0].id).toBe('helper');
    expect((await refusal(readSettings(helper, { select: ['agent.identity.name'], agentIds: ['a1'] }))).code).toBe('out_of_scope');
    expect((await refusal(readSettings(helper, { select: ['agent.identity.name'], agentIds: ['peer'] }))).code).toBe('out_of_scope');
    expect((await refusal(readSettings(helper, { select: ['project.identity.name'], project: 'p2' }))).code).toBe('out_of_scope');
  });

  it('hides Dispatcher-only settings: they read as unknown and aren\'t listed', async () => {
    const restricted = await refusal(readSettings(ordinary(), { select: ['app.system.dispatcher_enabled'] }));
    const section = await refusal(readSettings(ordinary(), { select: ['app.system'] }));
    const madeUp = await refusal(readSettings(ordinary(), { select: ['app.system.nothing'] }));
    for (const err of [restricted, section, madeUp]) expect(err.message).toMatch(/^Unknown setting: /);
    expect(restricted.message.replace('dispatcher_enabled', 'nothing')).toBe(madeUp.message);
    const { sections } = await listSettings(ordinary());
    expect(sections.map((s) => s.section)).not.toContain('app.system');
    expect(sections.map((s) => s.section)).toContain('app.defaults');
  });

  it('lists only what the caller can read now', async () => {
    const quick = await listSettings({ scope: 'own', agentId: 'quick-1', projectPath: one });
    expect(quick.sections.map((s) => s.section).some((s) => s.startsWith('agent.'))).toBe(false);
    expect(quick.sections.map((s) => s.section)).toContain('project.identity');

    const stray = fs.mkdtempSync(path.join(root, 'stray-'));
    writeAgents(stray, [agent('s1')]);
    const outside = await listSettings({ scope: 'own', agentId: 's1', projectPath: stray });
    expect(outside.sections.map((s) => s.section).some((s) => s.startsWith('project.'))).toBe(false);
    expect(outside.sections.map((s) => s.section)).toContain('agent.identity');
  });

  it('says a quick agent has no saved settings, and still reads its project', async () => {
    const quick: SettingsActor = { scope: 'own', agentId: 'quick-1', projectPath: one };
    expect((await refusal(readSettings(quick, { select: ['agent.identity.name'] }))).code).toBe('not_found');
    expect((await read(quick, { select: ['project.identity.name'] })).targets[0].id).toBe('p1');
  });

  it('lets the Dispatcher read any agent, any project and every app setting', async () => {
    const { targets } = await read(dispatcher, {
      select: ['agent.identity.name', 'project.identity.name', 'app.system.dispatcher_enabled'],
      agentIds: ['a1', 'b1', 'helper'], project: 'p2',
    });
    // Named with a project, it looks only there.
    expect(targets.map((t) => [t.target, t.id, t.error])).toEqual([
      ['app', undefined, undefined], ['project', 'p2', undefined], ['agent', 'a1', 'not_found'], ['agent', 'b1', undefined], ['agent', 'helper', 'not_found'],
    ]);
    const anywhere = await read(dispatcher, { select: ['agent.identity.name'], agentIds: ['a1', 'b1', 'no-such-agent'] });
    expect(anywhere.targets.map((t) => [t.id, t.error])).toEqual([['a1', undefined], ['b1', undefined], ['no-such-agent', 'not_found']]);
  });

  it('asks the Dispatcher to say which project, and reads its own record without one', async () => {
    expect((await refusal(readSettings(dispatcher, { select: ['project.identity.name'] }))).code).toBe('invalid');
    expect((await refusal(readSettings(dispatcher, { select: ['project.identity.name'], project: 'nope' }))).code).toBe('not_found');
    writeAgents(path.join(dirs.base, 'dispatcher'), [agent('dispatcher')]);
    const { targets } = await read(dispatcher, { select: ['agent.identity.name', 'agent.orchestration.orchestrate'] });
    expect(targets[0].id).toBe('dispatcher');
    expect(targets[0].settings['agent.identity.name'].effective).toBe('dispatcher-name');
    // Its orchestration is locked (#2533), so there is nothing to report.
    expect(targets[0].not_applicable).toEqual(['agent.orchestration.orchestrate']);
  });

  it('skips disposed agents', async () => {
    writeAgents(two, [agent('b1'), agent('gone', { disposedAt: '2026-01-02' })]);
    const { targets } = await read(dispatcher, { select: ['agent.identity.name'], project: 'p2', allAgents: true });
    expect(targets.map((t) => t.id)).toEqual(['b1']);
    expect((await read(dispatcher, { select: ['agent.identity.name'], agentIds: ['gone'] })).targets[0].error).toBe('not_found');
  });
});

describe('values and sources', () => {
  it('shows effective and source by default, and adds stored and names with detail', async () => {
    writeApp('chat-idle-settings.json', { idleTimeoutMinutes: 60 });
    writeApp('experimental-settings.json', { chat: false });
    resetAllSettingsStoresForTests();
    const compact = await read(ordinary(), { select: ['agent.idle.idle_sleep'] });
    expect(compact.targets[0]).toEqual({
      target: 'agent', id: 'a1',
      settings: { 'agent.idle.idle_sleep': { effective: 60, source: 'app', applies: false } },
    });
    const detail = await read(ordinary(), { select: ['agent.idle.idle_sleep'], detail: true });
    expect(detail.targets[0]).toMatchObject({ name: 'a1-name', project_id: 'p1' });
    expect(detail.targets[0].settings['agent.idle.idle_sleep']).toEqual({ stored: null, effective: 60, source: 'app', applies: false });
  });

  it('tells an agent\'s own value from an inherited one', async () => {
    writeAgents(one, [agent('a1', { idleSleep: 15 })]);
    expect((await read(ordinary(), { select: ['agent.idle.idle_sleep'], detail: true })).targets[0].settings['agent.idle.idle_sleep'])
      .toMatchObject({ stored: 15, effective: 15, source: 'agent' });
  });

  describe('an app value: presence in the file, never its value', () => {
    const idle = async () => (await read(ordinary(), { select: ['app.defaults.idle_timeout_minutes'], detail: true })).targets[0].settings['app.defaults.idle_timeout_minutes'];

    it('reads default with no file', async () => {
      expect(await idle()).toEqual({ stored: null, effective: 30, source: 'default' });
    });

    it('reads app when saved, even with the default\'s own value', async () => {
      writeApp('chat-idle-settings.json', { idleTimeoutMinutes: 30 });
      resetAllSettingsStoresForTests();
      expect(await idle()).toEqual({ stored: 30, effective: 30, source: 'app' });
    });

    it('reads default when the file holds other keys only', async () => {
      writeApp('chat-idle-settings.json', { somethingElse: true });
      resetAllSettingsStoresForTests();
      expect(await idle()).toEqual({ stored: null, effective: 30, source: 'default' });
    });

    it('reads uncertain when the file can\'t be read', async () => {
      writeApp('chat-idle-settings.json', '{ not json');
      resetAllSettingsStoresForTests();
      expect(await idle()).toEqual({ stored: null, effective: 30, source: 'uncertain' });
    });

    it('carries through to what an agent inherits', async () => {
      const source = async () => (await read(ordinary(), { select: ['agent.idle.idle_sleep'] })).targets[0].settings['agent.idle.idle_sleep'].source;
      expect(await source()).toBe('default');
      writeApp('chat-idle-settings.json', { idleTimeoutMinutes: 30 });
      resetAllSettingsStoresForTests();
      expect(await source()).toBe('app');
      writeApp('chat-idle-settings.json', '{ not json');
      expect(await source()).toBe('uncertain');
    });

    it('says default for a saved helper cap the store threw out', async () => {
      writeApp('orchestration-settings.json', { globalHelperCap: 100000 });
      resetAllSettingsStoresForTests();
      expect((await read(ordinary(), { select: ['app.defaults.global_helper_cap'], detail: true })).targets[0].settings['app.defaults.global_helper_cap'])
        .toEqual({ stored: 100000, effective: 20, source: 'default' });
    });
  });

  // Retired keys that always read null or on were removed (#3958). Each is an unknown key now,
  // the same refusal as any other name, and old saved values stay where they are.
  const RETIRED_KEYS = [
    'agent.persona', 'agent.persona.persona', 'agent.persona.mission',
    'agent.access.free_agent_mode',
    'agent.mcp.clubhouse_mcp', 'agent.mcp.clubhouse_bridge', 'agent.mcp.clubhouse_mode',
    'project.defaults.persona', 'project.defaults.mission', 'project.defaults.free_agent_mode', 'project.defaults.profile_id',
    'project.modes.clubhouse_mode', 'project.modes.mcp',
    'app.defaults.mcp_enabled', 'app.defaults.clubhouse_mode_enabled',
    'app.system.experimental_copilot_legacy_acp',
  ];

  it.each(RETIRED_KEYS)('reads the retired key %s as unknown, for an agent and the Dispatcher (#3958)', async (key) => {
    for (const actor of [ordinary(), dispatcher]) {
      const refused = await refusal(readSettings(actor, { select: [key] }));
      expect(refused.code).toBe('invalid');
      expect(refused.message).toBe(`Unknown setting: ${key}. list_settings shows what you can read.`);
    }
  });

  it('lists no retired key, and leaves the old saved values on disk (#3958)', async () => {
    writeApp('mcp-settings.json', { enabled: false });
    writeApp('clubhouse-mode-settings.json', { enabled: true });
    writeProjectSettings(one, { agentDefaults: { persona: 'qa', mission: 'ship', freeAgentMode: true, profileId: 'work' } });
    writeAgents(one, [agent('a1', { persona: 'dev', mission: 'mine', freeAgentMode: true, clubhouseModeOverride: true })]);
    resetAllSettingsStoresForTests();
    const before = snapshot(root);
    const listed = (await listSettings(dispatcher)).sections.flatMap((s) => [s.section, ...s.keys]);
    for (const key of RETIRED_KEYS) expect(listed, key).not.toContain(key);
    const { targets } = await read(ordinary(), { select: ['agent.access', 'agent.mcp', 'project.defaults', 'project.modes', 'app.defaults'] });
    const keys = targets.flatMap((t) => Object.keys(t.settings));
    for (const key of RETIRED_KEYS) expect(keys, key).not.toContain(key);
    expect(snapshot(root)).toEqual(before);
    resetAllSettingsStoresForTests();
  });

  it('inherits MCP ids and orchestrator from the project, whatever a retired persona says (#2901)', async () => {
    writeProjectSettings(one, { orchestrator: 'codex-cli', defaultMcps: ['ado'], agentDefaults: { persona: 'qa', mission: 'ship' } });
    const { targets } = await read(ordinary(), { select: ['agent.mcp.mcp_ids', 'agent.cli.provider'], detail: true });
    expect(targets[0].settings).toEqual({
      'agent.mcp.mcp_ids': { stored: null, effective: ['ado'], source: 'project' },
      'agent.cli.provider': { stored: null, effective: 'codex-cli', source: 'project' },
    });
    writeAgents(one, [agent('a1', { persona: 'dev', mission: 'mine', mcpIds: [], orchestrator: 'claude-code' })]);
    const own = await read(ordinary(), { select: ['agent.mcp.mcp_ids', 'agent.cli.provider'] });
    expect(own.targets[0].settings).toEqual({
      'agent.mcp.mcp_ids': { effective: [], source: 'agent' },
      'agent.cli.provider': { effective: 'claude-code', source: 'agent' },
    });
  });

  it('reads the live project defaults whatever a retired free agent default or profile says (#3245, #2749)', async () => {
    writeProjectSettings(one, { orchestrator: 'codex-cli', agentDefaults: { freeAgentMode: true, profileId: 'work', sourceControlProvider: 'azure-devops' } });
    const project = (await read(ordinary(), { select: ['project.defaults'], detail: true })).targets.find((t) => t.target === 'project');
    expect(project?.settings).toEqual({
      'project.defaults.provider': { stored: 'codex-cli', effective: 'codex-cli', source: 'project' },
      'project.defaults.source_control_provider': { stored: 'azure-devops', effective: 'azure-devops', source: 'project' },
      'project.defaults.default_mcps': { stored: [], effective: [], source: 'default' },
    });
  });

  it('reports orchestration with the policy\'s own sources, and a retired persona file decides nothing (#2901)', async () => {
    fs.mkdirSync(path.join(one, '.clubhouse', 'personas'), { recursive: true });
    fs.writeFileSync(path.join(one, '.clubhouse', 'personas', 'lead.md'), '---\norchestration: {"orchestrate": true, "maxHelpers": 3}\n---\nLead.\n');
    writeAgents(one, [agent('a1', { persona: 'lead', orchestration: { control: 'ask-everything' } })]);
    const { targets } = await read(ordinary(), { select: ['agent.orchestration'], detail: true });
    expect(targets[0].settings).toMatchObject({
      'agent.orchestration.orchestrate': { stored: null, effective: false, source: 'default' },
      'agent.orchestration.max_helpers': { stored: null, effective: 5, source: 'default' },
      'agent.orchestration.helper_approvals': { stored: 'ask-everything', effective: 'ask-everything', source: 'agent' },
      'agent.orchestration.helper_access': { stored: null, effective: 'same', source: 'default' },
    });
  });

  it.each(ACCESS_LEVELS)('reports saved %s Access for a sleeping agent', async (access) => {
    writeAgents(one, [agent('a1', { access, ...legacyLaunchFor(access) })]);
    const { settings } = (await read(ordinary(), { select: ['agent.access.access'], detail: true })).targets[0];
    expect(settings['agent.access.access']).toEqual({ stored: access, effective: access, source: 'agent' });
  });

  it.each(ACCESS_LEVELS)('preserves running %s Access over conflicting legacy and saved values', async (access) => {
    const saved = access === 'ask' ? 'full_access' : 'ask';
    writeAgents(one, [agent('a1', { access: saved, ...legacyLaunchFor(saved) })]);
    agentRegistry.register('a1', {
      projectPath: one, orchestrator: 'claude-code', runtime: 'pty',
      launchAccess: { access, ...legacyLaunchFor(saved) },
    });
    const { settings } = (await read(ordinary(), { select: ['agent.access.access'], detail: true })).targets[0];
    expect(settings['agent.access.access']).toEqual({ stored: saved, effective: access, source: 'agent' });
  });

  it.each([
    { freeAgentMode: false, permissionMode: 'skip-all' as const, expected: 'ask' },
    { freeAgentMode: true, permissionMode: 'auto' as const, expected: 'auto' },
    { freeAgentMode: true, permissionMode: 'skip-all' as const, expected: 'full_access' },
    { freeAgentMode: true, expected: 'auto' },
    { expected: 'ask' },
  ])('retains legacy running Access fallback: %j', async ({ expected, ...launchAccess }) => {
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code', runtime: 'pty', launchAccess });
    const { settings } = (await read(ordinary(), { select: ['agent.access.access'] })).targets[0];
    expect(settings['agent.access.access'].effective).toBe(expected);
  });

  it('reports what an awake agent runs with, not only what is saved', async () => {
    writeAgents(one, [agent('a1', { freeAgentMode: true })]);
    expect((await read(ordinary(), { select: ['agent.access.access'] })).targets[0].settings['agent.access.access'].effective).not.toBe('ask');
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code', runtime: 'pty', launchAccess: { freeAgentMode: false, permissionMode: 'auto' } });
    const { settings } = (await read(ordinary(), { select: ['agent.access'] })).targets[0];
    expect(settings['agent.access.access'].effective).toBe('ask');
    expect(settings['agent.access.permission_mode'].effective).toBe('auto');
    expect(Object.keys(settings)).toEqual(['agent.access.access', 'agent.access.permission_mode']);
  });
});

describe('limits', () => {
  const manyProjects = (count: number) => fs.writeFileSync(path.join(dirs.base, 'projects.json'), JSON.stringify({
    version: 1,
    projects: Array.from({ length: count }, (_, i) => ({ id: `p${i}`, name: `n${i}`, path: path.join(root, `n${i}`) })),
  }));

  it('refuses a select that is empty or too long, and a limit out of range', async () => {
    expect((await refusal(readSettings(ordinary(), { select: [] }))).code).toBe('invalid');
    expect((await refusal(readSettings(ordinary(), { select: Array(MAX_SELECT + 1).fill('agent.identity') }))).code).toBe('invalid');
    expect((await refusal(readSettings(ordinary(), { select: ['agent.identity'], limit: MAX_PAGE + 1 }))).code).toBe('invalid');
    expect((await refusal(readSettings(ordinary(), { select: ['agent.identity'], limit: 0 }))).code).toBe('invalid');
    expect((await refusal(readSettings(ordinary(), { select: ['agent.identity'], cursor: 'x' }))).code).toBe('invalid');
    expect((await refusal(readSettings(dispatcher, { select: ['agent.identity'], agentIds: Array(101).fill('x') }))).code).toBe('invalid');
    expect((await refusal(readSettings(dispatcher, { select: ['app.defaults'], allProjects: true }))).code).toBe('invalid');
    expect((await refusal(readSettings(dispatcher, { select: ['agent.identity'], allAgents: true }))).code).toBe('invalid');
  });

  it('pages through targets with a default page and a cursor, reaching every one once', async () => {
    manyProjects(23);
    const seen: Array<string | undefined> = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await read(dispatcher, { select: ['project.identity.name'], allProjects: true, cursor });
      expect(page.total).toBe(23);
      expect(page.targets.length).toBeLessThanOrEqual(10);
      seen.push(...page.targets.map((t) => t.id));
      cursor = page.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(Array.from({ length: 23 }, (_, i) => `p${i}`));
  });

  it('stops a page at the size cap, however few targets that is, and the cursor carries on', async () => {
    const big = 'x'.repeat(1000);
    writeAgents(two, Array.from({ length: 25 }, (_, i) => agent(`b${i}`, { name: `${i}${big}`, persona: big, mission: big })));
    const { sections } = await listSettings(dispatcher);
    const select = sections.map((s) => s.section).filter((s) => s.startsWith('agent.'));
    const seen: Array<string | undefined> = [];
    let cursor: string | undefined;
    do {
      const page = await read(dispatcher, { select, project: 'p2', allAgents: true, limit: 25, detail: true, cursor });
      expect(JSON.stringify(page.targets).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
      expect(page.targets.length).toBeLessThan(25);
      seen.push(...page.targets.map((t) => t.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => `b${i}`));
  });

  it('cuts a single target too big for a page, naming what it left out', async () => {
    const huge = 'x'.repeat(MAX_PAGE_CHARS);
    writeAgents(one, [agent('a1', { color: huge })]);
    const { targets, next_cursor } = await read(ordinary(), { select: ['agent.identity.name', 'agent.identity.color'] });
    expect(JSON.stringify(targets).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
    expect(targets[0].truncated).toBe(true);
    expect(targets[0].omitted).toEqual(['agent.identity.color']);
    expect(targets[0].settings['agent.identity.name'].effective).toBe('a1-name');
    expect(next_cursor).toBeUndefined();
  });

  it('reads no target past the page', async () => {
    const reads = vi.spyOn(agentConfig, 'peekDurableConfigs');
    await read(dispatcher, { select: ['agent.identity.name'], agentIds: ['b1', 'a1', 'peer', 'helper'], limit: 1 });
    // b1 is the only target read: p1 then p2 for it.
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockRestore();
  });
});

describe('reads change nothing', () => {
  /** A project whose first load would write: a duplicate, a malformed helper field, an interrupted creation. */
  function coldProject(): string {
    const cold = path.join(root, 'cold');
    writeAgents(cold, [
      agent('c1', { idleSleep: 15 }),
      agent('c1'),
      { ...agent('c2'), disposable: false },
      agent('c3', { creation: { state: 'creating', startedAt: '2026-01-01' } }),
      // Owned by project one, so loading this project would hand it a new id.
      agent('a1'),
    ]);
    fs.writeFileSync(path.join(dirs.base, 'projects.json'), JSON.stringify({
      version: 1,
      projects: [{ id: 'p1', name: 'one', path: one }, { id: 'pc', name: 'cold', path: cold }],
    }));
    return cold;
  }

  const everything = async () => {
    const { sections } = await listSettings(dispatcher);
    return sections.map((s) => s.section);
  };

  it('writes nothing, for a project not loaded yet included, while explicit verified initialization does write', async () => {
    const cold = coldProject();
    await agentConfig.listDurable(one);
    writeApp('chat-idle-settings.json', { idleTimeoutMinutes: 60 });
    const before = snapshot(root);

    const select = await everything();
    await listSettings(ordinary());
    await readSettings(dispatcher, { select, project: 'pc', allAgents: true, limit: 25, detail: true });
    await readSettings(dispatcher, { select, project: 'pc', agentIds: ['c1'] });
    await readSettings(dispatcher, { select, allProjects: true, agentIds: ['c1', 'c2', 'a1'] });
    await readSettings(ordinary(), { select: select.filter((s) => s !== 'app.system') });
    await agentConfig.flushAllAgentConfigs();
    expect(snapshot(root)).toEqual(before);

    // The fixture is one the loading read would have changed, so the check above means something.
    await agentConfig.initializeDurableProject(cold);
    await agentConfig.flushAllAgentConfigs();
    expect(snapshot(root)).not.toEqual(before);
  });

  it('shows the records of a project not loaded yet as they are on disk', async () => {
    coldProject();
    const { targets } = await read(dispatcher, { select: ['agent.idle.idle_sleep'], project: 'pc', agentIds: ['c1'] });
    expect(targets[0].settings['agent.idle.idle_sleep']).toMatchObject({ effective: 15, source: 'agent' });
  });

  it('creates no folder for a project or base folder that isn\'t there', async () => {
    const gone = path.join(root, 'gone');
    fs.writeFileSync(path.join(dirs.base, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'pg', name: 'gone', path: gone }] }));
    await readSettings(dispatcher, { select: ['project.defaults', 'project.modes'], project: 'pg' });
    await readSettings(dispatcher, { select: ['agent.identity'], project: 'pg', allAgents: true });
    expect(fs.existsSync(gone)).toBe(false);

    dirs.base = path.join(root, 'no-base');
    expect(await peekProjects()).toEqual([]);
    expect(fs.existsSync(dirs.base)).toBe(false);
  });

  it('leaves a project store that needs migrating or recovery alone', async () => {
    const store = path.join(dirs.base, 'projects.json');
    fs.writeFileSync(store, JSON.stringify([{ id: 'p1', name: 'one', path: one }]));
    const before = snapshot(dirs.base);
    expect((await peekProjects()).map((p) => p.id)).toEqual(['p1']);
    expect(snapshot(dirs.base)).toEqual(before);

    fs.writeFileSync(store, '{ corrupt');
    const corrupt = snapshot(dirs.base);
    expect(await peekProjects()).toEqual([]);
    expect(snapshot(dirs.base)).toEqual(corrupt);
  });

  it('leaves the orchestration gate alone, where the policy read would close it', async () => {
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code', runtime: 'pty' });
    setOrchestrationEnabled('a1', true);
    const gateChanges = vi.fn();
    const off = onOrchestrationGateChange(gateChanges);
    await readSettings(ordinary(), { select: ['agent.orchestration'] });
    await readSettings(dispatcher, { select: ['agent.orchestration'], agentIds: ['a1'] });
    expect(isOrchestrationEnabled('a1')).toBe(true);
    expect(gateChanges).not.toHaveBeenCalled();

    await getOrchestrationPolicy(one, 'a1');
    expect(isOrchestrationEnabled('a1')).toBe(false);
    off();
  });

  it('wakes nobody, asks no CLI, and fires no change listener', async () => {
    const select = await everything();
    const changed = vi.fn();
    const off = agentConfig.onAgentConfigChanged(changed);
    const registered = [...agentRegistry.getAllRegistrations().keys()];
    await readSettings(dispatcher, { select, project: 'p1', allAgents: true });
    expect(spawnAgent).not.toHaveBeenCalled();
    expect(getModelOptions).not.toHaveBeenCalled();
    expect(checkAvailability).not.toHaveBeenCalled();
    // Only this test's projects: an earlier test's watcher can still fire as its folder goes.
    expect(changed).not.toHaveBeenCalledWith(one);
    expect(changed).not.toHaveBeenCalledWith(two);
    expect([...agentRegistry.getAllRegistrations().keys()]).toEqual(registered);
    off();
  });
});

describe('opt-in versioned generic discovery (#4142)', () => {
  it('retains ordinary bytes and lists the same scoped keys with safe aliases when opted in', async () => {
    for (const actor of [ordinary(), dispatcher, { scope: 'own' as const, agentId: 'quick-1', projectPath: one }]) {
      const legacy = await listSettings(actor);
      expect(Object.keys(legacy)).toEqual(['sections']);
      const described = await listSettings(actor, 1);
      expect(described).toMatchObject({ schema_version: 1, coverage: 'generic-read-catalog', sections: legacy.sections,
        operations: { read: { tool: 'read_settings' }, preview: 'not-provided-by-generic-settings', write: 'not-provided-by-generic-settings', specialized: 'not-classified' } });
      const aliases = (described as { aliases: Record<string, string> }).aliases;
      const keys = legacy.sections.flatMap(s => s.keys);
      for (const canonical of Object.values(aliases)) expect(keys).toContain(canonical);
      if (actor.scope === 'own' && actor.agentId === 'quick-1') expect(Object.keys(aliases)).not.toContain('agent.cli.orchestrator');
      if (actor.scope === 'own') expect(JSON.stringify(described)).not.toContain('app.system');
      expect(JSON.stringify(described).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
    }
  });
  it('is passive, value-free and identical through the receiving-host reader', async () => {
    writeAgents(one, [agent('a1', { model: CANARY })]);
    const before = snapshot(root);
    const local = await listSettings(ordinary(), 1);
    expect(await readRemoteSettings('a1', 'list_settings', { schema_version: 1 })).toEqual(local);
    expect(JSON.stringify(local)).not.toContain(CANARY);
    expect(snapshot(root)).toEqual(before);
    expect(spawnAgent).not.toHaveBeenCalled();
    expect(getModelOptions).not.toHaveBeenCalled();
    expect(checkAvailability).not.toHaveBeenCalled();
  });
  it.each([0, 2, -1, NaN, null, '1'])('refuses unknown schema versions before filesystem reads (%s)', async version => {
    const peek = vi.spyOn(agentConfig, 'peekDurableConfigs');
    try {
      await expect(listSettings(ordinary(), version as number)).rejects.toMatchObject({ code: 'invalid' });
      expect(peek).not.toHaveBeenCalled();
    } finally { peek.mockRestore(); }
  });
});


describe('versioned read semantics (#4142 slice 2)', () => {
  it('labels configured provider/model choices and unresolved provider defaults without changing ordinary bytes', async () => {
    const ordinaryResult = await read(ordinary(), { select: ['agent.cli'], detail: true });
    expect(ordinaryResult).not.toHaveProperty('schema_version');
    const versioned = await read(ordinary(), { select: ['agent.cli', 'agent.cli.orchestrator'], detail: true, schemaVersion: 1 });
    expect(versioned).toHaveProperty('schema_version', 1);
    const settings = versioned.targets[0].settings;
    expect(settings['agent.cli.model'].semantics).toEqual({ kind: 'configured-choice', provider_facts: 'not-reported', resolution: 'provider-default-unresolved' });
    expect(settings['agent.cli.provider'].semantics).toEqual(settings['agent.cli.orchestrator'].semantics);
    expect(settings['agent.cli.runtime'].semantics).toEqual({ kind: 'next-start-resolution', provider_facts: 'not-reported' });
    for (const [key, value] of Object.entries(ordinaryResult.targets[0].settings)) {
      const { semantics: _semantics, ...legacy } = settings[key];
      expect(legacy).toEqual(value);
    }
  });
  it('keeps saved model choices distinct from the recorded registered runtime, without claiming a running model', async () => {
    writeAgents(one, [agent('a1', { model: 'saved-next-model', runtimeMode: 'chat' })]);
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code', runtime: 'pty' });
    const result = await read(ordinary(), { select: ['agent.cli', 'agent.identity.name'], schemaVersion: 1 });
    const settings = result.targets[0].settings;
    expect(settings['agent.cli.model'].effective).toBe('saved-next-model');
    expect(settings['agent.cli.model'].semantics).toEqual({ kind: 'configured-choice', provider_facts: 'not-reported' });
    expect(settings['agent.cli.runtime'].effective).toBe('terminal');
    expect(settings['agent.cli.runtime'].semantics).toEqual({ kind: 'recorded-registration', provider_facts: 'not-reported' });
    expect(settings['agent.identity.name'].semantics.kind).toBe('unclassified');
    expect(settings['agent.cli.model']).not.toHaveProperty('stored');
  });
  it('marks missing or inconsistent registration runtime evidence unavailable or uncertain', async () => {
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code' });
    const result = await read(ordinary(), { select: ['agent.cli.runtime'], schemaVersion: 1 });
    expect(result.targets[0].settings['agent.cli.runtime'].semantics.kind).toBe('unavailable');
    agentRegistry.setRuntime('a1', 'chat'); // The mock actual runtime remains terminal: no claim on inconsistent evidence.
    const mismatch = await read(ordinary(), { select: ['agent.cli.runtime'], schemaVersion: 1 });
    expect(mismatch.targets[0].settings['agent.cli.runtime'].semantics.kind).toBe('uncertain');
  });
  it('preserves passive host parity, scope refusals and the versioned page bound', async () => {
    const before = snapshot(root);
    const request = { select: ['agent.cli'], schemaVersion: 1 };
    expect(await readRemoteSettings('a1', 'read_settings', { select: ['agent.cli'], schema_version: 1 })).toEqual(await readSettings(ordinary(), request));
    await expect(readSettings(ordinary(), { ...request, agentIds: ['peer'], schemaVersion: 99 })).rejects.toMatchObject({ code: 'out_of_scope' });
    await expect(readSettings(ordinary(), { ...request, schemaVersion: 99 })).rejects.toMatchObject({ code: 'invalid' });
    expect(snapshot(root)).toEqual(before);
    expect(getModelOptions).not.toHaveBeenCalled(); expect(checkAvailability).not.toHaveBeenCalled(); expect(spawnAgent).not.toHaveBeenCalled();
    const page = await readSettings(dispatcher, { select: ['agent.identity.name'], agentIds: Array.from({ length: 25 }, (_, i) => 'missing-' + i), schemaVersion: 1 });
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
  });
});

it('marks a replaced registration uncertain across the settings setup awaits', async () => {
  agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code', runtime: 'pty' });
  const module = await import('./agent-settings-service');
  const original = module.readProjectAgentDefaults;
  const changed = vi.spyOn(module, 'readProjectAgentDefaults').mockImplementationOnce(async projectPath => {
    agentRegistry.untrack('a1');
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code', runtime: 'pty' });
    return original(projectPath);
  });
  try {
    const result = await read(ordinary(), { select: ['agent.cli.runtime', 'agent.idle'], schemaVersion: 1 });
    expect(result.targets[0].settings['agent.cli.runtime'].semantics.kind).toBe('uncertain');
    expect(result.targets[0].settings['agent.idle.idle_sleep'].semantics.kind).toBe('inapplicable');
  } finally { changed.mockRestore(); }
});

it('counts versioned annotations and envelope in the page bound, removing omitted annotations with their settings', async () => {
  writeAgents(one, [agent('a1', { model: 'x'.repeat(10000) })]);
  const result = await readSettings(ordinary(), { select: ['agent.cli'], detail: true, schemaVersion: 1 });
  expect(JSON.stringify(result).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
  const row = result.targets[0] as { settings: Record<string, unknown>; omitted: string[]; truncated: boolean };
  expect(row.truncated).toBe(true);
  expect(row.omitted).toContain('agent.cli.model');
  expect(Object.keys(row.settings)).not.toContain('agent.cli.model');
});

describe('versioned passive idle semantics (#4142 slice 3)', () => {
  it.each([undefined, {}, { idleTimeoutMinutes: 30 }, { idleTimeoutMinutes: 0 }, { idleTimeoutMinutes: 45.5 }])('projects known host policy and inheritance without changing ordinary values: %j', raw => {
    if (raw !== undefined) writeApp('chat-idle-settings.json', raw);
    return (async () => {
      const request = { select: ['app.defaults.idle_timeout_minutes', 'agent.idle.idle_sleep'], detail: true };
      const versioned = await read(ordinary(), { ...request, schemaVersion: 1 });
      const configured = raw && 'idleTimeoutMinutes' in raw ? raw.idleTimeoutMinutes : undefined;
      const app = versioned.targets.find(row => row.target === 'app')!.settings['app.defaults.idle_timeout_minutes'];
      const own = versioned.targets.find(row => row.target === 'agent')!.settings['agent.idle.idle_sleep'];
      expect(app).toMatchObject({ stored: configured ?? null, effective: configured ?? 30, source: configured === undefined ? 'default' : 'app', semantics: { kind: 'configured-choice' } });
      expect(own.effective).toBe(app.effective); expect(own.source).toBe(app.source); expect(own.stored).toBeNull();
      const legacy = await read(ordinary(), request);
      for (let i = 0; i < legacy.targets.length; i++) for (const [key, value] of Object.entries(legacy.targets[i].settings)) {
        const { semantics: _semantics, ...plain } = versioned.targets[i].settings[key];
        // Versioned annotation projection preserves values; ordinary key order is unchanged by its separate path.
        expect(JSON.parse(JSON.stringify(plain))).toEqual(value);
      }
    })();
  });
  it.each(['{broken', JSON.stringify({ idleTimeoutMinutes: -1 }), JSON.stringify({ idleTimeoutMinutes: { secret: CANARY } })])('returns null, avoids idle loads/recovery, and remains passive for unavailable evidence: %s', async raw => {
    writeApp('chat-idle-settings.json', raw);
    const idle = await import('./chat-idle-settings');
    const getter = vi.spyOn(idle.chatIdleSettings, 'getSettings');
    const before = snapshot(root);
    try {
      const result = await read(ordinary(), { select: ['app.defaults.idle_timeout_minutes', 'agent.idle', 'agent.cli.model'], schemaVersion: 1, detail: true });
      for (const row of result.targets) for (const [key, value] of Object.entries(row.settings)) if (key.includes('idle')) {
        expect(value.effective).toBeNull();
        expect(['unavailable', 'uncertain', 'inapplicable']).toContain(value.semantics.kind);
      }
      expect(JSON.stringify(result)).not.toContain(CANARY);
      expect(getter).not.toHaveBeenCalled(); expect(idle.chatIdleSettings.store.peekLoaded?.()).toBeUndefined();
      expect(snapshot(root)).toEqual(before);
      expect(getModelOptions).not.toHaveBeenCalled(); expect(checkAvailability).not.toHaveBeenCalled(); expect(spawnAgent).not.toHaveBeenCalled();
    } finally { getter.mockRestore(); }
  });
  it('honors valid own overrides despite unreadable host policy and marks terminal policy inapplicable', async () => {
    writeApp('chat-idle-settings.json', '{broken');
    writeAgents(one, [agent('a1', { idleSleep: 'never' })]);
    const readIdle = () => read(ordinary(), { select: ['agent.idle'], schemaVersion: 1, detail: true });
    const own = (await readIdle()).targets[0].settings['agent.idle.idle_sleep'];
    expect(own).toMatchObject({ stored: 'never', effective: 0, source: 'agent', semantics: { kind: 'configured-choice' } });
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code', runtime: 'pty' });
    expect((await readIdle()).targets[0].settings['agent.idle.idle_sleep']).toMatchObject({ effective: 0, applies: false, semantics: { kind: 'inapplicable' } });
  });
  it('does not silently inherit invalid own overrides, retains detail-only values, and uses the same host result', async () => {
    writeAgents(one, [agent('a1', { idleSleep: 0 })]);
    const request = { select: ['agent.idle'], schemaVersion: 1 };
    const local = await readSettings(ordinary(), request);
    expect(local).toEqual(await readRemoteSettings('a1', 'read_settings', { select: ['agent.idle'], schema_version: 1 }));
    const value = (local.targets[0] as { settings: Record<string, { effective: unknown; stored?: unknown; semantics: { kind: string } }> }).settings['agent.idle.idle_sleep'];
    expect(value.effective).toBeNull(); expect(value).not.toHaveProperty('stored'); expect(value.semantics.kind).toBe('unavailable');
  });
  it('marks changed primary evidence across setup awaits uncertain rather than mixing two policies', async () => {
    writeApp('chat-idle-settings.json', { idleTimeoutMinutes: 30 });
    const module = await import('./agent-settings-service'); const original = module.readProjectAgentDefaults;
    const changed = vi.spyOn(module, 'readProjectAgentDefaults').mockImplementationOnce(async projectPath => {
      writeApp('chat-idle-settings.json', { idleTimeoutMinutes: 60 });
      return original(projectPath);
    });
    try {
      const result = await read(ordinary(), { select: ['agent.idle'], schemaVersion: 1 });
      expect(result.targets[0].settings['agent.idle.idle_sleep']).toMatchObject({ effective: null, source: 'uncertain', semantics: { kind: 'uncertain' } });
    } finally { changed.mockRestore(); }
  });
});

it('never consumes the NaN-derived idle resolution from the passive view as versioned evidence', async () => {
  writeApp('chat-idle-settings.json', '{broken');
  writeApp('experimental-settings.json', { chat: true });
  const module = await import('./mobile-agents');
  const original = module.buildAgentSettings;
  const minutes = vi.fn(() => { throw new Error('unverified idle minutes consumed'); });
  const source = vi.fn(() => { throw new Error('unverified idle source consumed'); });
  const view = vi.spyOn(module, 'buildAgentSettings').mockImplementationOnce(async (...args) => {
    expect(args[3]).toMatchObject({ passiveIdle: { minutes: null } });
    const result = await original(...args);
    Object.defineProperties(result.settings.idleSleep, { minutes: { get: minutes }, source: { get: source } });
    return result;
  });
  try {
    const result = await read(ordinary(), { select: ['agent.idle', 'agent.cli.model'], schemaVersion: 1 });
    expect(result.targets[0].settings['agent.idle.idle_sleep']).toMatchObject({ effective: null, source: 'uncertain', semantics: { kind: 'uncertain' } });
    expect(minutes).not.toHaveBeenCalled(); expect(source).not.toHaveBeenCalled();
  } finally { view.mockRestore(); }
});

describe('versioned project source-control choice (#4142 slice 4)', () => {
  it.each([undefined, 'github', 'azure-devops'])('classifies only the current project choice without resolving app/legacy values: %s', async sourceControlProvider => {
    writeProjectSettings(one, { agentDefaults: sourceControlProvider ? { sourceControlProvider } : {} });
    writeApp('source-control-settings.json', { provider: 'azure-devops' });
    const request = { select: ['project.defaults.source_control_provider'], detail: true };
    const before = snapshot(root);
    const versioned = await read(ordinary(), { ...request, schemaVersion: 1 });
    const value = versioned.targets[0].settings['project.defaults.source_control_provider'];
    expect(value).toEqual({ stored: sourceControlProvider ?? null, effective: sourceControlProvider ?? null, source: sourceControlProvider ? 'project' : 'default', semantics: { kind: 'configured-choice', provider_facts: 'not-reported' } });
    const { semantics: _semantics, ...plain } = value;
    expect((await read(ordinary(), request)).targets[0].settings['project.defaults.source_control_provider']).toEqual(plain);
    expect(snapshot(root)).toEqual(before);
  });
  it.each(['corrupt', 'invalid', 'backup-only'])('reports unavailable evidence without using permissive readers: %s', async kind => {
    const file = path.join(one, '.clubhouse', 'settings.json');
    if (kind === 'corrupt') { writeProjectSettings(one, {}); fs.writeFileSync(file, '{broken'); }
    if (kind === 'invalid') writeProjectSettings(one, { agentDefaults: { sourceControlProvider: { token: CANARY } } });
    if (kind === 'backup-only') fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.bak', JSON.stringify({ agentDefaults: { sourceControlProvider: 'github' } }));
    const module = await import('./agent-settings-service');
    const defaults = vi.spyOn(module, 'readProjectAgentDefaults'), mcps = vi.spyOn(module, 'readDefaultMcps');
    const before = snapshot(root);
    try {
      const result = await read(ordinary(), { select: ['project.defaults.source_control_provider'], schemaVersion: 1 });
      const value = result.targets[0].settings['project.defaults.source_control_provider'];
      expect(value.effective).toBeNull(); expect(value).not.toHaveProperty('stored'); expect(value.semantics.kind).toBe(kind === 'invalid' ? 'unavailable' : 'uncertain');
      expect(JSON.stringify(result)).not.toContain(CANARY);
      expect(defaults).not.toHaveBeenCalled(); expect(mcps).not.toHaveBeenCalled(); expect(snapshot(root)).toEqual(before);
    } finally { defaults.mockRestore(); mcps.mockRestore(); }
  });
  it('uses the same receiving-host projection and preserves scope and response bounds', async () => {
    writeProjectSettings(one, { agentDefaults: { sourceControlProvider: 'github' } });
    const request = { select: ['project.defaults.source_control_provider'], schemaVersion: 1 };
    const local = await readSettings(ordinary(), request);
    expect(await readRemoteSettings('a1', 'read_settings', { select: request.select, schema_version: 1 })).toEqual(local);
    await expect(readSettings(ordinary(), { ...request, project: 'p2' })).rejects.toMatchObject({ code: 'out_of_scope' });
    expect(JSON.stringify(local).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
    expect(getModelOptions).not.toHaveBeenCalled(); expect(checkAvailability).not.toHaveBeenCalled(); expect(spawnAgent).not.toHaveBeenCalled();
  });
});

describe('versioned configured MCP ID projections (#4142 slice 5)', () => {
  it.each([undefined, [], ['one', 'two']])('distinguishes absent, saved empty and inherited project IDs: %j', async defaultMcps => {
    writeProjectSettings(one, defaultMcps === undefined ? {} : { defaultMcps });
    const result = await read(ordinary(), { select: ['project.defaults.default_mcps', 'agent.mcp'], schemaVersion: 1, detail: true });
    const project = result.targets.find(row => row.target === 'project')!.settings['project.defaults.default_mcps'];
    const own = result.targets.find(row => row.target === 'agent')!.settings['agent.mcp.mcp_ids'];
    expect(project).toEqual({ stored: defaultMcps ?? null, effective: defaultMcps ?? [], source: defaultMcps === undefined ? 'default' : 'project', semantics: { kind: 'configured-choice', provider_facts: 'not-reported' } });
    expect(own).toEqual({ ...project, stored: null });
  });
  it.each([{ mcpIds: [] }, { mcpIds: ['own'] }])('preserves explicit own IDs independently of unreadable project defaults: %j', async ({ mcpIds }) => {
    writeProjectSettings(one, {}); fs.writeFileSync(path.join(one, '.clubhouse', 'settings.json'), '{broken');
    writeAgents(one, [agent('a1', { mcpIds })]);
    const module = await import('./agent-settings-service'); const viewModule = await import('./mobile-agents');
    const defaults = vi.spyOn(module, 'readDefaultMcps'), settings = vi.spyOn(module, 'readProjectAgentDefaults'), view = vi.spyOn(viewModule, 'buildAgentSettings');
    const before = snapshot(root);
    try {
      const result = await read(ordinary(), { select: ['agent.mcp'], schemaVersion: 1, detail: true });
      expect(result.targets[0].settings['agent.mcp.mcp_ids']).toEqual({ stored: mcpIds, effective: mcpIds, source: 'agent', semantics: { kind: 'configured-choice', provider_facts: 'not-reported' } });
      expect(defaults).not.toHaveBeenCalled(); expect(settings).not.toHaveBeenCalled(); expect(view).not.toHaveBeenCalled(); expect(snapshot(root)).toEqual(before);
    } finally { defaults.mockRestore(); settings.mockRestore(); view.mockRestore(); }
  });
  it('reports malformed inherited IDs unavailable instead of falling back or leaking sibling payloads', async () => {
    writeProjectSettings(one, { defaultMcps: ['valid', { token: CANARY }], mcpConfigs: { private: CANARY } });
    const result = await read(ordinary(), { select: ['project.defaults.default_mcps', 'agent.mcp'], schemaVersion: 1 });
    for (const row of result.targets) for (const value of Object.values(row.settings)) {
      expect(value.effective).toBeNull(); expect(value.semantics.kind).toBe('unavailable'); expect(value).not.toHaveProperty('stored');
    }
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });
  it('retains ordinary values and aliases and shares receiving-host scope without probes', async () => {
    writeProjectSettings(one, { defaultMcps: ['configured'] });
    const selection = ['project.defaults.default_mcps', 'agent.mcp'];
    const legacy = await read(ordinary(), { select: selection, detail: true });
    const versioned = await read(ordinary(), { select: selection, detail: true, schemaVersion: 1 });
    for (let i = 0; i < legacy.targets.length; i++) for (const [key, value] of Object.entries(legacy.targets[i].settings)) {
      const { semantics: _semantics, ...plain } = versioned.targets[i].settings[key]; expect(plain).toEqual(value);
    }
    expect(await readRemoteSettings('a1', 'read_settings', { select: selection, detail: true, schema_version: 1 })).toEqual(versioned);
    await expect(readSettings(ordinary(), { select: selection, schemaVersion: 1, project: 'p2' })).rejects.toMatchObject({ code: 'out_of_scope' });
    expect(getModelOptions).not.toHaveBeenCalled(); expect(checkAvailability).not.toHaveBeenCalled(); expect(spawnAgent).not.toHaveBeenCalled();
  });
  it('keeps large configured ID lists inside the existing page bound without partial list claims', async () => {
    writeProjectSettings(one, { defaultMcps: Array(1000).fill('x'.repeat(30)) });
    const result = await readSettings(ordinary(), { select: ['project.defaults.default_mcps'], schemaVersion: 1, detail: true });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
    expect(result.targets[0]).toMatchObject({ truncated: true, omitted: ['project.defaults.default_mcps'], settings: {} });
  });
});

describe('versioned passive global helper cap (#4142 slice 6)', () => {
  it.each([undefined, {}, { globalHelperCap: 20 }, { globalHelperCap: 1 }, { globalHelperCap: 100 }])('distinguishes known default and saved policy: %j', raw => {
    if (raw !== undefined) writeApp('orchestration-settings.json', raw);
    return (async () => {
      const request = { select: ['app.defaults.global_helper_cap'], detail: true };
      const versioned = await read(ordinary(), { ...request, schemaVersion: 1 });
      const configured = raw && 'globalHelperCap' in raw ? raw.globalHelperCap : undefined;
      const value = versioned.targets[0].settings['app.defaults.global_helper_cap'];
      expect(value).toEqual({ stored: configured ?? null, effective: configured ?? 20, source: configured === undefined ? 'default' : 'app', semantics: { kind: 'configured-choice', provider_facts: 'not-reported' } });
      const { semantics: _semantics, ...legacy } = value;
      expect((await read(ordinary(), request)).targets[0].settings['app.defaults.global_helper_cap']).toEqual(legacy);
    })();
  });
  it.each(['{broken', JSON.stringify({ globalHelperCap: 0 }), JSON.stringify({ globalHelperCap: { secret: CANARY }, helperPresets: { private: CANARY } })])('withholds unavailable evidence without the ordinary getter, recovery or payload echo: %s', async raw => {
    writeApp('orchestration-settings.json', raw);
    const module = await import('./orchestration-settings'), getter = vi.spyOn(module, 'getGlobalHelperCap'), before = snapshot(root);
    try {
      const result = await read(ordinary(), { select: ['app.defaults.global_helper_cap'], schemaVersion: 1, detail: true });
      const value = result.targets[0].settings['app.defaults.global_helper_cap'];
      expect(value.effective).toBeNull(); expect(['uncertain', 'unavailable']).toContain(value.semantics.kind);
      expect(JSON.stringify(result)).not.toContain(CANARY); expect(getter).not.toHaveBeenCalled(); expect(snapshot(root)).toEqual(before);
    } finally { getter.mockRestore(); }
  });
  it('withholds cap evidence changed before final assembly using a private receipt', async () => {
    writeApp('orchestration-settings.json', { globalHelperCap: 20 });
    const module = await import('./orchestration-settings'), original = module.readGlobalHelperCapForSettings;
    const changed = vi.spyOn(module, 'readGlobalHelperCapForSettings').mockImplementationOnce(options => {
      const value = original(options); writeApp('orchestration-settings.json', { globalHelperCap: 30 }); return value;
    });
    try {
      const result = await read(ordinary(), { select: ['app.defaults.global_helper_cap'], schemaVersion: 1, detail: true });
      expect(result.targets[0].settings['app.defaults.global_helper_cap']).toEqual({ stored: null, effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } });
    } finally { changed.mockRestore(); }
  });
  it('keeps stored detail private to detail requests and preserves host parity/scope without probes', async () => {
    writeApp('orchestration-settings.json', { globalHelperCap: 8 });
    const select = ['app.defaults.global_helper_cap'], local = await readSettings(ordinary(), { select, schemaVersion: 1 });
    expect(await readRemoteSettings('a1', 'read_settings', { select, schema_version: 1 })).toEqual(local);
    expect((local.targets[0] as { settings: Record<string, unknown> }).settings['app.defaults.global_helper_cap']).not.toHaveProperty('stored');
    await expect(readSettings(ordinary(), { select, project: 'p2', schemaVersion: 1 })).rejects.toMatchObject({ code: 'out_of_scope' });
    expect(getModelOptions).not.toHaveBeenCalled(); expect(checkAvailability).not.toHaveBeenCalled(); expect(spawnAgent).not.toHaveBeenCalled(); expect(JSON.stringify(local).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
  });
});

describe('versioned passive Chat gate (#4142 slice 7)', () => {
  const keys = ['app.defaults.chat_enabled', 'app.system.experimental_chat'];
  it.each([undefined, {}, { chat: false }, { chat: true }])('projects both existing keys as configured gates: %j', async raw => {
    if (raw !== undefined) writeApp('experimental-settings.json', raw);
    const versioned = await read(dispatcher, { select: keys, detail: true, schemaVersion: 1 });
    const saved = raw && 'chat' in raw ? raw.chat : undefined;
    const legacy = await read(dispatcher, { select: keys, detail: true });
    for (const key of keys) {
      const value = versioned.targets[0].settings[key];
      expect(value).toEqual({ stored: saved ?? null, effective: saved ?? true, source: saved === undefined ? 'default' : 'app', semantics: { kind: 'configured-choice', provider_facts: 'not-reported' } });
      const { semantics: _semantics, ...plain } = value; expect(legacy.targets[0].settings[key]).toEqual(plain);
    }
  });
  it.each(['{broken', '[]', JSON.stringify({ chat: { secret: CANARY } }), JSON.stringify({ chat: 'false' })])('does not fall back, coerce or recover invalid evidence: %s', async raw => {
    writeApp('experimental-settings.json', raw);
    const module = await import('./chat-runtime-settings'), getter = vi.spyOn(module, 'isChatEnabled'), before = snapshot(root);
    try {
      const result = await read(dispatcher, { select: keys, detail: true, schemaVersion: 1 });
      for (const key of keys) { const value = result.targets[0].settings[key]; expect(value.effective).toBeNull(); expect(['uncertain', 'unavailable']).toContain(value.semantics.kind); }
      expect(getter).not.toHaveBeenCalled(); expect(snapshot(root)).toEqual(before); expect(JSON.stringify(result)).not.toContain(CANARY);
    } finally { getter.mockRestore(); }
  });
  it('invalidates both aliases when evidence changes before assembly', async () => {
    writeApp('experimental-settings.json', { chat: false });
    const module = await import('./experimental-settings'), original = module.readChatFlagForSettings;
    const changed = vi.spyOn(module, 'readChatFlagForSettings').mockImplementationOnce(options => {
      const value = original(options); writeApp('experimental-settings.json', { chat: true }); return value;
    });
    try {
      const result = await read(dispatcher, { select: keys, detail: true, schemaVersion: 1 });
      for (const key of keys) expect(result.targets[0].settings[key]).toEqual({ stored: null, effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } });
    } finally { changed.mockRestore(); }
  });
  it('preserves own/default versus Dispatcher-system scope, receiving-host parity and detail privacy', async () => {
    writeApp('experimental-settings.json', { chat: false });
    const select = [keys[0]], result = await readSettings(ordinary(), { select, schemaVersion: 1 });
    expect(await readRemoteSettings('a1', 'read_settings', { select, schema_version: 1 })).toEqual(result);
    expect((result.targets[0] as { settings: Record<string, unknown> }).settings[keys[0]]).not.toHaveProperty('stored');
    for (const schemaVersion of [undefined, 1]) await expect(readSettings(ordinary(), { select: [keys[1]], schemaVersion })).rejects.toMatchObject({ code: 'invalid', message: `Unknown setting: ${keys[1]}. list_settings shows what you can read.` });
    expect(getModelOptions).not.toHaveBeenCalled(); expect(checkAvailability).not.toHaveBeenCalled(); expect(spawnAgent).not.toHaveBeenCalled();
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(MAX_PAGE_CHARS);
  });
});

/** Saved metadata and synthetic display evidence only: no provider discovery or session startup. */
describe('passive Context and Effort catalog reads (#4142)', () => {
  const select = ['agent.cli.context_window', 'agent.cli.effort'];
  const readChoices = (extra: Partial<ReadSettingsRequest> = {}) => readSettings(ordinary(), { select, schemaVersion: 1, detail: true, ...extra }) as Promise<{
    targets: Array<{ settings: Record<string, { stored?: unknown; source: string; effective: { next_start: { value: string | null; state: string }; running: Record<string, unknown> }; semantics?: { kind: string; provider_facts: string } }> }>;
  }>;
  function live(values: ChatDetailsValues) {
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'copilot-cli', runtime: 'chat' });
    const evidence: ChatDetailsEvidence = { version: 1, agentId: 'a1', sessionId: 'private-session', runId: 'private-run', nativeSessionId: 'private-native',
      providerId: 'copilot-cli', driver: 'copilot_sdk', startedAt: 100, startSeq: 1, readAt: 200, lastSeq: 3, completeFromStart: true,
      values, observedAt: Object.fromEntries(Object.keys(values).map(key => [key, 200])), omitted: {} };
    const runtime = { kind: 'chat', agentId: 'a1', isRunning: () => true, getSessionId: () => 'private-session',
      getDisplayRunId: () => 'private-run', getNativeSessionId: () => 'private-native', getDetailsEvidence: vi.fn(() => evidence) };
    choices.runtime = runtime as unknown as AgentRuntime;
    return { evidence, runtime };
  }
  beforeEach(() => {
    registerBuiltinProviders();
    vi.spyOn(contextCatalog, 'contextWindowOptionsFor').mockRejectedValue(new Error('Catalog query forbidden'));
    for (const provider of getAllProviders()) {
      vi.spyOn(provider, 'getModelOptions').mockRejectedValue(new Error('Provider query forbidden'));
      if (provider.listModels) vi.spyOn(provider, 'listModels').mockRejectedValue(new Error('Provider query forbidden'));
      if (provider.getContextWindowOptions) vi.spyOn(provider, 'getContextWindowOptions').mockRejectedValue(new Error('Provider query forbidden'));
    }
  });
  afterEach(() => {
    expect(contextCatalog.contextWindowOptionsFor).not.toHaveBeenCalled();
    for (const provider of getAllProviders()) {
      expect(provider.getModelOptions).not.toHaveBeenCalled();
      if (provider.listModels) expect(provider.listModels).not.toHaveBeenCalled();
      if (provider.getContextWindowOptions) expect(provider.getContextWindowOptions).not.toHaveBeenCalled();
    }
    expect(spawnAgent).not.toHaveBeenCalled(); expect(getModelOptions).not.toHaveBeenCalled(); expect(checkAvailability).not.toHaveBeenCalled();
  });
  it('lists both keys and distinguishes saved next-start overrides from unresolved inherited CLI defaults', async () => {
    expect((await listSettings(ordinary())).sections.flatMap(section => section.keys)).toEqual(expect.arrayContaining(select));
    let settings = (await readChoices()).targets[0].settings;
    for (const key of select) expect(settings[key]).toEqual({ stored: null, source: 'default', effective: {
      next_start: { value: null, state: 'provider-default-unresolved' },
      running: key.endsWith('context_window') ? { state: 'not-running', requested: null, reported_tokens: null, activation: 'not confirmed' } : { state: 'not-running' },
    }, semantics: { kind: 'configured-choice', provider_facts: 'not-reported' } });
    writeAgents(one, [agent('a1', { contextWindow: 'long_context', effort: 'high', mcpConfigs: { private: { token: CANARY } } })]);
    const before = snapshot(root);
    settings = (await readChoices()).targets[0].settings;
    expect(settings[select[0]]).toMatchObject({ stored: 'long_context', source: 'agent', effective: { next_start: { value: 'long_context', state: 'configured-choice' } } });
    expect(settings[select[1]]).toMatchObject({ stored: 'high', source: 'agent', effective: { next_start: { value: 'high', state: 'configured-choice' } } });
    expect(snapshot(root)).toEqual(before); expect(JSON.stringify(settings)).not.toContain(CANARY);
  });
  it.each(['create', 'resume'] as const)('separates requested tier, numeric report and saved choice at %s without inferring activation', async operation => {
    writeAgents(one, [agent('a1', { orchestrator: 'copilot-cli', model: 'm', contextWindow: 'long_context', effort: 'high' })]);
    live({ model: 'm', contextRequest: { provider: 'copilot-cli', configuredModel: 'm', model: 'm', tier: 'long_context', operation },
      contextLimits: { effectiveTokens: 200000, compactAtTokens: null, reservedTokens: null }, effort: { value: 'low', isDefault: false },
      models: [{ id: CANARY, label: CANARY }] });
    const before = snapshot(root), result = await readChoices(), settings = result.targets[0].settings;
    expect(settings[select[0]]).toMatchObject({ stored: 'long_context', source: 'agent', effective: { running: {
      state: 'provider-reported', provider: 'copilot-cli', requested: { value: 'long_context', operation }, reported_tokens: 200000, activation: 'not confirmed',
    } }, semantics: { provider_facts: 'reported' } });
    expect(settings[select[1]]).toMatchObject({ stored: 'high', source: 'agent', effective: {
      next_start: { value: 'high' }, running: { state: 'provider-reported', value: 'low', is_default: false },
    }, semantics: { provider_facts: 'reported' } });
    const raw = JSON.stringify(result); for (const privateValue of [CANARY, 'private-session', 'private-run', 'private-native']) expect(raw).not.toContain(privateValue);
    expect(snapshot(root)).toEqual(before);
  });
  it('reuses the Context waiting state and keeps reported effort defaults distinct from inherited defaults', async () => {
    writeAgents(one, [agent('a1', { orchestrator: 'copilot-cli', model: 'm', contextWindow: 'default' })]);
    const { evidence } = live({ model: 'm', contextRequest: { provider: 'copilot-cli', configuredModel: 'm', model: 'm', tier: 'long_context', operation: 'resume' },
      context: { used: 20, size: 200000 }, effort: { value: 'medium', isDefault: true } });
    let settings = (await readChoices()).targets[0].settings;
    expect(settings[select[0]].effective.running).toMatchObject({ activation: 'waiting', reported_tokens: 200000 });
    expect(settings[select[1]]).toMatchObject({ stored: null, source: 'default', effective: {
      next_start: { value: null, state: 'provider-default-unresolved' }, running: { value: 'medium', is_default: true },
    } });
    evidence.values.model = 'different-running-model';
    settings = (await readChoices()).targets[0].settings;
    expect(settings[select[0]].effective.running.activation).toBe('not confirmed');
  });
  it('marks missing terminal evidence unavailable without promoting a registration to provider facts', async () => {
    agentRegistry.register('a1', { projectPath: one, orchestrator: 'claude-code', runtime: 'pty' });
    const settings = (await readChoices()).targets[0].settings;
    for (const key of select) expect(settings[key]).toMatchObject({ effective: { running: { state: 'unavailable' } }, semantics: { provider_facts: 'not-reported' } });
  });
  it('keeps a successful SDK open request separate from a provider-reported limit', async () => {
    writeAgents(one, [agent('a1', { orchestrator: 'copilot-cli', model: 'm', contextWindow: 'long_context' })]);
    live({ model: 'm', contextRequest: { provider: 'copilot-cli', configuredModel: 'm', model: 'm', tier: 'long_context', operation: 'create' } });
    expect((await readChoices()).targets[0].settings[select[0]]).toMatchObject({ effective: { running: {
      state: 'recorded-request', requested: { value: 'long_context', operation: 'create' }, reported_tokens: null, activation: 'not confirmed',
    } }, semantics: { provider_facts: 'not-reported' } });
  });
  it('does not infer a tier from a numeric limit alone or confuse a retained stopped runtime with drift', async () => {
    const { evidence, runtime } = live({ contextLimits: { effectiveTokens: 200000, compactAtTokens: null, reservedTokens: null } });
    expect((await readChoices()).targets[0].settings[select[0]]).toMatchObject({ effective: { running: {
      state: 'provider-reported', requested: null, reported_tokens: 200000, activation: 'not confirmed',
    } } });
    runtime.isRunning = () => false;
    evidence.values = {};
    const settings = (await readChoices()).targets[0].settings;
    for (const field of select) expect(settings[field]).toMatchObject({ source: 'default', effective: { running: { state: 'unavailable' } } });
  });
  it.each(['agentId', 'sessionId', 'runId', 'nativeSessionId', 'providerId'] as const)('refuses a mismatched %s report without exporting it', async key => {
    const { evidence } = live({ effort: { value: 'low', isDefault: false } });
    evidence[key] = 'wrong-identity';
    const settings = (await readChoices()).targets[0].settings;
    for (const field of select) expect(settings[field]).toMatchObject({ effective: { running: { state: 'uncertain' } }, semantics: { provider_facts: 'not-reported' } });
    expect(JSON.stringify(settings)).not.toContain('wrong-identity');
  });
  it('withholds both fields when the current run changes during display capture', async () => {
    const { runtime } = live({ effort: { value: 'low', isDefault: false } });
    runtime.getDetailsEvidence.mockImplementationOnce(() => { choices.runtime = undefined; return undefined; });
    const settings = (await readChoices()).targets[0].settings;
    for (const field of select) expect(settings[field]).toEqual({ stored: null, effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } });
  });
  it('refuses invalid selected values without echoing them or silently inheriting', async () => {
    writeAgents(one, [agent('a1', { contextWindow: { secret: CANARY }, effort: CANARY + '; invalid' } as unknown as Partial<DurableAgentConfig>)]);
    const settings = (await readChoices()).targets[0].settings;
    for (const field of select) expect(settings[field]).toEqual({ stored: null, effective: null, source: 'agent', semantics: { kind: 'unavailable', provider_facts: 'not-reported' } });
    expect(JSON.stringify(settings)).not.toContain(CANARY);
  });
  it('stays passive for mixed/whole-section reads and preserves detail, host parity and scope', async () => {
    writeAgents(one, [agent('a1', { contextWindow: 'long_context', effort: 'high' })]);
    const before = snapshot(root);
    for (const schemaVersion of [undefined, 1]) {
      const local = await readChoices({ select: ['agent.cli'], detail: false, schemaVersion });
      for (const field of select) expect(local.targets[0].settings[field]).not.toHaveProperty('stored');
      const remote = await readRemoteSettings('a1', 'read_settings', { select: ['agent.cli'], ...(schemaVersion && { schema_version: schemaVersion }) });
      expect(remote).toEqual(local);
    }
    await expect(readSettings(ordinary(), { select, agentIds: ['peer'] })).rejects.toMatchObject({ code: 'out_of_scope' });
    expect(snapshot(root)).toEqual(before);
  });
});

describe('provider_runtime through resolveLaunchPlan (#5462)', () => {
  const KEY = 'app.defaults.provider_runtime';
  const CLIS = ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'];
  const each = (mode: string) => Object.fromEntries(CLIS.map((id) => [id, mode]));
  const readRuntime = async () => (await read(dispatcher, { select: [KEY], detail: true })).targets[0].settings[KEY];
  beforeEach(() => { choices.clis = CLIS.map((id) => ({ id, capabilities: { permissions: true } })); });

  // The app setting has no agent, so only the cases without an agent override apply.
  it.each(RUNTIME_PREFERENCE_CASES.filter((c) => c.runtimeMode === undefined))('keeps the whole value: $name', async ({ provider, chatEnabled, providerRuntime, mode }) => {
    writeApp('experimental-settings.json', { chat: chatEnabled });
    writeApp('chat-runtime-settings.json', providerRuntime);
    const setting = providerRuntime[provider];
    const expected = {
      stored: setting ? { [provider]: setting.mode } : {},
      effective: { ...each(chatEnabled ? 'chat' : 'terminal'), [provider]: mode },
      source: setting ? 'app' : 'default',
    };
    // The preference alone is reported: no registered driver doesn't change it.
    for (const driver of [true, false]) {
      choices.driver = driver;
      resetAllSettingsStoresForTests();
      const value = await readRuntime();
      expect(value).toStrictEqual(expected);
      expect(Object.keys(value.effective as object)).toEqual(CLIS);
      expect(value.effective).toEqual(Object.fromEntries(CLIS.map((id) => [id, resolveLaunchRuntimePreference(id).mode])));
    }
  });

  it('reports each CLI by its own setting, whatever an agent overrides', async () => {
    writeAgents(one, [agent('a1', { runtimeMode: 'chat' })]);
    writeApp('chat-runtime-settings.json', { 'codex-cli': { mode: 'terminal' }, 'copilot-cli': { mode: 'chat' } });
    resetAllSettingsStoresForTests();
    expect(await readRuntime()).toStrictEqual({
      stored: { 'codex-cli': 'terminal', 'copilot-cli': 'chat' },
      effective: { ...each('chat'), 'codex-cli': 'terminal' },
      source: 'app',
    });
  });

  it('is uncertain, at the defaults, when the saved settings are unreadable', async () => {
    writeApp('chat-runtime-settings.json', '{ "codex-cli": { "mode": "term');
    resetAllSettingsStoresForTests();
    expect(await readRuntime()).toStrictEqual({ stored: null, effective: each('chat'), source: 'uncertain' });
  });
});
