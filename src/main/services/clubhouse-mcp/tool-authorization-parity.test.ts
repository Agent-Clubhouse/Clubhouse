import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { AgentGrantChanges, GrantChange } from '../../../shared/agent-grant-changes';
import type { GrantAction, GrantTarget } from '../../../shared/agent-grants';
import { CONNECTION_SWITCHES } from '../../../shared/connection-grants';
import type { ConnectionDirection } from '../../../shared/connection-grants';
import { deniedGroupProjectTools } from '../../../shared/group-project-admin';
import { CROSS_PROJECT_OFF_MESSAGE, MCP_CALLER_UNKNOWN_MESSAGE, ORCHESTRATION_OFF_MESSAGE } from '../../../shared/orchestration-policy';

// Follow grant-check.test's private userData convention and tool-registry.test's
// in-memory grant fixture. Every module mock preserves ALL transitive exports.
const fixture = vi.hoisted(() => ({
  dir: '', dispatcherOn: true, changes: new Map<string, AgentGrantChanges>(),
}));
vi.mock('electron', async (importOriginal) => {
  const original = await importOriginal<typeof import('electron')>();
  return { ...original, app: { ...original.app, getPath: (name: Parameters<typeof original.app.getPath>[0]) =>
    name === 'userData' && fixture.dir ? fixture.dir : original.app.getPath(name) } };
});
vi.mock('../agent-grants-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-grants-store')>(),
  getAgentGrantChanges: (id: string) => fixture.changes.get(id),
  getAgentGrantRevision: (id: string) => JSON.stringify(fixture.changes.get(id) ?? null),
  readAgentGrantChangesForDisplay: (id: string) => ({ state: 'ok' as const, value: fixture.changes.get(id), inputs: [] }),
}));
vi.mock('../dispatcher/dispatcher-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => fixture.dispatcherOn,
}));
vi.mock('../plugin-manifest-registry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../plugin-manifest-registry')>(),
  getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })),
}));

import { registerBuiltinProviders } from '../../orchestrators';
import { agentRegistry } from '../agent-registry';
import * as connectionStore from '../connection-grants-store';
import { startConnectionGrants } from '../connection-grants';
import { resetAllSettingsStoresForTests } from '../settings-store';
import { groupProjectRegistry } from '../group-project-registry';
import * as askFirstModule from './ask-first';
import { bindingManager } from './binding-manager';
import { checkToolGrant, registerActionOwnerLookup } from './grant-check';
import { _resetGrantRequestsForTesting } from '../grant-requests';
import { mcpAdapter } from './mcp-adapter';
import { registerClubhouseMcpTools } from './tools/register-all';
import { registerBrowserTools, setBrowserTakenOver, _resetForTesting as resetBrowser } from './tools/browser-tools';
import { registerPaneTools } from './tools/pane-tools';
import { stopMessageFileCleanup } from './tools/message-file-store';
import {
  _resetMcpCallGateForTesting, setMcpCaller, setMcpCallerQuick, setMcpCallerUnreadable,
} from './mcp-call-gate';
import { _resetOrchestrationGateForTesting, setOrchestrationEnabled } from './orchestration-gate';
import {
  _resetDispatcherGateForTesting, setDispatcherAgent, setDispatcherChatAgent, setDispatcherIdLookup,
} from './dispatcher-gate';
import {
  _resetForTesting, buildToolKey, buildToolName, callTool, getConnectionToolCatalog,
  getScopedToolList, invalidateToolListCache, listToolGrants, refusalReasonOf,
  registerGlobalTool, registerToolTemplate, setDispatcherConnectionCheck, setHandoffParticipantCheck,
} from './tool-registry';
import type { ToolGroup } from './tool-registry';
import type { BindingTargetKind, McpBinding, McpToolDefinition, McpToolResult } from './types';
import type { ToolGrant } from './tool-grants';
import {
  AGENT_CALL_TOOLS, AGENT_CALL_VERSION, receiveAgentCall, startAgentCalls,
} from '../annex-agent-calls';
import * as annexCalls from '../annex-agent-calls';
import type { AgentCallOutcome, AgentCallTransport } from '../annex-agent-calls';
import type { AnnexDeliveryStore, DeliveryFile } from '../annex-delivery-store';
import * as annexIdentity from '../annex-identity';
import * as annexPeers from '../annex-peers';
import * as networkMembership from '../annex-network-membership';
import * as federation from '../dispatcher-federation';
import * as dispatcherService from '../dispatcher/dispatcher-service';
import * as federationRuntime from '../dispatcher-federation-runtime';
import { federationReceiver } from '../dispatcher-federation-receiver';
import { createFederatedRequests } from '../dispatcher-federation-requests';
import type { FederationRequestFile, FederationRequestStore } from '../dispatcher-federation-requests';
import {
  FEDERATION_DISABLED_TOOLS, FEDERATION_MANAGEMENT_TOOLS, FEDERATION_READ_TOOLS,
  FEDERATION_TOOLS, federationCallable, federationDirection, setFederationLookup, setFederationMessageLookup,
} from '../dispatcher-federation-policy';

/**
 * #5460 / #5443: preserve the Part 1 policy baseline, including differences
 * between tools/list and a stale tools/call, as authorization layers move.
 *
 * Groups and grants have separate Cartesian matrices: group probes use the same
 * controllable agent.read/self declaration so an earlier group refusal cannot be
 * mistaken for a missing tool-specific grant. Real startup registrations below
 * pin a representative of every group; wire probes retain real declarations.
 * Only successful handler bodies are inert in those matrices. The final cases
 * exercise actual Browser, pane and Annex handlers/admission without sockets.
 * Browser/group-project/controller are connection roles, exercised in the wire
 * and receiver matrices rather than counted again as alias caller profiles.
 */
const CALLER = 'parity-caller';
const PEER = 'parity-peer';
const PARENT = 'parity-parent';
const DISPATCHER = 'parity-dispatcher';
const PROJECT = '/synthetic-authorization-parity';
const SELF_MACHINE = Array(16).fill('aa').join(':');
const OTHER_MACHINE = Array(16).fill('bb').join(':');
const ASK_MESSAGE = 'Waiting for the person in the parity fixture.';
const OK: McpToolResult = { content: [{ type: 'text', text: 'inert handler reached' }] };
const DEFINITION: Omit<McpToolDefinition, 'name'> = {
  description: 'Authorization probe; no effects', inputSchema: { type: 'object', properties: {} },
};

const GROUPS = {
  agentPanel: { tool: 'pane_state', message: 'This caller does not have an agent panel.' },
  agentConfiguration: { tool: 'set_agent_context_window', message: 'Dispatcher chat cannot configure agents. Hand this change to the controller with start_work.' },
  orchestration: { tool: 'list_helpers', message: ORCHESTRATION_OFF_MESSAGE },
  crossProject: { tool: 'list_projects', message: CROSS_PROJECT_OFF_MESSAGE },
  dispatcher: { tool: 'tell_user', message: 'Only the Dispatcher can use this tool.' },
  dispatcherChat: { tool: 'start_work', message: 'Only the Dispatcher can use this tool.' },
  fixedToolList: { tool: 'call_wire_tool', message: 'Your CLI refreshes its tool list, so call the connection\'s own tools instead.' },
  actions: { tool: 'list_actions', message: 'Actions aren’t available to you: quick agents can’t own actions, and the Dispatcher can’t use them while it is turned off.' },
  groupProjects: { tool: 'create_group_project', message: 'Group Project management in Dispatcher chat must be handed off to the controller.' },
  connections: { tool: 'connect_agents', message: 'Connection management needs a connection.manage grant.' },
  connectionReads: { tool: 'list_connections', message: 'Viewing connections needs connection.read or a connection.manage permission it follows.' },
  dispatcherConnected: { tool: 'update_my_card', message: 'Only agents connected to the Dispatcher can use this tool.' },
  handoffs: { tool: 'list_handoffs', message: 'Handoffs require handoff.offer or handoff.accept permissions, or a retained handoff you participate in.' },
  annexPeerFetch: { tool: 'fetch_annex_peer_report', message: 'Dispatcher chat reads cached peer reports only. Hand fresh report requests to start_work.' },
  agentDelivery: { tool: 'cancel_delivery', message: 'Dispatcher chat reads delivery status only. Hand delivery changes to the controller.' },
  agentMoveHandoff: { tool: 'write_move_handoff', message: 'Only durable agents can write a provider-move handoff.' },
} satisfies Record<ToolGroup, { tool: string; message: string }>;
const GROUP_NAMES = Object.keys(GROUPS) as ToolGroup[];
const ORDINARY: readonly ToolGroup[] = [
  'agentPanel', 'agentConfiguration', 'actions', 'groupProjects', 'connections',
  'connectionReads', 'annexPeerFetch', 'agentDelivery', 'agentMoveHandoff',
];
const CONTROLLER: readonly ToolGroup[] = [
  'agentConfiguration', 'orchestration', 'crossProject', 'dispatcher', 'actions',
  'groupProjects', 'connections', 'connectionReads', 'handoffs', 'annexPeerFetch',
  'agentDelivery', 'agentMoveHandoff',
];
type CallerName = 'regular' | 'durable-missing-row' | 'quick' | 'orchestrator'
  | 'local-orchestrator' | 'helper' | 'dispatcher' | 'dispatcher-chat'
  | 'dispatcher-off' | 'dispatcher-chat-off' | 'fixed-cli' | 'connected-agent'
  | 'scribe' | 'scribe-judge' | 'unknown' | 'unreadable';
