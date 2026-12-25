vi.mock('../services/project-links-network', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/project-links-network')>(),
  startProjectLinksNetwork: vi.fn(() => vi.fn()),
}));
vi.mock('../services/linked-project-state-network', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/linked-project-state-network')>(),
  startLinkedProjectStateNetwork: vi.fn(() => vi.fn()),
}));
vi.mock('../services/dispatcher-federation-network', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/dispatcher-federation-network')>(),
  startFederationControllerNetwork: vi.fn(() => () => {}),
}));
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { sendGrantEvent, dispatcherIdentity } = vi.hoisted(() => ({ sendGrantEvent: vi.fn(), dispatcherIdentity: { name: 'Dispatcher' } }));
vi.mock('./window-handlers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./window-handlers')>(),
  findMainWindow: () => ({ webContents: { send: sendGrantEvent } }),
}));

vi.mock('electron', async (importOriginal) => ({
  ...await importOriginal<typeof import('electron')>(),
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: { getPath: () => '/tmp/clubhouse-test' },
  BrowserWindow: {
    getAllWindows: () => [],
    fromWebContents: vi.fn(),
  },
}));

vi.mock('../services/orchestration-policy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/orchestration-policy')>(),
  watchMcpCallers: vi.fn(() => () => undefined),
}));

vi.mock('../services/clubhouse-mcp', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/clubhouse-mcp')>(),
  bindingManager: {
    bind: vi.fn(),
    unbind: vi.fn(),
    setInstructions: vi.fn(),
    restoreInstructions: vi.fn(),
    setDisabledTools: vi.fn(),
    getAllBindings: vi.fn(() => []),
    getBindingsForAgent: vi.fn(() => []),
    onChange: vi.fn(),
  },
  bridgeServer: { start: vi.fn(async () => 0), stop: vi.fn(), getAgentConnection: vi.fn(() => null) },
}));

vi.mock('../services/connection-guidance', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/connection-guidance')>(),
  startConnectionGuidance: vi.fn(),
  getConnectionGuidance: vi.fn(async () => ({ instructions: {} })),
  saveConnectionGuidance: vi.fn(async () => ({ instructions: {} })),
  previewConnectionGuidance: vi.fn(() => ({})),
  getConnectionGuidanceCatalog: vi.fn(() => ({ state: 'available', tools: [] })),
}));

vi.mock('../services/dispatcher-federation-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/dispatcher-federation-runtime')>(),
  startFederatedRequests: vi.fn(() => () => {}), receiveFederatedRequest: vi.fn(), countFederatedDuplicate: vi.fn(),
}));
vi.mock('../services/clubhouse-mcp/tools/federated-request-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/clubhouse-mcp/tools/federated-request-tools')>(),
  registerFederatedRequestTools: vi.fn(),
}));

vi.mock('../services/clubhouse-mcp/tools/agent-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/clubhouse-mcp/tools/agent-tools')>(),
  registerAgentTools: vi.fn(),
}));

vi.mock('../services/clubhouse-mcp/tools/browser-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/clubhouse-mcp/tools/browser-tools')>(),
  registerBrowserTools: vi.fn(),
  registerWebview: vi.fn(),
  unregisterWebview: vi.fn(),
}));

vi.mock('../services/clubhouse-mcp/tools/group-project-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/clubhouse-mcp/tools/group-project-tools')>(),
  registerGroupProjectTools: vi.fn(),
}));

vi.mock('../services/clubhouse-mcp/tools/connection-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/clubhouse-mcp/tools/connection-tools')>(),
  registerConnectionTools: vi.fn(),
}));

vi.mock('../services/connection-grants', async (importOriginal) => {
  const { bindingManager } = await import('../services/clubhouse-mcp');
  return {
    ...await importOriginal<typeof import('../services/connection-grants')>(),
    applyConnectionTools: vi.fn(async (agentId: string, targetId: string, tools: string[]) => { bindingManager.setDisabledTools(agentId, targetId, tools); }),
    startConnectionGrants: vi.fn(),
    makeTwoWay: vi.fn(async () => {}),
    migrateAutomaticConnectionTools: vi.fn(async () => 'done'),
  };
});
vi.mock('../services/connection-grants-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/connection-grants-store')>(),
  listConnectionDirections: vi.fn(() => []),
}));
vi.mock('../services/handoff-host', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/handoff-host')>(),
  startHandoffs: vi.fn(),
}));
vi.mock('../services/annex-actions-read', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/annex-actions-read')>(),
  readActionsForRemoteCaller: vi.fn(),
}));
vi.mock('../services/annex-agent-calls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/annex-agent-calls')>()),
  startAgentCalls: vi.fn(() => () => {}),
}));
vi.mock('../services/dispatcher/dispatcher-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/dispatcher/dispatcher-service')>(),
  dispatcherDisplayName: (role: 'chat' | 'work' = 'chat') => dispatcherRoleDisplayName(role, dispatcherIdentity.name),
  isDispatcherAgentId: (id: string) => id === 'dispatcher-work',
  isDispatcherChatAgentId: (id: string) => id === 'dispatcher-chat',
}));
vi.mock('../services/log-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/log-service')>(),
  appLog: vi.fn(),
}));

vi.mock('../util/ipc-broadcast', async (importOriginal) => ({
  ...await importOriginal<typeof import('../util/ipc-broadcast')>(), onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));

vi.mock('../services/agent-registry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/agent-registry')>(),
  agentRegistry: { get: vi.fn() },
}));

vi.mock('../services/dispatcher-connections', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/dispatcher-connections')>(),
  dispatcherConnectionSource: { id: 'dispatcher-connections', collect: vi.fn(async () => []) },
  isRemovalUnsaved: vi.fn(async () => false),
  listDispatcherLinksForUser: vi.fn(async () => [{ agentId: 'a', targetId: 'b', agentName: 'a', targetName: 'b', status: 'suspended', reason: 'dispatcher_off' }]),
  watchDispatcherConnections: vi.fn(() => () => {}),
}));

vi.mock('../services/clubhouse-mcp/tools/dispatcher-control-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/clubhouse-mcp/tools/dispatcher-control-tools')>(),
  registerDispatcherControlTools: vi.fn(),
}));

vi.mock('../services/clubhouse-mcp/tools/managed-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/clubhouse-mcp/tools/managed-tools')>(),
  registerManagedTools: vi.fn(),
}));

vi.mock('../services/connection-card', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/connection-card')>(),
  CARD_CONNECTION_SOURCE_ID: 'connections-card', startCardConnections: vi.fn(() => () => {}), listConnectionPickerTargets: vi.fn(), addCardConnection: vi.fn(), removeCardConnection: vi.fn(),
}));

vi.mock('../services/persisted-bindings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/persisted-bindings')>(),
  registerPersistedBindingSource: vi.fn(),
  rebuildPersistedBindings: vi.fn(async () => ({ sources: [] })),
  markBindingRemovedByUser: vi.fn(),
  clearBindingRemovedByUser: vi.fn(),
  keepHeldBinding: vi.fn(() => false),
  listSoleOwnedPairs: vi.fn(() => [{ agentId: 'h1', targetId: 'h2' }]),
}));

vi.mock('../services/canvas-wire-source', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/canvas-wire-source')>(),
  canvasWireBindingSource: { id: 'canvas-wires', collect: vi.fn(async () => []) },
}));

vi.mock('../services/helper-wire-source', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/helper-wire-source')>(),
  helperWireBindingSource: { id: 'helper-wires', prune: true, collect: vi.fn(async () => []) },
  watchHelperWires: vi.fn(() => () => undefined),
}));

vi.mock('../services/orchestrator-connections', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/orchestrator-connections')>(),
  ORCHESTRATOR_CONNECTION_SOURCE_ID: 'orchestrator-connections',
  orchestratorConnectionSource: { id: 'orchestrator-connections', prune: true, collect: vi.fn(async () => []) },
  watchOrchestratorConnections: vi.fn(() => () => undefined),
}));

vi.mock('../services/dispatcher-wire-source', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/dispatcher-wire-source')>(),
  dispatcherWireBindingSource: { id: 'dispatcher-wires', prune: true, collect: vi.fn(async () => []) },
  watchDispatcherWires: vi.fn(() => () => undefined),
}));

vi.mock('../services/group-project-network', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/group-project-network')>(),
  startGroupProjectNetwork: vi.fn(() => () => undefined),
}));

const scopeGate = vi.hoisted(() => ({ admit: true, calls: [] as Array<[string, string, { restore?: boolean } | undefined]> }));
vi.mock('../services/group-project-host', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/group-project-host')>(),
  groupProjectHost: {
    admits: vi.fn(async (gpId: string, agentId: string, options?: { restore?: boolean }) => {
      scopeGate.calls.push([gpId, agentId, options]);
      return scopeGate.admit;
    }),
    recordScopedWireMembers: vi.fn(async () => 0),
    setNetworkLink: vi.fn(),
    onChange: vi.fn(() => () => {}),
    forgetHostSupport: vi.fn(),
    flushOutbox: vi.fn(async () => {}),
    pendingViewPurges: vi.fn(async () => []),
    excludeOutOfScope: vi.fn(async () => undefined),
    setRemoteWriteGate: vi.fn(),
    get: vi.fn(async () => null),
    update: vi.fn(async () => null),
  },
}));

