/**
 * Managed status for many agents (#5445): one call, the same answers as one
 * call per agent, and nothing kept that a change should have replaced.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ManagedAgentSetup, ManagedAgentStatus, ManagedResult } from '../../../shared/managed-agents-types';
import { PREPARE_HANDOFF_SKILL_ID } from '../../../shared/managed-agents-types';
import { BUILTINS_SEED_BUDGET_MS, buildBuiltinsSeed, copyBuiltinsSeed, removeBuiltinsSeed } from '../../../../test/managed-builtins-seed';

const h = vi.hoisted(() => ({
  agents: new Map<string, DurableAgentConfig>(),
  running: new Set<string>(),
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  resolve: undefined as unknown as import('vitest').Mock,
  post: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp' },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => { h.handlers.set(channel, fn); } },
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../project-store', () => ({ peekProjects: async () => [], update: vi.fn(), reorder: vi.fn(), readIconData: vi.fn(), saveCroppedIcon: vi.fn() }));
vi.mock('../agent-config', () => ({
  getDurableConfig: async (_p: string, id: string) => {
    if (id === 'unreadable') throw new Error('Saved settings could not be read.');
    return structuredClone(h.agents.get(id) ?? null);
  },
  renameDurable: vi.fn(), updateDurable: vi.fn(), readAgentIconData: vi.fn(), removeAgentIcon: vi.fn(), getWorktreeStatus: vi.fn(), getDisposeChecks: vi.fn(), getBackupInfo: vi.fn(),
}));
vi.mock('../agent-system', () => ({ resolveOrchestrator: vi.fn(), isAgentRunning: (id: string) => h.running.has(id), getRunningAgentIds: vi.fn(), checkAvailability: vi.fn(), listSessions: vi.fn() }));
vi.mock('../annex-client', () => ({ postToMachine: h.post, requestAppSettings: vi.fn(), probeService: vi.fn(), requestPtyBuffer: vi.fn(), requestPtyBufferSnapshot: vi.fn(), requestShellBusy: vi.fn(), requestAgentSettings: vi.fn(), requestAgentDetails: vi.fn(), requestAgentChanges: vi.fn(), requestControllerChatPage: vi.fn(), requestControllerChatSessions: vi.fn(), requestRuntimeInfo: vi.fn(), sendChatCommand: vi.fn(), setSatelliteHost: vi.fn(), requestFileOperation: vi.fn(), requestFileTree: vi.fn(), requestFileRead: vi.fn(), requestOperationReceipt: vi.fn(), requestSessionResume: vi.fn(), requestSessionList: vi.fn(), requestSessionTranscript: vi.fn(), requestSessionSummary: vi.fn(), requestCreateDurable: vi.fn(), requestWorktreeStatus: vi.fn(), requestAgentDisposeChecks: vi.fn(), requestAgentHelperAccess: vi.fn(), requestAgentGrants: vi.fn(), requestAgentGrantTools: vi.fn(), requestAgentBackupInfo: vi.fn(), requestRemoveDisposed: vi.fn(), requestRemoveDisposedMany: vi.fn(), requestSetAgentGrant: vi.fn(), requestResetAgentGrants: vi.fn(), requestUndoAgentGrantChange: vi.fn(), requestRestoreFromBackup: vi.fn(), requestAppLoggingSettings: vi.fn(), requestSaveAppLoggingSettings: vi.fn(), requestAppLoggingNamespaces: vi.fn(), requestAppTheme: vi.fn(), requestAppOrchestratorSettings: vi.fn(), requestAppHeadlessSettings: vi.fn(), requestAppOrchestrationSettings: vi.fn(), requestAppSessionSettings: vi.fn(), requestAppExperimentalSettings: vi.fn(), requestAppUpdateStatus: vi.fn(), requestSaveAppTheme: vi.fn(), requestSaveAppOrchestratorSettings: vi.fn(), requestSetAppOrchestratorHookServer: vi.fn(), requestSaveAppHeadlessSettings: vi.fn(), requestAppDefaultAccess: vi.fn(), requestSetAppDefaultAccess: vi.fn(), requestSaveAppOrchestrationSettings: vi.fn(), requestSaveAppSessionSettings: vi.fn(), requestAppFeedbackStatus: vi.fn(), requestConnectAppFeedback: vi.fn(), requestDisconnectAppFeedback: vi.fn(), requestReleaseHeldAppFeedback: vi.fn(), requestClearHeldAppFeedback: vi.fn(), requestAppTelemetryStatus: vi.fn(), requestAppTelemetryClearAzure: vi.fn(), requestAppTelemetryClearOtlp: vi.fn(), requestAppTelemetryBackfillOffer: vi.fn(), requestAppTelemetryBackfillStatus: vi.fn(), requestAppTelemetryBackfillStart: vi.fn(), requestAppTelemetryBackfillCancel: vi.fn(), requestAppTelemetryBackfillDismiss: vi.fn(), requestAnnexSettings: vi.fn(), requestAnnexNetworkMembers: vi.fn(), requestRenameAnnexDevice: vi.fn(), requestCreateManagedPart: vi.fn(), requestUpdateManagedPart: vi.fn(), requestDeleteManagedPart: vi.fn(), requestRestoreManagedPartRevision: vi.fn(), requestDeleteManagedTemplate: vi.fn(), requestCreateTemplateFromAgent: vi.fn(), requestCreateManagedAgent: vi.fn(), requestConvertAgentToManaged: vi.fn(), requestUnmanageAgent: vi.fn(), requestApplyManagedSettings: vi.fn(), requestSetClubhouseFeatures: vi.fn(), requestRemovePersonaCopies: vi.fn(), requestReviewProjectPart: vi.fn(), requestAddProjectPart: vi.fn(), requestUpdateProjectPart: vi.fn(), requestKeepProjectPart: vi.fn(), requestReviewProjectTemplate: vi.fn(), requestAddProjectTemplate: vi.fn(), requestUpdateProjectTemplate: vi.fn(), requestKeepProjectTemplate: vi.fn(), requestProjectClubhouseFiles: vi.fn(), requestProjectWriteMcpCatalog: vi.fn(), requestProjectWriteDefaultMcps: vi.fn(), requestProjectLinksApply: vi.fn(), requestProjectImportRetireReview: vi.fn(), requestGroupProjectGet: vi.fn(), requestGroupProjectUpdate: vi.fn(), requestBulletinDigest: vi.fn(), requestBulletinTopicMessages: vi.fn(), requestBulletinAllMessages: vi.fn(), requestBulletinPostMessage: vi.fn(), requestShoulderTap: vi.fn(), requestDeleteMessage: vi.fn(), requestDeleteTopic: vi.fn(), requestSetTopicProtection: vi.fn(), requestInjectMessage: vi.fn(), requestGroupProjectSetPolling: vi.fn() }));
vi.mock('./agents', () => ({}));
vi.mock('./auto-migrate', () => ({}));
vi.mock('./delivery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./delivery')>();
  // Made here, so a mock reset between tests returns it to the real resolve.
  h.resolve = vi.fn(actual.resolveManagedSetup);
  return { ...actual, resolveManagedSetup: h.resolve };
});

import { IPC } from '../../../shared/ipc-channels';
import { createMockHostEvent, installTestHostEntryUrl } from '../../ipc/__test-utils__/mock-host-event';
import { registerManagedAgentsHandlers } from '../../ipc/managed-agents-handlers';
import { createAssetCatalogStore } from '../asset-catalog/store';
import { _resetSettingsAuditForTesting, withSettingsSurface } from '../settings-audit';
import { setGrantedSkills, setupFingerprint } from './delivery';
import { delivered, failedDeliveries, forgetDelivery, mcpProblems } from './delivery-records';
import { _setManagedAgentsForTesting, statusFor } from './index';
import { createManagedAgentsService, type ManagedAgentsService } from './service';
import { createManagedStateStore } from './state-store';

let seed: string;
let root: string;
let svc: ManagedAgentsService;
let granted: string[];
let stopGrants: () => void;
let rules: { id: string; revision: number };
let notes: { id: string; revision: number };

const user = <T>(fn: () => Promise<T>): Promise<T> => withSettingsSurface('ui', undefined, fn);
const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(createMockHostEvent(), ...args);
const target = (agentId: string) => ({ projectPath: '/p', agentId });

function newService(): ManagedAgentsService {
  return createManagedAgentsService({
    catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }),
    state: createManagedStateStore(path.join(root, 'managed')),
    listProjects: async () => [{ id: 'p', path: '/p', name: 'p' }],
    listAgents: async () => [...h.agents.values()],
    getAgent: async (_p, id) => structuredClone(h.agents.get(id) ?? null),
    setManagedSetup: async (_p, id, setup) => { h.agents.get(id)!.managed = setup ?? undefined; },
    isRunning: (id) => h.running.has(id),
  });
}

function add(id: string, setup: Partial<ManagedAgentSetup> | null, over: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  const agent: DurableAgentConfig = {
    id, name: id, color: 'indigo', createdAt: '', model: 'opus', worktreePath: path.join(root, 'wt', id),
    ...(setup && { managed: { version: 1, blocks: [], skills: [], mcps: [], ...setup } }),
    ...over,
  };
  h.agents.set(id, agent);
  return agent;
}

/** What a start would record for the agent's setup as it is now. */
async function start(id: string): Promise<void> {
  const { resolveManagedSetup } = await vi.importActual<typeof import('./delivery')>('./delivery');
  const agent = h.agents.get(id)!;
  h.running.add(id);
  delivered.set(id, { ...setupFingerprint(agent, await resolveManagedSetup(svc, agent.managed!, agent)), deliveredAt: '2026-12-10T00:00:00Z' });
}

