import { connectionReadDecision, applyGrantChanges, withTemplateGrants, type AgentGrantChanges } from '../../../shared/agent-grant-changes';
import { defaultGrants, type GrantCallerFacts } from '../../../shared/default-grants';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The stores it writes (connections, grants) go to a userData folder of each test's own,
// not the one test files share, so files running in parallel can't race on them.
const userData = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>();
  return { ...actual, app: { ...actual.app, getPath: (name: string) => (name === 'userData' && userData.dir ? userData.dir : actual.app.getPath(name)) } };
});

vi.mock('../plugin-manifest-registry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../plugin-manifest-registry')>(),
  getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })),
}));
const dispatcherSettings = vi.hoisted(() => ({ enabled: true }));
vi.mock('../dispatcher/dispatcher-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => dispatcherSettings.enabled,
}));
const annexIdentityMock = vi.hoisted(() => ({
  identity: null as { fingerprint: string } | null,
  getIdentity: vi.fn(() => annexIdentityMock.identity),
}));
vi.mock('../annex-identity', async (importOriginal) => ({
  ...await importOriginal<typeof import('../annex-identity')>(),
  getIdentity: () => annexIdentityMock.getIdentity(),
}));

import {
  buildToolName, callTool, getScopedToolList, listToolGrants, refusalReasonOf, registerToolTemplate,
  setHandoffParticipantCheck, _resetForTesting, type RegisteredToolGrant,
} from './tool-registry';
import { agentRegistry } from '../agent-registry';
import { registerClubhouseMcpTools } from './tools/register-all';
import { bindingManager } from './binding-manager';
import {
  AGENT_CALL_TOOLS, callerGrants, capToHeld, capToHolder, checkActionsCaller, checkDeleteAgentsTarget, checkGrantRequestCaller, checkHelperTransferCaller,
  checkIncomingConfigurationRead, checkIncomingRemoteTool, checkLocalOnlyTool, checkPaneSurface, checkRemoteToolRoute,
  checkSelfTarget, checkToolGrant, checkToolGrantWithEvidence, checkWireToolGrant, connectionReadEvidence, connectionToolOff, connectionWakeOn, decideGrant,
  dispatcherControlOff, groupMemberToolOff, groupOffersDispatcherActions, holdsGrant, isConfigurationReadTool, isGroupMember, isListable, isRemoteDispatcherNewsTool,
  keepsFirstToolList, outgoingRemoteToolRefusal, prefersCallWireTool, registerActionOwnerLookup, remoteDirectionPermits, setDispatcherConnectionCheck, toolGroupAllows, toolGroupRefusal,
  whereText, wireToolEligible, type IncomingRemoteCall, type ToolGroup, type ToolGroups,
} from './grant-check';
import * as agentGrantsStore from '../agent-grants-store';
import { updateAgentGrantChanges } from '../agent-grants-store';
import * as connectionGrantsStore from '../connection-grants-store';
import { setConnectionTools } from '../connection-grants-store';
import { resetAllSettingsStoresForTests } from '../settings-store';
import { setMcpCaller, setMcpCallerQuick, _resetMcpCallGateForTesting } from './mcp-call-gate';
import { onOrchestrationGateChange, setOrchestrationEnabled, isOrchestrationEnabled, isCrossProjectEnabled, _resetOrchestrationGateForTesting } from './orchestration-gate';
import { setDispatcherIdLookup, setDispatcherAgent, setDispatcherChatAgent, isDispatcherAgent, isTrackedDispatcher, _resetDispatcherGateForTesting } from './dispatcher-gate';
import { GROUP_PROJECT_PRIVILEGED_TOOL_SUFFIXES } from '../../../shared/group-project-permissions';
import type { GrantChange } from '../../../shared/agent-grant-changes';

/** Lead and admin of one group project, as a person grants them (#3360). */
function leadAndAdmin(groupProjectId: string): GrantChange[] {
  return (['group_project.lead', 'group_project.admin'] as const).map((action) => ({ action, target: { kind: 'group_project', id: groupProjectId }, mode: 'allow' }));
}
import { toolGrantDeclarations, type ToolGrant, type ToolGrantDeclaration } from './tool-grants';
import { GRANT_REFUSAL_MESSAGES, type Grant, type GrantCaller, type GrantCallTarget, type GrantSource } from '../../../shared/agent-grants';
import { ORCHESTRATION_OFF_MESSAGE, CROSS_PROJECT_OFF_MESSAGE } from '../../../shared/orchestration-policy';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import * as orchestrators from '../../orchestrators';
import { registerBuiltinProviders } from '../../orchestrators';

/**
 * The parity suite (#2968): for every tool the app registers, every kind of
 * caller against every kind of target, the outcome before the grant check
 * (tool groups, wires, group admin) and after it. Only the epic's two gap
 * fixes may differ.
 */

beforeEach(() => {
  dispatcherSettings.enabled = true;
  annexIdentityMock.identity = null;
  annexIdentityMock.getIdentity.mockClear();
  userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-check-'));
  resetAllSettingsStoresForTests();
});
afterEach(() => {
  dispatcherSettings.enabled = true;
  annexIdentityMock.identity = null;
  resetAllSettingsStoresForTests();
  removeTestTempDirSync(userData.dir);
  userData.dir = '';
});

const PROJECT = '/p';
type Caller = 'plain' | 'orchestrator' | 'helper' | 'dispatcher';
const CALLERS: Caller[] = ['plain', 'orchestrator', 'helper', 'dispatcher'];

