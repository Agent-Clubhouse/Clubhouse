import { createHash } from 'node:crypto';
import { approvalFeatures } from '../../shared/approval-features';
import { connectionApprovalView, reviewApprovalView } from '../../shared/approval-routing';
import { askFirst } from './clubhouse-mcp/ask-first';
import { agentRegistry } from './agent-registry';
import * as agentConfig from './agent-config';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  setAgentGrant: vi.fn(async (..._args: unknown[]) => ({ rows: [] })),
  deliver: vi.fn(async (..._args: unknown[]) => 'delivered' as const),
  audit: [] as Array<{ agentId: string; kind: string; outcome: string; surface: string }>,
}));
vi.mock('./agent-grants-service', () => ({ setAgentGrant: mocks.setAgentGrant }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: mocks.deliver }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', async () => {
  const { currentSettingsOrigin } = await import('./settings-audit');
  return {
    recordGrantRequest: (input: { agentId: string; kind: string; outcome: string }) => {
      mocks.audit.push({ agentId: input.agentId, kind: input.kind, outcome: input.outcome, surface: currentSettingsOrigin().surface });
    },
  };
});

import { buildMobileGrantRequests, grantOpenedPayload, grantRowVisibleTo, runGrantCommand, setGrantRequestRelay, type GrantRequestPlaces } from './mobile-grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import {
  _resetGrantRequestsForTesting, takeGrantRequest, restoreGrantRequest, callKey, consumeCallApproval, dropGrantRequestsFor, listGrantRequests, onGrantRequestsChanged, peekGrantRequest, recordGrantRequest,
  type GrantRequestChange,
} from './grant-requests';
import { MobileCommandService, MobileControlError } from './mobile-control';
import { withSettingsSurface } from './settings-audit';
import { GRANT_REQUEST_TTL_MS, type GrantRequest } from '../../shared/grant-requests';
import type { MobileGrantAnswer, MobileGrantRequest } from '../../shared/mobile-control';
import type { AnnexPeer } from '../../shared/types';
import * as mobileGrants from './mobile-grant-requests';

const NOW = Date.parse('2026-11-09T09:00:00Z');
/** The Dispatcher on: its coordinator (`disp`) asks, and its requests show on the chat agent you talk to (`disp_chat`, #3036). */
const DISPATCHER = { projectId: '__dispatcher__', paths: ['/base/dispatcher', '/base/dispatcher-chat'], agentId: 'disp_chat', askingIds: ['disp', 'disp_chat'] };
const places: GrantRequestPlaces = { projects: [{ id: 'proj', path: '/p' }], dispatcher: DISPATCHER };
/** remove_device's real argument: the device's id, its fingerprint (#3068). */
const PHONE_ID = 'ab:cd:ef:01';
const REMOVE_ARGS = { id: PHONE_ID };
/** What remove_device's describer says for it, in full. */
const REMOVE_LINE = 'Remove Phone (phone, in this network). A device in the network goes from this computer and from the computers paired directly with this one. Another computer may keep it until it is removed there too. It comes back here only when a person pairs it again.';

/** An Ask-first call, as ask-first.ts records it for Manage devices (#3068). */
function callRequest(agentId = 'a1', projectPath = '/p', at = NOW - 60_000, args: Record<string, unknown> = REMOVE_ARGS): string {
  const argumentsText = JSON.stringify(args, null, 2);
  const detail = REMOVE_LINE;
  const result = recordGrantRequest(callKey(agentId, 'remove_device', args), {
    kind: 'call', agentId, agentName: 'Dispatcher', projectPath, actions: ['device.manage'], where: 'the app', toolName: 'remove_device',
    details: `${detail}\n\n${argumentsText}`, detail, argumentsText, reason: 'The phone is lost.',
  }, at);
  if (!result.ok) throw new Error('not recorded');
  return result.request.requestId;
}

/** A request_grant ask (#3021). */
function grantRequest(agentId = 'a1', at = NOW - 30_000): string {
  const result = recordGrantRequest(`grant\0${agentId}\0settings.app.write`, {
    kind: 'grant', agentId, agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], where: 'the app', target: { kind: 'app' },
    reason: 'To set the cheap model for easy tasks.',
  }, at);
  if (!result.ok) throw new Error('not recorded');
  return result.request.requestId;
}

const command = (requestId: string, answer: MobileGrantAnswer) => ({ version: 1 as const, commandId: 'c', epoch: 'e', type: 'grant.answer' as const, requestId, answer });
const phone = (requestId: string, answer: MobileGrantAnswer, assertAuthorized = vi.fn(), viewer = 'peer-1', where = places) =>
  withSettingsSurface('mobile', viewer, () => runGrantCommand(command(requestId, answer), where, { assertAuthorized, viewer }));
const desktop = (requestId: string, allow: boolean) => withSettingsSurface('ui', undefined, () => answerGrantRequest(requestId, allow));

async function rejection(promise: Promise<unknown>): Promise<MobileControlError> {
  try { await promise; } catch (err) { if (err instanceof MobileControlError) return err; throw err; }
  throw new Error('expected a rejection');
}

/** Everything an answer does that anyone can see: saved permissions, the one-use approval, what the agent hears, the audit. */
function effects(agentId: string) {
  return {
    grants: mocks.setAgentGrant.mock.calls.map((c) => c.slice(1)),
    approved: consumeCallApproval(callKey(agentId, 'remove_device', REMOVE_ARGS)),
    told: mocks.deliver.mock.calls.map((c) => c[1]),
    audit: mocks.audit.map(({ kind, outcome }) => ({ kind, outcome })),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  setGrantRequestRelay(null);
  mocks.setAgentGrant.mockImplementation(async () => ({ rows: [] }));
  mocks.audit.length = 0;
  _resetGrantRequestsForTesting();
});