async function batch(...ids: string[]): Promise<Array<ManagedResult<ManagedAgentStatus>>> {
  const answer = await call(IPC.MANAGED.STATUS_BATCH, ids.map(target)) as ManagedResult<Array<ManagedResult<ManagedAgentStatus>>>;
  if (answer.ok !== true) throw new Error(answer.message);
  return answer.value;
}

async function statusOf(id: string): Promise<ManagedAgentStatus> {
  const [answer] = await batch(id);
  if (answer.ok !== true) throw new Error(answer.message);
  return answer.value;
}

beforeAll(async () => { seed = await buildBuiltinsSeed('managed-status'); }, BUILTINS_SEED_BUDGET_MS);
afterAll(() => { removeBuiltinsSeed(seed); });

beforeEach(async () => {
  installTestHostEntryUrl();
  h.agents.clear();
  h.running.clear();
  h.handlers.clear();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-status-'));
  _resetSettingsAuditForTesting(false);
  copyBuiltinsSeed(seed, root);
  granted = [];
  stopGrants = setGrantedSkills(() => granted);
  svc = newService();
  _setManagedAgentsForTesting(svc);
  registerManagedAgentsHandlers();
  rules = await user(() => svc.createPart({ name: 'Rules', content: { kind: 'block', content: 'Work carefully.' } }));
  notes = await user(() => svc.createPart({ name: 'Notes', content: { kind: 'block', content: 'Take notes.' } }));
  h.resolve.mockClear();
});

