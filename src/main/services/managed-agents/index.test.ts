import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { IPC } from '../../../shared/ipc-channels';
import { CLUBHOUSE_MCP_PART_ID, PREPARE_HANDOFF_SKILL_ID, type ManagedPartContent } from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import type { DisplayReceipt } from '../display-settings';
import { withRemoteManagementAuthority } from '../remote-management-authority';
import { delivered, failedDeliveries, mcpProblems } from './delivery-records';
import { resolveManagedSetup, setupFingerprint } from './delivery';
import type { ManagedAgentsDeps } from './service';
import {
  _setManagedAgentsForTesting, activationFor, deliverForSpawn, ensureBuiltinsOnce, followRemappedSetup, forgetDelivery,
  managedAgents, managedMcpServersFor, quickLaunchFor, readManagedStatusForDisplay, recordMcpStartProblems,
  restartManagedAgent, runningSnapshotFor, statusFor, type RestartAuthorization,
} from './index';

// In-memory catalog and host. Exercise the real delivery, fingerprint, receipt and transition paths.
const host = vi.hoisted(() => ({
  service: vi.fn(), stateDir: vi.fn(), before: vi.fn(), excludes: vi.fn(), removeExcludes: vi.fn(),
  inspect: vi.fn(), begin: vi.fn(), verify: vi.fn(), record: vi.fn(), tracked: vi.fn(), branch: vi.fn(),
  grant: vi.fn(), displayGrant: vi.fn(), displaySetup: vi.fn(), broadcast: vi.fn(), log: vi.fn(), rows: vi.fn(),
  read: vi.fn(), peek: vi.fn(), generation: vi.fn(), registry: vi.fn(), projectVersion: vi.fn(),
  runtime: vi.fn(), running: vi.fn(), kill: vi.fn(), spawn: vi.fn(), resolve: vi.fn(), receipt: vi.fn(),
  live: vi.fn(), template: vi.fn(), install: vi.fn(), save: vi.fn(),
}));

vi.mock('./service', async () => ({
  ManagedError: (await import('./managed-errors')).ManagedError,
  withClubhouseSetup: (await import('./setup-lists')).withClubhouseSetup,
  createManagedAgentsService: host.service, builtinPart: () => undefined,
}));
vi.mock('./resolved-setup', async importOriginal => ({
  ...await importOriginal<typeof import('./resolved-setup')>(), managedSettingsRows: host.rows,
}));
vi.mock('./setup-fingerprint', async importOriginal => ({
  ...await importOriginal<typeof import('./setup-fingerprint')>(), resolveManagedSetupForDisplay: host.displaySetup,
}));
vi.mock('./state-store', () => ({ createManagedStateStore: vi.fn(), managedStateDir: host.stateDir }));
vi.mock('./git-excludes', () => ({ queueManagedExcludes: host.excludes }));
vi.mock('./before-managed', () => ({ keepInstructionsAtFirstStart: host.before }));
vi.mock('./claude-excludes', () => ({ removeManagedClaudeExcludes: host.removeExcludes, writeClaudeExcludes: vi.fn() }));
vi.mock('./native-preflight', () => ({ inspectNativeInputs: host.inspect }));
vi.mock('./worktree-paths', async importOriginal => ({
  ...await importOriginal<typeof import('./worktree-paths')>(), trackedFiles: host.tracked,
}));
vi.mock('./plain', () => ({}));
vi.mock('./plugin-consumer-fence', () => ({}));
vi.mock('../asset-catalog/store', () => ({ createAssetCatalogStore: vi.fn(), assetCatalogDir: vi.fn() }));
vi.mock('../clubhouse-owned-files', () => ({ beginClubhouseDelivery: host.begin }));
vi.mock('../clubhouse-mcp/orchestration-gate', () => ({ onOrchestrationGateChange: vi.fn() }));
vi.mock('../agent-grants-service', () => ({ agentHoldsAction: host.grant, readAgentHoldsActionForDisplay: host.displayGrant }));
vi.mock('../agent-scratch', () => ({ agentScratchDir: () => undefined }));
vi.mock('../agent-settings-service', () => ({}));
vi.mock('../source-control-settings', () => ({}));
vi.mock('../free-agent-settings', () => ({}));
vi.mock('../chat-runtime-settings', () => ({ isChatEnabled: () => false }));
vi.mock('../log-service', () => ({ appLog: host.log }));
vi.mock('../git-service', () => ({ getCurrentBranch: host.branch }));
vi.mock('../settings-audit', () => ({ currentSettingsOrigin: () => ({}), appendSettingsAudit: vi.fn() }));
vi.mock('../settings-store', () => ({}));
vi.mock('../agent-config', () => ({
  getDurableConfig: host.read, peekCachedDurableConfig: host.peek, agentConfigGeneration: host.generation,
  initializeDurableProject: vi.fn(), setManagedSetup: host.save,
}));
vi.mock('../project-store', () => ({ projectRegistryMutationState: host.projectVersion }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: host.registry } }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: host.runtime }));
vi.mock('../agent-system', () => ({
  isAgentRunning: host.running, killAgent: host.kill, spawnAgent: host.spawn, resolveOrchestrator: host.resolve,
}));
vi.mock('../pty-manager', () => ({ processIdentity: vi.fn(), getLastActivity: () => null }));
vi.mock('../../util/ipc-broadcast', () => ({ broadcastToAllWindows: host.broadcast }));