interface CallerProfile { name: CallerName; groups: readonly ToolGroup[]; closed?: true }
const CALLERS: readonly CallerProfile[] = [
  { name: 'regular', groups: ORDINARY },
  { name: 'durable-missing-row', groups: ORDINARY },
  { name: 'quick', groups: ORDINARY.filter(g => g !== 'actions' && g !== 'agentMoveHandoff') },
  { name: 'orchestrator', groups: [...ORDINARY, 'orchestration', 'crossProject'] },
  { name: 'local-orchestrator', groups: [...ORDINARY, 'orchestration'] },
  { name: 'helper', groups: ORDINARY },
  { name: 'dispatcher', groups: CONTROLLER },
  { name: 'dispatcher-chat', groups: ['agentPanel', 'dispatcherChat'] },
  { name: 'dispatcher-off', groups: ['agentDelivery', 'agentMoveHandoff'] },
  { name: 'dispatcher-chat-off', groups: ['agentPanel'] },
  { name: 'fixed-cli', groups: [...ORDINARY, 'fixedToolList', 'dispatcherConnected'] },
  { name: 'connected-agent', groups: [...ORDINARY, 'dispatcherConnected', 'handoffs'] },
  { name: 'scribe', groups: [] },
  { name: 'scribe-judge', groups: [] },
  { name: 'unknown', groups: [], closed: true },
  { name: 'unreadable', groups: [], closed: true },
];
type Mode = 'allow' | 'ask' | 'off';
const MODES: readonly Mode[] = ['allow', 'ask', 'off'];
const GROUP_GRANT: ToolGrant = { actions: ['agent.read'], target: 'self' };
const ADD_PROJECT_GRANT: ToolGrant = { actions: ['project.add'], target: 'project_arg', from: { args: ['path'] } };
let cleanups: Array<() => void> = [];

function setupCaller(profile: CallerProfile): void {
  agentRegistry.register(CALLER, { runtime: 'chat', projectPath: PROJECT,
    orchestrator: profile.name === 'fixed-cli' ? 'codex-cli' : 'claude-code', nonce: 'fixture-nonce' });
  if (profile.name === 'quick') setMcpCallerQuick(CALLER, PROJECT);
  else if (profile.name === 'unreadable') setMcpCallerUnreadable(CALLER, PROJECT);
  else if (profile.name !== 'unknown') setMcpCaller(CALLER, PROJECT,
    profile.name === 'durable-missing-row' ? null
      : profile.name === 'helper' ? { parentAgentId: PARENT }
        : profile.name === 'scribe' || profile.name === 'scribe-judge'
          ? { parentAgentId: PARENT, scribe: true, scribeJudge: profile.name === 'scribe-judge' } : {});
  if (profile.name === 'orchestrator' || profile.name === 'local-orchestrator') {
    setOrchestrationEnabled(CALLER, true, { crossProject: profile.name === 'orchestrator' });
  }
  if (profile.name === 'dispatcher' || profile.name === 'dispatcher-off') {
    setDispatcherAgent(CALLER, true);
  }
  if (profile.name === 'dispatcher-chat' || profile.name === 'dispatcher-chat-off') setDispatcherChatAgent(CALLER, true);
  fixture.dispatcherOn = profile.name !== 'dispatcher-off' && profile.name !== 'dispatcher-chat-off';
  if (profile.name === 'connected-agent') bind('agent', DISPATCHER);
  setDispatcherIdLookup(id => id === DISPATCHER);
  setDispatcherConnectionCheck(id => id === CALLER && profile.name === 'connected-agent');
}

function bind(kind: BindingTargetKind, targetId = PEER): McpBinding {
  bindingManager.bind(CALLER, { targetKind: kind, targetId, label: 'Parity target' });
  const binding = bindingManager.getBindingsForAgent(CALLER).find(b => b.targetKind === kind && b.targetId === targetId);
  if (!binding) throw new Error('Fixture failed to bind its target');
  return binding;
}

function setChanges(changes: GrantChange[]): void {
  fixture.changes.set(CALLER, { changes });
  invalidateToolListCache();
}

/** Remove every broader default for this action before selecting a mode. */
function setMode(action: GrantAction, target: GrantTarget, mode: Mode): void {
  const targets: GrantTarget[] = [
    { kind: 'any' }, { kind: 'self' }, { kind: 'connected' },
    { kind: 'connected', excludeDispatcher: true }, { kind: 'connected', onlyDispatcher: true },
    { kind: 'connected', wakeOn: true }, { kind: 'my_helpers' }, { kind: 'group_members' },
    { kind: 'group_project', role: 'member' },
  ];
  const changes: GrantChange[] = targets.filter(t => JSON.stringify(t) !== JSON.stringify(target))
    .map(t => ({ action, target: t, mode: 'off' }));
  setChanges([...changes, { action, target, mode }]);
}

type Layer = 'handler' | 'caller' | 'tool-group' | 'tool-catalog' | 'wire-ownership' | 'wire-grant-check'
  | 'connection-switch' | 'grant-evaluator' | 'grant-ask';
interface Expected { listed: boolean; layer: Layer; reason?: ReturnType<typeof refusalReasonOf>; message?: string }
const allowed = (listed = true): Expected => ({ listed, layer: 'handler' });
const callerRefusal: Expected = { listed: false, layer: 'caller', reason: 'caller_unknown', message: MCP_CALLER_UNKNOWN_MESSAGE };
function noGrant(action: GrantAction, where: string): Expected {
  return { listed: false, layer: 'grant-evaluator', reason: 'no_grant',
    message: `You don't have the Clubhouse permission ${action} on ${where}. Only the user can grant it; ask them if you need it.` };
}
function grantExpected(mode: Mode, action: GrantAction, where: string): Expected {
  return mode === 'allow' ? allowed() : mode === 'ask'
    ? { listed: true, layer: 'grant-ask', reason: 'ask_first', message: ASK_MESSAGE } : noGrant(action, where);
}

async function assertParity(name: string, args: Record<string, unknown>, expected: Expected,
  handler?: { mock: { calls: readonly unknown[] } }, askAction?: GrantAction, askWhere?: string): Promise<McpToolResult> {
  expect(getScopedToolList(CALLER).some(t => t.name === name), `${name}: ${expected.layer} listing`).toBe(expected.listed);
  const result = await callTool(CALLER, name, args);
  expect(refusalReasonOf(result), `${name}: ${expected.layer} reason`).toBe(expected.reason);
  if (expected.message !== undefined) {
    expect(result, `${name}: ${expected.layer} result`).toEqual({ isError: true, content: [{ type: 'text', text: expected.message }] });
  } else {
    expect(result).toEqual(OK);
  }
  if (handler) {
    expect(handler.mock.calls.length, `${name}: ${expected.layer} handler admission`).toBe(expected.layer === 'handler' ? 1 : 0);
  }
  if (expected.layer === 'grant-ask') {
    expect(askFirstModule.askFirst).toHaveBeenCalledWith(CALLER, name, args,
      [{ action: askAction, where: askWhere }], expect.any(String));
  } else {
    expect(askFirstModule.askFirst).not.toHaveBeenCalled();
  }
  return result;
}