const membership = vi.hoisted(() => ({
  managed: new Set<string>(),
  members: new Set<string>(),
}));
vi.mock('../services/group-project-delivery', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/group-project-delivery')>(),
  watchGroupProjectDelivery: vi.fn(() => () => undefined),
}));
vi.mock('../services/group-project-roles', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/group-project-roles')>(),
  watchGroupProjectRoles: vi.fn(() => () => undefined),
}));
vi.mock('../services/group-project-membership', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/group-project-membership')>(),
  membershipBindingSource: { id: 'group-project-membership', prune: true, collect: vi.fn(async () => []) },
  watchGroupProjectMembership: vi.fn(() => () => undefined),
  isMembershipManaged: vi.fn(async (id: string) => membership.managed.has(id)),
  addMember: vi.fn(async () => undefined),
  managedGroupProjectIds: vi.fn(async () => membership.managed),
  excludeMember: vi.fn(async () => undefined),
}));

import { app, ipcMain, BrowserWindow } from 'electron';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTestTempDir } from '../../../test/temp-dir';
import { IPC } from '../../shared/ipc-channels';
import { dispatcherRoleDisplayName } from '../../shared/dispatcher-name';
import { captureControllerPublication, receiveDirections, startAgentCalls, syncDirectionsWith } from '../services/annex-agent-calls';
import * as annexIdentity from '../services/annex-identity';
import * as annexPeers from '../services/annex-peers';
import { encodeSavedPairings, freshSavedPairing, savedPairingIncarnation } from '../services/annex-pairing-incarnation';
import { capturePairing } from '../services/pairing-bindings';
import * as annexMembership from '../services/annex-network-membership';
import * as annexSettings from '../services/annex-settings';
import { createAnnexDeliveryStore } from '../services/annex-delivery-store';
import { federationBindingSource, learnFederationController, remoteFederationController, type FederationController } from '../services/dispatcher-federation';
import {
  FEDERATION_CONTROLLER_REPLICA as controllerReplica, federationControllerCapabilities,
  receiveFederationController, startFederationControllerNetwork,
} from '../services/dispatcher-federation-network';
import {
  CONNECTION_DIRECTIONS_PAUSED, CONNECTION_DIRECTIONS_REPLICA as directionReplica, connectionDirectionsCapabilities,
} from '../services/connection-directions-network';
import { resetAllSettingsStoresForTests } from '../services/settings-store';
import type { AnnexPeer } from '../../shared/types';
import { readActionsForRemoteCaller } from '../services/annex-actions-read';
import * as annexClient from '../services/annex-client';
import * as annexControl from '../services/annex-control';
import { runAgentToolForRemoteCaller } from '../services/clubhouse-mcp/tool-registry';
import { authorizeQueuedAnnexCall, readProjectsForRemoteCaller, reportAnnexDeliveryFailure } from '../services/annex-agent-call-host';
import * as projectStore from '../services/project-store';
import * as settingsAudit from '../services/settings-audit';
import * as agentConfig from '../services/agent-config';
import * as dispatcherService from '../services/dispatcher/dispatcher-service';
import * as callerGate from '../services/clubhouse-mcp/mcp-call-gate';
import { MCP_UNBIND_CANVAS_CLEANUP } from '../../shared/mcp-unbind';
import type { McpBinding } from '../services/clubhouse-mcp/types';
import { bindingManager, bridgeServer } from '../services/clubhouse-mcp';
import { agentRegistry } from '../services/agent-registry';
import { registerWebview, unregisterWebview } from '../services/clubhouse-mcp/tools/browser-tools';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import {
  registerPersistedBindingSource,
  rebuildPersistedBindings,
  markBindingRemovedByUser,
  clearBindingRemovedByUser,
  keepHeldBinding,
  listSoleOwnedPairs,
} from '../services/persisted-bindings';
import { canvasWireBindingSource } from '../services/canvas-wire-source';
import { helperWireBindingSource, watchHelperWires } from '../services/helper-wire-source';
import { orchestratorConnectionSource, watchOrchestratorConnections } from '../services/orchestrator-connections';
import { dispatcherConnectionSource, isRemovalUnsaved } from '../services/dispatcher-connections';
import { dispatcherWireBindingSource, watchDispatcherWires } from '../services/dispatcher-wire-source';
import { addMember, excludeMember, membershipBindingSource } from '../services/group-project-membership';
import { MCP_BIND_RESTORE } from '../../shared/mcp-unbind';
import { groupProjectHost } from '../services/group-project-host';
import { startGroupProjectNetwork } from '../services/group-project-network';
import { startProjectLinksNetwork } from '../services/project-links-network';
import { startLinkedProjectStateNetwork } from '../services/linked-project-state-network';
import { registerConnectionTools } from '../services/clubhouse-mcp/tools/connection-tools';
import { applyConnectionTools, migrateAutomaticConnectionTools } from '../services/connection-grants';
import { getConnectionGuidance, getConnectionGuidanceCatalog, previewConnectionGuidance, saveConnectionGuidance } from '../services/connection-guidance';
import { _resetGrantRequestsForTesting, dropGrantRequestsFor, recordGrantRequest } from '../services/grant-requests';
import {
  registerMcpBindingHandlers,
  startMcpBridge,
  restorePersistedBindings,
  _resetHandlersForTesting, ensureMcpBridgeStarted } from './mcp-binding-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { createMockHostEvent, installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';

type HandlerFn = (...args: unknown[]) => unknown;
const handlers = new Map<string, HandlerFn>();

const mockGet = vi.mocked(agentRegistry.get);
const mockFromWebContents = vi.mocked(BrowserWindow.fromWebContents);

const fakeEvent = createMockHostEvent();

beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  dispatcherIdentity.name = 'Dispatcher';
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
    handlers.set(channel, wrapTestHostHandler(handler) as HandlerFn);
  });
  _resetHandlersForTesting();
  _resetGrantRequestsForTesting();
  registerMcpBindingHandlers();
  mockGet.mockReset();
  mockFromWebContents.mockReset();
  // Default: sender is a valid app window
  mockFromWebContents.mockReturnValue({ isDestroyed: () => false } as BrowserWindow);
  vi.mocked(bindingManager.bind).mockClear();
  vi.mocked(bindingManager.unbind).mockClear();
  vi.mocked(bindingManager.setInstructions).mockClear();
  vi.mocked(bindingManager.restoreInstructions).mockImplementation((agentId, targetId, instructions) => {
    bindingManager.setInstructions(agentId, targetId, instructions);
  });
  vi.mocked(bindingManager.setDisabledTools).mockClear();
  vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([]);
});

function getHandler(channel: string): HandlerFn {
  const h = handlers.get(channel);
  if (!h) throw new Error(`No handler for ${channel}. Registered: ${Array.from(handlers.keys()).join(', ')}`);
  return h;
}

// ── Registration ──────────────────────────────────────────────────────