const id = 'worker';
const codex = 'codex-cli';
const servers = { docs: { command: 'docs-cli', env_vars: ['TOKEN'] } };
const skill = (skillName: string): ManagedPartContent => ({
  kind: 'skill', skillName, files: [{ path: 'SKILL.md', content: 'Review changes' }],
});
const catalog: Record<string, ManagedPartContent> = {
  identity: { kind: 'block', content: 'You are @@AgentName on @@StandbyBranch in @@Path.' },
  persona: { kind: 'block', content: 'Check every claim. @@Persona' },
  review: skill('review'), build: skill('build'), [PREPARE_HANDOFF_SKILL_ID]: skill('handoff'),
  docs: { kind: 'mcp', serverKey: 'docs', transport: 'stdio', command: 'docs-cli', envVars: ['TOKEN'] },
  [CLUBHOUSE_MCP_PART_ID]: { kind: 'mcp', serverKey: 'clubhouse', transport: 'stdio', command: 'reserved' },
};

function headContent(key: string) {
  const content = catalog[key];
  if (!content) return null;
  const builtin = key === 'build' || key === PREPARE_HANDOFF_SKILL_ID;
  const entry = { name: key, headRevision: 1, source: { kind: builtin ? 'builtin' : 'user' } };
  return { entry, content, droppedEnvValues: [] };
}

let project: string;
let tree: string;
let agent: DurableAgentConfig;
function provider(cli = codex) {
  const copilot = cli === 'copilot-cli';
  const instructions = copilot ? '.github/copilot-instructions.md' : 'AGENTS.md';
  return {
    id: cli,
    conventions: {
      configDir: copilot ? '.github' : '.codex', legacyInstructionsFile: path.basename(instructions),
      mcpConfigFile: copilot ? '.github/mcp.json' : '.codex/config.toml', settingsFormat: copilot ? 'json' : 'toml',
      skillsDir: 'skills', skillsRoot: copilot ? '.github/skills' : '.agents/skills',
    },
    writeInstructions: async (dir: string, text: string) => {
      const file = path.join(dir, instructions);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, text);
    },
    buildMcpArgs: vi.fn(),
  } as unknown as OrchestratorProvider;
}

function deps(): ManagedAgentsDeps {
  managedAgents();
  return host.service.mock.calls[0][0];
}

async function remember() {
  const resolved = await resolveManagedSetup(managedAgents(), agent.managed!, agent);
  const record = { ...setupFingerprint(agent, resolved), deliveredSkillIds: ['review'] };
  delivered.set(id, record);
  return record;
}