describe('tool group grants', () => {
  it('allows an open group and refuses a closed group with its exact reason and message', () => {
    const agentId = 'group-caller';
    expect(toolGroupAllows(agentId, undefined)).toBe(true);
    expect(toolGroupAllows(agentId, 'agentPanel')).toBe(true);
    expect(toolGroupAllows(agentId, 'orchestration')).toBe(false);
    expect(toolGroupRefusal('orchestration')).toEqual({
      reason: 'group_off', message: ORCHESTRATION_OFF_MESSAGE,
    });
  });

  it('allows any open group in an OR list and uses the first group’s message when all are closed', () => {
    const agentId = 'group-caller';
    const closed = ['orchestration', 'dispatcher'] as const;
    expect(toolGroupAllows(agentId, ['orchestration', 'agentPanel'])).toBe(true);
    expect(toolGroupAllows(agentId, closed)).toBe(false);
    expect(toolGroupRefusal(closed)).toEqual({
      reason: 'group_off', message: ORCHESTRATION_OFF_MESSAGE,
    });
    expect(toolGroupRefusal(['dispatcher', 'orchestration'])).toEqual({
      reason: 'group_off', message: 'Only the Dispatcher can use this tool.',
    });
  });

  it('detects keepsFirstToolList and prefersCallWireTool from capabilities or provider descriptor fallback', () => {
    expect(keepsFirstToolList('unregistered')).toBe(false);
    expect(prefersCallWireTool('unregistered')).toBe(false);

    const spy = vi.spyOn(orchestrators, 'getProvider');
    try {
      agentRegistry.register('agy-agent', { projectPath: PROJECT, orchestrator: ANTIGRAVITY_PROVIDER_ID, runtime: 'chat' });
      agentRegistry.register('claude-agent', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });

      // Descriptor fallback when provider capabilities do not specify prefersCallWireTool.
      spy.mockReturnValue(undefined);
      expect(prefersCallWireTool('agy-agent')).toBe(true);
      expect(prefersCallWireTool('claude-agent')).toBe(false);
      expect(toolGroupAllows('agy-agent', 'fixedToolList')).toBe(true);
      expect(toolGroupAllows('claude-agent', 'fixedToolList')).toBe(false);

      // Explicit capability false overrides descriptor true.
      spy.mockReturnValue({ getCapabilities: () => ({ prefersCallWireTool: false, ignoresToolListChanged: false }) } as never);
      expect(prefersCallWireTool('agy-agent')).toBe(false);
      expect(toolGroupAllows('agy-agent', 'fixedToolList')).toBe(false);

      // Explicit capability true overrides descriptor false and opens fixedToolList without ignoresToolListChanged.
      spy.mockReturnValue({ getCapabilities: () => ({ prefersCallWireTool: true, ignoresToolListChanged: false }) } as never);
      expect(prefersCallWireTool('claude-agent')).toBe(true);
      expect(keepsFirstToolList('claude-agent')).toBe(false);
      expect(toolGroupAllows('claude-agent', 'fixedToolList')).toBe(true);
    } finally {
      spy.mockRestore();
      agentRegistry.untrack('agy-agent');
      agentRegistry.untrack('claude-agent');
    }
  });

  it('enforces all non-passive toolGroupGates across durable, quick, orchestrator, controller, chat, sleeping Dispatcher, and scribe roles', async () => {
    _resetMcpCallGateForTesting();
    _resetOrchestrationGateForTesting();
    _resetDispatcherGateForTesting();
    registerBuiltinProviders();
    try {
      setMcpCaller('durable', PROJECT, {});
      setMcpCallerQuick('quick', PROJECT);
      setMcpCaller('orch', PROJECT, {});
      setOrchestrationEnabled('orch', true, { crossProject: false });
      setMcpCaller('cross', PROJECT, {});
      setOrchestrationEnabled('cross', true, { crossProject: true });
      setMcpCaller('controller', PROJECT, {});
      setDispatcherAgent('controller', true);
      setMcpCaller('chat', PROJECT, {});
      setDispatcherChatAgent('chat', true);
      setOrchestrationEnabled('chat', true, { crossProject: true });
      setMcpCaller('scribe', PROJECT, { parentAgentId: 'controller', scribe: true });
      setOrchestrationEnabled('scribe', true, { crossProject: true });
      // Also test a tracked Dispatcher marked scribe (defensive !scribe check on dispatcher/dispatcherChat/etc.).
      setMcpCaller('scribe-ctrl', PROJECT, { parentAgentId: 'controller', scribe: true });
      setDispatcherAgent('scribe-ctrl', true);
      setMcpCaller('scribe-chat', PROJECT, { parentAgentId: 'controller', scribe: true });
      setDispatcherChatAgent('scribe-chat', true);

      // Default dispatcherConnected and handoffs fail closed before registration.
      expect(toolGroupAllows('durable', 'dispatcherConnected')).toBe(false);
      expect(toolGroupAllows('durable', 'handoffs')).toBe(false);

      // agentPanel
      expect(toolGroupAllows('durable', 'agentPanel')).toBe(true);
      expect(toolGroupAllows('chat', 'agentPanel')).toBe(true);
      expect(toolGroupAllows('controller', 'agentPanel')).toBe(false);
      expect(toolGroupAllows('scribe', 'agentPanel')).toBe(false);

      // agentDelivery
      expect(toolGroupAllows('durable', 'agentDelivery')).toBe(true);
      expect(toolGroupAllows('controller', 'agentDelivery')).toBe(true);
      expect(toolGroupAllows('chat', 'agentDelivery')).toBe(false);
      expect(toolGroupAllows('scribe', 'agentDelivery')).toBe(false);

      // agentMoveHandoff
      expect(toolGroupAllows('durable', 'agentMoveHandoff')).toBe(true);
      expect(toolGroupAllows('controller', 'agentMoveHandoff')).toBe(true);
      expect(toolGroupAllows('quick', 'agentMoveHandoff')).toBe(false);
      expect(toolGroupAllows('chat', 'agentMoveHandoff')).toBe(false);
      expect(toolGroupAllows('scribe', 'agentMoveHandoff')).toBe(false);

      // orchestration & crossProject
      expect(toolGroupAllows('durable', 'orchestration')).toBe(false);
      expect(toolGroupAllows('orch', 'orchestration')).toBe(true);
      expect(toolGroupAllows('controller', 'orchestration')).toBe(true);
      expect(toolGroupAllows('chat', 'orchestration')).toBe(false);
      expect(toolGroupAllows('scribe', 'orchestration')).toBe(false);

      expect(toolGroupAllows('durable', 'crossProject')).toBe(false);
      expect(toolGroupAllows('orch', 'crossProject')).toBe(false);
      expect(toolGroupAllows('cross', 'crossProject')).toBe(true);
      expect(toolGroupAllows('controller', 'crossProject')).toBe(true);
      expect(toolGroupAllows('chat', 'crossProject')).toBe(false);
      expect(toolGroupAllows('scribe', 'crossProject')).toBe(false);

      // dispatcher & dispatcherChat
      expect(toolGroupAllows('controller', 'dispatcher')).toBe(true);
      expect(toolGroupAllows('durable', 'dispatcher')).toBe(false);
      expect(toolGroupAllows('chat', 'dispatcher')).toBe(false);
      expect(toolGroupAllows('scribe-ctrl', 'dispatcher')).toBe(false);

      expect(toolGroupAllows('chat', 'dispatcherChat')).toBe(true);
      expect(toolGroupAllows('controller', 'dispatcherChat')).toBe(false);
      expect(toolGroupAllows('durable', 'dispatcherChat')).toBe(false);
      expect(toolGroupAllows('scribe-chat', 'dispatcherChat')).toBe(false);

      // agentConfiguration, annexPeerFetch, groupProjects
      for (const grp of ['agentConfiguration', 'annexPeerFetch', 'groupProjects'] as const) {
        expect(toolGroupAllows('durable', grp), `${grp}:durable`).toBe(true);
        expect(toolGroupAllows('controller', grp), `${grp}:controller`).toBe(true);
        expect(toolGroupAllows('chat', grp), `${grp}:chat`).toBe(false);
        expect(toolGroupAllows('scribe', grp), `${grp}:scribe`).toBe(false);
        expect(toolGroupAllows('scribe-ctrl', grp), `${grp}:scribe-ctrl`).toBe(false);
      }

      // actions
      expect(toolGroupAllows('durable', 'actions')).toBe(true);
      expect(toolGroupAllows('controller', 'actions')).toBe(true);
      expect(toolGroupAllows('quick', 'actions')).toBe(false);
      expect(toolGroupAllows('chat', 'actions')).toBe(false);
      expect(toolGroupAllows('scribe', 'actions')).toBe(false);
      expect(toolGroupAllows('scribe-ctrl', 'actions')).toBe(false);

      // scribe group
      expect(toolGroupAllows('scribe', 'scribe')).toBe(true);
      expect(toolGroupAllows('durable', 'scribe')).toBe(false);

      // handoffs (non-passive)
      expect(toolGroupAllows('durable', 'handoffs')).toBe(false);
      expect(toolGroupAllows('controller', 'handoffs')).toBe(true);
      setHandoffParticipantCheck((id) => id === 'durable' || id === 'scribe');
      expect(toolGroupAllows('durable', 'handoffs')).toBe(true);
      expect(toolGroupAllows('scribe', 'handoffs')).toBe(false);
      setHandoffParticipantCheck(() => false);

      // connections & connectionReads
      expect(toolGroupAllows('durable', 'connections')).toBe(true);
      expect(toolGroupAllows('durable', 'connectionReads')).toBe(true);
      expect(toolGroupAllows('controller', 'connections')).toBe(true);
      expect(toolGroupAllows('controller', 'connectionReads')).toBe(true);
      expect(toolGroupAllows('chat', 'connections')).toBe(false);
      expect(toolGroupAllows('chat', 'connectionReads')).toBe(false);
      expect(toolGroupAllows('scribe', 'connections')).toBe(false);
      expect(toolGroupAllows('scribe', 'connectionReads')).toBe(false);
      await updateAgentGrantChanges('durable', () => ({ changes: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'off' }] }));
      expect(toolGroupAllows('durable', 'connections')).toBe(false);
      expect(toolGroupAllows('durable', 'connectionReads')).toBe(false);
      await updateAgentGrantChanges('durable', () => ({ changes: [
        { action: 'connection.manage', target: { kind: 'self' }, mode: 'off' },
        { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' },
      ] }));
      expect(toolGroupAllows('durable', 'connections')).toBe(false);
      expect(toolGroupAllows('durable', 'connectionReads')).toBe(true);
      await updateAgentGrantChanges('chat', () => ({ changes: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'allow' }] }));
      expect(toolGroupAllows('chat', 'connectionReads')).toBe(true);
      expect(toolGroupAllows('chat', 'connections')).toBe(false);
      await updateAgentGrantChanges('chat', () => ({ changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }] }));
      expect(toolGroupAllows('chat', 'connections')).toBe(true);

      // dispatcherConnected + setDispatcherConnectionCheck(fn / null) + keepsFirstToolList
      setDispatcherConnectionCheck((id) => id === 'durable' || id === 'controller' || id === 'scribe');
      expect(toolGroupAllows('durable', 'dispatcherConnected')).toBe(true);
      expect(toolGroupAllows('controller', 'dispatcherConnected')).toBe(false);
      expect(toolGroupAllows('scribe', 'dispatcherConnected')).toBe(false);
      setDispatcherConnectionCheck(null);
      expect(toolGroupAllows('durable', 'dispatcherConnected')).toBe(false);
      agentRegistry.register('fixed-list-agent', { projectPath: PROJECT, orchestrator: 'codex-cli', runtime: 'chat' });
      expect(toolGroupAllows('fixed-list-agent', 'dispatcherConnected')).toBe(true);
      agentRegistry.untrack('fixed-list-agent');

      // Tracked Dispatcher while turned OFF: blocked from controller/chat/orchestration/config/actions/connections/groupProjects
      dispatcherSettings.enabled = false;
      setOrchestrationEnabled('controller', true, { crossProject: true });
      for (const grp of ['orchestration', 'crossProject', 'dispatcher', 'agentConfiguration', 'annexPeerFetch', 'actions', 'groupProjects', 'connections', 'connectionReads'] as const) {
        expect(toolGroupAllows('controller', grp), `off:${grp}`).toBe(false);
      }
      expect(toolGroupAllows('chat', 'dispatcherChat')).toBe(false);
      expect(toolGroupAllows('chat', 'connections')).toBe(false);
      expect(toolGroupAllows('chat', 'connectionReads')).toBe(false);
    } finally {
      dispatcherSettings.enabled = true;
      setDispatcherConnectionCheck(null);
      setHandoffParticipantCheck(() => false);
      _resetMcpCallGateForTesting();
      _resetOrchestrationGateForTesting();
      _resetDispatcherGateForTesting();
    }
  });

  it('classifies which tool groups offer Dispatcher abilities via groupOffersDispatcherActions', () => {
    expect(groupOffersDispatcherActions(undefined)).toBe(true);
    const offered: ToolGroup[] = [
      'agentConfiguration', 'dispatcher', 'dispatcherChat', 'orchestration', 'crossProject',
      'actions', 'groupProjects', 'connectionReads', 'handoffs', 'annexPeerFetch', 'agentDelivery', 'agentMoveHandoff',
    ];
    const excluded: ToolGroup[] = ['agentPanel', 'connections', 'dispatcherConnected', 'scribe', 'fixedToolList'];
    for (const g of offered) expect(groupOffersDispatcherActions(g), g).toBe(true);
    for (const g of excluded) expect(groupOffersDispatcherActions(g), g).toBe(false);
    expect(groupOffersDispatcherActions(['agentPanel', 'dispatcher'])).toBe(true);
    expect(groupOffersDispatcherActions(['agentPanel', 'scribe'])).toBe(false);
  });

  it('checks remote and local connectionWakeOn, wire.wakeOn overrides, and non-agent wake wires', async () => {
    const localFp = Array(16).fill('aa').join(':');
    const remoteFp = Array(16).fill('dd').join(':');
    annexIdentityMock.identity = { fingerprint: localFp };

    // Local bare target does not read annex identity.
    expect(connectionWakeOn('plain', { targetKind: 'agent', targetId: 'peer' })).toBe(false);
    expect(annexIdentityMock.getIdentity).not.toHaveBeenCalled();

    // Address pointing at this computer's own fingerprint routes locally (ignores binding.disabledTools).
    await setConnectionTools({ agentId: 'plain' }, { agentId: `peer@${localFp}` }, [], ['wake_agent']);
    expect(connectionWakeOn('plain', { targetKind: 'agent', targetId: `peer@${localFp}`, disabledTools: ['wake_agent'] })).toBe(true);
    await setConnectionTools({ agentId: 'plain' }, { agentId: 'peer' }, [], ['wake_agent']);

    // Remote address falls back to binding.disabledTools when no direction authority exists.
    expect(connectionWakeOn('plain', { targetKind: 'agent', targetId: `peer@${remoteFp}`, disabledTools: ['wake_agent'] })).toBe(false);
    expect(connectionWakeOn('plain', { targetKind: 'agent', targetId: `peer@${remoteFp}`, disabledTools: [] })).toBe(true);

    // Saved remote direction authority overrides binding.disabledTools in both directions.
    const authSpy = vi.spyOn(connectionGrantsStore, 'connectionAuthority');
    try {
      authSpy.mockReturnValue({ disabledTools: ['wake_agent'] } as never);
      expect(connectionWakeOn('plain', { targetKind: 'agent', targetId: `peer@${remoteFp}`, disabledTools: [] })).toBe(false);
      authSpy.mockReturnValue({ disabledTools: [] } as never);
      expect(connectionWakeOn('plain', { targetKind: 'agent', targetId: `peer@${remoteFp}`, disabledTools: ['wake_agent'] })).toBe(true);
    } finally {
      authSpy.mockRestore();
    }

    // Non-agent wire (group-project) with wake_agent does not trigger agent-wire Wake refusal.
    expect(checkWireToolGrant('plain', { binding: { targetKind: 'group-project', targetId: 'gp1' }, toolSuffix: 'wake_agent' })).toBeUndefined();

    // Explicit wire.wakeOn overrides saved switch state.
    expect(checkWireToolGrant('plain', { binding: { targetKind: 'agent', targetId: 'other-peer' }, toolSuffix: 'wake_agent', wakeOn: true })).toBeUndefined();
    expect(checkWireToolGrant('plain', { binding: { targetKind: 'agent', targetId: 'peer' }, toolSuffix: 'wake_agent', wakeOn: false })).toMatchObject({ ok: false, reason: 'tool_denied', action: 'agent.wake' });
  });

  it('covers boundTarget, resolveTargets/resolveTarget, isGroupMember, whereText, refusalMessage, and conditional declarations', async () => {
    setupCallers();
    bindingManager._resetForTesting();
    try {
      // boundTarget: self relation, sleeping Dispatcher coordinator, wakeOn exclusion for Dispatcher, wire.wakeOn for peer, and missing wire.
      await updateAgentGrantChanges('plain', () => ({ changes: [
        { action: 'agent.read', target: { kind: 'connected' }, mode: 'off' },
        { action: 'agent.wake', target: { kind: 'connected', onlyDispatcher: true }, mode: 'off' },
        { action: 'agent.wake', target: { kind: 'connected', wakeOn: true }, mode: 'allow' },
      ] }));
      expect(checkToolGrant('plain', { actions: ['agent.read'], target: 'bound' }, {}, { binding: { targetKind: 'agent', targetId: 'plain' } })).toEqual({ ok: true });
      expect(checkToolGrant('plain', { actions: ['agent.read'], target: 'bound' }, {})).toEqual({ ok: true });
      setDispatcherIdLookup((id) => id === 'sleeping-coord');
      const sleepingReset = checkToolGrant('plain', { actions: ['agent.reset'], target: 'bound' }, {}, { binding: { targetKind: 'agent', targetId: 'sleeping-coord' } });
      expect(sleepingReset).toMatchObject({ ok: false, reason: 'no_grant' });
      if (sleepingReset.ok === false) expect(sleepingReset.message).toContain('agent.reset on the Dispatcher');
      // wire.wakeOn: true must NOT grant Dispatcher wake when Dispatcher-specific wake is Off, but DOES open peer wake.
      expect(checkToolGrant('plain', { actions: ['agent.wake'], target: 'bound' }, {}, { binding: { targetKind: 'agent', targetId: 'dispatcher' }, wakeOn: true }).ok).toBe(false);
      expect(checkToolGrant('plain', { actions: ['agent.wake'], target: 'bound' }, {}, { binding: { targetKind: 'agent', targetId: 'peer' }, wakeOn: true })).toEqual({ ok: true });
      setDispatcherIdLookup(null);

      // isGroupMember checks targetKind, targetId, and agentId independently.
      bindingManager.bind('alice', { targetKind: 'agent', targetId: 'gp1', label: 'WrongKind' });
      bindingManager.bind('alice', { targetKind: 'group-project', targetId: 'gp2', label: 'WrongGroup' });
      bindingManager.bind('bob', { targetKind: 'group-project', targetId: 'gp1', label: 'WrongAgent' });
      expect(isGroupMember('gp1', 'alice')).toBe(false);
      bindingManager.unbind('alice', 'gp1');
      bindingManager.bind('alice', { targetKind: 'group-project', targetId: 'gp1', label: 'Right' });
      expect(isGroupMember('gp1', 'alice')).toBe(true);

      // group_members without argTargets: 'all', non-string, valid member, and non-member refusal text.
      const grpSleep: ToolGrantDeclaration = { actions: ['agent.sleep'], target: 'group_members' };
      const grpWire = { binding: { targetKind: 'group-project' as const, targetId: 'gp1' } };
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', grpSleep, { target_agent_id: 'all' }, grpWire)).toEqual({ ok: true });
      expect(checkToolGrant('plain', grpSleep, { target_agent_id: 42 }, grpWire)).toEqual({ ok: true });
      expect(checkToolGrant('plain', grpSleep, { target_agent_id: 'alice' }, grpWire)).toEqual({ ok: true });
      const outsider = checkToolGrant('plain', grpSleep, { target_agent_id: 'outsider' }, grpWire);
      expect(outsider).toMatchObject({ ok: false, reason: 'no_grant' });
      if (outsider.ok === false) expect(outsider.message).toContain('an agent that is not a member of this group project');

      // group_members with argTargets: every (not some) must be valid agent with agentId and group_member relation, even with broad agent.sleep@any.
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'any' }, mode: 'allow' }] }));
      const mixedTargets = new Map([[grpSleep, [
        { kind: 'agent' as const, agentId: 'alice@r', relations: ['group_member' as const] },
        { kind: 'agent' as const, relations: ['group_member' as const] },
      ]]]);
      const mixedRes = checkToolGrant('plain', grpSleep, { target_agent_id: 'alice@r' }, grpWire, mixedTargets);
      expect(mixedRes).toMatchObject({ ok: false, reason: 'no_grant', message: 'The selected group member is unavailable or is not a current member.' });
      const wrongKindTargets = new Map([[grpSleep, [{ kind: 'project' as const, agentId: 'alice@r', relations: ['group_member' as const] } as unknown as GrantCallTarget]]]);
      expect(checkToolGrant('plain', grpSleep, { target_agent_id: 'alice@r' }, grpWire, wrongKindTargets).ok).toBe(false);
      await updateAgentGrantChanges('plain', () => undefined);

      // project_arg and group_project_arg resolution from argTargets + requiresGroupMembership guard.
      const projRead: ToolGrantDeclaration = { actions: ['project.read'], target: 'project_arg' };
      expect(checkToolGrant('plain', projRead, {}, undefined, new Map([[projRead, [{ kind: 'project', projectPath: '/other' }]]])).ok).toBe(false);
      const gpAdmin: ToolGrantDeclaration = { actions: ['group_project.admin'], target: 'group_project_arg', requiresGroupMembership: true };
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'group_project.admin', target: { kind: 'any' }, mode: 'allow' }] }));
      const nonMemberGp = checkToolGrant('plain', gpAdmin, {}, undefined, new Map([[gpAdmin, [{ kind: 'group_project', groupProjectId: 'gp1', groupRole: null }]]]));
      expect(nonMemberGp).toMatchObject({ ok: false, reason: 'no_grant', action: 'group_project.admin', targetKind: 'group_project' });
      expect(checkToolGrant('plain', gpAdmin, {}, undefined, new Map([[gpAdmin, [{ kind: 'group_project', groupProjectId: 'gp1', groupRole: 'member' }]]]))).toEqual({ ok: true });

      // created_by_me relation stays distinct from self.
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'connection.bootstrap', target: { kind: 'self' }, mode: 'allow' }] }));
      const createdRes = checkToolGrant('plain', { actions: ['connection.bootstrap'], target: 'created_by_me' }, {});
      expect(createdRes).toMatchObject({ ok: false, reason: 'no_grant' });
      if (createdRes.ok === false) expect(createdRes.message).toContain('the agent created by this call');

      // action_arg without actionOwnerLookup returns ok; action_arg groupAdmin requires BOTH membership and group_project.admin; action_group_project without groupProjectId returns ok, non-member refuses.
      registerActionOwnerLookup(null);
      expect(checkToolGrant('plain', { actions: ['action.run'], target: 'action_arg' }, { id: 'a1' })).toEqual({ ok: true });
      registerActionOwnerLookup((args) => (args.id === 'ga1' ? { actionId: 'ga1', groupProjectId: 'gp1' } : { actionId: 'plain-a1', ownerAgentId: 'plain' }));
      expect(checkToolGrant('plain', { actions: ['group_project.admin'], target: 'action_group_project' }, { id: 'plain-a1' })).toEqual({ ok: true });
      // Plain is NOT a member of gp1, even with group_project.admin@gp1=allow.
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'group_project.admin', target: { kind: 'group_project', id: 'gp1' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', { actions: ['action.write'], target: 'action_arg' }, { id: 'ga1' }).ok).toBe(false);
      expect(checkToolGrant('plain', { actions: ['group_project.admin'], target: 'action_group_project' }, { id: 'ga1' })).toMatchObject({ ok: false, reason: 'no_grant' });
      // Bind plain as member of gp1: without group_project.admin, action_arg refuses; with it, allows.
      bindingManager.bind('plain', { targetKind: 'group-project', targetId: 'gp1', label: 'GP' });
      await updateAgentGrantChanges('plain', () => undefined);
      expect(checkToolGrant('plain', { actions: ['action.write'], target: 'action_arg' }, { id: 'ga1' }).ok).toBe(false);
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'group_project.admin', target: { kind: 'group_project', id: 'gp1' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', { actions: ['action.write'], target: 'action_arg' }, { id: 'ga1' })).toEqual({ ok: true });
      registerActionOwnerLookup(null);

      // whereText & refusalMessage branches (raise_self, remoteDispatcher hint, agent.create on project hint).
      expect(whereText({ kind: 'agent', remoteDispatcher: true })).toBe("another machine's Dispatcher");
      expect(whereText({ kind: 'agent', isDispatcher: true, relations: [] })).toBe('that agent');
      expect(whereText({ kind: 'agent', relations: ['created_by_me'] })).toBe('the agent created by this call');
      expect(whereText({ kind: 'browser', relations: ['connected'] })).toBe('a canvas browser you are connected to');
      expect(whereText({ kind: 'agent', relations: ['group_member'] })).toBe('members of this group project');
      expect(whereText({ kind: 'agent', notGroupMember: true })).toBe('an agent that is not a member of this group project');
      expect(whereText({ kind: 'action', relations: ['self'] })).toBe('your own Action');
      expect(whereText({ kind: 'agent', relations: ['self'] })).toBe('yourself');

      const raiseSelf = checkToolGrant('dispatcher', { actions: ['agent.grant'], target: 'self' }, {});
      expect(raiseSelf).toMatchObject({ ok: false, reason: 'raise_self', message: GRANT_REFUSAL_MESSAGES.raise_self });
      const remoteRefused = checkToolGrant('plain', { actions: ['agent.message'], target: 'remote_dispatcher' }, {});
      expect(remoteRefused).toMatchObject({ ok: false, reason: 'no_grant' });
      if (remoteRefused.ok === false) expect(remoteRefused.message).toContain('request_grant: action="agent.message", target="remote_dispatcher"');
      const createProjRefused = checkToolGrant('plain', { actions: ['agent.create'], target: 'all_projects' }, {});
      expect(createProjRefused).toMatchObject({ ok: false, reason: 'no_grant' });
      if (createProjRefused.ok === false) {
        expect(createProjRefused.message).toContain(CROSS_PROJECT_OFF_MESSAGE);
        expect(createProjRefused.message).not.toContain('message_parent');
      }
      const createAgentRefused = checkToolGrant('plain', { actions: ['agent.create'], target: 'all_agents' }, {});
      if (createAgentRefused.ok === false) expect(createAgentRefused.message).not.toContain(CROSS_PROJECT_OFF_MESSAGE);
      const addProjRefused = checkToolGrant('plain', { actions: ['project.add'], target: 'all_projects' }, {});
      if (addProjRefused.ok === false) expect(addProjRefused.message).not.toContain(CROSS_PROJECT_OFF_MESSAGE);

      // remoteDispatcher ask includes requestTarget: 'remote_dispatcher'.
      expect(checkToolGrant('dispatcher', { actions: ['handoff.offer'], target: 'remote_dispatcher' }, {})).toMatchObject({
        ok: false, reason: 'ask_first', asks: [{ action: 'handoff.offer', where: "another machine's Dispatcher", requestTarget: 'remote_dispatcher' }],
      });

      // ifArgs, ifTrue, and malformed hasAnyAgentSource inputs.
      const condDecl: ToolGrantDeclaration = { actions: ['settings.app.write'], target: 'app', ifArgs: ['a', 'b'], ifTrue: ['now', 'force'] };
      expect(checkToolGrant('plain', condDecl, { a: 'x', now: true }).ok).toBe(false);
      expect(checkToolGrant('plain', condDecl, { a: null, now: true })).toEqual({ ok: true });
      expect(checkToolGrant('plain', condDecl, { now: true })).toEqual({ ok: true });
      expect(checkToolGrant('plain', condDecl, { a: 'x', now: false })).toEqual({ ok: true });
      expect(checkToolGrant('plain', condDecl, { a: 'x', now: 'true' })).toEqual({ ok: true });
      const anyWatch: ToolGrantDeclaration = { actions: ['agent.watch'], target: 'app', ifAnyAgentSource: true };
      for (const badArgs of [{ source: 'any' }, { source: null }, { trigger: null }, { trigger: 'x' }, { trigger: { source: 'any' } }, { trigger: { source: { kind: 'agent' } } }]) {
        expect(checkToolGrant('plain', anyWatch, badArgs), JSON.stringify(badArgs)).toEqual({ ok: true });
      }
    } finally {
      registerActionOwnerLookup(null);
      setDispatcherIdLookup(null);
      bindingManager._resetForTesting();
    }
  });

  it('covers project.link listing/call-time checks, handoff_peer listing asks/allows, callerGrants, holdsGrant, decideGrant, and capToHeld', async () => {
    setupCallers();
    bindingManager._resetForTesting();
    try {
      // project.link listing and call-time validation.
      const linkDecl: ToolGrantDeclaration = { actions: ['project.link'], target: 'project_arg' };
      expect(checkToolGrant('plain', linkDecl, {}, undefined, undefined, true)).toMatchObject({ ok: false, reason: 'no_grant', action: 'project.link', targetKind: 'project' });
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'project.link', target: { kind: 'any' }, mode: 'ask' }] }));
      expect(checkToolGrant('plain', linkDecl, {}, undefined, undefined, true)).toMatchObject({ ok: false, reason: 'ask_first', asks: [{ action: 'project.link', where: 'projects' }] });
      await updateAgentGrantChanges('plain', () => ({ changes: [
        { action: 'project.link', target: { kind: 'project', project: 'own' }, mode: 'ask' },
        { action: 'project.link', target: { kind: 'any' }, mode: 'allow' },
      ] }));
      // Listing succeeds (even if argTargets has an entry without projectLinkId, because continue skips call-time check).
      const badLinkTargets = new Map([[linkDecl, [{ kind: 'project' as const, projectPath: '/p' }]]]);
      expect(checkToolGrant('plain', linkDecl, {}, undefined, badLinkTargets, true)).toEqual({ ok: true });
      // Call-time fails closed if ANY target lacks projectLinkId, succeeds when all have projectLinkId.
      const mixedLinkTargets = new Map([[linkDecl, [{ kind: 'project' as const, projectLinkId: 'l1' }, { kind: 'project' as const, projectPath: '/p' }]]]);
      expect(checkToolGrant('plain', linkDecl, {}, undefined, mixedLinkTargets, false)).toMatchObject({ ok: false, reason: 'no_grant', action: 'project.link', targetKind: 'project' });
      const validLinkTargets = new Map([[linkDecl, [{ kind: 'project' as const, projectLinkId: 'l1' }]]]);
      expect(checkToolGrant('plain', linkDecl, {}, undefined, validLinkTargets, false)).toEqual({ ok: true });

      // handoff_peer listing: ask returns ask_first with asks, allow + ask returns ok: true.
      const offerDecl: ToolGrantDeclaration = { actions: ['handoff.offer'], target: 'handoff_peer' };
      expect(checkToolGrant('dispatcher', offerDecl, {}, undefined, undefined, true)).toMatchObject({
        ok: false, reason: 'ask_first', asks: [{ action: 'handoff.offer', where: 'a handoff participant' }],
      });
      await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'handoff.offer', target: { kind: 'connected' }, mode: 'allow' }] }));
      expect(checkToolGrant('dispatcher', offerDecl, {}, undefined, undefined, true)).toEqual({ ok: true });

      // callerGrants: dispatcherConnected binding rules, tracked-off dispatcher, crossProject, authenticatedDispatcherRead, scribe immunity.
      setMcpCaller('scribe', PROJECT, { parentAgentId: 'dispatcher', scribe: true });
      setDispatcherChatAgent('disp-chat', true);
      bindingManager.bind('scribe', { targetKind: 'agent', targetId: 'dispatcher', label: 'D' });
      expect(callerGrants('scribe').some((g) => g.target.kind === 'remote_dispatcher')).toBe(false);
      bindingManager.bind('plain', { targetKind: 'group-project', targetId: 'dispatcher', label: 'WrongKind' });
      bindingManager.bind('plain', { targetKind: 'agent', targetId: 'peer', label: 'NotDisp' });
      bindingManager.bind('plain', { targetKind: 'agent', targetId: 'disp-chat', label: 'ChatNotCtrl' });
      expect(callerGrants('plain').some((g) => g.target.kind === 'remote_dispatcher')).toBe(false);
      bindingManager.unbind('plain', 'dispatcher');
      bindingManager.bind('plain', { targetKind: 'agent', targetId: 'dispatcher', label: 'Ctrl' });
      expect(callerGrants('plain').some((g) => g.target.kind === 'remote_dispatcher')).toBe(true);
      // Tracked sleeping Dispatcher never inherits orchestration/crossProject grants.
      dispatcherSettings.enabled = false;
      setOrchestrationEnabled('dispatcher', true, { crossProject: true });
      expect(callerGrants('dispatcher').some((g) => g.action === 'agent.create')).toBe(false);
      expect(callerGrants('dispatcher').some((g) => g.action === 'project.read' && g.target.kind === 'project' && g.target.project === 'any')).toBe(false);
      dispatcherSettings.enabled = true;
      // Orchestrator with crossProject:false does not get project.read@any.
      setOrchestrationEnabled('orchestrator', true, { crossProject: false });
      expect(callerGrants('orchestrator').some((g) => g.action === 'project.read' && g.target.kind === 'project' && g.target.project === 'any')).toBe(false);
      // Tracked dispatcher marked as scribe still treated as tracked (not scribe).
      setMcpCaller('dispatcher', PROJECT, { scribe: true });
      expect(callerGrants('dispatcher').some((g) => g.action === 'agent.create')).toBe(true);
      setMcpCaller('dispatcher', PROJECT, {});
      // authenticatedDispatcherRead in callerGrants and decideGrant + holdsGrant.
      expect(callerGrants('plain', true).some((g) => g.action === 'agent.read' && g.target.kind === 'any' && g.mode === 'allow')).toBe(true);
      expect(callerGrants('plain', 'agent.observe').some((g) => g.action === 'agent.observe' && g.target.kind === 'any' && g.mode === 'allow')).toBe(true);
      expect(callerGrants('plain', false).some((g) => g.action === 'agent.read' && g.target.kind === 'any')).toBe(false);
      expect(callerGrants('plain', false).every((g) => typeof g.action === 'string')).toBe(true);
      expect(callerGrants('scribe', true).some((g) => g.action === 'agent.read' && g.target.kind === 'any')).toBe(false);

      expect(holdsGrant('plain', 'agent.read', { kind: 'agent', relations: ['connected'] })).toBe(true);
      expect(holdsGrant('plain', 'settings.app.write', { kind: 'app' })).toBe(false);
      expect(holdsGrant('dispatcher', 'settings.app.write', { kind: 'app' })).toBe(false);
      expect(decideGrant('plain', 'agent.read', { kind: 'agent', relations: [] }).outcome).toBe('refuse');
      expect(decideGrant('plain', 'agent.read', { kind: 'agent', relations: [] }, true).outcome).toBe('allow');
      expect(decideGrant('plain', 'agent.observe', { kind: 'agent', relations: [] }, true).outcome).toBe('allow');
      expect(decideGrant('plain', 'agent.message', { kind: 'agent', relations: [] }, true).outcome).toBe('refuse');
      expect(decideGrant('plain', 'connection.read', { kind: 'agent', agentId: 'plain', relations: ['self'] }).outcome).toBe('ask');

      // callerOf launchAccess (derived via fiveLevelOf) + connectionReadEvidence verified display value vs unavailable fallback to cached store.
      agentRegistry.register('plain', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat', launchAccess: { freeAgentMode: true } });
      expect(connectionReadEvidence('plain').caller.access).toBe('auto');
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'models.read', target: { kind: 'app' }, mode: 'off' }] }));
      const displaySpy = vi.spyOn(agentGrantsStore, 'readAgentGrantChangesForDisplay');
      try {
        displaySpy.mockReturnValue({ state: 'ok', value: { changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' }] }, inputs: [] });
        const fromDisplay = connectionReadEvidence('plain');
        expect(fromDisplay.verified).toBe(true);
        expect(fromDisplay.saved?.changes).toEqual([expect.objectContaining({ action: 'settings.app.write', mode: 'ask' })]);

        displaySpy.mockReturnValue({ state: 'unavailable', reason: 'unreadable', inputs: [] });
        const fromFallback = connectionReadEvidence('plain');
        expect(fromFallback.verified).toBe(false);
        expect(fromFallback.saved?.changes).toEqual([expect.objectContaining({ action: 'models.read', mode: 'off' })]);
      } finally {
        displaySpy.mockRestore();
      }

      // capToHeld: grant.self.write never propagates allow, higher-rank-first reduction, elsewhere literal project, and no upward raise of ask manage by allow view.
      const noView = () => ({ caller: { kind: 'agent' as const, agentId: 'h' }, grants: [], saved: undefined, verified: true });
      expect(capToHeld(
        [{ action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' }],
        noView,
        [{ action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' }],
      )).toEqual([{ action: 'grant.self.write', target: { kind: 'self' }, mode: 'ask' }]);
      expect(capToHeld(
        [],
        noView,
        [{ action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' }],
      )).toEqual([{ action: 'grant.self.write', target: { kind: 'self' }, mode: 'off' }]);
      expect(capToHeld(
        [
          { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' },
          { action: 'agent.read', target: { kind: 'connected' }, mode: 'ask' },
        ],
        noView,
        [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }],
      )).toEqual([{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }]);
      // Literal project path is NOT remapped to 'any' under elsewhere: true.
      const literalProj = { action: 'project.read' as const, target: { kind: 'project' as const, project: { path: '/p' } }, mode: 'allow' as const };
      expect(capToHeld([literalProj], noView, [literalProj], { elsewhere: true })).toEqual([literalProj]);
      // Manage=ask stays ask even when view=allow (never raised upward).
      const manageAsk = { action: 'connection.manage' as const, target: { kind: 'any' as const }, mode: 'ask' as const };
      expect(capToHeld(
        [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }],
        () => ({ caller: { kind: 'agent', agentId: 'h' }, grants: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }], saved: undefined, verified: true }),
        [manageAsk],
      )).toEqual([manageAsk]);
    } finally {
      dispatcherSettings.enabled = true;
      agentRegistry.untrack('plain');
      bindingManager._resetForTesting();
    }
  });

  it('refuses a closed group before Wake, disabledTools, arguments, or action grants', async () => {
    const agentId = 'group-order-caller';
    const targetId = 'group-order-peer';
    const handler = vi.fn(async () => ({ content: [] }));
    const suffix = 'wake_agent';
    _resetForTesting();
    try {
      agentRegistry.register(agentId, { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
      setMcpCaller(agentId, PROJECT, {});
      bindingManager.bind(agentId, { targetKind: 'agent', targetId, label: 'Peer' });
      const binding = bindingManager.getBindingsForAgent(agentId)[0];
      const name = buildToolName(binding, suffix);
      const call = (args: Record<string, unknown> = {}) => callTool(agentId, name, args);
      registerToolTemplate('agent', suffix, {
        description: 'Authorization probe',
        inputSchema: { type: 'object', properties: { ticket: { type: 'string' } }, required: ['ticket'] },
      }, handler, { group: 'orchestration', grant: { actions: ['settings.app.write'], target: 'app' } });

      bindingManager.setDisabledTools(agentId, targetId, [suffix]);
      const groupOff = { isError: true, content: [{ type: 'text', text: ORCHESTRATION_OFF_MESSAGE }] };
      const beforeWake = await call();
      expect(beforeWake).toEqual(groupOff);
      expect(refusalReasonOf(beforeWake)).toBe('group_off');
      expect(getScopedToolList(agentId).some((tool) => tool.name === name)).toBe(false);

      await setConnectionTools({ agentId }, { agentId: targetId }, [], [suffix]);
      bindingManager.setDisabledTools(agentId, targetId, [suffix]);
      const beforeDisabled = await call();
      expect(beforeDisabled).toEqual(groupOff);
      expect(refusalReasonOf(beforeDisabled)).toBe('group_off');
      setOrchestrationEnabled(agentId, true);
      const disabled = await call();
      expect(refusalReasonOf(disabled)).toBe('tool_denied');
      expect(disabled.content).toEqual([{ type: 'text', text: 'wake_agent is turned off on this connection.' }]);

      setOrchestrationEnabled(agentId, false);
      bindingManager.setDisabledTools(agentId, targetId, []);
      const beforeAction = await call({ ticket: 'present' });
      expect(beforeAction).toEqual(groupOff);
      expect(refusalReasonOf(beforeAction)).toBe('group_off');

      setOrchestrationEnabled(agentId, true);
      expect(refusalReasonOf(await call())).toBe('invalid_args');
      expect(refusalReasonOf(await call({ ticket: 'present' }))).toBe('no_grant');
      expect(handler).not.toHaveBeenCalled();
    } finally {
      setOrchestrationEnabled(agentId, false);
      bindingManager.unbind(agentId, targetId);
      agentRegistry.untrack(agentId);
      _resetForTesting();
    }
  });
});

describe('passive Dispatcher tool groups', () => {
  const agentId = 'passive-dispatcher';
  const caller: GrantCaller = { kind: 'agent', agentId, projectPath: PROJECT };
  const allows = (group: ToolGroups | undefined, grants: Grant[] = []) =>
    toolGroupAllows(agentId, group, { caller, grants });

  const eligible = [
    'dispatcher', 'orchestration', 'crossProject', 'agentConfiguration',
    'annexPeerFetch', 'actions', 'agentDelivery', 'groupProjects',
  ] as const satisfies readonly ToolGroup[];

  const refused = [
    'agentPanel', 'agentMoveHandoff', 'dispatcherChat', 'dispatcherConnected',
  ] as const satisfies readonly ToolGroup[];

  it.each(eligible)('opens %s before the Dispatcher runtime exists', (group) => {
    expect(isDispatcherAgent(agentId)).toBe(false);
    expect(allows(group)).toBe(true);
  });

  it.each(refused)('keeps %s closed during passive preflight', (group) => {
    expect(allows(group)).toBe(false);
  });

  it('admits ungrouped tools and OR groups with an eligible alternative', () => {
    expect(allows(undefined)).toBe(true);
    expect(allows(['agentPanel', 'dispatcher'])).toBe(true);
    expect(allows(['agentPanel', 'dispatcherChat'])).toBe(false);
  });

  it('admits handoffs with either grant or retained participation', () => {
    expect(allows('handoffs')).toBe(false);
    expect(allows('handoffs', [{ action: 'agent.read', target: { kind: 'any' }, mode: 'allow' }])).toBe(false);
    for (const action of ['handoff.offer', 'handoff.accept'] as const) {
      expect(allows('handoffs', [{ action, target: { kind: 'any' }, mode: 'allow' }])).toBe(true);
    }

    setHandoffParticipantCheck((id) => id === agentId);
    try {
      expect(allows('handoffs')).toBe(true);
    } finally {
      setHandoffParticipantCheck(() => false);
    }
  });

  it('admits connection reads through a read grant or the management grant it follows', () => {
    const manage: Grant = { action: 'connection.manage', target: { kind: 'any' }, mode: 'ask' };
    const read: Grant = { action: 'connection.read', target: { kind: 'any' }, mode: 'allow' };
    expect(allows('connections')).toBe(false);
    expect(allows('connectionReads')).toBe(false);
    expect(allows('connections', [read])).toBe(false);
    expect(allows('connectionReads', [read])).toBe(true);
    expect(allows('connections', [manage])).toBe(true);
    expect(allows('connectionReads', [manage])).toBe(true);
  });

  it('admits the fixed-list group only for a qualifying CLI', () => {
    expect(allows('fixedToolList')).toBe(false);
    registerBuiltinProviders();
    agentRegistry.register(agentId, { projectPath: PROJECT, orchestrator: 'codex-cli', runtime: 'chat' });
    try {
      expect(isDispatcherAgent(agentId)).toBe(false);
      expect(allows('fixedToolList')).toBe(true);
    } finally {
      agentRegistry.untrack(agentId);
    }
  });
});

describe.each([
  { kind: 'agent', toolSuffix: 'get_status', action: 'agent.read', target: { kind: 'connected' } },
  { kind: 'group-project', toolSuffix: 'clear_topic', action: 'group_project.lead', target: { kind: 'group_project', id: 'peer' } },
] as const)('$kind wire switches', ({ kind, toolSuffix, action, target }) => {
  const binding = { targetKind: kind, targetId: 'peer' };
  const grant: ToolGrant = { actions: [action], target: 'bound' };
  const disabled = { binding: { ...binding, disabledTools: [toolSuffix] }, toolSuffix };
  const refusal = { ok: false, reason: 'tool_denied', message: `${toolSuffix} is turned off on this connection.` };

  it.each([
    { mode: 'allow', expected: { ok: true } },
    { mode: 'ask', expected: { ok: false, reason: 'ask_first' } },
    { mode: 'off', expected: { ok: false, reason: 'no_grant' } },
  ] as const)('applies a matching wire switch ahead of a grant set to $mode', ({ mode, expected }) => {
    const evidence: { caller: GrantCaller; grants: Grant[] } = {
      caller: { kind: 'agent', agentId: 'plain' },
      grants: mode === 'off' ? [] : [{ action, target, mode, source: 'user' }],
    };

    expect(checkToolGrantWithEvidence('plain', grant, {}, evidence, disabled)).toEqual(refusal);
    const listing = checkToolGrantWithEvidence('plain', grant, {}, evidence, disabled, undefined, true);
    expect(listing).toEqual(refusal);
    expect(isListable(listing)).toBe(false);

    for (const wire of [
      { binding, toolSuffix },
      { binding: { ...binding, disabledTools: [] }, toolSuffix },
      { binding: { ...binding, disabledTools: ['another_tool'] }, toolSuffix },
      { binding: disabled.binding },
    ]) {
      expect(checkToolGrantWithEvidence('plain', grant, {}, evidence, wire)).toMatchObject(expected);
      expect(isListable(checkToolGrantWithEvidence('plain', grant, {}, evidence, wire, undefined, true))).toBe(mode !== 'off');
    }
  });

  it('applies the switch even when the tool needs no grant', () => {
    expect(checkToolGrant('plain', undefined, {}, disabled)).toEqual(refusal);
    expect(checkToolGrant('plain', undefined, {}, { binding, toolSuffix })).toEqual({ ok: true });
  });
});

describe('agent wire Wake switch', () => {
  const agentId = 'wake-caller';
  const binding = { targetKind: 'agent', targetId: 'wake-peer' } as const;
  const wire = { binding, toolSuffix: 'wake_agent' };
  const grant: ToolGrant = { actions: ['agent.wake'], target: 'bound' };
  const wakeOff = { ok: false, reason: 'tool_denied', action: 'agent.wake',
    message: 'wake_agent isn’t turned on for this connection. The user can turn on Wake it in the Connections card.' };
  const wireOff = { ok: false, reason: 'tool_denied', message: 'wake_agent is turned off on this connection.' };

  it.each(['allow', 'ask', 'off'] as const)('checks the saved switch with an agent.wake grant set to %s', async mode => {
    const evidence: { caller: GrantCaller; grants: Grant[] } = {
      caller: { kind: 'agent', agentId },
      grants: mode === 'off' ? [] : [{ action: 'agent.wake', target: { kind: 'connected', wakeOn: true }, mode, source: 'user' }],
    };
    const call = () => checkToolGrantWithEvidence(agentId, grant, {}, evidence, wire);
    const list = () => checkToolGrantWithEvidence(agentId, grant, {}, evidence, wire, undefined, true);

    expect(call()).toEqual(wakeOff);
    expect(list()).toMatchObject({ ok: false, reason: 'no_grant' });
    expect(isListable(list())).toBe(false);

    await setConnectionTools({ agentId }, { agentId: binding.targetId }, [], ['wake_agent']);

    if (mode === 'allow') expect(call()).toEqual({ ok: true });
    if (mode === 'ask') expect(call()).toEqual({
      ok: false, reason: 'ask_first', message: "This call needs the user's approval first.",
      asks: [{ action: 'agent.wake', where: 'an agent you are connected to' }],
    });
    if (mode === 'off') expect(call()).toMatchObject({ ok: false, reason: 'no_grant' });
    expect(list()).toEqual(call());
    expect(isListable(list())).toBe(mode !== 'off');
  });

  it('refuses to list Wake with a broad connected grant when Wake it is off', () => {
    const evidence: { caller: GrantCaller; grants: Grant[] } = {
      caller: { kind: 'agent', agentId },
      grants: [{ action: 'agent.wake', target: { kind: 'connected' }, mode: 'allow', source: 'user' }],
    };
    const listing = checkToolGrantWithEvidence(agentId, grant, {}, evidence, wire, undefined, true);
    expect(listing).toEqual(wakeOff);
    expect(isListable(listing)).toBe(false);
  });

  it('uses the Wake refusal before the disabled wire refusal for calls', async () => {
    const disabled = { ...wire, binding: { ...binding, disabledTools: ['wake_agent'] } };
    expect(checkToolGrant(agentId, undefined, {}, disabled)).toEqual(wakeOff);
    expect(checkToolGrant(agentId, undefined, {}, disabled, undefined, true)).toEqual(wireOff);

    await setConnectionTools({ agentId }, { agentId: binding.targetId }, [], ['wake_agent']);
    expect(checkToolGrant(agentId, undefined, {}, disabled)).toEqual(wireOff);
  });

  it('gives the Dispatcher the Wake exception while enforcing disabledTools', () => {
    setDispatcherAgent(agentId, true);
    try {
      expect(checkToolGrant(agentId, undefined, {}, wire)).toEqual({ ok: true });
      expect(checkToolGrant(agentId, undefined, {}, {
        ...wire, binding: { ...binding, disabledTools: ['wake_agent'] },
      })).toEqual(wireOff);
    } finally {
      setDispatcherAgent(agentId, false);
    }
  });
});

describe('host-resolved concrete group member targets', () => {
  beforeEach(() => {
    setupCallers();
  });
  const grant: ToolGrantDeclaration = { actions: ['agent.sleep'], target: 'group_members' };
  const address = 'member@remote-machine';
  const args = { target_agent_id: address };

  it('requires current caller grants on the original resolved foreign member', async () => {
    const targets = new Map([[grant, [{ kind: 'agent' as const, agentId: address, relations: ['group_member' as const] }]]]);
    try {
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', grant, args, undefined, targets)).toMatchObject({ ok: true });
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'ask' }] }));
      expect(checkToolGrant('plain', grant, args, undefined, targets)).toMatchObject({ ok: false, reason: 'ask_first' });
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'off' }] }));
      expect(checkToolGrant('plain', grant, args, undefined, targets).ok).toBe(false);
    } finally { await updateAgentGrantChanges('plain', () => undefined); }
  });

  it.each(['plain', `plain@${Array(16).fill('cd').join(':')}`])('keeps %s grants separate from a same-named caller on the other host', async caller => {
    const foreign = `plain@${Array(16).fill('cd').join(':')}`;
    const otherCaller = caller === 'plain' ? foreign : 'plain';
    const targets = new Map([[grant, [{ kind: 'agent' as const, agentId: address, relations: ['group_member' as const] }]]]);
    try {
      await updateAgentGrantChanges(otherCaller, () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'any' }, mode: 'allow' }] }));
      for (const mode of ['off', 'ask', 'allow'] as const) {
        await updateAgentGrantChanges(caller, () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode }] }));
        const result = checkToolGrant(caller, grant, args, undefined, targets);
        if (mode === 'allow') expect(result).toEqual({ ok: true });
        else expect(result).toMatchObject({ ok: false, reason: mode === 'ask' ? 'ask_first' : 'no_grant' });
      }
      await updateAgentGrantChanges(caller, () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'off' }] }));
      expect(checkToolGrant(otherCaller, grant, args, undefined, targets)).toEqual({ ok: true });
    } finally {
      await updateAgentGrantChanges(caller, () => undefined);
      await updateAgentGrantChanges(otherCaller, () => undefined);
    }
  });

  it('requires group lead and concrete member grants independently for local and foreign principals', async () => {
    const foreign = `plain@${Array(16).fill('cd').join(':')}`;
    const lead: ToolGrantDeclaration = { actions: ['group_project.lead'], target: 'bound' };
    const wire = { binding: { targetKind: 'group-project' as const, targetId: 'gp_concrete' } };
    const targets = new Map([[grant, [{ kind: 'agent' as const, agentId: address, relations: ['group_member' as const] }]]]);
    for (const caller of ['plain', foreign]) {
      try {
        await updateAgentGrantChanges(caller, () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'allow' }] }));
        expect(checkToolGrant(caller, [lead, grant], args, wire, targets).ok).toBe(false);
        await updateAgentGrantChanges(caller, () => ({ changes: [
          { action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'allow' },
          { action: 'group_project.lead', target: { kind: 'group_project', id: wire.binding.targetId }, mode: 'allow' },
        ] }));
        expect(checkToolGrant(caller, [lead, grant], args, wire, targets)).toEqual({ ok: true });
        expect(checkToolGrant(caller, [lead, grant], args, { binding: { ...wire.binding, targetId: 'another-group' } }, targets).ok).toBe(false);
        expect(checkToolGrant(caller, [lead, grant], args, wire, new Map([[grant, []]]))).toMatchObject({ ok: false, reason: 'no_grant' });
      } finally { await updateAgentGrantChanges(caller, () => undefined); }
    }
  });

  it.each([
    [], [{ kind: 'project', projectPath: '/not-an-agent' }], [{ kind: 'agent', relations: ['group_member'] }],
    [{ kind: 'agent', agentId: address, relations: [] }],
    [{ kind: 'agent', agentId: address, relations: ['group_member'], notGroupMember: true }],
  ].map(members => ({ members: members as GrantCallTarget[] })))('refuses empty or unverified pre-check results despite broad caller permission: %j', async ({ members }) => {
    try {
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'any' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', grant, args, undefined, new Map([[grant, members]])).ok).toBe(false);
    } finally { await updateAgentGrantChanges('plain', () => undefined); }
  });

  it('does not accept a membership assertion in model arguments as a resolved target', async () => {
    try {
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', grant, { ...args, group_member: true, argTargets: [{ agentId: address }] }).ok).toBe(false);
    } finally { await updateAgentGrantChanges('plain', () => undefined); }
  });
});