afterEach(() => {
  stopGrants();
  for (const id of h.agents.keys()) forgetDelivery(id);
  _setManagedAgentsForTesting(null);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('one batched call', () => {
  it('answers N agents with one read of the library index, and reads no part again while nothing changed', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `agent-${i}`);
    for (const id of ids) add(id, { blocks: [rules.id] });
    const index = vi.spyOn(svc, 'liveEntries');
    const part = vi.spyOn(svc, 'headContent');
    expect(await batch(...ids)).toHaveLength(12);
    expect(index).toHaveBeenCalledTimes(1);
    // Twelve agents on the same setup resolve it once.
    expect(h.resolve).toHaveBeenCalledTimes(1);
    h.resolve.mockClear();
    part.mockClear();
    index.mockClear();
    await batch(...ids);
    expect(index).toHaveBeenCalledTimes(1);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(part).not.toHaveBeenCalled();
  });

  it('does not resolve an unchanged agent on its second single read', async () => {
    add('a', { blocks: [rules.id] });
    const first = await statusFor('/p', 'a');
    expect(await statusFor('/p', 'a')).toEqual(first);
    expect(h.resolve).toHaveBeenCalledTimes(1);
  });

  it('answers each of a varied set of agents exactly as a call per agent does, cold and warm', async () => {
    granted = [PREPARE_HANDOFF_SKILL_ID];
    add('sleeping', { blocks: [rules.id] });
    add('current', { blocks: [rules.id] });
    add('edited', { blocks: [rules.id, notes.id] });
    add('settings', { blocks: [rules.id] });
    add('failed', { blocks: [rules.id] });
    add('mcp', { blocks: [notes.id] });
    add('missing', { blocks: ['asset-gone', rules.id] });
    add('plain', null);
    add('unswitched', null, { managedMigrationFailure: { message: 'The folder is read only.', at: '' } as never });
    for (const id of ['current', 'edited', 'settings', 'failed', 'mcp']) await start(id);
    notes = await user(() => svc.updatePart({ id: notes.id, expectedRevision: notes.revision, content: { kind: 'block', content: 'Take better notes.' } }));
    h.agents.get('settings')!.effort = 'high';
    failedDeliveries.set('failed', 'disk full');
    mcpProblems.set('mcp', [{ server: 'jira', missingEnv: ['JIRA_URL'] }]);
    const ids = ['sleeping', 'current', 'edited', 'settings', 'failed', 'mcp', 'missing', 'plain', 'unswitched', 'no-such-agent', 'unreadable'];

    // The reference: one call per agent, each on a service that has remembered nothing.
    const alone: unknown[] = [];
    for (const id of ids) {
      _setManagedAgentsForTesting(newService());
      alone.push(await call(IPC.MANAGED.STATUS, '/p', id));
    }
    _setManagedAgentsForTesting(svc);
    const cold = await batch(...ids);
    const warm = await batch(...ids);
    expect(JSON.stringify(cold)).toBe(JSON.stringify(alone));
    expect(JSON.stringify(warm)).toBe(JSON.stringify(alone));

    const value = (id: string) => (cold[ids.indexOf(id)] as { value: ManagedAgentStatus }).value;
    expect(value('current')).toMatchObject({ waiting: false, changes: [] });
    expect(value('edited')).toMatchObject({ waiting: true, changes: ['Notes was edited'] });
    expect(value('settings')).toMatchObject({ waiting: true, changes: ['The effort changed'] });
    expect(value('failed').deliveryFailed).toBe('disk full');
    expect(value('mcp').mcpProblems).toEqual([{ server: 'jira', missingEnv: ['JIRA_URL'] }]);
    expect(value('current').builtinSkills).toEqual([{ id: PREPARE_HANDOFF_SKILL_ID, name: 'Prepare handoff' }]);
  });

  it('lets one agent fail without failing the others, and does not remember the failure', async () => {
    add('good', { blocks: [rules.id] });
    add('bad', { blocks: [notes.id] });
    h.resolve.mockImplementationOnce(async () => { throw new Error('That revision could not be read.'); });
    const [bad, good, unreadable] = await batch('bad', 'good', 'unreadable');
    expect(bad).toEqual({ ok: false, code: 'failed', message: 'That revision could not be read.' });
    expect(good).toMatchObject({ ok: true, value: { managed: true } });
    expect(unreadable).toEqual({ ok: false, code: 'failed', message: 'Saved settings could not be read.' });
    expect(await statusOf('bad')).toMatchObject({ managed: true });
  });
});

