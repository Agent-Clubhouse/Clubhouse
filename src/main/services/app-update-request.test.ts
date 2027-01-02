import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveAgentInfo, UpdateStatus } from '../../shared/types';
import type { AgentRegistration } from './agent-registry';
import { APP_UPDATE_FAILURE_MESSAGES, APP_UPDATE_IDLE_WAIT_MS, APP_UPDATE_OWNER_ID, APP_UPDATE_OWNER_PATH, AppUpdateError } from '../../shared/app-update';

const fake = vi.hoisted(() => ({
  status: {} as UpdateStatus,
  unsupported: null as string | null,
  readyProblem: null as string | null,
  enabled: true,
  configured: true,
  installerIdentity: 'sha-reviewed',
  preflight: vi.fn(async () => {}),
  live: [] as LiveAgentInfo[],
  registrations: new Map<string, AgentRegistration>(),
  listeners: new Set<() => void>(),
  check: vi.fn(async (_manual: boolean) => {}),
  apply: vi.fn(async (..._args: unknown[]) => {}),
  resolve: vi.fn(async (..._args: unknown[]) => ({ status: 'resolved', isWorking: false })),
  name: vi.fn(async () => ({ name: 'Builder' })),
}));
vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }));
vi.mock('./auto-update-service', () => ({
  checkForUpdates: fake.check,
  preflightUpdate: fake.preflight,
  getUpdateInstallNotice: () => null,
  getStatus: () => ({ ...fake.status }),
  getSelfUpdateUnsupportedReason: () => fake.unsupported,
  getReadyUpdateProblem: () => fake.readyProblem,
  getReadyUpdateIdentity: () => fake.installerIdentity,
  isNewerVersion: (a: string, b: string) => a !== b,
  onStatusChanged: (l: () => void) => { fake.listeners.add(l); return () => fake.listeners.delete(l); },
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherPath: () => '/dispatcher',
  getDispatcherState: () => ({ enabled: fake.enabled, agentId: fake.configured ? 'dispatcher' : null, chatAgentId: fake.configured ? 'dispatcher-chat' : null, config: { name: 'Dispatcher' } }),
}));
vi.mock('./agent-config', () => ({ getDurableConfig: fake.name }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: (id: string) => fake.registrations.get(id) } }));
vi.mock('./restart-session-service', () => ({ getLiveAgentsForUpdate: () => fake.live }));
vi.mock('./update-restart-service', () => ({ applyUpdateRestart: fake.apply, resolveAgentForUpdate: fake.resolve }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('./agent-grants-service', () => ({ setAgentGrant: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn() }));

import { _resetAppUpdateForTesting, answerAppUpdateRequest, checkAppUpdate, cancelAppUpdate, getAppUpdateStatus, onAppUpdateChanged, requestAppUpdate } from './app-update-request';
import { answerGrantRequest } from './grant-request-answers';
import { _resetGrantRequestsForTesting, consumeCallApproval, callKey, listGrantRequests, peekGrantRequest } from './grant-requests';
import { runGrantCommand, type GrantRequestPlaces } from './mobile-grant-requests';
import { appLog } from './log-service';
import { withSettingsSurface } from './settings-audit';

const places: GrantRequestPlaces = { projects: [], dispatcher: { projectId: '__dispatcher__', paths: ['/dispatcher'], agentId: 'dispatcher-chat', askingIds: ['dispatcher'] } };
const answerFromPhone = (command: Parameters<typeof runGrantCommand>[0], deps: Parameters<typeof runGrantCommand>[2]) =>
  withSettingsSurface('mobile', deps.viewer, () => runGrantCommand(command, places, deps));
// Existing remote answer routing can place agent-origin requests. App-owned
// row visibility and answer routing are the separate #3990 integration.
const requestAgentUpdate = () => withSettingsSurface('mcp', 'dispatcher', () => requestAppUpdate());
const working = (id = 'builder'): LiveAgentInfo => ({ agentId: id, projectPath: '/project', orchestrator: 'claude-code', runtime: 'chat', isWorking: true, lastActivity: null, resumeStrategy: 'auto' });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-11T12:00:00Z'));
  _resetAppUpdateForTesting();
  _resetGrantRequestsForTesting();
  vi.clearAllMocks();
  fake.status = { state: 'ready', availableVersion: '1.1.0', downloadProgress: 100, error: null } as UpdateStatus;
  fake.unsupported = null;
  fake.readyProblem = null;
  fake.enabled = true;
  fake.configured = true;
  fake.installerIdentity = 'sha-reviewed';
  fake.preflight.mockResolvedValue(undefined);
  fake.live = [];
  fake.registrations.clear();
  fake.listeners.clear();
  fake.apply.mockImplementation(async (_data, validate, beforeShutdown) => {
    (validate as (() => void) | undefined)?.();
    await (beforeShutdown as (() => Promise<void>) | undefined)?.();
    (validate as (() => void) | undefined)?.();
  });
  fake.resolve.mockImplementation(async () => { fake.live = []; return { status: 'resolved', isWorking: false }; });
  fake.name.mockResolvedValue({ name: 'Builder' });
});
afterEach(() => { _resetAppUpdateForTesting(); _resetGrantRequestsForTesting(); vi.useRealTimers(); });