beforeEach(() => {
  project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'managed-index-')));
  tree = path.join(project, 'tree');
  fs.mkdirSync(tree);
  agent = {
    id, name: 'Clara', color: 'blue', createdAt: '', worktreePath: tree, branch: 'topic', orchestrator: codex,
    managed: { version: 1, blocks: ['identity', 'persona'], skills: ['review'], mcps: ['docs'] },
  };
  host.service.mockReturnValue({
    headContent, liveEntries: host.live, getTemplate: host.template, ensureBuiltins: host.install,
    setupFromTemplate: host.template, recordRestartReceipt: host.receipt, latestRestartReceipt: async () => undefined,
  });
  host.live.mockResolvedValue({});
  host.template.mockResolvedValue({ settings: {}, setup: agent.managed });
  host.stateDir.mockReturnValue(path.join(project, 'state'));
  host.begin.mockResolvedValue({ verify: host.verify, record: host.record });
  host.tracked.mockResolvedValue({ ok: true, files: [] });
  host.inspect.mockResolvedValue({ findings: [], status: 'clean' });
  host.rows.mockResolvedValue([]);
  host.branch.mockResolvedValue('topic');
  host.read.mockImplementation(async () => structuredClone(agent));
  host.peek.mockImplementation(() => structuredClone(agent));
  host.running.mockReturnValue(true);
  host.displayGrant.mockReturnValue({ state: 'ok', value: false, inputs: [] });
});

afterEach(() => {
  forgetDelivery(id);
  _setManagedAgentsForTesting(null);
  vi.resetAllMocks();
  vi.restoreAllMocks();
  removeTestTempDirSync(project);
});

