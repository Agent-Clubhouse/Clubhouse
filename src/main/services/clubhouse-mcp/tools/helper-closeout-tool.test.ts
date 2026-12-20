import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../mcp-call-gate', async (original) => ({
  ...await original<typeof import('../mcp-call-gate')>(),
  mcpCallAccess: () => 'open',
}));

const mocks = vi.hoisted(() => ({
  registryGet: vi.fn(),
  getDurableConfig: vi.fn(),
  listHelpersEverywhere: vi.fn(),
  peekDurableConfigsChecked: vi.fn(),
  deleteUnregister: vi.fn(),
  projectKey: vi.fn(),
  projectList: vi.fn(),
  remoteCaller: undefined as { agentId: string; machineId: string } | undefined,
  askOrigin: undefined as { name: string; machineName: string } | undefined,
}));

vi.mock('../../annex-agent-calls', async (original) => ({
  ...await original<typeof import('../../annex-agent-calls')>(),
  currentRemoteCaller: () => mocks.remoteCaller as ReturnType<typeof import('../../annex-agent-calls').currentRemoteCaller>,
}));

vi.mock('../ask-origin', async (original) => ({
  ...await original<typeof import('../ask-origin')>(),
  remoteAskOrigin: () => mocks.askOrigin,
}));

vi.mock('../../agent-registry', () => ({
  agentRegistry: { get: mocks.registryGet },
}));

vi.mock('../../agent-config', () => ({
  getDurableConfig: mocks.getDurableConfig,
  peekDurableConfigsChecked: mocks.peekDurableConfigsChecked,
  deleteUnregister: mocks.deleteUnregister,
  projectKey: mocks.projectKey,
}));

vi.mock('../../helper-index', () => ({
  listHelpersEverywhere: mocks.listHelpersEverywhere,
}));

vi.mock('../../project-store', () => ({
  list: mocks.projectList,
}));

vi.mock('../../log-service', () => ({ appLog: vi.fn() }));

import type { HelperDecisionRecord } from '../../../../shared/telemetry/helper-usage-contract';
import type { DurableAgentConfig } from '../../../../shared/types';
import { HelperEvalsStore, _setHelperEvalsStoreForTesting } from '../../helper-evals-store';
import { removeDisposedHelpersOf } from '../../disposed-helper-cleanup';
import {
  callTool,
  getScopedToolList,
  listToolGrants,
  _resetForTesting,
} from '../tool-registry';
import { setMcpCaller, setMcpCallerScribe, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import { setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { registerHelperCloseoutTool } from './helper-closeout-tool';

const NOW = Date.UTC(2026, 11, 20);

function makeDecision(): HelperDecisionRecord {
  return {
    decisionId: 'dec-closeout-1',
    decidedAtMs: NOW,
    policyVersion: 9,
    mode: 'auto',
    outcome: 'chosen',
    taskProfile: 'implementation',
    requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
    resolved: { provider: 'codex-cli', model: 'gpt-5.4', effort: 'high', difficulty: 'medium' },
    mappingRevision: 'map-3',
    settings: { autoEnabled: true, enabledProviders: 2 },
    candidates: [{ provider: 'codex-cli', eligible: true, chosen: true, load: { live: 0, reserved: 0 } }],
  };
}

function hasDefaultKeyword(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasDefaultKeyword);
  const record = node as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, 'default')) return true;
  return Object.values(record).some(hasDefaultKeyword);
}