function setupCallers() {
  _resetMcpCallGateForTesting();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  setMcpCaller('plain', PROJECT, {});
  setMcpCaller('orchestrator', PROJECT, {});
  setOrchestrationEnabled('orchestrator', true, { crossProject: true });
  setMcpCaller('helper', PROJECT, { parentAgentId: 'orchestrator' });
  setMcpCaller('dispatcher', PROJECT, {});
  setDispatcherAgent('dispatcher', true);
}

/** The old tool-group gate, as tool-registry applies it. */
function oldGroupAllows(group: ToolGroups | undefined, agentId: string): boolean {
  if (!group) return true;
  const groups = typeof group === 'string' ? [group] : group;
  return groups.some((g) => g === 'orchestration' ? !isTrackedDispatcher(agentId) && isOrchestrationEnabled(agentId)
    : g === 'crossProject' ? !isTrackedDispatcher(agentId) && isCrossProjectEnabled(agentId)
      : g === 'dispatcher' ? isDispatcherAgent(agentId)
        : false);
}

function registerAll(): RegisteredToolGrant[] {
  _resetForTesting();
  registerClubhouseMcpTools();
  return listToolGrants();
}

/** Every argument a declaration can be conditional on, so the strictest set of declarations applies. */
function allArgs(grant: ToolGrant | undefined): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const d of grant ? toolGrantDeclarations(grant) : []) for (const a of d.ifArgs ?? []) args[a] = 'x';
  return args;
}