describe('managed delivery', () => {
  it.each([
    [codex, 'AGENTS.md', '.agents/skills', '.codex/config.toml'],
    ['copilot-cli', '.github/copilot-instructions.md', '.github/skills', '.github/mcp.json'],
  ])('delivers ordered instructions, skills and only the applicable files for %s', async (cli, file, skills, mcp) => {
    const selected = provider(cli);
    agent.orchestrator = cli;
    agent.managed!.skills.push('build');
    const owned = path.join(tree, skills, 'build');
    fs.mkdirSync(owned, { recursive: true });
    fs.writeFileSync(path.join(owned, 'SKILL.md'), 'project version');
    host.tracked.mockResolvedValue({ ok: true, files: [skills + '/build/SKILL.md'] });
    await deliverForSpawn(project, agent, selected);
    expect(host.before).toHaveBeenCalledWith(agent, selected);
    expect(host.before).toHaveBeenCalledBefore(host.begin);
    expect(host.begin).toHaveBeenCalledWith(tree, cli === codex ? [file] : [file, mcp]);
    expect(host.verify).toHaveBeenCalledBefore(host.record);
    const text = fs.readFileSync(path.join(tree, file), 'utf8');
    expect(text.trim()).toBe('You are Clara on topic in tree/.\n\nCheck every claim. @@Persona');
    expect(host.record).toHaveBeenCalledWith(file, text);
    expect(fs.readFileSync(path.join(tree, skills, 'review', 'SKILL.md'), 'utf8')).toBe('Review changes');
    expect(fs.readFileSync(path.join(owned, 'SKILL.md'), 'utf8')).toBe('project version');
    if (cli === codex) expect(fs.existsSync(path.join(tree, mcp))).toBe(false);
    else expect(JSON.parse(fs.readFileSync(path.join(tree, mcp), 'utf8'))).toEqual({ mcpServers: servers });
    expect(await managedMcpServersFor(agent)).toEqual(servers);
    expect(delivered.get(id)).toMatchObject({ provider: cli, deliveredSkillIds: ['review'], snapshot: { instructions: text } });
    expect(host.excludes).toHaveBeenCalledWith(project);
    expect(await statusFor(project, id)).toMatchObject({ waiting: false, deliveredSkillIds: ['review'] });
  });

  it('backs up a displaced custom skill once under the agent, then cleans only managed files', async () => {
    const folder = path.join(tree, '.agents', 'skills', 'review');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'SKILL.md'), 'local work');
    await deliverForSpawn(project, agent, provider());
    await deliverForSpawn(project, agent, provider());
    const backup = path.join(project, 'state', 'replaced-skills', id);
    const copies = fs.readdirSync(backup);
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(backup, copies[0], 'SKILL.md'), 'utf8')).toBe('local work');
    agent.managed!.skills = [];
    await deliverForSpawn(project, agent, provider());
    expect(fs.existsSync(folder)).toBe(false);
    expect(delivered.get(id)?.deliveredSkillIds).toEqual([]);
  });

  it('re-evaluates the handoff grant on every delivery, even when listed in the setup', async () => {
    agent.managed!.skills = [PREPARE_HANDOFF_SKILL_ID];
    const file = path.join(tree, '.agents', 'skills', 'handoff', 'SKILL.md');
    host.grant.mockReturnValue(true);
    await deliverForSpawn(project, agent, provider());
    expect(host.grant).toHaveBeenCalledWith(id, agent, 'handoff.offer');
    expect(fs.existsSync(file)).toBe(true);
    host.grant.mockReturnValue(false);
    await deliverForSpawn(project, agent, provider());
    expect(fs.existsSync(file)).toBe(false);
    expect(delivered.get(id)?.deliveredSkillIds).toEqual([]);
  });

  it('announces skipped parts while retaining a usable partial receipt', async () => {
    agent.managed!.blocks.push('missing');
    await deliverForSpawn(project, agent, provider());
    expect(host.broadcast).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, id, expect.stringContaining('1 part in Clara'));
    expect(delivered.get(id)).toMatchObject({ missing: 1, deliveredSkillIds: ['review'] });
    expect(failedDeliveries.has(id)).toBe(false);
  });

  it('forgets stale evidence before a failed write and clears the failure on retry', async () => {
    await remember();
    const error = new Error('ownership changed');
    host.verify.mockImplementationOnce(async () => {
      expect(delivered.has(id)).toBe(false);
      throw error;
    });
    await expect(deliverForSpawn(project, agent, provider())).rejects.toBe(error);
    expect(host.broadcast).toHaveBeenCalledWith(IPC.MANAGED.CHANGED);
    expect(host.excludes).not.toHaveBeenCalled();
    expect(fs.readdirSync(tree)).toEqual([]);
    expect(await statusFor(project, id)).toMatchObject({ waiting: true, deliveryFailed: error.message, deliveredSkillIds: [] });
    await deliverForSpawn(project, agent, provider());
    expect(await statusFor(project, id)).toMatchObject({ waiting: false, deliveredSkillIds: ['review'] });
    expect(failedDeliveries.has(id)).toBe(false);
  });

  it('propagates revoked remote authority before writing instructions', async () => {
    const refusal = new Error('grant revoked');
    await expect(withRemoteManagementAuthority(() => { throw refusal; }, () => deliverForSpawn(project, agent, provider()))).rejects.toBe(refusal);
    expect(fs.readdirSync(tree)).toEqual([]);
    expect(failedDeliveries.get(id)).toBe(refusal.message);
    expect(host.excludes).not.toHaveBeenCalled();
  });

  it('does not advertise partial files as a successful delivery when recording ownership fails', async () => {
    await remember();
    host.record.mockRejectedValueOnce(new Error('receipt unavailable'));
    await expect(deliverForSpawn(project, agent, provider())).rejects.toThrow('receipt unavailable');
    expect(fs.existsSync(path.join(tree, 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(tree, '.agents', 'skills'))).toBe(false);
    expect(delivered.has(id)).toBe(false);
    expect(host.excludes).not.toHaveBeenCalled();
    host.resolve.mockResolvedValue({ id: codex });
    expect(await activationFor(project, id)).toMatchObject({
      status: 'blocked', diagnostics: ['delivery_failed'], materialized: { status: 'failed' },
      running: { launchSetup: 'not_confirmed', matchesDesired: null },
    });
  });

  it('clears the agent’s old delivery and failure when switched to plain', async () => {
    await remember();
    failedDeliveries.set(id, 'previous failure');
    delete agent.managed;
    await deliverForSpawn(project, agent, provider());
    expect(delivered.has(id)).toBe(false);
    expect(failedDeliveries.has(id)).toBe(false);
    expect(host.before).not.toHaveBeenCalled();
    expect(host.excludes).not.toHaveBeenCalled();
    expect(await managedMcpServersFor(agent)).toEqual({});
  });
});

