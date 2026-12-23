/**
 * Comprehensive unit & security regression tests for #5889:
 * Self-permission changes via `request_grant` governed by `grant.self.write`.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';
import type { DurableAgentConfig } from '../../shared/types';
import type { FederatedRequest } from '../../shared/dispatcher-federation-requests';

const fx = vi.hoisted(() => ({
  configs: new Map<string, DurableAgentConfig>(),
  deliver: vi.fn(async (): Promise<'delivered' | 'not_running' | 'stopping'> => 'delivered'),
  broadcast: vi.fn(),
  telEvents: [] as Array<{ name: string; attrs: unknown[]; opts?: Record<string, unknown> }>,
  dispatcherEnabled: true,
  dispatcherId: 'dispatcher',
  remoteCaller: undefined as { name: string; machineName: string; machineId: string; agentId: string; deliveryId: string; context: { rootId: string; depth: number } } | undefined,
}));

vi.mock('./agent-config', () => ({
  getDurableConfig: vi.fn(async (_projectPath: string, agentId: string) => fx.configs.get(agentId) ?? null),
}));
vi.mock('./orchestration-policy', () => ({
  setOrchestrationPolicy: vi.fn(async () => ({ ok: true, message: '' })),
}));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({
  deliverHelperUpdate: fx.deliver,
}));
vi.mock('../util/ipc-broadcast', () => ({
  broadcastToAllWindows: fx.broadcast,
}));
vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));
vi.mock('../telemetry/facade', () => ({
  tel: {
    event: (name: string, attrs: unknown[], opts?: Record<string, unknown>) => {
      fx.telEvents.push({ name, attrs, opts });
    },
    span: (_name: string, _attrs: unknown, fn: (span: { setAttributes: () => void; setAttribute: () => void; end: () => void }) => unknown) =>
      fn({ setAttributes: () => {}, setAttribute: () => {}, end: () => {} }),
    exception: vi.fn(),
  },
}));
vi.mock('./dispatcher/dispatcher-settings', () => ({
  isDispatcherEnabled: () => fx.dispatcherEnabled,
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  isDispatcherAgentId: (id: string) => id === fx.dispatcherId,
  isDispatcherChatAgentId: (id: string) => id === 'dispatcher-chat',
  resolveDispatcherIdentity: (projectPath: string, agentId: string) =>
    agentId === 'dispatcher-chat' ? { projectPath: '/dispatcher', agentId: fx.dispatcherId } : { projectPath, agentId },
}));
vi.mock('./annex-agent-calls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./annex-agent-calls')>();
  return {
    ...actual,
    currentRemoteCaller: () => fx.remoteCaller,
  };
});

import { GRANT_ACTION_LABELS, GRANT_ACTIONS } from '../../shared/agent-grants';
import {
  applyGrantChanges, carriedGrants, grantKey, grantRows, normalizeGrantChanges,
} from '../../shared/agent-grant-changes';
import { GRANT_CHANGE_REVIEW_MODE } from '../../shared/approval-features';
import { reviewApprovalView } from '../../shared/approval-routing';
import { defaultGrants } from '../../shared/default-grants';
import { reachRows } from '../../shared/dispatcher-card-model';
import { describeGrantRequest, grantRequestAllowEffect } from '../../shared/grant-requests';
import { IPC } from '../../shared/ipc-channels';
import { resetAllSettingsStoresForTests } from './settings-store';
import { _resetSettingsAuditForTesting, enableSettingsAudit, eventKeepsValues, withSettingsSurface } from './settings-audit';
import { agentRegistry } from './agent-registry';
import {
  GRANT_HISTORY_LIMIT, getAgentGrantChanges, getAgentGrantHistory, getAgentGrantRevision,
  grantChangesAllByPerson, readAgentGrantChangesForDisplay, updateAgentGrantChanges,
} from './agent-grants-store';
import {
  applySelfGrantChange, readAgentGrants, resetAgentGrants, setAgentGrant, undoAgentGrantChange,
} from './agent-grants-service';
import { publishChatEvent } from './agent-runtime/chat-event-bus';
import {
  _resetGrantRequestsForTesting, callKey, hasCallApproval, listGrantRequests, recordGrantRequest, takeGrantRequest,
} from './grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import { buildMobileGrantRequests, grantSnapshotForPeer, runGrantCommand, type GrantRequestPlaces } from './mobile-grant-requests';
import {
  _resetRemoteTurnProvenanceForTesting, hasDirectRemoteWireInput, prepareDirectRemoteWireInput,
} from './remote-turn-provenance';
import {
  markFederationInputOwnershipUnknown, prepareFederationInput, startFederationTurnTracking, withFederationInput,
} from './dispatcher-federation-context';
import {
  _setLocalWorkStoreForTesting, _settleLocalWorkForTesting,
  activateLocalCausalInput, bindLocalCausalInputs, hasActiveLocalCausalInput,
} from './dispatcher-federation-local-work';
import { withRemoteManagementAuthority } from './remote-management-authority';
import { runForRemoteOrigin } from './clubhouse-mcp/ask-origin';
import { _resetDispatcherGateForTesting, setDispatcherAgent, setDispatcherChatAgent } from './clubhouse-mcp/dispatcher-gate';
import { forgetMcpCaller, setMcpCaller } from './clubhouse-mcp/mcp-call-gate';
import { capToHolder } from './clubhouse-mcp/grant-check';
import { _resetForTesting as resetRegistry, callTool, getScopedToolList } from './clubhouse-mcp/tool-registry';
import { registerGrantRequestTools } from './clubhouse-mcp/tools/grant-request-tools';
import {
  FEDERATION_DISPATCHER_RUN_TOOLS, FEDERATION_MANAGEMENT_TOOLS, FEDERATION_READ_TOOLS, FEDERATION_TOOLS,
} from './dispatcher-federation-policy';
import { AGENT_CALL_TOOLS } from './annex-agent-calls';

const PROJECT = '/work/repo';
const DISPATCHER_PATH = '/dispatcher';

function makeFederatedRequest(id = 'fed-1'): FederatedRequest {
  return {
    id,
    machineId: 'peer-machine',
    direction: 'incoming',
    targetId: 'a1',
    expiresAt: Date.now() + 60_000,
    cause: { rootId: id, depth: 0 },
    epoch: { sender: 's1', receiver: 'r1' },
    origin: { machineId: 'peer-machine', agentId: 'remote-agent' },
  } as FederatedRequest;
}

function digestOf(row: Parameters<typeof reviewApprovalView>[0]): string {
  const canonical = reviewApprovalView(row)?.canonical;
  if (!canonical) throw new Error('Expected canonical review');
  return createHash('sha256').update(canonical).digest('hex');
}

const textOf = (res: { content: Array<{ text?: string }> }) => res.content[0]?.text ?? '';

let userDataDir: string;
const stopTrackers: Array<() => void> = [];

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-self-grants-'));
  vi.spyOn(app, 'getPath').mockReturnValue(userDataDir);
  resetAllSettingsStoresForTests();
  _resetSettingsAuditForTesting();
  enableSettingsAudit();
  _resetGrantRequestsForTesting();
  _resetRemoteTurnProvenanceForTesting();
  _setLocalWorkStoreForTesting(undefined);
  _resetDispatcherGateForTesting();
  resetRegistry();
  fx.configs.clear();
  fx.telEvents.length = 0;
  fx.remoteCaller = undefined;
  fx.dispatcherEnabled = true;
  vi.clearAllMocks();

  for (const id of [...agentRegistry.getAllRegistrations().keys()]) {
    agentRegistry.untrack(id);
    forgetMcpCaller(id);
  }

  const registerAgent = (id: string, projectPath: string, cfg: Partial<DurableAgentConfig>) => {
    const full: DurableAgentConfig = {
      id,
      name: cfg.name ?? id,
      color: 'teal',
      createdAt: '2026-01-01T00:00:00.000Z',
      orchestration: cfg.orchestration ?? { orchestrate: false, connectToDispatcher: false },
      ...cfg,
    };
    fx.configs.set(id, full);
    agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'chat' });
    setMcpCaller(id, projectPath, full);
  };

  registerAgent('a1', PROJECT, { name: 'Ada' });
  registerAgent('orch', PROJECT, { name: 'Orch', orchestration: { orchestrate: true, control: 'hands-off', connectToDispatcher: false } });
  registerAgent('helper', PROJECT, { name: 'Helper', parentAgentId: 'orch' });
  registerAgent('scribe', PROJECT, { name: 'Scribe', parentAgentId: 'orch', scribe: true });
  registerAgent('dispatcher', DISPATCHER_PATH, { name: 'Dispatcher' });
  setDispatcherAgent('dispatcher', true);
  registerAgent('dispatcher-chat', DISPATCHER_PATH, { name: 'Dispatcher Chat' });
  setDispatcherChatAgent('dispatcher-chat', true);

  registerGrantRequestTools();
});

afterEach(async () => {
  for (const stop of stopTrackers.splice(0)) stop();
  await _settleLocalWorkForTesting();
  _setLocalWorkStoreForTesting(undefined);
  _resetSettingsAuditForTesting();
  _resetGrantRequestsForTesting();
  _resetRemoteTurnProvenanceForTesting();
  _resetDispatcherGateForTesting();
  resetAllSettingsStoresForTests();
  vi.restoreAllMocks();
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('1. Governing permission grant.self.write & self source defaults (#5889)', () => {
  it('registers grant.self.write with Ask first default for ordinary, helper, orchestrator, and Dispatcher agents, and omits both for dispatcherChat and scribe', () => {
    expect(GRANT_ACTIONS).toContain('grant.self.write');
    expect(GRANT_ACTION_LABELS['grant.self.write']).toBe('Change own permissions');

    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
      { dispatcher: true, helper: false, orchestrates: false, crossProject: false },
    ]) {
      const defaults = defaultGrants(facts);
      expect(defaults).toContainEqual({ action: 'grant.request', target: { kind: 'self' }, mode: 'allow', source: 'every_agent' });
      expect(defaults).toContainEqual({ action: 'grant.self.write', target: { kind: 'self' }, mode: 'ask', source: 'every_agent' });
    }

    for (const facts of [
      { dispatcher: false, dispatcherChat: true, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, scribe: true, helper: true, orchestrates: false, crossProject: false },
    ]) {
      const defaults = defaultGrants(facts);
      expect(defaults.some((g) => g.action === 'grant.request' || g.action === 'grant.self.write')).toBe(false);
    }
  });

  it('round-trips by:"self" through normalization, applyGrantChanges, grantRows, connection.read explicit checks, and display reader', async () => {
    const saved = normalizeGrantChanges({
      changes: [
        { action: 'connection.read', target: { kind: 'any' }, mode: 'allow', by: 'self', at: '2026-12-16T00:00:00.000Z' },
      ],
    });
    expect(saved?.changes[0].by).toBe('self');

    const defaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    const effective = applyGrantChanges(defaults, saved);
    expect(effective.find((g) => g.action === 'connection.read' && g.target.kind === 'any')?.source).toBe('self');

    const rows = grantRows(defaults, saved, { dispatcher: true });
    expect(rows.find((r) => r.action === 'connection.read' && r.target.kind === 'any')?.source).toBe('self');
    expect(rows.find((r) => r.action === 'connection.read' && r.target.kind === 'self')?.coveredBy).toBe('connection.read@any');

    const reach = reachRows({ rows });
    expect(reach.find((r) => r.action === 'connection.read')).toMatchObject({ mode: 'allow', everyAgent: true });

    await updateAgentGrantChanges('a1', () => saved);
    const display = readAgentGrantChangesForDisplay('a1');
    expect(display.state).toBe('ok');
    if (display.state === 'ok') expect(display.value?.changes[0].by).toBe('self');
  });
});

describe('2. 3x3 mode matrix (grant.request x grant.self.write) & extended modes/targets', () => {
  it.each([
    ['off', 'off'],
    ['off', 'ask'],
    ['off', 'allow'],
    ['ask', 'off'],
    ['allow', 'off'],
  ] as const)('refuses and unlists request_grant when grant.request=%s, grant.self.write=%s', async (reqMode, writeMode) => {
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.request', target: { kind: 'self' }, mode: reqMode });
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: writeMode });
    });

    expect(getScopedToolList('a1').some((t) => t.name === 'request_grant')).toBe(false);
    const res = await callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Need app setting' });
    expect(res.isError).toBe(true);
    expect(listGrantRequests()).toHaveLength(0);
  });

  it.each([
    ['allow', 'ask'],
    ['ask', 'allow'],
    ['ask', 'ask'],
  ] as const)('creates a single Needs You request (no double prompt) when grant.request=%s, grant.self.write=%s', async (reqMode, writeMode) => {
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.request', target: { kind: 'self' }, mode: reqMode });
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: writeMode });
    });

    expect(getScopedToolList('a1').some((t) => t.name === 'request_grant')).toBe(true);
    const res = await callTool('a1', 'request_grant', {
      action: 'settings.app.write', target: 'app', mode: 'ask', reason: 'Need ask-first app writes',
    });
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('Nothing has changed yet');
    const pending = listGrantRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0].kind).toBe('grant');
    expect(pending[0].grantChangeReview).toEqual({
      action: 'settings.app.write',
      actionLabel: 'Change app settings',
      target: { kind: 'app' },
      targetLabel: 'The app',
      beforeMode: 'off',
      afterMode: 'ask',
      direction: 'raise',
    });

    // Approvals of grantChangeReview require matching reviewedDigest (fail closed on missing or mismatched).
    const missingDigest = await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending[0].requestId, true));
    expect(missingDigest).toMatchObject({ ok: false, error: expect.stringContaining('reviewed') });
    const badDigest = await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending[0].requestId, true, undefined, undefined, '0'.repeat(64)));
    expect(badDigest).toMatchObject({ ok: false, error: expect.stringContaining('reviewed') });
    expect(listGrantRequests()).toHaveLength(1);

    // One human click with matching reviewedDigest applies the exact requested mode ('ask').
    const answered = await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending[0].requestId, true, undefined, undefined, digestOf(pending[0])));
    expect(answered).toEqual({ ok: true });
    const view = await readAgentGrants(PROJECT, 'a1');
    expect(view.rows.find((r) => grantKey(r) === 'settings.app.write@app')?.mode).toBe('ask');
  });

  it('auto-applies locally when grant.request=allow and grant.self.write=allow, stamping by:"self", person:false, audit, history, and UI notification', async () => {
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });
    const revBefore = getAgentGrantRevision('a1');

    // Seed an active one-time call approval to prove self-change drops it.
    const ck = callKey('a1', 'set_helper_presets', { x: 1 });
    const callReq = recordGrantRequest(ck, {
      kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: PROJECT,
      actions: ['settings.app.write'], where: 'the app', toolName: 'set_helper_presets',
    });
    if (!callReq.ok) throw new Error('expected callReq');
    takeGrantRequest(callReq.request.requestId, true);
    expect(hasCallApproval(ck)).toBe(true);

    const res = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Tune preset routing',
    }));
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('active now');
    expect(listGrantRequests()).toHaveLength(0);
    expect(hasCallApproval(ck)).toBe(false);
    expect(grantChangesAllByPerson('a1', revBefore)).toBe(false);

    const saved = getAgentGrantChanges('a1');
    expect(saved?.changes.find((c) => c.action === 'settings.app.write')).toMatchObject({ mode: 'allow', by: 'self' });

    const history = getAgentGrantHistory('a1');
    const last = history.at(-1)!;
    expect(last).toMatchObject({
      action: 'settings.app.write', target: { kind: 'app' }, beforeMode: 'off', afterMode: 'allow', by: 'self', reason: 'Tune preset routing',
    });

    // UI attention notification emitted.
    expect(fx.broadcast).toHaveBeenCalledWith(IPC.APP.AGENT_ATTENTION, 'a1', expect.objectContaining({
      title: expect.stringContaining('Ada changed a Clubhouse permission'),
      message: expect.stringContaining('Off → Allow'),
    }));

    // Structured audit event keeps enum before/after values only.
    const auditEvt = fx.telEvents.find((e) => e.name === 'clubhouse.audit.setting' && (e.opts?.detail as Record<string, unknown>)?.key === 'agent_grants.settings.app.write.app');
    expect(auditEvt?.opts?.detail).toMatchObject({ key: 'agent_grants.settings.app.write.app', before: 'off', after: 'allow', code: 'self_change' });
    expect(eventKeepsValues({ key: 'agent_grants.settings.app.write.app', before: 'off', after: 'allow' })).toBe(true);

    // Telemetry event carries beforeMode & origin.
    const grantEvt = fx.telEvents.find((e) => e.name === 'clubhouse.audit.grant_change' && (e.opts?.detail as Record<string, unknown>)?.origin === 'self');
    expect(grantEvt?.opts?.detail).toMatchObject({ action: 'settings.app.write', beforeMode: 'off', origin: 'self' });
  });

  it('supports lowering modes (allow -> ask -> off), group_members, validated group_project, created_by_me, and rejects invalid ids/paths', async () => {
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });

    // Lower an existing every_agent Allow grant to Ask first, then Off.
    const toAsk = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'user.notify', target: 'app', mode: 'ask', reason: 'Prefer asking before notifying',
    }));
    expect(toAsk.isError).toBeFalsy();
    const toOff = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'user.notify', target: 'app', mode: 'off', reason: 'Disable notifications',
    }));
    expect(toOff.isError).toBeFalsy();
    expect((await readAgentGrants(PROJECT, 'a1')).rows.find((r) => grantKey(r) === 'user.notify@app')?.mode).toBe('off');

    // group_project with valid id works; traversal/path rejected.
    const gpOk = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'group_project.lead', target: 'group_project', group_project_id: 'gp_team-1', mode: 'ask', reason: 'Lead board',
    }));
    expect(gpOk.isError).toBeFalsy();
    const gpBad = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'group_project.lead', target: 'group_project', group_project_id: '../etc/passwd', mode: 'ask', reason: 'Bad id',
    }));
    expect(gpBad.isError).toBe(true);

    // group_members valid for agent actions; created_by_me only for connection.bootstrap; project.add on own_project refused.
    const gmOk = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'agent.message', target: 'group_members', mode: 'ask', reason: 'Ask before group messages',
    }));
    expect(gmOk.isError).toBeFalsy();
    const cbmBad = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'agent.message', target: 'created_by_me', mode: 'allow', reason: 'Invalid combo',
    }));
    expect(cbmBad.isError).toBe(true);
    const cbmOk = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'connection.bootstrap', target: 'created_by_me', mode: 'ask', reason: 'Bootstrap',
    }));
    expect(cbmOk.isError).toBeFalsy();
    const addOwn = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'project.add', target: 'own_project', mode: 'allow', reason: 'Already added',
    }));
    expect(addOwn.isError).toBe(true);
  });
});

describe('3. Mandatory Security Invariants (#5889)', () => {
  it('hard-refuses meta-escalation on grant.self.write and grant.request, while permitting lowering', async () => {
    // Under default grant.self.write = ask: raising to allow is hard-refused (never even queues a Needs You request).
    const raiseSelf = await callTool('a1', 'request_grant', {
      action: 'grant.self.write', target: 'self', mode: 'allow', reason: 'Want auto-apply',
    });
    expect(raiseSelf.isError).toBe(true);
    expect(listGrantRequests()).toHaveLength(0);

    // Raising grant.request from ask to allow is hard-refused.
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.request', target: { kind: 'self' }, mode: 'ask' });
    });
    const raiseReq = await callTool('a1', 'request_grant', {
      action: 'grant.request', target: 'self', mode: 'allow', reason: 'Want allow',
    });
    expect(raiseReq.isError).toBe(true);
    expect(listGrantRequests()).toHaveLength(0);

    // Non-self target on grant.self.write is hard-refused.
    const anySelf = await callTool('a1', 'request_grant', {
      action: 'grant.self.write', target: 'any', mode: 'allow', reason: 'Bypass via any',
    });
    expect(anySelf.isError).toBe(true);

    // Lowering grant.self.write from allow -> ask is permitted!
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.request', target: { kind: 'self' }, mode: 'allow' });
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });
    const lowerSelf = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'grant.self.write', target: 'self', mode: 'ask', reason: 'Drop back to ask first',
    }));
    expect(lowerSelf.isError).toBeFalsy();
    expect((await readAgentGrants(PROJECT, 'a1')).rows.find((r) => grantKey(r) === 'grant.self.write@self')?.mode).toBe('ask');
  });

  it('caps grant.self.write to at most ask in capToHolder() and excludes grant.self.write=allow from carriedGrants()', async () => {
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'orch', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });

    const capped = capToHolder('orch', [
      { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' },
      { action: 'grant.self.write', target: { kind: 'self' }, mode: 'off' },
    ]);
    expect(capped[0].mode).toBe('ask');
    expect(capped[1].mode).toBe('off');

    const carried = carriedGrants({
      changes: [
        { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow', by: 'user' },
        { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow', by: 'user' },
      ],
    });
    expect(carried.some((g) => g.action === 'grant.self.write')).toBe(false);
    expect(carried).toContainEqual({ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' });

    // Lowering grant.self.write to off IS preserved in carriedGrants.
    const carriedOff = carriedGrants({
      changes: [{ action: 'grant.self.write', target: { kind: 'self' }, mode: 'off', by: 'user' }],
    });
    expect(carriedOff).toContainEqual({ action: 'grant.self.write', target: { kind: 'self' }, mode: 'off' });
  });

  it('protects destructive agent.dispose: refuses non-Dispatcher helper-control rows, and forces Needs You ask for Dispatcher raising agent.dispose@any even when grant.self.write=allow', async () => {
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'orch', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
      await setAgentGrant(DISPATCHER_PATH, 'dispatcher', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });

    // Non-Dispatcher agent.create / agent.dispose rows are refused across ALL targets (including target="any").
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });
    for (const [caller, action, target] of [
      ['orch', 'agent.dispose', 'my_helpers'],
      ['orch', 'agent.dispose', 'any'],
      ['orch', 'agent.create', 'any'],
      ['a1', 'agent.dispose', 'any'],
      ['a1', 'agent.create', 'any'],
    ] as const) {
      const blocked = await callTool(caller, 'request_grant', {
        action, target, mode: 'allow', reason: 'Try bypassing helper-control guard',
      });
      expect(blocked.isError, `${caller} ${action}@${target}`).toBe(true);
    }
    await expect(applySelfGrantChange(PROJECT, 'a1', { action: 'agent.create', target: { kind: 'any' }, mode: 'allow' })).rejects.toThrow(/approval setting/);
    await expect(applySelfGrantChange(PROJECT, 'a1', { action: 'agent.dispose', target: { kind: 'any' }, mode: 'allow' })).rejects.toThrow(/approval setting/);

    // Dispatcher raising agent.dispose@any from ask -> allow MUST NOT auto-apply; forces Needs You ask!
    const dispRaise = await withSettingsSurface('mcp', 'dispatcher', () => callTool('dispatcher', 'request_grant', {
      action: 'agent.dispose', target: 'any', mode: 'allow', reason: 'Delete stale agents',
    }));
    expect(dispRaise.isError).toBeFalsy();
    expect(textOf(dispRaise)).toContain('Nothing has changed yet');
    expect(listGrantRequests()).toHaveLength(1);
    expect(listGrantRequests()[0].grantChangeReview).toMatchObject({
      action: 'agent.dispose', target: { kind: 'any' }, beforeMode: 'ask', afterMode: 'allow', direction: 'raise',
    });

    // Dispatcher lowering agent.dispose@any from ask -> off CAN auto-apply.
    const dispLower = await withSettingsSurface('mcp', 'dispatcher', () => callTool('dispatcher', 'request_grant', {
      action: 'agent.dispose', target: 'any', mode: 'off', reason: 'Prevent deletions',
    }));
    expect(dispLower.isError).toBeFalsy();
    expect(textOf(dispLower)).toContain('active now');
    expect((await readAgentGrants(DISPATCHER_PATH, 'dispatcher')).rows.find((r) => grantKey(r) === 'agent.dispose@any')?.mode).toBe('off');
  });

  it('unconditionally blocks request_grant from remote callers, remoteAskOrigin, and withRemoteManagementAuthority, and excludes request_grant from all federation tool sets', async () => {
    for (const set of [FEDERATION_TOOLS, FEDERATION_READ_TOOLS, FEDERATION_MANAGEMENT_TOOLS, FEDERATION_DISPATCHER_RUN_TOOLS, AGENT_CALL_TOOLS]) {
      expect(set.has('request_grant')).toBe(false);
    }

    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });

    // 1. currentRemoteCaller()
    fx.remoteCaller = { name: 'Remote', machineName: 'Other', machineId: 'm2', agentId: 'r1', deliveryId: 'd1', context: { rootId: 'd1', depth: 0 } };
    const r1 = await callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Remote caller' });
    expect(r1.isError).toBe(true);
    fx.remoteCaller = undefined;

    // 2. remoteAskOrigin()
    const r2 = await runForRemoteOrigin({ name: 'Remote', machineName: 'Other' }, () =>
      callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Remote ask origin' }));
    expect(r2.isError).toBe(true);

    // 3. withRemoteManagementAuthority()
    const r3 = await withRemoteManagementAuthority(() => {}, () =>
      callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Remote mgmt' }));
    expect(r3.isError).toBe(true);

    expect(listGrantRequests()).toHaveLength(0);
  });

  it('fails closed to ask with triggeredByRemote:true under grant.self.write=allow for every federated and direct remote turn provenance signal', async () => {
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });

    const assertDowngraded = async (label: string, invoke: () => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>) => {
      _resetGrantRequestsForTesting();
      const res = await invoke();
      expect(res.isError, label).toBeFalsy();
      expect(textOf(res), label).toContain('Nothing has changed yet');
      const reqs = listGrantRequests();
      expect(reqs, label).toHaveLength(1);
      expect(reqs[0].grantChangeReview?.triggeredByRemote, label).toBe(true);
    };

    // 1. hasFederationInputScope()
    await assertDowngraded('hasFederationInputScope', () =>
      withFederationInput(makeFederatedRequest('scope-1'), () =>
        callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Federated scope' })));

    // 2. federationTurnInputs(agentId).length > 0
    stopTrackers.push(startFederationTurnTracking('a1'));
    const prep = prepareFederationInput('a1', makeFederatedRequest('turn-1'));
    prep?.accepted('prompt');
    await assertDowngraded('federationTurnInputs', () =>
      callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Federated turn input' }));

    // 3. !federationAncestryKnown(agentId)
    markFederationInputOwnershipUnknown('a1');
    await assertDowngraded('unknownAncestry', () =>
      callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Unknown ancestry' }));

    // 4. Delegated local causal work propagation (orch delegates federated work to a1)
    // Reset a1's federation context so only active local causal work triggers downgrade.
    for (const stop of stopTrackers.splice(0, 1)) stop();
    const boundLocalWork = await bindLocalCausalInputs('orch', 'a1', 'task-1', { message: 'delegated' }, [makeFederatedRequest('local-1')]);
    const rollbackLocalWork = await activateLocalCausalInput('a1', boundLocalWork);
    try {
      expect(hasActiveLocalCausalInput('a1')).toBe(true);
      await assertDowngraded('localCausalWork', () =>
        callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Local causal work' }));
    } finally {
      await rollbackLocalWork();
    }
    expect(hasActiveLocalCausalInput('a1')).toBe(false);

    // 4b. Cold-process fresh store loads persisted local causal work from disk and fails closed on corrupt JSON.
    const localWorkPath = path.join(userDataDir, 'dispatcher-federation-local-work.json');
    fs.writeFileSync(localWorkPath, JSON.stringify({
      version: 1,
      records: [],
      current: {},
      currentInputs: { a1: [makeFederatedRequest('cold-disk-1')] },
    }));
    _setLocalWorkStoreForTesting(undefined);
    expect(hasActiveLocalCausalInput('a1')).toBe(true);
    await assertDowngraded('coldDiskLocalWork', () =>
      callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Cold disk local work' }));

    fs.writeFileSync(localWorkPath, '{corrupt json');
    _setLocalWorkStoreForTesting(undefined);
    expect(hasActiveLocalCausalInput('a1')).toBe(true);
    await assertDowngraded('corruptLocalWork', () =>
      callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Corrupt local work' }));
    fs.rmSync(localWorkPath, { force: true });
    _setLocalWorkStoreForTesting(undefined);
    expect(hasActiveLocalCausalInput('a1')).toBe(false);

    // 5. Direct cross-machine agent wire turn provenance (idle turn + already-open turn)
    // 5a. Prompt delivered into an already-open local turn still taints the active turn.
    prepareDirectRemoteWireInput('a1', 'prompt').notSubmitted();
    publishChatEvent({
      v: 2, agentId: 'a1', sessionId: 'sess-open', turnId: 'turn-open', seq: 1, ts: Date.now(),
      type: 'turn_started', data: { trigger: 'prompt' },
    });
    expect(hasDirectRemoteWireInput('a1')).toBe(false);
    const queuedInOpen = prepareDirectRemoteWireInput('a1', 'prompt');
    queuedInOpen.accepted('queued');
    expect(hasDirectRemoteWireInput('a1')).toBe(false);
    const promptInOpen = prepareDirectRemoteWireInput('a1', 'prompt');
    promptInOpen.accepted('prompt');
    expect(hasDirectRemoteWireInput('a1')).toBe(true);
    await assertDowngraded('directRemoteWireOpenTurn', () =>
      callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Direct wire prompt in open turn' }));
    publishChatEvent({
      v: 2, agentId: 'a1', sessionId: 'sess-open', turnId: 'turn-open', seq: 2, ts: Date.now(),
      type: 'turn_ended', data: { stopReason: 'end_turn' },
    });
    _resetRemoteTurnProvenanceForTesting();

    // 5b. Idle prompt delivery also taints before turn_started.
    const direct = prepareDirectRemoteWireInput('a1', 'prompt');
    direct.accepted('prompt');
    expect(hasDirectRemoteWireInput('a1')).toBe(true);
    await assertDowngraded('directRemoteWire', () =>
      callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Direct wire turn' }));
  });

  it('enforces hard exclusions: fixed grant, Scribe, Dispatcher chat, agent.grant@self, coveredBy, and widerAskLabel disclosure', async () => {
    // Fixed grant: helper cannot change agent.message@parent.
    const fixed = await callTool('helper', 'request_grant', { action: 'agent.message', target: 'parent', mode: 'off', reason: 'Turn off' });
    expect(fixed.isError).toBe(true);

    // Scribe & Dispatcher chat refused.
    const scribeRes = await callTool('scribe', 'request_grant', { action: 'agent.read', target: 'any', mode: 'allow', reason: 'Read all' });
    expect(scribeRes.isError).toBe(true);
    const chatRes = await callTool('dispatcher-chat', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Chat write' });
    expect(chatRes.isError).toBe(true);

    // agent.grant@self refused (fixed rule 1).
    const selfGrant = await callTool('a1', 'request_grant', { action: 'agent.grant', target: 'self', mode: 'allow', reason: 'Self grant' });
    expect(selfGrant.isError).toBe(true);

    // coveredBy refused upfront (agent.read@any = allow covers agent.read@connected).
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' });
    });
    const covered = await callTool('a1', 'request_grant', { action: 'agent.read', target: 'connected', mode: 'off', reason: 'Narrow' });
    expect(covered.isError).toBe(true);
    expect(textOf(covered)).toContain('wider permission');

    // widerAskLabel disclosed when lowering to Off while wider Ask exists.
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'agent.read', target: { kind: 'any' }, mode: 'ask' });
    });
    const widerAskRes = await callTool('a1', 'request_grant', { action: 'agent.read', target: 'connected', mode: 'off', reason: 'Narrow under ask' });
    expect(widerAskRes.isError).toBeFalsy();
    const pending = listGrantRequests();
    expect(pending[0].grantChangeReview?.widerAskLabel).toBe('Every agent, project and library');
    expect(grantRequestAllowEffect(pending[0])).toContain('Every agent, project and library still asks first');
  });

  it('enforces TOCTOU re-verification, supersedes mode changes, and withdraws invalidated pending requests', async () => {
    // 1. Changing requested mode supersedes prior pending request for same (agent, action, target).
    await callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'ask', reason: 'Ask first' });
    const firstId = listGrantRequests()[0].requestId;
    await callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Actually allow' });
    const afterSupersede = listGrantRequests();
    expect(afterSupersede).toHaveLength(1);
    expect(afterSupersede[0].requestId).not.toBe(firstId);
    expect(afterSupersede[0].grantChangeReview?.afterMode).toBe('allow');

    // 2. External setAgentGrant withdraws invalidated pending grant request.
    await withSettingsSurface('ui', undefined, () => setAgentGrant(PROJECT, 'a1', { action: 'user.notify', target: { kind: 'app' }, mode: 'ask' }));
    expect(listGrantRequests()).toHaveLength(0);

    // 3. Stale revision on approval fails atomically and does NOT restore stale request.
    await callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'allow', reason: 'Need write' });
    const staleReq = listGrantRequests()[0];
    // Mutate store directly without withdrawing to test atomic TOCTOU inside updateAgentGrantChanges.
    await updateAgentGrantChanges('a1', (c) => c);
    const ans = await withSettingsSurface('ui', undefined, () => answerGrantRequest(staleReq.requestId, true, undefined, undefined, digestOf(staleReq)));
    expect(ans.ok).toBe(false);
    expect(listGrantRequests()).toHaveLength(0);
  });
});

describe('4. Durable history & lossless one-click undo (#5889)', () => {
  it('enforces PERSON_SURFACES on undoAgentGrantChange and losslessly restores connection.read followsConnections state', async () => {
    await withSettingsSurface('ui', undefined, async () => {
      await setAgentGrant(PROJECT, 'a1', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' });
    });

    // Initially connection.read@self follows connection.manage (no own connection.read row).
    const beforeView = await readAgentGrants(PROJECT, 'a1');
    expect(beforeView.rows.find((r) => grantKey(r) === 'connection.read@self')?.followsConnections).toBe(true);

    // Agent explicitly sets connection.read@self to off.
    const selfRes = await withSettingsSurface('mcp', 'a1', () => callTool('a1', 'request_grant', {
      action: 'connection.read', target: 'self', mode: 'off', reason: 'Hide connections',
    }));
    expect(selfRes.isError).toBeFalsy();
    const midView = await readAgentGrants(PROJECT, 'a1');
    expect(midView.rows.find((r) => grantKey(r) === 'connection.read@self')).toMatchObject({ mode: 'off', source: 'self', followsConnections: false });

    const entryId = getAgentGrantHistory('a1').at(-1)!.id;

    // Non-human surfaces cannot undo!
    for (const surface of ['mcp', 'dispatcher', 'persona', 'cli', 'system'] as const) {
      await expect(withSettingsSurface(surface, 'a1', () => undoAgentGrantChange(PROJECT, 'a1', entryId))).rejects.toThrow(/Only a person/);
    }

    // Human UI undo losslessly restores followsConnections: true!
    const restored = await withSettingsSurface('ui', undefined, () => undoAgentGrantChange(PROJECT, 'a1', entryId));
    expect(restored.rows.find((r) => grantKey(r) === 'connection.read@self')).toMatchObject({ followsConnections: true, source: 'none' });
    expect(getAgentGrantChanges('a1')?.changes.some((c) => c.action === 'connection.read')).toBe(false);

    // Second undo of the same entry is refused.
    await expect(withSettingsSurface('ui', undefined, () => undoAgentGrantChange(PROJECT, 'a1', entryId))).rejects.toThrow(/already undone/);

    // Direct undo of a by:"undo" history entry is also refused and never mutates own changes.
    const undoRecord = getAgentGrantHistory('a1').find((h) => h.by === 'undo');
    expect(undoRecord).toBeDefined();
    await withSettingsSurface('ui', undefined, () => setAgentGrant(PROJECT, 'a1', { action: 'connection.read', target: { kind: 'self' }, mode: 'off' }));
    await expect(withSettingsSurface('ui', undefined, () => undoAgentGrantChange(PROJECT, 'a1', undoRecord!.id))).rejects.toThrow(/Undo records cannot be undone/);
    expect(getAgentGrantChanges('a1')?.changes.some((c) => c.action === 'connection.read' && c.mode === 'off')).toBe(true);
  });

  it('caps per-agent history at GRANT_HISTORY_LIMIT (50) in app-data agent-grants.json only', async () => {
    await withSettingsSurface('ui', undefined, async () => {
      for (let i = 0; i < GRANT_HISTORY_LIMIT + 10; i++) {
        await setAgentGrant(PROJECT, 'a1', {
          action: 'settings.app.write', target: { kind: 'app' }, mode: i % 2 === 0 ? 'ask' : 'allow',
        });
      }
    });
    expect(getAgentGrantHistory('a1')).toHaveLength(GRANT_HISTORY_LIMIT);
    const onDisk = JSON.parse(fs.readFileSync(path.join(userDataDir, 'agent-grants.json'), 'utf8')) as { history?: Record<string, unknown[]> };
    expect(onDisk.history?.a1).toHaveLength(GRANT_HISTORY_LIMIT);
  });
});

describe('5. Annex compatibility, feature gating, and reviewedDigest binding (#5889)', () => {
  const places: GrantRequestPlaces = {
    projects: [{ id: 'proj', path: PROJECT }],
    dispatcher: null,
  };

  it('fails closed for older Annex clients lacking grant-change-review and verifies reviewedDigest for modern clients', async () => {
    await callTool('a1', 'request_grant', {
      action: 'settings.app.write', target: 'app', mode: 'ask', reason: 'Ask before app writes',
    });
    const req = listGrantRequests()[0];
    expect(describeGrantRequest(req)).toContain('Off → Ask first');

    const rows = buildMobileGrantRequests(places);
    expect(rows).toHaveLength(1);
    expect(rows[0].grantChangeReview).toEqual(req.grantChangeReview);

    // Older viewer without GRANT_CHANGE_REVIEW_MODE gets fail-closed unavailable row.
    const legacySnap = grantSnapshotForPeer(rows, {
      fingerprint: 'peer-old', networkEnabled: true, sessionOnly: false, hostLabel: 'Desk', surface: 'mobile', features: [],
    });
    expect(legacySnap.grantRequests[0]).toMatchObject({ reviewUnavailable: true, reviewUnavailableReason: 'newer_client', answers: [] });
    expect(legacySnap.grantRequests[0].grantChangeReview).toBeUndefined();

    // Older viewer attempting grant.answer is rejected with 409 review_unavailable.
    await expect(withSettingsSurface('mobile', 'peer-old', () => runGrantCommand(
      { version: 1, commandId: 'c1', epoch: 'e1', type: 'grant.answer', requestId: req.requestId, answer: 'allow_lasting' },
      places,
      { assertAuthorized: () => {}, viewer: 'peer-old', features: [] },
    ))).rejects.toMatchObject({ code: 'review_unavailable', statusCode: 409 });

    // Modern viewer with GRANT_CHANGE_REVIEW_MODE sees full review, must provide matching reviewedDigest.
    const modernSnap = grantSnapshotForPeer(rows, {
      fingerprint: 'peer-new', networkEnabled: true, sessionOnly: false, hostLabel: 'Desk', surface: 'mobile', features: [GRANT_CHANGE_REVIEW_MODE],
    });
    expect(modernSnap.grantRequests[0].grantChangeReview).toEqual(req.grantChangeReview);
    expect(modernSnap.grantRequests[0].answers).toEqual(['allow_lasting', 'decline']);

    // Missing or wrong digest is rejected with 409 grant_request_changed.
    await expect(withSettingsSurface('mobile', 'peer-new', () => runGrantCommand(
      { version: 1, commandId: 'c2', epoch: 'e1', type: 'grant.answer', requestId: req.requestId, answer: 'allow_lasting', reviewedDigest: '0'.repeat(64) },
      places,
      { assertAuthorized: () => {}, viewer: 'peer-new', features: [GRANT_CHANGE_REVIEW_MODE] },
    ))).rejects.toMatchObject({ code: 'grant_request_changed', statusCode: 409 });

    // Matching digest applies cleanly.
    const digest = digestOf(rows[0]);
    const ok = await withSettingsSurface('mobile', 'peer-new', () => runGrantCommand(
      { version: 1, commandId: 'c3', epoch: 'e1', type: 'grant.answer', requestId: req.requestId, answer: 'allow_lasting', reviewedDigest: digest },
      places,
      { assertAuthorized: () => {}, viewer: 'peer-new', features: [GRANT_CHANGE_REVIEW_MODE] },
    ));
    expect(ok).toEqual({ requestId: req.requestId, kind: 'grant', answer: 'allow_lasting' });
    expect((await readAgentGrants(PROJECT, 'a1')).rows.find((r) => grantKey(r) === 'settings.app.write@app')?.mode).toBe('ask');
  });

  it('also verifies resetAgentGrants withdraws pending grant requests', async () => {
    await callTool('a1', 'request_grant', { action: 'settings.app.write', target: 'app', mode: 'ask', reason: 'Wait' });
    expect(listGrantRequests()).toHaveLength(1);
    await withSettingsSurface('ui', undefined, () => resetAgentGrants(PROJECT, 'a1'));
    expect(listGrantRequests()).toHaveLength(0);
  });
});
