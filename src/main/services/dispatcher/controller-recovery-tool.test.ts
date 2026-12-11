import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => undefined }));
vi.mock('../agent-system', () => ({ isAgentRunning: () => false }));
vi.mock('../annex-permission-queue', () => ({ listPendingForAgent: () => [] }));
vi.mock('./dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));
vi.mock('./dispatcher-requests', () => ({
  getRequests: () => [],
  waitingRequests: () => ({ ids: [], started: 0 }),
}));
const grantFx = vi.hoisted(() => ({
  changes: new Map<string, { changes: Array<{ action: string; target: unknown; mode: string }> }>(),
  revisions: new Map<string, number>(),
}));
vi.mock('../agent-grants-store', async () => {
  const { notifyToolGateChange } = await import('../clubhouse-mcp/orchestration-gate');
  return {
    getAgentGrantChanges: (agentId: string) => grantFx.changes.get(agentId),
    getAgentGrantRevision: (agentId: string) => String(grantFx.revisions.get(agentId) ?? 0),
    listAgentsWithGrantChanges: () => [...grantFx.changes.keys()],
    _setChangesForTest: (agentId: string, next: Array<{ action: string; target: unknown; mode: string }>) => {
      if (next.length === 0) grantFx.changes.delete(agentId);
      else grantFx.changes.set(agentId, { changes: next });
      grantFx.revisions.set(agentId, (grantFx.revisions.get(agentId) ?? 0) + 1);
      notifyToolGateChange(agentId);
    },
  };
});
vi.mock('../clubhouse-mcp/ask-first', () => ({
  askFirst: vi.fn(async () => ({ kind: 'asked' as const, text: 'Waiting for user approval.' })),
}));

import { agentRegistry } from '../agent-registry';
import { getDispatcherChatPath, getDispatcherPath } from './dispatcher-paths';
import {
  _resetDispatcherGateForTesting,
  setDispatcherAgent,
  setDispatcherChatAgent,
  setDispatcherIdLookup,
} from '../clubhouse-mcp/dispatcher-gate';
import {
  _resetMcpCallGateForTesting,
  setMcpCaller,
} from '../clubhouse-mcp/mcp-call-gate';
import {
  _resetForTesting as resetToolRegistry,
  callTool,
  getScopedToolList,
} from '../clubhouse-mcp/tool-registry';
import * as grantStore from '../agent-grants-store';
import { askFirst } from '../clubhouse-mcp/ask-first';
import {
  _resetControllerRecoveryForTesting,
  setControllerRecoveryIdLookup,
} from './controller-recovery-supervisor';
import {
  CONTROLLER_RECOVERY_TOOL_NAME,
  registerControllerRecoveryTool,
} from './controller-recovery-tool';

const CTRL_ID = 'ctrl_agent';
const CHAT_ID = 'chat_agent';
const OTHER_ID = 'ordinary_agent';
const HELPER_ID = 'helper_agent';
const SCRIBE_ID = 'scribe_agent';

const setGrantChanges = (grantStore as unknown as {
  _setChangesForTest: (id: string, changes: Array<{ action: string; target: unknown; mode: string }>) => void;
})._setChangesForTest;

function registerTestAgent(id: string, projectPath: string): void {
  agentRegistry.register(id, { projectPath, runtime: 'chat', orchestrator: 'claude-code' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(askFirst).mockResolvedValue({ kind: 'asked', text: 'Waiting for user approval.' });
  resetToolRegistry();
  _resetDispatcherGateForTesting();
  _resetMcpCallGateForTesting();
  _resetControllerRecoveryForTesting();
  agentRegistry.untrack(CTRL_ID);
  agentRegistry.untrack(CHAT_ID);
  agentRegistry.untrack(OTHER_ID);
  agentRegistry.untrack(HELPER_ID);
  agentRegistry.untrack(SCRIBE_ID);
  setGrantChanges(CTRL_ID, []);

  setDispatcherIdLookup((id) => id === CTRL_ID);
  setControllerRecoveryIdLookup(() => CTRL_ID);

  registerTestAgent(CTRL_ID, getDispatcherPath());
  setDispatcherAgent(CTRL_ID, true);
  setMcpCaller(CTRL_ID, getDispatcherPath(), {});

  registerTestAgent(CHAT_ID, getDispatcherChatPath());
  setDispatcherChatAgent(CHAT_ID, true);
  setMcpCaller(CHAT_ID, getDispatcherChatPath(), {});

  registerTestAgent(OTHER_ID, '/proj/a');
  setMcpCaller(OTHER_ID, '/proj/a', {});

  registerTestAgent(HELPER_ID, '/proj/a');
  setMcpCaller(HELPER_ID, '/proj/a', { parentAgentId: OTHER_ID });

  registerTestAgent(SCRIBE_ID, '/proj/a');
  setMcpCaller(SCRIBE_ID, '/proj/a', { parentAgentId: CTRL_ID, scribe: true });
});

afterEach(() => {
  _resetControllerRecoveryForTesting();
  _resetDispatcherGateForTesting();
  _resetMcpCallGateForTesting();
  resetToolRegistry();
  setDispatcherIdLookup(null);
  setControllerRecoveryIdLookup(null);
  agentRegistry.untrack(CTRL_ID);
  agentRegistry.untrack(CHAT_ID);
  agentRegistry.untrack(OTHER_ID);
  agentRegistry.untrack(HELPER_ID);
  agentRegistry.untrack(SCRIBE_ID);
});

describe('hidden own-controller recovery tool under real permission and group gates (#5187)', () => {
  it('lists and allows only the running hidden controller with existing grants (no grant expansion)', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    registerControllerRecoveryTool({
      controllerAgentId: () => CTRL_ID,
      isRunning: () => false,
      hasExistingPreservedQueue: async () => false,
      executeRecovery,
    });

    const listNames = (id: string) => getScopedToolList(id).map((t) => t.name);
    expect(listNames(CTRL_ID)).toContain(CONTROLLER_RECOVERY_TOOL_NAME);
    expect(listNames(CHAT_ID)).not.toContain(CONTROLLER_RECOVERY_TOOL_NAME);
    expect(listNames(OTHER_ID)).not.toContain(CONTROLLER_RECOVERY_TOOL_NAME);
    expect(listNames(HELPER_ID)).not.toContain(CONTROLLER_RECOVERY_TOOL_NAME);
    expect(listNames(SCRIBE_ID)).not.toContain(CONTROLLER_RECOVERY_TOOL_NAME);

    // Non-controller callers are refused by the real tool-registry group gate even on direct callTool.
    for (const caller of [CHAT_ID, OTHER_ID, HELPER_ID, SCRIBE_ID]) {
      const denied = await callTool(caller, CONTROLLER_RECOVERY_TOOL_NAME, {});
      expect(denied.isError).toBe(true);
    }
    expect(executeRecovery).not.toHaveBeenCalled();

    // Hidden controller succeeds via existing agent.restart grant.
    const ok = await callTool(CTRL_ID, CONTROLLER_RECOVERY_TOOL_NAME, {
      idempotency_key: 'ctrl-self-1',
      reason: 'stalled',
    });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(ok.content[0].text)).toMatchObject({ outcome: 'recovered', phase: 'idle' });
    expect(executeRecovery).toHaveBeenCalledTimes(1);
  });

  it('honors user agent.restart grant overrides (off refuses, ask triggers Ask first) through real grant-check', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    registerControllerRecoveryTool({
      controllerAgentId: () => CTRL_ID,
      isRunning: () => false,
      hasExistingPreservedQueue: async () => false,
      executeRecovery,
    });

    setGrantChanges(CTRL_ID, [{ action: 'agent.restart', target: { kind: 'any' }, mode: 'off' }]);
    const offRes = await callTool(CTRL_ID, CONTROLLER_RECOVERY_TOOL_NAME, {});
    expect(offRes.isError).toBe(true);
    expect(executeRecovery).not.toHaveBeenCalled();

    setGrantChanges(CTRL_ID, [{ action: 'agent.restart', target: { kind: 'any' }, mode: 'ask' }]);
    const askRes = await callTool(CTRL_ID, CONTROLLER_RECOVERY_TOOL_NAME, {});
    expect(askRes.isError).toBe(true);
    expect(askFirst).toHaveBeenCalledTimes(1);
    expect(askRes.content[0].text).toContain('Waiting for user approval');
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('strictly refuses arbitrary targets, PIDs, process/shell controls, force flags, and malformed keys', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    registerControllerRecoveryTool({
      controllerAgentId: () => CTRL_ID,
      isRunning: () => false,
      hasExistingPreservedQueue: async () => false,
      executeRecovery,
    });

    const forbiddenPayloads: Array<Record<string, unknown>> = [
      { target: OTHER_ID },
      { agent_id: OTHER_ID },
      { pid: 12345 },
      { command: 'kill -9 1' },
      { shell: '/bin/sh' },
      { force: true },
      { idempotency_key: '' },
      { idempotency_key: 'bad\nkey' },
      { reason: 'arbitrary_reason' },
    ];

    for (const args of forbiddenPayloads) {
      const res = await callTool(CTRL_ID, CONTROLLER_RECOVERY_TOOL_NAME, args);
      expect(res.isError).toBe(true);
    }
    expect(executeRecovery).not.toHaveBeenCalled();
  });
});
