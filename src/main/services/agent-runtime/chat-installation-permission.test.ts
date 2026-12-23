import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { PendingChatRequestError, type ChatEvent } from '../../../shared/chat';
import { registerChatHandlers } from '../../ipc/chat-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from '../../ipc/__test-utils__/mock-host-event';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { agentRegistry } from '../agent-registry';
import * as queue from '../annex-permission-queue';
import { sleepAgent } from '../clubhouse-mcp/tools/agent-lifecycle';
import { installationDelivery, type InstallationLaunch } from '../mcp-installations/launch-plan';
import { executeChatCommand } from '../mobile-control';
import { appLog } from '../log-service';
import { approveByVoice, listVoiceApprovals, openVoiceApprovalCall } from '../voice-approval-gate';
import { ChatAgentRuntime, clearChatRuntimes, registerChatRuntime } from './index';
import { removeAllChatEventListeners } from './chat-event-bus';
import { FakeChatDriver } from './fake-chat-driver';
import { chatSessionFoldOf } from '../../../shared/chat/session-folds';

vi.mock('electron', async original => ({
  ...await original<typeof import('electron')>(),
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { fromWebContents: () => ({}), getAllWindows: () => [] },
}));
vi.mock('../agent-system', () => ({ isAgentRunning: () => true, isAgentStopping: () => false, getRunningAgentIds: vi.fn(), checkAvailability: vi.fn(), listSessions: vi.fn() }));
vi.mock('../helper-index', () => ({ listHelpersEverywhere: async () => [] }));
vi.mock('../experimental-settings', () => ({ getSettings: () => ({ voiceDispatcher: true, voiceSpokenApprovals: true }), isGraduatedFeatureOn: () => false }));
vi.mock('../app-event-sources', () => ({ knownAgent: () => ({ name: 'Fixture' }) }));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => 'chat', getDispatcherAgentId: () => 'controller', dispatcherDisplayName: () => 'Dispatcher',
  setDispatcherEnabled: vi.fn(), setDispatcherModels: vi.fn(), setDispatcherPersonality: vi.fn(),
}));
vi.mock('../../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn(), onWindowBroadcast: () => () => {} }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const history = vi.hoisted(() => [] as ChatEvent[]);
vi.mock('./chat-transcript', async original => ({
  ...await original<typeof import('./chat-transcript')>(),
  appendChatEvent: async (event: ChatEvent) => { history.push(event); },
  readChatTranscript: async () => [...history],
  readChatSessionFold: async () => chatSessionFoldOf(history),
}));

const agentId = 'durable_fixture', projectPath = '/test/project', requestId = 'fixture-request', optionId = 'yes';
const marker = 'synthetic-permission-content';
let runtime: ChatAgentRuntime;

async function pending(ordinary: boolean) {
  const driver = new FakeChatDriver();
  const installation = {
    agentId, ownsOutput: () => true, receipt: { session: 'fixture-session', launch: 'fixture', plan: { entries: [
      { installationId: 'fixture', agentIncarnation: 'instance', enabled: true, generation: 1 },
    ] } },
  } as unknown as InstallationLaunch;
  if (!ordinary) vi.spyOn(installationDelivery, 'require').mockImplementation((id, launch) => {
    if (agentId !== id || launch !== installation) throw new Error(marker);
  });
  queue.onInstallationPermission(() => ({ readable: () => false, deliver: () => {} }));
  agentRegistry.register(agentId, { projectPath, nonce: 'fixture', runtime: 'chat', orchestrator: 'claude-code' });
  runtime = new ChatAgentRuntime({
    agentId, provider: driver.provider, driverId: driver.id, cwd: projectPath, level: 'ask', idleTimeoutMs: 0,
    startSession: () => driver.start({ agentId, provider: driver.provider, cwd: projectPath, binaryPath: 'fixture', level: 'ask' }),
    permissionLaunch: ordinary ? { kind: 'ordinary', agentId } : { kind: 'installation', agentId, installation },
    ...(!ordinary && { installationOwnsOutput: installation.ownsOutput }),
  });
  registerChatRuntime(runtime);
  await runtime.start();
  driver.last.emit({ type: 'permission_request', data: {
    requestId, title: marker, toolName: 'Bash', rawInput: { command: marker },
    options: [{ optionId, kind: 'allow_once', label: 'Allow' }],
  } });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runtime.getPendingSnapshot().pendingPermissionIds).toEqual([ordinary ? requestId : '']);
  return driver.last;
}