beforeEach(() => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-authorization-parity-'));
  fixture.dispatcherOn = true;
  fixture.changes.clear();
  cleanups = [];
  resetAllSettingsStoresForTests();
  _resetForTesting();
  mcpAdapter._resetForTesting();
  bindingManager._resetForTesting();
  _resetMcpCallGateForTesting();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  groupProjectRegistry._resetForTesting();
  resetBrowser();
  registerActionOwnerLookup(null);
  registerBuiltinProviders();
  for (const id of [PEER, PARENT, DISPATCHER]) {
    agentRegistry.register(id, { runtime: 'chat', projectPath: PROJECT, orchestrator: 'claude-code' });
  }
  vi.spyOn(askFirstModule, 'askFirst').mockResolvedValue({ kind: 'asked', text: ASK_MESSAGE, created: true });
});
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) cleanup();
  // Startup registration starts a sweep immediately as well as an interval.
  // Stop scheduling and drain its queue while this fixture's userData exists.
  await stopMessageFileCleanup();
  for (const id of [CALLER, PEER, PARENT, DISPATCHER]) agentRegistry.untrack(id);
  registerActionOwnerLookup(null);
  resetBrowser();
  groupProjectRegistry._resetForTesting();
  bindingManager._resetForTesting();
  _resetForTesting();
  mcpAdapter._resetForTesting();
  _resetMcpCallGateForTesting();
  _resetDispatcherGateForTesting();
  setDispatcherIdLookup(null);
  _resetOrchestrationGateForTesting();
  _resetGrantRequestsForTesting();
  fixture.changes.clear();
  resetAllSettingsStoresForTests();
  vi.restoreAllMocks();
  removeTestTempDirSync(fixture.dir);
  fixture.dir = '';
});

describe('current tool authorization parity (#5460 Part 1)', () => {
  it('pins representatives to every real startup group, and wire declarations to real tools', () => {
    registerClubhouseMcpTools();
    const tools = listToolGrants();
    const actualGroups = new Set(tools.flatMap(t => typeof t.group === 'string' ? [t.group] : t.group ?? []));
    expect([...actualGroups].sort()).toEqual([...GROUP_NAMES].sort());
    for (const group of GROUP_NAMES) {
      const representative = tools.find(t => t.kind === 'global' && t.name === GROUPS[group].tool);
      expect(representative, group).toBeDefined();
      const groups = typeof representative?.group === 'string' ? [representative.group] : representative?.group;
      expect(groups, group).toContain(group);
    }
    for (const probe of WIRE_TOOLS) {
      expect(tools.find(t => t.kind === probe.kind && t.name === probe.suffix)?.grant,
        `${probe.kind}:${probe.suffix}`).toEqual(probe.grant);
    }
    expect(tools.find(t => t.kind === 'global' && t.name === 'add_project')?.grant).toEqual(ADD_PROJECT_GRANT);
  });

  // 16 caller profiles × all 16 ToolGroups × Allow/Ask/Off = 768 rows.
  // The type-complete GROUPS record and startup assertion make new groups fail.
  const groupRows = CALLERS.flatMap(caller => GROUP_NAMES.flatMap(group =>
    MODES.map(mode => ({ caller, group, mode, label: `${caller.name} / ${group} / ${mode}` }))));
  it.each(groupRows)('$label: lists and calls through the same first refusing layer', async ({ caller, group, mode }) => {
    setupCaller(caller);
    setMode('agent.read', { kind: 'self' }, mode);
    const name = `parity_${group}`;
    const handler = vi.fn(async () => OK);
    registerGlobalTool(name, DEFINITION, handler, { group, grant: GROUP_GRANT });
    const expected: Expected = caller.closed ? callerRefusal : !caller.groups.includes(group)
      ? { listed: false, layer: 'tool-group', reason: 'group_off', message: GROUPS[group].message }
      : grantExpected(mode, 'agent.read', 'yourself');
    await assertParity(name, {}, expected, handler, 'agent.read', 'yourself');
    // Group refusal precedes grants even if the grant alone would allow/ask.
    const grant = checkToolGrant(CALLER, GROUP_GRANT, {});
    expect(grant).toEqual(mode === 'allow' ? { ok: true } : mode === 'ask'
      ? { ok: false, reason: 'ask_first', message: "This call needs the user's approval first.", asks: [{ action: 'agent.read', where: 'yourself' }] }
      : { ok: false, reason: 'no_grant', message: noGrant('agent.read', 'yourself').message, action: 'agent.read', targetKind: 'agent' });
  });
});

interface WireProbe {
  kind: BindingTargetKind; suffix: string; action: GrantAction; where: string;
  target: GrantTarget; grant: ToolGrant;
}
const WIRE_TOOLS: readonly WireProbe[] = [
  { kind: 'agent', suffix: 'get_status', action: 'agent.read', where: 'an agent you are connected to', target: { kind: 'connected' }, grant: { actions: ['agent.read'], target: 'bound' } },
  { kind: 'agent', suffix: 'send_message', action: 'agent.message', where: 'an agent you are connected to', target: { kind: 'connected' }, grant: { actions: ['agent.message'], target: 'bound' } },
  { kind: 'agent', suffix: 'clear_agent', action: 'agent.reset', where: 'an agent you are connected to', target: { kind: 'connected' }, grant: { actions: ['agent.reset'], target: 'bound' } },
  { kind: 'browser', suffix: 'screenshot', action: 'browser.read', where: 'a canvas browser you are connected to', target: { kind: 'connected' }, grant: { actions: ['browser.read'], target: 'bound' } },
  { kind: 'browser', suffix: 'navigate', action: 'browser.act', where: 'a canvas browser you are connected to', target: { kind: 'connected' }, grant: { actions: ['browser.act'], target: 'bound' } },
  { kind: 'group-project', suffix: 'read_bulletin', action: 'group_project.read', where: 'this group project', target: { kind: 'group_project', role: 'member' }, grant: { actions: ['group_project.read'], target: 'bound' } },
  { kind: 'group-project', suffix: 'clear_topic', action: 'group_project.lead', where: 'this group project', target: { kind: 'group_project', id: PEER }, grant: { actions: ['group_project.lead'], target: 'bound' } },
  { kind: 'group-project', suffix: 'set_project_info', action: 'group_project.admin', where: 'this group project', target: { kind: 'group_project', id: PEER }, grant: { actions: ['group_project.admin'], target: 'bound' } },
];
type WireState = 'wired' | 'unwired' | 'other-owner' | 'disabled' | 'disabled-and-off';
const WIRE_STATES: readonly WireState[] = ['wired', 'unwired', 'other-owner', 'disabled', 'disabled-and-off'];

describe('caller × real wire declaration × connection state × grant mode', () => {
  // 16 × 8 × 5 × 3 = 1,920 rows, each asserting listing AND call admission.
  const rows = CALLERS.flatMap(caller => WIRE_TOOLS.flatMap(tool => WIRE_STATES.flatMap(state =>
    MODES.map(mode => ({ caller, tool, state, mode, label: `${caller.name} / ${tool.kind}:${tool.suffix} / ${state} / ${mode}` })))));
  it.each(rows)('$label', async ({ caller, tool, state, mode }) => {
    setupCaller(caller);
    const handler = vi.fn(async () => OK);
    registerToolTemplate(tool.kind, tool.suffix, DEFINITION, handler, { grant: tool.grant });
    const binding = bind(tool.kind);
    const name = buildToolName(binding, tool.suffix);
    const key = buildToolKey(binding);
    if (state === 'unwired' || state === 'other-owner') {
      bindingManager.unbind(CALLER, PEER);
      if (state === 'other-owner') bindingManager.bind(PARENT, { targetKind: tool.kind, targetId: PEER, label: 'Other owner' });
    }
    if (state === 'disabled' || state === 'disabled-and-off') bindingManager.setDisabledTools(CALLER, PEER, [tool.suffix]);
    setMode(tool.action, tool.target, state === 'disabled-and-off' ? 'off' : mode);
    const scribeWrite = (caller.name === 'scribe' || caller.name === 'scribe-judge') && tool.action !== 'agent.read';
    const expected: Expected = caller.closed ? callerRefusal
      : state === 'unwired' || state === 'other-owner'
        ? { listed: false, layer: 'wire-ownership', reason: 'no_binding', message: `No connection found for target: ${key}` }
        : state === 'disabled' || state === 'disabled-and-off'
          ? { listed: false, layer: 'wire-grant-check', reason: 'tool_denied', message: `${tool.suffix} is turned off on this connection.` }
          : grantExpected(scribeWrite ? 'off' : mode, tool.action, tool.where);
    await assertParity(name, {}, expected, handler, tool.action, tool.where);
  });
});

