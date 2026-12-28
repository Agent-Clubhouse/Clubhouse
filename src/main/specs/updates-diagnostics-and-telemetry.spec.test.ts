import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixtures from '../../../specs/fixtures/updates-diagnostics-and-telemetry.json';
import { AppUpdateError, type AppUpdateMode } from '../../shared/app-update';
import type { LiveAgentInfo, UpdateStatus } from '../../shared/types';
import { rollupUsage } from '../../shared/usage-rollup.mjs';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';

const host = vi.hoisted(() => ({
  status: {} as UpdateStatus,
  runningVersion: '1.0.0',
  live: [] as LiveAgentInfo[],
  check: vi.fn(),
  apply: vi.fn(),
  resolveAgent: vi.fn(),
}));

vi.mock('electron', () => ({ app: { getVersion: () => host.runningVersion } }));
vi.mock('../services/auto-update-service', () => ({
  checkForUpdates: host.check,
  getStatus: () => host.status,
  getSelfUpdateUnsupportedReason: () => null,
  getReadyUpdateProblem: () => null,
  preflightUpdate: async () => {},
  getReadyUpdateIdentity: () => 'reviewed-installer',
  getUpdateInstallNotice: () => null,
  isNewerVersion: (candidate: string, running: string) => candidate !== running,
}));
vi.mock('../services/dispatcher/dispatcher-service', () => ({
  getDispatcherPath: () => '/dispatcher',
  getDispatcherState: () => ({ enabled: false }),
}));
vi.mock('../services/agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('../services/agent-config', () => ({
  getDurableConfig: async (_project: string, name: string) => ({ name }),
}));
vi.mock('../services/restart-session-service', () => ({ getLiveAgentsForUpdate: () => host.live }));
vi.mock('../services/update-restart-service', () => ({
  applyUpdateRestart: host.apply,
  resolveAgentForUpdate: host.resolveAgent,
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));

import {
  _resetAppUpdateForTesting, answerAppUpdateRequest, cancelAppUpdate, checkAppUpdate, getAppUpdateStatus, requestAppUpdate,
} from '../services/app-update-request';
import { _resetGrantRequestsForTesting, listGrantRequests, peekGrantRequest } from '../services/grant-requests';
import { parseTelemetryHello, telemetryHelloAck } from '../telemetry/annex-handshake';
import { isTelemetryConfigured } from '../telemetry/bootstrap';
import { createDiagRedactor } from '../telemetry/diag-redaction';
import { migrateTelemetrySettings } from '../telemetry/settings';

function workingAgent(name: string): LiveAgentInfo {
  return {
    agentId: name, projectPath: '/spec-project', orchestrator: 'claude-code', runtime: 'chat',
    isWorking: true, lastActivity: null, resumeStrategy: 'auto',
  };
}

describe('App updates and approvals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    host.runningVersion = '1.0.0';
    host.status = { state: 'ready', availableVersion: '1.1.0', downloadProgress: 100, error: null } as UpdateStatus;
    host.live = [];
  });

  afterEach(() => {
    _resetAppUpdateForTesting();
    _resetGrantRequestsForTesting();
    vi.useRealTimers();
  });

  it.each(fixtures.downloadProgress)('$scenario', async ({ inputs, expected }) => {
    host.runningVersion = inputs.currentVersion;
    host.status = { ...host.status, state: 'idle', availableVersion: null, downloadProgress: 0 };
    let finishCheck!: () => void;
    host.check.mockImplementationOnce(() => new Promise<void>((resolve) => { finishCheck = resolve; }));
    const check = checkAppUpdate();

    host.status = { ...host.status, state: 'downloading', availableVersion: inputs.availableVersion, downloadProgress: inputs.percent };
    expect(getAppUpdateStatus()).toEqual(expected);
    host.status = { ...host.status, state: 'ready', downloadProgress: 100 };
    finishCheck();
    await expect(check).resolves.toMatchObject({
      state: 'ready', availableVersion: inputs.availableVersion, currentVersion: inputs.currentVersion, request: null,
    });
    expect(listGrantRequests()).toEqual([]);
    expect(host.apply).not.toHaveBeenCalled();
  });

  it.each(fixtures.restartApprovals)('$scenario', async ({ inputs, expected }) => {
    host.live = inputs.reviewedAgents.map(workingAgent);
    const pending = await requestAppUpdate();
    expect(peekGrantRequest(pending.requestId)?.update).toEqual({
      version: host.status.availableVersion,
      workingAgents: inputs.reviewedAgents.map((name) => ({ agentId: name, name })),
    });
    await expect(requestAppUpdate()).rejects.toMatchObject({ code: 'update_request_active' });

    if (inputs.additionalAgent) host.live.push(workingAgent(inputs.additionalAgent));
    const answer = answerAppUpdateRequest(pending.requestId, true, (inputs.mode ?? undefined) as AppUpdateMode | undefined);
    expect(answer.ok).toBe(expected.approved);
    expect(getAppUpdateStatus().request?.state).toBe(expected.stateAfterAnswer);
    if (inputs.cancel) {
      await vi.advanceTimersByTimeAsync(250);
      expect(getAppUpdateStatus().request?.state).toBe('waiting_for_idle');
      cancelAppUpdate(pending.requestId);
      expect(peekGrantRequest(pending.requestId)).toBeNull();
    }
    expect(getAppUpdateStatus().request?.state).toBe(expected.finalState);
    expect(host.resolveAgent).not.toHaveBeenCalled();
    expect(host.apply).not.toHaveBeenCalled();
  });
  it.each(fixtures.installerDecision)('$scenario', async ({ inputs, expected }) => {
    let declineInstaller!: (reason: Error) => void;
    host.apply.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { declineInstaller = reject; }));
    const pending = await requestAppUpdate();
    expect(answerAppUpdateRequest(pending.requestId, true, 'now')).toEqual({ ok: true });
    expect(getAppUpdateStatus().request?.state).toBe('restarting');

    await vi.advanceTimersByTimeAsync(250);
    expect(host.apply).toHaveBeenCalledTimes(1);
    expect(getAppUpdateStatus().request?.state).toBe('restarting');
    declineInstaller(new AppUpdateError('elevation', { cause: new Error(inputs.localFailure) }));
    await vi.runAllTimersAsync();
    expect(getAppUpdateStatus().request).toMatchObject(expected);
    expect(JSON.stringify(getAppUpdateStatus())).not.toContain(inputs.localFailure);
    expect(host.apply).toHaveBeenCalledTimes(1);
  });
});

