import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentConfigTargetNotFoundError } from './agent-config-target-error';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { resetAllSettingsStoresForTests } from './settings-store';
import { setAgentCardSource } from './dispatcher/dispatcher-agent-card-source';
import { readAgentCardForDisplay } from './dispatcher/dispatcher-agent-card-display';
import { agentPagePath, renderAgentPage } from './dispatcher/dispatcher-memory';
import { noteAgentStarting, _resetAgentDisplayStateForTesting } from './agent-display-state';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { ORCHESTRATION_DEFAULTS } from '../../shared/orchestration-policy';
import { isRemoteAgentDetails, type RemoteAgentDetails } from '../../shared/remote-agent-details';
const m = vi.hoisted(() => ({ actionEngine: undefined as Pick<import('./actions/engine').ActionsEngine, 'list' | 'lastRunForDisplay'> | undefined, target: vi.fn(), settings: vi.fn(), provider: vi.fn(), running: vi.fn(), policies: vi.fn(), helpers: vi.fn(), requests: vi.fn(), connectionFixture: vi.fn(), satellite: vi.fn(), peer: vi.fn(), directions: vi.fn(), dispatcher: vi.fn(), dispatcherOn: vi.fn(), agentCard: vi.fn(), actions: vi.fn(), canvases: vi.fn(), status: vi.fn(), entries: vi.fn(), template: vi.fn(), mcp: vi.fn(), branch: vi.fn(), transcript: vi.fn(), historical: vi.fn(), envCached: vi.fn(), catalog: vi.fn(), connection: vi.fn(), work: vi.fn(), realWitness: false, realDispatcher: false, realPolicy: false, base: '', registration: vi.fn(), runtime: vi.fn(), useRealRuntime: false }));
const liveProbes = vi.hoisted(() => ({ model: vi.fn(() => { throw new Error('Historical Details must not probe live models.'); }), quota: vi.fn(() => { throw new Error('Historical Details must not probe live quota.'); }) }));
// Native transcript lookup/parser stay real. Their unrelated live CLI probe
// ports must remain unused, without importing a spawn/transport graph here.
vi.mock('../orchestrators/model-probes', () => ({ probeClaudeModels: liveProbes.model }));
vi.mock('../orchestrators/quota-probes', () => ({ probeClaudeQuota: liveProbes.quota }));
vi.mock('child_process', async (original) => ({ ...await original<typeof import('child_process')>(), execSync: vi.fn(() => '') }));
vi.mock('../util/shell', async (original) => ({ ...await original<typeof import('../util/shell')>(), isShellEnvironmentCached: m.envCached }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => m.base }));
vi.mock('./read-only-agent-target-witness', async (original) => {
  const actual = await original<typeof import('./read-only-agent-target-witness')>();
  return { ...actual, captureReadOnlyAgentTargetWitness: (...args: Parameters<typeof actual.captureReadOnlyAgentTargetWitness>) => m.realWitness ? actual.captureReadOnlyAgentTargetWitness(...args) : { current: () => true } };
});
vi.mock('./read-only-config-target', async (original) => { const actual = await original<typeof import('./read-only-config-target')>(); return { captureReadOnlyConfigTargetWitness: (...args: Parameters<typeof actual.captureReadOnlyConfigTargetWitness>) => m.realWitness ? actual.captureReadOnlyConfigTargetWitness(...args) : { current: () => true } }; });
vi.mock('./agent-config-reader', () => ({ resolveAgentConfigTarget: m.target }));
vi.mock('./remote-agent-settings', () => ({ readRemoteAgentSettings: m.settings }));
vi.mock('./display-provider', () => ({ captureDisplayProvider: () => { const provider = m.provider(); return { provider, selection: { state: 'ok', value: provider.id, inputs: [] }, receipt: { current: () => true } }; } }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: m.provider, isAgentRunning: m.running }));
vi.mock('./agent-runtime/pty-runtime', () => ({ PtyAgentRuntime: class { kind = 'pty'; constructor(readonly agentId: string) {} } }));
vi.mock('./pty-manager', () => ({ isRunning: () => m.running() }));
vi.mock('./agent-runtime', async (original) => {
  const actual = await original<typeof import('./agent-runtime')>();
  return { ...actual, getAgentRuntime: (id: string) => m.useRealRuntime ? actual.getAgentRuntime(id) : m.runtime() };
});
vi.mock('./agent-registry', () => ({ agentRegistry: { get: m.registration } }));
vi.mock('./orchestration-display', async (original) => { const actual = await original<typeof import('./orchestration-display')>(); return { readOrchestrationForDisplay: (target: Parameters<typeof actual.readOrchestrationForDisplay>[0], options: Parameters<typeof actual.readOrchestrationForDisplay>[1]) => {
  if (m.realPolicy) return actual.readOrchestrationForDisplay(target, options);
  const policy = m.policies().get(target.agent.id) ?? ORCHESTRATION_DEFAULTS;
  return { fields: Object.fromEntries(Object.entries(ORCHESTRATION_DEFAULTS).map(([key]) => [key, { state: 'ok', value: policy[key], inputs: [] }])), sources: policy.sources ?? {}, globalCap: { state: 'ok', value: 20, inputs: [] }, autoEffective: { state: 'ok', value: policy.autoEffective ?? { effective: false, source: 'default' }, inputs: [] } };
} }; });
vi.mock('./orchestration-settings', async (original) => ({ ...await original<typeof import('./orchestration-settings')>(), getGlobalHelperCap: () => 20 }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: m.helpers }));
vi.mock('./read-only-helper-work', () => ({ readOnlyHelperWork: m.work, HELPER_TRANSFORM_UNAVAILABLE: 'Custom Git filters or text transforms are not run for helper work.' }));
vi.mock('./helper-start-requests', () => ({ readStartRequestsForDisplay: () => ({ state: 'ok', value: m.requests(), inputs: [] }) }));
vi.mock('./clubhouse-mcp/bridge-server', () => ({ getAgentConnection: m.connection, getCurrentAgentConnection: () => m.connection()?.current ? m.connection() : null }));
vi.mock('./annex-client', () => ({ getSatellite: m.satellite }));
vi.mock('./annex-peers', () => ({ getPeer: () => { throw new Error('legacy credential reader must not be read'); }, peekPeerAlias: () => m.peer()?.alias, peekStatusPeers: () => (m.peer() ? [{ fingerprint: PEER_MACHINE.toUpperCase(), ...m.peer() }] : []) }));
vi.mock('./connection-sources', () => ({ inspectConnectionSources: async (id: string) => ({ wires: new Map(), ...await m.connectionFixture(id) }) }));
vi.mock('./connection-grants-store', () => ({ listConnectionDirectionsForInspection: m.directions }));
vi.mock('./dispatcher/dispatcher-service', () => ({ dispatcherDisplayName: () => m.dispatcher()?.config?.name ?? 'Dispatcher', getDispatcherState: () => { throw new Error('ordinary Dispatcher state must not be read'); }, getDispatcherAgentId: () => m.dispatcher()?.agentId ?? null, getDispatcherChatAgentId: () => m.dispatcher()?.chatAgentId ?? null, isDispatcherAgentId: (id: string) => id === m.dispatcher()?.agentId, isDispatcherIdentityAgentId: (id: string) => [m.dispatcher()?.agentId, m.dispatcher()?.chatAgentId].includes(id) }));
vi.mock('./dispatcher/dispatcher-settings', async (original) => {
  const actual = await original<typeof import('./dispatcher/dispatcher-settings')>();
  return { ...actual, isDispatcherEnabled: () => { throw new Error('ordinary Dispatcher initialization must not be read'); }, readDispatcherEnablementForDisplay: (...args: Parameters<typeof actual.readDispatcherEnablementForDisplay>) => m.realDispatcher ? actual.readDispatcherEnablementForDisplay(...args) : { enabled: { state: 'ok', value: m.dispatcherOn(), inputs: [] }, reason: { state: 'ok', value: null, inputs: [] } } };
});
vi.mock('./dispatcher/dispatcher-agent-card-source', async (original) => {
  const actual = await original<typeof import('./dispatcher/dispatcher-agent-card-source')>();
  return { ...actual, readAgentCardView: () => { throw new Error('ordinary description reader must not be read'); } };
});
vi.mock('./agent-grants-service', async (original) => {
  const actual = await original<typeof import('./agent-grants-service')>();
  return { ...actual, viewOf: () => { throw new Error('ordinary grants must not be read'); } };
});

vi.mock('./actions', async () => {
  const { readSelectedActionRelationshipPage } = await vi.importActual<typeof import('./actions/selected-details-page')>('./actions/selected-details-page');
  return {
    readSelectedActionDetailsPageForAgent: (agentId: string, projectId: string | undefined, dispatcher: boolean, options: Omit<import('./actions/selected-details-page').SelectedActionPageOptions, 'sourceCurrent'>) => {
      const admitted = m.actionEngine;
      return readSelectedActionRelationshipPage(admitted ?? { list: m.actions, lastRunForDisplay: () => undefined }, { agentId, projectId, dispatcher }, { ...options, sourceCurrent: () => m.actionEngine === admitted });
    },
    readActionDetailsForAgent: (agentId: string, projectId: string, dispatcher: boolean, names: import('../../shared/actions').ActionNames) => projectActionDetails({ list: m.actions, lastRunForDisplay: (id: string) => m.actions().find((a: { id: string }) => a.id === id)?.lastRun }, agentId, projectId, dispatcher, names),
    peekActionProjectName: () => 'Project',
  };
});
vi.mock('./canvas-store-reader', () => ({ getAgentCanvasMemberships: m.canvases }));
vi.mock('./managed-agents', () => ({ managedAgents: () => ({ liveEntries: m.entries, getTemplate: m.template,
  openSetupMetadataForDisplay: async () => ({ head: async (id: string) => (await m.entries())[id] ?? null, receipt: { current: () => true } }),
}), statusFor: m.status }));
vi.mock('./agent-settings-service', () => ({ readMcpConfig: m.mcp, readLaunchWrapper: async () => undefined, readDefaultMcps: async () => [] }));
vi.mock('./git-service', () => ({ getBranchChanges: m.branch }));
vi.mock('../orchestrators', () => ({ isSessionCapable: () => true, getProvider: (id: string) => m.catalog(id) }));

