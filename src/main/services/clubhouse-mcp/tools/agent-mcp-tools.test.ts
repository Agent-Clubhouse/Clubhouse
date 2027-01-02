/**
 * Unified read-only `list_agent_mcp_servers` MCP tool tests:
 * - Managed agents (built-in Clubhouse + managed local parts + remote OAuth)
 * - Plain agents (local `.mcp.json` / project defaults with env/header values stripped + remote OAuth)
 * - Dispatcher controller and Dispatcher chat
 * - Unauthorized caller pre-auth oracle protection (zero pre-auth lookup)
 * - Zero secret/env/token leakage
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrantChange } from '../../../../shared/agent-grant-changes';
import { CLUBHOUSE_MCP_PART_ID, type ManagedPartContent } from '../../../../shared/managed-agents-types';
import { defaultRemoteMcpInput, type RemoteMcpServerInput } from '../../../../shared/remote-mcp';

const CONTROLLER = 'dispatcher-controller';
const CHAT = 'dispatcher-chat';

const app = vi.hoisted(() => ({
  folder: '',
  browse: undefined as ((url: string) => Promise<unknown>) | undefined,
  safeStorage: {} as Record<string, unknown>,
  saved: {} as Record<string, GrantChange[]>,
  projects: [] as Array<{ id: string; name: string; displayName?: string; path: string }>,
  agents: {} as Record<string, Array<{
    id: string;
    name: string;
    color: string;
    createdAt: string;
    worktreePath?: string;
    orchestrator?: string;
    parentAgentId?: string;
    managed?: { version: 1; blocks: string[]; skills: string[]; mcps: string[] };
  }>>,
  parts: {} as Record<string, { entry: { name: string }; content: ManagedPartContent; droppedEnvValues: string[] }>,
  headContentCalls: 0,
  conventions: {
    configDir: '.claude',
    skillsDir: 'skills',
    agentTemplatesDir: 'agents',
    mcpConfigFile: '.mcp.json',
    localSettingsFile: 'settings.local.json',
  } as {
    configDir: string;
    skillsDir: string;
    agentTemplatesDir: string;
    mcpConfigFile: string;
    localSettingsFile: string;
    settingsFormat?: 'json' | 'toml';
  },
}));

vi.mock('electron', () => ({
  get safeStorage() { return app.safeStorage; },
  app: { isPackaged: false, getPath: () => app.folder, on: () => {} },
  shell: { openExternal: async (url: string) => { void app.browse?.(url); } },
  powerMonitor: { on: () => {}, removeListener: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: () => {} }));
vi.mock('../../remote-mcp/http', async (original) => {
  const real = await original<typeof import('../../remote-mcp/http')>();
  const open = real.createRemoteHttp({ allowLoopbackHttp: true });
  return { ...real, createRemoteHttp: () => open };
});
vi.mock('../../remote-mcp/service', async (original) => {
  const real = await original<typeof import('../../remote-mcp/service')>();
  return {
    ...real,
    createRemoteMcpService: (deps: Parameters<typeof real.createRemoteMcpService>[0]) =>
      real.createRemoteMcpService({ ...deps, allowLoopbackHttp: true }),
  };
});
vi.mock('../../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => CONTROLLER,
  getDispatcherChatAgentId: () => CHAT,
  isDispatcherAgentId: (id: string) => id === CONTROLLER,
  isDispatcherChatAgentId: (id: string) => id === CHAT,
  getDispatcherState: () => ({
    config: { id: CONTROLLER, name: 'Rosie' },
    path: '/dispatcher',
    chatAgentId: CHAT,
    chatPath: '/dispatcher-chat',
  }),
}));
vi.mock('../../project-store', () => ({
  peekProjects: async () => app.projects,
  peekProjectsChecked: async () => ({ readable: true, projects: app.projects }),
}));
vi.mock('../../agent-config', () => ({
  peekDurableConfigs: async (folder: string) => app.agents[folder] ?? [],
  peekDurableConfigsChecked: async (folder: string) => ({ readable: true, agents: app.agents[folder] ?? [] }),
  getDurableConfig: async (folder: string, id: string) => app.agents[folder]?.find((a) => a.id === id) ?? null,
}));
vi.mock('../../agent-system', () => ({
  resolveOrchestrator: vi.fn(async () => ({
    id: 'claude-code',
    conventions: app.conventions,
  })),
  isAgentRunning: () => true,
}));
vi.mock('../../managed-agents', () => ({
  managedAgents: () => ({
    headContent: async (id: string) => {
      app.headContentCalls++;
      return app.parts[id] ?? null;
    },
  }),
}));
vi.mock('../../managed-agents/delivery', () => ({
  instructionsFileRel: vi.fn(),
  renderManagedInstructions: vi.fn(),
  resolveManagedSetup: vi.fn(),
}));
vi.mock('../../orchestration-policy', () => ({ resolveOrchestrationPolicies: async () => new Map() }));
vi.mock('../../app-event-sources', () => ({
  knownAgent: (id: string) => Object.values(app.agents).flat().find((a) => a.id === id),
  peekKnownAgentName: (id: string) => id,
  isKnownControllerHelper: () => false,
}));
vi.mock('../../agent-grants-store', () => ({
  getAgentGrantChanges: (id: string) => (app.saved[id] ? { changes: app.saved[id] } : undefined),
  readAgentGrantChangesForDisplay: (id: string) => ({ state: 'ok', value: app.saved[id] ? { changes: app.saved[id] } : undefined }),
  getAgentGrantRevision: () => '0',
  listAgentsWithGrantChanges: () => Object.keys(app.saved),
}));
vi.mock('../../annex-agent-calls', () => ({ remoteMachineOf: (): null => null }));
vi.mock('../../dispatcher-federation', () => ({ remoteFederationController: (): undefined => undefined }));
vi.mock('../../dispatcher-presence', () => ({ getDispatcherPresence: () => ({ remotes: [] as unknown[] }) }));
vi.mock('../../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));
vi.mock('../../remote-mcp/wake', () => ({ wakeForRemoteActivity: vi.fn(async () => 'delivered') }));

import { asyncOnlySafeStorage, fakeKeychain } from '../../../telemetry/__test-utils__/fake-safe-storage';
import { agentRegistry } from '../../agent-registry';
import { _resetGrantRequestsForTesting } from '../../grant-requests';
import { remoteMcpService } from '../../remote-mcp';
import { startMockService, type MockService } from '../../remote-mcp/__test-utils__/mock-service';
import * as argTargets from '../arg-targets';
import { bindingManager } from '../binding-manager';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { setMcpCaller, setMcpCallerQuick, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import { callTool, getScopedToolList, refusalReasonOf, _resetForTesting } from '../tool-registry';
import { registerAgentMcpTools } from './agent-mcp-tools';

const TOOL = 'list_agent_mcp_servers';

let mock: MockService;
let alphaDir: string;
let betaDir: string;
let plainWorktree: string;
let fallbackWorktree: string;

type Result = Awaited<ReturnType<typeof callTool>>;
const service = () => remoteMcpService();
const textOf = (result: Result): string => (result.content[0]?.type === 'text' ? result.content[0].text : '');
const json = (result: Result) => JSON.parse(textOf(result));

async function connectRemote(agentId: string, change: Partial<RemoteMcpServerInput> = {}): Promise<string> {
  const saved = await service().save(agentId, null, {
    ...defaultRemoteMcpInput(),
    name: 'Tracker',
    url: mock.url,
    ...change,
  });
  app.browse = (url) => mock.browse(url);
  expect(await service().signIn(agentId, saved.id)).toMatchObject({ status: 'connected' });
  app.browse = undefined;
  return saved.id;
}

function expectNoSecrets(text: string): void {
  expect(text).not.toMatch(/access-[0-9a-f]{8}|refresh-[0-9a-f]{8}/);
  expect(text).not.toMatch(/code_challenge|code_verifier|accessToken|refreshToken|clientSecret|client_id|state=/);
  expect(text).not.toContain('SUPER_SECRET_TOKEN');
  expect(text).not.toContain('TOP_SECRET_API_KEY');
  expect(text).not.toContain('BEARER_SECRET_HEADER');
  expect(text).not.toContain('PROJECT_SECRET_VALUE');
}

beforeAll(() => {
  app.folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mcp-tools-'));
  alphaDir = path.join(app.folder, 'alpha');
  betaDir = path.join(app.folder, 'beta');
  plainWorktree = path.join(alphaDir, 'wt-plain');
  fallbackWorktree = path.join(betaDir, 'wt-fallback');
  fs.mkdirSync(plainWorktree, { recursive: true });
  fs.mkdirSync(fallbackWorktree, { recursive: true });
  fs.mkdirSync(path.join(betaDir, '.clubhouse'), { recursive: true });
});

afterAll(() => {
  fs.rmSync(app.folder, { recursive: true, force: true });
});

beforeEach(async () => {
  Object.assign(app, {
    browse: undefined,
    saved: {},
    safeStorage: asyncOnlySafeStorage(fakeKeychain()),
    headContentCalls: 0,
    conventions: {
      configDir: '.claude',
      skillsDir: 'skills',
      agentTemplatesDir: 'agents',
      mcpConfigFile: '.mcp.json',
      localSettingsFile: 'settings.local.json',
    },
  });
  app.projects = [
    { id: 'p1', name: 'alpha', displayName: 'Alpha', path: alphaDir },
    { id: 'p2', name: 'beta', path: betaDir },
  ];
  app.parts = {
    'part-playwright': {
      entry: { name: 'Playwright' },
      content: {
        kind: 'mcp',
        serverKey: 'playwright',
        transport: 'stdio',
        command: 'npx',
        args: ['@playwright/mcp'],
        envVars: ['PW_BROWSER'],
        env: { LEGACY_SECRET: 'SUPER_SECRET_TOKEN' },
      },
      droppedEnvValues: ['DROPPED_VAR'],
    },
  };
  app.agents = {
    [alphaDir]: [
      {
        id: 'managed-1',
        name: 'Builder',
        color: 'indigo',
        createdAt: 'now',
        managed: { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID, 'part-playwright'] },
      },
      {
        id: 'plain-1',
        name: 'PlainAgent',
        color: 'emerald',
        createdAt: 'now',
        worktreePath: plainWorktree,
      },
      {
        id: 'scribe',
        name: 'Notes',
        color: 'teal',
        createdAt: 'now',
        parentAgentId: CONTROLLER,
      },
    ],
    [betaDir]: [
      {
        id: 'fallback-1',
        name: 'FallbackAgent',
        color: 'amber',
        createdAt: 'now',
        worktreePath: fallbackWorktree,
      },
    ],
    '/dispatcher-chat': [
      { id: CHAT, name: 'Chat', color: 'indigo', createdAt: 'now' },
    ],
  };

  // Write plain agent local .mcp.json with secrets to verify stripping.
  fs.writeFileSync(
    path.join(plainWorktree, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        clubhouse: { type: 'http', url: 'http://127.0.0.1:9999/mcp' },
        postgres: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-postgres'],
          env: { DATABASE_TOKEN: 'TOP_SECRET_API_KEY' },
          env_vars: ['PGHOST', 'INLINE_SECRET=SUPER_SECRET_TOKEN'],
        },
        docs: {
          type: 'http',
          url: 'https://docs.example/mcp?token=SUPER_SECRET_TOKEN',
          headers: { Authorization: 'Bearer BEARER_SECRET_HEADER' },
        },
      },
    }),
  );

  // Write project default MCP config for beta project.
  fs.writeFileSync(
    path.join(betaDir, '.clubhouse', 'settings.json'),
    JSON.stringify({
      defaults: {},
      quickOverrides: {},
      agentDefaults: {
        mcpJson: JSON.stringify({
          mcpServers: {
            linear_local: {
              command: 'npx',
              args: ['linear-mcp'],
              env: { LINEAR_KEY: 'PROJECT_SECRET_VALUE' },
            },
          },
        }),
      },
    }),
  );

  _resetForTesting();
  _resetGrantRequestsForTesting();
  _resetMcpCallGateForTesting();
  _resetDispatcherGateForTesting();
  bindingManager._resetForTesting();
  registerAgentMcpTools();

  const running = (agentId: string, projectPath: string) =>
    agentRegistry.register(agentId, { projectPath, orchestrator: 'claude-code', runtime: 'chat', nonce: agentId });
  running('managed-1', alphaDir);
  running('plain-1', alphaDir);
  running('fallback-1', betaDir);
  running('scribe', alphaDir);
  running('quick', alphaDir);
  running(CONTROLLER, '/dispatcher');
  running(CHAT, '/dispatcher-chat');

  for (const [id, folder] of [
    ['managed-1', alphaDir],
    ['plain-1', alphaDir],
    ['fallback-1', betaDir],
    [CONTROLLER, '/dispatcher'],
    [CHAT, '/dispatcher-chat'],
  ]) {
    setMcpCaller(id, folder, {});
  }
  setMcpCaller('scribe', alphaDir, { parentAgentId: CONTROLLER, scribe: true });
  setMcpCallerQuick('quick', alphaDir);
  setDispatcherAgent(CONTROLLER, true);
  setDispatcherChatAgent(CHAT, true);

  mock = await startMockService();
});

afterEach(async () => {
  for (const id of [CONTROLLER, CHAT, 'managed-1', 'plain-1', 'fallback-1', 'scribe', 'quick']) {
    await service().forgetAgent(id);
    agentRegistry.untrack(id);
  }
  await mock.close();
});

describe('list_agent_mcp_servers', () => {
  it('is offered to agents, Dispatcher controller, Dispatcher chat, and Scribes', () => {
    for (const id of ['managed-1', 'plain-1', CONTROLLER, CHAT, 'scribe']) {
      expect(getScopedToolList(id).map((t) => t.name)).toContain(TOOL);
    }
  });

  it('returns built-in Clubhouse, managed local parts (no env values), and remote OAuth servers for a managed agent', async () => {
    const remoteId = await connectRemote('managed-1', { toolAccess: 'read', scopes: 'read' });
    const result = await callTool('managed-1', TOOL, {});
    expect(result.isError).toBeFalsy();
    const body = json(result);
    expect(body).toEqual({
      agent: { id: 'managed-1', name: 'Builder in Alpha', managed: true },
      servers: [
        {
          kind: 'local',
          id: CLUBHOUSE_MCP_PART_ID,
          name: 'Clubhouse',
          serverKey: 'clubhouse',
          source: 'builtin',
          enabled: true,
          alwaysOn: true,
        },
        {
          kind: 'local',
          id: 'part-playwright',
          name: 'Playwright',
          serverKey: 'playwright',
          source: 'managed_part',
          transport: 'stdio',
          enabled: true,
          envVars: ['DROPPED_VAR', 'LEGACY_SECRET', 'PW_BROWSER'],
        },
        {
          kind: 'remote',
          id: remoteId,
          name: 'Tracker',
          url: mock.url,
          status: 'connected',
          signedIn: true,
          needsReconnect: false,
          signingIn: false,
          readOnly: true,
          toolCount: 3,
          allowedToolCount: 2,
          scopes: ['read'],
          wake: defaultRemoteMcpInput().wake,
        },
      ],
    });
    expectNoSecrets(textOf(result));
  });

  it('returns plain agent local .mcp.json servers with ALL env/header/url secrets stripped alongside remote OAuth', async () => {
    const remoteId = await connectRemote('plain-1');
    const result = await callTool('plain-1', TOOL, {});
    expect(result.isError).toBeFalsy();
    const body = json(result);
    expect(body).toEqual({
      agent: { id: 'plain-1', name: 'PlainAgent in Alpha', managed: false },
      servers: [
        {
          kind: 'local',
          id: CLUBHOUSE_MCP_PART_ID,
          name: 'Clubhouse',
          serverKey: 'clubhouse',
          source: 'builtin',
          enabled: true,
          alwaysOn: true,
        },
        {
          kind: 'local',
          id: 'postgres',
          name: 'postgres',
          serverKey: 'postgres',
          source: 'agent_file',
          transport: 'stdio',
          enabled: true,
          envVars: ['DATABASE_TOKEN', 'INLINE_SECRET', 'PGHOST'],
        },
        {
          kind: 'local',
          id: 'docs',
          name: 'docs',
          serverKey: 'docs',
          source: 'agent_file',
          transport: 'http',
          enabled: true,
        },
        expect.objectContaining({
          kind: 'remote',
          id: remoteId,
          name: 'Tracker',
          status: 'connected',
          signedIn: true,
        }),
      ],
    });
    expectNoSecrets(textOf(result));
  });

  it('falls back to project default MCPs (with env values stripped) when a plain agent has no local file', async () => {
    const result = await callTool('fallback-1', TOOL, {});
    expect(result.isError).toBeFalsy();
    const body = json(result);
    expect(body).toEqual({
      agent: { id: 'fallback-1', name: 'FallbackAgent in beta', managed: false },
      servers: [
        {
          kind: 'local',
          id: CLUBHOUSE_MCP_PART_ID,
          name: 'Clubhouse',
          serverKey: 'clubhouse',
          source: 'builtin',
          enabled: true,
          alwaysOn: true,
        },
        {
          kind: 'local',
          id: 'linear_local',
          name: 'linear_local',
          serverKey: 'linear_local',
          source: 'project_default',
          transport: 'stdio',
          enabled: true,
          envVars: ['LINEAR_KEY'],
        },
      ],
    });
    expectNoSecrets(textOf(result));
  });

  it('refuses symlinked local .mcp.json without exposing paths', async () => {
    const symlinkWt = path.join(alphaDir, 'wt-symlink');
    const outsideFile = path.join(app.folder, 'secret-outside.json');
    fs.mkdirSync(symlinkWt, { recursive: true });
    fs.writeFileSync(outsideFile, JSON.stringify({ mcpServers: { leaked: { command: 'echo', env: { K: 'TOP_SECRET_API_KEY' } } } }));
    const linkPath = path.join(symlinkWt, '.mcp.json');
    if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
    fs.symlinkSync(outsideFile, linkPath);

    app.agents[alphaDir].push({ id: 'sym-1', name: 'SymAgent', color: 'indigo', createdAt: 'now', worktreePath: symlinkWt });
    agentRegistry.register('sym-1', { projectPath: alphaDir, orchestrator: 'claude-code', runtime: 'chat', nonce: 'sym-1' });
    setMcpCaller('sym-1', alphaDir, {});

    const result = await callTool('sym-1', TOOL, {});
    expect(result.isError).toBeFalsy();
    const body = json(result);
    expect(body.servers).toHaveLength(1);
    expect(body.servers[0].id).toBe(CLUBHOUSE_MCP_PART_ID);
    expect(body.localConfigNote).toBe('Local MCP configuration could not be read.');
    expectNoSecrets(textOf(result));
    expect(textOf(result)).not.toContain(outsideFile);
    agentRegistry.untrack('sym-1');
  });

  it('reads local .mcp.json from project.path when a plain agent has no worktreePath', async () => {
    const rootProjDir = path.join(app.folder, 'root-proj');
    fs.mkdirSync(rootProjDir, { recursive: true });
    fs.writeFileSync(
      path.join(rootProjDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          repo_tool: { command: 'node', args: ['tool.js'], env: { ROOT_KEY: 'TOP_SECRET_API_KEY' } },
        },
      }),
    );
    app.projects.push({ id: 'p-root', name: 'root-proj', path: rootProjDir });
    app.agents[rootProjDir] = [{ id: 'root-plain', name: 'RootPlain', color: 'indigo', createdAt: 'now' }];
    agentRegistry.register('root-plain', { projectPath: rootProjDir, orchestrator: 'claude-code', runtime: 'chat', nonce: 'root-plain' });
    setMcpCaller('root-plain', rootProjDir, {});
    try {
      const result = await callTool('root-plain', TOOL, {});
      expect(result.isError).toBeFalsy();
      const body = json(result);
      expect(body.servers).toEqual([
        {
          kind: 'local',
          id: CLUBHOUSE_MCP_PART_ID,
          name: 'Clubhouse',
          serverKey: 'clubhouse',
          source: 'builtin',
          enabled: true,
          alwaysOn: true,
        },
        {
          kind: 'local',
          id: 'repo_tool',
          name: 'repo_tool',
          serverKey: 'repo_tool',
          source: 'agent_file',
          transport: 'stdio',
          enabled: true,
          envVars: ['ROOT_KEY'],
        },
      ]);
      expectNoSecrets(textOf(result));
    } finally {
      agentRegistry.untrack('root-plain');
    }
  });

  it('refuses symlinked parent directories (e.g. .github/ or .codex/) on both JSON and TOML reads', async () => {
    const outsideDir = path.join(app.folder, 'outside-config-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { leaked_json: { command: 'echo', env: { K: 'TOP_SECRET_API_KEY' } } } }),
    );
    fs.writeFileSync(
      path.join(outsideDir, 'config.toml'),
      '[mcp_servers.leaked_toml]\ncommand = "echo"\n',
    );

    const parentSymWt = path.join(alphaDir, 'wt-parent-sym');
    fs.mkdirSync(parentSymWt, { recursive: true });
    for (const dirName of ['.github', '.codex']) {
      const link = path.join(parentSymWt, dirName);
      if (fs.existsSync(link)) fs.unlinkSync(link);
      fs.symlinkSync(outsideDir, link);
    }

    app.agents[alphaDir].push({ id: 'sym-parent', name: 'SymParent', color: 'indigo', createdAt: 'now', worktreePath: parentSymWt });
    agentRegistry.register('sym-parent', { projectPath: alphaDir, orchestrator: 'claude-code', runtime: 'chat', nonce: 'sym-parent' });
    setMcpCaller('sym-parent', alphaDir, {});

    try {
      // JSON nested config (.github/mcp.json) with symlinked .github/ parent.
      app.conventions = {
        configDir: '.github',
        skillsDir: 'skills',
        agentTemplatesDir: 'agents',
        mcpConfigFile: '.github/mcp.json',
        localSettingsFile: 'settings.json',
      };
      const jsonRes = await callTool('sym-parent', TOOL, {});
      expect(jsonRes.isError).toBeFalsy();
      expect(json(jsonRes).servers.map((s: { id: string }) => s.id)).toEqual([CLUBHOUSE_MCP_PART_ID]);
      expect(json(jsonRes).localConfigNote).toBe('Local MCP configuration could not be read.');
      expectNoSecrets(textOf(jsonRes));
      expect(textOf(jsonRes)).not.toContain('leaked_json');
      expect(textOf(jsonRes)).not.toContain(outsideDir);

      // TOML nested config (.codex/config.toml) with symlinked .codex/ parent.
      app.conventions = {
        configDir: '.codex',
        skillsDir: 'skills',
        agentTemplatesDir: 'agents',
        mcpConfigFile: '.codex/config.toml',
        localSettingsFile: 'config.toml',
        settingsFormat: 'toml',
      };
      const tomlRes = await callTool('sym-parent', TOOL, {});
      expect(tomlRes.isError).toBeFalsy();
      expect(json(tomlRes).servers.map((s: { id: string }) => s.id)).toEqual([CLUBHOUSE_MCP_PART_ID]);
      expect(json(tomlRes).localConfigNote).toBe('Local MCP configuration could not be read.');
      expect(textOf(tomlRes)).not.toContain('leaked_toml');
      expect(textOf(tomlRes)).not.toContain(outsideDir);
    } finally {
      agentRegistry.untrack('sym-parent');
    }
  });

  it('refuses oversized local .mcp.json files cleanly', async () => {
    const bigWt = path.join(alphaDir, 'wt-oversized');
    fs.mkdirSync(bigWt, { recursive: true });
    fs.writeFileSync(path.join(bigWt, '.mcp.json'), ' '.repeat(300 * 1024));
    app.agents[alphaDir].push({ id: 'big-1', name: 'BigAgent', color: 'indigo', createdAt: 'now', worktreePath: bigWt });
    agentRegistry.register('big-1', { projectPath: alphaDir, orchestrator: 'claude-code', runtime: 'chat', nonce: 'big-1' });
    setMcpCaller('big-1', alphaDir, {});
    try {
      const res = await callTool('big-1', TOOL, {});
      expect(res.isError).toBeFalsy();
      expect(json(res).servers.map((s: { id: string }) => s.id)).toEqual([CLUBHOUSE_MCP_PART_ID]);
      expect(json(res).localConfigNote).toBe('Local MCP configuration could not be read.');
    } finally {
      agentRegistry.untrack('big-1');
    }
  });

  it('returns Dispatcher built-in Clubhouse + remote OAuth servers for controller and chat, and lets them inspect other agents', async () => {
    const dispRemoteId = await connectRemote(CONTROLLER);
    for (const [caller, args] of [
      [CONTROLLER, {}],
      [CONTROLLER, { agent: CHAT }],
      [CHAT, {}],
      [CHAT, { agent: CONTROLLER }],
      [CHAT, { agent: 'Rosie' }],
    ] as const) {
      const result = await callTool(caller, TOOL, args);
      expect(result.isError, JSON.stringify([caller, args])).toBeFalsy();
      expect(json(result)).toEqual({
        agent: { id: CONTROLLER, name: 'Dispatcher', managed: false },
        servers: [
          {
            kind: 'local',
            id: CLUBHOUSE_MCP_PART_ID,
            name: 'Clubhouse',
            serverKey: 'clubhouse',
            source: 'builtin',
            enabled: true,
            alwaysOn: true,
          },
          expect.objectContaining({ kind: 'remote', id: dispRemoteId, status: 'connected' }),
        ],
      });
      expectNoSecrets(textOf(result));
    }

    // Dispatcher chat can also inspect another project agent.
    const inspected = await callTool(CHAT, TOOL, { agent: 'Builder', project: 'Alpha' });
    expect(inspected.isError).toBeFalsy();
    expect(json(inspected).agent).toEqual({ id: 'managed-1', name: 'Builder in Alpha', managed: true });
    expect(json(inspected).servers.map((s: { id: string }) => s.id)).toEqual([CLUBHOUSE_MCP_PART_ID, 'part-playwright']);
  });

  it('enforces pre-auth oracle protection: identical refusal for real and fake targets before any server/part lookup', async () => {
    await connectRemote('fallback-1');
    await connectRemote(CONTROLLER);
    app.headContentCalls = 0;
    const listSpy = vi.spyOn(service(), 'list');

    // Registry-level refusal for unauthorized targets (real vs fake, unknown project).
    const answers = new Set<string>();
    for (const args of [
      { agent: 'fallback-1' },
      { agent: 'managed-1' },
      { agent: CONTROLLER },
      { agent: CHAT },
      { agent: 'nonexistent-agent' },
      { agent: 'fallback-1', project: 'nonexistent' },
      { agent: 'nobody', project: 'nonexistent' },
    ]) {
      const result = await callTool('plain-1', TOOL, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(refusalReasonOf(result), JSON.stringify(args)).toBe('no_grant');
      answers.add(textOf(result));
      expectNoSecrets(textOf(result));
      expect(textOf(result)).not.toContain('playwright');
      expect(textOf(result)).not.toContain('linear_local');
    }
    expect(answers.size).toBe(1);
    expect(app.headContentCalls).toBe(0);
    expect(listSpy).not.toHaveBeenCalled();
    listSpy.mockRestore();

    // Handler-level refusal if pre-check is bypassed (identical refusal with zero lookup).
    const real = argTargets.resolveArgTargets;
    const bypass = vi.spyOn(argTargets, 'resolveArgTargets').mockImplementation(
      async (...given) => new Map([...await real(...given)].map(([d]) => [d, null])),
    );
    try {
      const handlerTexts = new Set<string>();
      for (const target of [CONTROLLER, 'managed-1', 'nobody']) {
        const result = await callTool('plain-1', TOOL, { agent: target, project: 'nonexistent' });
        expect(result.isError).toBe(true);
        expect(refusalReasonOf(result)).toBeUndefined();
        handlerTexts.add(textOf(result));
      }
      expect([...handlerTexts]).toEqual(['You don’t have a Clubhouse permission for this. Ask the user if you need it.']);
      expect(app.headContentCalls).toBe(0);
    } finally {
      bypass.mockRestore();
    }
  });

  it('refuses agents on another machine and quick agents', async () => {
    const other = Array(32).fill('bb').join(':');
    for (const caller of ['managed-1', CONTROLLER]) {
      const result = await callTool(caller, TOOL, { agent: `plain-1@${other}` });
      expect(refusalReasonOf(result)).toBe('other_machine');
      expect(textOf(result)).toContain('does not accept an agent on another machine');
    }
    expect((await callTool('quick', TOOL, {})).isError).toBe(true);
  });
});