describe('connection switches, target state and stale lists', () => {
  const wakeRows = CALLERS.flatMap(caller => MODES.flatMap(mode => [true, false].flatMap(wakeOn =>
    [true, false].map(awake => ({ caller, mode, wakeOn, awake, label: `${caller.name} / ${mode} / Wake=${wakeOn} / awake=${awake}` })))));
  it.each(wakeRows)('$label: local Wake switch stays separate from grants', async ({ caller, mode, wakeOn, awake }) => {
    setupCaller(caller);
    if (!awake) agentRegistry.untrack(PEER);
    const handler = vi.fn(async () => OK);
    registerToolTemplate('agent', 'wake_agent', DEFINITION, handler, { grant: [
      { actions: ['agent.wake'], target: 'bound' },
      { actions: ['agent.message'], target: 'bound', ifArgs: ['message'] },
    ] });
    const binding = bind('agent');
    await connectionStore.setConnectionTools({ agentId: CALLER }, { agentId: PEER }, [], wakeOn ? ['wake_agent'] : []);
    setMode('agent.wake', { kind: 'connected' }, mode);
    const controller = caller.name === 'dispatcher';
    const scribe = caller.name === 'scribe' || caller.name === 'scribe-judge';
    const expected: Expected = caller.closed ? callerRefusal : !wakeOn && !controller
      ? { listed: false, layer: 'connection-switch', reason: 'tool_denied',
        message: 'wake_agent isn’t turned on for this connection. The user can turn on Wake it in the Connections card.' }
      : grantExpected(scribe ? 'off' : mode, 'agent.wake', 'an agent you are connected to');
    // Sleeping-target filtering affects only listing. The handler decides whether
    // an already-awake target can be woken; this inert handler records admission.
    if (awake && caller.name !== 'fixed-cli') expected.listed = false;
    await assertParity(buildToolName(binding, 'wake_agent'), {}, expected, handler, 'agent.wake', 'an agent you are connected to');
  });

  it.each(CONNECTION_SWITCHES)('$tool: persisted direction switches update the binding and refuse before grants', async ({ tool, action }) => {
    setupCaller(CALLERS[0]);
    cleanups.push(startConnectionGrants());
    const handler = vi.fn(async () => OK);
    registerToolTemplate('agent', tool, DEFINITION, handler, { grant: { actions: [action], target: 'bound' } });
    const binding = bind('agent');
    if (tool === 'wake_agent') agentRegistry.untrack(PEER);
    const name = buildToolName(binding, tool);
    const from = { agentId: CALLER }, to = { agentId: PEER };
    await connectionStore.setConnectionTools(from, to, [], ['wake_agent']);
    await assertParity(name, {}, allowed(), handler);
    handler.mockClear();
    await connectionStore.setConnectionTools(from, to, [tool], []);
    expect(binding.disabledTools).toContain(tool);
    await assertParity(name, {}, { listed: false,
      layer: tool === 'wake_agent' ? 'connection-switch' : 'wire-grant-check', reason: 'tool_denied',
      message: tool === 'wake_agent'
        ? 'wake_agent isn’t turned on for this connection. The user can turn on Wake it in the Connections card.'
        : `${tool} is turned off on this connection.` }, handler);
    // A reverse-direction write cannot enable this direction.
    await connectionStore.setConnectionTools(to, from, [], ['wake_agent']);
    expect(getScopedToolList(CALLER).some(t => t.name === name)).toBe(false);
    expect((await callTool(CALLER, name, {})).content).toEqual([{ type: 'text', text: tool === 'wake_agent'
      ? 'wake_agent isn’t turned on for this connection. The user can turn on Wake it in the Connections card.'
      : `${tool} is turned off on this connection.` }]);
    await connectionStore.setConnectionTools(from, to, [], ['wake_agent']);
    await assertParity(name, {}, allowed(), handler);
  });

  it.each(['source-on', 'legacy-saved-off', 'saved-on', 'saved-disabled'] as const)('%s: saved Wake choices override source defaults', async state => {
    setupCaller(CALLERS[0]);
    agentRegistry.untrack(PEER);
    const handler = vi.fn(async () => OK);
    registerToolTemplate('agent', 'wake_agent', DEFINITION, handler, { grant: { actions: ['agent.wake'], target: 'bound' } });
    const binding = bind('agent');
    bindingManager.setDisabledTools(CALLER, PEER, [], ['wake_agent']);
    if (state !== 'source-on') await connectionStore.setConnectionTools({ agentId: CALLER }, { agentId: PEER },
      state === 'saved-disabled' ? ['wake_agent'] : [], state === 'legacy-saved-off' ? [] : ['wake_agent']);
    const on = state === 'source-on' || state === 'saved-on';
    expect(connectionStore.localConnectionWakeOn(CALLER, PEER)).toBe(on);
    await assertParity(buildToolName(binding, 'wake_agent'), {}, on ? allowed()
      : { listed: false, layer: 'connection-switch', reason: 'tool_denied',
        message: 'wake_agent isn’t turned on for this connection. The user can turn on Wake it in the Connections card.' }, handler);
  });

  it('keeps editor eligibility separate from a disabled or sleeping session tool', async () => {
    setupCaller(CALLERS[0]);
    const handler = vi.fn(async () => OK);
    registerToolTemplate('agent', 'read_output', DEFINITION, handler, { grant: { actions: ['agent.read'], target: 'bound' } });
    const binding = bind('agent');
    bindingManager.setDisabledTools(CALLER, PEER, ['read_output']);
    expect(getConnectionToolCatalog(CALLER, PEER, 'agent')).toEqual({ state: 'available', tools: [
      { suffix: 'read_output', description: DEFINITION.description, available: true },
    ] });
    await assertParity(buildToolName(binding, 'read_output'), {}, { listed: false, layer: 'wire-grant-check',
      reason: 'tool_denied', message: 'read_output is turned off on this connection.' }, handler);
    bindingManager.setDisabledTools(CALLER, PEER, []);
    agentRegistry.untrack(PEER);
    await assertParity(buildToolName(binding, 'read_output'), {}, allowed(false), handler);
  });
});