import { captureInstructionDisplayWitness } from './instruction-display-witness';
import { ChatDetailsRecorder } from './agent-runtime/chat-details-evidence';
import { MINIMAL_CHAT_CAPABILITIES } from '../../shared/chat';
import { projectActionDetails } from './actions/details-read';
import { readRemoteAgentDetails } from './remote-agent-details';
import { bindingManager } from './clubhouse-mcp/binding-manager';
const agent = () => ({ id: 'a1', name: 'Selected', color: 'blue', createdAt: '2026-11-18', worktreePath: '/host/selected', branch: 'feature' });
const project = { id: 'p1', name: 'Project', path: '/host/project' };
const PEER_MACHINE = 'aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa';
const setting = () => ({ version: 1, agentId: 'a1', readOnly: true, provider: 'Host CLI', model: 'model', runtime: 'terminal', access: 'Ask first', executionPolicy: 'defaults', autoSleep: null, context: null, setup: { state: 'ok', managed: false, template: null, instructions: 'None', skills: null, mcps: null } });
beforeEach(() => {
  _resetAgentDisplayStateForTesting();
  m.actionEngine = undefined; m.realPolicy = false; m.envCached.mockReturnValue(true); m.realDispatcher = false; m.realWitness = false; m.useRealRuntime = false; m.registration.mockReturnValue(undefined); m.runtime.mockReturnValue(undefined);
  m.target.mockResolvedValue({ agent: agent(), project });
  m.settings.mockResolvedValue({ status: 200, body: setting() });
  m.provider.mockReturnValue({ id: 'codex-cli', conventions: {}, readSessionTranscript: m.transcript });
  m.transcript.mockResolvedValue([]); m.historical.mockResolvedValue([{ type: 'result', duration_ms: 5000, total_cost_usd: 1.25 }]);
  m.catalog.mockImplementation((id: string) => ({ id, displayName: id === 'claude-code' ? 'Host Current Claude' : id, readSessionTranscript: m.historical }));
  m.running.mockReturnValue(false);
  m.policies.mockReturnValue(new Map([['a1', ORCHESTRATION_DEFAULTS]]));
  m.helpers.mockResolvedValue([]); m.requests.mockReturnValue([]); m.work.mockResolvedValue({ dirty: 0, unpushed: 0, unmerged: null });
  bindingManager._resetForTesting(); m.connectionFixture.mockResolvedValue({ pairs: [], unreadable: [] }); m.satellite.mockReturnValue(null); m.peer.mockReturnValue(undefined); m.directions.mockReturnValue([]);
  m.dispatcher.mockReturnValue({ agentId: 'disp', config: { name: 'Host Dispatcher' } }); m.dispatcherOn.mockReturnValue(false);
  m.actions.mockReturnValue([]); m.canvases.mockResolvedValue([]);
  m.status.mockResolvedValue({ managed: false, running: false, waiting: false, changes: [] }); m.entries.mockResolvedValue({}); m.template.mockResolvedValue({ name: 'Template' });
  m.mcp.mockResolvedValue([]); m.branch.mockResolvedValue({ available: true, branch: 'feature', base: 'main', files: [] }); m.connection.mockReturnValue(null);
});
const read = async () => {
  const response = await readRemoteAgentDetails('a1', () => true);
  expect(response.status).toBe(200);
  expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
  return response.body as RemoteAgentDetails;
};
describe('host selected-agent Details projections', () => {
  it.each(['same', 'missing-source', 'legacy-source', 'broken-index', 'missing-index', 'withheld', 'truncated', 'missing-controller', 'wrong-role', 'name-collision', 'controller-late', 'grants-late', 'description-late', 'source-late', 'switch-late', 'switch-off', 'switch-unknown', 'connected-off', 'revoked', 'both', 'both-level-late', 'both-controller-late', 'both-revoked'] as const)('composes selected passive Dispatcher metadata and final receipts: %s', async (mode) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-details-dispatcher-')));
    const getPath = vi.spyOn(app, 'getPath').mockReturnValue(root); resetAllSettingsStoresForTests(); m.base = root; m.realWitness = true; m.realDispatcher = true;
    const selectedFolder = path.join(root, 'project'), controllerFolder = path.join(root, 'dispatcher');
    const selected = { ...agent(), worktreePath: selectedFolder }, controller = { ...agent(), id: 'controller1', name: 'Operations', worktreePath: controllerFolder, PRIVATE_CONFIG: 'PRIVATE_PROVIDER_ENV' };
    const selectedProject = { ...project, path: selectedFolder }, controllerProject = { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: controllerFolder };
    for (const folder of [selectedFolder, controllerFolder]) await fs.mkdir(path.join(folder, '.clubhouse'), { recursive: true });
    await fs.writeFile(path.join(root, 'projects.json'), JSON.stringify([selectedProject]));
    await fs.writeFile(path.join(selectedFolder, '.clubhouse', 'agents.json'), JSON.stringify([selected]));
    const controllerFile = path.join(controllerFolder, '.clubhouse', 'agents.json'); await fs.writeFile(controllerFile, JSON.stringify([controller]));
    m.target.mockImplementation(async (id: string, _path: unknown, options: { strict?: boolean }) => {
      expect(options).toEqual({ strict: true });
      if (id !== 'controller1') return { agent: selected, project: selectedProject };
      return { agent: mode === 'name-collision' ? { ...controller, id: 'other', name: 'controller1' } : controller, project: mode === 'wrong-role' ? selectedProject : controllerProject };
    });
    m.dispatcher.mockReturnValue({ agentId: mode === 'missing-controller' ? null : 'controller1', chatAgentId: 'chat1' });
    m.policies.mockReturnValue(new Map([['a1', { ...ORCHESTRATION_DEFAULTS, orchestrate: mode.startsWith('both'), connectToDispatcher: mode !== 'connected-off' }]]));
    const liveRegistration = { projectPath: selectedFolder, cwd: selectedFolder, runtime: 'pty', orchestrator: 'claude-code', nonce: 'PRIVATE_CURRENT_NONCE', launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' } };
    if (mode.startsWith('both')) { m.running.mockReturnValue(true); m.registration.mockReturnValue(liveRegistration); }
    await fs.writeFile(path.join(root, 'dispatcher-settings.json'), mode === 'switch-unknown' ? '{broken' : JSON.stringify({ enabled: mode !== 'switch-off' }));
    const grantsFile = path.join(root, 'agent-grants.json'); await fs.writeFile(grantsFile, JSON.stringify({ agents: { controller1: { changes: [{ action: 'agent.restart', target: { kind: 'any' }, mode: 'allow' }] }, PRIVATE_UNRELATED: { changes: 'PRIVATE_GRANT' } } }));
    const index = path.join(root, 'dispatcher-agent-cards.json'), memory = path.join(root, 'memory'); await fs.mkdir(memory);
    if (mode !== 'missing-index') await fs.writeFile(index, mode === 'broken-index' ? '{broken' : JSON.stringify({ version: 1, agents: { a1: { page: 'selected', projectPath: selectedFolder, connected: true, setup: 'PRIVATE_SETUP' }, unrelated: { page: 'other', projectPath: '/other', connected: true, setup: 'PRIVATE_OTHER' } } }));
    const pageFile = agentPagePath('selected', memory); await fs.mkdir(path.dirname(pageFile), { recursive: true });
    await fs.writeFile(pageFile, renderAgentPage('PRIVATE_TITLE', { card: mode === 'withheld' ? 'When to reach it: apiKey = ("PRIVATE_SECRET")\nOwns: Selected component' : mode === 'truncated' ? 'When to reach it: ' + 'x'.repeat(900) + '\nOwns: Selected component' : 'When to reach it: Review selected work\nOwns: Selected component', notes: 'When to reach it: PRIVATE_NOTES' }));
    const ordinary = vi.fn(() => { throw new Error('ordinary source invoked'); });
    const source = { status: ordinary, saveUserCard: ordinary, ...(mode !== 'legacy-source' && { display: (id: string, folder: string, options: Parameters<typeof readAgentCardForDisplay>[3]) => readAgentCardForDisplay({ storePath: () => index, memoryRoot: memory }, id, folder, options) }) };
    setAgentCardSource(mode === 'missing-source' ? null : source);
    // These unrelated corrupt stores and old temporary files must survive a
    // cold display read; no generic initialization or recovery is authorized.
    await fs.writeFile(path.join(root, 'dispatcher-federation.json'), '{broken');
    await fs.writeFile(path.join(root, 'experimental-settings.json'), '{broken');
    for (const file of ['dispatcher-settings.json', 'agent-grants.json', 'dispatcher-federation.json', 'dispatcher-agent-cards.json']) {
      const temp = path.join(root, `.${file}.tmp-${process.pid + 100000}-1`); await fs.writeFile(temp, 'retain'); const old = new Date(Date.now() - 3 * 86400000); await fs.utimes(temp, old, old);
    }
    const disk = async (folder = root): Promise<unknown> => Object.fromEntries(await Promise.all((await fs.readdir(folder)).sort().map(async (name) => { const file = path.join(folder, name), stat = await fs.lstat(file); return [name, stat.isDirectory() ? { ino: stat.ino, files: await disk(file) } : { ino: stat.ino, mtimeMs: stat.mtimeMs, bytes: (await fs.readFile(file)).toString('base64') }]; })));
    const before = await disk(); let allowed = true;
    m.canvases.mockImplementation(async () => {
      if (mode === 'controller-late' || mode === 'both-controller-late') await fs.writeFile(controllerFile, JSON.stringify([{ ...controller, disposedAt: '2026-11-19' }]));
      if (mode === 'grants-late') await fs.writeFile(grantsFile, JSON.stringify({ agents: { controller1: { changes: [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'off' }] } } }));
      if (mode === 'description-late') await fs.writeFile(pageFile, renderAgentPage('Title', { card: 'Owns: New selected component', notes: '' }));
      if (mode === 'source-late') setAgentCardSource(null);
      if (mode === 'switch-late') await fs.writeFile(path.join(root, 'dispatcher-settings.json'), '{"enabled":false}');
      if (mode === 'revoked' || mode === 'both-revoked') allowed = false;
      if (mode === 'both-level-late') liveRegistration.launchAccess = { freeAgentMode: false, permissionMode: 'auto', access: 'plan' };
      return [];
    });
    try {
      const response = await readRemoteAgentDetails('a1', () => allowed);
      const late = ['controller-late', 'grants-late', 'description-late', 'source-late', 'switch-late', 'both-level-late', 'both-controller-late'].includes(mode);
      expect.soft(response.status).toBe((mode === 'revoked' || mode === 'both-revoked') ? 403 : late ? 409 : 200);
      if (late || mode === 'revoked' || mode === 'both-revoked') expect.soft(JSON.stringify(response.body)).not.toMatch(/cards|providerId|Operations|Selected component/);
      else {
        expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
        const card = (response.body as RemoteAgentDetails).cards.find((c) => c.id === 'dispatcher')!;
        const unknown = ['missing-source', 'legacy-source', 'broken-index'].includes(mode), noController = ['missing-controller', 'wrong-role', 'name-collision'].includes(mode);
        expect(card.state).toBe(mode === 'switch-off' ? 'not-applicable' : unknown || noController || mode === 'switch-unknown' ? 'error' : 'ok');
        if (mode === 'switch-off') { expect(card.rows).toEqual([]); expect(m.target.mock.calls.map(([id]) => id)).toEqual(['a1']); expect(m.target.mock.calls.every(([, , options]) => options?.strict === true)).toBe(true); }
        else if (mode === 'connected-off') { expect(card.summary).toBe('not connected'); expect(card.rows).toEqual([{ label: 'Connected', value: 'Off' }]); }
        else {
          expect(card.title).toBe(noController ? 'Dispatcher' : 'Operations');
          expect(card.rows).toContainEqual({ label: 'Connected', value: 'On' });
          if (unknown) { expect(card.rows).toContainEqual({ label: 'Description', value: 'Unavailable from host metadata' }); expect(card.rows).not.toContainEqual({ label: 'Description', value: 'No description yet' }); }
          else if (mode === 'missing-index') expect(card.rows).toContainEqual({ label: 'Description', value: 'No description yet' });
          else { expect(card.rows).toContainEqual({ label: 'Owns', value: 'Selected component' }); if (mode === 'withheld') expect(card.notes.join(' ')).toContain('text withheld'); if (mode === 'truncated') expect(card.notes.join(' ')).toContain('fields truncated'); }
          if (!noController) expect(card.rows.some((r) => r.value.includes('Allow · set for every agent'))).toBe(true);
        }
        if (mode === 'both') expect((response.body as RemoteAgentDetails).cards.find((c) => c.id === 'orchestrate')?.rows).toContainEqual({ label: 'Helper access ceiling', value: 'At most Auto, Selected’s level now.' });
        expect.soft(JSON.stringify(response.body)).not.toMatch(/PRIVATE_|receipts|primarySignature|"current":/);
      }
      expect.soft(ordinary).not.toHaveBeenCalled();
      if (!late) expect.soft(await disk()).toEqual(before);
    } finally { setAgentCardSource(null); resetAllSettingsStoresForTests(); getPath.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each(['on', 'off', 'missing-controller', 'mismatched-id', 'wrong-folder', 'unreadable-primary', 'removed-late', 'role-cleared-late', 'revoked'] as const)('uses only a strictly admitted canonical Dispatcher connections identity: %s', async (mode) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-details-dispatcher-wires-'))); m.base = root; m.realWitness = true; m.realDispatcher = true;
    const folder = path.join(root, 'dispatcher'), chatFolder = path.join(root, 'dispatcher-chat');
    const controller = { ...agent(), id: 'controller1', name: 'Operations', worktreePath: folder }, chat = { ...agent(), id: 'chat1', name: 'Dispatcher chat', worktreePath: chatFolder };
    for (const [dir, config] of [[folder, controller], [chatFolder, chat]] as const) { await fs.mkdir(path.join(dir, '.clubhouse'), { recursive: true }); await fs.writeFile(path.join(dir, '.clubhouse', 'agents.json'), JSON.stringify([config])); }
    const primary = path.join(folder, '.clubhouse', 'agents.json'); if (mode === 'unreadable-primary') await fs.writeFile(primary, '{broken');
    m.dispatcher.mockReturnValue({ agentId: mode === 'missing-controller' ? null : 'controller1', chatAgentId: 'chat1' });
    m.target.mockImplementation(async (id: string, _path: unknown, options: { strict?: boolean }) => {
      expect(options).toEqual({ strict: true });
      if (id === 'chat1') return { agent: chat, project: { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: chatFolder } };
      if (mode === 'unreadable-primary') throw new Error('Unreadable primary');
      return { agent: mode === 'mismatched-id' ? { ...controller, id: 'other', name: 'controller1' } : controller, project: { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: mode === 'wrong-folder' ? chatFolder : folder } };
    });
    m.dispatcherOn.mockReturnValue(mode !== 'off'); m.settings.mockResolvedValue({ status: 200, body: { ...setting(), agentId: 'chat1' } });
    let allowed = true;
    m.connectionFixture.mockImplementation(async (id: string) => {
      expect(id).toBe('controller1');
      if (mode === 'removed-late') await fs.writeFile(primary, '[]');
      if (mode === 'role-cleared-late') m.dispatcher.mockReturnValue({ agentId: null, chatAgentId: 'chat1' });
      if (mode === 'revoked') allowed = false;
      return { pairs: [], unreadable: [] };
    });
    try {
      const response = await readRemoteAgentDetails('chat1', () => allowed);
      const late = ['removed-late', 'role-cleared-late'].includes(mode), missing = ['missing-controller', 'mismatched-id', 'wrong-folder', 'unreadable-primary'].includes(mode);
      expect.soft(response.status).toBe(mode === 'revoked' ? 403 : late ? 409 : 200);
      if (late || mode === 'revoked') expect.soft(JSON.stringify(response.body)).not.toMatch(/cards|providerId|Operations/);
      else {
        expect(isRemoteAgentDetails(response.body, 'chat1')).toBe(true);
        const cards = (response.body as RemoteAgentDetails).cards;
        const connections = cards.find((c) => c.id === 'connections')!;
        expect(connections.state).toBe(missing ? 'error' : 'ok');
        if (missing) { expect(m.connectionFixture).not.toHaveBeenCalled(); expect(connections.notes.join(' ')).not.toContain('No Clubhouse MCP connections'); }
        else expect(m.connectionFixture).toHaveBeenCalledWith('controller1');
        for (const id of ['dispatcher', 'orchestrate', 'skills-mcp', 'session', 'canvases', 'changes']) expect(cards.find((c) => c.id === id)?.state).toBe('not-applicable');
      }
      expect(m.target.mock.calls.every(([id]) => ['chat1', 'controller1'].includes(id))).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each(['same', 'missing-record', 'stopped', 'late-level', 'late-nonce', 'late-replacement', 'late-untrack', 'revoked'] as const)('binds the corresponding helper ceiling note through full Details assembly: %s', async (mode) => {
    const r = { projectPath: project.path, cwd: '/host/selected', runtime: 'pty', orchestrator: 'claude-code', nonce: 'PRIVATE_RUN_NONCE', launchAccess: mode === 'missing-record' ? undefined : { freeAgentMode: true, permissionMode: 'auto', access: 'auto' } };
    m.registration.mockReturnValue(mode === 'stopped' ? undefined : r); m.running.mockReturnValue(mode !== 'stopped');
    m.policies.mockReturnValue(new Map([['a1', { ...ORCHESTRATION_DEFAULTS, orchestrate: true, access: 'bypass' }]]));
    let allowed = true;
    m.canvases.mockImplementation(async () => {
      if (mode === 'late-level') r.launchAccess = { freeAgentMode: false, permissionMode: 'auto', access: 'plan' };
      if (mode === 'late-nonce') r.nonce = 'PRIVATE_NEW_NONCE';
      if (mode === 'late-replacement') m.registration.mockReturnValue({ ...r });
      if (mode === 'late-untrack') m.registration.mockReturnValue(undefined);
      if (mode === 'revoked') allowed = false;
      return [];
    });
    const response = await readRemoteAgentDetails('a1', () => allowed), late = mode.startsWith('late-');
    expect.soft(response.status).toBe(mode === 'revoked' ? 403 : late ? 409 : 200);
    if (late || mode === 'revoked') expect.soft(JSON.stringify(response.body)).not.toMatch(/cards|providerId|Selected runs at/);
    else {
      expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
      const card = (response.body as RemoteAgentDetails).cards.find((c) => c.id === 'orchestrate')!;
      expect(card.rows).toContainEqual({ label: 'Helper access ceiling', value: mode === 'missing-record' ? 'Unavailable from current host run metadata' : mode === 'stopped' ? 'Never more than Selected’s level when a helper starts.' : 'Selected runs at Auto now, so helpers get Auto.' });
      expect(card.state).toBe(mode === 'missing-record' ? 'error' : 'ok');
      expect(JSON.stringify(response.body)).not.toMatch(/PRIVATE_RUN|PRIVATE_NEW|launchAccess|permissionMode/);
      if (mode === 'same') expect(card.notes.join(' ')).toContain('recorded by Clubhouse');
    }
  });

  it.each(['same', 'disposed', 'removed', 'same-bytes-replaced', 'cache-cleared', 'cache-moved', 'revoked'] as const)('keeps an actual sleeping Dispatcher primary receipt through the final connection await: %s', async (mode) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-details-role-final-'))); m.base = root; m.realWitness = true;
    const folder = path.join(root, 'dispatcher'); const configs = path.join(folder, '.clubhouse'); await fs.mkdir(configs, { recursive: true });
    const selected = { ...agent(), id: 'disp', name: 'Selected Dispatcher', worktreePath: folder };
    const file = path.join(configs, 'agents.json'); const primary = JSON.stringify([selected]); await fs.writeFile(file, primary);
    m.target.mockResolvedValue({ agent: selected, project: { id: DISPATCHER_PROJECT_ID, path: folder, name: 'Dispatcher' } });
    m.settings.mockResolvedValue({ status: 200, body: { ...setting(), agentId: 'disp' } });
    let allowed = true;
    m.connectionFixture.mockImplementation(async () => {
      if (mode === 'disposed') await fs.writeFile(file, JSON.stringify([{ ...selected, disposedAt: '2026-11-19' }]));
      if (mode === 'removed') await fs.writeFile(file, '[]');
      if (mode === 'same-bytes-replaced') { await fs.rename(file, `${file}.old`); await fs.writeFile(file, primary); }
      if (mode === 'cache-cleared') m.dispatcher.mockReturnValue({ agentId: null });
      if (mode === 'cache-moved') m.dispatcher.mockReturnValue({ agentId: null, chatAgentId: 'disp' });
      if (mode === 'revoked') allowed = false;
      return { pairs: [], unreadable: [] };
    });
    try {
      const response = await readRemoteAgentDetails('disp', () => allowed);
      expect.soft(response.status).toBe(mode === 'same' ? 200 : mode === 'revoked' ? 403 : 409);
      if (mode === 'same') { expect(isRemoteAgentDetails(response.body, 'disp')).toBe(true); expect(await fs.readFile(file, 'utf8')).toBe(primary); }
      else expect.soft(JSON.stringify(response.body)).not.toMatch(/Selected Dispatcher|cards|providerId|Host CLI/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each(['same', 'provider-changed', 'folder-changed'] as const)('separates current registered provider from inherited next-start choice and fences late evidence: %s', async (mode) => {
    m.provider.mockReturnValue({ id: 'codex-cli', displayName: 'Host Next Codex', conventions: {} });
    m.settings.mockResolvedValue({ status: 200, body: { ...setting(), provider: 'Host Next Codex', providerId: 'codex-cli' } });
    const recorder = new ChatDetailsRecorder('current-claude');
    recorder.observe({ v: 2, agentId: 'a1', sessionId: 's1', seq: 1, ts: 1, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_agent_sdk', resumed: false, nativeSessionId: 'n1', cliVersion: '1.2.3', capabilities: MINIMAL_CHAT_CAPABILITIES, cwd: '/host/selected' } });
    const evidence = vi.fn(() => recorder.read(2));
    m.runtime.mockReturnValue({ kind: 'chat', getSessionId: () => 's1', getNativeSessionId: () => 'n1', getDetailsEvidence: evidence });
    const registration = { nonce: 'PRIVATE_NONCE', runtime: 'chat', orchestrator: 'claude-code', cwd: '/host/selected' };
    m.registration.mockReturnValue(registration); m.running.mockReturnValue(true);
    m.canvases.mockImplementation(async () => { if (mode === 'provider-changed') registration.orchestrator = 'codex-cli'; if (mode === 'folder-changed') registration.cwd = '/host/replacement'; return []; });
    const response = await readRemoteAgentDetails('a1', () => true);
    expect(response.status).toBe(mode === 'same' ? 200 : 409);
    if (mode === 'same') {
      expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
      expect(response.body).toMatchObject({ providerId: 'claude-code', providerLabel: 'Host Current Claude', settings: { providerId: 'codex-cli', provider: 'Host Next Codex' }, providerEvidence: { providerId: 'claude-code', values: { cliVersion: '1.2.3' } } });
      expect(JSON.stringify(response.body)).not.toContain('PRIVATE_NONCE');
    } else { expect(evidence).not.toHaveBeenCalled(); expect(JSON.stringify(response.body)).not.toContain('1.2.3'); }
  });
  it.each(['same', 'replacement', 'revoked'] as const)('projects current provider facts only after the complete Details assembly fence: %s', async (mode) => {
    const recorder = new ChatDetailsRecorder('display-a');
    recorder.observe({ v: 2, agentId: 'a1', sessionId: 's1', seq: 1, ts: 1, type: 'session_started', data: { driver: 'claude_agent_sdk', provider: 'claude-code', resumed: false, nativeSessionId: 'n1', cwd: '/host/selected', cliVersion: 'INITIAL_VERSION', capabilities: MINIMAL_CHAT_CAPABILITIES } });
    const getDetailsEvidence = vi.fn(() => recorder.read(2));
    const runtime = { kind: 'chat', getSessionId: () => 's1', getNativeSessionId: () => 'n1', getDetailsEvidence };
    m.runtime.mockReturnValue(runtime); m.running.mockReturnValue(true);
    const registration = { nonce: 'private-auth-nonce', runtime: 'chat' };
    m.registration.mockReturnValue(registration);
    m.provider.mockReturnValue({ id: 'claude-code', conventions: {} });
    let authorized = true;
    m.canvases.mockImplementation(async () => {
      if (mode === 'replacement') m.registration.mockReturnValue({ ...registration, nonce: 'new-private-nonce' });
      if (mode === 'revoked') authorized = false;
      return [];
    });
    const response = await readRemoteAgentDetails('a1', () => authorized);
    expect(response.status).toBe(mode === 'same' ? 200 : mode === 'replacement' ? 409 : 403);
    if (mode === 'same') {
      expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
      expect((response.body as RemoteAgentDetails).providerEvidence).toMatchObject({ runId: 'display-a', values: { cliVersion: 'INITIAL_VERSION' } });
      expect(JSON.stringify(response.body)).not.toContain('private-auth-nonce');
    } else { expect(getDetailsEvidence).not.toHaveBeenCalled(); expect(JSON.stringify(response.body)).not.toContain('INITIAL_VERSION'); }
  });
  it('names a peer’s agent by its id when no snapshot of that computer is kept', async () => {
    m.directions.mockReturnValue([{ from: { agentId: 'a1' }, to: { agentId: 'b', machineId: PEER_MACHINE }, disabledTools: [], link: { createdAt: '2026-11-19' }, updatedAt: '2026-11-19' }]);
    m.satellite.mockReturnValue({ alias: 'Studio', state: 'connected' });
    const connections = (await read()).cards.find((c) => c.id === 'connections')!;
    expect(connections.rows).toEqual([{ label: 'b on Studio', value: expect.stringMatching(/^sends to it · its computer is connected · From: Made by you · To it, on: /) }]);
  });
  it('folds only the selected local agent’s network directions and projects cached peer fields without raw trust records or unrelated agents', async () => {
    const base = { disabledTools: ['send_message'], link: { createdAt: '2026-11-19' }, updatedAt: '2026-11-19' };
    m.directions.mockReturnValue([
      { ...base, from: { agentId: 'a1' }, to: { agentId: 'b', machineId: PEER_MACHINE } },
      { ...base, from: { agentId: 'b', machineId: PEER_MACHINE }, to: { agentId: 'a1' } },
      { ...base, from: { agentId: 'a1', machineId: 'PRIVATE_FOREIGN_FROM' }, to: { agentId: 'PRIVATE_OTHER_AGENT', machineId: 'PRIVATE_OTHER_MACHINE' } },
    ]);
    m.satellite.mockImplementation((id: string) => id === PEER_MACHINE ? { alias: 'Studio', state: 'disconnected', snapshotUnavailable: true,
      snapshot: { agents: { p1: [{ id: 'b', name: 'Peer B' }, { id: 'unrelated', name: 'PRIVATE_UNRELATED_NAME' }] }, quickAgents: {} }, tlsCertificatePem: 'PRIVATE_CERTIFICATE' } : null);
    m.peer.mockReturnValue({ alias: 'Saved alias', lastSeen: '2026-11-19T00:00:00Z', publicKey: 'PRIVATE_UNUSED_TRUST_RECORD' });
    const value = await read();
    const connections = value.cards.find((c) => c.id === 'connections')!;
    expect.soft(connections.summary).toBe('1');
    expect.soft(connections.rows).toHaveLength(1);
    expect.soft(connections.rows[0].label).toBe('Peer B on Studio');
    expect.soft(connections.rows[0].value).toMatch(/^two-way · its computer was last seen 2026-11-19T00:00:00Z · From: Made by you · To it, .*; off: Send messages · To this agent, .*; off: Send messages$/);
    expect.soft(connections.notes.join(' ')).not.toContain('No Clubhouse MCP connections');
    expect.soft(JSON.stringify(value)).not.toMatch(/PRIVATE_OTHER|PRIVATE_UNRELATED|PRIVATE_CERTIFICATE|PRIVATE_UNUSED/i);
    expect.soft(m.satellite.mock.calls.every(([id]) => id === PEER_MACHINE)).toBe(true);
  });
  it('never substitutes a different cached agent’s name when the saved network target is absent', async () => {
    m.directions.mockReturnValue([{ from: { agentId: 'a1' }, to: { agentId: 'missing', machineId: PEER_MACHINE }, disabledTools: [], link: { createdAt: '2026-11-19' }, updatedAt: '2026-11-19' }]);
    m.satellite.mockReturnValue({ alias: 'Studio', state: 'connected', snapshot: { agents: { p: [{ id: 'different', name: 'PRIVATE_OTHER_AGENT_NAME' }] }, quickAgents: {} } });
    const c = (await read()).cards.find((c) => c.id === 'connections')!;
    expect.soft(c.rows.map((r) => r.label)).toEqual(['missing on Studio']);
    expect.soft(JSON.stringify(c)).not.toContain('PRIVATE_OTHER_AGENT_NAME');
  });
  it.each(['parent-removal', 'earlier-helper-release', 'cross-project-reparent', 'disposed-reparent'] as const)('withholds complete Details when real primary membership changes after helper work: %s', async (condition) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-details-final-inventory-'));
    try {
      m.realWitness = true; m.base = path.join(root, 'profile');
      const home = path.join(root, 'home'), other = path.join(root, 'other');
      await fs.mkdir(m.base); await fs.mkdir(path.join(home, '.clubhouse'), { recursive: true }); await fs.mkdir(path.join(other, '.clubhouse'), { recursive: true });
      const selected = { ...agent(), worktreePath: home };
      const p1 = { id: 'p1', name: 'Home', path: home }, p2 = { id: 'p2', name: 'Other', path: other };
      const a = { ...selected, id: 'h1', name: 'First helper', parentAgentId: 'a1', ...(condition === 'disposed-reparent' && { disposedAt: '2026-11-19' }) };
      const b = { ...selected, id: 'h2', name: 'Second helper', parentAgentId: 'a1' };
      const cross = condition === 'cross-project-reparent' || condition === 'disposed-reparent';
      if (cross) Object.assign(a, { parentProjectPath: home, worktreePath: other });
      const homeRows = cross ? [selected] : [selected, a, b], otherRows = cross ? [a] : [];
      const homeFile = path.join(home, '.clubhouse', 'agents.json'), otherFile = path.join(other, '.clubhouse', 'agents.json');
      await fs.writeFile(homeFile, JSON.stringify(homeRows)); await fs.writeFile(otherFile, JSON.stringify(otherRows));
      await fs.writeFile(path.join(m.base, 'projects.json'), JSON.stringify({ version: 1, projects: [p1, p2] }));
      m.target.mockImplementation(async (id: string) => id === selected.id ? { agent: selected, project: p1 } : id === a.id ? { agent: a, project: cross ? p2 : p1 } : { agent: b, project: p1 });
      const realIndex = await vi.importActual<typeof import('./helper-index')>('./helper-index');
      let acquired = false;
      let actualReceipts: Array<{ current(): boolean }> = [];
      m.helpers.mockImplementation(async (...args: Parameters<typeof realIndex.listHelpersEverywhere>) => {
        const entries = await realIndex.listHelpersEverywhere(...args);
        expect(entries.map((entry) => entry.config.id)).toEqual(cross ? ['h1'] : ['h1', 'h2']);
        actualReceipts = args[2]?.receipts ?? [];
        expect(actualReceipts).toHaveLength(2);
        expect(actualReceipts.every((receipt) => receipt.current())).toBe(true);
        acquired = true;
        return entries;
      });
      let calls = 0;
      m.work.mockImplementation(async () => {
        if (++calls === 2 && condition === 'earlier-helper-release') await fs.writeFile(homeFile, JSON.stringify([selected, { ...a, parentAgentId: 'other' }, b]));
        return { dirty: 1, unpushed: 2, unmerged: null };
      });
      m.canvases.mockImplementation(async () => {
        if (condition === 'parent-removal') await fs.writeFile(homeFile, JSON.stringify([a, b]));
        if (cross) await fs.writeFile(otherFile, JSON.stringify([{ ...a, parentAgentId: 'other' }]));
        return [];
      });
      const result = await readRemoteAgentDetails('a1', () => true);
      expect(result.status).toBe(409);
      expect(result.body).not.toHaveProperty('cards');
      expect(acquired).toBe(true);
      expect(actualReceipts.some((receipt) => !receipt.current())).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it('projects only the selected agent’s verified bounded canvas membership navigation identities', async () => {
    m.canvases.mockResolvedValue([{ name: 'Host board', scope: 'app', canvasId: 'board', viewId: 'view' }]);
    const value = await read();
    expect(value.cards.find((c) => c.id === 'canvases')?.rows).toEqual([{ label: 'Host board', value: 'Home', canvas: { scope: 'app', canvasId: 'board', viewId: 'view' } }]);
  });
  it('projects policy and the selected host folder/branch without invented usage or local defaults', async () => {
    const value = await read();
    expect(value.cards.find((c) => c.id === 'orchestrate')?.rows).toContainEqual({ label: 'Helpers at once', value: '5' });
    expect(value.cards.find((c) => c.id === 'session')?.rows).toContainEqual({ label: 'Folder', value: '/host/selected' });
    expect(m.branch).not.toHaveBeenCalled(); // strict paged Changes uses its own selected-target read, never this swallowing legacy reader.
    expect(m.helpers).toHaveBeenCalledWith('/host/project', 'a1', { includeDisposed: true, readOnly: true, receipts: expect.any(Array) });
    expect(m.canvases).toHaveBeenCalledWith('a1', 'p1', { strict: true });
    expect(value.cards.find((c) => c.id === 'dispatcher')?.state).toBe('not-applicable');
    expect(m.transcript).not.toHaveBeenCalled();
  });
  it('returns only touching connections and related actions, never private definitions or unrelated records', async () => {
    bindingManager.bind('a1', { targetId: 'b', targetKind: 'agent', label: 'Peer' });
    bindingManager.setInstructions('a1', 'b', { '*': 'PRIVATE_INSTRUCTIONS' });
    bindingManager.bind('x', { targetId: 'y', targetKind: 'agent', label: 'UNRELATED_WIRE' });
    const action = (id: string, target: string) => ({ id, name: id, owner: { kind: 'agent', agentId: 'owner' }, enabled: true, trigger: { kind: 'once', at: Date.now() }, steps: [{ kind: 'message', agentId: target, message: 'PRIVATE_ACTION_MESSAGE' }] });
    m.actions.mockReturnValue([action('related', 'a1'), action('UNRELATED_ACTION', 'other')]);
    const value = await read();
    const text = JSON.stringify(value);
    expect(text).toContain('related'); expect(text).toContain('Peer');
    for (const privateText of ['PRIVATE_INSTRUCTIONS', 'PRIVATE_ACTION_MESSAGE', 'UNRELATED_ACTION', 'UNRELATED_WIRE']) expect(text).not.toContain(privateText);
  });
  it.each(['agent', 'dispatcher'] as const)('projects selected %s Actions relationship groups and safe last-run fields only', async (kind) => {
    const id = kind === 'dispatcher' ? 'disp' : 'a1'; m.target.mockResolvedValue({ agent: { ...agent(), id }, project });
    m.settings.mockResolvedValue({ status: 200, body: { ...setting(), agentId: id } });
    const base = { enabled: false, running: false, trigger: { kind: 'once', at: 1000 }, steps: [{ kind: 'message', agentId: id, text: 'PRIVATE_ACTION_MESSAGE' }], lastRun: { outcome: 'done', startedAt: 1000, reason: 'PRIVATE_RUN_REASON', steps: ['PRIVATE_RUN_STEPS'], chain: ['PRIVATE_CHAIN'] } };
    const owned = { ...base, id: 'mine', name: 'My reminder', owner: kind === 'dispatcher' ? { kind: 'dispatcher' } : { kind: 'agent', agentId: id }, trigger: { kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId: id } } };
    const targeted = { ...base, id: 'targeted', name: 'Targets me', owner: { kind: 'user' } };
    const unrelated = { ...base, id: 'other', name: 'PRIVATE_UNRELATED_NAME', owner: { kind: 'agent', agentId: 'other' }, steps: [{ kind: 'message', agentId: 'other', text: 'PRIVATE_UNRELATED_TEXT' }] };
    m.actions.mockReturnValue([owned, targeted, unrelated]);
    const response = await readRemoteAgentDetails(id, () => true); expect(response.status).toBe(200); expect(isRemoteAgentDetails(response.body, id)).toBe(true);
    const c = (response.body as RemoteAgentDetails).cards.find((c) => c.id === 'actions')!;
    expect(c.summary).toBe(kind === 'dispatcher' ? '1 made by the Dispatcher' : '2 related');
    expect(c.rows.filter((r) => r.label === 'My reminder').map((r) => r.action?.group)).toEqual(kind === 'dispatcher' ? ['dispatcher'] : ['owned', 'targeting', 'triggered-by']);
    expect(c.rows[0].action).toMatchObject({ enabled: false, lastRun: { outcome: 'done', startedAt: 1000 } });
    expect(c.rows[0].value).toContain('Off'); expect(c.rows[0].value).toContain('done');
    expect(JSON.stringify(c)).not.toMatch(/PRIVATE_/); expect(c.rows.every((r) => r.action?.description)).toBe(true);
  });
  it('counts bounded action relationship rows and makes omissions explicit without truncating a last-run record', async () => {
    m.actions.mockReturnValue(Array.from({ length: 55 }, (_, i) => ({ id: `action${i}`, name: `Reminder${i}`, owner: { kind: 'agent', agentId: 'a1' }, enabled: true, steps: [{ kind: 'wake', agentId: 'a1', prompt: 'PRIVATE_PROMPT' }], trigger: { kind: 'once', at: 1000 } })));
    const c = (await read()).cards.find((c) => c.id === 'actions')!;
    expect(c.summary).toBe('55 related'); expect(c.rows).toHaveLength(100); expect(c.omitted).toBe(10);
    expect(c.rows.every((r) => r.action?.group === 'owned' || r.action?.group === 'targeting')).toBe(true); expect(JSON.stringify(c)).not.toContain('PRIVATE_PROMPT');
  });
  it('binds last-session usage to the selected saved session and provider, not a broad session list', async () => {
    m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId: 'selected-last', sessionHistory: [{ sessionId: 'selected-last', orchestrator: 'claude-code' }] }, project });
    const value = await read();
    expect(m.historical).toHaveBeenCalledWith('selected-last', '/host/selected', { maxBytes: 2097152, stats: expect.any(Object), passiveLookup: true });
    expect(m.transcript).not.toHaveBeenCalled();
    expect(value.cards.find((c) => c.id === 'session')?.rows).toContainEqual({ label: 'Last CLI', value: 'Host Current Claude' });
    expect(value.cards.find((c) => c.id === 'session')?.rows).toContainEqual({ label: 'Cost', value: '$1.25' });
  });
  it.each(['complete', 'truncated', 'unknown-completeness', 'sleep-record'] as const)('labels selected explicit historical activity without inventing a sleep time: %s', async (mode) => {
    m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId: 'selected-last',
      sessionHistory: [{ sessionId: 'other', orchestrator: 'codex-cli', lastActiveAt: '2099-01-01T00:00:00Z' }, { sessionId: 'selected-last', orchestrator: 'claude-code' }],
      ...(mode === 'sleep-record' && { lastSleep: { at: '2026-11-19T03:00:00Z', reason: 'user' } }),
    }, project });
    m.historical.mockImplementation(async (_id, _cwd, options) => {
      if (mode !== 'unknown-completeness') Object.assign(options.stats, { truncated: mode === 'truncated', fileBytes: 100, bytesRead: 100 });
      return [
        { type: 'user', message: 'PRIVATE_HISTORY', timestamp: '2026-11-19T01:00:00Z' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'PRIVATE_HISTORY' }] }, timestamp: Date.parse('2026-11-19T02:00:00Z') },
        { type: 'result', duration_ms: 0, timestamp: '2026-11-19T01:30:00+00:00' },
        { type: 'result' },
        { type: 'not-a-normalized-event', timestamp: '2099-01-01T00:00:00Z' },
      ];
    });
    const c = (await read()).cards.find((c) => c.id === 'session')!;
    expect(c.rows).toContainEqual({ label: 'Last activity', value: '2026-11-19T02:00:00.000Z' });
    expect(c.rows.filter((r) => r.label === 'Ended')).toEqual(mode === 'sleep-record' ? [{ label: 'Ended', value: '2026-11-19T03:00:00Z' }] : []);
    expect(c.notes.join(' ')).toContain('not a verified sleep or end time');
    expect(c.notes.join(' ')).toContain(mode === 'truncated' ? 'truncated' : mode === 'unknown-completeness' ? 'did not report whether' : 'complete file');
    expect(c.rows).toContainEqual({ label: 'Duration', value: 'Not reported' });
    expect(c.rows).toContainEqual({ label: 'Cost', value: 'Not reported' });
    expect(JSON.stringify(c)).not.toMatch(/PRIVATE_HISTORY|2099-01-01/);
    expect(m.historical).toHaveBeenCalledWith('selected-last', '/host/selected', expect.objectContaining({ passiveLookup: true, maxBytes: 2097152 }));
    expect(m.transcript).not.toHaveBeenCalled();
  });
  it.each([undefined, 'invalid', '2026-11-19T01:00:00', 0, -1, NaN, Infinity, 8.64e15 + 1])('does not present synthetic or invalid historical timestamps as activity: %s', async (timestamp) => {
    m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId: 'selected-last', sessionHistory: [{ sessionId: 'selected-last', orchestrator: 'claude-code' }] }, project });
    m.historical.mockResolvedValue([{ type: 'user', message: 'PRIVATE_HISTORY', timestamp }, { type: 'result' }]);
    const c = (await read()).cards.find((c) => c.id === 'session')!;
    expect(c.rows.some((r) => ['Last activity', 'Ended'].includes(r.label))).toBe(false);
    expect(c.rows).toContainEqual({ label: 'Duration', value: 'Not reported' });
  });
  it.each(['missing', 'unrelated', 'unset', 'conflicting', 'partly-unset'] as const)('keeps historical provider attribution unknown with %s association', async (mode) => {
    const record = { sessionId: 'selected-last', orchestrator: 'claude-code' };
    const sessionHistory = mode === 'missing' ? undefined : mode === 'unrelated' ? [{ ...record, sessionId: 'other' }] : mode === 'unset' ? [{ sessionId: 'selected-last' }] : [record, mode === 'conflicting' ? { ...record, orchestrator: 'codex-cli' } : { sessionId: 'selected-last' }];
    m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId: 'selected-last', sessionHistory }, project });
    const c = (await read()).cards.find((c) => c.id === 'session')!;
    expect.soft(m.transcript).not.toHaveBeenCalled(); expect.soft(m.historical).not.toHaveBeenCalled();
    expect.soft(c.rows).toContainEqual({ label: 'Last CLI', value: 'Not recorded unambiguously for this session' });
    expect.soft(c.notes.join(' ')).toContain('configured next-start provider is not used');
  });
  it.each(['zero', 'missing', 'truncated'] as const)('preserves historical reported values and completeness: %s', async (mode) => {
    m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId: 'selected-last', sessionHistory: [{ sessionId: 'selected-last', orchestrator: 'claude-code' }], lastSleep: { at: '2026-11-19T01:00:00Z', reason: 'exited' } }, project });
    const transcript = async (_id: string, _cwd: string, options: { stats?: Record<string, unknown> }) => {
      if (options.stats) Object.assign(options.stats, { truncated: mode === 'truncated', fileBytes: mode === 'truncated' ? 4000000 : 100, bytesRead: 100 });
      return [{ type: 'result', ...(mode !== 'missing' && { duration_ms: 0, total_cost_usd: 0 }) }];
    };
    m.transcript.mockImplementation(transcript); m.historical.mockImplementation(transcript);
    const c = (await read()).cards.find((c) => c.id === 'session')!;
    expect.soft(c.rows).toContainEqual({ label: 'Duration', value: mode === 'missing' ? 'Not reported' : '0s' });
    expect.soft(c.rows).toContainEqual({ label: 'Cost', value: mode === 'missing' ? 'Not reported' : '$0.00' });
    expect.soft(c.rows.filter((r) => r.label === 'Ended')).toEqual([{ label: 'Ended', value: '2026-11-19T01:00:00Z' }]);
    expect.soft(c.rows).toContainEqual({ label: 'Why', value: 'CLI exited' });
    expect.soft(c.notes.join(' ')).toContain(mode === 'truncated' ? 'truncated' : 'complete file');
  });
  it.each(['uninstalled', 'no-transcript', 'no-results', 'unknown-completeness', 'invalid-totals', 'unsafe-id'] as const)('keeps historical availability explicit: %s', async (mode) => {
    const lastSessionId = mode === 'unsafe-id' ? '../other' : 'selected-last';
    m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId, sessionHistory: [{ sessionId: lastSessionId, orchestrator: 'claude-code' }] }, project });
    if (mode === 'uninstalled') m.catalog.mockReturnValue(undefined);
    else m.historical.mockResolvedValue(mode === 'no-transcript' ? null : mode === 'no-results' ? [{ type: 'user', message: 'PRIVATE_TEXT' }] : [{ type: 'result', duration_ms: mode === 'invalid-totals' ? -1 : 5000, total_cost_usd: mode === 'invalid-totals' ? Infinity : 1.25 }]);
    const c = (await read()).cards.find((c) => c.id === 'session')!;
    expect(m.transcript).not.toHaveBeenCalled(); expect(JSON.stringify(c)).not.toContain('PRIVATE_TEXT');
    if (mode === 'uninstalled' || mode === 'unsafe-id') { expect(m.historical).not.toHaveBeenCalled(); expect(c.notes.join(' ')).toMatch(/does not support|cannot be read safely/); }
    else {
      expect(m.historical).toHaveBeenCalledTimes(1); expect(c.notes.join(' ')).toContain('did not report whether');
      if (mode === 'no-transcript') expect(c.notes.join(' ')).toContain('Usage is unknown');
      if (mode === 'no-results' || mode === 'invalid-totals') for (const label of ['Duration', 'Cost']) expect(c.rows).toContainEqual({ label, value: 'Not reported' });
      if (mode === 'unknown-completeness') expect(c.rows).toContainEqual({ label: 'Duration', value: '5s' });
    }
  });
  it.each(['cold', 'warm'] as const)('does not initialize shell environment for historical display: %s', async (mode) => {
    const shell = await vi.importActual<typeof import('../util/shell')>('../util/shell');
    const { execSync } = await import('child_process'); const platform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' }); shell.invalidateShellEnvironmentCache(); vi.mocked(execSync).mockClear();
      m.envCached.mockImplementation(shell.isShellEnvironmentCached);
      if (mode === 'warm') { shell.getShellEnvironment(); expect(execSync).toHaveBeenCalledTimes(1); vi.mocked(execSync).mockClear(); }
      m.historical.mockImplementation(async () => { shell.getShellEnvironment(); return [{ type: 'result', duration_ms: 0, total_cost_usd: 0 }]; });
      m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId: 'selected-last', sessionHistory: [{ sessionId: 'selected-last', orchestrator: 'claude-code' }] }, project });
      const c = (await read()).cards.find((c) => c.id === 'session')!;
      expect.soft(execSync).not.toHaveBeenCalled(); expect.soft(m.transcript).not.toHaveBeenCalled();
      if (mode === 'cold') { expect.soft(m.historical).not.toHaveBeenCalled(); expect.soft(c.notes.join(' ')).toContain('not cached'); expect.soft(shell.isShellEnvironmentCached()).toBe(false); }
      else { expect(m.historical).toHaveBeenCalledTimes(1); expect(c.rows).toContainEqual({ label: 'Cost', value: '$0.00' }); }
    } finally { Object.defineProperty(process, 'platform', { value: platform }); shell.invalidateShellEnvironmentCache(); }
  });
  it('keeps a limited historical native lookup unknown rather than verified missing or empty', async () => {
    m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId: 'selected-last', sessionHistory: [{ sessionId: 'selected-last', orchestrator: 'claude-code' }] }, project });
    m.historical.mockImplementation(async (_id, _cwd, options) => { options.stats.lookupIncomplete = true; return null; });
    const c = (await read()).cards.find((c) => c.id === 'session')!;
    expect(m.historical).toHaveBeenCalledWith('selected-last', '/host/selected', expect.objectContaining({ passiveLookup: true }));
    expect(c.notes.join(' ')).toContain('bounded limit or an unreadable directory'); expect(c.notes.join(' ')).toContain('availability is unknown');
    expect(c.rows.some((r) => r.label === 'Cost' || r.label === 'Duration')).toBe(false);
  });
  it.each(['small', 'truncated'] as const)('reads historical native provider file with real byte bound and unchanged storage: %s', async (mode) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-history-native-'));
    const platform = process.platform;
    const shell = await vi.importActual<typeof import('../util/shell')>('../util/shell');
    const { execSync } = await import('child_process');
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' }); shell.invalidateShellEnvironmentCache();
      vi.mocked(execSync).mockReturnValue(`CLAUDE_CONFIG_DIR=${root}\n`); shell.getShellEnvironment(); vi.mocked(execSync).mockClear();
      m.envCached.mockImplementation(shell.isShellEnvironmentCached);
      const folder = path.join(root, 'projects', path.resolve('/host/selected').replace(/[^a-zA-Z0-9]/g, '-')); /* drive-prefixed on Windows */ await fs.mkdir(folder, { recursive: true });
      const file = path.join(folder, 'selected-last.jsonl');
      const result = (duration_ms: number, total_cost_usd: number) => JSON.stringify({ type: 'result', duration_ms, total_cost_usd, timestamp: '2026-11-19T02:00:00Z' });
      const filler = JSON.stringify({ type: 'user', message: 'PRIVATE_HISTORY_TEXT'.repeat(512) });
      const text = [result(1000, 10), ...(mode === 'truncated' ? Array(400).fill(filler) : []), result(0, 0), ''].join('\n');
      await fs.writeFile(file, text); const before = await fs.stat(file); const entries = await fs.readdir(folder);
      const { ClaudeCodeProvider } = await vi.importActual<typeof import('../orchestrators/claude-code-provider')>('../orchestrators/claude-code-provider');
      const provider = new ClaudeCodeProvider();
      const originalLookup = provider.transcriptPath.bind(provider);
      const lookup = vi.spyOn(provider, 'transcriptPath').mockImplementation(async (...args) => { const selected = await originalLookup(...args); shell.invalidateShellEnvironmentCache(); return selected; }); const nativeRead = vi.spyOn(provider, 'readSessionTranscript');
      m.catalog.mockReturnValue(provider);
      m.target.mockResolvedValue({ agent: { ...agent(), lastSessionId: 'selected-last', sessionHistory: [{ sessionId: 'selected-last', orchestrator: 'claude-code' }] }, project });
      const c = (await read()).cards.find((c) => c.id === 'session')!;
      expect(lookup).toHaveBeenCalledWith('selected-last', '/host/selected', expect.objectContaining({ passiveLookup: true, maxBytes: 2097152 })); expect(m.transcript).not.toHaveBeenCalled();
      expect(execSync).not.toHaveBeenCalled(); expect(shell.isShellEnvironmentCached()).toBe(false);
      expect(nativeRead).toHaveBeenCalledTimes(1); const options = nativeRead.mock.calls[0][2]!;
      expect(options.maxBytes).toBe(2097152); expect(options.stats?.fileBytes).toBe(Buffer.byteLength(text));
      expect(options.stats?.bytesRead).toBeLessThanOrEqual(2097152);
      expect(c.notes.join(' ')).toContain(mode === 'truncated' ? 'truncated' : 'complete file');
      if (mode === 'truncated') { expect(Buffer.byteLength(text)).toBeGreaterThan(2097152); expect(options.stats?.truncated).toBe(true); }
      expect(c.rows).toContainEqual({ label: 'Duration', value: '0s' }); expect(c.rows).toContainEqual({ label: 'Cost', value: '$0.00' });
      expect(c.rows.some((r) => r.label === 'Ended')).toBe(false); expect(JSON.stringify(c)).not.toContain('PRIVATE_HISTORY_TEXT');
      expect(c.rows).toContainEqual({ label: 'Last activity', value: '2026-11-19T02:00:00.000Z' });
      expect(await fs.readFile(file, 'utf8')).toBe(text); expect(await fs.readdir(folder)).toEqual(entries);
      const after = await fs.stat(file); expect({ size: after.size, mtimeMs: after.mtimeMs, ino: after.ino }).toEqual({ size: before.size, mtimeMs: before.mtimeMs, ino: before.ino });
      expect(liveProbes.model).not.toHaveBeenCalled(); expect(liveProbes.quota).not.toHaveBeenCalled();
    } finally { Object.defineProperty(process, 'platform', { value: platform }); shell.invalidateShellEnvironmentCache(); await fs.rm(root, { recursive: true, force: true }); }
  });
  it.each(['inventory', 'revocation'] as const)('withholds historical evidence after awaited %s change with real primary witness', async (mode) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-history-witness-'));
    try {
      m.realWitness = true; m.base = path.join(root, 'profile'); const home = path.join(root, 'home');
      await fs.mkdir(m.base); await fs.mkdir(path.join(home, '.clubhouse'), { recursive: true });
      const selected = { ...agent(), worktreePath: home, lastSessionId: 'selected-last', sessionHistory: [{ sessionId: 'selected-last', orchestrator: 'claude-code' }] };
      const selectedProject = { ...project, path: home }; const file = path.join(home, '.clubhouse', 'agents.json');
      await fs.writeFile(path.join(m.base, 'projects.json'), JSON.stringify({ version: 1, projects: [selectedProject] })); await fs.writeFile(file, JSON.stringify([selected]));
      m.target.mockResolvedValue({ agent: selected, project: selectedProject }); let allowed = true;
      const transcript = async () => {
        if (mode === 'inventory') await fs.writeFile(file, JSON.stringify([{ ...selected, sessionHistory: [{ sessionId: 'selected-last', orchestrator: 'codex-cli' }] }])); else allowed = false;
        return [{ type: 'result', total_cost_usd: 42, timestamp: '2026-11-19T02:00:00Z' }];
      };
      m.historical.mockImplementation(transcript); m.transcript.mockImplementation(transcript);
      const response = await readRemoteAgentDetails('a1', () => allowed);
      expect(response.status).toBe(mode === 'inventory' ? 409 : 403); expect(response.body).not.toHaveProperty('cards');
      expect(m.historical).toHaveBeenCalledTimes(1); expect(m.transcript).not.toHaveBeenCalled();
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it('distinguishes verified empty, per-section error and explicit bounded omissions', async () => {
    m.actions.mockImplementation(() => { throw new Error('PRIVATE_ERROR'); });
    m.canvases.mockResolvedValue(Array.from({ length: 112 }, (_, i) => ({ name: `Board ${i}`, scope: 'project' })));
    const value = await read();
    expect(value.cards.find((c) => c.id === 'actions')).toMatchObject({ state: 'error', rows: [] });
    expect(value.cards.find((c) => c.id === 'connections')).toMatchObject({ state: 'ok', rows: [], summary: 'none' });
    expect(value.cards.find((c) => c.id === 'canvases')).toMatchObject({ state: 'ok', omitted: 12 });
    expect(JSON.stringify(value)).not.toContain('PRIVATE_ERROR');
  });
  it.each([
    { kind: 'reworded missing', error: new AgentConfigTargetNotFoundError('PRIVATE different missing-agent wording'), status: 404, code: 'agent_not_found' },
    { kind: 'ordinary wording lookalike', error: new Error('No registered agent matches that reference.'), status: 500, code: 'agent_inventory_unreadable' },
    { kind: 'unreadable inventory', error: new Error('PRIVATE inventory failure'), status: 500, code: 'agent_inventory_unreadable' },
  ])('classifies $kind by lookup type without exposing its wording', async ({ error, status, code }) => {
    m.target.mockRejectedValueOnce(error);
    const response = await readRemoteAgentDetails('a1', () => true);
    expect(response).toEqual({ status, body: { error: code } });
    expect(JSON.stringify(response)).not.toContain(error.message);
    expect(m.provider).not.toHaveBeenCalled();
  });
  it('prioritizes revocation over a reworded missing-agent lookup', async () => {
    let allowed = true;
    m.target.mockImplementationOnce(async () => { allowed = false; throw new AgentConfigTargetNotFoundError('PRIVATE changed wording'); });
    expect(await readRemoteAgentDetails('a1', () => allowed)).toEqual({ status: 403, body: { error: 'details_read_refused' } });
    expect(m.provider).not.toHaveBeenCalled();
  });
  it('rejects aliases/deleted agents and rechecks authority after awaited work', async () => {
    m.target.mockResolvedValueOnce({ agent: { ...agent(), id: 'other' }, project });
    expect((await readRemoteAgentDetails('a1', () => true)).status).toBe(404);
    expect(m.provider).not.toHaveBeenCalled();
    let allowed = true;
    m.provider.mockImplementation(async () => { allowed = false; return { id: 'codex-cli' }; });
    expect((await readRemoteAgentDetails('a1', () => allowed)).status).toBe(403);
    expect(m.settings).not.toHaveBeenCalled();
  });
  it('rejects late results after revocation and never returns partial private host data', async () => {
    let allowed = true;
    m.canvases.mockImplementation(async () => { allowed = false; return [{ name: 'PRIVATE_BOARD', scope: 'project' }]; });
    const response = await readRemoteAgentDetails('a1', () => allowed);
    expect(response.status).toBe(403); expect(JSON.stringify(response)).not.toContain('PRIVATE_BOARD');
    expect(m.branch).not.toHaveBeenCalled();
  });
  it('does not claim an earlier run’s retained MCP handshake or tool count is current', async () => {
    m.running.mockReturnValue(true);
    m.registration.mockReturnValue({ cwd: '/host/selected', runtime: 'pty', nonce: 'run-a' });
    noteAgentStarting('a1');
    m.connection.mockReturnValue({ connectedAt: 1, toolCount: 999 });
    let value = await read();
    let evidence = value.cards.find((c) => c.id === 'skills-mcp')!;
    expect(JSON.stringify(evidence)).not.toContain('999 tools');
    expect(JSON.stringify(evidence)).not.toContain('Connected');
    m.connection.mockReturnValue({ connectedAt: Date.now() + 1, toolCount: 12, current: true });
    value = await read(); evidence = value.cards.find((c) => c.id === 'skills-mcp')!;
    expect(JSON.stringify(evidence)).toContain('12 tools');
    _resetAgentDisplayStateForTesting();
    // Matching bridge auth identity proves the run even if lifecycle time is unknown.
    expect(JSON.stringify((await read()).cards.find((c) => c.id === 'skills-mcp'))).toContain('12 tools');
    m.running.mockReturnValue(false);
    expect(JSON.stringify((await read()).cards.find((c) => c.id === 'skills-mcp'))).not.toContain('Connected');
  });
  it('keeps unqualified helper runtime/work facts unknown while preserving independent counters', async () => {
    const helpers = Array.from({ length: 10 }, (_, i) => ({ projectPath: project.path, config: { ...agent(), id: `h${i}`, name: `Helper ${i}`, parentAgentId: 'a1' } }));
    helpers.push({ projectPath: project.path, config: { ...agent(), id: 'starting', name: 'Starting helper', parentAgentId: 'a1', creation: { state: 'creating' } } } as never);
    helpers.push({ projectPath: project.path, config: { ...agent(), id: 'disposed', name: 'Deleted helper', parentAgentId: 'a1', disposedAt: '2026-11-19' } } as never);
    m.helpers.mockResolvedValue(helpers);
    const value = await read(), c = value.cards.find((c) => c.id === 'orchestrate')!;
    expect(c.rows).toContainEqual({ label: 'Helpers', value: '11 · 1 starting' });
    expect(c.rows).toContainEqual({ label: 'Deleted helpers', value: '1' });
    expect(value.helperPage).toMatchObject({ total: 12, liveCount: 11, disposedCount: 1, next: 8 });
    expect(value.helperPage?.rows[0]).toMatchObject({ status: 'unknown', projectName: null, work: { state: 'unavailable', reason: 'identity' } });
    expect(value.helperPage?.rows[0].target).toBeUndefined(); expect(m.work).not.toHaveBeenCalled();
  });
  it('keeps deleted and live handed-off helpers distinct with their real timestamps', async () => {
    m.helpers.mockResolvedValue([{ projectPath: project.path, config: { ...agent(), id: 'disposed', name: 'Deleted helper', parentAgentId: 'a1', disposedAt: '2026-11-18T12:00:00Z' } }, { projectPath: project.path, config: { ...agent(), id: 'handoff', name: 'Handed helper', parentAgentId: 'a1', handoff: { at: '2026-11-19' } } }]);
    const rows = (await read()).cards.find((c) => c.id === 'orchestrate')!.rows;
    expect(rows.find((r) => r.label === 'Deleted helper')?.value).toContain('Deleted · feature · 2026-11-18T12:00:00Z');
    expect(rows.find((r) => r.label === 'Handed helper')?.value).toContain('Handed off');
  });
  it.each([1024, 1025, 2048])('keeps nested Settings valid for a %i-character MCP name', async (length) => {
    m.mcp.mockResolvedValue([{ name: 'a'.repeat(length) }]);
    const value = await read();
    expect(value.settings?.setup.mcps?.[0].length).toBeLessThanOrEqual(1024);
    if (length > 1024) expect(value.settings?.setup.mcps?.[0]).toContain('[text truncated]');
  });
  it('keeps unreadable global MCP config unknown, preserving other independent cards', async () => {
    m.mcp.mockRejectedValue(new Error('unreadable-global'));
    const value = await read();
    expect(value.cards.find((c) => c.id === 'settings')?.state).toBe('error');
    expect(value.settings?.setup.mcps).toBeNull();
    expect(JSON.stringify(value)).not.toContain('0 configured');
    expect(value.cards.find((c) => c.id === 'connections')?.state).toBe('ok');
  });
  it('accepts a stable registered PTY using the real resolver, which gives one runtime per run', async () => {
    m.useRealRuntime = true; m.running.mockReturnValue(true);
    m.registration.mockReturnValue({ cwd: '/host/selected', runtime: 'pty', orchestrator: 'codex-cli', nonce: 'run-a' });
    const resolver = await import('./agent-runtime');
    const first = resolver.getAgentRuntime('a1');
    expect(resolver.getAgentRuntime('a1')).toBe(first);
    expect((await read()).running).toBe(true);
    m.registration.mockReturnValue({ cwd: '/host/selected', runtime: 'pty', orchestrator: 'codex-cli', nonce: 'run-b' });
    expect(resolver.getAgentRuntime('a1')).not.toBe(first);
  });
  it.each(['same', 'replaced'] as const)('reads one card page for a running terminal agent, checking it is still the same run: %s run', async (mode) => {
    const registration = (nonce: string) => ({ cwd: '/host/selected', runtime: 'pty', orchestrator: 'codex-cli', nonce });
    m.useRealRuntime = true; m.running.mockReturnValue(true); m.registration.mockReturnValue(registration('run-a'));
    m.target.mockResolvedValue({ agent: { ...agent(), managed: { version: 1, blocks: [], skills: ['part'], mcps: [] } }, project });
    m.entries.mockImplementation(async () => {
      if (mode === 'replaced') m.registration.mockReturnValue(registration('run-b'));
      return { part: { kind: 'skill', name: 'Safe part', revision: 1, builtin: false } };
    });
    const response = await readRemoteAgentDetails('a1', () => true, { card: 'skills-mcp', source: 'selected-managed-skills' });
    if (mode === 'replaced') expect(response).toEqual({ status: 409, body: { error: 'agent_run_changed' } });
    else {
      expect(response.status).toBe(200);
      expect((response.body as RemoteAgentDetails).inventoryPage).toMatchObject({ state: 'recorded', rows: [{ name: 'Safe part' }] });
    }
  });
  it.each(['pty', 'headless'] as const)('refuses a %s registration replacement across an awaited section', async (runtime) => {
    m.useRealRuntime = true; m.running.mockReturnValue(true);
    m.registration.mockReturnValue({ cwd: '/host/selected', runtime, orchestrator: 'codex-cli', nonce: 'run-a' });
    m.canvases.mockImplementation(async () => { m.registration.mockReturnValue({ cwd: '/host/selected', runtime, orchestrator: 'codex-cli', nonce: 'run-b' }); return []; });
    expect(await readRemoteAgentDetails('a1', () => true)).toMatchObject({ status: 409, body: { error: 'agent_run_changed' } });
  });
  it('refuses stopped headless/PTY evidence across an awaited section', async () => {
    m.useRealRuntime = true; m.running.mockReturnValue(true);
    m.registration.mockReturnValue({ cwd: '/host/selected', runtime: 'headless', nonce: 'run-a' });
    m.canvases.mockImplementation(async () => { m.running.mockReturnValue(false); m.registration.mockReturnValue(undefined); return []; });
    expect((await readRemoteAgentDetails('a1', () => true)).status).toBe(409);
  });
});