describe('grant check parity (#2968)', () => {
  beforeEach(() => {
    setupCallers();
  });
  it('keeps all ten own-panel tools zero-grant', () => {
    const tools = registerAll();
    for (const name of ['artifact_comment_reply', 'artifact_comments_list', 'artifact_data_get', 'artifact_data_list', 'artifact_data_set', 'artifact_list', 'artifact_show', 'pane_close', 'pane_open', 'pane_state']) {
      const tool = tools.find(item => item.kind === 'global' && item.name === name)!;
      expect(tool.grant).toEqual([]);
      expect(checkToolGrant('plain', tool.grant, {}).ok).toBe(true);
    }
  });

  it('keeps presentation on the existing controller-only tell_user notification grant', () => {
    const tool = registerAll().find(item => item.kind === 'global' && item.name === 'tell_user')!;
    expect(tool.group).toBe('dispatcher');
    expect(tool.grant).toEqual({ actions: ['user.notify'], target: 'app' });
    expect(checkToolGrant('dispatcher', tool.grant, {}).ok).toBe(true);
  });

  it('agent wire tools: only a helper reading or resetting its parent, and resetting the Dispatcher, change', () => {
    const tools = registerAll().filter((t) => t.kind === 'agent');
    expect(tools.length).toBeGreaterThan(8);
    // Who each caller can be wired to, by how it stands to them.
    const targets: Record<string, string> = { peer: 'peer', parent: 'orchestrator', dispatcher: 'dispatcher', helper: 'helper' };
    const diffs: string[] = [];
    for (const caller of CALLERS) {
      for (const [relation, targetId] of Object.entries(targets)) {
        if (targetId === caller) continue;
        for (const tool of tools) {
          // wake_agent was in the dispatcher group; its gate is now Wake it on the connection (#3215), checked beside the grant.
          const before = tool.name === 'wake_agent' ? isDispatcherAgent(caller) : oldGroupAllows(tool.group, caller);
          const after = before && checkToolGrant(caller, tool.grant, allArgs(tool.grant), { binding: { targetKind: 'agent', targetId } }).ok;
          if (before !== after) diffs.push(`${caller} -> ${relation}: ${tool.name}`);
        }
      }
    }
    expect(diffs.sort()).toEqual([
      'helper -> parent: check_connectivity',
      'helper -> parent: clear_agent',
      'helper -> parent: compact_agent',
      'helper -> parent: get_status',
      'helper -> parent: read_output',
      'orchestrator -> dispatcher: clear_agent',
      'orchestrator -> dispatcher: compact_agent',
      'plain -> dispatcher: clear_agent',
      'plain -> dispatcher: compact_agent',
      'helper -> dispatcher: clear_agent',
      'helper -> dispatcher: compact_agent',
    ].sort());
  });

  it('a helper can still message its parent over the wire', () => {
    const send = registerAll().find((t) => t.kind === 'agent' && t.name === 'send_message')!;
    expect(checkToolGrant('helper', send.grant, {}, { binding: { targetKind: 'agent', targetId: 'orchestrator' } }).ok).toBe(true);
  });

  it('group project and browser wire tools: members get the board, and only a lead by grant gets the lead tools (#3360)', async () => {
    const tools = registerAll().filter((t) => t.kind === 'group-project' || t.kind === 'browser');
    expect(tools.length).toBeGreaterThan(10);
    const privileged: ReadonlySet<string> = new Set(GROUP_PROJECT_PRIVILEGED_TOOL_SUFFIXES);
    const diffs: string[] = [];
    for (const caller of CALLERS) {
      for (const lead of [false, true]) {
        await updateAgentGrantChanges(caller, () => (lead ? { changes: leadAndAdmin('t') } : undefined));
        for (const tool of tools) {
          // The admins role no longer gates anything: what used to need it now needs lead (or admin) granted on this group project.
          const expected = oldGroupAllows(tool.group, caller) && (!(tool.kind === 'group-project' && privileged.has(tool.name)) || lead);
          const wire = { binding: { targetKind: tool.kind as 'group-project' | 'browser', targetId: 't' }, groupMetadata: { admins: [caller] } };
          const after = oldGroupAllows(tool.group, caller) && checkToolGrant(caller, tool.grant, allArgs(tool.grant), wire).ok;
          if (expected !== after) diffs.push(`${caller}${lead ? ' (lead)' : ''}: ${tool.kind}:${tool.name}`);
        }
        await updateAgentGrantChanges(caller, () => undefined);
      }
    }
    expect(diffs).toEqual([]);
  });

  it('global tools: unchanged for every caller, except message_parent, which the handler refused anyway', () => {
    const tools = registerAll().filter((t) => t.kind === 'global');
    expect(tools.length).toBeGreaterThan(30);
    const diffs: string[] = [];
    for (const caller of CALLERS) {
      for (const tool of tools) {
        const before = oldGroupAllows(tool.group, caller);
        const after = before && checkToolGrant(caller, tool.grant, allArgs(tool.grant)).ok;
        if (before !== after) diffs.push(`${caller}: ${tool.name}`);
      }
    }
    // message_parent was listed for every agent and refused by its handler without a parent.
    // set_helper_presets (#2785) is new, and needs settings.app.write, which no agent holds with Allow yet.
    // The device tools (#3068) are new: only the Dispatcher sees devices, and it asks before changing any.
    const localAnnexTools = ['get_annex_status', 'list_annex_peers', 'get_annex_peer', 'list_annex_links', 'get_annex_link_health', 'get_annex_versions', 'list_annex_discovered', 'get_annex_peer_report_cached'];
    const deviceTools = ['probe_capacity', 'list_devices', 'reconnect_device', 'remove_device', 'rename_device', 'start_adding_device'];
    const manage = deviceTools.filter((t) => t !== 'list_devices' && t !== 'probe_capacity');
    expect(diffs.sort()).toEqual([
      ...CALLERS.map((caller) => `${caller}: send_file_to_computer`), // New send permission defaults to Ask first.
      ...['helper', 'orchestrator', 'plain'].flatMap((caller) => localAnnexTools.map((tool) => `${caller}: ${tool}`)),
      // check_app_update (#4702) uses the existing app.update grant, Ask first for the Dispatcher by default.
      'dispatcher: check_app_update', 'dispatcher: message_parent', ...manage.map((t) => `dispatcher: ${t}`),
      // restart_dispatcher uses its own dispatcher.restart grant, Ask first for the Dispatcher by default.
      'dispatcher: restart_dispatcher', 'dispatcher: set_helper_presets',
      ...deviceTools.map((t) => `helper: ${t}`), 'helper: set_helper_presets',
      ...deviceTools.slice(0, 1).map((t) => `orchestrator: ${t}`), 'orchestrator: message_parent', ...deviceTools.slice(1).map((t) => `orchestrator: ${t}`), 'orchestrator: set_helper_presets',
      ...deviceTools.slice(0, 1).map((t) => `plain: ${t}`), 'plain: message_parent', ...deviceTools.slice(1).map((t) => `plain: ${t}`), 'plain: set_helper_presets',
      ...['helper', 'orchestrator', 'plain'].flatMap((caller) => ['update_annex_network_settings', 'set_theme', 'update_voice_settings'].map((tool) => `${caller}: ${tool}`)),
      // Remote news/file tools require a distinct grant; these fixtures have no local Dispatcher binding.
      ...['helper', 'orchestrator', 'plain'].flatMap((caller) => ['message_remote_dispatcher', 'send_file_to_remote_dispatcher'].map((tool) => `${caller}: ${tool}`)),
    ].sort());
  });
});

describe('everyday flows keep working (#2968)', () => {
  let cachedTools: RegisteredToolGrant[] | undefined;
  beforeEach(() => {
    setupCallers();
    cachedTools ??= registerAll();
  });
  const byName = (kind: string, name: string) => cachedTools!.find((t) => t.kind === kind && t.name === name)!;
  const ok = (caller: string, kind: string, name: string, args: Record<string, unknown> = {}, targetId?: string, wireKind: 'agent' | 'browser' | 'group-project' = 'agent', groupMetadata?: Record<string, unknown>) => {
    const tool = byName(kind, name);
    const wire = targetId ? { binding: { targetKind: wireKind, targetId }, groupMetadata } : undefined;
    return checkToolGrant(caller, tool.grant, { ...allArgs(tool.grant), ...args }, wire).ok;
  };

  it('an orchestrator starts a helper, messages it, wakes it and reads its result', () => {
    expect(ok('orchestrator', 'global', 'start_helper')).toBe(true);
    for (const name of ['list_helpers', 'wake_helper', 'sleep_helper', 'inspect_helper', 'answer_helper_question', 'dispose_helper', 'hand_off']) {
      expect(ok('orchestrator', 'global', name), name).toBe(true);
    }
    for (const name of ['send_message', 'send_file', 'get_status', 'read_output', 'check_connectivity', 'clear_agent', 'compact_agent']) {
      expect(ok('orchestrator', 'agent', name, {}, 'helper'), name).toBe(true);
    }
  });

  it('an orchestrator lists the templates and parts start_helper can name (#3001)', () => {
    for (const name of ['list_agent_templates', 'list_agent_parts']) {
      expect(ok('orchestrator', 'global', name), name).toBe(true);
      expect(ok('plain', 'global', name), name).toBe(false);
    }
    // Reading, never changing: the builder's writes stay the Dispatcher's.
    for (const name of ['save_agent_template', 'create_agent_part', 'push_agent_template']) {
      expect(ok('orchestrator', 'global', name), name).toBe(false);
    }
  });

  it('the Dispatcher asks first before a Scribe watches an agent on another computer it has no connection to', () => {
    const far = `far@${Array(32).fill('cc').join(':')}`;
    for (const name of ['start_scribe', 'update_scribe']) {
      const { grant } = byName('global', name);
      const check = (relations: GrantCallTarget['relations']) => {
        const targets = new Map<ToolGrantDeclaration, GrantCallTarget[]>();
        for (const d of toolGrantDeclarations(grant!)) if (d.target === 'agent_arg') targets.set(d, [{ kind: 'agent', agentId: far, relations }]);
        return checkToolGrant('dispatcher', grant, { remoteAgents: [far] }, undefined, targets);
      };
      expect(check([]), name).toMatchObject({ ok: false, reason: 'ask_first', asks: [{ action: 'connection.manage' }] });
      expect(check(['connected']).ok, name).toBe(true);
    }
  });

  it('a helper replies to its orchestrator', () => {
    expect(ok('helper', 'global', 'message_parent')).toBe(true);
    expect(ok('helper', 'agent', 'send_message', {}, 'orchestrator')).toBe(true);
    expect(ok('helper', 'agent', 'send_file', {}, 'orchestrator')).toBe(true);
  });

  it('group project board tools, for members, and lead tools for a lead by grant (#3360)', async () => {
    for (const name of ['read_bulletin', 'read_topic', 'read_message', 'list_members', 'get_project_info', 'post_bulletin']) {
      expect(ok('plain', 'group-project', name, {}, 'g', 'group-project', {}), name).toBe(true);
    }
    // The old admins role gives nothing now.
    for (const name of ['wake_agent', 'clear_topic', 'set_project_info']) {
      expect(ok('plain', 'group-project', name, {}, 'g', 'group-project', { admins: ['plain'] }), name).toBe(false);
    }
    await updateAgentGrantChanges('plain', () => ({ changes: leadAndAdmin('g') }));
    for (const name of ['wake_agent', 'clear_topic', 'set_project_info']) {
      expect(ok('plain', 'group-project', name, {}, 'g', 'group-project', {}), name).toBe(true);
    }
    // A lead of another group project leads nothing here.
    expect(ok('plain', 'group-project', 'clear_topic', {}, 'other', 'group-project', {})).toBe(false);
    await updateAgentGrantChanges('plain', () => undefined);
  });

  it('canvas wires between agents, and to browsers', () => {
    for (const caller of ['plain', 'orchestrator']) {
      for (const name of ['send_message', 'send_file', 'get_status', 'read_output', 'check_connectivity', 'clear_agent', 'compact_agent']) {
        expect(ok(caller, 'agent', name, {}, 'peer'), `${caller} ${name}`).toBe(true);
      }
    }
    for (const name of ['navigate', 'click', 'screenshot', 'get_console']) expect(ok('plain', 'browser', name, {}, 'b', 'browser'), name).toBe(true);
  });

  it('the Dispatcher keeps its v1 reach: creating, restarting, setting up and pushing to any agent', () => {
    for (const name of ['create_managed_agent', 'restart_agent', 'set_agent_setup', 'push_agent_template', 'save_agent_template', 'create_agent_part',
      'fork_agent_part', 'get_agent_setup', 'list_agents', 'update_agent', 'update_project', 'list_projects']) {
      expect(ok('dispatcher', 'global', name), name).toBe(true);
    }
    for (const name of ['wake_agent', 'sleep_agent', 'preview_provider', 'clear_agent', 'send_message']) {
      expect(ok('dispatcher', 'agent', name, {}, 'peer'), name).toBe(true);
    }
  });

  it('Actions (#2918): every agent reads all and creates its own, and changes or runs only its own', () => {
    registerActionOwnerLookup((args) => (args.id === 'mine' ? { actionId: 'mine', ownerAgentId: 'plain' }
      : args.id === 'persons' ? { actionId: 'persons' } : undefined));
    try {
      for (const caller of CALLERS) {
        expect(checkToolGrant(caller, { actions: ['action.read'], target: 'app' }, {}).ok, `${caller} read`).toBe(true);
        expect(checkToolGrant(caller, { actions: ['action.write'], target: 'app' }, {}).ok, `${caller} create`).toBe(true);
      }
      const run = { actions: ['action.run'] as const, target: 'action_arg' as const };
      const edit = { actions: ['action.write'] as const, target: 'action_arg' as const };
      expect(checkToolGrant('plain', run, { id: 'mine' }).ok).toBe(true);
      expect(checkToolGrant('plain', edit, { id: 'mine' }).ok).toBe(true);
      // A person's Action runs at that person's Access: an agent needs a grant on it.
      const refused = checkToolGrant('plain', run, { id: 'persons' });
      expect(refused).toMatchObject({ ok: false, reason: 'no_grant' });
      if (refused.ok === false) expect(refused.message).toContain('action.run on an Action you don\'t own');
      expect(checkToolGrant('orchestrator', edit, { id: 'mine' }).ok).toBe(false);
      // An unknown id is refused the same way, so a refusal never says whether it exists.
      expect(checkToolGrant('plain', run, { id: 'nope' })).toMatchObject({ ok: false, reason: 'no_grant' });
      // The Dispatcher keeps its v1 reach.
      expect(checkToolGrant('dispatcher', run, { id: 'persons' }).ok).toBe(true);
      // The tool list passes no arguments: the Action isn't known yet, so it's listed and the call is checked.
      for (const caller of CALLERS) expect(checkToolGrant(caller, run, {}).ok, `${caller} lists run_action`).toBe(true);
    } finally {
      registerActionOwnerLookup(null);
    }
  });
});