describe('agents on paired computers (#5545)', () => {
  const BATCH = '/api/v1/agents/managed-status-batch';
  const plain = (name: string) => ({ ok: true, value: { managed: false, running: false, waiting: false, changes: [name], cliChanged: false } });
  const answerAll = (host: string, body: { agentIds: string[] }) => ({ status: 200, body: { ok: true, results: body.agentIds.map((id) => plain(`${host}/${id}`)) } });

  it('sends one request per computer and answers in the order asked', async () => {
    add('here', { blocks: [rules.id] });
    add('there', { blocks: [rules.id] });
    const index = vi.spyOn(svc, 'liveEntries');
    h.post.mockImplementation(async (host: string, _route: string, body: { agentIds: string[] }) => answerAll(host, body));
    const answers = await batch('remote||A||1', 'here', 'remote||B||1', 'remote||A||2', 'there', 'remote||B||2', 'remote||A||3');
    expect(h.post).toHaveBeenCalledTimes(2);
    expect(h.post).toHaveBeenCalledWith('A', BATCH, { agentIds: ['1', '2', '3'] });
    expect(h.post).toHaveBeenCalledWith('B', BATCH, { agentIds: ['1', '2'] });
    expect(index).toHaveBeenCalledTimes(1);
    const local = { ok: true, value: { managed: true } };
    expect(answers).toMatchObject([plain('A/1'), local, plain('B/1'), plain('A/2'), local, plain('B/2'), plain('A/3')]);
  });

  it('fails only the rows of an unreachable computer, a malformed id and an agent that failed', async () => {
    add('here', { blocks: [rules.id] });
    h.post.mockImplementation(async (host: string, _route: string, body: { agentIds: string[] }) => {
      if (host === 'A') throw new Error('A is offline');
      return { status: 200, body: { ok: true, results: body.agentIds.map((id) => (id === 'gone' ? { ok: false, code: 'failed', message: 'Agent no longer exists.' } : plain(id))) } };
    });
    const offline = { ok: false, code: 'failed', message: 'A is offline' };
    expect(await batch('remote||A||1', 'remote||B||gone', 'remote||A', 'here', 'unreadable', 'remote||A||2', 'remote||B||2')).toMatchObject([
      offline,
      { ok: false, code: 'failed', message: 'Agent no longer exists.' },
      { ok: false, code: 'failed', message: 'Invalid remote agent address' },
      { ok: true, value: { managed: true } },
      { ok: false, code: 'failed', message: 'Saved settings could not be read.' },
      offline,
      plain('2'),
    ]);
    expect(h.post).toHaveBeenCalledTimes(2);
  });

  it('still shows each agent of a computer that does not serve the batch', async () => {
    h.post.mockImplementation(async (host: string, route: string, body: { agentIds: string[] }) => {
      if (host === 'new') return answerAll(host, body);
      return route === BATCH ? { status: 404, body: { error: 'not_found' } } : { status: 200, body: plain(route) };
    });
    expect(await batch('remote||old||1', 'remote||new||1', 'remote||old||2', 'remote||new||2')).toEqual([
      plain('/api/v1/agents/1/managed'), plain('new/1'), plain('/api/v1/agents/2/managed'), plain('new/2'),
    ]);
  });
});