afterEach(async () => {
  removeAllChatEventListeners();
  await runtime.stop();
  clearChatRuntimes();
  agentRegistry.untrack(agentId);
  queue.reset();
  history.length = 0;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('per-agent installation permission decisions (off)', () => {
  it('preserves non-actionable counts for lifecycle and frozen queue reads', async () => {
    const session = await pending(false);
    const freeze = runtime.freezeQueueForStop();
    try {
      const result = await sleepAgent({ callerId: 'caller', targetId: agentId, targetName: 'Fixture', force: false });
      expect(JSON.parse(result.content[0].text!)).toMatchObject({ status: 'refused', pendingApprovals: 1, pendingApprovalIds: [''] });
      const snapshot = freeze.snapshot();
      expect(snapshot.pendingPermissionIds).toEqual(['']);
      expect(JSON.stringify([result, snapshot])).not.toContain(requestId);
      const [placeholder] = snapshot.pendingPermissionIds;
      expect(queue.listPending().some((entry) => entry.requestId === placeholder)).toBe(false);
      expect(queue.installationPrompt(agentId, placeholder, 'viewer')).toBeUndefined();
      expect(queue.cancelPermission(placeholder, 'fixture', agentId)).toBe(false);
      await expect(runtime.respondPermission(placeholder, optionId)).rejects.toBeInstanceOf(PendingChatRequestError);
      expect(session.responses).toEqual([]);
    } finally { freeze.release(); }
  });

  it.each([false, true])('checks the host IPC handler with an ordinary admission of %s', async ordinary => {
    const session = await pending(ordinary);
    installTestHostEntryUrl();
    registerChatHandlers();
    const [, respond] = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === IPC.CHAT.RESPOND_PERMISSION)!;
    const result = respond(createMockHostEvent(), agentId, requestId, optionId);
    if (ordinary) await result;
    else await expect(result).rejects.toBeInstanceOf(PendingChatRequestError);
    expect(session.responses).toEqual(ordinary ? [{ requestId, optionId }] : []);
    if (!ordinary) expect(JSON.stringify([history, vi.mocked(appLog).mock.calls, vi.mocked(broadcastToAllWindows).mock.calls])).not.toContain(marker);
  });

  it.each([false, true])('checks mobile control with an ordinary admission of %s', async ordinary => {
    const session = await pending(ordinary);
    const result = executeChatCommand({
      version: 1, type: 'chat.permission', epoch: 'fixture', commandId: 'command', agentId,
      sessionId: runtime.getSessionId(), requestId, optionId,
    }, runtime, async () => true);
    if (ordinary) await result;
    else await expect(result).rejects.toThrow('pending_request_not_found');
    expect(session.responses).toEqual(ordinary ? [{ requestId, optionId }] : []);
  });

  it.each([false, true])('checks voice binding with an ordinary admission of %s', async ordinary => {
    const session = await pending(ordinary);
    const call = openVoiceApprovalCall('fixture');
    try {
      const items = listVoiceApprovals();
      expect(items).toHaveLength(ordinary ? 1 : 0);
      const binding = items[0] ?? { agentId, requestId, fingerprint: 'fixture' };
      const outcome = await approveByVoice(call, binding, { askedAt: 1, questionSpokenEndAt: 2 });
      expect(outcome).toBe(ordinary ? 'approved' : 'stale');
      if (!ordinary) {
        await expect(runtime.respondPermission(requestId, optionId, undefined, 'voice')).rejects.toBeInstanceOf(PendingChatRequestError);
        expect(JSON.stringify([history, vi.mocked(appLog).mock.calls])).not.toContain(marker);
      }
      expect(session.responses).toEqual(ordinary ? [{ requestId, optionId }] : []);
    } finally { call.close(); }
  });
});