describe('a refused call says what is missing (#2968)', () => {
  beforeEach(() => {
    setupCallers();
  });

  it('names the permission and the target, and how to report instead', () => {
    const status = registerAll().find((t) => t.kind === 'agent' && t.name === 'get_status')!;
    const refused = checkToolGrant('helper', status.grant, {}, { binding: { targetKind: 'agent', targetId: 'orchestrator' } });
    expect(refused.ok).toBe(false);
    if (refused.ok === false) {
      expect(refused.message).toContain('agent.read on your orchestrator');
      expect(refused.message).toContain('message_parent');
      expect(refused.message).toContain('Only the user can grant it');
    }
    const clear = registerAll().find((t) => t.kind === 'agent' && t.name === 'clear_agent')!;
    const toDispatcher = checkToolGrant('plain', clear.grant, {}, { binding: { targetKind: 'agent', targetId: 'dispatcher' } });
    if (toDispatcher.ok === false) expect(toDispatcher.message).toContain('agent.reset on the Dispatcher');
    else throw new Error('expected a refusal');
  });
});

describe('a person\'s changes reach the next call (#2971)', () => {
  beforeEach(() => {
    setupCallers();
  });

  it('a change to the Dispatcher\'s Browser rows reaches its chat, and tells the chat to list again', async () => {
    registerAll();
    agentRegistry.register('chat', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    setMcpCaller('chat', PROJECT, {});
    setDispatcherChatAgent('chat', true);
    setDispatcherIdLookup((id) => id === 'dispatcher');
    bindingManager.bind('chat', { targetId: 'panel-browser:chat:tab-1', targetKind: 'browser', label: 'Browser' });
    const listed = () => getScopedToolList('chat').filter((t) => t.name.startsWith('browser__')).length;
    const told: string[] = [];
    const stop = onOrchestrationGateChange((id) => told.push(id));
    try {
      expect(listed()).toBe(10);
      await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'browser.act', target: { kind: 'connected' }, mode: 'off' }] }));
      expect(told).toContain('chat');
      expect(listed()).toBe(5);
      told.length = 0;
      await updateAgentGrantChanges('plain', () => undefined);
      expect(told).toEqual(['plain']);
      // With the Dispatcher turned off the chat keeps no Browser permission.
      dispatcherSettings.enabled = false;
      expect(callerGrants('chat').some((g) => g.action.startsWith('browser.'))).toBe(false);
    } finally {
      stop();
      setDispatcherIdLookup(null);
      bindingManager.unbind('chat', 'panel-browser:chat:tab-1');
      agentRegistry.untrack('chat');
    }
  });

  it('Allow on app settings writes opens set_helper_presets; Off on reading connected agents closes get_status', async () => {
    const tools = registerAll();
    const presets = tools.find((t) => t.name === 'set_helper_presets')!;
    const status = tools.find((t) => t.kind === 'agent' && t.name === 'get_status')!;
    const wire = { binding: { targetKind: 'agent' as const, targetId: 'peer' } };
    expect(checkToolGrant('plain', presets.grant, {}).ok).toBe(false);
    expect(checkToolGrant('plain', status.grant, {}, wire).ok).toBe(true);
    await updateAgentGrantChanges('plain', () => ({ changes: [
      { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' },
      { action: 'agent.read', target: { kind: 'connected' }, mode: 'off' },
    ] }));
    expect(checkToolGrant('plain', presets.grant, {}).ok).toBe(true);
    expect(checkToolGrant('plain', status.grant, {}, wire)).toMatchObject({ ok: false, reason: 'no_grant' });
    await updateAgentGrantChanges('plain', () => undefined);
    expect(checkToolGrant('plain', presets.grant, {}).ok).toBe(false);
  });

  it('subscribing is making an Action (#3042): it follows action.write on the app', async () => {
    const subscribe = registerAll().find((t) => t.name === 'subscribe')!;
    expect(toolGrantDeclarations(subscribe.grant)).toContainEqual({ actions: ['action.write'], target: 'app' });
    for (const caller of CALLERS) expect(checkToolGrant(caller, subscribe.grant, {}).ok, caller).toBe(true);
    await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'action.write', target: { kind: 'app' }, mode: 'off' }] }));
    try {
      const refused = checkToolGrant('plain', subscribe.grant, {});
      expect(refused).toMatchObject({ ok: false, reason: 'no_grant' });
      if (refused.ok === false) expect(refused.message).toContain('action.write on the app');
      expect(checkToolGrant('orchestrator', subscribe.grant, {}).ok).toBe(true);
    } finally {
      await updateAgentGrantChanges('plain', () => undefined);
    }
  });

  it('requires activity permission only for an any-agent source, flat or nested, even without a window argument', async () => {
    const tools = registerAll();
    const subscribe = tools.find((t) => t.name === 'subscribe')!;
    const create = tools.find((t) => t.name === 'create_action')!;
    expect(checkToolGrant('plain', subscribe.grant, { source: { kind: 'agent', agentId: 'plain' } }).ok).toBe(true);
    expect(checkToolGrant('plain', create.grant, { trigger: { kind: 'schedule' } }).ok).toBe(true);
    const direct = { source: { kind: 'any' } };
    const nested = { trigger: { kind: 'event', source: { kind: 'any' } } };
    expect(checkToolGrant('plain', subscribe.grant, direct)).toMatchObject({ ok: false, action: 'agent.watch' });
    expect(checkToolGrant('plain', create.grant, nested)).toMatchObject({ ok: false, action: 'agent.watch' });
    // The engine, not a one-call approval, explains why a saved Allow is necessary.
    expect(checkToolGrant('dispatcher', subscribe.grant, direct).ok).toBe(true);
    try {
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.watch', target: { kind: 'app' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', subscribe.grant, direct).ok).toBe(true);
      expect(checkToolGrant('plain', create.grant, nested).ok).toBe(true);
    } finally {
      await updateAgentGrantChanges('plain', () => undefined);
    }
  });

  it('an explicit grant on one person\'s Action opens just that one (#2918)', async () => {
    registerActionOwnerLookup((args) => (typeof args.id === 'string' ? { actionId: args.id } : undefined));
    try {
      const run = { actions: ['action.run'] as const, target: 'action_arg' as const };
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'action.run', target: { kind: 'action', id: 'persons' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', run, { id: 'persons' }).ok).toBe(true);
      expect(checkToolGrant('plain', run, { id: 'other' }).ok).toBe(false);
    } finally {
      registerActionOwnerLookup(null);
      await updateAgentGrantChanges('plain', () => undefined);
    }
  });
});

describe('waking the Dispatcher by messaging it (#3037)', () => {
  beforeEach(() => {
    setupCallers();
  });
  const dispatcher = { kind: 'agent' as const, relations: ['connected' as const], isDispatcher: true };

  it('every agent may by default; a person can set it to Ask first or Off', async () => {
    for (const caller of ['plain', 'orchestrator', 'helper'] as const) expect(decideGrant(caller, 'agent.wake', dispatcher).outcome).toBe('allow');
    expect(decideGrant('plain', 'agent.wake', { kind: 'agent', relations: ['connected'] }).outcome).toBe('refuse');
    const target = { kind: 'connected' as const, onlyDispatcher: true };
    try {
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.wake', target, mode: 'ask' }] }));
      expect(decideGrant('plain', 'agent.wake', dispatcher).outcome).toBe('ask');
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.wake', target, mode: 'off' }] }));
      expect(decideGrant('plain', 'agent.wake', dispatcher).outcome).toBe('refuse');
    } finally {
      await updateAgentGrantChanges('plain', () => undefined);
    }
  });
});

describe('own connection read evidence (#5859)', () => {
  beforeEach(() => {
    setupCallers();
  });
  const declaration: ToolGrantDeclaration = { actions: ['connection.read'], target: 'agent_arg' };
  const caller: GrantCaller = { kind: 'agent', agentId: 'plain', projectPath: PROJECT };
  const self: GrantCallTarget = { kind: 'agent', agentId: 'plain', relations: ['self'] };
  const defaults: Grant[] = [
    { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask', source: 'every_agent' },
    { action: 'agent.read', target: { kind: 'self' }, mode: 'allow', source: 'every_agent' },
  ];
  const check = (target = self, grants = defaults, args: Record<string, unknown> = {}, d = declaration) =>
    checkToolGrantWithEvidence('plain', d, args, { caller, grants }, undefined, new Map([[d, [target]]]), false, args);

  it('asks without main-owned original arguments, including direct grant checks', () => {
    const targets = new Map([[declaration, [self]]]);
    expect(checkToolGrant('plain', declaration, {}, undefined, targets)).toMatchObject({ reason: 'ask_first' });
    expect(checkToolGrantWithEvidence('plain', declaration, {}, { caller, grants: defaults }, undefined, targets)).toMatchObject({ reason: 'ask_first' });
  });

  it('permits only an omitted or exact own id', () => {
    expect(check()).toEqual({ ok: true });
    expect(check(self, defaults, { agent: 'plain' })).toEqual({ ok: true });
    for (const agent of ['Plain', ' plain ', 'Name', 'plain@machine', null, 0]) {
      expect(check(self, defaults, { agent })).toMatchObject({ reason: 'ask_first' });
    }
    expect(check(self, defaults, {}, { ...declaration, actions: ['connection.manage'] })).toMatchObject({ reason: 'ask_first' });
  });

  it.each([
    { kind: 'agent', relations: ['self'] },
    { kind: 'agent', agentId: 'other', relations: ['self'] },
  ] as GrantCallTarget[])('asks when resolved self identity is missing or differs: %j', (target) => {
    expect(check(target)).toMatchObject({ reason: 'ask_first' });
  });

  it('requires the resolved self relation even when a broad default covers the target', () => {
    const broad = defaults.map((g) => ({ ...g, target: { kind: 'any' as const } }));
    expect(check({ kind: 'agent', agentId: 'plain', relations: [] }, broad)).toMatchObject({ reason: 'ask_first' });
  });

  it.each([undefined, 'structural', 'template', 'user', 'dispatcher', 'parent'] as Array<GrantSource | undefined>)('asks if any covering connection grant has source %s', (source) => {
    // Keep the default first: checking only the grant selected by evaluateGrant is insufficient.
    expect(check(self, [...defaults, { action: 'connection.manage', target: { kind: 'any' }, mode: 'ask', source }])).toMatchObject({ reason: 'ask_first' });
  });

  it('ignores non-covering connection grants and grants for other actions', () => {
    expect(check(self, [...defaults,
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'ask', source: 'user' },
      { action: 'agent.message', target: { kind: 'self' }, mode: 'ask', source: 'template' },
    ])).toEqual({ ok: true });
  });

  it('never changes a refusal when there is no covering connection grant', () => {
    expect(check(self, defaults.filter((g) => g.action !== 'connection.manage'))).toMatchObject({ reason: 'no_grant' });
  });

  it.each(['ask', 'off', 'missing'] as const)('asks when agent.read is %s in the supplied evidence', (mode) => {
    const grants = defaults.filter((g) => g.action !== 'agent.read');
    if (mode === 'ask') grants.push({ action: 'agent.read', target: { kind: 'self' }, mode, source: 'user' });
    expect(check(self, grants)).toMatchObject({ reason: 'ask_first' });
  });

  it('keeps a saved template restriction absent from supplied evidence', async () => {
    try {
      await updateAgentGrantChanges('plain', () => ({ changes: [], template: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'off' }] }));
      expect(check()).toMatchObject({ reason: 'ask_first' });
    } finally { await updateAgentGrantChanges('plain', () => undefined); }
  });
});