describe('ownership, group policy and handler boundaries', () => {
  const emptyCatalogRows = CALLERS.flatMap(caller => (['terminal', 'plugin'] as const).flatMap(kind =>
    [true, false].map(wired => ({ caller, kind, wired, label: `${caller.name} / ${kind} / wired=${wired}` }))));
  it.each(emptyCatalogRows)('$label: target kinds without registered tools fail closed', async ({ caller, kind, wired }) => {
    setupCaller(caller);
    const binding = bind(kind);
    if (!wired) bindingManager.unbind(CALLER, PEER);
    const name = buildToolName(binding, 'unregistered');
    expect(getConnectionToolCatalog(CALLER, PEER, kind)).toEqual({ state: 'unavailable', reason: 'tools_not_registered', tools: [] });
    // Plugin wire tools were removed. Their prefix is not even parsed anymore.
    const expected: Expected = caller.closed ? callerRefusal : kind === 'plugin'
      ? { listed: false, layer: 'tool-catalog', reason: 'unparseable', message: `Unknown tool: ${name}` }
      : !wired ? { listed: false, layer: 'wire-ownership', reason: 'no_binding', message: `No connection found for target: ${buildToolKey(binding)}` }
        : { listed: false, layer: 'tool-catalog', reason: 'unknown_tool', message: 'No tools registered for kind: terminal' };
    await assertParity(name, {}, expected);
  });

  it.each([false, true])('metadata admin=%s: only the wire disables a group tool; lead is an explicit grant', async admin => {
    setupCaller(CALLERS[0]);
    const metadata = { admins: admin ? [CALLER] : [] };
    expect(deniedGroupProjectTools(metadata, CALLER)).toEqual(new Set());
    expect(deniedGroupProjectTools(metadata, CALLER, ['clear_topic'])).toEqual(new Set(['clear_topic']));
    const handler = vi.fn(async () => OK);
    const grant: ToolGrant = { actions: ['group_project.lead'], target: 'bound' };
    registerToolTemplate('group-project', 'clear_topic', DEFINITION, handler, { grant });
    const binding = bind('group-project');
    const name = buildToolName(binding, 'clear_topic');
    await assertParity(name, {}, noGrant('group_project.lead', 'this group project'), handler);
    setMode('group_project.lead', { kind: 'group_project', id: PEER }, 'allow');
    await assertParity(name, {}, allowed(), handler);
    handler.mockClear();
    bindingManager.setDisabledTools(CALLER, PEER, ['clear_topic']);
    await assertParity(name, {}, { listed: false, layer: 'wire-grant-check', reason: 'tool_denied',
      message: 'clear_topic is turned off on this connection.' }, handler);
    // Even an explicit lead grant does not bypass a per-wire group disable.
    expect(checkToolGrant(CALLER, grant, {}, { binding, groupMetadata: metadata, toolSuffix: 'clear_topic' })).toEqual({
      ok: false, reason: 'tool_denied', message: 'clear_topic is turned off on this connection.',
    });
    expect(checkToolGrant(CALLER, grant, {}, { binding, groupMetadata: metadata })).toEqual({ ok: true });
  });

  it.each(['own', 'other', 'unknown'] as const)('%s Action: listing cannot resolve ownership, calling can', async owner => {
    setupCaller(CALLERS[0]);
    const handler = vi.fn(async () => OK);
    registerActionOwnerLookup(args => args.id === 'fixture-action' && owner !== 'unknown'
      ? { actionId: 'fixture-action', ownerAgentId: owner === 'own' ? CALLER : PEER } : undefined);
    registerGlobalTool('run_action', DEFINITION, handler, { group: 'actions', grant: [
      { actions: ['action.run'], target: 'action_arg' }, { actions: ['group_project.admin'], target: 'action_group_project' },
    ] });
    const expected = owner === 'own' ? allowed() : { ...noGrant('action.run', "an Action you don't own"), listed: true };
    await assertParity('run_action', { id: 'fixture-action' }, expected, handler);
  });

  it('permits a helper to message its parent but refuses parent reads at the grant layer', async () => {
    setupCaller(CALLERS.find(c => c.name === 'helper')!);
    const handler = vi.fn(async () => OK);
    registerToolTemplate('agent', 'get_status', DEFINITION, handler, { grant: { actions: ['agent.read'], target: 'bound' } });
    registerToolTemplate('agent', 'send_message', DEFINITION, handler, { grant: { actions: ['agent.message'], target: 'bound' } });
    const binding = bind('agent', PARENT);
    await assertParity(buildToolName(binding, 'get_status'), {}, { listed: false, layer: 'grant-evaluator', reason: 'no_grant',
      message: "You don't have the Clubhouse permission agent.read on your orchestrator. To report to your orchestrator, use message_parent. Only the user can grant it; ask them if you need it." }, handler);
    await assertParity(buildToolName(binding, 'send_message'), {}, allowed(), handler);
  });

  it.each(['regular', 'dispatcher'] as const)('%s: pins the default reset grant on a wire to the Dispatcher', async caller => {
    setupCaller(CALLERS.find(c => c.name === caller)!);
    const handler = vi.fn(async () => OK);
    registerToolTemplate('agent', 'clear_agent', DEFINITION, handler, { grant: { actions: ['agent.reset'], target: 'bound' } });
    const binding = bind('agent', DISPATCHER);
    // The Dispatcher's connected grant is broader; ordinary default excludes it.
    await assertParity(buildToolName(binding, 'clear_agent'), {}, caller === 'dispatcher' ? allowed()
      : noGrant('agent.reset', 'the Dispatcher'), handler);
  });

  it.each(['taken-over', 'not-ready'] as const)('Browser %s: a listed, granted call can still be refused by the real handler', async state => {
    setupCaller(CALLERS[0]);
    registerBrowserTools();
    const binding = bind('browser');
    if (state === 'taken-over') setBrowserTakenOver(PEER, true);
    await assertParity(buildToolName(binding, 'screenshot'), {}, { listed: true, layer: 'handler',
      message: state === 'taken-over' ? 'User has taken over this Browser tab; agent control is paused until Hand back.' : 'Browser widget not found or not ready' });
  });

  it('canvas pane targeting: zero grants do not authorize another agent’s panel', async () => {
    setupCaller(CALLERS[0]);
    registerPaneTools();
    await assertParity('pane_state', { agent: PEER }, { listed: true, layer: 'handler', message: JSON.stringify({
      code: 'PANE_REQUEST_REFUSED', message: 'Only the calling agent’s own panel is allowed; targeting arguments refused',
    }) });
  });

  it('Browser panel ownership is rechecked by the real handler even with a binding and grant', async () => {
    setupCaller(CALLERS[0]);
    registerBrowserTools();
    const binding = bind('browser', `panel-browser:${PEER}:fixture-tab`);
    const name = buildToolName(binding, 'screenshot');
    expect(getScopedToolList(CALLER).some(t => t.name === name)).toBe(true);
    await expect(callTool(CALLER, name, {})).rejects.toEqual(new Error('Panel Browser belongs to another agent'));
    expect(askFirstModule.askFirst).not.toHaveBeenCalled();
  });

  it('a retired binding name cannot call a new connection to the same target', async () => {
    setupCaller(CALLERS[0]);
    const handler = vi.fn(async () => OK);
    registerToolTemplate('agent', 'get_status', DEFINITION, handler, { grant: { actions: ['agent.read'], target: 'bound' } });
    const original = bind('agent');
    const name = buildToolName(original, 'get_status');
    bindingManager.unbind(CALLER, PEER);
    const replacement = bind('agent');
    expect(buildToolName(replacement, 'get_status')).not.toBe(name);
    await assertParity(name, {}, { listed: false, layer: 'wire-ownership', reason: 'no_binding',
      message: `No connection found for target: ${buildToolKey(original)}` }, handler);
  });

  it('the evaluator’s fixed self-raise reason is retained behind the registry no_grant code', async () => {
    setupCaller(CALLERS[0]);
    const handler = vi.fn(async () => OK);
    const grant: ToolGrant = { actions: ['agent.grant'], target: 'self' };
    setMode('agent.grant', { kind: 'self' }, 'allow');
    registerGlobalTool('parity_self_raise', DEFINITION, handler, { grant });
    const message = "You can't change your own Clubhouse permissions or Access. Ask the user if you need it.";
    expect(checkToolGrant(CALLER, grant, {})).toEqual({ ok: false, reason: 'raise_self', message,
      action: 'agent.grant', targetKind: 'agent' });
    await assertParity('parity_self_raise', {}, { listed: false, layer: 'grant-evaluator', reason: 'no_grant', message }, handler);
  });

  it('OR groups use the first group’s exact refusal message only when all groups are off', async () => {
    setupCaller(CALLERS.find(c => c.name === 'dispatcher-chat')!);
    const handler = vi.fn(async () => OK);
    registerGlobalTool('parity_or', DEFINITION, handler, { group: ['orchestration', 'dispatcherChat'], grant: [] });
    await assertParity('parity_or', {}, allowed(), handler);
    handler.mockClear();
    fixture.dispatcherOn = false;
    invalidateToolListCache();
    await assertParity('parity_or', {}, { listed: false, layer: 'tool-group', reason: 'group_off', message: ORCHESTRATION_OFF_MESSAGE }, handler);
  });

  it('retained handoff participation opens only the handoffs group', async () => {
    setupCaller(CALLERS[0]);
    const handler = vi.fn(async () => OK);
    registerGlobalTool('parity_handoff', DEFINITION, handler, { group: 'handoffs', grant: [] });
    await assertParity('parity_handoff', {}, { listed: false, layer: 'tool-group', reason: 'group_off', message: GROUPS.handoffs.message }, handler);
    setHandoffParticipantCheck(id => id === CALLER);
    await assertParity('parity_handoff', {}, allowed(), handler);
  });
});