describe('service and quick template boundaries', () => {
  it('forwards the exact save precondition and limits unmanage cleanup to an existing worktree', async () => {
    const service = deps();
    const check = { prepare: vi.fn(), check: vi.fn() };
    await service.setManagedSetup(project, id, agent.managed!, check);
    expect(host.save).toHaveBeenCalledWith(project, id, agent.managed, check);
    await service.onUnmanaged!(project, { ...agent, worktreePath: undefined });
    expect(host.removeExcludes).not.toHaveBeenCalled();
    host.removeExcludes.mockRejectedValue(new Error('unreadable settings'));
    await service.onUnmanaged!(project, agent);
    expect(host.removeExcludes).toHaveBeenCalledWith(tree);
    expect(host.log).toHaveBeenCalledWith('core:managed', 'warn', expect.any(String), expect.objectContaining({
      meta: { agentId: id, error: 'unreadable settings' },
    }));
  });

  it('shares one built-in installation and allows a retry after failure', async () => {
    host.install.mockRejectedValueOnce(new Error('interrupted')).mockResolvedValue(undefined);
    const first = ensureBuiltinsOnce();
    expect(ensureBuiltinsOnce()).toBe(first);
    await expect(first).rejects.toThrow('interrupted');
    await Promise.all([ensureBuiltinsOnce(), ensureBuiltinsOnce()]);
    expect(host.install).toHaveBeenCalledTimes(2);
    expect(host.service).toHaveBeenCalledOnce();
  });

  it.each([true, false])('renders a quick identity without writing shared files (MCP flags=%s)', async (flags) => {
    const selected = provider();
    if (!flags) delete selected.buildMcpArgs;
    host.branch.mockRejectedValueOnce(new Error('detached'));
    const launch = await quickLaunchFor(project, tree, id, { id: 'template', agentName: 'Quick' }, selected);
    expect(host.branch).toHaveBeenCalledWith(tree);
    expect(launch.instructions).toContain('You are Quick on the checked-out branch in tree/.');
    expect(launch.servers).toEqual(flags ? servers : {});
    expect(launch.skippedSkills).toBe(1);
    expect(host.log).toHaveBeenCalledWith('core:managed', 'warn', expect.any(String), {
      meta: { agentId: id, templateId: 'template', skills: 1, mcpServers: flags ? 0 : 1, missing: 0, orchestrator: codex },
    });
    expect(fs.readdirSync(tree)).toEqual([]);
    expect(delivered.has(id)).toBe(false);
  });

  it('refuses an added MCP on a file-only CLI before building or saving a setup', async () => {
    const selected = provider();
    delete selected.buildMcpArgs;
    host.live.mockResolvedValue({ extra: { kind: 'mcp', owner: { kind: 'library' } } });
    await expect(quickLaunchFor(project, tree, id, { id: 'template', agentName: 'Quick', addParts: ['extra'] }, selected))
      .rejects.toThrow('reads MCP servers only from the folder');
    expect(host.begin).not.toHaveBeenCalled();
    expect(host.save).not.toHaveBeenCalled();
  });
});