describe('mcp-binding-handlers registration', () => {
  it('looks up an approval alert name in the requesting project and preserves its routing identity', async () => {
    const lookup = vi.spyOn(agentConfig, 'getDurableConfig').mockResolvedValue({ id: 'durable_alert', name: 'Renamed builder' } as Awaited<ReturnType<typeof agentConfig.getDurableConfig>>);
    try {
      const result = recordGrantRequest('display-name-alert', {
        kind: 'call', agentId: 'durable_alert', agentName: 'durable_alert', projectPath: '/synthetic/dispatcher',
        actions: ['browser.act'], where: 'browser', toolName: 'browser.evaluate',
      });
      if (!result.ok) throw new Error('Request not recorded');
      await vi.waitFor(() => expect(broadcastToAllWindows).toHaveBeenCalledWith(
        IPC.APP.AGENT_ATTENTION, 'durable_alert', expect.objectContaining({
          requestId: result.request.requestId, title: 'Renamed builder needs you',
        }),
      ));
      expect(lookup).toHaveBeenCalledWith('/synthetic/dispatcher', 'durable_alert');
      expect(result.request.agentId).toBe('durable_alert');
    } finally { lookup.mockRestore(); }
  });

  it('labels another computer\'s approval alert with this computer\'s name for it', async () => {
    const alias = vi.spyOn(annexClient, 'machineAlias').mockReturnValue('Studio');
    try {
      const result = recordGrantRequest('remote-caller-alert', {
        kind: 'call', agentId: 'durable_recipient', agentName: 'agent@ab:cd', projectPath: '/synthetic/project',
        actions: ['agent.message'], where: '/synthetic/project', toolName: 'send_message', remoteCaller: { machine: 'ab:cd' },
      });
      if (!result.ok) throw new Error('Request not recorded');
      await vi.waitFor(() => expect(broadcastToAllWindows).toHaveBeenCalledWith(
        IPC.APP.AGENT_ATTENTION, 'durable_recipient', expect.objectContaining({
          requestId: result.request.requestId, title: 'Another computer (Studio) needs you',
        }),
      ));
      expect(alias).toHaveBeenCalledWith('ab:cd');
    } finally { alias.mockRestore(); }
  });

  it.each(['Dispatcher', 'Rosie'])('wires display-only remote sender names for chat named %s without inventing agent availability', async (name) => {
    dispatcherIdentity.name = name;
    vi.spyOn(projectStore, 'peekProjects').mockResolvedValue([{ id: 'p', name: 'Atlas', path: '/atlas' }]);
    vi.spyOn(agentConfig, 'peekDurableConfigs').mockResolvedValue([{ id: 'ordinary', name: 'Builder', color: 'blue', createdAt: 'then' }]);
    await restorePersistedBindings();
    expect(startAgentCalls).toHaveBeenCalledTimes(1);
    const { describeLocalAgent, nameOfLocalSender, runTool, authorizeQueuedCall, onDeliveryFailure, projectReader, groupReceiver, wakeReceiver, actionsReader, transport } = vi.mocked(startAgentCalls).mock.calls[0][0];
    expect(nameOfLocalSender?.('dispatcher-work')).toBe(name);
    expect(nameOfLocalSender?.('dispatcher-chat')).toBe(name);
    expect(projectStore.peekProjects).not.toHaveBeenCalled();
    expect(groupReceiver?.capture).toBeTypeOf('function');
    expect(transport.supportsGroupCalls).toBeTypeOf('function');
    expect(transport.postDirectionReplica).toBeTypeOf('function');
    expect(transport.supportsWakeGrants).toBeTypeOf('function');
    expect(wakeReceiver?.capture).toBeTypeOf('function');
    expect(nameOfLocalSender?.('ordinary')).toBeUndefined();
    expect(nameOfLocalSender?.('unknown')).toBeUndefined();
    expect(nameOfLocalSender?.('dispatcher-work@another-machine')).toBeUndefined();
    expect(await describeLocalAgent('dispatcher-work')).toBeUndefined();
    expect(await describeLocalAgent('dispatcher-chat')).toBeUndefined();
    expect(await describeLocalAgent('ordinary')).toEqual({ name: 'Builder', projectName: 'Atlas' });
    expect(await describeLocalAgent('unknown')).toBeUndefined();
    expect(await describeLocalAgent('dispatcher-work@another-machine')).toBeUndefined();
    expect(runTool).toBe(runAgentToolForRemoteCaller);
    expect(projectReader).toBe(readProjectsForRemoteCaller);
    expect(actionsReader).toBe(readActionsForRemoteCaller);
    const post = vi.spyOn(annexClient, 'postToMachine').mockResolvedValue({ status: 200, body: {} });
    const get = vi.spyOn(annexClient, 'requestAgentProjectCatalog').mockResolvedValue({ status: 200, body: {} });
    const readOptions = { signal: new AbortController().signal, maxResponseBytes: 512 * 1024 };
    const query = { callerId: 'caller', epoch: { sender: 'source', receiver: 'recipient' } };
    await transport.readProjectCatalog!('selected-host', query, readOptions);
    expect(get).toHaveBeenCalledWith('selected-host', query, readOptions); expect(post).not.toHaveBeenCalled();
    const receiptQuery = { callId: 'held-original', callerId: 'caller', targetId: 'recipient', epoch: query.epoch, payloadHash: 'a'.repeat(64) };
    const receiptGet = vi.spyOn(annexClient, 'requestDirectCallReceipt').mockResolvedValue({ callId: receiptQuery.callId, state: 'pending', receiptAt: new Date().toISOString() });
    await transport.readDeliveryReceipt!('selected-host', receiptQuery);
    expect(receiptGet).toHaveBeenCalledWith('selected-host', receiptQuery); expect(post).not.toHaveBeenCalled();
    const durable = vi.spyOn(annexClient, 'supportsDurableDelivery').mockResolvedValue(true);
    expect(await transport.supportsDurableDelivery('selected-host')).toBe(true);
    expect(durable).toHaveBeenCalledExactlyOnceWith('selected-host'); expect(post).not.toHaveBeenCalled();
    durable.mockRestore();
    const agreed = vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((machine, feature) => machine === 'selected-host' && feature === 'replicated-sets-v1');
    for (const { peerAgreedFeature } of [
      vi.mocked(startProjectLinksNetwork).mock.calls[0][0].transport,
      vi.mocked(startLinkedProjectStateNetwork).mock.calls[0][0].transport,
      vi.mocked(startFederationControllerNetwork).mock.calls[0][0].transport,
      vi.mocked(startGroupProjectNetwork).mock.calls[0][0].transport,
    ]) {
      if (!peerAgreedFeature) throw new Error('The feature lookup is not wired');
      expect(peerAgreedFeature('selected-host', 'replicated-sets-v1')).toBe(true);
      expect(peerAgreedFeature('selected-host', 'group-remote-create-v1')).toBe(false);
      expect(peerAgreedFeature('other-host', 'replicated-sets-v1')).toBe(false);
    }
    agreed.mockRestore();
    await transport.post('selected-host', '/api/v1/network/agent-call', { tool: 'get_status' });
    expect(post.mock.calls[0]).toEqual(['selected-host', '/api/v1/network/agent-call', { tool: 'get_status' }]);
    expect(authorizeQueuedCall).toBe(authorizeQueuedAnnexCall);
    // A failed delivery that isn't a follower's news (#3352) is reported as before.
    const notice = { callId: 'not-news', callerId: 'ordinary', targetId: 'x@m', tool: 'send_message', state: 'refused' as const, queuedAt: '', updatedAt: '', attempts: 1 };
    expect(await onDeliveryFailure?.(notice)).toBe(await reportAnnexDeliveryFailure(notice));
    expect(bindingManager.bind).not.toHaveBeenCalled();
    expect(bindingManager.setDisabledTools).not.toHaveBeenCalled();
  });

  it('describes available Dispatchers and running quick agents for network links', async () => {
    vi.spyOn(dispatcherService, 'getDispatcherState').mockReturnValue({ config: { id: 'dispatcher-work', name: 'Dispatcher' } } as ReturnType<typeof dispatcherService.getDispatcherState>);
    vi.spyOn(dispatcherService, 'getDispatcherChatConfig').mockReturnValue(null);
    vi.spyOn(callerGate, 'mcpCallerKind').mockImplementation((id) => id === 'quick' ? 'quick' : undefined);
    mockGet.mockImplementation((id) => id === 'quick' ? { projectPath: 'project', orchestrator: 'claude-code', runtime: 'pty' } : undefined);
    await restorePersistedBindings();
    const { describeLocalAgent } = vi.mocked(startAgentCalls).mock.calls[0][0];
    expect(await describeLocalAgent('dispatcher-work')).toEqual({ name: 'Dispatcher' });
    expect(await describeLocalAgent('quick')).toEqual({ name: 'quick' });
    expect(await describeLocalAgent('missing')).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('notifies the renderer when grant requests for an agent are withdrawn', () => {
    const result = recordGrantRequest('agent-grant', {
      kind: 'grant', agentId: 'agent', agentName: 'Agent', projectPath: 'project',
      actions: ['settings.app.write'], where: 'the app',
    });
    if (!result.ok) throw new Error('Grant request was not recorded');
    sendGrantEvent.mockClear();

    dropGrantRequestsFor('agent');

    expect(sendGrantEvent).toHaveBeenCalledExactlyOnceWith(
      IPC.AGENT.GRANT_REQUESTS_CLOSED, [result.request.requestId],
    );
  });

  it('registers all expected IPC handlers', () => {
    const expectedChannels = [
      IPC.MCP_BINDING.GET_BINDINGS,
      IPC.MCP_BINDING.BIND,
      IPC.MCP_BINDING.UNBIND,
      IPC.MCP_BINDING.SET_INSTRUCTIONS,
      IPC.MCP_BINDING.SET_DISABLED_TOOLS,
      IPC.MCP_BINDING.GET_AGENT_CONNECTION,
      IPC.MCP_BINDING.GET_TOOL_CONNECTIONS,
      IPC.MCP_BINDING.GET_DISPATCHER_LINKS,
      IPC.MCP_BINDING.REGISTER_WEBVIEW,
      IPC.MCP_BINDING.UNREGISTER_WEBVIEW,
    ];
    for (const channel of expectedChannels) {
      expect(handlers.has(channel), `Missing handler for ${channel}`).toBe(true);
    }
  });

  it('is idempotent — second call does not re-register', () => {
    const callCount = vi.mocked(ipcMain.handle).mock.calls.length;
    registerMcpBindingHandlers();
    expect(vi.mocked(ipcMain.handle).mock.calls.length).toBe(callCount);
  });

  it('subscribes to binding onChange for broadcast', () => {
    expect(bindingManager.onChange).toHaveBeenCalled();
  });

  it('broadcasts bindings when onChange fires', () => {
    const bindings = [{ agentId: 'a1', targets: [] }];
    vi.mocked(bindingManager.getAllBindings).mockReturnValue(bindings as unknown as McpBinding[]);
    const onChangeCallback = vi.mocked(bindingManager.onChange).mock.calls[0][0];
    onChangeCallback('a1');
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.MCP_BINDING.BINDINGS_CHANGED, bindings);
  });
});

// ── GET_BINDINGS ────────────────────────────────────────────────────────

describe('GET_BINDINGS', () => {
  it('returns all bindings', () => {
    const bindings = [{ agentId: 'a1', targets: [{ targetId: 't1' }] }];
    vi.mocked(bindingManager.getAllBindings).mockReturnValue(bindings as unknown as McpBinding[]);
    const handler = getHandler(IPC.MCP_BINDING.GET_BINDINGS);
    expect(handler(fakeEvent)).toEqual(bindings);
  });
});

// ── SEC-05: Authorization ───────────────────────────────────────────────

describe('SEC-06: MCP binding IPC authorization', () => {
  describe('BIND', () => {
    it('allows bind for sleeping (unregistered) agent', () => {
      mockGet.mockReturnValue(undefined);
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      const target = { targetId: 'w1', targetKind: 'browser', label: 'Widget' };
      expect(() => handler(fakeEvent, 'sleeping-agent', target)).not.toThrow();
      expect(bindingManager.bind).toHaveBeenCalledWith('sleeping-agent', target);
    });

    it('allows bind for registered agent', () => {
      mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      const target = { targetId: 'w1', targetKind: 'browser', label: 'Widget' };
      expect(() => handler(fakeEvent, 'agent-1', target)).not.toThrow();
      expect(bindingManager.bind).toHaveBeenCalledWith('agent-1', target);
    });

    it('rejects missing agentId', () => {
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      expect(() => handler(fakeEvent)).toThrow();
    });

    it('rejects missing target object', () => {
      mockGet.mockReturnValue({ projectPath: '/tmp' } as NonNullable<ReturnType<typeof agentRegistry.get>>);
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      expect(() => handler(fakeEvent, 'agent-1')).toThrow();
    });

    it('rejects the removed agent-queue and assistant targetKinds', () => {
      mockGet.mockReturnValue(undefined);
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      for (const targetKind of ['agent-queue', 'assistant']) {
        const target = { targetId: 'x_123', targetKind, label: 'Removed' };
        expect(() => handler(fakeEvent, 'agent-1', target)).toThrow(/Invalid targetKind/);
      }
      expect(bindingManager.bind).not.toHaveBeenCalled();
    });

    it('allows bind with group-project targetKind', async () => {
      mockGet.mockReturnValue(undefined);
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      const target = { targetId: 'gp_456', targetKind: 'group-project', label: 'My GP' };
      await expect(handler(fakeEvent, 'agent-1', target)).resolves.toBeUndefined();
      expect(bindingManager.bind).toHaveBeenCalledWith('agent-1', target);
    });

    it('rejects bind with invalid targetKind', () => {
      mockGet.mockReturnValue(undefined);
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      const target = { targetId: 'w1', targetKind: 'malicious-kind', label: 'Widget' };
      expect(() => handler(fakeEvent, 'agent-1', target)).toThrow(/Invalid targetKind/);
      expect(bindingManager.bind).not.toHaveBeenCalled();
    });

    it('rejects bind with empty targetKind', () => {
      mockGet.mockReturnValue(undefined);
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      const target = { targetId: 'w1', targetKind: '', label: 'Widget' };
      expect(() => handler(fakeEvent, 'agent-1', target)).toThrow(/Invalid targetKind/);
      expect(bindingManager.bind).not.toHaveBeenCalled();
    });

    it('rejects bind from non-app-window sender (webview)', () => {
      mockFromWebContents.mockReturnValue(null);
      mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
      const handler = getHandler(IPC.MCP_BINDING.BIND);
      const target = { targetId: 'w1', targetKind: 'browser', label: 'Widget' };
      expect(() => handler(fakeEvent, 'agent-1', target)).toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(bindingManager.bind).not.toHaveBeenCalled();
    });
  });

  describe('GET_DISPATCHER_LINKS (#2661)', () => {
    it('lists the Dispatcher\'s links, suspended ones included', async () => {
      const handler = getHandler(IPC.MCP_BINDING.GET_DISPATCHER_LINKS);
      expect(await handler(fakeEvent)).toEqual([expect.objectContaining({ agentId: 'a', status: 'suspended', reason: 'dispatcher_off' })]);
    });

    it('rejects a sender that isn\'t an app window', () => {
      mockFromWebContents.mockReturnValue(null);
      expect(() => getHandler(IPC.MCP_BINDING.GET_DISPATCHER_LINKS)(fakeEvent)).toThrow();
    });
  });

  describe('GET_TOOL_CONNECTIONS (#2232)', () => {
    it('lists the wires the connection tools alone own', () => {
      const handler = getHandler(IPC.MCP_BINDING.GET_TOOL_CONNECTIONS);
      expect(handler(fakeEvent)).toEqual([{ agentId: 'h1', targetId: 'h2' }]);
      expect(listSoleOwnedPairs).toHaveBeenCalledWith('orchestrator-connections');
    });

    it('rejects a sender that isn\'t an app window', () => {
      mockFromWebContents.mockReturnValue(null);
      expect(() => getHandler(IPC.MCP_BINDING.GET_TOOL_CONNECTIONS)(fakeEvent)).toThrow();
    });
  });

  describe('UNBIND', () => {
    it('allows unbind for sleeping (unregistered) agent', () => {
      mockGet.mockReturnValue(undefined);
      const handler = getHandler(IPC.MCP_BINDING.UNBIND);
      expect(() => handler(fakeEvent, 'sleeping-agent', 'target-1')).not.toThrow();
      expect(bindingManager.unbind).toHaveBeenCalledWith('sleeping-agent', 'target-1');
    });

    it('allows unbind for registered agent', () => {
      mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
      const handler = getHandler(IPC.MCP_BINDING.UNBIND);
      expect(() => handler(fakeEvent, 'agent-2', 'target-1')).not.toThrow();
      expect(bindingManager.unbind).toHaveBeenCalledWith('agent-2', 'target-1');
    });

    it('rejects missing targetId', () => {
      mockGet.mockReturnValue({ projectPath: '/tmp' } as NonNullable<ReturnType<typeof agentRegistry.get>>);
      const handler = getHandler(IPC.MCP_BINDING.UNBIND);
      expect(() => handler(fakeEvent, 'agent-1')).toThrow();
    });

    it('rejects unbind from non-app-window sender', () => {
      mockFromWebContents.mockReturnValue(null);
      mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
      const handler = getHandler(IPC.MCP_BINDING.UNBIND);
      expect(() => handler(fakeEvent, 'agent-2', 'target-1')).toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(bindingManager.unbind).not.toHaveBeenCalled();
    });
  });

  describe('SET_INSTRUCTIONS', () => {
    it('allows setInstructions for sleeping (unregistered) agent — recovery safety', () => {
      mockGet.mockReturnValue(undefined);
      const handler = getHandler(IPC.MCP_BINDING.SET_INSTRUCTIONS);
      expect(() => handler(fakeEvent, 'sleeping-agent', 'target-1', { key: 'val' })).not.toThrow();
      expect(bindingManager.setInstructions).toHaveBeenCalledWith('sleeping-agent', 'target-1', { key: 'val' });
    });

    describe('shared directional guidance', () => {
      it('passes the saved revision and explicit replacement choice through the app-window boundary', async () => {
        const request = { instructions: { '*': 'A to B only' }, revision: 'r1', replaceAcrossSources: true };
        await getHandler(IPC.MCP_BINDING.GET_CONNECTION_GUIDANCE)(fakeEvent, 'a', 'b');
        await getHandler(IPC.MCP_BINDING.SAVE_CONNECTION_GUIDANCE)(fakeEvent, 'a', 'b', request);
        await getHandler(IPC.MCP_BINDING.GET_CONNECTION_TOOL_CATALOG)(fakeEvent, 'a', 'b');
        await getHandler(IPC.MCP_BINDING.PREVIEW_CONNECTION_GUIDANCE)(fakeEvent, 'a', 'b', request.instructions);
        expect(getConnectionGuidance).toHaveBeenCalledWith('a', 'b');
        expect(saveConnectionGuidance).toHaveBeenCalledWith('a', 'b', request);
        expect(getConnectionGuidanceCatalog).toHaveBeenCalledWith('a', 'b');
        expect(previewConnectionGuidance).toHaveBeenCalledWith('a', 'b', request.instructions);
      });

      it('rejects unauthorized reads and writes before reaching the guidance service', () => {
        mockFromWebContents.mockReturnValue(null);
        expect(() => getHandler(IPC.MCP_BINDING.GET_CONNECTION_GUIDANCE)(fakeEvent, 'a', 'b')).toThrow(HOST_SENDER_REFUSED_ERROR);
        expect(() => getHandler(IPC.MCP_BINDING.SAVE_CONNECTION_GUIDANCE)(fakeEvent, 'a', 'b', { instructions: {}, revision: 'r1' })).toThrow(HOST_SENDER_REFUSED_ERROR);
        expect(() => getHandler(IPC.MCP_BINDING.GET_CONNECTION_TOOL_CATALOG)(fakeEvent, 'a', 'b')).toThrow(HOST_SENDER_REFUSED_ERROR);
        expect(() => getHandler(IPC.MCP_BINDING.PREVIEW_CONNECTION_GUIDANCE)(fakeEvent, 'a', 'b', {})).toThrow(HOST_SENDER_REFUSED_ERROR);
        expect(getConnectionGuidance).not.toHaveBeenCalled();
        expect(saveConnectionGuidance).not.toHaveBeenCalled();
        expect(getConnectionGuidanceCatalog).not.toHaveBeenCalled();
        expect(previewConnectionGuidance).not.toHaveBeenCalled();
      });
    });

    it('allows setInstructions for registered agent', () => {
      mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
      const handler = getHandler(IPC.MCP_BINDING.SET_INSTRUCTIONS);
      expect(() => handler(fakeEvent, 'agent-3', 'target-1', { key: 'val' })).not.toThrow();
      expect(bindingManager.setInstructions).toHaveBeenCalledWith('agent-3', 'target-1', { key: 'val' });
    });

    it('rejects setInstructions from non-app-window sender', () => {
      mockFromWebContents.mockReturnValue(null);
      mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
      const handler = getHandler('mcp-binding:set-instructions');
      expect(() => handler(fakeEvent, 'agent-3', 'target-1', { key: 'val' })).toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(bindingManager.setInstructions).not.toHaveBeenCalled();
    });
  });

  describe('SET_DISABLED_TOOLS', () => {
    it('allows setDisabledTools for sleeping (unregistered) agent — recovery safety', () => {
      mockGet.mockReturnValue(undefined);
      const handler = getHandler('mcp-binding:set-disabled-tools');
      expect(() => handler(fakeEvent, 'sleeping-agent', 'target-1', ['tool-a'])).not.toThrow();
      expect(bindingManager.setDisabledTools).toHaveBeenCalledWith('sleeping-agent', 'target-1', ['tool-a']);
    });

    it('allows setDisabledTools for registered agent', () => {
      mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
      const handler = getHandler('mcp-binding:set-disabled-tools');
      expect(() => handler(fakeEvent, 'agent-4', 'target-1', ['tool-a'])).not.toThrow();
      expect(bindingManager.setDisabledTools).toHaveBeenCalledWith('agent-4', 'target-1', ['tool-a']);
    });

    it('passes on what the person turned on, as strings only', async () => {
      const { applyConnectionTools } = await import('../services/connection-grants');
      vi.mocked(applyConnectionTools).mockClear();
      const handler = getHandler('mcp-binding:set-disabled-tools');
      await handler(fakeEvent, 'agent-4', 'target-1', ['tool-a'], { turnOn: ['tool-b', 7] });
      expect(applyConnectionTools).toHaveBeenLastCalledWith('agent-4', 'target-1', ['tool-a'], { restore: false, start: false, turnOn: ['tool-b'] });
      await handler(fakeEvent, 'agent-4', 'target-1', ['tool-a'], { turnOn: 'tool-b' });
      expect(applyConnectionTools).toHaveBeenLastCalledWith('agent-4', 'target-1', ['tool-a'], { restore: false, start: false });
    });

    it('rejects setDisabledTools from non-app-window sender', () => {
      mockFromWebContents.mockReturnValue(null);
      mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
      const handler = getHandler('mcp-binding:set-disabled-tools');
      expect(() => handler(fakeEvent, 'agent-4', 'target-1', ['tool-a'])).toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(bindingManager.setDisabledTools).not.toHaveBeenCalled();
    });
  });
});

// ── #2082: plugin bindings ──────────────────────────────────────────────

describe('plugin bindings are not renderer-controlled (#2082)', () => {
  const pluginBinding: McpBinding = { agentId: 'agent-1', targetId: 'some-plugin', targetKind: 'plugin', label: 'Plugin' };

  it('rejects bind with the plugin targetKind', () => {
    mockGet.mockReturnValue(undefined);
    const handler = getHandler(IPC.MCP_BINDING.BIND);
    const target = { targetId: 'some-plugin', targetKind: 'plugin', label: 'Plugin' };
    expect(() => handler(fakeEvent, 'agent-1', target)).toThrow(/Invalid targetKind/);
    expect(bindingManager.bind).not.toHaveBeenCalled();
    expect(clearBindingRemovedByUser).not.toHaveBeenCalled();
  });

  it('still binds every non-plugin targetKind', async () => {
    mockGet.mockReturnValue(undefined);
    const handler = getHandler(IPC.MCP_BINDING.BIND);
    for (const targetKind of ['browser', 'agent', 'terminal', 'group-project']) {
      const target = { targetId: `t-${targetKind}`, targetKind, label: targetKind };
      await expect(Promise.resolve(handler(fakeEvent, 'agent-1', target))).resolves.toBeUndefined();
      expect(bindingManager.bind).toHaveBeenCalledWith('agent-1', target);
    }
  });

  it('rejects unbind of an existing plugin binding', () => {
    vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([pluginBinding]);
    const handler = getHandler(IPC.MCP_BINDING.UNBIND);
    expect(() => handler(fakeEvent, 'agent-1', 'some-plugin')).toThrow(/plugin bindings/);
    expect(() => handler(fakeEvent, 'agent-1', 'some-plugin', MCP_UNBIND_CANVAS_CLEANUP)).toThrow(/plugin bindings/);
    expect(bindingManager.unbind).not.toHaveBeenCalled();
    expect(markBindingRemovedByUser).not.toHaveBeenCalled();
  });

  it('rejects setInstructions on an existing plugin binding', () => {
    vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([pluginBinding]);
    const handler = getHandler(IPC.MCP_BINDING.SET_INSTRUCTIONS);
    expect(() => handler(fakeEvent, 'agent-1', 'some-plugin', { '*': 'do this' })).toThrow(/plugin bindings/);
    expect(bindingManager.setInstructions).not.toHaveBeenCalled();
  });

  it('rejects setDisabledTools on an existing plugin binding', () => {
    vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([pluginBinding]);
    const handler = getHandler(IPC.MCP_BINDING.SET_DISABLED_TOOLS);
    expect(() => handler(fakeEvent, 'agent-1', 'some-plugin', ['tool-a'])).toThrow(/plugin bindings/);
    expect(bindingManager.setDisabledTools).not.toHaveBeenCalled();
  });

  it('still changes the agent\'s other bindings', () => {
    const browserBinding: McpBinding = { agentId: 'agent-1', targetId: 'w1', targetKind: 'browser', label: 'Widget' };
    vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([pluginBinding, browserBinding]);
    getHandler(IPC.MCP_BINDING.SET_INSTRUCTIONS)(fakeEvent, 'agent-1', 'w1', { '*': 'x' });
    getHandler(IPC.MCP_BINDING.SET_DISABLED_TOOLS)(fakeEvent, 'agent-1', 'w1', ['tool-a']);
    getHandler(IPC.MCP_BINDING.UNBIND)(fakeEvent, 'agent-1', 'w1');
    expect(bindingManager.setInstructions).toHaveBeenCalledWith('agent-1', 'w1', { '*': 'x' });
    expect(bindingManager.setDisabledTools).toHaveBeenCalledWith('agent-1', 'w1', ['tool-a']);
    expect(bindingManager.unbind).toHaveBeenCalledWith('agent-1', 'w1');
  });
});

// ── SET_DISABLED_TOOLS ──────────────────────────────────────────────────

describe('SET_DISABLED_TOOLS', () => {
  it('sets disabled tools on binding', () => {
    mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
    const handler = getHandler(IPC.MCP_BINDING.SET_DISABLED_TOOLS);
    handler(fakeEvent, 'agent-1', 'target-1', ['tool-a', 'tool-b']);
    expect(bindingManager.setDisabledTools).toHaveBeenCalledWith('agent-1', 'target-1', ['tool-a', 'tool-b']);
  });

  it('passes on whether the wire was just drawn (start) or bound again (restore)', () => {
    const handler = getHandler(IPC.MCP_BINDING.SET_DISABLED_TOOLS);
    handler(fakeEvent, 'agent-1', 'agent-2', ['clear_agent'], { start: true });
    expect(applyConnectionTools).toHaveBeenLastCalledWith('agent-1', 'agent-2', ['clear_agent'], { restore: false, start: true });
    handler(fakeEvent, 'agent-1', 'agent-2', ['clear_agent'], { restore: true });
    expect(applyConnectionTools).toHaveBeenLastCalledWith('agent-1', 'agent-2', ['clear_agent'], { restore: true, start: false });
  });

  it('rejects non-array disabledTools', () => {
    mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
    const handler = getHandler(IPC.MCP_BINDING.SET_DISABLED_TOOLS);
    expect(() => handler(fakeEvent, 'agent-1', 'target-1', 'not-an-array')).toThrow();
  });

  it('rejects non-string items in array', () => {
    mockGet.mockReturnValue({ projectPath: '/tmp', orchestrator: 'claude-code', runtime: 'pty' });
    const handler = getHandler(IPC.MCP_BINDING.SET_DISABLED_TOOLS);
    expect(() => handler(fakeEvent, 'agent-1', 'target-1', [123])).toThrow();
  });

  it('audits the change only once it is made (#5089)', async () => {
    const audit = vi.spyOn(settingsAudit, 'auditChanged').mockResolvedValue(undefined);
    const handler = getHandler(IPC.MCP_BINDING.SET_DISABLED_TOOLS);

    vi.mocked(applyConnectionTools).mockRejectedValueOnce(new Error('EACCES'));
    await expect(handler(fakeEvent, 'agent-1', 'gp-1', ['post_bulletin'])).rejects.toThrow('EACCES');
    expect(audit).not.toHaveBeenCalled();

    await handler(fakeEvent, 'agent-1', 'gp-1', ['post_bulletin']);
    expect(audit).toHaveBeenCalledExactlyOnceWith('agent', 'agent.mcp_binding.disabled_tools', 'agent-1');
    audit.mockRestore();
  });
});

// ── GET_AGENT_CONNECTION ───────────────────────────────────────────────

describe('GET_AGENT_CONNECTION', () => {
  it('returns the bridge server\'s record for the agent', () => {
    vi.mocked(bridgeServer.getAgentConnection).mockReturnValue({ connectedAt: 5, toolCount: 9 });
    const handler = getHandler(IPC.MCP_BINDING.GET_AGENT_CONNECTION);
    expect(handler(fakeEvent, 'agent-1')).toEqual({ connectedAt: 5, toolCount: 9 });
    expect(bridgeServer.getAgentConnection).toHaveBeenCalledWith('agent-1');
  });

  it('rejects callers that are not app windows', () => {
    mockFromWebContents.mockReturnValue(null);
    const handler = getHandler(IPC.MCP_BINDING.GET_AGENT_CONNECTION);
    expect(() => handler(fakeEvent, 'agent-1')).toThrow();
  });
});

// ── Webview Registration ────────────────────────────────────────────────

describe('REGISTER_WEBVIEW', () => {
  it.each(['panel-browser:A:T', 'panel-browser:', 'panel-browser:A:T:extra'])('rejects reserved panel target %s before the canvas service can mutate it', id => {
    expect(getHandler(IPC.MCP_BINDING.REGISTER_WEBVIEW)(fakeEvent, id, '43')).toBe(false);
    expect(registerWebview).not.toHaveBeenCalled();
    expect(unregisterWebview).not.toHaveBeenCalled();
  });
  it('registers webview with parsed webContentsId', () => {
    const handler = getHandler(IPC.MCP_BINDING.REGISTER_WEBVIEW);
    handler(fakeEvent, 'widget-1', '42');
    expect(registerWebview).toHaveBeenCalledWith('widget-1', 42);
  });

  it('returns whether the webview was accepted', () => {
    vi.mocked(registerWebview).mockReturnValueOnce(false);
    const handler = getHandler(IPC.MCP_BINDING.REGISTER_WEBVIEW);
    expect(handler(fakeEvent, 'widget-1', '7')).toBe(false);
  });

  it('rejects missing webContentsId', () => {
    const handler = getHandler(IPC.MCP_BINDING.REGISTER_WEBVIEW);
    expect(() => handler(fakeEvent, 'widget-1')).toThrow();
  });
});

describe('UNREGISTER_WEBVIEW', () => {
  it.each(['panel-browser:A:T', 'panel-browser:', 'panel-browser:A:T:extra'])('ignores reserved panel target %s before the canvas service can clear it', id => {
    getHandler(IPC.MCP_BINDING.UNREGISTER_WEBVIEW)(fakeEvent, id);
    expect(unregisterWebview).not.toHaveBeenCalled();
    expect(registerWebview).not.toHaveBeenCalled();
  });
  it('unregisters webview', () => {
    const handler = getHandler(IPC.MCP_BINDING.UNREGISTER_WEBVIEW);
    handler(fakeEvent, 'widget-1');
    expect(unregisterWebview).toHaveBeenCalledWith('widget-1');
  });

  it('rejects missing widgetId', () => {
    const handler = getHandler(IPC.MCP_BINDING.UNREGISTER_WEBVIEW);
    expect(() => handler(fakeEvent)).toThrow();
  });
});

// ── Bridge Startup ──────────────────────────────────────────────────────

describe('startMcpBridge', () => {
  it('starts the bridge server', () => {
    startMcpBridge();
    expect(bridgeServer.start).toHaveBeenCalled();
  });

  it('is idempotent — second call does not restart', () => {
    startMcpBridge();
    startMcpBridge();
    expect(bridgeServer.start).toHaveBeenCalledTimes(1);
  });

  it('resets bridgeStarted on failure to allow retry', async () => {
    const error = new Error('port in use');
    vi.mocked(bridgeServer.start).mockRejectedValueOnce(error);

    startMcpBridge();
    expect(bridgeServer.start).toHaveBeenCalledTimes(1);

    // The dead server is closed and its subscriptions dropped before the retry.
    await vi.waitFor(() => expect(bridgeServer.stop).toHaveBeenCalledTimes(1));
    // Now a retry should work because bridgeStarted was reset
    vi.mocked(bridgeServer.start).mockResolvedValueOnce(0);
    startMcpBridge();
    expect(bridgeServer.start).toHaveBeenCalledTimes(2);
  });
});

describe('ensureMcpBridgeStarted (#2610)', () => {
  it('starts the bridge once and leaves bindings alone when handlers already ran', () => {
    vi.mocked(rebuildPersistedBindings).mockClear();
    ensureMcpBridgeStarted();
    expect(bridgeServer.start).toHaveBeenCalled();
    expect(rebuildPersistedBindings).not.toHaveBeenCalled();
  });

  it('registers the handlers and restores bindings the first time', () => {
    _resetHandlersForTesting();
    vi.mocked(rebuildPersistedBindings).mockClear();
    ensureMcpBridgeStarted();
    expect(bridgeServer.start).toHaveBeenCalled();
    expect(rebuildPersistedBindings).toHaveBeenCalledTimes(1);
  });
});

describe('restorePersistedBindings (#1544)', () => {
  it('does nothing until the MCP handlers are registered', () => {
    _resetHandlersForTesting();
    restorePersistedBindings();
    expect(rebuildPersistedBindings).not.toHaveBeenCalled();
  });

  it('registers the canvas, helper wire, orchestrator connection and Dispatcher wire sources once and rebuilds on every call', () => {
    restorePersistedBindings();
    restorePersistedBindings();
    expect(vi.mocked(registerPersistedBindingSource).mock.calls.map(([source]) => source)).toEqual([
      canvasWireBindingSource,
      helperWireBindingSource,
      orchestratorConnectionSource,
      dispatcherWireBindingSource,
      dispatcherConnectionSource,
      membershipBindingSource,
      federationBindingSource,
    ]);
    expect(rebuildPersistedBindings).toHaveBeenCalledTimes(2);
  });

  it('after the rebuild, gives older helper, Dispatcher and orchestrator links their starting tools once (#3214)', async () => {
    await restorePersistedBindings();
    expect(migrateAutomaticConnectionTools).toHaveBeenCalledWith(['helper-wires', 'dispatcher-wires', 'orchestrator-connections'], ['canvas-wires']);
  });

  it('registers the connection tools with the other tool templates (#2230)', async () => {
    startMcpBridge();
    const beforeStart = vi.mocked(bridgeServer.start).mock.lastCall?.[0];
    expect(typeof beforeStart).toBe('function');
    await beforeStart!();
    expect(registerConnectionTools).toHaveBeenCalled();
  });

  it('rebuilds again when orchestrator connections drop a disposed helper (#2230)', () => {
    restorePersistedBindings();
    expect(watchOrchestratorConnections).toHaveBeenCalledTimes(1);
    const onChanged = vi.mocked(watchOrchestratorConnections).mock.lastCall![0];
    onChanged();
    expect(rebuildPersistedBindings).toHaveBeenCalledTimes(2);
  });

  it('rebuilds again when a project\'s helper wires change (#2225)', () => {
    restorePersistedBindings();
    expect(watchHelperWires).toHaveBeenCalledTimes(1);
    const onWiresChanged = vi.mocked(watchHelperWires).mock.lastCall![0];
    onWiresChanged();
    expect(rebuildPersistedBindings).toHaveBeenCalledTimes(2);
  });

  it('rebuilds again when the Dispatcher wires change (#2537)', () => {
    restorePersistedBindings();
    expect(watchDispatcherWires).toHaveBeenCalledTimes(1);
    const onWiresChanged = vi.mocked(watchDispatcherWires).mock.lastCall![0];
    onWiresChanged();
    expect(rebuildPersistedBindings).toHaveBeenCalledTimes(2);
  });

  it('stops watching the Dispatcher wires on reset (#2537)', () => {
    const stop = vi.fn();
    vi.mocked(watchDispatcherWires).mockReturnValueOnce(stop);
    restorePersistedBindings();
    _resetHandlersForTesting();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe('Dispatcher presence transport', () => {
  it.each([
    { desktop: 'modern', modern: true, directions: true, pausedHere: false, peerPause: undefined },
    { desktop: 'modern with directions paused here', modern: true, directions: true, pausedHere: true, peerPause: undefined },
    { desktop: 'legacy', modern: false, directions: false, pausedHere: false, peerPause: undefined },
    { desktop: 'legacy with directions paused here', modern: false, directions: false, pausedHere: true, peerPause: undefined },
    { desktop: 'directions-only', modern: false, directions: true, pausedHere: false, peerPause: undefined },
    { desktop: 'older controller replica paused at startup', modern: true, directions: true, pausedHere: false, peerPause: 'startup' },
    { desktop: 'older controller replica paused after negotiation', modern: true, directions: true, pausedHere: false, peerPause: 'later' },
  ])('uses the negotiated presence route and restores bindings without echo for a $desktop peer', async ({ modern, directions, pausedHere, peerPause }) => {
    const actualCalls = await vi.importActual<typeof import('../services/annex-agent-calls')>('../services/annex-agent-calls');
    const actualReplica = await vi.importActual<typeof import('../services/dispatcher-federation-network')>('../services/dispatcher-federation-network');
    const actualGroup = await vi.importActual<typeof import('../services/group-project-network')>('../services/group-project-network');
    const root = mkdtempSync(join(tmpdir(), 'mcp-federation-'));
    const self = Array(16).fill('aa').join(':'), peer = Array(16).fill('bb').join(':');
    const member: AnnexPeer = {
      fingerprint: peer, alias: 'Studio', publicKey: 'peer', role: 'member', kind: 'desktop',
      icon: '', color: '', lastSeen: '', pairedAt: '2026-01-01T00:00:00.000Z', pairingId: 'peer-pairing',
      tlsCertificateFingerprint: '11:22:33', tlsCertificatePem: 'fixture certificate',
    };
    const epoch = { sender: 'peer-pairing', receiver: 'legacy' };
    const legacyPath = '/api/v1/network/connections';
    let local: FederationController = { agentId: 'local', name: 'Dispatcher controller', enabled: true, state: 'online' };
    const remote: FederationController = { agentId: 'remote', name: 'Dispatcher controller', enabled: true, state: 'working' };
    const changes = new Set<() => void>();
    const reconnect = new Set<(machine: string) => void>();
    let reachable = true;
    let supportsControllerReplica = modern;
    let pausedPeer = peerPause === 'startup';
    let legacyReply: FederationController = { ...remote, state: 'online' };
    const synced = vi.fn(), legacySynced = vi.fn();
    const spies = [
      vi.spyOn(app, 'getPath').mockReturnValue(root),
      vi.spyOn(annexIdentity, 'getIdentity').mockReturnValue({ fingerprint: self, publicKey: '', privateKey: '', createdAt: '' }),
      vi.spyOn(annexMembership, 'ownPairing').mockReturnValue(undefined),
      vi.spyOn(annexSettings, 'networkEnabled').mockReturnValue(!pausedHere),
      vi.spyOn(annexClient, 'canReachMachine').mockImplementation(() => reachable),
      vi.spyOn(annexClient, 'supportsDurableDelivery').mockResolvedValue(true),
      vi.spyOn(annexClient, 'onMachineReachable').mockImplementation(listener => {
        reconnect.add(listener);
        return () => { reconnect.delete(listener); };
      }),
      vi.spyOn(dispatcherService, 'onDispatcherChanged').mockImplementation(listener => {
        const notify = () => listener(dispatcherService.getDispatcherState());
        changes.add(notify);
        return () => { changes.delete(notify); };
      }),
    ];
    const post = vi.spyOn(annexClient, 'postToMachine').mockImplementation(async (_machine, path, body) => {
      if (path === '/api/v1/network/agent-call') {
        return { status: 200, body: {
          result: { content: [{ type: 'text', text: 'Delivered' }] },
          delivery: { callId: body.callId, state: 'delivered', receiptAt: new Date().toISOString() },
        } };
      }
      if (pausedPeer) {
        if (path === controllerReplica.capabilitiesPath || path === controllerReplica.syncPath) {
          return { status: 403, body: { error: 'not_a_computer' } };
        }
        if (path === directionReplica.capabilitiesPath) return { status: 403, body: { error: CONNECTION_DIRECTIONS_PAUSED } };
      }
      if (path === controllerReplica.capabilitiesPath) return { status: supportsControllerReplica ? 200 : 404, body: federationControllerCapabilities() };
      if (path === directionReplica.capabilitiesPath) return { status: directions ? 200 : 404, body: connectionDirectionsCapabilities() };
      if (path === controllerReplica.syncPath && body.read !== false) {
        return { status: 200, body: { version: 1, epoch, records: [{ machine: peer, controller: legacyReply }] } };
      }
      if (path === directionReplica.syncPath || path === controllerReplica.syncPath) {
        return { status: 200, body: { version: 1, epoch, ...(body.read !== false && { records: [] }) } };
      }
      if (path === legacyPath) return { status: 200, body: { directions: [], epoch, controller: legacyReply, ...(pausedPeer && { directionsPaused: true }) } };
      throw new Error(`Unexpected transport path ${path}`);
    });
    try {
      resetAllSettingsStoresForTests();
      annexPeers.resetForTests();
      writeFileSync(join(root, 'annex-peers.json'), encodeSavedPairings([freshSavedPairing(member)]), { mode: 0o600 });
      expect(savedPairingIncarnation(annexPeers.getPeer(peer)!)).toBeDefined();
      expect(capturePairing(peer)()).toBe(true);
      const deliveryStore = createAnnexDeliveryStore();
      vi.mocked(startAgentCalls).mockImplementationOnce(({ reconnect, transport, runTool, federation }) => actualCalls.startAgentCalls({
        reconnect, transport, runTool, describeLocalAgent: async () => undefined, deliveryStore, listDirections: () => [],
        authorizeQueuedCall: async () => ({ allowed: true }),
        federation: { local: () => local, learn: federation!.learn },
      }));
      vi.mocked(startGroupProjectNetwork).mockImplementationOnce(actualGroup.startGroupProjectNetwork);
      const host = {
        self: () => self, local: () => local, publication: captureControllerPublication, learn: learnFederationController,
        onLocalChanged: (listener: () => void) => { changes.add(listener); return () => { changes.delete(listener); }; },
      };
      vi.mocked(startFederationControllerNetwork).mockImplementationOnce(options => actualReplica.startFederationControllerNetwork({
        ...options, host, onSynced: synced,
        onLegacyPeer: async (machine, current) => { await options.onLegacyPeer!(machine, current); legacySynced(machine); },
      }));
      await restorePersistedBindings();
      expect(annexClient.onMachineReachable).toHaveBeenCalledTimes(1);
      expect(reconnect.size).toBe(1);
      const scheduler = vi.mocked(startAgentCalls).mock.calls[0][0].reconnect;
      expect(scheduler).toBeDefined();
      for (const subscriber of [startProjectLinksNetwork, startLinkedProjectStateNetwork, startFederationControllerNetwork, startGroupProjectNetwork]) {
        expect(subscriber).toHaveBeenCalledWith(expect.objectContaining({ reconnect: scheduler }));
      }
      await vi.waitFor(() => {
        expect(post.mock.calls.map(([, path]) => path)).toContain(pausedHere ? legacyPath : directionReplica.capabilitiesPath);
        if (modern && !pausedPeer) expect(synced).toHaveBeenCalledWith(peer, true);
        else expect(legacySynced).toHaveBeenCalledWith(peer);
      }, { timeout: 10_000 });
      expect(await syncDirectionsWith(peer)).toBe(!pausedHere && !pausedPeer);
      post.mockClear();
      synced.mockClear();
      legacySynced.mockClear();

      pausedPeer = peerPause !== undefined;
      const useReplica = modern && !pausedPeer;
      local = { ...local, state: 'working' };
      if (!useReplica) legacyReply = { ...remote, state: 'online', displayName: 'Learned from the legacy response' };
      for (const change of changes) change();
      await vi.waitFor(() => {
        if (useReplica) expect(synced).toHaveBeenCalledWith(peer, true);
        else expect(legacySynced).toHaveBeenCalledWith(peer);
      }, { timeout: 10_000 });
      const controllerPath = peerPause === 'startup' ? controllerReplica.capabilitiesPath : controllerReplica.syncPath;
      const expectedPaths = pausedPeer
        ? [controllerPath, directionReplica.capabilitiesPath, legacyPath]
        : useReplica ? [controllerReplica.syncPath, controllerReplica.syncPath] : [legacyPath];
      expect(post.mock.calls.map(([, path]) => path)).toEqual(expectedPaths);
      expect(post.mock.calls[0][0]).toBe(peer);
      const publication = post.mock.calls.find(([, path]) => path === (useReplica ? controllerReplica.syncPath : legacyPath));
      expect(publication?.[2]).toMatchObject(useReplica
        ? { records: [{ machine: self, controller: local }] }
        : { directions: [], controller: local, epoch: { sender: epoch.receiver, receiver: epoch.sender } });
      if (!useReplica) expect(remoteFederationController(peer)).toMatchObject(legacyReply);

      post.mockClear();
      vi.mocked(rebuildPersistedBindings).mockClear();
      if (useReplica) {
        await receiveFederationController(peer, { version: 1, read: false, epoch, records: [{ machine: peer, controller: remote }] }, () => true, host);
      } else {
        await expect(receiveDirections(peer, { v: 1, directions: [], epoch, controller: remote })).resolves.toMatchObject({ applied: 0 });
      }
      expect(remoteFederationController(peer)).toMatchObject(remote);
      expect(rebuildPersistedBindings).toHaveBeenCalledTimes(1);
      await new Promise<void>(resolve => { setImmediate(resolve); });
      expect(post).not.toHaveBeenCalled();

      if (pausedPeer) {
        pausedPeer = false;
        local = { ...local, state: 'online' };
        for (const change of changes) change();
        await vi.waitFor(() => expect(synced).toHaveBeenCalledWith(peer, true), { timeout: 10_000 });
        expect(post.mock.calls.map(([, path]) => path)).toEqual(peerPause === 'startup'
          ? [controllerReplica.capabilitiesPath, controllerReplica.syncPath, controllerReplica.syncPath]
          : [controllerReplica.syncPath, controllerReplica.syncPath]);
        post.mockClear();
      }
      reachable = false;
      local = { ...local, state: 'asleep' };
      for (const change of changes) change();
      await actualCalls.forwardAgentCall('sender', `builder@${peer}`, 'Builder', 'send_message', { message: 'Queued while offline' });
      const queued = deliveryStore.get().outbox;
      expect(queued).toHaveLength(1);
      expect(post).not.toHaveBeenCalled();
      vi.mocked(groupProjectHost.flushOutbox).mockClear();
      supportsControllerReplica = true;
      legacyReply = { ...remote, state: 'online', displayName: 'Learned after reconnect' };
      synced.mockClear();
      reachable = true;
      for (const listener of reconnect) listener(peer.toUpperCase());
      await vi.waitFor(() => {
        expect(groupProjectHost.forgetHostSupport).toHaveBeenCalledWith(peer);
        expect(groupProjectHost.flushOutbox).toHaveBeenCalledExactlyOnceWith(peer, { onlyIfChanged: false });
        expect(deliveryStore.get().outbox).toEqual([]);
        expect(deliveryStore.get().deliveries).toContainEqual(expect.objectContaining({ callId: queued[0].id, state: 'delivered' }));
        expect(post.mock.calls.filter(([, route]) => route === '/api/v1/network/agent-call')).toHaveLength(1);
        expect(synced).toHaveBeenCalledWith(peer, true);
        expect(remoteFederationController(peer)).toMatchObject(legacyReply);
        expect(post.mock.calls.map(([, path]) => path)).toContain(controllerReplica.capabilitiesPath);
        expect(post.mock.calls).toContainEqual([
          peer, controllerReplica.syncPath,
          expect.objectContaining({ read: false, records: [{ machine: self, controller: local }] }),
          expect.anything(),
        ]);
      }, { timeout: 10_000 });
      await syncDirectionsWith(peer);
    } finally {
      _resetHandlersForTesting();
      post.mockRestore();
      for (const spy of spies) spy.mockRestore();
      annexPeers.resetForTests();
      resetAllSettingsStoresForTests();
      await removeTestTempDir(root);
    }
    expect(reconnect.size).toBe(0);
  });
});

describe('user removals and later restores', () => {
  it('UNBIND marks the pair so a restore re-run skips it; BIND clears the mark', async () => {
    await handlers.get(IPC.MCP_BINDING.UNBIND)!(fakeEvent, 'agent-1', 'agent-2');
    expect(markBindingRemovedByUser).toHaveBeenCalledWith('agent-1', 'agent-2');
    await handlers.get(IPC.MCP_BINDING.BIND)!(fakeEvent, 'agent-1', { targetId: 'agent-2', targetKind: 'agent', label: 'x' });
    expect(clearBindingRemovedByUser).toHaveBeenCalledWith('agent-1', 'agent-2');
  });

  it('UNBIND says so when a Dispatcher link\'s removal could not be saved (#2661)', async () => {
    expect(await handlers.get(IPC.MCP_BINDING.UNBIND)!(fakeEvent, 'a', 'b')).toEqual({ kept: false });
    vi.mocked(isRemovalUnsaved).mockResolvedValueOnce(true);
    expect(await handlers.get(IPC.MCP_BINDING.UNBIND)!(fakeEvent, 'a', 'b')).toEqual({ kept: false, removalNotSaved: true });
    expect(isRemovalUnsaved).toHaveBeenLastCalledWith({ agentId: 'a', targetId: 'b' });
  });

  it('UNBIND on canvas cleanup keeps a pair a persisted source holds (#2225)', async () => {
    vi.mocked(keepHeldBinding).mockReturnValueOnce(true);
    const result = await handlers.get(IPC.MCP_BINDING.UNBIND)!(fakeEvent, 'lead', 'helper', 'canvas-cleanup');
    expect(result).toEqual({ kept: true });
    expect(keepHeldBinding).toHaveBeenCalledWith('lead', 'helper');
    expect(bindingManager.unbind).not.toHaveBeenCalled();
    expect(markBindingRemovedByUser).not.toHaveBeenCalled();
  });

  it('UNBIND on canvas cleanup unbinds a pair no source holds', async () => {
    const result = await handlers.get(IPC.MCP_BINDING.UNBIND)!(fakeEvent, 'a', 'b', 'canvas-cleanup');
    expect(result).toEqual({ kept: false });
    expect(bindingManager.unbind).toHaveBeenCalledWith('a', 'b');
  });

  it('UNBIND without a cause (the user deleted the wire) never asks to keep it', async () => {
    await handlers.get(IPC.MCP_BINDING.UNBIND)!(fakeEvent, 'lead', 'helper');
    expect(keepHeldBinding).not.toHaveBeenCalled();
    expect(bindingManager.unbind).toHaveBeenCalledWith('lead', 'helper');
    expect(markBindingRemovedByUser).toHaveBeenCalledWith('lead', 'helper');
  });
});

describe('group project membership gestures (#3357)', () => {
  const target = { targetId: 'gp_managed', targetKind: 'group-project', label: 'GP' };

  beforeEach(() => {
    membership.managed = new Set(['gp_managed']);
    membership.members = new Set();
    vi.mocked(addMember).mockClear();
    vi.mocked(excludeMember).mockClear();
    mockGet.mockReturnValue(undefined);
  });

  it('keeps the member binding when a group project card is removed', async () => {
    vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([{ agentId: 'agent-1', targetId: 'gp_managed', targetKind: 'group-project', label: 'GP' }]);
    vi.mocked(keepHeldBinding).mockReturnValueOnce(true);
    const result = await getHandler(IPC.MCP_BINDING.UNBIND)(fakeEvent, 'agent-1', 'gp_managed', MCP_UNBIND_CANVAS_CLEANUP);
    expect(result).toEqual({ kept: true });
    expect(bindingManager.unbind).not.toHaveBeenCalled();
    expect(excludeMember).not.toHaveBeenCalled();
  });

  it('drawing a wire to a managed group project adds the member through the record', async () => {
    await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'agent-1', target);
    expect(addMember).toHaveBeenCalledWith('gp_managed', 'agent-1');
    expect(bindingManager.bind).not.toHaveBeenCalled();
  });

  it('a stored wire coming back adds no one, and says so for a non-member', async () => {
    expect(await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'agent-1', target, MCP_BIND_RESTORE)).toEqual({ notMember: true });
    expect(addMember).not.toHaveBeenCalled();
    expect(bindingManager.bind).not.toHaveBeenCalled();
  });

  it('a stored wire for a member the record already bound is fine', async () => {
    vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([{ agentId: 'agent-1', targetId: 'gp_managed', targetKind: 'group-project', label: 'GP' }]);
    expect(await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'agent-1', target, MCP_BIND_RESTORE)).toBeUndefined();
    expect(bindingManager.bind).not.toHaveBeenCalled();
  });

  it('deleting the wire excludes the agent; canvas cleanup does not', async () => {
    vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([{ agentId: 'agent-1', targetId: 'gp_managed', targetKind: 'group-project', label: 'GP' }]);
    await getHandler(IPC.MCP_BINDING.UNBIND)(fakeEvent, 'agent-1', 'gp_managed', MCP_UNBIND_CANVAS_CLEANUP);
    expect(excludeMember).not.toHaveBeenCalled();
    await getHandler(IPC.MCP_BINDING.UNBIND)(fakeEvent, 'agent-1', 'gp_managed');
    expect(excludeMember).toHaveBeenCalledWith('gp_managed', 'agent-1');
  });

  it('a group project still on wires binds as before', async () => {
    const legacy = { targetId: 'gp_legacy', targetKind: 'group-project', label: 'Old' };
    await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'agent-1', legacy, MCP_BIND_RESTORE);
    expect(bindingManager.bind).toHaveBeenCalledWith('agent-1', legacy);
    expect(addMember).not.toHaveBeenCalled();
  });
});

describe('group project scope at the bind site (#3355)', () => {
  const managedTarget = { targetId: 'gp_managed', targetKind: 'group-project', label: 'GP' };
  const plainTarget = { targetId: 'gp_plain', targetKind: 'group-project', label: 'GP' };

  beforeEach(() => {
    membership.managed = new Set(['gp_managed']);
    scopeGate.admit = true;
    scopeGate.calls = [];
    vi.mocked(addMember).mockClear();
    vi.mocked(bindingManager.bind).mockClear();
    mockGet.mockReturnValue(undefined);
  });

  afterEach(() => {
    scopeGate.admit = true;
  });

  it('refuses a drawn wire outside the scope before anything is bound, recorded or made admin', async () => {
    scopeGate.admit = false;
    expect(await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'outsider', managedTarget)).toEqual({ notMember: true, reason: 'out_of_scope' });
    expect(await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'outsider', plainTarget)).toEqual({ notMember: true, reason: 'out_of_scope' });
    expect(addMember).not.toHaveBeenCalled();
    expect(bindingManager.bind).not.toHaveBeenCalled();
    expect(scopeGate.calls).toEqual([['gp_managed', 'outsider', { restore: false }], ['gp_plain', 'outsider', { restore: false }]]);
    // Remembered, so the canvas restoring the drawn wire is refused too.
    expect(groupProjectHost.excludeOutOfScope).toHaveBeenCalledWith('gp_plain', 'outsider');
  });

  it('asks only about exclusion for a restore, so a pair that was already a member isn\'t evicted', async () => {
    await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'member', plainTarget, MCP_BIND_RESTORE);
    expect(scopeGate.calls).toEqual([['gp_plain', 'member', { restore: true }]]);
    expect(bindingManager.bind).toHaveBeenCalledTimes(1);
  });

  it('refuses a restore the host has excluded, finally, so the canvas stops binding it', async () => {
    scopeGate.admit = false;
    expect(await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'leaver', plainTarget, MCP_BIND_RESTORE)).toEqual({ notMember: true, reason: 'out_of_scope' });
    expect(bindingManager.bind).not.toHaveBeenCalled();
    expect(groupProjectHost.excludeOutOfScope).not.toHaveBeenCalledWith('gp_plain', 'leaver');
  });

  it('refuses when the scope check itself fails (fails closed)', async () => {
    vi.mocked(groupProjectHost.admits).mockRejectedValueOnce(new Error('registry unreadable'));
    expect(await getHandler(IPC.MCP_BINDING.BIND)(fakeEvent, 'anyone', plainTarget)).toEqual({ notMember: true, reason: 'out_of_scope' });
    expect(bindingManager.bind).not.toHaveBeenCalled();
  });
});