describe('connection viewing preserves the literal pre-split decisions (#5861)', () => {
  type Outcome = 'allow' | 'ask' | 'refuse';
  type Query = 'own' | 'named' | 'connected' | 'helper' | 'far';
  type Matrix = Record<Query, readonly (readonly Outcome[])[]>;
  // At 9c73ec67. Rows: SELF, ANY, CONNECTED, MY_HELPERS. Columns: Allow, Ask first, Off.
  const ordinary: Matrix = {
    own: [['allow', 'ask', 'refuse'], ['allow', 'ask', 'ask'], ['allow', 'allow', 'allow'], ['allow', 'allow', 'allow']],
    named: [['allow', 'ask', 'refuse'], ['allow', 'ask', 'ask'], ['ask', 'ask', 'ask'], ['ask', 'ask', 'ask']],
    connected: [['refuse', 'refuse', 'refuse'], ['allow', 'ask', 'refuse'], ['allow', 'ask', 'refuse'], ['refuse', 'refuse', 'refuse']],
    helper: [['refuse', 'refuse', 'refuse'], ['allow', 'ask', 'refuse'], ['refuse', 'refuse', 'refuse'], ['allow', 'ask', 'refuse']],
    far: [['refuse', 'refuse', 'refuse'], ['allow', 'ask', 'refuse'], ['refuse', 'refuse', 'refuse'], ['refuse', 'refuse', 'refuse']],
  };
  const orchestrator: Matrix = {
    own: [['allow', 'ask', 'refuse'], ['allow', 'allow', 'allow'], ['allow', 'allow', 'allow'], ['allow', 'allow', 'allow']],
    named: [['allow', 'ask', 'refuse'], ['allow', 'allow', 'allow'], ['allow', 'allow', 'allow'], ['allow', 'allow', 'allow']],
    connected: ordinary.connected,
    helper: [['allow', 'allow', 'allow'], ['allow', 'allow', 'allow'], ['allow', 'allow', 'allow'], ['allow', 'ask', 'refuse']],
    far: ordinary.far,
  };
  const dispatcher: Matrix = {
    own: [['allow', 'ask', 'ask'], ['allow', 'ask', 'refuse'], ['ask', 'ask', 'ask'], ['ask', 'ask', 'ask']],
    named: [['allow', 'ask', 'ask'], ['allow', 'ask', 'refuse'], ['ask', 'ask', 'ask'], ['ask', 'ask', 'ask']],
    connected: [['allow', 'allow', 'allow'], ['allow', 'allow', 'allow'], ['allow', 'ask', 'ask'], ['allow', 'allow', 'allow']],
    helper: [['ask', 'ask', 'ask'], ['allow', 'ask', 'refuse'], ['ask', 'ask', 'ask'], ['allow', 'ask', 'ask']],
    far: [['ask', 'ask', 'ask'], ['allow', 'ask', 'refuse'], ['ask', 'ask', 'ask'], ['ask', 'ask', 'ask']],
  };
  const noGrant = [['refuse', 'refuse', 'refuse'], ['refuse', 'refuse', 'refuse'], ['refuse', 'refuse', 'refuse'], ['refuse', 'refuse', 'refuse']] as const;
  const chat: Matrix = { own: [['allow', 'ask', 'refuse'], ['allow', 'ask', 'refuse'], ['refuse', 'refuse', 'refuse'], ['refuse', 'refuse', 'refuse']], named: [], connected: ordinary.connected, helper: ordinary.helper, far: ordinary.far };
  chat.named = chat.own;
  const callers: Array<{ kind: string; facts: GrantCallerFacts; old: Matrix; defaults: Record<Query, Outcome> }> = [
    { kind: 'ordinary', facts: { dispatcher: false, helper: false, orchestrates: false, crossProject: false }, old: ordinary, defaults: { own: 'allow', named: 'ask', connected: 'refuse', helper: 'refuse', far: 'refuse' } },
    { kind: 'helper', facts: { dispatcher: false, helper: true, orchestrates: false, crossProject: false }, old: ordinary, defaults: { own: 'allow', named: 'ask', connected: 'refuse', helper: 'refuse', far: 'refuse' } },
    { kind: 'quick', facts: { dispatcher: false, helper: false, orchestrates: false, crossProject: false }, old: ordinary, defaults: { own: 'allow', named: 'ask', connected: 'refuse', helper: 'refuse', far: 'refuse' } },
    { kind: 'orchestrator', facts: { dispatcher: false, helper: false, orchestrates: true, crossProject: false }, old: orchestrator, defaults: { own: 'allow', named: 'allow', connected: 'refuse', helper: 'allow', far: 'refuse' } },
    { kind: 'dispatcher', facts: { dispatcher: true, helper: false, orchestrates: true, crossProject: true }, old: dispatcher, defaults: { own: 'ask', named: 'ask', connected: 'allow', helper: 'ask', far: 'ask' } },
    { kind: 'chat', facts: { dispatcher: false, dispatcherChat: true, helper: false, orchestrates: false, crossProject: false }, old: chat, defaults: { own: 'refuse', named: 'refuse', connected: 'refuse', helper: 'refuse', far: 'refuse' } },
    { kind: 'scribe', facts: { dispatcher: false, scribe: true, helper: true, orchestrates: false, crossProject: false }, old: { own: noGrant, named: noGrant, connected: noGrant, helper: noGrant, far: noGrant }, defaults: { own: 'refuse', named: 'refuse', connected: 'refuse', helper: 'refuse', far: 'refuse' } },
  ];
  const caller = { kind: 'agent' as const, agentId: 'viewer', projectPath: PROJECT };
  const self: GrantCallTarget = { kind: 'agent', agentId: caller.agentId, relations: ['self'] };
  const queries: Array<{ label: string; key: Query; args: Record<string, unknown>; target: GrantCallTarget }> = [
    { label: 'omitted', key: 'own', args: {}, target: self },
    { label: 'exact id', key: 'own', args: { agent: 'viewer' }, target: self },
    { label: 'own name', key: 'named', args: { agent: 'Viewer name' }, target: self },
    { label: 'own address', key: 'named', args: { agent: 'viewer@this-machine' }, target: self },
    { label: 'connected other', key: 'connected', args: { agent: 'peer' }, target: { kind: 'agent', agentId: 'peer', relations: ['connected'] } },
    { label: 'helper other', key: 'helper', args: { agent: 'child' }, target: { kind: 'agent', agentId: 'child', relations: ['my_helper'] } },
    { label: 'other machine', key: 'far', args: { agent: 'viewer@another-machine' }, target: { kind: 'agent', agentId: 'viewer@another-machine', relations: [] } },
  ];
  const targets = [{ kind: 'self' }, { kind: 'any' }, { kind: 'connected' }, { kind: 'my_helpers' }] as const;
  const modes = ['allow', 'ask', 'off'] as const;
  const cases = callers.flatMap((person) => queries.flatMap((query) => (['changes', 'template'] as const).flatMap((layer) =>
    targets.flatMap((target, ti) => modes.map((mode, mi) => ({ person, query, layer, target, ti, mode, old: person.old[query.key][ti][mi] }))))));
  const oldReadRestrictions: Record<string, readonly Outcome[]> = {
    ordinary: ['ask', 'allow', 'allow', 'allow'], helper: ['ask', 'allow', 'allow', 'allow'], quick: ['ask', 'allow', 'allow', 'allow'],
    orchestrator: ['allow', 'allow', 'allow', 'allow'], dispatcher: ['ask', 'ask', 'ask', 'ask'],
    chat: ['refuse', 'refuse', 'refuse', 'refuse'], scribe: ['refuse', 'refuse', 'refuse', 'refuse'],
  };
  const outcome = (result: ReturnType<typeof connectionReadDecision>): Outcome => result.decision.outcome;

  it('preserves pre-split connection.manage override decisions across callers, queries, layers, targets, and modes', () => {
    for (const { person, query, layer, target, ti, mode, old } of cases) {
      const saved: AgentGrantChanges = { changes: [], [layer]: [{ action: 'connection.manage', target, mode }] };
      const grants = applyGrantChanges(defaultGrants(person.facts), saved, person.facts);
      const result = connectionReadDecision({ caller, grants, saved, verified: true, ...person.facts }, query.target, query.args);
      const expected = person.kind === 'dispatcher' && query.key === 'own' && ti >= 2 ? 'allow' : old;
      expect(outcome(result), `${person.kind} / ${query.label} / ${layer} / ${target.kind} / ${mode} (old=${old})`).toBe(expected);
    }
  });

  it('preserves default connection viewing decisions across callers and queries', () => {
    for (const person of callers) {
      for (const query of queries) {
        const grants = defaultGrants(person.facts);
        const result = connectionReadDecision({ caller, grants, saved: undefined, verified: true, ...person.facts }, query.target, query.args);
        expect(outcome(result), `${person.kind} default / ${query.label}`).toBe(person.kind === 'dispatcher' && query.key === 'own' ? 'allow' : person.defaults[query.key]);
      }
    }
  });

  it('keeps old agent.read restrictions across callers, layers, targets, and modes', () => {
    for (const person of callers) {
      for (const layer of ['changes', 'template'] as const) {
        for (const [ti, target] of targets.entries()) {
          for (const mode of ['ask', 'off'] as const) {
            const saved: AgentGrantChanges = { changes: [], [layer]: [{ action: 'agent.read', target, mode }] };
            const grants = applyGrantChanges(defaultGrants(person.facts), saved, person.facts);
            const result = connectionReadDecision({ caller, grants, saved, verified: true, ...person.facts }, self, {});
            const old = oldReadRestrictions[person.kind][ti];
            const expected = person.kind === 'dispatcher' && ti >= 2 ? 'allow' : old;
            expect(outcome(result), `${person.kind} / ${layer} / ${target.kind} / ${mode}`).toBe(expected);
          }
        }
      }
    }
  });

  it('keeps both old layers when own and template connection.manage rows interact', () => {
    for (const { own, ownTarget, template, templateTarget, old } of [
      { own: 'allow', ownTarget: 'self', template: 'off', templateTarget: 'any', old: 'allow' },
      { own: 'off', ownTarget: 'self', template: 'ask', templateTarget: 'any', old: 'ask' },
      { own: 'allow', ownTarget: 'any', template: 'ask', templateTarget: 'self', old: 'allow' },
      { own: 'off', ownTarget: 'any', template: 'allow', templateTarget: 'self', old: 'allow' },
      { own: 'ask', ownTarget: 'self', template: 'allow', templateTarget: 'any', old: 'allow' },
    ] as const) {
      const saved: AgentGrantChanges = { changes: [{ action: 'connection.manage', target: { kind: ownTarget }, mode: own }], template: [{ action: 'connection.manage', target: { kind: templateTarget }, mode: template }] };
      const grants = applyGrantChanges(defaultGrants(callers[0].facts), saved);
      expect(outcome(connectionReadDecision({ caller, grants, saved, verified: true, ...callers[0].facts }, self, {})), `${ownTarget}=${own} / template ${templateTarget}=${template}`).toBe(old);
    }
  });

});

describe('explicit view rows decide independently (#5861)', () => {
  const caller = { kind: 'agent', agentId: 'viewer', projectPath: PROJECT } as const;
  const override = [['allow', 'allow', 'allow'], ['ask', 'ask', 'ask'], ['refuse', 'refuse', 'refuse']] as const;
  const ownFallback = [['allow', 'ask', 'ask'], ['allow', 'ask', 'ask'], ['allow', 'ask', 'ask']] as const;
  const otherFallback = [['allow', 'ask', 'refuse'], ['allow', 'ask', 'refuse'], ['allow', 'ask', 'refuse']] as const;
  const queries = [
    { label: 'own id', target: { kind: 'agent', agentId: 'viewer', relations: ['self'] }, args: { agent: 'viewer' }, key: 0 },
    { label: 'own name', target: { kind: 'agent', agentId: 'viewer', relations: ['self'] }, args: { agent: 'Viewer' }, key: 0 },
    { label: 'own address', target: { kind: 'agent', agentId: 'viewer', relations: ['self'] }, args: { agent: 'viewer@this-machine' }, key: 0 },
    { label: 'connected', target: { kind: 'agent', agentId: 'peer', relations: ['connected'] }, args: { agent: 'peer' }, key: 1 },
    { label: 'helper', target: { kind: 'agent', agentId: 'child', relations: ['my_helper'] }, args: { agent: 'child' }, key: 2 },
    { label: 'other', target: { kind: 'agent', agentId: 'other', relations: [] }, args: { agent: 'other' }, key: 3 },
  ] as const;
  const rows = [
    { kind: 'self', expected: [override, otherFallback, otherFallback, otherFallback] },
    { kind: 'any', expected: [override, override, override, override] },
    { kind: 'connected', expected: [ownFallback, override, otherFallback, otherFallback] },
    { kind: 'my_helpers', expected: [ownFallback, otherFallback, override, otherFallback] },
  ] as const;
  const modes = ['allow', 'ask', 'off'] as const;
  const cases = (['changes', 'template'] as const).flatMap(layer => rows.flatMap(row => queries.flatMap(query => modes.flatMap((view, vi) => modes.map((manage, mi) => ({ layer, row, query, view, manage, expected: row.expected[query.key][vi][mi] }))))));
  it('applies explicit view choices independently of connection.manage across layers, targets, queries, and modes', () => {
    const facts = { dispatcher: false, helper: false, orchestrates: false, crossProject: false };
    for (const { layer, row, query, view, manage, expected } of cases) {
      const management: GrantChange = { action: 'connection.manage', target: { kind: 'any' }, mode: manage };
      const choice: GrantChange = { action: 'connection.read', target: { kind: row.kind }, mode: view };
      const saved: AgentGrantChanges = { changes: layer === 'changes' ? [management, choice] : [management], ...(layer === 'template' && { template: [choice] }) };
      const grants = applyGrantChanges(defaultGrants(facts), saved);
      expect(connectionReadDecision({ caller, grants, saved, verified: true }, query.target, query.args).decision.outcome, `${layer} ${row.kind}=${view} / manage=${manage} / ${query.label}`).toBe(expected);
    }
  });

  it('merges by key before deciding, and only explicit view Allows beat view Asks and Offs', () => {
    const self = { kind: 'self' } as const;
    const any = { kind: 'any' } as const;
    const target: GrantCallTarget = { kind: 'agent', agentId: caller.agentId, relations: ['self'] };
    for (const [ownTarget, templateTarget, expected] of [[self, self, 'refuse'], [self, any, 'allow']] as const) {
      const saved: AgentGrantChanges = { changes: [{ action: 'connection.read', target: ownTarget, mode: 'off' }], template: [{ action: 'connection.read', target: templateTarget, mode: 'allow' }] };
      expect(connectionReadDecision({ caller, grants: [], saved, verified: true }, target, {}).decision.outcome).toBe(expected);
    }
  });
});

describe('Ask first (#2970)', () => {
  beforeEach(() => {
    setupCallers();
  });
  const wire = { binding: { targetKind: 'agent' as const, targetId: 'peer' } };
  const read = { actions: ['agent.read'] as const, target: 'connected' as const };

  it('requires the group Admin grant, including Ask first, for its Actions', async () => {
    const members = vi.spyOn(bindingManager, 'getAllBindings').mockReturnValue([{ agentId: 'plain', targetId: 'gp1', targetKind: 'group-project' }] as never);
    registerActionOwnerLookup((args) => args.id === 'group-action' ? { actionId: 'group-action', groupProjectId: 'gp1' } : undefined);
    const grants = [
      { actions: ['action.write'] as const, target: 'action_arg' as const },
      { actions: ['group_project.admin'] as const, target: 'action_group_project' as const },
    ];
    try {
      expect(checkToolGrant('plain', grants, { id: 'group-action' })).toMatchObject({ ok: false, reason: 'no_grant' });
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'group_project.admin', target: { kind: 'group_project', id: 'gp1' }, mode: 'ask' }] }));
      expect(checkToolGrant('plain', grants, { id: 'group-action' })).toMatchObject({ ok: false, reason: 'ask_first', asks: [{ action: 'group_project.admin' }] });
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'group_project.admin', target: { kind: 'group_project', id: 'gp1' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', grants, { id: 'group-action' }).ok).toBe(true);
      members.mockReturnValue([]);
      expect(checkToolGrant('plain', grants, { id: 'group-action' })).toMatchObject({ ok: false, reason: 'no_grant' });
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'group_project.admin', target: { kind: 'any' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', grants, { id: 'group-action' })).toMatchObject({ ok: false, reason: 'no_grant' });
      expect(checkToolGrant('plain', grants, { id: 'unknown' }).ok).toBe(false);
    } finally {
      registerActionOwnerLookup(null);
      members.mockRestore();
      await updateAgentGrantChanges('plain', () => undefined);
    }
  });

  it('a permission set to Ask first asks, and the tool stays listed', async () => {
    await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'ask' }] }));
    try {
      const check = checkToolGrant('plain', read, {});
      expect(check).toMatchObject({ ok: false, reason: 'ask_first', asks: [{ action: 'agent.read', where: 'an agent you are connected to' }] });
      expect(isListable(check)).toBe(true);
      expect(isListable(checkToolGrant('plain', { actions: ['settings.app.write'], target: 'app' }, {}))).toBe(false);
      const status = registerAll().find((t) => t.kind === 'agent' && t.name === 'get_status')!;
      expect(checkToolGrant('plain', status.grant, {}, wire)).toMatchObject({ reason: 'ask_first' });
    } finally {
      await updateAgentGrantChanges('plain', () => undefined);
    }
  });

  it('a refusal wins over an ask, so the user is never asked for a call that would fail', async () => {
    await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'ask' }] }));
    try {
      const both: ToolGrant = [read, { actions: ['settings.app.write'], target: 'app' }];
      expect(checkToolGrant('plain', both, {})).toMatchObject({ ok: false, reason: 'no_grant' });
    } finally {
      await updateAgentGrantChanges('plain', () => undefined);
    }
  });

  it('a tool that asks itself gets the call (start_helper, dispose_helper)', async () => {
    await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'ask' }] }));
    try {
      expect(checkToolGrant('plain', { ...read, askHandledByTool: true }, {}).ok).toBe(true);
    } finally {
      await updateAgentGrantChanges('plain', () => undefined);
    }
  });

  it('an orchestrator\'s approval setting reaches the call (#2970), and the helper tools ask themselves', () => {
    setOrchestrationEnabled('orchestrator', true, { crossProject: true, control: 'ask-everything' });
    const tools = registerAll();
    const dispose = { actions: ['agent.dispose'] as const, target: 'my_helpers' as const };
    expect(checkToolGrant('orchestrator', dispose, {})).toMatchObject({ reason: 'ask_first', asks: [{ action: 'agent.dispose', where: 'your helpers' }] });
    for (const name of ['dispose_helper', 'hand_off', 'start_helper']) {
      expect(checkToolGrant('orchestrator', tools.find((t) => t.name === name)!.grant, {}).ok).toBe(true);
    }
    setOrchestrationEnabled('orchestrator', true, { crossProject: true, control: 'hands-off' });
    expect(checkToolGrant('orchestrator', dispose, {}).ok).toBe(true);
  });

  it('the Dispatcher\'s app settings write asks by default', () => {
    expect(checkToolGrant('dispatcher', { actions: ['settings.app.write'], target: 'app' }, {})).toMatchObject({ reason: 'ask_first', asks: [{ where: 'the app' }] });
  });

  it('the Dispatcher asks first to add or open a project; no one else can (#3050)', () => {
    const add: ToolGrant = { actions: ['project.add'], target: 'all_projects' };
    expect(checkToolGrant('dispatcher', add, {})).toMatchObject({ reason: 'ask_first', asks: [{ action: 'project.add', where: 'projects' }] });
    for (const caller of ['plain', 'orchestrator', 'helper']) expect(checkToolGrant(caller, add, {}), caller).toMatchObject({ ok: false, reason: 'no_grant' });
  });

  it('a person can switch the Dispatcher\'s project.add to Allow or Off (#3050)', async () => {
    const add: ToolGrant = { actions: ['project.add'], target: 'all_projects' };
    const target = { kind: 'project', project: 'any' } as const;
    try {
      await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'project.add', target, mode: 'allow' }] }));
      expect(checkToolGrant('dispatcher', add, {}).ok).toBe(true);
      await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'project.add', target, mode: 'off' }] }));
      expect(checkToolGrant('dispatcher', add, {})).toMatchObject({ ok: false, reason: 'no_grant' });
    } finally {
      await updateAgentGrantChanges('dispatcher', () => undefined);
    }
  });

  it('every agent can ask for a permission for itself', () => {
    const request = registerAll().find((t) => t.name === 'request_grant')!;
    for (const caller of CALLERS) expect(checkToolGrant(caller, request.grant, {}).ok).toBe(true);
  });
});