// Independent literals, rather than deriving expected permissions from the
// production sets under test. A changed transport tool set needs disposition.
const ORDINARY_REMOTE_TOOLS = ['get_status', 'read_output', 'check_connectivity', 'send_message', 'send_file', 'clear_agent', 'compact_agent', 'wake_agent'] as const;
const CONTROLLER_REMOTE_TOOLS = ['add_project', 'preview_close_project', 'close_project', 'get_status', 'check_connectivity', 'send_message', 'send_file', 'hand_off_request'] as const;
const MANAGEMENT_REMOTE_TOOLS = ['set_agent_context_window', 'create_managed_agent', 'set_agent_setup', 'restart_agent', 'delete_agent', 'update_agent', 'update_project', 'sleep_remote_agent', 'preview_remote_agent_provider', 'change_remote_agent_provider'] as const;
const READ_REMOTE_TOOLS = ['list_agents', 'list_handoffs', 'list_pending_approvals', 'list_projects', 'inspect_helper', 'read_provider_usage'] as const;
const SETUP_REMOTE_TOOLS = ['read_agent_config', 'read_settings', 'list_settings'] as const;
const REMOTE_TOOLS = [...new Set<string>([
  ...ORDINARY_REMOTE_TOOLS, ...CONTROLLER_REMOTE_TOOLS, ...MANAGEMENT_REMOTE_TOOLS,
  ...READ_REMOTE_TOOLS, ...SETUP_REMOTE_TOOLS, 'list_actions', 'sleep_agent', 'screenshot',
])];
type RemoteState = 'unwired' | 'reverse-only' | 'wired' | 'disabled' | 'controller' | 'peer-revoked' | 'old-pairing';
const REMOTE_STATES: readonly RemoteState[] = ['unwired', 'reverse-only', 'wired', 'disabled', 'controller', 'peer-revoked', 'old-pairing'];
type Recipient = 'agent' | 'dispatcher' | 'dispatcher-off';
interface RemoteExpected {
  layer: string; error?: string; message?: string;
  delivery?: { state: 'refused' | 'retry_later'; reason: string };
}
function remoteExpected(tool: string, recipient: Recipient, state: RemoteState): RemoteExpected {
  if (state === 'peer-revoked') return { layer: 'Annex membership', error: 'peer_revoked', message: 'That computer is not authorized in this Annex Network.' };
  if (state === 'old-pairing') return { layer: 'Annex pairing', error: 'pairing_changed', message: 'That delivery belongs to an earlier network pairing.' };
  if (tool === 'list_actions') return { layer: 'Annex dedicated route', error: 'tool_not_allowed', message: 'Actions inventories require the dedicated read route.' };
  if ((READ_REMOTE_TOOLS as readonly string[]).includes(tool)) return { layer: 'Annex dedicated route', error: 'tool_not_allowed', message: 'Dispatcher reads require the dedicated read route.' };
  const connected = state === 'wired' || state === 'disabled' || state === 'controller';
  if ((SETUP_REMOTE_TOOLS as readonly string[]).includes(tool)) {
    if (!connected) return { layer: 'Annex direction', error: 'not_connected', message: 'That agent is not connected to you on its computer.' };
    if (state === 'disabled') return { layer: 'Annex configuration switch', error: 'tool_denied', message: 'Configuration reads are off on this connection.' };
    return { layer: 'configuration handler' };
  }
  const dispatcher = recipient !== 'agent';
  const tools: readonly string[] = dispatcher ? [...CONTROLLER_REMOTE_TOOLS, ...MANAGEMENT_REMOTE_TOOLS] : ORDINARY_REMOTE_TOOLS;
  if (!tools.includes(tool)) return { layer: 'Annex target tool set', error: 'tool_not_allowed', message: `${tool} can't be used from another computer for that target.` };
  if (recipient === 'dispatcher-off') return { layer: 'Annex Dispatcher availability', error: 'dispatcher_off', message: "That computer's Dispatcher is off. A person turns it on there. Nothing ran." };
  if (!dispatcher && !connected) return { layer: 'Annex direction', error: 'not_connected', message: 'That agent is not connected to you on its computer.' };
  if (!dispatcher && state === 'disabled') return { layer: 'Annex direction switch', error: 'tool_denied', message: `${tool} is turned off on this connection.` };
  if (state === 'controller' && ![...CONTROLLER_REMOTE_TOOLS, ...MANAGEMENT_REMOTE_TOOLS].some(t => t === tool)) {
    return { layer: 'Annex controller fixed tool set', error: 'tool_denied', message: 'That tool is fixed off on controller connections.' };
  }
  if ((MANAGEMENT_REMOTE_TOOLS as readonly string[]).includes(tool) && state !== 'controller') {
    return { layer: 'Annex controller identity', error: 'tool_not_allowed', message: "Management runs only on this computer's Dispatcher, over its controller connection." };
  }
  if (dispatcher) {
    if (state !== 'controller') return { layer: 'production federation receiver direction',
      message: 'That controller is not connected through this computer’s Annex Network membership.',
      delivery: { state: 'refused', reason: 'not_connected' } };
    if (tool === 'hand_off_request') return { layer: 'production federation request owner',
      message: 'Federated requests are starting. Retry shortly.', delivery: { state: 'retry_later', reason: 'starting' } };
    // These rows intentionally omit arguments. The production receiver, not an
    // always-successful stand-in, reaches these real registry/control refusals.
    const missingControlArgs: Record<string, string> = {
      sleep_remote_agent: 'Give agent and force only.',
      preview_remote_agent_provider: 'Give agent and provider, contractVersion, model, effort, requireHandoff, handoffId only.',
      change_remote_agent_provider: 'Give agent and provider, expectedState, contractVersion, model, effort, requireHandoff, handoffId, reason, resetsAt, bootstrap only.',
      close_project: 'Missing required argument: projectId',
    };
    if (missingControlArgs[tool]) return { layer: 'production recipient argument check',
      message: missingControlArgs[tool], delivery: { state: 'refused', reason: 'invalid_args' } };
  }
  // The ordinary wake recipient needs its separate host-owned grant receiver,
  // even after connection and tool-set admission. This fixture supplies none.
  if (!dispatcher && tool === 'wake_agent') return { layer: 'Annex wake host', error: 'wake_grants_unavailable', message: 'This wake is unavailable or no longer authorized. Nothing was started.' };
  return { layer: dispatcher ? 'Dispatcher handler' : 'agent handler' };
}

function memoryDeliveries(): AnnexDeliveryStore {
  let file: DeliveryFile = { version: 1, outbox: [], inbox: [], deliveries: [] };
  return {
    get: () => structuredClone(file),
    update: async (change, _now, precondition) => {
      await precondition?.prepare();
      precondition?.check();
      const next = structuredClone(file);
      change(next);
      file = next;
    },
    clearForTesting: async () => { file = { version: 1, outbox: [], inbox: [], deliveries: [] }; },
  };
}

type DispatcherAdmission = 'verified-controller' | 'unverified-controller' | 'unlearned-controller'
  | 'news-direction' | 'missing-news-direction' | 'request-limit';

/** Real request-limit evaluator; only storage and effects are in memory. */
function memoryRequests(paused: boolean) {
  let file: FederationRequestFile = { version: 1, requests: [], crossings: {},
    paused: paused ? { [OTHER_MACHINE]: 'Retained host controller limit pause' } : {} };
  const store: FederationRequestStore = {
    get: () => structuredClone(file),
    update: async (change, current = () => true) => {
      if (!current()) throw new Error('Parity request-store authority changed');
      const next = structuredClone(file);
      change(next);
      file = next;
    },
  };
  return createFederatedRequests({
    store, now: () => Date.now(),
    self: () => ({ machineId: SELF_MACHINE, machineName: 'This computer', agentId: PEER, agentName: 'Dispatcher' }),
    epoch: () => ({ sender: 'self-epoch', receiver: 'peer-epoch' }),
    authorized: (machine, agentId, epoch) => machine === OTHER_MACHINE
      && epoch.sender === 'self-epoch' && epoch.receiver === 'peer-epoch'
      && federation.remoteFederationController(machine)?.agentId === agentId
      && !!federationDirection({ agentId, machineId: machine }, { agentId: PEER }),
    send: async () => { throw new Error('Parity request evaluator must never send'); },
    delivery: () => undefined,
    createLocal: async () => { throw new Error('Parity request evaluator must never create work'); },
    present: async () => { throw new Error('Parity request evaluator must never present work'); },
    recordLimit: () => {}, record: () => {},
  });
}