it.each(['same', 'changed', 'created', 'revoked'] as const)('holds a real selected instruction receipt across later Details card work: %s', async (mode) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-details-settings-final-'))), file = path.join(root, 'CLAUDE.md');
  if (mode !== 'created') await fs.writeFile(file, 'Selected instructions');
  let allowed = true; const selected = { agent: agent(), project };
  m.target.mockResolvedValue(selected);
  m.settings.mockImplementation(async (_id: string, _authorized: () => boolean, options: { admittedTarget: unknown; receipts: Array<{ current(): boolean }> }) => {
    expect(options.admittedTarget).toBe(selected);
    options.receipts.push(captureInstructionDisplayWitness(root, 'CLAUDE.md'));
    return { status: 200, body: setting() };
  });
  m.connectionFixture.mockImplementation(async () => { if (mode !== 'same') await fs.writeFile(file, 'Changed instructions'); if (mode === 'revoked') allowed = false; return { pairs: [], unreadable: [] }; });
  try {
    const result = await readRemoteAgentDetails('a1', () => allowed);
    expect.soft(result.status).toBe(mode === 'same' ? 200 : mode === 'revoked' ? 403 : 409);
    if (mode === 'same') expect.soft(isRemoteAgentDetails(result.body, 'a1')).toBe(true);
    else expect.soft(JSON.stringify(result.body)).not.toMatch(/cards|Host CLI|Selected|providerId/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('keeps independently known Settings rows when the unchanged v1 contract cannot express unknown runtime', async () => {
  m.settings.mockResolvedValue({ status: 503, body: { error: 'settings_evidence_unavailable' }, display: { id: 'settings', title: 'Settings', state: 'error', summary: 'Some host settings are unavailable', rows: [{ label: 'Next start model', value: 'HOST_SAVED_MODEL' }, { label: 'Next wake', value: 'Unavailable from host settings' }], notes: ['Known host fields remain available independently.'], omitted: 0, observedAt: Date.now() } });
  const result = await read(); expect(result.settings).toBeNull();
  expect(result.cards.find((card) => card.id === 'settings')).toMatchObject({ state: 'error', rows: expect.arrayContaining([{ label: 'Next start model', value: 'HOST_SAVED_MODEL' }, { label: 'Next wake', value: 'Unavailable from host settings' }]) });
});


describe('the agent’s own wires at the complete Details boundary', () => {
  it.each(['unchanged', 'binding-before-connections', 'unrelated-binding', 'binding', 'revoked-and-changed'] as const)('refuses an answer whose wires changed while later cards were read: %s', async (mode) => {
    bindingManager.bind('a1', { targetId: 'selected-target', targetKind: 'agent', label: 'Selected target before', targetName: 'Selected target before' });
    if (mode === 'binding-before-connections') m.mcp.mockImplementation(async () => { bindingManager.updateBinding('a1', 'selected-target', { targetName: 'Changed before Connections read' }); return []; });
    let allowed = true, laterRead = false;
    m.canvases.mockImplementation(async () => {
      laterRead = true;
      if (mode === 'unrelated-binding') bindingManager.bind('unrelated', { targetId: 'other', targetKind: 'agent', label: 'Unrelated' });
      if (mode === 'binding' || mode === 'revoked-and-changed') bindingManager.updateBinding('a1', 'selected-target', { targetName: 'Selected target after' });
      if (mode === 'revoked-and-changed') allowed = false;
      return [];
    });
    const response = await readRemoteAgentDetails('a1', () => allowed);
    expect(laterRead).toBe(true);
    if (mode === 'unchanged' || mode === 'unrelated-binding') {
      expect(response.status).toBe(200); expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
      expect((response.body as RemoteAgentDetails).outgoingWires).toEqual({ source: 'selected-outgoing-binding-records', state: 'recorded', rows: [{ name: 'Selected target before', kind: 'agent' }], total: 1, omitted: 0 });
      expect((response.body as RemoteAgentDetails).cards.find((card) => card.id === 'connections')?.rows.map((row) => row.label)).toEqual(['Selected target before']);
    } else {
      expect.soft(response.status).toBe(mode === 'revoked-and-changed' ? 403 : 409);
      expect.soft(response.body).toEqual({ error: mode === 'revoked-and-changed' ? 'details_read_refused' : 'connection_evidence_changed' });
      expect.soft(response.body).not.toHaveProperty('cards'); expect.soft(response.body).not.toHaveProperty('providerId'); expect.soft(response.body).not.toHaveProperty('settings');
    }
  });
});

describe('selected Connections pages', () => {
  it('offers outgoing and incoming, still answers the lists it used to offer, and refuses the one it can’t tell apart', async () => {
    m.connectionFixture.mockResolvedValue({ unreadable: [], pairs: [
      { agentId: 'a1', targetId: 'tool-target', bound: false, sources: [{ kind: 'tool_link', sourceId: 'orchestrator-connections' }] },
      { agentId: 'canvas-sender', targetId: 'a1', bound: false, sources: [{ kind: 'canvas', sourceId: 'canvas-wires' }] },
    ] });
    expect((await read()).connectionPageSources).toEqual(['outgoing', 'incoming']);
    for (const [source, label] of [['outgoing', 'tool-target'], ['incoming', 'canvas-sender'], ['tool-records', 'tool-target'], ['canvas-records', 'canvas-sender']] as const) {
      const response = await readRemoteAgentDetails('a1', () => true, { card: 'connections', source });
      expect(response.status).toBe(200); expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
      const c = (response.body as RemoteAgentDetails).cards.find((card) => card.id === 'connections')!;
      expect(c.connectionPage).toEqual({ source, offset: 0, projectOffset: 0, known: 1, complete: true, next: null }); expect(c.rows.map((r) => r.label)).toEqual([label]);
    }
    expect(await readRemoteAgentDetails('a1', () => true, { card: 'connections', source: 'zone-records' })).toEqual({ status: 404, body: { error: 'connection_source_not_shared' } });
  });
  it('preserves every requested connection under unrelated full-card pressure', async () => {
    for (let i = 0; i < 40; i++) bindingManager.bind('a1', { targetId: `target-${i}`, targetKind: 'agent', label: `${i}${'😀'.repeat(400)}` });
    const presentation = await import('./remote-details-presentation'), actualSection = presentation.section;
    const pressure = vi.spyOn(presentation, 'section').mockImplementation(async (c, run) => { await actualSection(c, run); if (c.id !== 'connections') c.rows = Array.from({ length: 20 }, () => ({ label: '😀'.repeat(1024), value: 'x'.repeat(2048) })); });
    try {
      const response = await readRemoteAgentDetails('a1', () => true, { card: 'connections', source: 'outgoing' }); expect(response.status).toBe(200); expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
      const c = (response.body as RemoteAgentDetails).cards.find((c) => c.id === 'connections')!; expect.soft(c.omitted).toBe(0); expect.soft(c.rows).toHaveLength(40); expect(Buffer.byteLength(JSON.stringify(response.body))).toBeLessThanOrEqual(256 * 1024);
    } finally { pressure.mockRestore(); }
  });
});

it('keeps typed outgoing Connections absent from denied and source-only Details responses', async () => {
  const full = await read(); expect(full.outgoingWires).toEqual({ source: 'selected-outgoing-binding-records', state: 'recorded', rows: [], total: 0, omitted: 0 });
  const page = await readRemoteAgentDetails('a1', () => true, { card: 'connections', source: 'outgoing' });
  expect(page.status).toBe(200); expect(page.body).toHaveProperty('connectionPageOnly', true); expect(page.body).not.toHaveProperty('outgoingWires');
  const denied = await readRemoteAgentDetails('a1', () => false); expect(denied.status).toBe(403); expect(denied.body).not.toHaveProperty('outgoingWires');
});

describe('structured selected helper pages at the complete Details boundary', () => {
  it('returns the 101st helper in an independent helper-only envelope and refuses unsupported arithmetic', async () => {
    m.helpers.mockResolvedValue(Array.from({ length: 101 }, (_, i) => ({ projectPath: project.path, config: { ...agent(), id: `h${i}`, name: `Helper ${i}`, parentAgentId: 'a1' } })));
    const response = await readRemoteAgentDetails('a1', () => true, { card: 'orchestrate', source: 'helpers', offset: 96 });
    expect(response.status).toBe(200); expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
    const value = response.body as RemoteAgentDetails; expect(value.helperPageOnly).toBe(true); expect(value.helperPage).toMatchObject({ offset: 96, total: 101, liveCount: 101, disposedCount: 0, pendingCount: 0, next: null });
    expect(value.helperPage?.rows.map((r) => r.name)).toEqual(['Helper 96', 'Helper 97', 'Helper 98', 'Helper 99', 'Helper 100']);
    expect(value.cards.filter((c) => c.id !== 'orchestrate').every((c) => c.requested === false && !c.rows.length && !c.notes.length)).toBe(true);
    expect(value.cards.find((c) => c.id === 'orchestrate')?.rows).toEqual([]); expect(value.settings).toBeNull(); expect(value.providerEvidence).toBeUndefined(); expect(value.outgoingWires).toBeUndefined();
    expect(JSON.stringify(value.helperPage)).not.toContain('/host'); expect(value.helperPage?.rows.every((r) => r.target === undefined)).toBe(true);
    expect((await readRemoteAgentDetails('a1', () => true, { card: 'orchestrate', source: 'helpers', offset: 1 })).status).toBe(400);
    expect((await readRemoteAgentDetails('a1', () => false, { card: 'orchestrate', source: 'helpers', offset: 1 })).status).toBe(403);
  });
  it('keeps unavailable helper inventory counts independent of readable pending starts', async () => {
    m.helpers.mockRejectedValue(new Error('PRIVATE_INVENTORY'));
    const value = await read(); expect(value.helperPage).toMatchObject({ state: 'unavailable', total: null, liveCount: null, disposedCount: null, pendingCount: 0, rows: [] }); expect(JSON.stringify(value)).not.toContain('PRIVATE_INVENTORY');
  });
});

it('preserves valid saved deleted dates and handoff words in legacy summaries outside the selected helper page', async () => {
  const helpers = Array.from({ length: 9 }, (_, i) => ({ projectPath: project.path, config: { ...agent(), id: `valid-${i}`, name: `Valid ${i}`, parentAgentId: 'a1' } }));
  helpers.push({ projectPath: project.path, config: { ...agent(), id: 'disposed', name: 'Deleted beyond page', parentAgentId: 'a1', disposedAt: '2026-11-18T12:00:00Z' } } as never);
  helpers.push({ projectPath: project.path, config: { ...agent(), id: 'handoff', name: 'Handed beyond page', parentAgentId: 'a1', handoff: { at: '2026-11-19' } } } as never);
  m.helpers.mockResolvedValue(helpers); const value = await read(), rows = value.cards.find((c) => c.id === 'orchestrate')!.rows;
  expect(value.helperPage?.rows).toHaveLength(8); expect(value.helperPage).toMatchObject({ total: 11, liveCount: 10, disposedCount: 1 });
  expect(rows.find((r) => r.label === 'Deleted beyond page')?.value).toContain('Deleted · feature · 2026-11-18T12:00:00Z');
  expect(rows.find((r) => r.label === 'Handed beyond page')?.value).toContain('Handed off');
});

it('refuses a helper offset that fell beyond the current selected inventory without returning partial private cards', async () => {
  const response = await readRemoteAgentDetails('a1', () => true, { card: 'orchestrate', source: 'helpers', offset: 8 });
  expect(response).toEqual({ status: 409, body: { error: 'helper_inventory_changed' } });
});

it('returns an independent selected managed page beyond100 without full setup, history, board content or unrelated card reads', async () => {
  const ids = Array.from({ length: 126 }, (_, i) => `part-${i}`);
  m.target.mockResolvedValue({ agent: { ...agent(), managed: { version: 1, blocks: [], skills: ids, mcps: [] } }, project });
  m.entries.mockResolvedValue(Object.fromEntries(ids.map((id) => [id, { kind: 'skill', name: `Safe ${id}`, revision: 1, builtin: false, PRIVATE_PAYLOAD: 'PRIVATE_BODY' }])));
  m.settings.mockRejectedValue(new Error('Ordinary setup must not be read'));
  const first = await readRemoteAgentDetails('a1', () => true, { card: 'skills-mcp', source: 'selected-managed-skills' });
  expect(first.status).toBe(200); expect(isRemoteAgentDetails(first.body, 'a1')).toBe(true);
  const value = first.body as RemoteAgentDetails;
  expect(value.inventoryPageOnly).toBe(true); expect(value.inventoryPage).toMatchObject({ state: 'recorded', total: 126, next: 25 });
  if (value.inventoryPage?.state !== 'recorded') throw new Error('Expected selected metadata');
  const last = await readRemoteAgentDetails('a1', () => true, { card: 'skills-mcp', source: 'selected-managed-skills', offset: 125, selection: value.inventoryPage.selection });
  expect(last.status).toBe(200); expect(isRemoteAgentDetails(last.body, 'a1')).toBe(true);
  expect((last.body as RemoteAgentDetails).inventoryPage).toMatchObject({ state: 'recorded', total: 126, next: null, rows: [{ name: 'Safe part-125' }] });
  expect(JSON.stringify(last.body)).not.toMatch(/PRIVATE_|assetId|payload/);
  expect(m.settings).not.toHaveBeenCalled(); expect(m.canvases).not.toHaveBeenCalled(); expect(m.actions).not.toHaveBeenCalled(); expect(m.work).not.toHaveBeenCalled();
  expect((last.body as RemoteAgentDetails).cards.every((c) => !c.rows.length && !c.notes.length)).toBe(true);
  expect((last.body as RemoteAgentDetails).helperPage).toBeUndefined(); expect((last.body as RemoteAgentDetails).outgoingWires).toBeUndefined();
});

it('integrates selected Actions through the actual Details assembler and real started engine, preserving final relationship rows without mutation', async () => {
  const { ActionsEngine } = await import('./actions/engine');
  const all = Array.from({ length: 61 }, (_, i) => ({ id: `private-action-${i}`, name: `Related ${i}`, createdAt: i + 1, updatedAt: i + 1, enabled: false, overlap: 'skip' as const,
    owner: { kind: 'agent' as const, agentId: 'a1' }, trigger: { kind: 'event' as const, event: 'agent.slept' as const, source: { kind: 'agent' as const, agentId: 'a1' } }, steps: [{ kind: 'message' as const, agentId: 'a1', text: 'PRIVATE_WORKFLOW_TEXT' }] }));
  const storage = { load: vi.fn(() => ({ actions: all, state: { nextAt: {}, waits: [] } })), save: vi.fn(), saveState: vi.fn() };
  const history = { list: vi.fn(() => []), put: vi.fn(), prune: vi.fn(), remove: vi.fn() }, steps = { run: vi.fn() }, remoteDelivery = vi.fn();
  const engine = new ActionsEngine({ clock: { now: () => 100, setTimeout: vi.fn(() => 1), clearTimeout: vi.fn() }, storage, history, steps,
    facts: { remoteDelivery, agentExists: () => true, isRunning: () => false, agentName: () => 'Selected', agentProjectId: () => 'p1', projectName: () => 'Project', projectIdForPath: () => 'p1', repoOwner: () => ({}) }, rights: { checkStep: () => null, checkSource: () => null, maxActions: () => null } });
  engine.start(); storage.load.mockClear(); storage.save.mockClear(); storage.saveState.mockClear(); m.actionEngine = engine;
  try {
    let offset = 0, selection: string | undefined; const seen: Array<{ name: string; group: string }> = [];
    for (;;) {
      const response = await readRemoteAgentDetails('a1', () => true, { card: 'actions', source: 'selected-action-relationships', offset, ...(selection && { selection }) });
      expect(response.status).toBe(200); expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
      const value = response.body as RemoteAgentDetails, page = value.inventoryPage;
      if (page?.source !== 'selected-action-relationships' || page.state !== 'recorded') throw new Error('Expected selected Actions');
      selection ??= page.selection; expect(page.selection).toBe(selection); expect(page.uniqueActions).toBe(61); expect(page.totalRelationships).toBe(183);
      seen.push(...page.rows.map(({ name, group }) => ({ name, group }))); expect(JSON.stringify(value)).not.toMatch(/PRIVATE_|private-action-/);
      expect(value.cards.every((c) => !c.rows.length && !c.notes.length && (c.id === 'actions' || c.requested === false))).toBe(true);
      if (page.next === null) break; offset = page.next;
    }
    expect(seen).toHaveLength(183); expect(seen[182]).toEqual({ name: 'Related 60', group: 'triggered-by' });
    expect(storage.load).not.toHaveBeenCalled(); expect(storage.save).not.toHaveBeenCalled(); expect(storage.saveState).not.toHaveBeenCalled(); expect(steps.run).not.toHaveBeenCalled(); expect(history.put).not.toHaveBeenCalled(); expect(remoteDelivery).not.toHaveBeenCalled();
    expect(m.settings).not.toHaveBeenCalled(); expect(m.canvases).not.toHaveBeenCalled(); expect(m.entries).not.toHaveBeenCalled();
  } finally { engine.stop(); m.actionEngine = undefined; }
});

it.each(['target', 'ordering', 'reference-name', 'revoked'] as const)('fences the actual Actions Details page after late %s changes with real selected primary metadata', async (mode) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-action-page-target-'));
  try {
    m.realWitness = true; m.base = path.join(root, 'profile'); const home = path.join(root, 'project');
    await fs.mkdir(m.base); await fs.mkdir(path.join(home, '.clubhouse'), { recursive: true });
    const selected = { ...agent(), worktreePath: home }, selectedProject = { ...project, path: home };
    const file = path.join(home, '.clubhouse', 'agents.json'); await fs.writeFile(file, JSON.stringify([selected]));
    await fs.writeFile(path.join(m.base, 'projects.json'), JSON.stringify({ version: 1, projects: [selectedProject] }));
    m.target.mockResolvedValue({ agent: selected, project: selectedProject });
    let allowed = true, reference = 'Reference before', scheduled = false;
    const names = await import('./app-event-sources'); vi.spyOn(names, 'peekKnownAgentName').mockImplementation(() => reference);
    const all = [{ id: 'one', name: 'Selected Action', createdAt: 1, enabled: false, owner: { kind: 'agent', agentId: 'a1' }, trigger: { kind: 'once', at: 1 }, steps: [{ kind: 'message', agentId: 'reference', text: 'PRIVATE_ACTION_TEXT' }] }];
    m.actions.mockImplementation(() => {
      if (!scheduled) { scheduled = true; queueMicrotask(() => {
        if (mode === 'target') require('fs').writeFileSync(file, '[]');
        if (mode === 'ordering') all.length = 0;
        if (mode === 'reference-name') reference = 'Reference after';
        if (mode === 'revoked') allowed = false;
      }); }
      return all;
    });
    const response = await readRemoteAgentDetails('a1', () => allowed, { card: 'actions', source: 'selected-action-relationships' });
    expect(response.status).toBe(mode === 'revoked' ? 403 : 409); expect(response.body).not.toHaveProperty('inventoryPage');
    expect(JSON.stringify(response.body)).not.toMatch(/Selected Action|Reference|PRIVATE_ACTION_TEXT/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each(['all-pages', 'home-source', 'project-source', 'target', 'registration', 'home-namespace', 'revoked'] as const)('integrates actual selected Canvas primary metadata and final publication receipts: %s', async (mode) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-canvas-details-integration-'));
  const home = path.join(root, 'home'), projectPath = path.join(root, 'selected'), profile = path.join(root, 'profile');
  const appFile = path.join(home, '.clubhouse/plugin-data/canvas/kv/canvas-instances.json'), projectFile = path.join(projectPath, '.clubhouse/plugin-data-local/canvas/kv/canvas-instances.json');
  const homeSpy = vi.spyOn(app, 'getPath').mockReturnValue(home);
  const source = await import('./selected-canvas-membership-page'), actualRead = source.readSelectedCanvasMembershipPage;
  let allowed = true;
  try {
    m.realWitness = true; m.base = profile;
    const selected = { ...agent(), worktreePath: projectPath }, selectedProject = { ...project, path: projectPath };
    await fs.mkdir(profile); await fs.mkdir(path.dirname(appFile), { recursive: true }); await fs.mkdir(path.dirname(projectFile), { recursive: true });
    await fs.writeFile(path.join(projectPath, '.clubhouse/agents.json'), JSON.stringify([selected]));
    await fs.writeFile(path.join(profile, 'projects.json'), JSON.stringify({ version: 1, projects: [selectedProject] }));
    const board = (i: number, scope: 'app' | 'project') => ({ id: `board-${String(i).padStart(3, '0')}`, name: `Saved ${scope} ${i}`, views: [{ id: `view-${i}`, type: 'agent', agentId: 'a1', projectId: project.id }, { id: `sticky-${i}`, type: 'sticky-note', content: 'PRIVATE_BOARD_CONTENT' }] });
    await fs.writeFile(appFile, JSON.stringify([board(0, 'app')]));
    await fs.writeFile(projectFile, JSON.stringify(Array.from({ length: 105 }, (_, i) => board(i, 'project'))));
    m.target.mockResolvedValue({ agent: selected, project: selectedProject });
    // Real source and receipt path, with an explicit publication-boundary mutation.
    const publication = vi.spyOn(source, 'readSelectedCanvasMembershipPage').mockImplementation(async (...args) => {
      const value = await actualRead(...args);
      if (mode === 'home-source') await fs.writeFile(appFile, JSON.stringify([board(999, 'app')]));
      if (mode === 'project-source') await fs.writeFile(projectFile, JSON.stringify([board(999, 'project')]));
      if (mode === 'target') await fs.writeFile(path.join(projectPath, '.clubhouse/agents.json'), '[]');
      if (mode === 'registration') await fs.writeFile(path.join(profile, 'projects.json'), JSON.stringify({ version: 1, projects: [] }));
      if (mode === 'home-namespace') homeSpy.mockReturnValue(path.join(root, 'replacement-home'));
      if (mode === 'revoked') allowed = false;
      return value;
    });
    try {
      let offset = 0, selection: string | undefined; const rows: Array<{ name: string; scope: string }> = [];
      for (;;) {
        const response = await readRemoteAgentDetails('a1', () => allowed, { card: 'canvases', source: 'selected-canvas-memberships', offset, ...(selection && { selection }) });
        if (mode !== 'all-pages') {
          expect(response.status).toBe(mode === 'revoked' ? 403 : 409); expect(response.body).not.toHaveProperty('inventoryPage'); expect(JSON.stringify(response.body)).not.toMatch(/Saved|PRIVATE_BOARD_CONTENT/); break;
        }
        expect(response.status).toBe(200); expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
        const value = response.body as RemoteAgentDetails, page = value.inventoryPage;
        if (page?.source !== 'selected-canvas-memberships' || page.state !== 'recorded') throw new Error('Expected Canvas membership page');
        expect(page.agentId).toBe('a1'); expect(page.projectId).toBe(project.id); expect(page.total).toBe(106);
        selection ??= page.selection; expect(page.selection).toBe(selection); rows.push(...page.rows);
        expect(value.cards.every((c) => !c.rows.length && !c.notes.length && (c.id === 'canvases' || c.requested === false))).toBe(true);
        expect(JSON.stringify(value)).not.toContain('PRIVATE_BOARD_CONTENT');
        if (page.next === null) break; offset = page.next;
      }
      if (mode === 'all-pages') { expect(rows).toHaveLength(106); expect(rows[105]).toMatchObject({ name: 'Saved project 104', scope: 'project' }); }
      expect(m.canvases).not.toHaveBeenCalled(); expect(m.settings).not.toHaveBeenCalled(); expect(m.actions).not.toHaveBeenCalled(); expect(m.entries).not.toHaveBeenCalled();
    } finally { publication.mockRestore(); }
  } finally { homeSpy.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
});

describe('Details byte budget for wrapping callers (M1)', () => {
  const bytes = (body: unknown) => Buffer.byteLength(JSON.stringify(body));
  const rows = (body: RemoteAgentDetails) => body.cards.reduce((n, c) => n + c.rows.length, 0);
  const omitted = (body: RemoteAgentDetails) => body.cards.reduce((n, c) => n + c.omitted, 0);
  async function pressured<T>(run: () => Promise<T>): Promise<T> {
    const presentation = await import('./remote-details-presentation'), actualSection = presentation.section;
    const pressure = vi.spyOn(presentation, 'section').mockImplementation(async (c, read) => { await actualSection(c, read); if (c.id === 'skills-mcp' || c.id === 'session') c.rows = Array.from({ length: 30 }, (_, i) => ({ label: `Row ${i}`, value: '😀'.repeat(300) + 'x'.repeat(600) })); });
    try { return await run(); } finally { pressure.mockRestore(); }
  }

  it('keeps the ordinary omitted-budget path at the 256 KiB cap', async () => {
    const body = await read();
    expect(bytes(body)).toBeLessThanOrEqual(256 * 1024);
    const explicit = await readRemoteAgentDetails('a1', () => true, undefined, { maxBytes: 256 * 1024 });
    expect(explicit.status).toBe(200); expect(rows(explicit.body as RemoteAgentDetails)).toBe(rows(body));
    // A budget above the cap is clamped to it.
    const above = await readRemoteAgentDetails('a1', () => true, undefined, { maxBytes: 1024 * 1024 });
    expect(above.status).toBe(200); expect(rows(above.body as RemoteAgentDetails)).toBe(rows(body));
  });

  it('passes a body exactly at the budget untouched and trims one byte under it, staying valid', async () => {
    const natural = await pressured(() => readRemoteAgentDetails('a1', () => true));
    expect(natural.status).toBe(200);
    const size = bytes(natural.body), base = natural.body as RemoteAgentDetails;
    const exact = await pressured(() => readRemoteAgentDetails('a1', () => true, undefined, { maxBytes: size }));
    expect(exact.status).toBe(200); expect(rows(exact.body as RemoteAgentDetails)).toBe(rows(base)); expect(omitted(exact.body as RemoteAgentDetails)).toBe(omitted(base));
    const under = await pressured(() => readRemoteAgentDetails('a1', () => true, undefined, { maxBytes: size - 1 }));
    expect(under.status).toBe(200); expect(isRemoteAgentDetails(under.body, 'a1')).toBe(true);
    expect(bytes(under.body)).toBeLessThanOrEqual(size - 1);
    expect(rows(under.body as RemoteAgentDetails)).toBe(rows(base) - 1); expect(omitted(under.body as RemoteAgentDetails)).toBe(omitted(base) + 1);
  });

  it('fails closed when no trimming can fit the budget', async () => {
    expect(await readRemoteAgentDetails('a1', () => true, undefined, { maxBytes: 64 })).toEqual({ status: 500, body: { error: 'details_read_failed' } });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses an invalid budget %s after authorization', async (maxBytes) => {
    expect(await readRemoteAgentDetails('a1', () => true, undefined, { maxBytes })).toEqual({ status: 500, body: { error: 'details_budget_invalid' } });
    expect(await readRemoteAgentDetails('a1', () => false, undefined, { maxBytes })).toEqual({ status: 403, body: { error: 'details_read_refused' } });
  });

  it('keeps every requested Connections row in the role-budget window, truncating text instead (M1-a)', async () => {
    const query = { card: 'connections' as const, source: 'outgoing' as const };
    const presentation = await import('./remote-details-presentation'), actualSection = presentation.section;
    const pressure = vi.spyOn(presentation, 'section').mockImplementation(async (c, run) => { await actualSection(c, run); if (c.id === 'connections') c.rows = Array.from({ length: 90 }, (_, i) => ({ label: `Field ${i}`, value: 'v'.repeat(1900) })); });
    try {
      const page = await readRemoteAgentDetails('a1', () => true, query);
      expect(page.status).toBe(200);
      const plain = (page.body as RemoteAgentDetails).cards.find((c) => c.id === 'connections')!, natural = bytes(page.body);
      expect(natural).toBeLessThanOrEqual(256 * 1024);
      const budget = natural - 1000;
      const fitted = await readRemoteAgentDetails('a1', () => true, query, { maxBytes: budget });
      expect(fitted.status).toBe(200); expect(isRemoteAgentDetails(fitted.body, 'a1')).toBe(true);
      const c = (fitted.body as RemoteAgentDetails).cards.find((c) => c.id === 'connections')!;
      expect(c.rows).toHaveLength(plain.rows.length); expect(c.omitted).toBe(plain.omitted);
      expect(c.notes.join(' ')).toContain('field text'); expect(bytes(fitted.body)).toBeLessThanOrEqual(budget);
    } finally { pressure.mockRestore(); }
  });

  it('applies the budget to a Connections page: exact size passes, an irreducible budget fails closed', async () => {
    const query = { card: 'connections' as const, source: 'outgoing' as const };
    const page = await readRemoteAgentDetails('a1', () => true, query);
    expect(page.status).toBe(200);
    const exact = await readRemoteAgentDetails('a1', () => true, query, { maxBytes: bytes(page.body) });
    expect(exact.status).toBe(200); expect(bytes(exact.body)).toBe(bytes(page.body));
    expect((await readRemoteAgentDetails('a1', () => true, query, { maxBytes: 64 })).status).toBe(500);
  });

  it('applies the budget to a Dispatcher Actions inventory page: exact size passes, one byte under fails closed (#14 role Actions)', async () => {
    m.dispatcher.mockReturnValue({ agentId: 'a1' });
    m.actions.mockReturnValue(Array.from({ length: 30 }, (_, i) => ({ id: `private-action-${i}`, name: `Made ${i} ${'\ud800'.repeat(230)}`, createdAt: i + 1, enabled: false, overlap: 'skip',
      owner: { kind: 'dispatcher' }, trigger: { kind: 'once', at: 1 }, steps: [{ kind: 'message', agentId: 'a1', text: 'PRIVATE_ACTION_TEXT' }] })));
    const query = { card: 'actions' as const, source: 'selected-action-relationships' as const };
    const page = await readRemoteAgentDetails('a1', () => true, query);
    expect(page.status).toBe(200);
    const body = page.body as RemoteAgentDetails, inventory = body.inventoryPage;
    if (inventory?.source !== 'selected-action-relationships' || inventory.state !== 'recorded') throw new Error('Expected selected Dispatcher Actions');
    expect(body.inventoryPageOnly).toBe(true); expect(body.inventorySources).toEqual(['selected-action-relationships']);
    expect(inventory.rows).toHaveLength(25); expect(inventory.rows.every((r) => r.group === 'dispatcher')).toBe(true); expect(inventory.next).toBe(25);
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE_|private-action-/);
    const size = bytes(body);
    const exact = await readRemoteAgentDetails('a1', () => true, query, { maxBytes: size });
    expect(exact.status).toBe(200); expect(bytes(exact.body)).toBe(size);
    // Pages are never trimmed: a budget the page cannot fit is a closed failure with no partial rows.
    expect(await readRemoteAgentDetails('a1', () => true, query, { maxBytes: size - 1 })).toEqual({ status: 500, body: { error: 'details_read_failed' } });
  });
});

describe('selected board read (#13 preview, mixed-version safe)', () => {
  const member = 'a'.repeat(64), selection = 'b'.repeat(64);
  const boardQuery = { card: 'canvases' as const, source: 'selected-canvas-board' as const, member, selection };
  const boardPage = (labels = 1) => ({ version: 1 as const, source: 'selected-canvas-board' as const, agentId: 'a1', projectId: project.id, member, selection, observedAt: 1, notes: [],
    state: 'recorded' as const, scope: 'project' as const, canvasId: 'board-1', viewId: 'view-1', name: 'Board',
    views: [{ key: member, type: 'agent' as const, label: 'Selected', member: true, x: 0, y: 0, w: 10, h: 10, z: 0 },
      ...Array.from({ length: labels }, (_, i) => ({ key: i.toString(16).padStart(64, '0'), type: 'anchor' as const, label: 'L'.repeat(240), member: false, x: i, y: i, w: 10, h: 10, z: i }))], total: labels + 1 });

  it('keeps advertised sources identical to be0091d16, so a frozen old client still accepts the overview (ordinary, managed, Dispatcher)', async () => {
    const old = await import('../../shared/__fixtures__/be00-validators/remote-agent-details');
    const ordinary = await read();
    expect(ordinary.inventorySources).toEqual(['selected-action-relationships', 'selected-canvas-memberships']);
    expect(old.isRemoteAgentDetails(ordinary, 'a1')).toBe(true);
    m.target.mockResolvedValue({ agent: { ...agent(), managed: { version: 1, blocks: [], skills: [], mcps: [] } }, project });
    const managed = await read();
    expect(managed.inventorySources).toEqual(['selected-action-relationships', 'selected-canvas-memberships', 'selected-managed-blocks', 'selected-managed-skills', 'selected-managed-mcps']);
    expect(old.isRemoteAgentDetails(managed, 'a1')).toBe(true);
    m.target.mockResolvedValue({ agent: agent(), project }); m.dispatcher.mockReturnValue({ agentId: 'a1' });
    const dispatcher = await read();
    expect(dispatcher.inventorySources).toEqual(['selected-action-relationships']);
    expect(old.isRemoteAgentDetails(dispatcher, 'a1')).toBe(true);
  });

  it('dispatches the board query to the board reader only, admitted through the advertised membership source', async () => {
    const boards = await import('./selected-canvas-board-page'), memberships = await import('./selected-canvas-membership-page');
    const board = vi.spyOn(boards, 'readSelectedCanvasBoardPage').mockResolvedValue(boardPage());
    const membership = vi.spyOn(memberships, 'readSelectedCanvasMembershipPage');
    try {
      const response = await readRemoteAgentDetails('a1', () => true, boardQuery);
      expect(response.status).toBe(200); expect(isRemoteAgentDetails(response.body, 'a1')).toBe(true);
      const body = response.body as RemoteAgentDetails;
      expect(body.inventoryPage).toEqual(boardPage()); expect(body.inventorySources).not.toContain('selected-canvas-board');
      expect(board).toHaveBeenCalledExactlyOnceWith(expect.anything(), boardQuery, expect.objectContaining({ authorized: expect.any(Function) }));
      expect(membership).not.toHaveBeenCalled();
      await readRemoteAgentDetails('a1', () => true, { card: 'canvases', source: 'selected-canvas-memberships' });
      expect(board).toHaveBeenCalledTimes(1);
    } finally { board.mockRestore(); membership.mockRestore(); }
  });

  it('refuses the board for a Dispatcher (no membership source) before any board read', async () => {
    const boards = await import('./selected-canvas-board-page');
    const board = vi.spyOn(boards, 'readSelectedCanvasBoardPage');
    m.dispatcher.mockReturnValue({ agentId: 'a1' });
    try {
      expect(await readRemoteAgentDetails('a1', () => true, boardQuery)).toEqual({ status: 400, body: { error: 'unsupported_inventory_page' } });
      expect(board).not.toHaveBeenCalled();
    } finally { board.mockRestore(); }
  });

  it('premeasures the board against the remaining budget: oversize is a 200 limit page, never a failed read', async () => {
    const boards = await import('./selected-canvas-board-page');
    const board = vi.spyOn(boards, 'readSelectedCanvasBoardPage').mockResolvedValue(boardPage(400));
    try {
      const whole = await readRemoteAgentDetails('a1', () => true, boardQuery);
      expect(whole.status).toBe(200); expect((whole.body as RemoteAgentDetails).inventoryPage).toMatchObject({ state: 'recorded', total: 401 });
      const size = Buffer.byteLength(JSON.stringify(whole.body));
      const exact = await readRemoteAgentDetails('a1', () => true, boardQuery, { maxBytes: size });
      expect((exact.body as RemoteAgentDetails).inventoryPage).toMatchObject({ state: 'recorded' });
      const under = await readRemoteAgentDetails('a1', () => true, boardQuery, { maxBytes: size - 1 });
      expect(under.status).toBe(200); expect(isRemoteAgentDetails(under.body, 'a1')).toBe(true);
      expect((under.body as RemoteAgentDetails).inventoryPage).toEqual({ version: 1, source: 'selected-canvas-board', agentId: 'a1', projectId: project.id, member, selection, observedAt: 1, notes: [], state: 'unavailable', reason: 'limit' });
    } finally { board.mockRestore(); }
  });
});

it('refuses a successful strict lookup completed after authorization revocation (#5527)', async () => {
  let allowed = true;
  m.target.mockImplementationOnce(async () => {
    allowed = false;
    return { agent: { id: 'a1' }, project: { id: 'p', path: '/host' } };
  });
  expect(await readRemoteAgentDetails('a1', () => allowed)).toEqual({ status: 403, body: { error: 'details_read_refused' } });
});