describe('grantRequests in the snapshot (#3205)', () => {
  const member: AnnexPeer = {
    fingerprint: PHONE_ID, alias: 'Desk', icon: 'computer', color: 'indigo', publicKey: 'key',
    pairedAt: '', lastSeen: '', role: 'member', kind: 'desktop',
    tlsCertificateFingerprint: 'pin', tlsCertificatePem: 'pem',
  };
  const projection = (peer: AnnexPeer | undefined = member, networkEnabled = true, sessionOnly = false) =>
    mobileGrants.grantSnapshotForPeer(buildMobileGrantRequests(places), {
      fingerprint: PHONE_ID, peer, networkEnabled, sessionOnly, hostLabel: 'Mac Mini',
    });

  it('offers self-device management approvals to a paired desktop', () => {
    callRequest();
    expect(projection()).toEqual({ grantRequests: buildMobileGrantRequests(places) });
  });

  it.each([
    { ...member, kind: 'phone' as const },
    { ...member, role: 'controller' as const },
    { ...member, role: 'satellite' as const },
    { ...member, networkPending: true },
    { ...member, tlsCertificatePem: undefined },
  ])('does not export pending stubs to a phone or inactive/non-member desktop (%j)', (peer) => {
    callRequest();
    expect(projection(peer)).toEqual({ grantRequests: buildMobileGrantRequests(places) });
    expect(projection(peer)).not.toHaveProperty('pendingGrantRequests');
  });

  it('does not export pending stubs outside the active network or to session pairings', () => {
    callRequest();
    expect(projection(member, false)).not.toHaveProperty('pendingGrantRequests');
    expect(projection(member, true, true)).not.toHaveProperty('pendingGrantRequests');
  });

  it('projects deletion and remote-create reviews to desktop and phone UIs', () => {
    const deletion = recordGrantRequest('delete', {
      kind: 'call', agentId: 'delete', agentName: 'Private agent', projectPath: '/p', actions: ['agent.dispose'], where: 'batch',
      deleteReview: { items: [] }, argumentsText: '{"secret":"never export"}', reason: 'Private reason',
    }, NOW);
    const create = recordGrantRequest('create', {
      kind: 'call', agentId: 'create', agentName: 'Private creator', projectPath: '/p', actions: ['group_project.admin'], where: 'app',
      remoteCreateReview: { machine: 'other', machineName: 'Other', name: 'Private project', scopeLabel: 'app', membershipLabel: 'none', excluded: [] },
    }, NOW);
    if (!deletion.ok || !create.ok) throw new Error('not recorded');
    const before = buildMobileGrantRequests(places);
    expect(projection()).toEqual({ grantRequests: before });
    expect(before[0].deleteReview).toEqual({ items: [] });
    expect(before[1].remoteCreateReview?.name).toBe('Private project');
    expect(projection({ ...member, kind: 'phone' })).toEqual({ grantRequests: before });
    expect(buildMobileGrantRequests(places)).toEqual(before);
  });

  it('lists every waiting request a phone can place, oldest first, with what the desktop shows', () => {
    const call = callRequest();
    const grant = grantRequest();
    const dispatcher = callRequest('disp', '/base/dispatcher', NOW - 90_000);
    callRequest('elsewhere', '/not/registered');
    const rows = buildMobileGrantRequests(places);
    expect(rows.map((r) => r.requestId)).toEqual([dispatcher, call, grant]);
    // The Dispatcher's coordinator asks; the request shows on the agent you talk to, as in the desktop sidebar.
    expect(rows[0]).toMatchObject({ projectId: '__dispatcher__', agent: { agentId: 'disp_chat', name: 'Dispatcher' } });
    expect(rows[1]).toEqual({
      requestId: call, kind: 'call', projectId: 'proj', agent: { agentId: 'a1', name: 'Dispatcher' },
      actions: ['device.manage'], actionLabels: ['Manage devices'], where: 'the app', toolName: 'remove_device', target: null,
      summary: 'Wants to run remove_device, which needs: Manage devices on the app.',
      detail: REMOVE_LINE, arguments: `{\n  "id": "${PHONE_ID}"\n}`, reason: 'The phone is lost.',
      allowEffect: 'Allow runs this one call when it tries again. Its permissions stay as they are.',
      requestedAt: new Date(NOW - 60_000).toISOString(), expiresAt: new Date(NOW - 60_000 + GRANT_REQUEST_TTL_MS).toISOString(),
      answers: ['allow_once', 'decline'],
    });
    expect(rows[2]).toMatchObject({
      kind: 'grant', target: { kind: 'app' }, toolName: null, detail: null, arguments: null, summary: 'Asks for Change app settings on the app.',
      answers: ['allow_lasting', 'decline'],
    });
  });

  it('shows the Dispatcher\'s requests only while desktop Needs you does: on, or still running', () => {
    callRequest('disp', '/base/dispatcher');
    callRequest('disp_chat', '/base/dispatcher-chat', NOW - 30_000);
    expect(buildMobileGrantRequests(places).map((r) => r.agent.agentId)).toEqual(['disp_chat', 'disp_chat']);
    expect(buildMobileGrantRequests({ ...places, dispatcher: null })).toEqual([]);
  });

  it('leaves out, for the device itself, a Manage devices call that names it', () => {
    const [row] = (callRequest(), buildMobileGrantRequests(places));
    expect(grantRowVisibleTo(row, PHONE_ID)).toBe(true);
    // Ids compare as fingerprints do, in any case.
    expect(grantRowVisibleTo(row, PHONE_ID.toUpperCase())).toBe(true);
    expect(grantRowVisibleTo(row, 'other:device')).toBe(true);
    // A request that names no device, or one that isn't Manage devices, shows to everyone.
    const [ask] = (_resetGrantRequestsForTesting(), grantRequest(), buildMobileGrantRequests(places));
    expect(grantRowVisibleTo(ask, PHONE_ID)).toBe(true);
    expect(grantRowVisibleTo({ ...row, actions: ['settings.app.write'] }, PHONE_ID)).toBe(true);
  });

  it('leaves out, for the computer that asked, the approval of its own remote create (#3547)', () => {
    const row = { kind: 'call' as const, actions: ['connection.manage'], toolName: 'remote_create_group_project', arguments: JSON.stringify({ machine: 'AA:AA', requestId: 'rc_1' }) };
    expect(grantRowVisibleTo(row, 'aa:aa')).toBe(true);
    expect(grantRowVisibleTo(row, PHONE_ID)).toBe(true);
    // Only that tool: the same arguments on another call name no asker.
    expect(grantRowVisibleTo({ ...row, toolName: 'something_else' }, 'aa:aa')).toBe(true);
  });

  it('opened events carry who asked and the id, never the arguments', () => {
    callRequest('disp', '/base/dispatcher');
    const [row] = buildMobileGrantRequests(places);
    expect(grantOpenedPayload(row)).toEqual({ agentId: 'disp_chat', requestId: row.requestId, kind: 'call', projectId: '__dispatcher__' });
  });

  it('omits host caller metadata from device rows and opened events', () => {
    const callerContext = { address: 'private-caller@private-machine', toolName: 'group_project.update', argsDigest: '0f'.repeat(32) };
    const pending = recordGrantRequest('host-context', { kind: 'call', agentId: 'a1', agentName: 'Agent', projectPath: '/p',
      actions: ['group_project.admin'], where: 'the group project', toolName: 'group_project.update',
      detail: 'Change the group.', argumentsText: '{}', callerContext }, NOW);
    expect(pending.ok).toBe(true);
    expect(listGrantRequests()[0].callerContext).toEqual(callerContext);
    const [row] = buildMobileGrantRequests(places);
    const wire = JSON.stringify([row, grantOpenedPayload(row)]);
    for (const privateValue of ['callerContext', 'argsDigest', callerContext.address, callerContext.argsDigest]) expect(wire).not.toContain(privateValue);
  });

  it('leaves out a request that expired', () => {
    callRequest('a1', '/p', NOW - GRANT_REQUEST_TTL_MS - 1);
    expect(buildMobileGrantRequests(places)).toEqual([]);
  });
});