function setupNetwork(state: RemoteState, tool: string, recipient: Recipient,
  admission: DispatcherAdmission = 'verified-controller') {
  vi.spyOn(annexIdentity, 'getIdentity').mockReturnValue({ fingerprint: SELF_MACHINE,
    publicKey: 'inert-public-key', privateKey: 'inert-private-key', createdAt: '2026-01-01' });
  vi.spyOn(networkMembership, 'ownPairing').mockReturnValue({ id: 'self-epoch', joinedAt: '2026-01-01' });
  vi.spyOn(annexPeers, 'listPeers').mockReturnValue(state === 'peer-revoked' ? [] : [{
    fingerprint: OTHER_MACHINE, publicKey: 'inert-peer-key', tlsCertificateFingerprint: 'inert-pin',
    alias: 'Parity computer', icon: 'computer', color: 'blue', pairedAt: '2026-01-01', lastSeen: '2026-01-01',
    role: 'member', kind: 'desktop', pairingId: 'peer-epoch',
  }]);
  const from = { agentId: CALLER, machineId: OTHER_MACHINE }, to = { agentId: PEER };
  const direction: ConnectionDirection = { from, to, disabledTools: state === 'disabled' ? [tool] : [],
    link: { createdAt: '2026-01-01' }, updatedAt: '2026-01-01' };
  vi.spyOn(connectionStore, 'connectionAuthority').mockImplementation((source, target) => {
    if (source.agentId === CALLER && source.machineId === OTHER_MACHINE && target.agentId === PEER && !target.machineId) {
      return state === 'wired' || state === 'disabled' || state === 'controller' ? direction : undefined;
    }
    if (state === 'reverse-only' && source.agentId === PEER && target.agentId === CALLER && target.machineId === OTHER_MACHINE) {
      return { ...direction, from: source, to: target };
    }
    return undefined;
  });
  // One process models two host views: the sender lists PEER's publication,
  // while the recipient verifies CALLER's publication. A name is not authority.
  let receiving = false;
  const verified = admission === 'verified-controller' || admission === 'request-limit';
  vi.spyOn(federation, 'remoteFederationController').mockImplementation(() => {
    if (!receiving) return recipient === 'agent' ? undefined
      : { agentId: PEER, name: 'Dispatcher', enabled: recipient === 'dispatcher' };
    return admission === 'unlearned-controller' ? undefined
      : { agentId: verified ? CALLER : 'other-published-controller', name: 'Dispatcher', enabled: true };
  });
  cleanups.push(setFederationLookup((source, target) => state === 'controller'
    && source.agentId === CALLER && target.agentId === PEER
    && (!source.machineId || verified)
    ? { ...direction, from: source, to: target } : undefined));
  cleanups.push(setFederationMessageLookup((source, target) => admission === 'news-direction'
    && source.agentId === CALLER && source.machineId === OTHER_MACHINE && target.agentId === PEER
    ? { ...direction, from: source, to: target } : undefined));
  vi.spyOn(dispatcherService, 'getDispatcherAgentId').mockReturnValue(recipient === 'agent' ? null : PEER);
  fixture.dispatcherOn = recipient !== 'dispatcher-off';
  if (recipient !== 'agent') {
    setMcpCaller(PEER, PROJECT, {});
    setDispatcherAgent(PEER, true);
  }
  const requests = memoryRequests(admission === 'request-limit');
  // Other rows leave the real request-service lifecycle unstarted, so an
  // authorized handoff honestly defers with its production "starting" reply.
  // The pause case installs the real evaluator over a retained in-memory limit.
  if (admission === 'request-limit') vi.spyOn(federationRuntime, 'federatedRequests').mockReturnValue(requests);
  const transport: AgentCallTransport = {
    connected: () => true,
    supportsDurableDelivery: async () => true,
    machineName: () => 'Parity computer',
    onConnected: () => () => {},
    post: vi.fn(async () => { throw new Error('Parity tests must never send transport requests'); }),
  };
  const run = vi.fn(async () => OK), effect = vi.fn(async () => OK), read = vi.fn(async () => OK);
  // The broad transport matrix uses zero-action effect probes after receiver
  // admission. Management still enters the real registry and remote authority
  // scope; the separately pinned project.add rows below exercise actual local
  // declarations, target resolution, grants and Ask before the inert effect.
  if (['add_project', 'preview_close_project', 'close_project', ...MANAGEMENT_REMOTE_TOOLS].some(t => t === tool)) {
    registerGlobalTool(tool, tool === 'close_project' ? { ...DEFINITION,
      inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
    } : DEFINITION, effect, { group: tool === 'set_agent_context_window' ? 'agentConfiguration' : 'dispatcher', grant: [] });
  }
  const receive = async (body: unknown): Promise<AgentCallOutcome> => {
    receiving = true;
    try { return await receiveAgentCall(OTHER_MACHINE, body); }
    finally { receiving = false; }
  };
  cleanups.push(startAgentCalls({ transport, deliveryStore: memoryDeliveries(),
    runTool: run, describeLocalAgent: async () => ({ name: 'Parity recipient' }),
    configReader: { isDispatcher: () => state === 'controller', read },
    remoteDispatcher: federationReceiver,
  }));
  return { run, effect, read, transport, receive, requests };
}