describe('a change shows on the next read', () => {
  const waiting = (...changes: string[]) => ({ waiting: true, changes });

  beforeEach(async () => {
    add('a', { blocks: [rules.id] });
    await start('a');
    expect(await statusOf('a')).toMatchObject({ waiting: false, changes: [] });
  });

  it('a part edit', async () => {
    await user(() => svc.updatePart({ id: rules.id, expectedRevision: rules.revision, content: { kind: 'block', content: 'Changed.' } }));
    expect(await statusOf('a')).toMatchObject(waiting('Rules was edited'));
  });

  it('a part rename, which keeps its revision', async () => {
    await user(() => svc.updatePart({ id: rules.id, expectedRevision: rules.revision, expectedName: 'Rules', name: 'House rules' }));
    expect(await statusOf('a')).toMatchObject(waiting('Its settings changed'));
  });

  it('a part deletion', async () => {
    await user(() => svc.deletePart({ id: rules.id, expectedRevision: rules.revision, mode: 'remove' }));
    expect(await statusOf('a')).toMatchObject(waiting('Rules was removed'));
  });

  it('a change to the agent\'s own setup', async () => {
    await user(() => svc.saveSetup('/p', 'a', { blocks: [rules.id, notes.id], skills: [], mcps: [] }));
    expect(await statusOf('a')).toMatchObject(waiting('Notes was added'));
  });

  it('a template change pushed to the agent', async () => {
    const template = await user(() => svc.saveTemplate({ name: 'T', description: '', setup: { blocks: [rules.id], skills: [], mcps: [] }, settings: {} }));
    h.agents.get('a')!.managed!.templateId = template.id;
    expect(await statusOf('a')).toMatchObject({ waiting: false });
    const pushed = await user(() => svc.pushTemplate(template.id, { setup: { blocks: [rules.id, notes.id], skills: [], mcps: [] }, settings: {} }, [target('a')]));
    expect(pushed.map((p) => p.failed)).toEqual([undefined]);
    expect(await statusOf('a')).toMatchObject(waiting('Notes was added'));
  });

  it('a grant that adds a built-in skill', async () => {
    granted = [PREPARE_HANDOFF_SKILL_ID];
    expect(await statusOf('a')).toMatchObject({ ...waiting('Prepare handoff was added'), builtinSkills: [{ id: PREPARE_HANDOFF_SKILL_ID }] });
    granted = [];
    expect(await statusOf('a')).toMatchObject({ waiting: false, builtinSkills: [] });
  });

  it('a restart onto the new setup', async () => {
    await user(() => svc.updatePart({ id: rules.id, expectedRevision: rules.revision, content: { kind: 'block', content: 'Changed.' } }));
    expect(await statusOf('a')).toMatchObject({ waiting: true });
    await start('a');
    expect(await statusOf('a')).toMatchObject({ waiting: false, changes: [] });
  });

  it('a part renamed while its status was being read is not remembered under the old name', async () => {
    const rename = (from: string, to: string) => user(() => svc.updatePart({ id: rules.id, expectedRevision: rules.revision, expectedName: from, name: to }));
    const actual = await vi.importActual<typeof import('./delivery')>('./delivery');
    // A new setup, so this read resolves; the rename lands after the index was read and before the part is.
    h.agents.get('a')!.managed!.blocks = [rules.id, notes.id];
    await start('a');
    h.resolve.mockImplementationOnce(async (...args: Parameters<typeof actual.resolveManagedSetup>) => {
      await rename('Rules', 'House rules');
      return actual.resolveManagedSetup(...args);
    });
    await statusOf('a');
    await rename('House rules', 'Rules');
    expect(await statusOf('a')).toMatchObject({ waiting: false, changes: [] });
  });
});