it.each(fixtures.usage)('$scenario', ({ inputs, expected }) => {
  const ts = inputs.day + 'T12:00:00Z';
  const records = inputs.turns.map((turn) => ({
    ts, ns: 'core:usage', msg: 'Usage turn',
    meta: { recordId: turn.id, role: 'helper', output: turn.output },
  }));
  const session = inputs.sessionOutput === null ? [] : [
    { ts, ns: 'core:usage', msg: 'Usage session total', meta: { role: 'helper', output: inputs.sessionOutput } },
  ];
  const result = rollupUsage([...records, ...session], { since: inputs.day, until: inputs.day, groupBy: ['role'] });
  const { turns, output, reasoning, missing } = result.totals;
  expect({ turns, output, reasoning, missingOutput: missing.output ?? 0 }).toEqual(expected);
  expect(result.noLines).toBe(expected.turns === 0);
  if (expected.turns > 0) expect(result.rows).toEqual([expect.objectContaining({ role: 'helper', turns, output })]);
});

it.each(fixtures.diagnostics)('$scenario', ({ inputs, expected }) => {
  const redacted = createDiagRedactor().meta({
    operation: inputs.operation, durationMs: inputs.durationMs, transcript: inputs.conversation, apiKey: inputs.credential,
  });
  expect(redacted).toMatchObject(expected);
  expect(JSON.stringify(redacted)).not.toContain(inputs.conversation);
  expect(JSON.stringify(redacted)).not.toContain(inputs.credential);
});

it.each(fixtures.telemetryExport)('$scenario (consent: $inputs.consented)', ({ inputs, expected }) => {
  const settings = migrateTelemetrySettings(inputs.destinationEnabled ? {
    consentVersion: inputs.consented ? TELEMETRY_CONSENT_VERSION : 0,
    destinations: [{ kind: 'otlp', enabled: true, confirmedHost: 'collector.example.com', otlp: { endpoint: 'https://collector.example.com' } }],
    ...(inputs.paused && { exportSuspended: 'flag_unreadable' }),
  } : {}, false);
  expect(isTelemetryConfigured(settings)).toBe(expected.configured);
});

it.each(fixtures.connectionTracing)('$scenario', ({ inputs, expected }) => {
  const peer = parseTelemetryHello(inputs);
  expect(peer).toBeDefined();
  expect(telemetryHelloAck(peer!)).toMatchObject(expected);
  expect(isTelemetryConfigured(migrateTelemetrySettings({}, false))).toBe(false);
});