describe('cross-computer listing and the real receiving host admission', () => {
  const senderRows = CALLERS.flatMap(caller => WIRE_TOOLS.filter(tool => tool.kind === 'agent').flatMap(tool =>
    MODES.map(mode => ({ caller, tool, mode, label: `${caller.name} / ${tool.suffix} / sender grant=${mode}` }))));
  it.each(senderRows)('$label: sender grants run before forwarding to another computer', async ({ caller, tool, mode }) => {
    setupCaller(caller);
    // The transport boundary is inert here; the separate recipient matrix below
    // exercises real Annex admission rather than trusting this forwarding spy.
    const forward = vi.spyOn(annexCalls, 'forwardAgentCall').mockResolvedValue(OK);
    const local = vi.fn(async () => OK);
    registerToolTemplate('agent', tool.suffix, DEFINITION, local, { grant: tool.grant });
    const binding = bind('agent', `${PEER}@${OTHER_MACHINE}`);
    setMode(tool.action, tool.target, mode);
    const scribeWrite = (caller.name === 'scribe' || caller.name === 'scribe-judge') && tool.action !== 'agent.read';
    await assertParity(buildToolName(binding, tool.suffix), {}, caller.closed ? callerRefusal
      : grantExpected(scribeWrite ? 'off' : mode, tool.action, tool.where), forward, tool.action, tool.where);
    expect(local).not.toHaveBeenCalled();
  });

  it('pins ordinary/controller/management/dedicated-read tool sets independently', () => {
    expect([...AGENT_CALL_TOOLS].sort()).toEqual([...ORDINARY_REMOTE_TOOLS].sort());
    expect([...FEDERATION_TOOLS].sort()).toEqual([...CONTROLLER_REMOTE_TOOLS].sort());
    expect([...FEDERATION_MANAGEMENT_TOOLS].sort()).toEqual([...MANAGEMENT_REMOTE_TOOLS].sort());
    expect([...FEDERATION_READ_TOOLS].sort()).toEqual([...READ_REMOTE_TOOLS].sort());
    expect(FEDERATION_DISABLED_TOOLS).toEqual(['read_output', 'clear_agent', 'compact_agent', 'wake_agent']);
    for (const tool of REMOTE_TOOLS) expect(federationCallable(tool), tool).toBe(
      [...CONTROLLER_REMOTE_TOOLS, ...MANAGEMENT_REMOTE_TOOLS].some(t => t === tool));
  });

  // The sender lists its own wire; the recipient has NO sender binding. Invoke
  // its real receiveAgentCall entrypoint directly, as the HTTP adapter would,
  // so direction/controller refusals cannot be replaced by a fake forwarder.
  // Dispatcher rows continue into the production federationReceiver; only the
  // final handlers and delivery/request stores are inert.
  const recipients: readonly Recipient[] = ['agent', 'dispatcher', 'dispatcher-off'];
  const rows = REMOTE_TOOLS.flatMap(tool => recipients.flatMap(recipient => REMOTE_STATES.map(state =>
    ({ tool, recipient, state, label: `${tool} / recipient=${recipient} / ${state}` }))));
  it.each(rows)('$label', async ({ tool, recipient, state }) => {
    setupCaller(CALLERS[0]);
    const network = setupNetwork(state, tool, recipient);
    registerToolTemplate('agent', tool, DEFINITION, network.effect, { grant: [] });
    const binding = bind('agent', `${PEER}@${OTHER_MACHINE}`);
    const name = buildToolName(binding, tool);
    // An ordinary/news wire to a published remote controller lists only news.
    // A verified controller direction retains the full template. Recipient-side
    // Off/unwired/pairing changes need not yet be reflected in a sender's list.
    const listed = recipient === 'agent' || state === 'controller' || tool === 'send_message' || tool === 'send_file';
    expect(getScopedToolList(CALLER).some(t => t.name === name), `${name}: sender listing`).toBe(listed);
    const body = { v: AGENT_CALL_VERSION, callId: 'parity-remote-call', from: { agentId: CALLER, name: 'Parity sender' },
      to: PEER, tool, args: {}, ...(state === 'old-pairing' && { epoch: { sender: 'retired-peer', receiver: 'self-epoch' } }) };
    const outcome = await network.receive(body);
    const expected = remoteExpected(tool, recipient, state);
    if (expected.error) {
      expect(outcome, expected.layer).toEqual({ status: 403, error: expected.error, message: expected.message });
      expect(network.run).not.toHaveBeenCalled();
      expect(network.effect).not.toHaveBeenCalled();
      expect(network.read).not.toHaveBeenCalled();
    } else if (expected.delivery) {
      expect(outcome, expected.layer).toMatchObject({ result: { isError: true,
        content: [{ type: 'text', text: expected.message }] }, delivery: expected.delivery });
      expect(network.run).not.toHaveBeenCalled();
      expect(network.effect).not.toHaveBeenCalled();
      expect(network.read).not.toHaveBeenCalled();
    } else {
      expect(outcome, expected.layer).toMatchObject({ result: OK });
      expect(network.run.mock.calls.length).toBe(expected.layer === 'agent handler' ? 1 : 0);
      expect(network.effect.mock.calls.length).toBe(expected.layer === 'Dispatcher handler' ? 1 : 0);
      expect(network.read.mock.calls.length).toBe(expected.layer === 'configuration handler' ? 1 : 0);
    }
    expect(network.transport.post).not.toHaveBeenCalled();
    expect(askFirstModule.askFirst).not.toHaveBeenCalled();
  });

  const receiverStates: ReadonlyArray<{
    label: string; state: RemoteState; admission: DispatcherAdmission;
  }> = [
    { label: 'no incoming controller wire', state: 'unwired', admission: 'verified-controller' },
    { label: 'only the reverse wire', state: 'reverse-only', admission: 'verified-controller' },
    { label: 'ordinary wire from an unverified controller', state: 'wired', admission: 'unverified-controller' },
    { label: 'member news direction missing', state: 'wired', admission: 'missing-news-direction' },
    { label: 'sending controller not learned yet', state: 'unwired', admission: 'unlearned-controller' },
    { label: 'member news direction verified', state: 'wired', admission: 'news-direction' },
    { label: 'retained request limit pause', state: 'controller', admission: 'request-limit' },
    { label: 'controller identity and direction verified', state: 'controller', admission: 'verified-controller' },
  ];
  const receiverRows = receiverStates.flatMap(state => ['get_status', 'send_message', 'add_project'].map(tool => ({ ...state, tool })));
  it.each(receiverRows)('$tool / $label: production Dispatcher authorization behind Annex dispatch', async ({ state, admission, tool }) => {
    setupCaller(CALLERS[0]);
    const network = setupNetwork(state, tool, 'dispatcher', admission);
    registerToolTemplate('agent', tool, DEFINITION, network.effect, { grant: [] });
    const binding = bind('agent', `${PEER}@${OTHER_MACHINE}`);
    expect(getScopedToolList(CALLER).some(t => t.name === buildToolName(binding, tool)))
      .toBe(state === 'controller' || tool === 'send_message');
    const outcome = await network.receive({ v: AGENT_CALL_VERSION, callId: 'production-receiver-admission',
      from: { agentId: CALLER, name: 'Parity sender' }, to: PEER, tool, args: {} });
    const allowed = admission === 'news-direction' ? tool === 'send_message'
      : state === 'controller' && (admission !== 'request-limit' || tool === 'get_status');
    if (allowed) expect(outcome).toMatchObject({ result: OK, delivery: { state: 'delivered' } });
    else {
      const waiting = admission === 'unlearned-controller';
      const paused = admission === 'request-limit';
      expect(outcome).toMatchObject({ result: { isError: true, content: [{ type: 'text', text: waiting
        ? 'This computer has not learned the sending controller yet.'
        : paused ? 'This controller connection is paused after a fixed limit was reached.'
          : 'That controller is not connected through this computer’s Annex Network membership.' }] },
      delivery: { state: waiting ? 'retry_later' : 'refused', reason: waiting ? 'target_not_ready' : paused ? 'controller_link_paused' : 'not_connected' } });
    }
    expect(network.effect.mock.calls.length).toBe(allowed ? 1 : 0);
    expect(network.run).not.toHaveBeenCalled();
    expect(network.read).not.toHaveBeenCalled();
    expect(network.transport.post).not.toHaveBeenCalled();
    expect(askFirstModule.askFirst).not.toHaveBeenCalled();
    if (admission === 'request-limit') expect(network.requests.allowed(OTHER_MACHINE, {}, tool)).toBe(false);
  });

  it('a stale controller direction cannot bypass the production management identity recheck', async () => {
    setupCaller(CALLERS[0]);
    const network = setupNetwork('controller', 'add_project', 'dispatcher');
    registerToolTemplate('agent', 'add_project', DEFINITION, network.effect, { grant: [] });
    const binding = bind('agent', `${PEER}@${OTHER_MACHINE}`);
    expect(getScopedToolList(CALLER).some(t => t.name === buildToolName(binding, 'add_project'))).toBe(true);
    // The host publication changed while a previously derived direction remains.
    vi.mocked(federation.remoteFederationController).mockReturnValue({ agentId: 'replacement-controller', name: 'Dispatcher', enabled: true });
    expect(await network.receive({ v: AGENT_CALL_VERSION, callId: 'retired-controller',
      from: { agentId: CALLER, name: 'Parity sender' }, to: PEER, tool: 'add_project', args: {} }))
      .toMatchObject({ result: { isError: true, content: [{ type: 'text',
        text: 'The calling Dispatcher changed before this call ran. Nothing ran.',
      }] }, delivery: { state: 'refused', reason: 'authorization_revoked' } });
    expect(network.effect).not.toHaveBeenCalled();
    expect(network.transport.post).not.toHaveBeenCalled();
    expect(askFirstModule.askFirst).not.toHaveBeenCalled();
  });

  it('a verified member news direction cannot authorize forwarded controller news', async () => {
    setupCaller(CALLERS[0]);
    const network = setupNetwork('wired', 'send_message', 'dispatcher', 'news-direction');
    registerToolTemplate('agent', 'send_message', DEFINITION, network.effect, { grant: [] });
    const binding = bind('agent', `${PEER}@${OTHER_MACHINE}`);
    expect(getScopedToolList(CALLER).some(t => t.name === buildToolName(binding, 'send_message'))).toBe(true);
    expect(await network.receive({ v: AGENT_CALL_VERSION, callId: 'untrusted-forwarded-news',
      from: { agentId: CALLER, name: 'Parity sender' }, to: PEER, tool: 'send_message', args: { news: {} } }))
      .toMatchObject({ result: { isError: true, content: [{ type: 'text',
        text: 'That controller is not connected through this computer’s Annex Network membership.',
      }] }, delivery: { state: 'refused', reason: 'not_connected' } });
    expect(network.effect).not.toHaveBeenCalled();
    expect(network.transport.post).not.toHaveBeenCalled();
    expect(askFirstModule.askFirst).not.toHaveBeenCalled();
  });

  it.each(MODES)('recipient project.add=%s: production receiver uses local grants and Ask before effects', async mode => {
    setupCaller(CALLERS[0]);
    const network = setupNetwork('controller', 'add_project', 'dispatcher');
    const args = { path: fixture.dir };
    // Same declaration as registerProjectAddTools (pinned to startup above).
    // Only adding the project is inert; argument resolution, local Dispatcher
    // identity, evaluator, registry refusal and remote authority are real.
    registerGlobalTool('add_project', { ...DEFINITION, inputSchema: { type: 'object',
      properties: { path: { type: 'string' } }, required: ['path'] } }, network.effect,
    { group: 'dispatcher', grant: ADD_PROJECT_GRANT });
    fixture.changes.set(PEER, { changes: [{ action: 'project.add', target: { kind: 'project', project: 'any' }, mode }] });
    invalidateToolListCache();
    registerToolTemplate('agent', 'add_project', DEFINITION, network.effect, { grant: [] });
    const binding = bind('agent', `${PEER}@${OTHER_MACHINE}`);
    expect(getScopedToolList(CALLER).some(t => t.name === buildToolName(binding, 'add_project'))).toBe(true);
    // Listing has no path to resolve. Even Off is decided at call time here.
    expect(getScopedToolList(PEER).some(t => t.name === 'add_project')).toBe(true);
    const outcome = await network.receive({ v: AGENT_CALL_VERSION, callId: 'recipient-grant',
      from: { agentId: CALLER, name: 'Parity sender' }, to: PEER, tool: 'add_project', args });
    if (mode === 'allow') expect(outcome).toMatchObject({ result: OK, delivery: { state: 'delivered' } });
    else expect(outcome).toMatchObject({ result: { isError: true, content: [{ type: 'text',
      text: mode === 'ask' ? ASK_MESSAGE : "You don't have the Clubhouse permission project.add on projects. Only the user can grant it; ask them if you need it.",
    }] }, delivery: { state: 'refused', reason: mode === 'ask' ? 'ask_first' : 'no_grant' } });
    expect(network.effect.mock.calls.length).toBe(mode === 'allow' ? 1 : 0);
    if (mode === 'allow') expect(network.effect).toHaveBeenCalledWith(PEER, args);
    if (mode === 'ask') expect(askFirstModule.askFirst).toHaveBeenCalledWith(PEER, 'add_project', args,
      [{ action: 'project.add', where: 'projects' }], expect.any(String));
    else expect(askFirstModule.askFirst).not.toHaveBeenCalled();
    expect(network.run).not.toHaveBeenCalled();
    expect(network.transport.post).not.toHaveBeenCalled();
  });

  it('Wake with a first prompt also needs the receiving direction’s send switch', async () => {
    setupCaller(CALLERS[0]);
    const network = setupNetwork('disabled', 'send_message', 'agent');
    registerToolTemplate('agent', 'wake_agent', DEFINITION, async () => OK, { grant: [] });
    const binding = bind('agent', `${PEER}@${OTHER_MACHINE}`);
    expect(getScopedToolList(CALLER).some(t => t.name === buildToolName(binding, 'wake_agent'))).toBe(true);
    expect(await network.receive({ v: AGENT_CALL_VERSION, callId: 'first-prompt',
      from: { agentId: CALLER, name: 'Parity sender' }, to: PEER, tool: 'wake_agent', args: { message: 'Inert prompt' } }))
      .toEqual({ status: 403, error: 'tool_denied', message: 'Sending a first prompt is turned off on this connection.' });
    expect(network.run).not.toHaveBeenCalled();
    expect(network.transport.post).not.toHaveBeenCalled();
  });
});
