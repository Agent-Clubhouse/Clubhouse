import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { HandoffOfferStage } from '../../shared/handoff-stage-diagnostics';

const state = vi.hoisted(() => ({
  dir: '',
  machine: Array(16).fill('ab').join(':'),
  failAt: null as HandoffOfferStage | null,
  sourceLookups: 0,
}));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
vi.mock('./handoff-control-authority', () => ({
  assertHandoffControlAuthority: () => {
    if (state.failAt === 'start') throw new Error('start failed');
  },
  handoffControlPrecondition: () => undefined,
}));
vi.mock('./handoff-worker', async (original) => ({
  ...await original<typeof import('./handoff-worker')>(),
  HandoffWorker: class { async run() {} async flush() {} stop() {} },
}));
vi.mock('./handoff-preflight-host', () => ({
  callerHandoffSource: async () => {
    state.sourceLookups++;
    if (state.failAt === 'source' && state.sourceLookups === 1) throw new Error('source failed');
    if (state.failAt === 'verify' && state.sourceLookups >= 3) throw new Error('verify failed');
    return {
      project: { id: 'project', name: 'Project', path: state.dir },
      worktreeRoot: state.dir,
      bounds: { totalBytes: 1024 * 1024, perFileBytes: 512 * 1024, maxFiles: 100 },
      secretPolicy: { assertCurrent: () => {} },
    };
  },
}));
vi.mock('./handoff-preparations', () => ({
  assertPreparedHandoffSelection: () => {},
  bindPreparedHandoff: async () => {},
  selectPreparedHandoff: async () => {
    if (state.failAt === 'prepare') throw new Error('prepare failed');
    return { summary: { fileCount: 1, totalBytes: 12, sha256: 'a'.repeat(64) } };
  },
  settleHandoffPreparationBinding: () => {},
  pruneHandoffPreparations: async () => {},
  preparedSourceForRecord: async () => { throw new Error('unused'); },
}));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: state.machine }), getOrCreateIdentity: () => ({ fingerprint: state.machine }) }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ alias: 'this-computer', enableServer: true, networkEnabled: true, acceptHandoffs: true }), networkEnabled: () => true }));
vi.mock('./annex-peers', () => ({ listPeers: () => [], trustOf: () => 'paired' }));
vi.mock('./annex-client', () => ({ getSatellite: () => undefined, isMachineConnected: () => true, getControllerReadObservation: () => ({ ready: false, revision: 0 }), postToMachine: vi.fn(), onSatelliteConnected: () => () => {} }));
vi.mock('./annex-agent-calls', () => ({ isNetworkComputer: () => true, currentRemoteCaller: () => undefined }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => undefined, onAuthChange: () => () => {} } }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => ({ isRunning: () => false, sendMessage: vi.fn() }) }));
vi.mock('./agent-config', () => ({
  agentConfigGeneration: () => 0,
  onAgentConfigChanged: () => () => {},
  peekDurableConfigs: async () => [
    { id: 'sender', name: 'Sender', createdAt: '2026-12-01T00:00:00Z', worktreePath: state.dir },
    { id: 'receiver', name: 'Receiver', createdAt: '2026-12-01T00:00:00Z', worktreePath: state.dir },
  ],
  readDurableRegistrationLease: async () => ({ isCurrent: () => true, close: async () => {} }),
}));
vi.mock('./project-store', () => ({ onProjectsChanged: () => () => {}, peekProjects: async () => [{ id: 'project', name: 'Project', path: state.dir }] }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherState: () => ({ enabled: true, agentId: 'dispatcher', path: state.dir, config: { name: 'Dispatcher' } }),
  isDispatcherAgentId: (id: string) => id === 'dispatcher',
  onDispatcherChanged: () => () => {},
}));
vi.mock('./agent-grants-store', () => ({ getAgentGrantChanges: () => 0, getAgentGrantRevision: () => 0 }));
vi.mock('./agent-grants-service', () => ({
  effectiveAgentGrants: async () => [{ action: 'handoff.offer', target: { kind: 'any' }, mode: 'allow' }],
  effectiveAgentGrantsForInspection: async () => [{ action: 'handoff.offer', target: { kind: 'any' }, mode: 'allow' }],
}));
vi.mock('./pairing-bindings', async (original) => ({
  ...await original<typeof import('./pairing-bindings')>(),
  capturePairing: () => {},
  recordActive: () => true,
}));
vi.mock('./connection-grants-store', () => ({
  connectionAuthority: () => ({ link: true, disabledTools: [], enabledTools: [] }),
  listConnectionDirectionsForInspection: () => [],
  localConnectionWakeOn: () => true,
  onConnectionGrantsChanged: () => () => {},
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { onChange: () => () => {}, getAllBindings: () => [], getBindingsForAgent: () => [] } }));
vi.mock('./clubhouse-mcp/orchestration-gate', () => ({
  notifyToolGateChange: () => {},
  onOrchestrationGateChange: () => () => {},
  isOrchestrationEnabled: () => true,
  isCrossProjectEnabled: () => true,
  orchestrationControl: () => ({}),
}));
vi.mock('./clubhouse-mcp/grant-check', () => ({ callerGrants: () => [] }));
vi.mock('./clubhouse-mcp/tool-registry', () => ({ callTool: vi.fn(), setHandoffParticipantCheck: () => {} }));
vi.mock('./clubhouse-mcp/handoff-permissions', () => ({
  bindHandoffAgreementRecipient: () => true,
  handoffAgreementCallApproved: async () => state.failAt !== 'persist',
  handoffAgreementCallCurrent: () => state.failAt !== 'persist',
}));

import { offerCallerHandoff, stopHandoffs } from './handoff-host';

const input = {
  reference: 'receiver',
  task: { title: 'Continue task', brief: 'Goal and remaining checks.' },
  mode: 'worktree' as const,
};

beforeEach(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-offer-stage-'));
  state.failAt = null;
  state.sourceLookups = 0;
});

afterEach(async () => {
  await stopHandoffs();
  removeTestTempDirSync(state.dir);
});

describe('offerCallerHandoff onStage observer', () => {
  it('emits start, source, target, verify, prepare, persist in order on success', async () => {
    const stages: HandoffOfferStage[] = [];
    const record = await offerCallerHandoff('sender', input, (stage) => stages.push(stage));
    expect(record.state).toBe('offered');
    expect(stages).toEqual(['start', 'source', 'target', 'verify', 'prepare', 'persist']);
  });

  it.each([
    ['start', ['start']],
    ['source', ['start', 'source']],
    ['target', ['start', 'source', 'target']],
    ['verify', ['start', 'source', 'target', 'verify']],
    ['prepare', ['start', 'source', 'target', 'verify', 'prepare']],
    ['persist', ['start', 'source', 'target', 'verify', 'prepare', 'persist']],
  ] as const)('records %s as the last stage when that step fails', async (failing, expected) => {
    state.failAt = failing;
    const stages: HandoffOfferStage[] = [];
    const callInput = failing === 'target' ? { ...input, reference: 'missing-target' } : input;
    await expect(offerCallerHandoff('sender', callInput, (stage) => stages.push(stage))).rejects.toThrow();
    expect(stages).toEqual([...expected]);
  });
});