describe('write_helper_closeout MCP tool (#5937 Phase 2)', () => {
  let baseDir: string;
  let store: HelperEvalsStore;

  const parentConfig: DurableAgentConfig = {
    id: 'orch-1',
    name: 'Orchestrator One',
    color: 'blue',
    createdAt: '2026-12-20T00:00:00.000Z',
    orchestrator: 'claude-code',
  };
  const otherOrchConfig: DurableAgentConfig = {
    id: 'orch-2',
    name: 'Orchestrator Two',
    color: 'green',
    createdAt: '2026-12-20T00:00:00.000Z',
    orchestrator: 'claude-code',
  };
  const helperConfig: DurableAgentConfig = {
    id: 'helper-1',
    name: 'Helper One',
    color: 'amber',
    createdAt: '2026-12-20T00:00:00.000Z',
    orchestrator: 'codex-cli',
    parentAgentId: 'orch-1',
  };
  const siblingHelperConfig: DurableAgentConfig = {
    id: 'helper-2',
    name: 'Helper Two',
    color: 'purple',
    createdAt: '2026-12-20T00:00:00.000Z',
    orchestrator: 'codex-cli',
    parentAgentId: 'orch-1',
  };
  const disposedHelperConfig: DurableAgentConfig = {
    id: 'helper-disposed',
    name: 'Helper Disposed',
    color: 'gray',
    createdAt: '2026-12-20T00:00:00.000Z',
    orchestrator: 'codex-cli',
    parentAgentId: 'orch-1',
    disposedAt: '2026-12-20T01:00:00.000Z',
  };

  const configs: Record<string, DurableAgentConfig> = {
    'orch-1': parentConfig,
    'orch-2': otherOrchConfig,
    'helper-1': helperConfig,
    'helper-2': siblingHelperConfig,
    'helper-disposed': disposedHelperConfig,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.remoteCaller = undefined;
    mocks.askOrigin = undefined;
    _resetForTesting();
    _resetMcpCallGateForTesting();
    _resetDispatcherGateForTesting();
    _resetOrchestrationGateForTesting();
    registerHelperCloseoutTool();

    baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'helper-closeout-tool-test-'));
    store = new HelperEvalsStore({ baseDir, now: () => NOW });
    _setHelperEvalsStoreForTesting(store);

    await store.start({
      helperId: 'helper-1',
      parentAgentId: 'orch-1',
      projectId: 'proj-1',
      crossProject: false,
      task: 'Implement closeout workflow',
      decision: makeDecision(),
    });

    for (const id of Object.keys(configs)) {
      setMcpCaller(id, '/proj', { parentAgentId: configs[id].parentAgentId });
    }
    setOrchestrationEnabled('orch-1', true);
    setOrchestrationEnabled('orch-2', true);

    mocks.registryGet.mockImplementation((id: string) =>
      configs[id] ? { projectPath: '/proj', orchestrator: configs[id].orchestrator, runtime: 'chat' } : undefined,
    );
    mocks.getDurableConfig.mockImplementation(async (_proj: string, id: string) => configs[id] ?? null);
    mocks.listHelpersEverywhere.mockImplementation(async (_proj: string, callerId: string) => {
      if (callerId === 'orch-1') {
        return [
          { config: helperConfig, projectPath: '/proj' },
          { config: siblingHelperConfig, projectPath: '/proj' },
          { config: disposedHelperConfig, projectPath: '/proj' },
        ];
      }
      return [];
    });
  });

  afterEach(async () => {
    await store.flush();
    _setHelperEvalsStoreForTesting();
    await fsp.rm(baseDir, { recursive: true, force: true });
  });

  it('registers with agent.read on agent_arg grant, INTERNAL_WRITE annotations, and zero "default" schema keywords', () => {
    const entry = listToolGrants().find((t) => t.name === 'write_helper_closeout');
    expect(entry).toMatchObject({
      kind: 'global',
      name: 'write_helper_closeout',
      group: 'agentDelivery',
      grant: { actions: ['agent.read'], target: 'agent_arg' },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    });

    const helperTools = getScopedToolList('helper-1');
    const closeoutTool = helperTools.find((t) => t.name === 'write_helper_closeout');
    expect(closeoutTool).toBeDefined();
    expect(hasDefaultKeyword(closeoutTool?.inputSchema)).toBe(false);

    // Scribe helpers and Dispatcher chat must not see write_helper_closeout.
    setMcpCaller('scribe-1', '/proj', {});
    setMcpCallerScribe('scribe-1', true);
    expect(getScopedToolList('scribe-1').map((t) => t.name)).not.toContain('write_helper_closeout');

    setMcpCaller('disp-chat', '/proj', {});
    setDispatcherChatAgent('disp-chat');
    expect(getScopedToolList('disp-chat').map((t) => t.name)).not.toContain('write_helper_closeout');
  });

  it('allows a helper to write its own sanitized closeout without passing helper', async () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz1234567890';
    const res = await callTool('helper-1', 'write_helper_closeout', {
      summary: `Shipped feature; scrubbed ${secret} and /Users/alice/private/file.ts`,
      artifacts: [{ kind: 'pr', ref: 'https://github.com/org/repo/pull/5937' }],
      learnings: ['Keep closeouts outside git worktrees'],
      gotchas: ['Watch Windows UNC paths like \\\\fileserver\\share\\doc.txt'],
      reviewFeedback: { rounds: 1, notes: ['LGTM after nit fix'] },
    });

    expect(res.isError).not.toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({
      status: 'written',
      helperId: 'helper-1',
      file: `${body.evalId}.md`,
      artifactCount: 1,
      reviewRounds: 1,
    });
    expect(body.redactionCount).toBeGreaterThan(0);

    const md = await store.readCloseout(body.evalId);
    expect(md).toContain('https://github.com/org/repo/pull/5937');
    expect(md).not.toContain(secret);
    expect(md).not.toContain('/Users/alice');
    expect(md).not.toContain('fileserver');
  });

  it('allows a direct parent to write a closeout for its own direct helper', async () => {
    const res = await callTool('orch-1', 'write_helper_closeout', {
      helper: 'Helper One',
      summary: 'Parent recorded closeout before disposal.',
    });
    expect(res.isError).not.toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body.helperId).toBe('helper-1');
  });

  it('strictly rejects unrelated orchestrators, sibling helpers, non-helpers omitting helper, disposed helpers, and remote callers', async () => {
    // Unrelated orchestrator targeting orch-1's helper
    const unrelated = await callTool('orch-2', 'write_helper_closeout', {
      helper: 'helper-1',
      summary: 'Unauthorized parent attempt',
    });
    expect(unrelated.isError).toBe(true);

    // Sibling helper targeting helper-1
    const sibling = await callTool('helper-2', 'write_helper_closeout', {
      helper: 'helper-1',
      summary: 'Unauthorized sibling attempt',
    });
    expect(sibling.isError).toBe(true);

    // Non-helper orchestrator omitting helper
    const nonHelperSelf = await callTool('orch-1', 'write_helper_closeout', {
      summary: 'Orchestrator is not a helper',
    });
    expect(nonHelperSelf.isError).toBe(true);

    // Disposed helper
    const disposed = await callTool('orch-1', 'write_helper_closeout', {
      helper: 'helper-disposed',
      summary: 'Already disposed',
    });
    expect(disposed.isError).toBe(true);

    // Remote caller
    mocks.remoteCaller = { agentId: 'remote-agent', machineId: 'peer-1' };
    const remote = await callTool('helper-1', 'write_helper_closeout', {
      summary: 'Remote attempt',
    });
    expect(remote.isError).toBe(true);
    mocks.remoteCaller = undefined;

    // Unknown arguments rejected
    const extraArg = await callTool('helper-1', 'write_helper_closeout', {
      summary: 'Valid summary',
      filePath: '/tmp/escape.md',
    });
    expect(extraArg.isError).toBe(true);
  });

  it('survives disposed-helper-cleanup.ts when the parent orchestrator is deleted', async () => {
    const writeRes = await callTool('helper-1', 'write_helper_closeout', {
      summary: 'Completed and ready for cleanup survival check.',
      artifacts: [{ kind: 'commit', ref: 'abcdef1234567' }],
    });
    expect(writeRes.isError).not.toBe(true);
    const { evalId } = JSON.parse(writeRes.content[0].text);

    await store.handoff('helper-1', { how: 'pushed', at: new Date(NOW).toISOString(), note: 'Pushed commit abcdef1234567' });
    await store.dispose('helper-1', false, { dirty: 0, unpushed: 0, unmerged: 0 });

    // Simulate orchestrator deletion + disposed-helper-cleanup removing the disposed helper row from agents.json
    const disposedRow: DurableAgentConfig = { ...helperConfig, disposedAt: new Date(NOW).toISOString() };
    mocks.projectList.mockResolvedValue([{ id: 'proj-1', name: 'Test', path: '/proj' }]);
    mocks.projectKey.mockResolvedValue('/proj');
    mocks.peekDurableConfigsChecked.mockResolvedValue({
      readable: true,
      agents: [disposedRow], // orch-1 is already deleted
    });
    mocks.deleteUnregister.mockResolvedValue({ ok: true });

    const removed = await removeDisposedHelpersOf('/proj', 'orch-1');
    expect(removed).toBe(1);
    expect(mocks.deleteUnregister).toHaveBeenCalledWith('/proj', 'helper-1');

    // Both the eval record and the closeout Markdown survive in <baseDir>/helper-evals/
    const reopened = new HelperEvalsStore({ baseDir, now: () => NOW });
    const survivedRecord = await reopened.read('helper-1');
    expect(survivedRecord?.evalId).toBe(evalId);
    expect(survivedRecord?.outcome.closeout?.present).toBe(true);
    expect(await reopened.readCloseout(evalId)).toContain('Completed and ready for cleanup survival check.');
  });
});