describe('the store says when a request opens and why it closes', () => {
  it('answered, expired and withdrawn', async () => {
    const changes: GrantRequestChange[] = [];
    onGrantRequestsChanged((c) => changes.push(c));
    const answered = callRequest();
    await phone(answered, 'decline');
    const expiring = grantRequest();
    vi.setSystemTime(NOW + GRANT_REQUEST_TTL_MS);
    expect(listGrantRequests()).toEqual([]);
    expect(changes).toEqual([
      { kind: 'added', request: expect.objectContaining({ requestId: answered }) },
      { kind: 'closed', requestIds: [answered], reason: 'answered', allowed: false },
      { kind: 'added', request: expect.objectContaining({ requestId: expiring }) },
      { kind: 'closed', requestIds: [expiring], reason: 'expired' },
    ]);
  });
});

describe('grant.answer: the desktop\'s answer, from a phone', () => {
  it.each(['mcp', 'dispatcher', 'cli', 'system'] as const)('refuses an answer from the %s surface at the host', async (surface) => {
    const id = callRequest();
    await expect(withSettingsSurface(surface, 'peer-1', () =>
      runGrantCommand(command(id, 'allow_once'), places, { viewer: 'peer-1', assertAuthorized: () => {} })))
      .rejects.toMatchObject({ code: 'grant_answer_not_offered' });
    expect(peekGrantRequest(id)).not.toBeNull();
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it('refuses a forged answering identity even on a desktop surface', async () => {
    const id = callRequest();
    await expect(withSettingsSurface('annex_desktop', 'forged', () =>
      runGrantCommand(command(id, 'allow_once'), places, { viewer: 'peer-1', assertAuthorized: () => {} })))
      .rejects.toMatchObject({ code: 'grant_answer_not_offered' });
    expect(peekGrantRequest(id)).not.toBeNull();
  });

  it.each([
    ['allow_once', 'call', true],
    ['decline', 'call', false],
    ['allow_lasting', 'grant', true],
    ['decline', 'grant', false],
  ] as const)('%s on a %s request does what the desktop\'s answer does', async (answer, kind, allow) => {
    const record = () => (kind === 'call' ? callRequest() : grantRequest());
    expect(await desktop(record(), allow)).toEqual({ ok: true });
    const fromDesktop = effects('a1');
    vi.clearAllMocks();
    mocks.audit.length = 0;
    const id = record();
    expect(await phone(id, answer)).toEqual({ requestId: id, kind, answer });
    expect(effects('a1')).toEqual(fromDesktop);
    expect(listGrantRequests()).toEqual([]);
  });

  it('keeps a one-use approval apart from a lasting grant', async () => {
    await phone(callRequest(), 'allow_once');
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
    // One call, once.
    expect(consumeCallApproval(callKey('a1', 'remove_device', REMOVE_ARGS))).toBe(true);
    expect(consumeCallApproval(callKey('a1', 'remove_device', REMOVE_ARGS))).toBe(false);
    await phone(grantRequest(), 'allow_lasting');
    expect(mocks.setAgentGrant).toHaveBeenCalledWith('/p', 'a1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' });
  });

  it('refuses an Allow the request doesn\'t offer, and the request still waits', async () => {
    const call = callRequest();
    const grant = grantRequest();
    const lastingCall = await rejection(phone(call, 'allow_lasting'));
    expect(lastingCall).toMatchObject({ code: 'grant_answer_not_offered', statusCode: 409, outcome: 'rejected' });
    expect(lastingCall.detail).toBe('This request is for one call. Allow it once, or decline it.');
    expect((await rejection(phone(grant, 'allow_once'))).code).toBe('grant_answer_not_offered');
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([call, grant]);
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
    expect(consumeCallApproval(callKey('a1', 'remove_device', REMOVE_ARGS))).toBe(false);
  });

  it('audits each answer as the desktop does, with the surface mobile', async () => {
    await desktop(callRequest(), true);
    await phone(grantRequest(), 'allow_lasting');
    await phone(callRequest(), 'decline');
    expect(mocks.audit).toEqual([
      { agentId: 'a1', kind: 'call', outcome: 'allowed', surface: 'ui' },
      { agentId: 'a1', kind: 'grant', outcome: 'allowed', surface: 'mobile' },
      { agentId: 'a1', kind: 'call', outcome: 'declined', surface: 'mobile' },
    ]);
  });

  it('refuses an expired request', async () => {
    const id = callRequest();
    vi.setSystemTime(NOW + GRANT_REQUEST_TTL_MS);
    const err = await rejection(phone(id, 'allow_once'));
    expect(err).toMatchObject({ code: 'grant_request_not_found', statusCode: 404, outcome: 'rejected', detail: 'This request has expired or was already answered.' });
    expect(consumeCallApproval(callKey('a1', 'remove_device', REMOVE_ARGS))).toBe(false);
    // Recorded as expired, not as an answer (the record leaves the surface off an expiry).
    expect(mocks.audit.map((a) => a.outcome)).toEqual(['expired']);
  });

  it('refuses a request already answered, from the phone or the desktop', async () => {
    const first = grantRequest();
    await phone(first, 'allow_lasting');
    expect((await rejection(phone(first, 'decline'))).code).toBe('grant_request_not_found');
    const second = callRequest();
    await desktop(second, false);
    expect((await rejection(phone(second, 'allow_once'))).code).toBe('grant_request_not_found');
    expect(consumeCallApproval(callKey('a1', 'remove_device', REMOVE_ARGS))).toBe(false);
    expect(mocks.setAgentGrant).toHaveBeenCalledTimes(1);
  });

  it('answered from the phone and the desktop at once, resolves exactly once', async () => {
    for (const phoneFirst of [true, false]) {
      vi.clearAllMocks();
      mocks.audit.length = 0;
      const id = grantRequest();
      const answers = phoneFirst
        ? [phone(id, 'allow_lasting').then(() => 'ok', (e: MobileControlError) => e.code), desktop(id, false).then((r) => (r.ok ? 'ok' : 'gone'))]
        : [desktop(id, false).then((r) => (r.ok ? 'ok' : 'gone')), phone(id, 'allow_lasting').then(() => 'ok', (e: MobileControlError) => e.code)];
      const results = await Promise.all(answers);
      expect(results).toEqual(phoneFirst ? ['ok', 'gone'] : ['ok', 'grant_request_not_found']);
      expect(mocks.audit).toHaveLength(1);
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
      expect(mocks.setAgentGrant).toHaveBeenCalledTimes(phoneFirst ? 1 : 0);
    }
  });

  it('two phones at once: one answer lands', async () => {
    const id = callRequest();
    const results = await Promise.allSettled([phone(id, 'allow_once'), phone(id, 'decline')]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(mocks.audit).toEqual([{ agentId: 'a1', kind: 'call', outcome: 'allowed', surface: 'mobile' }]);
  });

  it.each([true, false])('lead and involved member race over authenticated Annex: first answer wins (lead first: %s)', async (leadFirst) => {
    const machineA = Array(16).fill('ab').join(':');
    const machineLead = Array(16).fill('cd').join(':');
    const args = { from: 'dispatcher-b', to: `agent-a@${machineA}` };
    const key = callKey('dispatcher-b', 'connect_agents', args);
    const recorded = recordGrantRequest(key, {
      kind: 'call', agentId: 'dispatcher-b', agentName: 'Dispatcher B', projectPath: '/p', actions: ['connection.manage'],
      toolName: 'connect_agents', where: 'agents', argumentsText: JSON.stringify(args),
    }, NOW);
    if (!recorded.ok) throw new Error('not recorded');
    const id = recorded.request.requestId;
    const reviewedDigest = createHash('sha256').update(connectionApprovalView(buildMobileGrantRequests(places)[0])!.canonical!).digest('hex');
    const changes: GrantRequestChange[] = [];
    const off = onGrantRequestsChanged((change) => changes.push(change));
    const service = new MobileCommandService();
    const run = (viewer: string, answer: MobileGrantAnswer) => service.execute(viewer,
      { ...command(id, answer), reviewedDigest, epoch: service.epoch, commandId: viewer },
      (cmd) => runGrantCommand(cmd as ReturnType<typeof command>, places, { viewer, assertAuthorized: () => {} }), 'annex_desktop');
    try {
      const first = leadFirst ? machineLead : machineA;
      const second = leadFirst ? machineA : machineLead;
      const results = await Promise.all([run(first, 'allow_once'), run(second, 'decline')]);
      expect(results[0].body.status).toBe('completed');
      expect(results[1].body).toMatchObject({ status: 'rejected', error: { code: 'grant_request_not_found' } });
      expect(consumeCallApproval(key)).toBe(true);
      expect(consumeCallApproval(key)).toBe(false);
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
      expect(mocks.audit).toEqual([{ agentId: 'dispatcher-b', kind: 'call', outcome: 'allowed', surface: 'annex_desktop' }]);
      expect(buildMobileGrantRequests(places)).toEqual([]); // every next snapshot clears the row
      expect(changes.filter((change) => change.kind === 'closed' && change.reason === 'answered')).toHaveLength(1);
    } finally { off(); }
  });

  it('the real Ask-first padding reproducer remains visible but cannot be approved remotely', async () => {
    const machine = Array(16).fill('ab').join(':');
    const args = { padding: 'x'.repeat(4500), from: 'b', to: `sensitive@${machine}`, twoWay: true, allow: ['send_file', 'wake_agent'] };
    const registration = vi.spyOn(agentRegistry, 'get').mockReturnValue({ projectPath: '/p' } as never);
    const config = vi.spyOn(agentConfig, 'getDurableConfig').mockResolvedValue({ id: 'b', name: 'B' } as never);
    try {
      expect(await askFirst('b', 'connect_agents', args, [{ action: 'connection.manage', where: 'that agent' }])).toMatchObject({ kind: 'asked' });
      const row = buildMobileGrantRequests(places)[0];
      expect(row.arguments!.slice(0, 4000)).not.toContain('sensitive@');
      expect(connectionApprovalView(row)).toMatchObject({ from: 'b', to: args.to, twoWay: true, allow: args.allow });
      expect(connectionApprovalView(row)!.canonical).toBeUndefined();
      await expect(withSettingsSurface('annex_desktop', machine, () => runGrantCommand(
        { ...command(row.requestId, 'allow_once'), reviewedDigest: 'a'.repeat(64) }, places, { viewer: machine, features: ['delete-review-mode'], assertAuthorized: () => {} },
      ))).rejects.toMatchObject({ code: 'grant_request_changed' });
      expect(consumeCallApproval(callKey('b', 'connect_agents', args))).toBe(false);
      expect(listGrantRequests()).toHaveLength(1);
    } finally { registration.mockRestore(); config.mockRestore(); }
  });

  it('a phone answers a connection call without a reviewed digest, as before', async () => {
    const args = { from: 'a1', to: 'a2', twoWay: true, allow: ['send_message'] };
    const key = callKey('a1', 'connect_agents', args);
    const recorded = recordGrantRequest(key, {
      kind: 'call', agentId: 'a1', agentName: 'Agent A', projectPath: '/p', actions: ['connection.manage'],
      toolName: 'connect_agents', where: 'agents', argumentsText: JSON.stringify(args),
    }, NOW);
    if (!recorded.ok) throw new Error('not recorded');
    expect(await phone(recorded.request.requestId, 'allow_once')).toMatchObject({ answer: 'allow_once' });
    expect(consumeCallApproval(key)).toBe(true);
    expect(consumeCallApproval(key)).toBe(false);
    expect(mocks.audit).toEqual([{ agentId: 'a1', kind: 'call', outcome: 'allowed', surface: 'mobile' }]);
  });

  it('B refuses a missing or stale canonical-argument digest without consuming the request', async () => {
    const args = { from: 'b', to: `a@${Array(16).fill('ab').join(':')}`, twoWay: true, allow: ['send_file'] };
    const recorded = recordGrantRequest(callKey('b', 'connect_agents', args), {
      kind: 'call', agentId: 'b', agentName: 'B', projectPath: '/p', actions: ['connection.manage'], toolName: 'connect_agents', where: 'agents', argumentsText: JSON.stringify(args),
    }, NOW);
    if (!recorded.ok) throw new Error('not recorded');
    const id = recorded.request.requestId;
    const digest = createHash('sha256').update(connectionApprovalView(buildMobileGrantRequests(places)[0])!.canonical!).digest('hex');
    const run = (reviewedDigest?: string) => withSettingsSurface('annex_desktop', 'a', () => runGrantCommand(
      { ...command(id, 'allow_once'), reviewedDigest }, places, { viewer: 'a', assertAuthorized: () => {} },
    ));
    await expect(run()).rejects.toMatchObject({ code: 'grant_request_changed' });
    peekGrantRequest(id)!.argumentsText = JSON.stringify({ ...args, twoWay: false });
    await expect(run(digest)).rejects.toMatchObject({ code: 'grant_request_changed' });
    expect(listGrantRequests()).toHaveLength(1);
    expect(mocks.deliver).not.toHaveBeenCalled();
    const fresh = createHash('sha256').update(connectionApprovalView(buildMobileGrantRequests(places)[0])!.canonical!).digest('hex');
    await expect(run(fresh)).resolves.toMatchObject({ requestId: id, answer: 'allow_once' });
    expect(listGrantRequests()).toHaveLength(0);
  });

  it.each([
    { toolName: 'set_app_setting' },
    { actions: ['settings.app.write'] },
    { actions: ['connection.manage', 'agent.reset'] },
  ])('B refuses a supplied digest after tool/actions reclassification: %j', async (change) => {
    const args = { from: 'b', to: `a@${Array(16).fill('ab').join(':')}` };
    const recorded = recordGrantRequest(callKey('b', 'connect_agents', args), {
      kind: 'call', agentId: 'b', agentName: 'B', projectPath: '/p', actions: ['connection.manage'], toolName: 'connect_agents', where: 'agents', argumentsText: JSON.stringify(args),
    }, NOW);
    if (!recorded.ok) throw new Error('not recorded');
    const id = recorded.request.requestId;
    const reviewedDigest = createHash('sha256').update(connectionApprovalView(buildMobileGrantRequests(places)[0])!.canonical!).digest('hex');
    Object.assign(peekGrantRequest(id)!, change);
    await expect(withSettingsSurface('annex_desktop', 'a', () => runGrantCommand(
      { ...command(id, 'allow_once'), reviewedDigest }, places, { viewer: 'a', assertAuthorized: () => {} },
    ))).rejects.toMatchObject({ code: 'grant_request_changed' });
    expect(listGrantRequests()).toHaveLength(1);
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it('a lasting grant that fails to save is put back for another try', async () => {
    const id = grantRequest();
    mocks.setAgentGrant.mockRejectedValueOnce(new Error('The permissions file is locked.'));
    const err = await rejection(phone(id, 'allow_lasting'));
    expect(err).toMatchObject({ code: 'grant_answer_failed', statusCode: 409, outcome: 'rejected', detail: 'The permissions file is locked.' });
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([id]);
    expect(mocks.audit).toEqual([]);
    await phone(id, 'allow_lasting');
    expect(listGrantRequests()).toEqual([]);
  });

  it('lets the named device answer its own Manage devices approval with the same current-request check', async () => {
    const id = callRequest();
    expect(await phone(id, 'decline', vi.fn(), PHONE_ID)).toMatchObject({ requestId: id });
    expect((await rejection(phone(id, 'allow_once', vi.fn(), PHONE_ID.toUpperCase()))).code).toBe('grant_request_not_found');
    const again = callRequest();
    expect(await desktop(again, false)).toEqual({ ok: true });
  });

  it('can\'t answer the Dispatcher\'s requests while desktop Needs you doesn\'t show them', async () => {
    const id = callRequest('disp', '/base/dispatcher');
    expect((await rejection(phone(id, 'decline', vi.fn(), 'peer-1', { ...places, dispatcher: null }))).code).toBe('grant_request_not_found');
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([id]);
    await phone(id, 'decline');
    expect(listGrantRequests()).toEqual([]);
  });

  it('a failed lasting save isn\'t put back once its agent was deleted meanwhile', async () => {
    const id = grantRequest();
    mocks.setAgentGrant.mockImplementationOnce(async () => { dropGrantRequestsFor('a1'); throw new Error('The agent is gone.'); });
    expect((await rejection(phone(id, 'allow_lasting'))).code).toBe('grant_request_not_found');
    expect(listGrantRequests()).toEqual([]);
  });

  it('a failed lasting save isn\'t put back when the agent asked the same again meanwhile', async () => {
    const id = grantRequest();
    let again = '';
    mocks.setAgentGrant.mockImplementationOnce(async () => { again = grantRequest(); throw new Error('The permissions file is locked.'); });
    expect((await rejection(phone(id, 'allow_lasting'))).code).toBe('grant_request_not_found');
    // The newer one waits, once.
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([again]);
  });

  it('answers nothing once the phone\'s authorization changed', async () => {
    const id = callRequest();
    const revoked = vi.fn(() => { throw new MobileControlError('authorization_revoked', 403); });
    expect((await rejection(phone(id, 'allow_once', revoked))).code).toBe('authorization_revoked');
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([id]);
    expect(consumeCallApproval(callKey('a1', 'remove_device', REMOVE_ARGS))).toBe(false);
  });

  it('won\'t answer a request the phone couldn\'t have been shown', async () => {
    const id = callRequest('elsewhere', '/not/registered');
    expect((await rejection(phone(id, 'decline'))).code).toBe('grant_request_not_found');
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([id]);
  });

  it('refuses a caller that isn\'t a paired controller, and a malformed answer, before anything runs', async () => {
    const service = new MobileCommandService();
    const id = callRequest();
    const run = vi.fn(async () => phone(id, 'allow_once'));
    const body = { version: 1, commandId: 'c1', epoch: service.epoch, type: 'grant.answer', requestId: id, answer: 'allow_once' };
    const anonymous = await service.execute(undefined, body, run);
    expect(anonymous).toMatchObject({ statusCode: 403, body: { status: 'rejected', error: { code: 'client_certificate_required' } } });
    for (const bad of [{ ...body, answer: 'allow' }, { ...body, answer: 'allow_always' }, { ...body, force: true }, { ...body, answer: undefined }]) {
      expect((await service.execute('peer-1', bad, run)).body.error?.code).toBe('invalid_command');
    }
    expect(run).not.toHaveBeenCalled();
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([id]);
    // A paired controller's command runs as its device's surface: mobile for a phone.
    const run2 = (cmd: unknown) => runGrantCommand(cmd as ReturnType<typeof command>, places, { assertAuthorized: () => {}, viewer: 'peer-1' });
    const accepted = await service.execute('peer-1', body, run2);
    expect(accepted).toMatchObject({ statusCode: 200, body: { status: 'completed', result: { requestId: id, kind: 'call', answer: 'allow_once' } } });
    // A computer controlling this one is audited as one.
    const fromDesktop = callRequest('a2');
    await service.execute('desk-1', { ...body, commandId: 'c2', requestId: fromDesktop, answer: 'decline' },
      (cmd) => runGrantCommand(cmd as ReturnType<typeof command>, places, { assertAuthorized: () => {}, viewer: 'desk-1' }), 'annex_desktop');
    expect(mocks.audit).toEqual([
      { agentId: 'a1', kind: 'call', outcome: 'allowed', surface: 'mobile' },
      { agentId: 'a2', kind: 'call', outcome: 'declined', surface: 'annex_desktop' },
    ]);
  });
});

it.each([['mobile', false], ['annex_desktop', false], ['mobile', true], ['annex_desktop', true]] as const)('accepts digest-bound human review from %s (create=%s) and refuses stale answers', async (surface, create) => {
  const recorded = recordGrantRequest(callKey('a1', 'delete_agents', {}), {
    kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['agent.dispose'], where: 'batch', ...(create ? { remoteCreateReview: { machine: 'other', machineName: 'Other', name: 'Team', scopeLabel: 'app', membershipLabel: 'none', excluded: [] } } : { deleteReview: { items: [] } }),
  }, NOW, { context: 'exact', asks: [] });
  if (!recorded.ok) throw new Error('not recorded');
  const row = buildMobileGrantRequests(places)[0];
  const reviewedDigest = createHash('sha256').update(reviewApprovalView(row)!.canonical!).digest('hex');
  const run = (digest: string) => withSettingsSurface(surface, 'peer', () => runGrantCommand({ ...command(row.requestId, 'allow_once'), reviewedDigest: digest }, places, { viewer: 'peer', assertAuthorized: () => {} }));
  await expect(withSettingsSurface(surface, 'peer', () => runGrantCommand(command(row.requestId, 'allow_once'), places, { viewer: 'peer', assertAuthorized: () => {} }))).rejects.toMatchObject({ code: 'grant_request_changed' });
  await expect(run('wrong')).rejects.toMatchObject({ code: 'grant_request_changed' });
  await expect(run(reviewedDigest)).resolves.toMatchObject({ requestId: row.requestId });
  await expect(run(reviewedDigest)).rejects.toMatchObject({ code: 'grant_request_not_found' });
  expect(consumeCallApproval(callKey('a1', 'delete_agents', {}))).toBe(true);
});

it('refuses an expired reviewed request without consuming its call approval', async () => {
  const key = callKey('a1', 'delete_agents', {});
  const recorded = recordGrantRequest(key, { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['agent.dispose'], where: 'batch', deleteReview: { items: [] } }, NOW, { context: 'exact', asks: [] });
  if (!recorded.ok) throw new Error('not recorded');
  const row = buildMobileGrantRequests(places)[0];
  const reviewedDigest = createHash('sha256').update(reviewApprovalView(row)!.canonical!).digest('hex');
  vi.setSystemTime(NOW + GRANT_REQUEST_TTL_MS + 1);
  await expect(withSettingsSurface('annex_desktop', 'peer', () => runGrantCommand({ ...command(row.requestId, 'allow_once'), reviewedDigest }, places, { viewer: 'peer', assertAuthorized: () => {} }))).rejects.toMatchObject({ code: 'grant_request_not_found' });
  expect(consumeCallApproval(key)).toBe(false);
});

it.each(['changed', 'cancelled', 'oversized'] as const)('refuses a %s review after projection', async (change) => {
  const recorded = recordGrantRequest('review', { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['connection.manage'], where: 'team', remoteCreateReview: { machine: 'other', machineName: 'Other', name: 'Team', scopeLabel: 'app', membershipLabel: 'none', excluded: [] } }, NOW);
  if (!recorded.ok) throw new Error('not recorded');
  const row = buildMobileGrantRequests(places)[0];
  const reviewedDigest = createHash('sha256').update(reviewApprovalView(row)!.canonical!).digest('hex');
  if (change === 'cancelled') dropGrantRequestsFor('a1');
  else {
    const taken = takeGrantRequest(row.requestId, true)!;
    restoreGrantRequest({ ...taken, remoteCreateReview: { ...taken.remoteCreateReview!, name: change === 'oversized' ? 'x'.repeat(21_000) : 'Changed' } }, 'review', NOW);
  }
  if (change === 'oversized') {
    expect(buildMobileGrantRequests(places)[0]).toMatchObject({ reviewUnavailable: true, answers: [] });
    expect(buildMobileGrantRequests(places)[0].remoteCreateReview).toBeUndefined();
    expect(JSON.stringify(buildMobileGrantRequests(places)[0]).length).toBeLessThan(20_000);
  }
  await expect(withSettingsSurface('annex_desktop', 'peer', () => runGrantCommand({ ...command(row.requestId, 'allow_once'), reviewedDigest }, places, { viewer: 'peer', assertAuthorized: () => {} }))).rejects.toMatchObject({ code: change === 'cancelled' ? 'grant_request_not_found' : 'grant_request_changed' });
});

it('places app-owned requests on an empty host with no Dispatcher, and answers them', async () => {
  const recorded = recordGrantRequest('app-test', { kind: 'call', agentId: '__app__', agentName: 'Clubhouse', projectPath: '__app__', actions: ['settings.app.write'], where: 'app' }, NOW);
  if (!recorded.ok) throw new Error('not recorded');
  const empty = { projects: [], dispatcher: null, app: { projectId: '__app__', agentId: '__app__' } };
  expect(buildMobileGrantRequests(empty)).toContainEqual(expect.objectContaining({ projectId: '__app__', agent: { agentId: '__app__', name: 'Clubhouse' } }));
  await expect(withSettingsSurface('mobile', 'phone', () => runGrantCommand(command(recorded.request.requestId, 'decline'), empty, { viewer: 'phone', assertAuthorized: () => {} }))).resolves.toMatchObject({ requestId: recorded.request.requestId });
});

it('relays a phone human click only after checking the displayed digest and current authorization', async () => {
  const row = { requestId: 'relay_opaque', kind: 'call', actions: ['agent.dispose'], answers: ['allow_once', 'decline'], deleteReview: { items: [] }, origin: { machine: 'host', name: 'Host', requestId: 'actual' } } as import('../../shared/mobile-control').MobileGrantRequest;
  const send = vi.fn(async () => {});
  setGrantRequestRelay({ list: () => [row], answer: send });
  const cmd = { ...command(row.requestId, 'allow_once'), reviewedDigest: createHash('sha256').update(reviewApprovalView(row)!.canonical!).digest('hex') };
  await expect(withSettingsSurface('mcp', 'phone', () => runGrantCommand(cmd, places, { viewer: 'phone', assertAuthorized: () => {} }))).rejects.toMatchObject({ code: 'grant_answer_not_offered' });
  await expect(withSettingsSurface('mobile', 'phone', () => runGrantCommand({ ...cmd, reviewedDigest: 'wrong' }, places, { viewer: 'phone', assertAuthorized: () => {} }))).rejects.toMatchObject({ code: 'grant_request_changed' });
  expect(send).not.toHaveBeenCalled();
  await expect(withSettingsSurface('mobile', 'phone', () => runGrantCommand(cmd, places, { viewer: 'phone', assertAuthorized: () => {} }))).resolves.toMatchObject({ requestId: row.requestId });
  expect(send).toHaveBeenCalledOnce();
  expect(mobileGrants.grantSnapshotForPeer([], { fingerprint: 'phone', peer: { kind: 'phone' } as AnnexPeer, networkEnabled: true, sessionOnly: false, hostLabel: 'Here' }).grantRequests).toEqual([row]);
  expect(mobileGrants.grantSnapshotForPeer([], { fingerprint: 'desktop', peer: { kind: 'desktop' } as AnnexPeer, networkEnabled: true, sessionOnly: false, hostLabel: 'Here' }).grantRequests).toEqual([]);
});

it('negotiates save-patch review visibility and refuses an older viewer even with a matching digest', async () => {
  const recorded = recordGrantRequest('save-patch', { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['agent.dispose'], where: 'batch', toolName: 'agent.deleteWithPatch', deleteReview: { items: [{ index: 0, requestedProject: '/p', requestedAgent: 'a1', status: 'ready', mode: 'save-patch', worktree: 'delete', helpers: 'keep', force: false, helperTargets: [] }] } }, NOW);
  if (!recorded.ok) throw new Error('not recorded');
  const row = buildMobileGrantRequests(places)[0];
  const viewer = { fingerprint: 'peer', sessionOnly: false, networkEnabled: true, hostLabel: 'Host' };
  expect(mobileGrants.grantSnapshotForPeer([row], viewer).grantRequests[0]).toMatchObject({ reviewUnavailable: true, reviewUnavailableReason: 'newer_client', answers: [] });
  expect(mobileGrants.grantSnapshotForPeer([row], viewer).grantRequests[0].deleteReview).toBeUndefined();
  expect(mobileGrants.grantSnapshotForPeer([row], { ...viewer, features: ['delete-review-mode'] }).grantRequests).toEqual([row]);
  const cmd = { ...command(row.requestId, 'allow_once'), reviewedDigest: createHash('sha256').update(reviewApprovalView(row)!.canonical!).digest('hex') };
  const run = (features: string[]) => withSettingsSurface('mobile', 'peer', () => runGrantCommand(cmd, places, { viewer: 'peer', features, assertAuthorized: () => {} }));
  await expect(run([])).rejects.toMatchObject({ code: 'review_unavailable' });
  expect(peekGrantRequest(row.requestId)).not.toBeNull();
  await expect(run(['delete-review-mode'])).resolves.toMatchObject({ answer: 'allow_once' });
});

it('refuses a save-patch review on the legacy delete path', async () => {
  const recorded = recordGrantRequest('invalid-mode', { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['agent.dispose'], where: 'batch', toolName: 'delete_agents', deleteReview: { items: [{ index: 0, requestedProject: '/p', requestedAgent: 'a1', status: 'ready', mode: 'save-patch', worktree: 'delete', helpers: 'keep', force: false, helperTargets: [] }] } }, NOW);
  if (!recorded.ok) throw new Error('not recorded');
  await expect(withSettingsSurface('mobile', 'peer', () => runGrantCommand(command(recorded.request.requestId, 'allow_once'), places, { viewer: 'peer', features: ['delete-review-mode'], assertAuthorized: () => {} }))).rejects.toMatchObject({ code: 'invalid_review' });
});

it('projects the entire import review and binds its metadata and full review text', async () => {
  const importReview = { id: 'plan', agentId: 'a1', createdAt: NOW, url: 'https://example.test/repo', destination: '/new', parent: '/', parentIdentity: 'identity', branch: 'main', commit: 'a'.repeat(40), headCommit: 'a'.repeat(40), defaultBranch: 'main', expiresAt: NOW + 10000, effects: ['Clone exactly this commit'] } as import('../../shared/project-import').ImportPlan;
  const recorded = recordGrantRequest('import-review', { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['agent.dispose'], where: 'project', toolName: 'import_project', importReview, details: 'x'.repeat(5000), argumentsText: '{"exact":true}' }, NOW);
  if (!recorded.ok) throw new Error('not recorded');
  const row = buildMobileGrantRequests(places)[0];
  expect(row.importReview).toEqual(importReview);
  expect(row.details).toHaveLength(5000);
  expect(reviewApprovalView(row)?.canonical).toBe(reviewApprovalView(recorded.request)?.canonical);
  expect(reviewApprovalView({ ...row, importReview: { ...importReview, commit: 'b'.repeat(40) } })?.canonical).not.toBe(reviewApprovalView(row)?.canonical);
});

it.each([3999, 4000, 4001])('negotiates complete plain call arguments at %i characters', async (length) => {
  const argumentsText = 'x'.repeat(length);
  const recorded = recordGrantRequest('long-call', { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['group_project.manage'], where: 'batch', toolName: 'group_project.membership', argumentsText, details: argumentsText }, NOW);
  if (!recorded.ok) throw new Error('not recorded');
  const row = buildMobileGrantRequests(places)[0];
  const viewer = { fingerprint: 'peer', sessionOnly: false, networkEnabled: true, hostLabel: 'Host' };
  const old = mobileGrants.grantSnapshotForPeer([row], viewer).grantRequests[0];
  if (length > 4000) {
    expect(old).toMatchObject({ reviewUnavailable: true, answers: [], arguments: null,
      summary: 'Review the full request in Needs you on Host. It stays pending there until you answer.' });
    expect(old).not.toHaveProperty('reviewUnavailableReason');
  } else expect(old).toEqual(row);
  expect(mobileGrants.grantSnapshotForPeer([row], { ...viewer, features: ['delete-review-mode'] }).grantRequests).toEqual([row]);
  if (length > 4000) {
    await expect(withSettingsSurface('annex_desktop', 'peer', () => runGrantCommand(command(row.requestId, 'allow_once'), places, { viewer: 'peer', features: [], assertAuthorized: () => {} }))).rejects.toMatchObject({ code: 'review_unavailable' });
    // The same request and complete review remain on the host, with no answer applied.
    expect(peekGrantRequest(row.requestId)).toEqual(recorded.request);
    expect(peekGrantRequest(row.requestId)?.details).toBe(argumentsText);
    expect(mocks.audit).toEqual([]);
    await expect(desktop(row.requestId, true)).resolves.toEqual({ ok: true });
  } else {
    await expect(withSettingsSurface('annex_desktop', 'peer', () => runGrantCommand(command(row.requestId, 'allow_once'), places, { viewer: 'peer', features: [], assertAuthorized: () => {} }))).resolves.toMatchObject({ answer: 'allow_once' });
  }
  expect(peekGrantRequest(row.requestId)).toBeNull();
  expect(mocks.audit).toMatchObject([{ kind: 'call', outcome: 'allowed', surface: length > 4000 ? 'ui' : 'annex_desktop' }]);
});

it.each([undefined, '', 'delete-review-mode-extra', ['delete-review-mode'], { feature: 'delete-review-mode' }])('keeps an oversized call pending for host review with an absent or malformed feature header: %j', async (header) => {
  const requestId = callRequest('a1', '/p', NOW, { message: 'x'.repeat(4001) });
  const row = buildMobileGrantRequests(places)[0];
  const features = approvalFeatures(header);
  expect(features).toEqual([]);
  const viewer = { fingerprint: 'peer', sessionOnly: false, networkEnabled: true, hostLabel: 'Studio', features };
  expect(mobileGrants.grantSnapshotForPeer([row], viewer).grantRequests[0]).toMatchObject({ answers: [], arguments: null,
    summary: 'Review the full request in Needs you on Studio. It stays pending there until you answer.' });
  await expect(withSettingsSurface('annex_desktop', 'peer', () => runGrantCommand(command(requestId, 'allow_once'), places, { viewer: 'peer', features, assertAuthorized: () => {} }))).rejects.toMatchObject({ code: 'review_unavailable' });
  expect(peekGrantRequest(requestId)).not.toBeNull();
  expect(mocks.audit).toEqual([]);
});

it('names the actual review host for an oversized plain call relayed to a legacy phone', () => {
  callRequest('a1', '/p', NOW, { message: 'x'.repeat(4001) });
  const row = { ...buildMobileGrantRequests(places)[0], origin: { machine: 'studio', name: 'Studio', requestId: 'actual' } };
  setGrantRequestRelay({ list: () => [row], answer: vi.fn() });
  const viewer = { fingerprint: 'phone', surface: 'mobile' as const, sessionOnly: false, networkEnabled: true, hostLabel: 'Laptop' };
  expect(mobileGrants.grantSnapshotForPeer([], viewer).grantRequests[0]).toMatchObject({ answers: [],
    summary: 'Review the full request in Needs you on Studio. It stays pending there until you answer.' });
});

describe('Allow is bound to the reviewed digest; Decline never is', () => {
  const FEATURES = ['delete-review-mode', 'file-offer-review', 'grant-change-review'];
  const STALE = '0'.repeat(64);
  const base = { kind: 'call' as const, agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['agent.create' as const], where: 'projects', toolName: 'some_tool' };
  const REVIEWS: Array<[string, Omit<GrantRequest, 'requestId' | 'createdAt' | 'expiresAt'>]> = [
    ['deleteReview', { ...base, actions: ['agent.dispose'], toolName: 'delete_agents', deleteReview: { items: [] } }],
    ['remoteCreateReview', { ...base, remoteCreateReview: { machine: 'other', machineName: 'Other', name: 'Team', scopeLabel: 'app', membershipLabel: 'none', excluded: [] } }],
    ['grantChangeReview', {
      ...base, kind: 'grant', toolName: undefined, actions: ['settings.app.write'], target: { kind: 'app' },
      grantChangeReview: { action: 'settings.app.write', actionLabel: 'Change app settings', target: { kind: 'app' }, targetLabel: 'the app', beforeMode: 'off', afterMode: 'ask', direction: 'raise' },
    }],
    ['importReview', { ...base, toolName: 'import_repository', argumentsText: '{"destination":"/new"}', details: '{"destination":"/new"}', importReview: { id: 'plan', agentId: 'a1', createdAt: NOW, url: 'https://example.test/repo', destination: '/new', parent: '/', parentIdentity: 'i', branch: 'main', commit: 'a'.repeat(40), headCommit: 'a'.repeat(40), defaultBranch: 'main', expiresAt: NOW + 1, effects: [] } }],
    ['agentReview', { ...base, toolName: 'create_managed_agent', argumentsText: '{"importId":"plan"}', details: '{"importId":"plan"}', agentReview: { importId: 'plan', projectId: 'proj', projectPath: '/p', name: 'worker', settings: {} as never, connectToDispatcher: false, effects: ['Leave the agent asleep.'] } }],
  ];
  const record = (request: Omit<GrantRequest, 'requestId' | 'createdAt' | 'expiresAt'>) => {
    const recorded = recordGrantRequest('digest-review', request, NOW);
    if (!recorded.ok) throw new Error('not recorded');
    return buildMobileGrantRequests(places)[0];
  };
  const run = (surface: 'mobile' | 'annex_desktop', requestId: string, answer: MobileGrantAnswer, reviewedDigest?: string, features = FEATURES) =>
    withSettingsSurface(surface, 'peer', () => runGrantCommand({ ...command(requestId, answer), ...(reviewedDigest !== undefined && { reviewedDigest }) }, places, { viewer: 'peer', features, assertAuthorized: () => {} }));
  const relayedRow = (row: MobileGrantRequest): MobileGrantRequest => ({ ...row, requestId: 'relay_1', origin: { machine: 'host', name: 'Host', requestId: row.requestId } });

  it.each(REVIEWS.flatMap(([name, request]) => (['mobile', 'annex_desktop'] as const).map((surface) => [name, surface, request] as const)))('%s from %s', async (_name, surface, request) => {
    const allow = request.kind === 'call' ? 'allow_once' : 'allow_lasting';
    for (const digest of [undefined, STALE]) {
      const { requestId } = record(request);
      await expect(run(surface, requestId, allow, digest)).rejects.toMatchObject({ code: 'grant_request_changed', statusCode: 409 });
      expect(peekGrantRequest(requestId)).not.toBeNull();
      await expect(run(surface, requestId, 'decline', digest)).resolves.toMatchObject({ requestId, answer: 'decline' });
      expect(listGrantRequests()).toEqual([]);
    }
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
    expect(consumeCallApproval('digest-review')).toBe(false);
    expect(mocks.audit.map((entry) => entry.outcome)).toEqual(['declined', 'declined']);
    const row = record(request);
    await expect(run(surface, row.requestId, allow, createHash('sha256').update(reviewApprovalView(row)!.canonical!).digest('hex'))).resolves.toMatchObject({ answer: allow });
  });

  it.each(REVIEWS)('%s relayed from another computer', async (_name, request) => {
    const row = relayedRow(record(request));
    const send = vi.fn(async () => {});
    setGrantRequestRelay({ list: () => [row], answer: send });
    const allow = request.kind === 'call' ? 'allow_once' : 'allow_lasting';
    for (const digest of [undefined, STALE]) await expect(run('mobile', row.requestId, allow, digest)).rejects.toMatchObject({ code: 'grant_request_changed' });
    expect(send).not.toHaveBeenCalled();
    for (const digest of [undefined, STALE]) await expect(run('mobile', row.requestId, 'decline', digest)).resolves.toMatchObject({ answer: 'decline' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(['annex_desktop', 'relayed'] as const)('connection calls: %s', async (route) => {
    const args = { from: 'a1', to: 'a2' };
    const request = { ...base, actions: ['connection.manage' as const], toolName: 'connect_agents', argumentsText: JSON.stringify(args) };
    const send = vi.fn(async () => {});
    for (const digest of [undefined, STALE]) {
      let row = record(request);
      if (route === 'relayed') {
        row = relayedRow(row);
        setGrantRequestRelay({ list: () => [row], answer: send });
      }
      const surface = route === 'relayed' ? 'mobile' : 'annex_desktop';
      await expect(run(surface, row.requestId, 'allow_once', digest)).rejects.toMatchObject({ code: 'grant_request_changed' });
      await expect(run(surface, row.requestId, 'decline', digest)).resolves.toMatchObject({ answer: 'decline' });
    }
    expect(send).toHaveBeenCalledTimes(route === 'relayed' ? 2 : 0);
    if (route === 'annex_desktop') expect(listGrantRequests()).toEqual([]);
  });

  it('a Decline still needs a viewer that was shown the review, and an answer the row offers', async () => {
    const change = record(REVIEWS.find(([name]) => name === 'grantChangeReview')![1]);
    await expect(run('mobile', change.requestId, 'decline', undefined, [])).rejects.toMatchObject({ code: 'review_unavailable' });
    expect(peekGrantRequest(change.requestId)).not.toBeNull();
    _resetGrantRequestsForTesting();
    const oversized = record({ ...base, remoteCreateReview: { machine: 'other', machineName: 'Other', name: 'x'.repeat(21_000), scopeLabel: 'app', membershipLabel: 'none', excluded: [] } });
    expect(oversized).toMatchObject({ reviewUnavailable: true, answers: [] });
    await expect(run('mobile', oversized.requestId, 'decline')).rejects.toMatchObject({ code: 'grant_answer_not_offered' });
    await expect(run('mobile', oversized.requestId, 'allow_once')).rejects.toMatchObject({ code: 'grant_request_changed' });
    expect(peekGrantRequest(oversized.requestId)).not.toBeNull();
  });
});