describe('a helper template\'s permissions are capped by its orchestrator (#2971)', () => {
  beforeEach(() => {
    setupCallers();
  });

  const childView = (template: ReturnType<typeof capToHolder>, target: GrantCallTarget) => {
    const saved = withTemplateGrants(undefined, template);
    const grants = applyGrantChanges(defaultGrants({ dispatcher: false, helper: true, orchestrates: false, crossProject: false }), saved);
    return connectionReadDecision({ caller: { kind: 'agent', agentId: 'new-helper', projectPath: PROJECT }, grants, saved, verified: true }, target, { agent: target.agentId }).decision;
  };
  const connected: GrantCallTarget = { kind: 'agent', agentId: 'peer', relations: ['connected'], projectPath: PROJECT };
  const other: GrantCallTarget = { kind: 'agent', agentId: 'other-peer', relations: [], projectPath: PROJECT };

  it.each([
    { manage: 'connected', view: 'any', cappedMode: 'allow' },
    { manage: 'any', view: 'connected', cappedMode: 'ask' },
  ] as const)('keeps the template view $view Off with manage $manage Allow and a giver who asks', async ({ manage, view, cappedMode }) => {
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [
      { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'any' }, mode: 'ask' },
    ] }));
    const template = [
      { action: 'connection.manage', target: { kind: manage }, mode: 'allow' },
      { action: 'connection.read', target: { kind: view }, mode: 'off' },
    ] as const;
    const capped = capToHolder('orchestrator', template);
    expect(capped).toEqual([{ ...template[0], mode: cappedMode }, template[1]]);
    expect(childView(capped, connected)).toMatchObject({ outcome: 'refuse', reason: 'no_grant' });
    // Without a lower holder ceiling, the template keeps exactly its own choices.
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [
      { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'any' }, mode: 'allow' },
    ] }));
    const unchanged = capToHolder('orchestrator', template);
    expect(unchanged).toEqual(template);
    expect(childView(unchanged, connected)).toMatchObject({ outcome: 'refuse', reason: 'no_grant' });
    if (manage === 'any') expect(childView(unchanged, other).outcome).toBe('allow');
  });

  it('preserves a capped template view restriction while lowering management', async () => {
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected' }, mode: 'ask' },
    ] }));
    const manage = { action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' } as const;
    const view = { action: 'connection.read', target: { kind: 'project', project: { path: PROJECT } }, mode: 'allow' } as const;
    const capped = capToHolder('orchestrator', [manage, view]);
    expect(capped).toEqual([
      { ...manage, mode: 'ask' }, { ...view, mode: 'off' },
    ]);
    expect(childView(capped, connected)).toMatchObject({ outcome: 'refuse', reason: 'no_grant' });
  });

  it('caps two management rows independently of their order', async () => {
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [
      { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected' }, mode: 'off' },
    ] }));
    const management = [
      { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' },
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' },
    ] as const;
    const key = (rows: ReturnType<typeof capToHolder>) => rows.map(g => `${g.action}@${g.target.kind}:${g.mode}`).sort();
    const forward = capToHolder('orchestrator', management);
    const reverse = capToHolder('orchestrator', [...management].reverse());
    expect(key(forward)).toEqual([
      'connection.manage@any:off', 'connection.manage@connected:off',
    ]);
    expect(key(reverse)).toEqual(key(forward));
    for (const capped of [forward, reverse]) {
      expect(childView(capped, connected)).toMatchObject({ outcome: 'refuse', reason: 'no_grant' });
      expect(childView(capped, other)).toMatchObject({ outcome: 'refuse', reason: 'no_grant' });
    }
  });

  it.each([
    { view: 'allow', expected: 'allow' },
    { view: 'ask', expected: 'ask' },
    { view: 'off', expected: 'refuse' },
  ] as const)('keeps the existing inherited $view ceiling when the template has no view choices', async ({ view, expected }) => {
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [
      { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'any' }, mode: view },
    ] }));
    const manage = { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' } as const;
    const capped = capToHolder('orchestrator', [manage]);
    expect(capped).toEqual([{ ...manage, mode: view }]);
    expect(childView(capped, connected).outcome).toBe(expected);
    expect(childView(capped, other).outcome).toBe(expected);
  });

  it.each([
    { management: 'allow', view: 'off', target: 'self', expected: 'off' },
    { management: 'allow', view: 'ask', target: 'connected', expected: 'ask' },
    { management: 'off', view: 'allow', target: 'any', expected: 'allow' },
    { management: 'ask', view: 'allow', target: 'self', expected: 'ask' },
  ] as const)('caps a wide view choice across narrower explicit rows: $management / $view on $target', async ({ management, view, target, expected }) => {
    await updateAgentGrantChanges('plain', () => ({ changes: [
      { action: 'connection.manage', target: { kind: 'any' }, mode: management },
      { action: 'connection.read', target: { kind: target }, mode: view },
    ] }));
    const requested = [{ action: 'connection.read', target: { kind: 'any' }, mode: 'allow' }] as const;
    expect(capToHolder('plain', requested)[0].mode).toBe(expected);
    await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }] }));
    expect(capToHolder('plain', requested)[0].mode).toBe('allow');
  });

  it.each([
    { target: 'any', view: 'off', expected: 'off' },
    { target: 'any', view: 'ask', expected: 'ask' },
    { target: 'connected', view: 'off', expected: 'off' },
    { target: undefined, view: undefined, expected: undefined },
  ] as const)('caps viewing inherited from management: $view on $target', async ({ target, view, expected }) => {
    const manage = { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' } as const;
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [manage, ...(target && view ? [{ action: 'connection.read' as const, target: { kind: target }, mode: view }] : [])] }));
    expect(capToHolder('orchestrator', [manage])).toEqual([{ ...manage, mode: expected ?? 'allow' }]);
    // An existing exact view row keeps its normal cap, without a second copy.
    const capped = capToHolder('orchestrator', [manage, { action: 'connection.read', target: { kind: 'any' }, mode: 'allow' }]);
    expect(capped).toEqual([manage, { action: 'connection.read', target: { kind: 'any' }, mode: expected ?? 'allow' }]);
  });

  it('caps management by viewing even when a template resets its view row', async () => {
    const manage = { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' } as const;
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [{ ...manage, mode: 'ask' }, { action: 'connection.read', target: { kind: 'any' }, mode: 'off' }] }));
    expect(capToHolder('orchestrator', [manage])).toEqual([{ ...manage, mode: 'off' }]);
    const reset = { action: 'connection.read', target: { kind: 'any' }, mode: null } as const;
    expect(capToHolder('orchestrator', [manage, reset])).toEqual([{ ...manage, mode: 'off' }, reset]);
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [{ ...manage, mode: 'off' }] }));
    expect(capToHolder('orchestrator', [manage])).toEqual([{ ...manage, mode: 'off' }]);
  });

  it('does not turn two literal-project view grants into an any-project grant', async () => {
    await updateAgentGrantChanges('orchestrator', () => ({ changes: ['/p', '/other/'].map(path => ({ action: 'connection.read', target: { kind: 'project', project: { path } }, mode: 'allow' })) }));
    const requested = { action: 'connection.read', target: { kind: 'project', project: 'any' }, mode: 'allow' } as const;
    expect(capToHolder('orchestrator', [requested])).toEqual([{ ...requested, mode: 'off' }]);
  });

  it('checks viewing over any project when own-project management is delegated elsewhere', async () => {
    const manage = { action: 'connection.manage', target: { kind: 'project', project: 'own' }, mode: 'allow' } as const;
    agentRegistry.register('orchestrator', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    try {
      await updateAgentGrantChanges('orchestrator', () => ({ changes: [
        { ...manage, target: { kind: 'any' } },
        { action: 'connection.read', target: manage.target, mode: 'allow' },
        { action: 'connection.read', target: { kind: 'project', project: { path: '/other-project' } }, mode: 'off' },
      ] }));
      expect(capToHolder('orchestrator', [manage])).toEqual([manage]);
      expect(capToHolder('orchestrator', [manage], { elsewhere: true })).toEqual([{ ...manage, mode: 'off' }]);
    } finally { agentRegistry.untrack('orchestrator'); }
  });

  it('caps each entry to what the orchestrator holds, never dropping one (which would leave a wider default)', async () => {
    const app = { kind: 'app' as const };
    const connected = { kind: 'connected' as const };
    const grants = [
      { action: 'agent.message' as const, target: connected, mode: 'off' as const },
      { action: 'settings.app.write' as const, target: app, mode: 'allow' as const },
      { action: 'models.read' as const, target: app, mode: 'allow' as const },
      { action: 'agent.read' as const, target: connected, mode: 'ask' as const },
    ];
    expect(capToHolder('orchestrator', grants).map((g) => `${g.action}:${g.mode}`))
      .toEqual(['agent.message:off', 'settings.app.write:off', 'models.read:allow', 'agent.read:ask']);
    // An orchestrator that only asks passes Ask first; one with it Off passes Off.
    await updateAgentGrantChanges('orchestrator', () => ({ changes: [
      { action: 'models.read', target: app, mode: 'ask' },
      { action: 'agent.read', target: connected, mode: 'off' },
    ] }));
    try {
      expect(capToHolder('orchestrator', grants).map((g) => `${g.action}:${g.mode}`))
        .toEqual(['agent.message:off', 'settings.app.write:off', 'models.read:ask', 'agent.read:off']);
    } finally {
      await updateAgentGrantChanges('orchestrator', () => undefined);
    }
  });

  it('in another project, its own project needs the orchestrator to hold any project', () => {
    const own = [{ action: 'project.read' as const, target: { kind: 'project' as const, project: 'own' as const }, mode: 'allow' as const }];
    expect(capToHolder('plain', own)[0].mode).toBe('allow');
    expect(capToHolder('plain', own, { elsewhere: true })[0].mode).toBe('off');
    // The cross-project orchestrator holds project.read on any project.
    expect(capToHolder('orchestrator', own, { elsewhere: true })[0].mode).toBe('allow');
  });
});

describe('handoff agreement grants', () => {
  beforeEach(() => {
    setupCallers();
  });
  it.each(['handoff.offer', 'handoff.accept'] as const)('%s defaults Off for every non-Dispatcher and Ask for the Dispatcher', (action) => {
    const grant = { actions: [action], target: 'handoff_peer' as const };
    const targets = new Map([[grant, [{ kind: 'agent' as const, agentId: 'peer', relations: ['connected' as const] }]]]);
    for (const caller of ['plain', 'orchestrator', 'helper']) expect(checkToolGrant(caller, grant, { to: 'peer' }, undefined, targets)).toMatchObject({ ok: false, reason: 'no_grant' });
    expect(checkToolGrant('dispatcher', grant, { to: 'peer' }, undefined, targets)).toMatchObject({ ok: false, reason: 'ask_first' });
    expect(isListable(checkToolGrant('dispatcher', grant, {}, undefined, undefined, true))).toBe(true);
    expect(isListable(checkToolGrant('plain', grant, {}, undefined, undefined, true))).toBe(false);
  });

  it('enforces the resolved peer target on every call and fails closed if resolution was unsafe', async () => {
    const grant = { actions: ['handoff.offer' as const], target: 'handoff_peer' as const };
    expect(checkToolGrant('dispatcher', grant, {})).toMatchObject({ ok: false, reason: 'no_grant' });
    const args = { to: 'peer' };
    const connected = new Map([[grant, [{ kind: 'agent' as const, agentId: 'peer', relations: ['connected' as const] }]]]);
    const unrelated = new Map([[grant, [{ kind: 'agent' as const, agentId: 'other', relations: [] }]]]);
    try {
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'handoff.offer', target: { kind: 'connected' }, mode: 'allow' }] }));
      expect(checkToolGrant('plain', grant, args, undefined, connected).ok).toBe(true);
      expect(checkToolGrant('plain', grant, args, undefined, unrelated).ok).toBe(false);
      expect(checkToolGrant('plain', grant, args).ok).toBe(false);
      await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'handoff.offer', target: { kind: 'connected' }, mode: 'ask' }] }));
      expect(checkToolGrant('plain', grant, args, undefined, connected)).toMatchObject({ ok: false, reason: 'ask_first' });
      await updateAgentGrantChanges('plain', () => undefined);
      expect(checkToolGrant('plain', grant, args, undefined, connected).ok).toBe(false);
    } finally { await updateAgentGrantChanges('plain', () => undefined); }
  });
});

it('keeps remote Dispatcher default parity when the locally connected controller is asleep', () => {
  setMcpCaller('connected-agent', userData.dir, {});
  setDispatcherIdLookup((id) => id === 'sleeping-controller');
  const bindings = vi.spyOn(bindingManager, 'getBindingsForAgent').mockReturnValue([{ targetKind: 'agent', targetId: 'sleeping-controller' }] as ReturnType<typeof bindingManager.getBindingsForAgent>);
  try {
    expect(checkToolGrant('connected-agent', { actions: ['agent.message'], target: 'remote_dispatcher' }, {})).toEqual({ ok: true });
    bindings.mockReturnValue([]);
    expect(checkToolGrant('connected-agent', { actions: ['agent.message'], target: 'remote_dispatcher' }, {})).toMatchObject({ ok: false, reason: 'no_grant' });
  } finally { bindings.mockRestore(); setDispatcherIdLookup(null); }
});