describe('mobile desktop update checks', () => {
  it('serializes checks even before the updater publishes checking, and releases after failure', async () => {
    fake.status = { ...fake.status, state: 'idle', availableVersion: null };
    fake.enabled = false;
    let release!: () => void;
    fake.check.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const pending = checkAppUpdate();
    await expect(checkAppUpdate()).rejects.toMatchObject({ code: 'update_check_running' });
    release();
    await pending;
    fake.check.mockRejectedValueOnce(new Error('mock failure'));
    await expect(checkAppUpdate()).rejects.toThrow('mock failure');
    await expect(checkAppUpdate()).resolves.toMatchObject({ state: 'none' });
    expect(fake.check).toHaveBeenCalledWith(true);
    expect(listGrantRequests()).toEqual([]);
    expect(fake.apply).not.toHaveBeenCalled();
  });
});

describe('human-approved Clubhouse updates', () => {
  it('only records an approval, with the version and working agent names, and never starts a prompt or restart', async () => {
    fake.live = [working()];
    const pending = await requestAppUpdate();
    expect(pending.state).toBe('pending_approval');
    expect(listGrantRequests()).toMatchObject([{
      actions: ['app.update'], kind: 'call', agentId: APP_UPDATE_OWNER_ID, projectPath: APP_UPDATE_OWNER_PATH, agentName: 'Clubhouse', update: { version: '1.1.0', workingAgents: [{ agentId: 'builder', name: 'Builder' }] },
    }]);
    expect(fake.apply).not.toHaveBeenCalled();
    expect(fake.resolve).not.toHaveBeenCalled();
    await expect(requestAppUpdate()).rejects.toMatchObject({ code: 'update_request_active' });
  });

  it('refuses unsupported, unready and deauthorized requests without side effects', async () => {
    fake.unsupported = 'This is a development build.';
    await expect(requestAppUpdate()).rejects.toMatchObject({ code: 'update_unsupported', detail: fake.unsupported });
    fake.unsupported = null;
    fake.status.state = 'downloading';
    await expect(requestAppUpdate()).rejects.toMatchObject({ code: 'update_not_ready' });
    fake.status.state = 'ready';
    await expect(requestAppUpdate(() => { throw new Error('revoked'); })).rejects.toThrow('revoked');
    expect(listGrantRequests()).toEqual([]);
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it.each([
    ['on', true, true], ['saved off', false, true], ['never configured', false, false],
  ] as const)('records app-owned human review with Dispatcher %s on every human surface', async (_state, enabled, configured) => {
    fake.enabled = enabled; fake.configured = configured;
    for (const surface of ['system', 'ui', 'mobile', 'annex_desktop'] as const) {
      const pending = await withSettingsSurface(surface, 'human-viewer', () => requestAppUpdate());
      expect(listGrantRequests()).toMatchObject([{
        agentId: APP_UPDATE_OWNER_ID, projectPath: APP_UPDATE_OWNER_PATH, agentName: 'Clubhouse',
        kind: 'call', actions: ['app.update'], where: 'the app', toolName: 'request_app_update',
        argumentsText: JSON.stringify({ version: '1.1.0' }), update: { version: '1.1.0', workingAgents: [] },
      }]);
      expect(peekGrantRequest(pending.requestId)?.agentId).not.toBe('human-viewer');
      cancelAppUpdate(pending.requestId);
    }
    expect(fake.apply).not.toHaveBeenCalled();
    expect(fake.resolve).not.toHaveBeenCalled();
  });

  it.each(['mcp', 'dispatcher'] as const)('preserves existing agent-origin placement on %s', async (surface) => {
    for (const [enabled, configured] of [[true, true], [false, true], [false, false]]) {
      fake.enabled = enabled; fake.configured = configured;
      const pending = await withSettingsSurface(surface, 'dispatcher', () => requestAppUpdate());
      expect(listGrantRequests()).toMatchObject([{
        agentId: enabled ? 'dispatcher' : APP_UPDATE_OWNER_ID,
        projectPath: enabled ? '/dispatcher' : APP_UPDATE_OWNER_PATH,
        agentName: enabled ? 'Dispatcher' : 'Clubhouse', actions: ['app.update'],
      }]);
      cancelAppUpdate(pending.requestId);
    }
    expect(fake.apply).not.toHaveBeenCalled();
    expect(fake.resolve).not.toHaveBeenCalled();
  });

  it('fails prerequisite checks before interrupting any reviewed agent', async () => {
    fake.live = [working()];
    const pending = await requestAppUpdate();
    fake.preflight.mockRejectedValue(new AppUpdateError('prerequisites'));
    expect(answerAppUpdateRequest(pending.requestId, true, 'now').ok).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(fake.apply).not.toHaveBeenCalled();
    expect(getAppUpdateStatus().request).toMatchObject({ state: 'failed', error: APP_UPDATE_FAILURE_MESSAGES.prerequisites });
  });

  it('keeps reviewed agents running when installation fails before the shutdown callback', async () => {
    fake.live = [working()];
    const pending = await requestAppUpdate();
    fake.apply.mockRejectedValue(new AppUpdateError('elevation'));
    answerAppUpdateRequest(pending.requestId, true, 'now');
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(fake.live[0].isWorking).toBe(true);
    expect(getAppUpdateStatus().request?.error).toBe(APP_UPDATE_FAILURE_MESSAGES.elevation);
  });

  it('refuses to interrupt a newly working agent after the Linux installation completes', async () => {
    fake.live = [working()];
    const pending = await requestAppUpdate();
    fake.apply.mockImplementationOnce(async (_data, _validate, beforeShutdown) => {
      fake.live.push(working('new-agent'));
      await (beforeShutdown as () => Promise<void>)();
    });
    answerAppUpdateRequest(pending.requestId, true, 'now');
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(getAppUpdateStatus().request?.state).toBe('failed');
  });

  it('serializes competing requests while agent names are read', async () => {
    let finish!: (name: { name: string }) => void;
    fake.live = [working()];
    fake.name.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const first = requestAppUpdate();
    await expect(requestAppUpdate()).rejects.toMatchObject({ code: 'update_request_active' });
    finish({ name: 'Builder' });
    await first;
    expect(listGrantRequests()).toHaveLength(1);
  });

  it('does not advertise a missing installer as ready or record an unsafe approval', async () => {
    fake.readyProblem = 'The downloaded installer is missing.';
    expect(getAppUpdateStatus()).toMatchObject({ state: 'available', reason: APP_UPDATE_FAILURE_MESSAGES.missing });
    await expect(requestAppUpdate()).rejects.toMatchObject({ code: 'update_not_ready', detail: APP_UPDATE_FAILURE_MESSAGES.missing });
    expect(listGrantRequests()).toEqual([]);
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('a generic desktop Allow cannot approve an update', async () => {
    const pending = await requestAppUpdate();
    expect(await answerGrantRequest(pending.requestId, true)).toMatchObject({ ok: false, error: expect.stringContaining('Choose Restart now') });
    expect(peekGrantRequest(pending.requestId)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('a generic older-phone Allow cannot approve, but an explicit phone choice uses the same approval once', async () => {
    const pending = await requestAgentUpdate();
    const command = { version: 1 as const, epoch: 'e', commandId: 'c', type: 'grant.answer' as const, requestId: pending.requestId, answer: 'allow_once' as const };
    const deps = { viewer: 'phone', assertAuthorized: vi.fn() };
    await expect(answerFromPhone(command, deps)).rejects.toMatchObject({ code: 'grant_answer_failed' });
    await answerFromPhone({ ...command, updateMode: 'when_idle' }, deps);
    expect(getAppUpdateStatus().request?.state).toBe('waiting_for_idle');
    expect(consumeCallApproval(callKey('dispatcher', 'request_app_update', { version: '1.1.0' }))).toBe(false);
    await expect(answerFromPhone({ ...command, updateMode: 'now' }, deps)).rejects.toMatchObject({ code: 'grant_request_not_found' });
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('cancels from the normal decline or the explicit cancel command, without installing', async () => {
    const pending = await requestAppUpdate();
    expect(await answerGrantRequest(pending.requestId, false)).toEqual({ ok: true });
    expect(getAppUpdateStatus().request?.state).toBe('cancelled');
    const next = await requestAppUpdate();
    answerAppUpdateRequest(next.requestId, true, 'when_idle');
    cancelAppUpdate(next.requestId);
    await vi.advanceTimersByTimeAsync(APP_UPDATE_IDLE_WAIT_MS + 1000);
    expect(getAppUpdateStatus().request?.state).toBe('cancelled');
    expect(fake.apply).not.toHaveBeenCalled();
    expect(() => cancelAppUpdate('missing')).toThrow('update_request_not_found');
  });

  it('returns the documented not-found refusal for the losing concurrent update answer', async () => {
    const pending = await requestAgentUpdate();
    const command = {
      version: 1 as const, epoch: 'e', commandId: 'c', type: 'grant.answer' as const,
      requestId: pending.requestId, answer: 'allow_once' as const, updateMode: 'when_idle' as const,
    };
    const deps = { viewer: 'phone', assertAuthorized: vi.fn() };
    const results = await Promise.allSettled([
      answerFromPhone(command, deps),
      answerFromPhone({ ...command, commandId: 'other' }, deps),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'grant_request_not_found', statusCode: 404 },
    });
    expect(getAppUpdateStatus().request?.state).toBe('waiting_for_idle');
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('does not consume an update approval if phone authorization is revoked while loading its answer', async () => {
    const pending = await requestAgentUpdate();
    const assertAuthorized = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('revoked'); });
    await expect(answerFromPhone({
      version: 1, epoch: 'e', commandId: 'c', type: 'grant.answer', requestId: pending.requestId, answer: 'allow_once', updateMode: 'now',
    }, { viewer: 'phone', assertAuthorized })).rejects.toThrow('revoked');
    expect(peekGrantRequest(pending.requestId)).not.toBeNull();
    expect(getAppUpdateStatus().request?.state).toBe('pending_approval');
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('never interrupts while waiting for idle and fails after 30 minutes', async () => {
    fake.live = [working()];
    const pending = await requestAppUpdate();
    answerAppUpdateRequest(pending.requestId, true, 'when_idle');
    await vi.advanceTimersByTimeAsync(APP_UPDATE_IDLE_WAIT_MS + 1000);
    expect(getAppUpdateStatus().request).toMatchObject({ state: 'failed', error: expect.stringContaining('30 minutes') });
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('restarts through the shared capture/shutdown path only after all agents are idle', async () => {
    fake.live = [working()];
    const pending = await requestAppUpdate();
    answerAppUpdateRequest(pending.requestId, true, 'when_idle');
    await vi.advanceTimersByTimeAsync(1250);
    expect(fake.apply).not.toHaveBeenCalled();
    fake.live = [];
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.apply).toHaveBeenCalledTimes(1);
    expect(fake.apply).toHaveBeenCalledWith({ agentNames: {} }, expect.any(Function), expect.any(Function));
  });

  it('restart now uses bounded interrupt then stop, and refuses cancellation once begun', async () => {
    fake.live = [working()];
    fake.resolve.mockImplementationOnce(async () => ({ status: 'timeout', isWorking: true }));
    const pending = await requestAppUpdate();
    answerAppUpdateRequest(pending.requestId, true, 'now');
    expect(() => cancelAppUpdate(pending.requestId)).toThrow('update_restart_started');
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.resolve.mock.calls).toEqual([['builder', 'interrupt'], ['builder', 'kill']]);
    expect(fake.apply).toHaveBeenCalledTimes(1);
  });

  it('when_idle does not wait on idle chat agents or an idle Dispatcher chat (#4703)', async () => {
    fake.live = [
      { ...working('idle-chat'), isWorking: false },
      { ...working('dispatcher-chat'), isWorking: false, dispatcherRole: 'chat' },
    ];
    const pending = await requestAppUpdate();
    expect(answerAppUpdateRequest(pending.requestId, true, 'when_idle')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(fake.apply).toHaveBeenCalledTimes(1);
  });

  it('when_idle waits while Dispatcher chat is working and proceeds once it becomes idle (#4703)', async () => {
    fake.live = [
      { ...working('idle-chat'), isWorking: false },
      { ...working('dispatcher-chat'), isWorking: true, dispatcherRole: 'chat' },
    ];
    const pending = await requestAppUpdate();
    expect(answerAppUpdateRequest(pending.requestId, true, 'when_idle')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(2250);
    expect(fake.apply).not.toHaveBeenCalled();
    fake.live = fake.live.map((agent) => ({ ...agent, isWorking: false }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.apply).toHaveBeenCalledTimes(1);
  });

  it('restart now interrupts working chat Dispatcher and terminal agents, skipping ones that finish or exit meanwhile (#4703)', async () => {
    const dispatcherChatReg: AgentRegistration = { runtime: 'chat', orchestrator: 'claude-code', projectPath: '/dispatcher/chat' };
    const idleLaterReg: AgentRegistration = { runtime: 'chat', orchestrator: 'claude-code', projectPath: '/project' };
    const exitedLaterReg: AgentRegistration = { runtime: 'pty', orchestrator: 'claude-code', projectPath: '/project' };
    fake.registrations.set('dispatcher-chat', dispatcherChatReg);
    fake.registrations.set('finishes-idle', idleLaterReg);
    fake.registrations.set('exits-cleanly', exitedLaterReg);
    fake.live = [
      { ...working('dispatcher-chat'), dispatcherRole: 'chat' },
      working('finishes-idle'),
      { ...working('exits-cleanly'), runtime: 'pty' },
    ];
    fake.resolve.mockImplementationOnce(async (agentId) => {
      // While dispatcher-chat is being interrupted, the other two naturally settle:
      // one becomes idle, and the other exits cleanly and untracks.
      expect(agentId).toBe('dispatcher-chat');
      fake.registrations.delete('exits-cleanly');
      fake.live = [
        { ...working('dispatcher-chat'), dispatcherRole: 'chat', isWorking: false },
        { ...working('finishes-idle'), isWorking: false },
      ];
      return { status: 'resolved', isWorking: false };
    });
    const pending = await requestAppUpdate();
    expect(answerAppUpdateRequest(pending.requestId, true, 'now')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.resolve.mock.calls).toEqual([['dispatcher-chat', 'interrupt']]);
    expect(fake.apply).toHaveBeenCalledTimes(1);
  });

  it('restart now skips kill fallback when an agent becomes idle or exits as interrupt returns non-resolved (#4703)', async () => {
    const reg: AgentRegistration = { runtime: 'chat', orchestrator: 'claude-code', projectPath: '/project' };
    fake.registrations.set('builder', reg);
    fake.live = [working('builder')];
    fake.resolve.mockImplementationOnce(async () => {
      fake.registrations.delete('builder');
      fake.live = [];
      return { status: 'error', isWorking: false, message: 'already ended' };
    });
    const pending = await requestAppUpdate();
    expect(answerAppUpdateRequest(pending.requestId, true, 'now')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.resolve.mock.calls).toEqual([['builder', 'interrupt']]);
    expect(fake.apply).toHaveBeenCalledTimes(1);
  });

  it('reports failure when the post-install shutdown cannot stop a reviewed agent', async () => {
    fake.live = [working()];
    fake.resolve.mockResolvedValue({ status: 'timeout', isWorking: true });
    const pending = await requestAppUpdate();
    answerAppUpdateRequest(pending.requestId, true, 'now');
    await vi.advanceTimersByTimeAsync(250);
    expect(getAppUpdateStatus().request?.state).toBe('failed');
    expect(fake.apply).toHaveBeenCalledOnce();
  });

  it('refuses newly working or replaced agents rather than silently extending the approval', async () => {
    fake.live = [working()];
    fake.registrations.set('builder', { runtime: 'chat', orchestrator: 'claude-code', projectPath: '/project' });
    const pending = await requestAppUpdate();
    fake.registrations.set('builder', { runtime: 'chat', orchestrator: 'claude-code', projectPath: '/project' });
    expect(answerAppUpdateRequest(pending.requestId, true, 'now').ok).toBe(false);
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('fails safely if a new agent starts between approval and restart', async () => {
    const pending = await requestAppUpdate();
    answerAppUpdateRequest(pending.requestId, true, 'now');
    fake.live = [working('new-agent')];
    await vi.advanceTimersByTimeAsync(250);
    expect(getAppUpdateStatus().request?.state).toBe('failed');
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('refuses same-version artifact replacement after human review', async () => {
    const pending = await requestAppUpdate();
    fake.installerIdentity = 'same-version-different-hash';
    expect(answerAppUpdateRequest(pending.requestId, true, 'now').ok).toBe(false);
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('binds approval and the idle wait to the reviewed update version', async () => {
    const pending = await requestAppUpdate();
    fake.status.availableVersion = '1.2.0';
    expect(answerAppUpdateRequest(pending.requestId, true, 'now').ok).toBe(false);
    expect(getAppUpdateStatus().request?.error).toContain('changed');
    fake.status.availableVersion = '1.1.0';
    const next = await requestAppUpdate();
    answerAppUpdateRequest(next.requestId, true, 'when_idle');
    fake.status.availableVersion = '1.2.0';
    await vi.advanceTimersByTimeAsync(250);
    expect(getAppUpdateStatus().request?.state).toBe('failed');
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps installer diagnostics local while publishing a fixed failure (typed: %s)', async (typed) => {
    const diagnostic = 'Failed /Users/private-update-user/Library/update.zip C:\\Users\\private-update-user\\update.zip https://updates.example.invalid/private-updater-token';
    const cause = new Error(diagnostic);
    fake.apply.mockRejectedValue(typed ? new AppUpdateError('prepare', { cause }) : cause);
    const events: unknown[] = [];
    const off = onAppUpdateChanged(() => events.push(getAppUpdateStatus()));
    const pending = await requestAppUpdate();
    answerAppUpdateRequest(pending.requestId, true, 'now');
    await vi.advanceTimersByTimeAsync(250);
    const snapshot = getAppUpdateStatus();
    expect(snapshot.request).toMatchObject({ state: 'failed', error: typed ? APP_UPDATE_FAILURE_MESSAGES.prepare : APP_UPDATE_FAILURE_MESSAGES.restart });
    expect(JSON.stringify({ snapshot, events })).not.toContain('private-update-user');
    expect(JSON.stringify({ snapshot, events })).not.toContain('private-updater-token');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).toContain('private-update-user');
    off();
  });

  it('never returns installer diagnostics in a phone approval refusal or grant row', async () => {
    const pending = await requestAgentUpdate();
    fake.readyProblem = '/Users/private-update-user/update.zip https://updates.example.invalid/private-updater-token';
    expect(JSON.stringify(listGrantRequests())).not.toContain('private-update-user');
    await expect(answerFromPhone({
      version: 1, epoch: 'e', commandId: 'c', type: 'grant.answer', requestId: pending.requestId, answer: 'allow_once', updateMode: 'now',
    }, { viewer: 'phone', assertAuthorized: vi.fn() })).rejects.toMatchObject({
      code: 'grant_answer_failed', detail: APP_UPDATE_FAILURE_MESSAGES.missing,
    });
    expect(getAppUpdateStatus()).toMatchObject({
      reason: APP_UPDATE_FAILURE_MESSAGES.missing,
      request: { state: 'failed', error: APP_UPDATE_FAILURE_MESSAGES.missing },
    });
  });

  it('expires pending approvals and never schedules a restart', async () => {
    await requestAppUpdate();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1);
    expect(getAppUpdateStatus().request).toMatchObject({ state: 'failed', error: expect.stringContaining('expired') });
    expect(fake.apply).not.toHaveBeenCalled();
  });

  it('reports updater state and progress, including unsupported builds and download failures', () => {
    const changed = vi.fn();
    const off = onAppUpdateChanged(changed);
    fake.status = { ...fake.status, state: 'idle', availableVersion: null, downloadProgress: 0 };
    expect(getAppUpdateStatus()).toMatchObject({ state: 'none', currentVersion: '1.0.0', availableVersion: null, request: null });
    fake.status = { ...fake.status, state: 'checking', availableVersion: '1.1.0' };
    expect(getAppUpdateStatus().state).toBe('available');
    fake.status.state = 'downloading';
    fake.status.downloadProgress = 42.5;
    expect(getAppUpdateStatus()).toMatchObject({ state: 'downloading', downloadProgress: 42.5 });
    for (const listener of fake.listeners) listener();
    expect(changed).toHaveBeenCalledTimes(1);
    fake.status.state = 'error';
    fake.status.error = 'Download failed';
    fake.status.errorCategory = 'download';
    expect(getAppUpdateStatus()).toMatchObject({ state: 'available', reason: 'The update could not be downloaded.' });
    fake.unsupported = 'This build cannot update itself.';
    expect(getAppUpdateStatus()).toMatchObject({ state: 'unsupported', reason: fake.unsupported });
    off();
    expect(fake.listeners.size).toBe(0);
  });

  it('isolates throwing onAppUpdateChanged listeners without failing callers or remaining listeners', async () => {
    const surviving = vi.fn();
    const offBroken = onAppUpdateChanged(() => { throw new Error('broken update listener'); });
    const offSurviving = onAppUpdateChanged(surviving);
    try {
      const pending = await requestAppUpdate();
      expect(pending.state).toBe('pending_approval');
      expect(surviving).toHaveBeenCalledTimes(1);
    } finally {
      offBroken();
      offSurviving();
    }
  });
});