describe('evidence for the current session', () => {
  it('copies missing variable names, deduplicates notifications and hides old problems after sleep', async () => {
    const missingEnv = ['TOKEN'];
    recordMcpStartProblems(id, [{ server: 'docs', missingEnv }]);
    missingEnv.push('late');
    const problems = [{ server: 'docs', missingEnv: ['TOKEN'] }];
    expect((await statusFor(project, id)).mcpProblems).toEqual(problems);
    recordMcpStartProblems(id, problems);
    expect(host.broadcast).toHaveBeenCalledExactlyOnceWith(IPC.MANAGED.CHANGED);
    host.running.mockReturnValue(false);
    expect((await statusFor(project, id)).mcpProblems).toBeUndefined();
    recordMcpStartProblems(id, []);
    recordMcpStartProblems(id, []);
    expect(mcpProblems.has(id)).toBe(false);
    expect(host.broadcast).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('follows a remap only if the old delivery was current (current=%s)', async (current) => {
    const before = agent.managed!;
    const record = await remember();
    if (!current) agent.model = 'pending';
    const after = { ...before, blocks: ['identity'] };
    await followRemappedSetup(agent, before, after);
    agent.managed = after;
    expect(delivered.get(id)?.deliveredAt).toBe(record.deliveredAt);
    expect((await statusFor(project, id)).waiting).toBe(!current);
    if (!current) expect(delivered.get(id)).toBe(record);
  });

  it('names added, edited and removed parts while suppressing stale skill evidence', async () => {
    const record = await remember();
    record.parts.identity.revision = 0;
    record.fingerprint = 'earlier';
    agent.managed!.blocks = ['identity'];
    agent.managed!.skills.push('build');
    expect(await statusFor(project, id)).toMatchObject({
      waiting: true, deliveredSkillIds: [], changes: ['identity was edited', 'build was added', 'persona was removed'],
    });
  });

  it('distinguishes order changes from launch-policy edits and keeps only live settings current', async () => {
    const row = (key: string, value: string) => ({ key, label: key, value });
    host.rows.mockResolvedValue([row('model', 'old'), row('orchestration', 'old')]);
    await deliverForSpawn(project, agent, provider());
    expect(await runningSnapshotFor(project, id)).toBeNull();
    agent.managed!.blocks.reverse();
    expect((await statusFor(project, id)).changes).toEqual(['The block order changed']);
    agent.managed!.blocks.reverse();
    agent.sandbox = 'read-only';
    agent.approvalPolicy = 'untrusted';
    host.rows.mockResolvedValue([row('model', 'new'), row('orchestration', 'new')]);
    expect(await runningSnapshotFor(project, id)).toMatchObject({
      settings: [row('model', 'old'), row('orchestration', 'new')],
      changes: ['Sandbox changed', 'Approval policy changed'],
    });
  });

  it('uses admitted grant evidence and returns detached metadata with revocable delivery receipts', async () => {
    const metadata = { blocks: [{ id: 'identity', name: 'identity', revision: 1, builtin: false }], skills: [], mcps: [], missing: [] };
    host.displaySetup.mockResolvedValue(metadata);
    host.displayGrant.mockReturnValue({ state: 'ok', value: true, inputs: [] });
    const receipts: DisplayReceipt[] = [];
    const result = await readManagedStatusForDisplay(agent, { receipts });
    expect(result).toMatchObject({ state: 'ok', libraryEvidence: { source: 'committed-index', revisionPayloadsVerified: false } });
    expect(host.displaySetup).toHaveBeenCalledWith(managedAgents(), agent, [PREPARE_HANDOFF_SKILL_ID], expect.any(Object));
    expect(host.grant).not.toHaveBeenCalled();
    expect(host.read).not.toHaveBeenCalled();
    metadata.blocks[0].name = 'mutated';
    expect(result.setupMetadata?.blocks[0].name).toBe('identity');
    expect(receipts).toHaveLength(1);
    expect(receipts[0].current()).toBe(true);
    recordMcpStartProblems(id, [{ server: 'docs', missingEnv: ['TOKEN'] }]);
    expect(receipts[0].current()).toBe(false);
  });

  it.each(['disposed', 'unreadable', 'changed'])('refuses %s display evidence without returning partial receipts', async (state) => {
    if (state === 'disposed') agent.disposedAt = 'yesterday';
    if (state === 'unreadable') host.displayGrant.mockReturnValue({ state: 'unavailable', reason: state, inputs: [] });
    if (state === 'changed') {
      host.displayGrant.mockImplementation((_id, _agent, _grant, options) => {
        options.receipts.push({ current: () => false });
        return { state: 'ok', value: false, inputs: [] };
      });
      host.displaySetup.mockResolvedValue({ blocks: [], skills: [], mcps: [], missing: [] });
    }
    const receipts: DisplayReceipt[] = [];
    expect(await readManagedStatusForDisplay(agent, { receipts })).toMatchObject({
      state: 'unavailable', reason: state === 'disposed' ? 'invalid' : state,
    });
    expect(receipts).toEqual([]);
    if (state !== 'changed') expect(host.displaySetup).not.toHaveBeenCalled();
  });
});

describe('managed restart authorization and runtime identity', () => {
  const original = { kind: 'chat', getState: () => 'idle' };
  const makeFence = () => Object.assign(vi.fn(), { refresh: vi.fn() });
  let stop: ReturnType<typeof makeFence>;
  let start: ReturnType<typeof makeFence>;
  const authorize = vi.fn<() => Promise<RestartAuthorization>>();
  function restart() {
    return restartManagedAgent(project, id, { authorize });
  }

  beforeEach(() => {
    agent.lastSessionId = 'session';
    stop = makeFence();
    start = makeFence();
    authorize.mockResolvedValueOnce(stop).mockResolvedValue(start);
    host.registry.mockReturnValue({ orchestrator: codex });
    host.runtime.mockReturnValue(original);
    host.generation.mockReturnValue(1);
    host.projectVersion.mockReturnValue({ generation: 1, pending: false });
    host.resolve.mockResolvedValue({ id: codex });
    host.kill.mockImplementation(async (_id, _project, _provider, _reason, options) => {
      options.beforeStop();
      host.running.mockReturnValue(false);
      host.runtime.mockReturnValue(undefined);
    });
    host.spawn.mockImplementation(async request => {
      const candidate = { kind: 'chat', isRunning: () => false };
      host.runtime.mockReturnValue(candidate);
      request.beforeCreate(candidate);
      host.running.mockReturnValue(true);
    });
  });

  it.each([codex, 'claude-code'])('refreshes separate stop and create checks and resumes only the same CLI (%s)', async (cli) => {
    host.resolve.mockResolvedValue({ id: cli });
    const resumed = cli === codex;
    expect(await restart()).toEqual({ resumed });
    expect(host.receipt).toHaveBeenCalledBefore(host.kill);
    expect(host.receipt.mock.calls.map(([r]) => r.outcome)).toEqual(['requested', 'completed']);
    expect(host.read.mock.calls.every(([, , options]) => options?.forLaunch === true)).toBe(true);
    expect(host.kill).toHaveBeenCalledWith(id, project, codex, 'user', {
      waitForExit: true, throwOnFailure: true, beforeStop: expect.any(Function),
    });
    expect(stop.refresh).toHaveBeenCalledBefore(stop);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(host.kill).toHaveBeenCalledBefore(start.refresh);
    expect(start.refresh).toHaveBeenCalledBefore(start);
    expect(start).toHaveBeenCalledTimes(2);
    expect(host.spawn).toHaveBeenCalledWith(expect.objectContaining({
      agentId: id, projectPath: project, cwd: tree, kind: 'durable', orchestrator: cli,
      resume: resumed, sessionId: resumed ? 'session' : undefined,
    }));
  });

  it('releases the restart reservation after a failed intent receipt without stopping the agent', async () => {
    host.receipt.mockRejectedValueOnce(new Error('storage full'));
    await expect(restart()).rejects.toThrow('intent receipt');
    expect(host.kill).not.toHaveBeenCalled();
    await expect(restart()).resolves.toEqual({ resumed: true });
    expect(host.kill).toHaveBeenCalledOnce();
  });

  it('refuses a plain cache entry before refreshing authority even when disk still says managed', async () => {
    host.peek.mockReturnValue({ ...agent, managed: undefined });
    await expect(restart()).rejects.toThrow('loaded settings are no longer managed');
    expect(stop.refresh).not.toHaveBeenCalled();
    expect(host.kill).not.toHaveBeenCalled();
    expect(host.spawn).not.toHaveBeenCalled();
  });

  it.each(['generation changed', 'cache changed', 'runtime replaced', 'revoked'])('does not stop when %s', async (scenario) => {
    if (scenario === 'generation changed') {
      host.generation.mockReturnValueOnce(1).mockReturnValue(2);
      host.peek.mockReturnValue({ ...agent, model: 'edited' });
    }
    if (scenario === 'cache changed') stop.refresh.mockImplementation(() => { agent.sandbox = 'read-only'; });
    if (scenario === 'runtime replaced') stop.refresh.mockImplementation(() => { host.runtime.mockReturnValue({ ...original }); });
    if (scenario === 'revoked') stop.mockImplementation(() => { throw new Error('lost authority'); });
    await expect(restart()).rejects.toMatchObject({ code: scenario === 'revoked' ? 'failed' : 'stale' });
    expect(host.kill).not.toHaveBeenCalled();
    expect(host.spawn).not.toHaveBeenCalled();
    expect(host.receipt.mock.calls.map(([r]) => r.outcome)).toEqual(['requested', 'failed']);
  });

  it('bounds preparation retries when every synchronous stop loses its cached settings', async () => {
    let loaded = false;
    host.peek.mockImplementation(() => {
      loaded = !loaded;
      return loaded ? agent : null;
    });
    await expect(restart()).rejects.toThrow('Nothing was stopped');
    expect(authorize).toHaveBeenCalledTimes(3);
    expect(host.kill).not.toHaveBeenCalled();
  });

  it('requires a confirmed stop before requesting start authority', async () => {
    host.kill.mockResolvedValue(undefined);
    await expect(restart()).rejects.toMatchObject({ code: 'stale' });
    expect(authorize).toHaveBeenCalledOnce();
    expect(host.resolve).not.toHaveBeenCalled();
    expect(host.spawn).not.toHaveBeenCalled();
  });

  it.each(['project pending', 'settings changed', 'generation changed', 'write began', 'revoked'])('does not start when %s', async (scenario) => {
    if (scenario === 'project pending') host.projectVersion.mockReturnValue({ generation: 1, pending: true });
    if (scenario === 'settings changed') host.resolve.mockImplementation(async () => {
      agent.approvalPolicy = 'never';
      return { id: codex };
    });
    if (scenario === 'generation changed' || scenario === 'write began') {
      start.refresh.mockImplementation(() => {
        host.projectVersion.mockReturnValue({ generation: scenario === 'write began' ? 1 : 2, pending: scenario === 'write began' });
      });
    }
    if (scenario === 'revoked') start.mockImplementation(() => { throw new Error('lost authority'); });
    await expect(restart()).rejects.toMatchObject({ code: scenario === 'revoked' ? 'failed' : 'stale' });
    expect(host.kill).toHaveBeenCalledOnce();
    if (scenario === 'project pending') expect(host.resolve).not.toHaveBeenCalled();
    expect(host.spawn).not.toHaveBeenCalled();
  });

  it.each(['already running', 'different candidate', 'original returned', 'replaced after create'])('rejects false confirmation (%s)', async (scenario) => {
    host.spawn.mockImplementation(async request => {
      if (scenario === 'original returned') {
        host.runtime.mockReturnValue(original);
      } else {
        const candidate = { kind: 'chat', isRunning: () => scenario === 'already running' };
        host.runtime.mockReturnValue(scenario === 'different candidate' ? { ...candidate } : candidate);
        request.beforeCreate(candidate);
        if (scenario === 'replaced after create') host.runtime.mockReturnValue({ ...candidate });
      }
      host.running.mockReturnValue(true);
    });
    const stale = scenario === 'already running' || scenario === 'different candidate';
    await expect(restart()).rejects.toMatchObject({ code: stale ? 'stale' : 'failed' });
    expect(host.broadcast).toHaveBeenCalledWith(IPC.AGENT.AGENT_WAKE_FAILED, id, expect.any(String));
    expect(host.receipt.mock.calls.map(([r]) => r.outcome)).toEqual(['requested', 'failed']);
  });
});