describe('agent.observe Fixed Rule 2 and facts.scribe MCP enforcement (#4750)', () => {
  beforeEach(() => {
    setupCallers();
  });

  it('allows the Dispatcher controller to capToHolder scoped agent.observe targets while ordinary agents cap to off', () => {
    const targets = [
      { kind: 'app' as const },
      { kind: 'connected' as const },
      { kind: 'my_helpers' as const },
      { kind: 'project' as const, project: 'own' as const },
      { kind: 'project' as const, project: 'any' as const },
      { kind: 'project' as const, project: { path: '/work/repo' } },
      { kind: 'any' as const },
    ];
    const requested = targets.map((target) => ({ action: 'agent.observe' as const, target, mode: 'allow' as const }));
    expect(capToHolder('dispatcher', requested).map((g) => g.mode)).toEqual(targets.map(() => 'allow'));
    expect(capToHolder('orchestrator', requested).map((g) => g.mode)).toEqual(targets.map(() => 'off'));
    expect(capToHolder('plain', requested).map((g) => g.mode)).toEqual(targets.map(() => 'off'));
  });

  it('lists only read-only tools for a scribe caller and fails closed on every mutating tool, even with widest target or misconfigured policy', async () => {
    const registered = registerAll();
    const annotationsByName = new Map(registered.map((t) => [`${t.kind}:${t.name}`, t.annotations]));
    bindingManager._resetForTesting();
    for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
    try {
      agentRegistry.register('scribe', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.register('peer', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.register('dispatcher', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
      // Even with orchestration on, and bindings to peer/parent/browser/group, a scribe sees and
      // invokes ONLY read-only tools, its own note, and messages to the Dispatcher that has it.
      setMcpCaller('scribe', PROJECT, { parentAgentId: 'dispatcher', scribe: true });
      setOrchestrationEnabled('scribe', true, { crossProject: true });
      bindingManager.bind('scribe', { targetId: 'peer', targetKind: 'agent', label: 'Peer' });
      bindingManager.bind('scribe', { targetId: 'dispatcher', targetKind: 'agent', label: 'Dispatcher' });
      bindingManager.bind('scribe', { targetId: 'b1', targetKind: 'browser', label: 'Browser' });
      bindingManager.bind('scribe', { targetId: 'gp1', targetKind: 'group-project', label: 'Group' });

      const listed = getScopedToolList('scribe');
      const listedNames = listed.map((t) => t.name);
      expect(listed.length).toBeGreaterThan(0);
      // Read-only wire tools for peer are listed.
      const peerBinding = bindingManager.getBindingsForAgent('scribe').find((b) => b.targetId === 'peer')!;
      expect(listedNames).toContain(buildToolName(peerBinding, 'get_status'));
      expect(listedNames).toContain(buildToolName(peerBinding, 'read_output'));
      expect(listedNames).toContain(buildToolName(peerBinding, 'check_connectivity'));
      expect(listedNames).toContain('message_parent');
      expect(listedNames).toContain('add_scribe_note');
      expect(listedNames).not.toContain(buildToolName(peerBinding, 'send_message'));
      const parentBinding = bindingManager.getBindingsForAgent('scribe').find((b) => b.targetId === 'dispatcher')!;
      // Every listed tool must be read-only, its note, or a message to its parent
      // (no destructive, start, stop, answer, or approve tools).
      const scribeWriteTools = new Set(['add_scribe_note', 'message_parent', ...['send_message', 'send_file'].map((tool) => buildToolName(parentBinding, tool))]);
      for (const def of listed) {
        const suffix = def.name.includes('__') ? def.name.split('__').pop()! : def.name;
        const kind = def.name.startsWith('clubhouse__') ? 'agent'
          : def.name.startsWith('browser__') ? 'browser'
            : def.name.startsWith('group__') ? 'group-project'
              : 'global';
        const ann = annotationsByName.get(`${kind}:${suffix}`);
        if (scribeWriteTools.has(def.name)) {
          expect(ann?.readOnlyHint, `scribe write tool ${def.name}`).toBe(false);
        } else {
          expect(ann?.readOnlyHint, `listed tool ${def.name} must be readOnlyHint: true`).toBe(true);
        }
        expect(ann?.destructiveHint, `listed tool ${def.name} must not be destructive`).toBe(false);
      }

      // Mutating global tools (including cancel_delivery which checks agent.read on self) fail closed.
      const mutatingGlobalCalls: Array<[string, Record<string, unknown>]> = [
        ['cancel_delivery', { delivery_id: 'd1' }],
        ['request_grant', { action: 'agent.message', target: 'parent', reason: 'test' }],
        ['notify_user', { message: 'hi' }],
        ['create_action', { trigger: { kind: 'schedule' }, steps: [{ kind: 'notify', text: 'x' }] }],
        ['subscribe', { event: 'agent.woke' }],
        ['start_helper', { prompt: 'x' }],
        ['start_scribe', { title: 'x', brief: 'x', agents: ['peer'] }],
        ['stop_scribe', { scribeId: 'scribe' }],
        ['extend_scribe', { scribeId: 'scribe', addMinutes: 10 }],
        ['dispose_helper', { helper: 'peer' }],
        ['answer_helper_question', { helper: 'peer', answers: [] }],
        ['connect_agents', { from: 'scribe', to: 'peer' }],
        ['send_file_to_computer', { machine: 'm', path: '/tmp/a' }],
        ['offer_handoff', { to: 'peer', task: 't', brief: 'b', mode: 'worktree' }],
        ['write_memory', { file: 'x.md', content: 'x' }],
        ['update_agent', { color: 'rose' }],
        ['update_project', { color: 'rose' }],
        ['update_my_card', { purpose: 'x' }],
      ];
      for (const [toolName, args] of mutatingGlobalCalls) {
        const res = await callTool('scribe', toolName, args);
        expect(res.isError, `global mutating tool ${toolName} must fail closed`).toBe(true);
      }

      // Mutating wire tools on peer and parent fail closed.
      for (const binding of [peerBinding, parentBinding]) {
        for (const suffix of [...(binding === peerBinding ? ['send_message', 'send_file'] : []), 'clear_agent', 'compact_agent', 'wake_agent', 'sleep_agent', 'change_provider']) {
          const res = await callTool('scribe', buildToolName(binding, suffix), suffix === 'send_message' ? { message: 'hi' } : {});
          expect(res.isError, `wire mutating tool ${binding.targetId}:${suffix} must fail closed`).toBe(true);
        }
      }

      // Read-only wire tool check_connectivity passes the grant/group gate for scribe.
      const checkRes = await callTool('scribe', buildToolName(peerBinding, 'check_connectivity'), {});
      expect(checkRes.isError).toBeFalsy();
    } finally {
      bindingManager._resetForTesting();
      for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
    }
  });
});

describe('tools across computers (#5460)', () => {
  // Literals of their own, so a changed production set fails here.
  const AGENT_TOOLS = ['get_status', 'read_output', 'check_connectivity', 'send_message', 'send_file', 'clear_agent', 'compact_agent', 'wake_agent'];
  const CONTROLLER_TOOLS = ['add_project', 'preview_close_project', 'close_project', 'get_status', 'check_connectivity', 'send_message', 'send_file', 'hand_off_request'];
  const MANAGEMENT_TOOLS = ['set_agent_context_window', 'create_managed_agent', 'set_agent_setup', 'restart_agent', 'delete_agent', 'update_agent', 'update_project', 'sleep_remote_agent', 'preview_remote_agent_provider', 'change_remote_agent_provider'];
  const DISPATCHER_READS = ['list_agents', 'list_handoffs', 'list_pending_approvals', 'list_projects', 'inspect_helper', 'read_provider_usage'];
  const CONFIGURATION_READS = ['read_agent_config', 'read_settings', 'list_settings'];
  const createdAt = '2026-01-01T00:00:00.000Z';
  const linked = (...disabledTools: string[]) => ({ link: { createdAt }, disabledTools });
  const agentLink = { agentId: 'maker', machineId: 'machine', createdAt };
  const refused = (error: string, message: string) => ({ status: 403, error, message });
  const NOT_CONNECTED = refused('not_connected', 'That agent is not connected to you on its computer.');
  const CONTROLLER_FIXED = 'That tool is fixed off on controller connections.';
  const MANAGEMENT_ONLY = refused('tool_not_allowed', "Management runs only on this computer's Dispatcher, over its controller connection.");
  const DISPATCHER_OFF = refused('dispatcher_off', "That computer's Dispatcher is off. A person turns it on there. Nothing ran.");
  const wrongTarget = (tool: string) => refused('tool_not_allowed', `${tool} can't be used from another computer for that target.`);
  const incoming = (tool: string, call: Partial<IncomingRemoteCall> = {}) => checkIncomingRemoteTool({
    tool, args: {}, direction: () => linked(), controllerLink: () => false, ...call,
  });
  const available = { isAvailable: () => true };

  it('keeps the tools an agent, a setup read and news may use', () => {
    expect([...AGENT_CALL_TOOLS].sort()).toEqual([...AGENT_TOOLS].sort());
    for (const tool of [...AGENT_TOOLS, ...CONTROLLER_TOOLS, ...MANAGEMENT_TOOLS, ...DISPATCHER_READS, ...CONFIGURATION_READS]) {
      expect(isConfigurationReadTool(tool), tool).toBe(CONFIGURATION_READS.includes(tool));
      expect(isRemoteDispatcherNewsTool(tool), tool).toBe(tool === 'send_message' || tool === 'send_file');
    }
  });

  it('offers only the news tools on a news wire to a remote Dispatcher', () => {
    for (const tool of [...AGENT_TOOLS, 'hand_off_request']) {
      expect(wireToolEligible(tool, false), tool).toBe(true);
      expect(wireToolEligible(tool, true), tool).toBe(tool === 'send_message' || tool === 'send_file');
    }
  });

  it.each([false, true])('sends tools with a route of their own to it (group call: %s)', (groupCall) => {
    expect(checkRemoteToolRoute('list_actions', groupCall)).toEqual(refused('tool_not_allowed', 'Actions inventories require the dedicated read route.'));
    // list_projects is a Dispatcher read, so it gets that answer first.
    for (const tool of DISPATCHER_READS) {
      expect(checkRemoteToolRoute(tool, groupCall), tool).toEqual(refused('tool_not_allowed', 'Dispatcher reads require the dedicated read route.'));
    }
    for (const tool of MANAGEMENT_TOOLS) {
      expect(checkRemoteToolRoute(tool, groupCall), tool).toEqual(groupCall
        ? refused('tool_not_allowed', 'Management calls are never group calls.') : undefined);
    }
    for (const tool of [...AGENT_TOOLS, ...CONFIGURATION_READS, 'sleep_agent']) expect(checkRemoteToolRoute(tool, groupCall), tool).toBeUndefined();
  });

  it.each(CONFIGURATION_READS)('%s needs the connection or the verified Dispatcher, and its switch on', (tool) => {
    const isDispatcher = vi.fn(() => false);
    expect(checkIncomingConfigurationRead(tool, linked(), isDispatcher)).toBeUndefined();
    expect(checkIncomingConfigurationRead(tool, linked('read_output'), isDispatcher)).toBeUndefined();
    expect(isDispatcher).not.toHaveBeenCalled();
    expect(checkIncomingConfigurationRead(tool, undefined, isDispatcher)).toEqual(NOT_CONNECTED);
    // A direction with no source left is not a connection, and says so before its switch.
    expect(checkIncomingConfigurationRead(tool, { disabledTools: [tool] }, isDispatcher)).toEqual(NOT_CONNECTED);
    expect(checkIncomingConfigurationRead(tool, undefined, () => true)).toBeUndefined();
    const off = refused('tool_denied', 'Configuration reads are off on this connection.');
    expect(checkIncomingConfigurationRead(tool, linked(tool), isDispatcher)).toEqual(off);
    expect(checkIncomingConfigurationRead(tool, { disabledTools: [tool] }, () => true)).toEqual(off);
  });

  it('allows each target only its own tools', () => {
    for (const tool of [...new Set([...AGENT_TOOLS, ...CONTROLLER_TOOLS, ...MANAGEMENT_TOOLS, 'sleep_agent', 'screenshot'])]) {
      expect(incoming(tool), `${tool} on an agent`).toEqual(AGENT_TOOLS.includes(tool) ? undefined : wrongTarget(tool));
      expect(incoming(tool, { dispatcher: available, controllerLink: () => true }), `${tool} on the Dispatcher`)
        .toEqual([...CONTROLLER_TOOLS, ...MANAGEMENT_TOOLS].includes(tool) ? undefined : wrongTarget(tool));
    }
  });

  it('refuses a call to a Dispatcher that is off before looking at the connection', () => {
    const direction = vi.fn((): undefined => undefined), controllerLink = vi.fn(() => false), isAvailable = vi.fn(() => false);
    const call = { dispatcher: { isAvailable }, direction, controllerLink };
    expect(incoming('read_output', call)).toEqual(wrongTarget('read_output'));
    expect(isAvailable).not.toHaveBeenCalled();
    expect(incoming('send_message', call)).toEqual(DISPATCHER_OFF);
    expect(incoming('update_agent', call)).toEqual(DISPATCHER_OFF);
    expect(direction).not.toHaveBeenCalled();
    expect(controllerLink).not.toHaveBeenCalled();
  });

  it('accepts any live source as the connection, and none once they are gone', () => {
    const sources = [{ link: { createdAt } }, { cardLink: { createdAt } }, { agentLinks: [agentLink] }];
    for (const source of sources) {
      expect(incoming('send_message', { direction: () => ({ ...source, disabledTools: [] }) })).toBeUndefined();
    }
    const controllerLink = vi.fn(() => true);
    expect(incoming('send_message', { direction: (): undefined => undefined, controllerLink })).toEqual(NOT_CONNECTED);
    // The connection answers before its switches.
    expect(incoming('send_message', { direction: () => ({ disabledTools: ['send_message'] }), controllerLink })).toEqual(NOT_CONNECTED);
    expect(incoming('send_message', {
      direction: () => ({ agentLinks: [{ ...agentLink, removedAt: createdAt }], disabledTools: [] }), controllerLink,
    })).toEqual(NOT_CONNECTED);
    expect(controllerLink).not.toHaveBeenCalled();
  });

  it('applies the direction switches to agents before the controller rule, never to the Dispatcher', () => {
    for (const tool of AGENT_TOOLS) {
      expect(incoming(tool, { direction: () => linked(tool), controllerLink: () => true }), tool)
        .toEqual(refused('tool_denied', `${tool} is turned off on this connection.`));
    }
    expect(incoming('send_message', { dispatcher: available, direction: () => linked('send_message') })).toBeUndefined();
    expect(incoming('send_message', { dispatcher: available, direction: (): undefined => undefined })).toBeUndefined();
  });

  it('refuses a wake with a first prompt while sending messages is off', () => {
    const direction = () => linked('send_message');
    const promptOff = refused('tool_denied', 'Sending a first prompt is turned off on this connection.');
    expect(incoming('wake_agent', { args: { message: 'Start' }, direction })).toEqual(promptOff);
    expect(incoming('wake_agent', { args: { message: '' }, direction })).toEqual(promptOff);
    expect(incoming('wake_agent', { args: { message: null }, direction })).toBeUndefined();
    expect(incoming('wake_agent', { direction })).toBeUndefined();
    expect(incoming('wake_agent', { args: { message: 'Start' } })).toBeUndefined();
    expect(incoming('get_status', { args: { message: 'Start' }, direction })).toBeUndefined();
    expect(incoming('wake_agent', { args: { message: 'Start' }, direction: () => linked('wake_agent', 'send_message') }))
      .toEqual(refused('tool_denied', 'wake_agent is turned off on this connection.'));
  });

  it('keeps the controller connection to its fixed tools', () => {
    for (const tool of AGENT_TOOLS) {
      expect(incoming(tool, { controllerLink: () => true }), tool)
        .toEqual(CONTROLLER_TOOLS.includes(tool) ? undefined : refused('tool_denied', CONTROLLER_FIXED));
    }
  });

  it('runs management only on the Dispatcher over its controller connection', () => {
    for (const tool of MANAGEMENT_TOOLS) {
      expect(incoming(tool, { dispatcher: available }), tool).toEqual(MANAGEMENT_ONLY);
      expect(incoming(tool, { dispatcher: available, controllerLink: () => true }), tool).toBeUndefined();
      // An agent target refuses it as a tool it never takes.
      expect(incoming(tool, { controllerLink: () => true }), tool).toEqual(wrongTarget(tool));
    }
  });

  it('refuses the same tools before sending, except setup reads', () => {
    for (const tool of [...new Set([...AGENT_TOOLS, ...CONTROLLER_TOOLS, ...MANAGEMENT_TOOLS, ...CONFIGURATION_READS])]) {
      const callable = [...CONTROLLER_TOOLS, ...MANAGEMENT_TOOLS, ...CONFIGURATION_READS].includes(tool);
      expect(outgoingRemoteToolRefusal(tool, true), tool).toBe(callable ? undefined : CONTROLLER_FIXED);
      expect(outgoingRemoteToolRefusal(tool, false), tool).toBe(MANAGEMENT_TOOLS.includes(tool)
        ? "Management on another computer uses this Dispatcher's controller connection to it, which is not set up." : undefined);
    }
  });

  it('rechecks the connection, its switch and the controller rule for a call admitted earlier', () => {
    expect(remoteDirectionPermits(linked(), 'read_output')).toBe(true);
    expect(remoteDirectionPermits(undefined, 'read_output')).toBe(false);
    expect(remoteDirectionPermits({ disabledTools: [] }, 'read_output')).toBe(false);
    expect(remoteDirectionPermits(linked('read_output'), 'read_output')).toBe(false);
    expect(remoteDirectionPermits(linked(), 'read_output', () => false)).toBe(true);
    expect(remoteDirectionPermits(linked(), 'read_output', () => true)).toBe(false);
    expect(remoteDirectionPermits(linked(), 'send_message', () => true)).toBe(true);
  });
});

describe('connection switches (#5460)', () => {
  it('is off only for a tool the connection switches off', () => {
    expect(connectionToolOff({ disabledTools: ['evaluate'] }, 'evaluate')).toBe(true);
    expect(connectionToolOff({ disabledTools: ['evaluate'] }, 'screenshot')).toBe(false);
    expect(connectionToolOff({ disabledTools: [] }, 'evaluate')).toBe(false);
    expect(connectionToolOff({}, 'evaluate')).toBe(false);
    expect(connectionToolOff(undefined, 'evaluate')).toBe(false);
  });

  it('reads a group switch for the named member only', () => {
    const membership = { disabledTools: { 'a@one': ['sleep_agent'], 'b@one': [] as string[] } };
    expect(groupMemberToolOff(membership, 'a@one', 'sleep_agent')).toBe(true);
    expect(groupMemberToolOff(membership, 'a@one', 'wake_agent')).toBe(false);
    expect(groupMemberToolOff(membership, 'b@one', 'sleep_agent')).toBe(false);
    expect(groupMemberToolOff(membership, 'c@one', 'sleep_agent')).toBe(false);
    expect(groupMemberToolOff({}, 'a@one', 'sleep_agent')).toBe(false);
  });

  it('turns the provider controls off with sleep, and sleep only with itself', () => {
    for (const tool of ['preview_provider', 'change_provider']) {
      expect(dispatcherControlOff({ disabledTools: [tool] }, tool), tool).toBe(true);
      expect(dispatcherControlOff({ disabledTools: ['sleep_agent'] }, tool), tool).toBe(true);
      expect(dispatcherControlOff({ disabledTools: [tool] }, 'sleep_agent'), tool).toBe(false);
      expect(dispatcherControlOff({ disabledTools: ['read_output'] }, tool), tool).toBe(false);
    }
    expect(dispatcherControlOff({ disabledTools: ['sleep_agent'] }, 'sleep_agent')).toBe(true);
    expect(dispatcherControlOff({}, 'sleep_agent')).toBe(false);
    expect(dispatcherControlOff(undefined, 'change_provider')).toBe(false);
  });
});

describe('callers and targets a handler refuses (#5460)', () => {
  const REMOTE = 'Permission changes cannot be requested from a remote caller or remote management context.';
  const ACTIONS_OFF = 'The Dispatcher is turned off, so it can’t manage actions.';

  beforeEach(() => {
    setMcpCaller('durable', PROJECT, {});
    setMcpCaller('helper', PROJECT, { parentAgentId: 'durable' });
    setMcpCaller('scribe', PROJECT, { parentAgentId: 'durable', scribe: true });
    setMcpCallerQuick('quick', PROJECT);
    setDispatcherAgent('controller', true);
    setDispatcherChatAgent('chat', true);
    setDispatcherIdLookup((id) => id === 'sleeping-controller');
  });
  afterEach(() => {
    _resetMcpCallGateForTesting();
    _resetDispatcherGateForTesting();
    setDispatcherIdLookup(null);
  });

  it('refuses request_grant from another computer first, then from Scribes and the Dispatcher chat', () => {
    for (const id of ['durable', 'helper', 'quick', 'controller', 'scribe', 'chat']) {
      expect(checkGrantRequestCaller(id, true), id).toBe(REMOTE);
    }
    for (const id of ['durable', 'helper', 'quick', 'controller']) expect(checkGrantRequestCaller(id, false), id).toBeUndefined();
    expect(checkGrantRequestCaller('scribe', false)).toBe('Scribes are observe-only and cannot request or change permissions.');
    expect(checkGrantRequestCaller('chat', false)).toBe('Dispatcher chat cannot request or change permissions.');
  });

  it('keeps closeouts and move handoffs on the agent\'s own computer', () => {
    expect(checkLocalOnlyTool('write_helper_closeout', true)).toBe('Helper closeouts can only be written locally by the helper or its direct parent.');
    expect(checkLocalOnlyTool('write_move_handoff', true)).toBe('Move handoffs can only be written by the local agent itself.');
    expect(checkLocalOnlyTool('read_move_transcript', true)).toBe('Move transcripts can only be read by the local agent itself.');
    expect(checkLocalOnlyTool('write_helper_closeout', false)).toBeUndefined();
    expect(checkLocalOnlyTool('write_move_handoff', false)).toBeUndefined();
    expect(checkLocalOnlyTool('read_move_transcript', false)).toBeUndefined();
  });

  it('refuses Actions to quick agents and to a Dispatcher agent that is not the running controller', () => {
    for (const id of ['durable', 'helper', 'controller', 'unknown']) expect(checkActionsCaller(id), id).toBeUndefined();
    expect(checkActionsCaller('chat')).toBe(ACTIONS_OFF);
    expect(checkActionsCaller('quick')).toBe('Quick agents can’t own actions, because they end when their task does. Ask the person or the agent that started you to set one up.');
  });

  it('refuses helper transfers by role', () => {
    for (const id of ['durable', 'helper', 'controller', 'unknown']) expect(checkHelperTransferCaller(id), id).toBeUndefined();
    expect(checkHelperTransferCaller('chat')).toBe('Dispatcher chat cannot transfer helpers. Hand this to the Dispatcher controller.');
    expect(checkHelperTransferCaller('scribe')).toBe('Scribe agents are observe-only and cannot transfer helpers.');
    expect(checkHelperTransferCaller('quick')).toBe('Quick agents cannot transfer helpers.');
  });

  it('limits the Dispatcher chat panel to Browser and Artifacts', () => {
    for (const surface of ['files', 'changes', 'terminal', 'undefined']) {
      expect(checkPaneSurface('chat', surface), surface).toBe('Dispatcher Chat supports only Browser and Artifacts');
      expect(checkPaneSurface('durable', surface), surface).toBeUndefined();
    }
    for (const surface of ['browser', 'artifacts']) expect(checkPaneSurface('chat', surface), surface).toBeUndefined();
  });

  it('never deletes the caller or the Dispatcher in a batch, asleep or awake', () => {
    for (const id of ['controller', 'chat', 'sleeping-controller', 'durable']) {
      expect(checkDeleteAgentsTarget('durable', id), id).toBe('Never yourself or the Dispatcher.');
    }
    expect(checkDeleteAgentsTarget('durable', 'helper')).toBeUndefined();
  });

  it('never restarts or deletes the caller', () => {
    expect(checkSelfTarget('restart', 'controller', 'controller')).toBe("You can't restart yourself.");
    expect(checkSelfTarget('delete', 'controller', 'controller')).toBe("You can't delete yourself.");
    expect(checkSelfTarget('restart', 'controller', 'durable')).toBeUndefined();
    expect(checkSelfTarget('delete', 'controller', 'durable')).toBeUndefined();
  });
});
