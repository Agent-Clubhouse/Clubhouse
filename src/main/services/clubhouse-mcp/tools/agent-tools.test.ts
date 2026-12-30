import { ChatAgentRuntime } from '../../agent-runtime/chat-runtime';
import { FakeChatDriver } from '../../agent-runtime/fake-chat-driver';
import * as causalWork from '../../dispatcher-federation-local-work';
import * as causalContext from '../../dispatcher-federation-context';
import type { FederatedRequest } from '../../../../shared/dispatcher-federation-requests';
import * as path from 'path';
import * as os from 'os';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));

const mockIsStopping = vi.hoisted(() => vi.fn((_id?: unknown) => false));
vi.mock('electron', () => ({
  app: { getPath: () => path.join(os.tmpdir(), 'clubhouse-test') },
  BrowserWindow: { getAllWindows: () => [] },
}));

const mockMkdir = vi.fn().mockResolvedValue(undefined);
const mockMkdtemp = vi.fn(async (prefix: string) => `${prefix}test-isolated`);
const mockRmdir = vi.fn().mockResolvedValue(undefined);
const mockWriteFile = vi.fn().mockResolvedValue(undefined);
const mockUnlink = vi.fn().mockResolvedValue(undefined);
vi.mock('fs/promises', () => ({
  readdir: async () => [],
  lstat: async (_path: unknown, options?: { bigint?: boolean }) => ({ dev: options?.bigint ? 1n : 1, ino: options?.bigint ? 1n : 1, isDirectory: () => true, isSymbolicLink: () => false }),
  mkdir: (...args: unknown[]) => mockMkdir(...args),
  mkdtemp: (...args: [string]) => mockMkdtemp(...args),
  rmdir: (...args: unknown[]) => mockRmdir(...args),
  writeFile: (...args: unknown[]) => mockWriteFile(...args),
  unlink: (...args: unknown[]) => mockUnlink(...args),
}));

const mockAgentRegistryGet = vi.fn();
vi.mock('../../agent-registry', () => ({
  agentRegistry: {
    get: (id: string) => mockAgentRegistryGet(id),
    markConversationStart: vi.fn(),
  },
  getAgentNonce: vi.fn(),
}));

const mockPtyWrite = vi.fn();
const mockPtyGetBuffer = vi.fn();
const mockPtyRunning = vi.hoisted(() => vi.fn((_id?: unknown) => true));
vi.mock('../../pty-manager', () => ({
  isRunning: (id: string) => mockPtyRunning(id),
  write: (...args: unknown[]) => mockPtyWrite(...args),
  getBuffer: (id: string) => mockPtyGetBuffer(id),
  isStopping: (...args: unknown[]) => mockIsStopping(...args),
}));

vi.mock('../../log-service', () => ({
  appLog: vi.fn(),
}));

const mockGetProvider = vi.fn();
vi.mock('../../../orchestrators', () => ({
  getProvider: (id: string) => mockGetProvider(id),
}));

vi.mock('../../dispatcher/dispatcher-settings', () => ({
  isDispatcherEnabled: () => true,
}));

const lifecycle = vi.hoisted(() => ({
  agentInputReadiness: vi.fn((): 'sleeping' | 'starting' | 'stopping' | 'running' => 'running'),
  sleepAgent: vi.fn(),
  wakeWiredAgent: vi.fn(),
}));
vi.mock('./agent-lifecycle', () => lifecycle);

// Delivery to the Dispatcher itself is covered in dispatcher-delivery.test.ts.
const dispatcherDelivery = vi.hoisted(() => ({
  isDispatcherTarget: vi.fn((_id: string) => false),
  deliverToDispatcher: vi.fn(),
  wakeDispatcher: vi.fn(),
  sleepingDispatcherHint: vi.fn((_senderId: string) => 'Agent is sleeping. send_message wakes it and delivers the message.'),
}));
vi.mock('./dispatcher-delivery', () => dispatcherDelivery);
const remoteHeldInput = vi.hoisted(() => ({ capture: vi.fn<() => (() => void) | undefined>(() => undefined) }));
const remoteWakeAdmission = vi.hoisted(() => ({ capture: vi.fn<() => (() => boolean) | undefined>(() => undefined) }));
const remoteCaller = vi.hoisted(() => ({ value: undefined as undefined | { name: string; machineName: string; projectName?: string; targetName?: string; agentId?: string; machineId?: string } }));
const pairing = vi.hoisted(() => ({ current: true }));
vi.mock('../../annex-agent-calls', async (original) => ({ ...await original<typeof import('../../annex-agent-calls')>(), currentRemoteCaller: () => remoteCaller.value, captureRemoteCallAdmission: remoteWakeAdmission.capture, captureHeldMessageInput: remoteHeldInput.capture,
  captureControllerPublication: () => ({ epoch: { sender: 's', receiver: 'r' }, current: () => pairing.current }) }));

const directTurn = vi.hoisted(() => ({ enabled: false, accepted: vi.fn(), notSubmitted: vi.fn() }));
vi.mock('../../remote-turn-provenance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../remote-turn-provenance')>();
  return { ...actual, prepareDirectRemoteWireInput: (...args: Parameters<typeof actual.prepareDirectRemoteWireInput>) =>
    directTurn.enabled ? { accepted: directTurn.accepted, notSubmitted: directTurn.notSubmitted } : actual.prepareDirectRemoteWireInput(...args) };
});

import { appLog } from '../../log-service';
import { stopMessageFileCleanup } from './message-file-store';
import { registerAgentTools } from './agent-tools';
import { writeChunkedBracketedPaste, waitForBufferQuiescence } from '../../agent-runtime/pty-input';
import { getScopedToolList, callTool, refusalReasonOf, buildToolName, invalidateToolListCache, runAgentToolForRemoteCaller, _resetForTesting as resetTools } from '../tool-registry';
import { bindingManager } from '../binding-manager';
import { setDispatcherAgent, setDispatcherChatAgent, setDispatcherIdLookup, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import * as dispatcher from '../../dispatcher/dispatcher-service';
import * as agentGrants from '../../agent-grants-store';
import * as askFirst from '../ask-first';
import { registerChatRuntime, unregisterChatRuntime } from '../../agent-runtime';
import type { McpBinding } from '../types';
import * as runtimes from '../../agent-runtime';
import { publishFromHookEvent, resetAppEventBus } from '../../app-event-bus';
import { terminalPromptState } from '../../terminal-prompt-state';
import { setFederationMessageLookup } from '../../dispatcher-federation-policy';
import type { AgentRuntime, ChatSessionState } from '../../../../shared/chat';

function makeBinding(overrides: Partial<McpBinding> & { agentId: string; targetId: string; targetKind: McpBinding['targetKind'] }): McpBinding {
  return { label: 'Test', ...overrides };
}

function agentToolName(binding: McpBinding, suffix: string): string {
  const live = bindingManager.getBindingsForAgent(binding.agentId).find(b => b.targetId === binding.targetId);
  if (!live) throw new Error(`Missing test binding: ${binding.agentId} -> ${binding.targetId}`);
  return buildToolName(live, suffix);
}

/**
 * Helper: call send_message and advance fake timers so the chunked paste
 * delays and the delayed \r retries / buffer checks all resolve.
 * Must be called within a fake-timer context (vi.useFakeTimers).
 *
 * Timeline (default provider):
 *   Paste marker delays: ~100ms (50ms after start + 50ms before end)
 *   Post-end-marker delay: 150ms
 *   Enter sequence: 500ms (1st \r) + 300ms (retry / 2nd \r) + 250ms (final check) = 1050ms
 *   Total: ~1300ms — we advance 1500ms for headroom.
 */
async function sendMessage(agentId: string, toolName: string, args: Record<string, unknown>) {
  const promise = callTool(agentId, toolName, args);
  // Advance through paste delays + post-end-marker delay + all three setTimeout stages
  await vi.advanceTimersByTimeAsync(1500);
  return promise;
}

describe('AgentTools', () => {
  const sourceBinding = makeBinding({
    agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent',
    label: 'Agent 2', agentName: 'mega-camel', targetName: 'scrappy-robin',
    projectName: 'myapp',
  });

  beforeEach(() => {
    vi.useFakeTimers();
    resetTools();
    bindingManager._resetForTesting();
    mockAgentRegistryGet.mockReset();
    lifecycle.agentInputReadiness.mockReset().mockReturnValue('running');
    mockPtyWrite.mockReset();
    mockPtyGetBuffer.mockReset();
    mockGetProvider.mockReset();
    mockMkdir.mockReset().mockResolvedValue(undefined);
    mockMkdtemp.mockReset().mockImplementation(async (prefix: string) => `${prefix}test-isolated`);
    mockRmdir.mockReset().mockResolvedValue(undefined);
    mockWriteFile.mockReset().mockResolvedValue(undefined);
    mockUnlink.mockReset().mockResolvedValue(undefined);

    // Default buffer mock for post-send heuristic
    mockPtyGetBuffer.mockReturnValue('');

    // Default provider mock — returns Claude Code timing with chunking
    mockGetProvider.mockReturnValue({
      getCapabilities: () => ({}),
      getPasteSubmitTiming: () => ({ initialDelayMs: 500, retryDelayMs: 300, finalCheckDelayMs: 250, chunkSize: 512, chunkDelayMs: 50, postEndMarkerDelayMs: 150 }),
    });

    // Default: agent-2 is running (in registry) so all tools appear in scoped list
    mockAgentRegistryGet.mockImplementation((id: string) => {
      if (id === 'agent-2') return { runtime: 'pty', projectPath: '/test', orchestrator: 'claude-code' };
      return undefined;
    });

    registerAgentTools();
    bindingManager.bind('agent-1', {
      targetId: 'agent-2', targetKind: 'agent', label: 'Agent 2',
      agentName: 'mega-camel', targetName: 'scrappy-robin', projectName: 'myapp',
    });
  });

  afterEach(async () => {
    await stopMessageFileCleanup();
    vi.useRealTimers();
  });

  describe('shared direct delivery', () => {
    const receive = vi.fn(async (_text: unknown, _options: import('../../../../shared/chat').RuntimeSendOptions) => ({ delivery: 'prompt' as 'prompt' | 'queued' }));
    let running = true;
    beforeEach(() => {
      running = true;
      receive.mockReset().mockResolvedValue({ delivery: 'prompt' });
      directTurn.enabled = true;
      directTurn.accepted.mockClear(); directTurn.notSubmitted.mockClear();
      vi.mocked(appLog).mockClear();
      registerChatRuntime({ agentId: 'agent-2', kind: 'chat', isRunning: () => running, getState: () => 'idle', sendMessage: receive } as AgentRuntime);
    });
    afterEach(() => {
      unregisterChatRuntime('agent-2'); directTurn.enabled = false;
      remoteCaller.value = undefined; remoteHeldInput.capture.mockReset();
    });
    const remote = () => { remoteCaller.value = { name: 'Scout', machineName: 'Studio' }; };
    const invoke = (tool: 'send_message' | 'send_file') => remoteCaller.value
      ? runAgentToolForRemoteCaller(tool, 'agent-2', 'sender@peer', { message: 'private payload', content: 'file body', task_id: 'direct' })
      : callTool('agent-1', agentToolName(sourceBinding, tool), { message: 'private payload', content: 'file body', task_id: 'direct' });

    it.each(['send_message', 'send_file'] as const)('sends local %s with its routed metadata', async tool => {
      expect((await invoke(tool)).isError).toBeFalsy();
      expect(receive).toHaveBeenCalledOnce();
      expect(receive).toHaveBeenCalledWith(expect.stringContaining('[TASK:direct] [FROM:mega-camel@myapp]'), expect.objectContaining({ source: 'mcp', taskId: 'direct', routed: [expect.objectContaining({ sender: { agentId: 'agent-1', name: 'mega-camel' } })] }));
      expect(mockPtyWrite).not.toHaveBeenCalled();
    });
    it('preserves remote queue, input fence, receipt and turn acceptance', async () => {
      remote(); const fence = vi.fn(); remoteHeldInput.capture.mockReturnValue(fence);
      receive.mockImplementationOnce(async (_text, options) => { options.beforeInput?.(); return { delivery: 'queued' }; });
      expect(await invoke('send_message')).toMatchObject({ annexDelivery: { state: 'delivered', reason: 'runtime_queued' } });
      expect(receive).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ delivery: 'queued', beforeInput: fence, submit: true }));
      expect(fence).toHaveBeenCalledOnce(); expect(directTurn.accepted).toHaveBeenCalledExactlyOnceWith('queued');
      expect(directTurn.notSubmitted).not.toHaveBeenCalled();
    });
    it.each(['send_message', 'send_file'] as const)('reports stopping %s and releases the remote turn', async tool => {
      remote(); receive.mockRejectedValueOnce(Object.assign(new Error('stopping'), { code: 'agent_stopping' }));
      expect(await invoke(tool)).toMatchObject({ isError: true, content: [{ type: 'text', text: `agent-2 is shutting down, so the ${tool === 'send_message' ? 'message' : 'file notice'} was not delivered.` }] });
      expect(appLog).toHaveBeenCalledWith('core:mcp', 'info', `${tool}: target is shutting down`, { meta: { sourceAgent: 'sender@peer', targetAgent: 'agent-2', taskId: 'direct' } });
      expect(directTurn.notSubmitted).toHaveBeenCalledOnce(); expect(directTurn.accepted).not.toHaveBeenCalled();
    });
    it.each(['send_message', 'send_file'] as const)('refuses %s when the selected runtime stopped running', async tool => {
      remote(); running = false;
      lifecycle.agentInputReadiness.mockReturnValueOnce('running').mockReturnValue('sleeping');
      const result = await invoke(tool);
      expect(result.isError).toBe(true); expect(result.content[0].text).toContain('is sleeping');
      expect(result).toMatchObject({ annexDelivery: { state: 'refused', reason: 'target_sleeping' } });
      expect(receive).not.toHaveBeenCalled(); expect(directTurn.notSubmitted).toHaveBeenCalledOnce();
      expect(directTurn.accepted).not.toHaveBeenCalled();
    });
    it('keeps uncertain message submission accepted without retrying', async () => {
      remote(); receive.mockRejectedValueOnce(Object.assign(new Error('uncertain'), { code: 'chat_input_outcome_unknown' }));
      expect(await invoke('send_message')).toMatchObject({ isError: true, annexDelivery: { state: 'indeterminate', reason: 'runtime_restarted' } });
      expect(directTurn.accepted).toHaveBeenCalledExactlyOnceWith('prompt');
      expect(directTurn.notSubmitted).not.toHaveBeenCalled(); expect(receive).toHaveBeenCalledOnce();
    });
    it('redacts ordinary message errors in logs and releases the remote turn', async () => {
      remote(); receive.mockRejectedValueOnce(new Error('failed private payload'));
      expect(await invoke('send_message')).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Failed to send message: failed private payload' }] });
      expect(appLog).toHaveBeenCalledWith('core:mcp', 'error', 'Failed to send message to agent', expect.objectContaining({ meta: expect.objectContaining({ error: expect.not.stringContaining('private payload') }) }));
      expect(directTurn.notSubmitted).toHaveBeenCalledOnce(); expect(directTurn.accepted).not.toHaveBeenCalled();
    });
  });

  describe('tool registration', () => {
    it('registers all agent-to-agent tools', () => {
      const tools = getScopedToolList('agent-1');
      expect(tools).toHaveLength(7);
      const suffixes = tools.map(t => t.name.split('__').pop());
      expect(suffixes).toContain('send_message');
      expect(suffixes).toContain('get_status');
      expect(suffixes).toContain('read_output');
      expect(suffixes).toContain('check_connectivity');
      expect(suffixes).toContain('send_file');
      expect(suffixes).toContain('clear_agent');
      expect(suffixes).toContain('compact_agent');
    });

    it('generates bounded clubhouse names with current project and agent descriptions', () => {
      const tools = getScopedToolList('agent-1');
      for (const tool of tools) {
        expect(tool.name).toMatch(/^clubhouse__[A-Za-z0-9_]+_[a-z0-9]{25}_[a-z0-9]+__/);
        expect(tool.name.length).toBeLessThanOrEqual(64);
        expect(tool.description).toContain('scrappy-robin');
        expect(tool.description).toContain('myapp');
      }
    });
  });

  describe('send_message', () => {
    let sendToolName: string;
    beforeEach(() => { sendToolName = agentToolName(sourceBinding, 'send_message'); });

    it('names a sender on another machine with its machine, never "You" (#3064)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const far = `scout@${Array(16).fill('bb').join(':')}`;
      remoteCaller.value = { name: 'Scout', machineName: 'Studio', projectName: 'Atlas', targetName: 'Builder' };
      try {
        const pending = runAgentToolForRemoteCaller('send_message', 'agent-2', far, { message: 'hello', task_id: 'x1' });
        await vi.advanceTimersByTimeAsync(1500);
        const result = await pending;
        expect(result.isError).toBeFalsy();
        expect((result.content[0] as { text: string }).text).toContain('Delivered to Builder. A reply comes back as a message from Builder if it answers.');
        expect(result.content[0].text).not.toContain('poll read_output');
        expect(result.content[0].text).not.toContain('remote Dispatcher news');
        expect(mockPtyWrite.mock.calls[0][1]).toContain('[FROM:Scout@Atlas on Studio] hello');
      } finally {
        remoteCaller.value = undefined;
      }
    });

    describe('remote native input receipts (#3334)', () => {
      it.each(['send_message', 'send_file'] as const)('refuses %s to a confirmed sleeping recipient without input, file or wake effects', async (tool) => {
        mockAgentRegistryGet.mockReturnValue(undefined);
        lifecycle.agentInputReadiness.mockReturnValue('sleeping');
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(undefined);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        lifecycle.wakeWiredAgent.mockClear();
        try {
          const result = await runAgentToolForRemoteCaller(tool, 'agent-2', 'sender@peer', { message: 'hi', content: 'hi' });
          expect(result).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'target_sleeping' } });
          expect(result.content[0].text).toContain('is sleeping. Wake it first');
          expect(result.content[0].text).toContain('new idempotency_key');
          expect(mockPtyWrite).not.toHaveBeenCalled();
          expect(mockWriteFile).not.toHaveBeenCalled();
          expect(lifecycle.wakeWiredAgent).not.toHaveBeenCalled();
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });

      it.each(['send_message', 'send_file'] as const)('keeps %s retryable during a launch before runtime registration', async (tool) => {
        mockAgentRegistryGet.mockReturnValue(undefined);
        lifecycle.agentInputReadiness.mockReturnValue('starting');
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(undefined);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        try {
          expect(await runAgentToolForRemoteCaller(tool, 'agent-2', 'sender@peer', { message: 'hi', content: 'hi' })).toMatchObject({ isError: true, annexDelivery: { state: 'retry_later', reason: 'target_not_ready' } });
          expect(mockPtyWrite).not.toHaveBeenCalled();
          expect(mockWriteFile).not.toHaveBeenCalled();
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });

      it.each(['starting', 'stopping'] as const)('does not write remote input through a registered PTY that is still %s', async (state) => {
        lifecycle.agentInputReadiness.mockReturnValue(state);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        try {
          for (const tool of ['send_message', 'send_file']) {
            expect(await runAgentToolForRemoteCaller(tool, 'agent-2', 'sender@peer', { message: 'hi', content: 'hi' })).toMatchObject({ isError: true, annexDelivery: { state: 'retry_later', reason: 'target_not_ready' } });
          }
          expect(mockPtyWrite).not.toHaveBeenCalled();
          expect(mockWriteFile).not.toHaveBeenCalled();
        } finally { remoteCaller.value = undefined; }
      });

      function runtime(state: ChatSessionState, queued = false): AgentRuntime {
        return {
          kind: 'chat', agentId: 'agent-2', isRunning: () => true, getState: () => state,
          sendMessage: vi.fn(async () => ({ delivery: queued ? 'queued' : 'prompt', messageId: 'm1' })),
          interrupt: vi.fn(async () => {}), stop: vi.fn(async () => {}), clearContext: vi.fn(async () => {}), compact: vi.fn(async () => {}),
          respondPermission: vi.fn(async () => {}), answerQuestion: vi.fn(async () => {}),
          readTranscript: vi.fn(async () => ({ kind: 'chat' as const })), getNativeSessionId: () => 's1',
          onStateChange: () => () => {}, onExit: () => () => {},
        };
      }

      it.each(['send_message', 'send_file'] as const)('reports %s Restart uncertainty to paired and local senders without retrying', async tool => {
        const target = runtime('idle');
        vi.mocked(target.sendMessage).mockRejectedValue(Object.assign(new Error('synthetic old send'), { code: 'chat_input_outcome_unknown' }));
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(target);
        const message = "Delivery unknown. Clubhouse was restarting the agent and can't tell whether it got this message. It won't be resent automatically. Check the agent before sending it again.";
        try {
          remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
          const paired = await runAgentToolForRemoteCaller(tool, 'agent-2', 'sender@peer', { message: 'hi', content: 'hi' });
          expect(paired).toMatchObject({ isError: true, annexDelivery: { state: 'indeterminate', reason: 'runtime_restarted' }, content: [{ type: 'text', text: message }] });
          remoteCaller.value = undefined;
          const local = await callTool('agent-1', agentToolName(sourceBinding, tool), { message: 'hi', content: 'hi' });
          expect(local).toMatchObject({ isError: true, content: [{ type: 'text', text: message }] });
          expect(local).not.toHaveProperty('annexDelivery'); expect(target.sendMessage).toHaveBeenCalledTimes(2);
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });

      it('keeps an unrelated send error on its existing path', async () => {
        const target = runtime('idle'); vi.mocked(target.sendMessage).mockRejectedValueOnce(new Error('Synthetic ordinary failure'));
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(target);
        try {
          const result = await callTool('agent-1', sendToolName, { message: 'hi' });
          expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Failed to send message: Synthetic ordinary failure' }] });
          expect(result).not.toHaveProperty('annexDelivery'); expect(target.sendMessage).toHaveBeenCalledOnce();
        } finally { lookup.mockRestore(); }
      });

      it.each(['starting', 'running', 'waiting_permission'] as const)('leaves %s targets untouched by a remote file for a safe durable retry', async (state) => {
        const target = runtime(state);
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(target);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        try {
          expect(await runAgentToolForRemoteCaller('send_file', 'agent-2', 'sender@peer', { content: 'hi' })).toMatchObject({ isError: true, annexDelivery: { state: 'retry_later', reason: 'target_not_ready' } });
          expect(target.sendMessage).not.toHaveBeenCalled();
          expect(mockWriteFile).not.toHaveBeenCalled();
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });

      it('leaves a starting target untouched by a remote message for a safe durable retry', async () => {
        const target = runtime('starting');
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(target);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        try {
          expect(await runAgentToolForRemoteCaller('send_message', 'agent-2', 'sender@peer', { message: 'hi' })).toMatchObject({ isError: true, annexDelivery: { state: 'retry_later', reason: 'target_not_ready' } });
          expect(target.sendMessage).not.toHaveBeenCalled();
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });

      it('retains a held attempt fence through the actual send handler without installing it on local sends', async () => {
        const target = runtime('idle');
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(target);
        let live = true, accepted = 0;
        const fence = () => { if (!live) throw new Error('held scope retired'); };
        remoteHeldInput.capture.mockReturnValue(fence);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        vi.mocked(target.sendMessage).mockImplementationOnce(async (_text, opts) => { await Promise.resolve(); live = false; opts.beforeInput?.(); accepted++; return { delivery: 'prompt' }; });
        try {
          const args = { message: 'hi', hold_if_sleeping: true };
          expect((await runAgentToolForRemoteCaller('send_message', 'agent-2', 'sender@peer', args)).isError).toBe(true);
          expect(remoteHeldInput.capture).toHaveBeenCalledWith('agent-2', args); expect(accepted).toBe(0);
          expect(target.respondPermission).not.toHaveBeenCalled(); expect(target.answerQuestion).not.toHaveBeenCalled();
          remoteCaller.value = undefined; remoteHeldInput.capture.mockClear();
          remoteHeldInput.capture.mockImplementation(() => { throw new Error('Local input must not use a remote fence'); });
          expect((await callTool('agent-1', sendToolName, { message: 'local' })).isError).toBeFalsy();
          expect(remoteHeldInput.capture).not.toHaveBeenCalled();
          expect(vi.mocked(target.sendMessage).mock.calls.at(-1)![1]).not.toHaveProperty('beforeInput');
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });

      it.each(['running', 'waiting_permission'] as const)('queues a remote message for a %s target without steering it', async (state) => {
        const target = runtime(state, true);
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(target);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        try {
          const result = await runAgentToolForRemoteCaller('send_message', 'agent-2', 'sender@peer', { message: 'hi' });
          expect(result).toMatchObject({ annexDelivery: { state: 'delivered', reason: 'runtime_queued' } });
          expect(result.isError).toBeFalsy();
          expect(target.sendMessage).toHaveBeenCalledTimes(1);
          expect(target.sendMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ delivery: 'queued' }));
          expect(target.interrupt).not.toHaveBeenCalled();
          expect(target.respondPermission).not.toHaveBeenCalled();
          expect(target.answerQuestion).not.toHaveBeenCalled();
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });

      it('does not call an already queued send_file truly delivered after a readiness race', async () => {
        const target = runtime('idle', true);
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(target);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        try {
          expect(await runAgentToolForRemoteCaller('send_file', 'agent-2', 'sender@peer', { content: 'hi' })).toMatchObject({
            isError: true, annexDelivery: { state: 'indeterminate', reason: 'runtime_queued' },
          });
          expect(target.sendMessage).toHaveBeenCalledTimes(1);
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });

      it('reports a send_message the runtime queued as accepted, not executed', async () => {
        const target = runtime('idle', true);
        const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(target);
        remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
        try {
          expect(await runAgentToolForRemoteCaller('send_message', 'agent-2', 'sender@peer', { message: 'hi' })).toMatchObject({
            annexDelivery: { state: 'delivered', reason: 'runtime_queued' },
          });
          expect(target.sendMessage).toHaveBeenCalledTimes(1);
        } finally { lookup.mockRestore(); remoteCaller.value = undefined; }
      });
    });

    it('a call from another machine is checked against the tool\'s schema', async () => {
      const result = await runAgentToolForRemoteCaller('send_message', 'agent-2', 'scout@x', {});
      expect(refusalReasonOf(result)).toBe('invalid_args');
      expect(refusalReasonOf(await runAgentToolForRemoteCaller('no_such_tool', 'agent-2', 'scout@x', {}))).toBe('unknown_tool');
    });

    it('sends single-line message without bracketed paste', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const result = await sendMessage('agent-1', sendToolName, { message: 'hello', task_id: 'test123' });
      expect(result.isError).toBeFalsy();

      // First write: message without bracketed paste (single-line)
      const firstWrite = mockPtyWrite.mock.calls[0];
      expect(firstWrite[0]).toBe('agent-2');
      expect(firstWrite[1]).toContain('[TASK:test123]');
      expect(firstWrite[1]).toContain('[FROM:mega-camel@myapp]');
      expect(firstWrite[1]).toContain('hello');
      expect(firstWrite[1]).not.toContain('\x1b[200~');

      // Second write: delayed \r submit
      const secondWrite = mockPtyWrite.mock.calls[1];
      expect(secondWrite[0]).toBe('agent-2');
      expect(secondWrite[1]).toBe('\r');
    });

    it('refuses a target whose terminal is shutting down, writing nothing', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      mockIsStopping.mockReturnValue(true);
      try {
        const result = await sendMessage('agent-1', sendToolName, { message: 'hello', task_id: 't-stop' });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('is shutting down, so the message was not delivered');
        expect(mockPtyWrite).not.toHaveBeenCalled();
      } finally {
        mockIsStopping.mockReturnValue(false);
      }
    });

    it('wraps multi-line message in chunked bracketed paste', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const result = await sendMessage('agent-1', sendToolName, {
        message: 'line one\nline two\nline three',
        task_id: 'ml1',
      });
      expect(result.isError).toBeFalsy();

      // Chunked paste: start marker, body (fits in single 512-byte chunk), end marker
      const writes = mockPtyWrite.mock.calls.map(c => c[1]);
      expect(writes[0]).toBe('\x1b[200~');
      // Body fits within chunkSize (512) so it's a single write
      expect(writes[1]).toContain('[TASK:ml1]');
      expect(writes[1]).toContain('line one\nline two\nline three');
      expect(writes[2]).toBe('\x1b[201~');

      // Then delayed \r submit
      expect(writes[3]).toBe('\r');
    });

    it('uses chunked bracketed paste for bidirectional messages (reply instructions contain newlines)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      // Create reverse binding: agent-2 → agent-1
      bindingManager.bind('agent-2', {
        targetId: 'agent-1', targetKind: 'agent', label: 'Agent 1',
        agentName: 'scrappy-robin', targetName: 'mega-camel', projectName: 'myapp',
      });

      const result = await sendMessage('agent-1', sendToolName, { message: 'do something', task_id: 'bidir1' });
      expect(result.isError).toBeFalsy();

      const writes = mockPtyWrite.mock.calls.map(c => c[1]);
      // Chunked: start marker, body, end marker
      expect(writes[0]).toBe('\x1b[200~');
      expect(writes[1]).toContain('Reply to mega-camel via tool');
      expect(writes[1]).toContain('clubhouse__');
      expect(writes[1]).toContain('task_id="bidir1"');
      expect(writes[2]).toBe('\x1b[201~');

      // Result should indicate bidirectional
      expect(result.content[0].text).toContain('Bidirectional');
      expect(result.content[0].text).toContain('scrappy-robin');
    });

    it('does not include reply instructions when unidirectional', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });

      const result = await sendMessage('agent-1', sendToolName, { message: 'do something', task_id: 'uni1' });
      expect(result.isError).toBeFalsy();

      const firstWrite = mockPtyWrite.mock.calls[0][1];
      expect(firstWrite).not.toContain('Reply to');
      // Single-line unidirectional — no bracketed paste
      expect(firstWrite).not.toContain('\x1b[200~');
      expect(result.content[0].text).toContain('poll read_output');
    });

    it('sends delayed \\r and retries with second \\r when buffer does not grow (force_submit=true)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      // Buffer stays empty → first \r doesn't trigger processing → retry
      mockPtyGetBuffer.mockReturnValue('');
      await sendMessage('agent-1', sendToolName, { message: 'hello', task_id: 'fs1' });

      // Should have 3 writes: message + 1st \r + 2nd \r (retry)
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
      expect(mockPtyWrite.mock.calls[1][1]).toBe('\r');
      expect(mockPtyWrite.mock.calls[2][1]).toBe('\r');
    });

    it('skips second \\r when first Enter triggers processing (buffer grows)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      // Simulate buffer growing after first \r
      let callCount = 0;
      mockPtyGetBuffer.mockImplementation(() => {
        callCount++;
        return callCount <= 1 ? 'short' : 'short + agent processed message output';
      });
      await sendMessage('agent-1', sendToolName, { message: 'hello', task_id: 'fs2' });

      // Should have 2 writes: message + 1st \r (no retry needed)
      expect(mockPtyWrite).toHaveBeenCalledTimes(2);
      expect(mockPtyWrite.mock.calls[1][1]).toBe('\r');
    });

    it('skips delayed \\r when force_submit=false', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const result = await sendMessage('agent-1', sendToolName, {
        message: 'hello',
        task_id: 'nosubmit',
        force_submit: false,
      });
      expect(result.isError).toBeFalsy();

      // Only 1 write: the message itself, no \r
      expect(mockPtyWrite).toHaveBeenCalledTimes(1);
      expect(mockPtyWrite.mock.calls[0][1]).not.toContain('\r');

      // Result should note force_submit=false
      expect(result.content[0].text).toContain('force_submit=false');
    });

    it('skips delayed \\r for multi-line when force_submit=false', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const result = await sendMessage('agent-1', sendToolName, {
        message: 'line1\nline2',
        task_id: 'mlnosubmit',
        force_submit: false,
      });
      expect(result.isError).toBeFalsy();

      // 3 writes: start marker, body, end marker — no \r
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
      const writes = mockPtyWrite.mock.calls.map(c => c[1]);
      expect(writes[0]).toBe('\x1b[200~');
      expect(writes[1]).toContain('line1\nline2');
      expect(writes[2]).toBe('\x1b[201~');
    });

    it('uses provider-specific paste timing for copilot-cli agents', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'copilot-cli' });
      mockGetProvider.mockReturnValue({
        getCapabilities: () => ({}),
        getPasteSubmitTiming: () => ({ initialDelayMs: 1200, retryDelayMs: 600, finalCheckDelayMs: 400 }),
      });

      // Buffer stays empty → retry path
      mockPtyGetBuffer.mockReturnValue('');
      const promise = callTool('agent-1', sendToolName, { message: 'hello', task_id: 'cop1' });

      // After 1100ms only the message write should have happened (no Enter yet)
      await vi.advanceTimersByTimeAsync(1100);
      expect(mockPtyWrite).toHaveBeenCalledTimes(1);

      // At 1200ms the first Enter fires
      await vi.advanceTimersByTimeAsync(100);
      expect(mockPtyWrite).toHaveBeenCalledTimes(2);
      expect(mockPtyWrite.mock.calls[1][1]).toBe('\r');

      // At 1700ms (not yet 1800ms) no second Enter yet
      await vi.advanceTimersByTimeAsync(500);
      expect(mockPtyWrite).toHaveBeenCalledTimes(2);

      // At 1800ms the second Enter fires
      await vi.advanceTimersByTimeAsync(100);
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
      expect(mockPtyWrite.mock.calls[2][1]).toBe('\r');

      // Drain the final check delay
      await vi.advanceTimersByTimeAsync(600);
      await promise;
    });

    it('Claude Code path: fires \\r at exact fixed initialDelayMs and never polls the buffer (regression guard)', async () => {
      // Claude works perfectly on fixed-delay timing. This test pins down
      // that contract: NO quiescence polling, \r at exactly 500ms after the
      // paste sequence ends, and getBuffer called exactly twice (the
      // boundary reads in submitAfterPaste — never inside a poll loop).
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      // Default beforeEach provider mock: 500/300/250, chunk 512/50, postEnd 150, NO quiescenceMs
      mockPtyGetBuffer.mockReturnValue('');

      const promise = callTool('agent-1', sendToolName, { message: 'l1\nl2', task_id: 'r1' });

      // Paste sequence: 50 + 50 + 150 = 250ms before submitAfterPaste runs
      await vi.advanceTimersByTimeAsync(250);
      expect(mockPtyWrite.mock.calls.filter(c => c[1] === '\r')).toHaveLength(0);

      // At paste+499ms: still no \r (fixed 500ms wait, no early-fire from quiescence)
      await vi.advanceTimersByTimeAsync(499);
      expect(mockPtyWrite.mock.calls.filter(c => c[1] === '\r')).toHaveLength(0);

      // At paste+500ms: first \r fires exactly on time
      await vi.advanceTimersByTimeAsync(1);
      expect(mockPtyWrite.mock.calls.filter(c => c[1] === '\r')).toHaveLength(1);

      // Drain retry + final check
      await vi.advanceTimersByTimeAsync(1000);
      await promise;

      // CRITICAL regression check: exactly 2 getBuffer calls (bufferBefore +
      // bufferAfterFirst). If quiescence ever leaks onto the Claude path,
      // this jumps to many more from the poll loop and the test fails loud.
      expect(mockPtyGetBuffer).toHaveBeenCalledTimes(2);
    });

    it('uses quiescence wait instead of fixed initialDelayMs when quiescenceMs is set', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'copilot-cli' });
      mockGetProvider.mockReturnValue({
        getCapabilities: () => ({}),
        getPasteSubmitTiming: () => ({
          initialDelayMs: 2000,         // large cap; quiescence should fire well before
          retryDelayMs: 200,
          finalCheckDelayMs: 100,
          chunkSize: 256,
          chunkDelayMs: 30,
          postEndMarkerDelayMs: 50,
          quiescenceMs: 100,
          quiescencePollMs: 25,
        }),
      });

      // Stable buffer from the start — paste preview "already rendered"
      mockPtyGetBuffer.mockReturnValue('settled');

      const promise = callTool('agent-1', sendToolName, { message: 'l1\nl2', task_id: 'q1' });

      // Paste sequence: 30 + 30 + 50 = 110ms before submitAfterPaste runs
      await vi.advanceTimersByTimeAsync(110);
      expect(mockPtyWrite.mock.calls.filter(c => c[1] === '\r')).toHaveLength(0);

      // Quiescence settles ~100ms later (well before the 2000ms cap)
      await vi.advanceTimersByTimeAsync(120);
      expect(mockPtyWrite.mock.calls.filter(c => c[1] === '\r')).toHaveLength(1);

      // Drain retry quiescence + final check
      await vi.advanceTimersByTimeAsync(500);
      await promise;

      // Buffer never grew, so retry sends a 2nd \r
      expect(mockPtyWrite.mock.calls.filter(c => c[1] === '\r')).toHaveLength(2);
    });

    it('falls back to default timing when provider not found', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'unknown-cli' });
      mockGetProvider.mockReturnValue(undefined);

      mockPtyGetBuffer.mockReturnValue('');
      const promise = callTool('agent-1', sendToolName, { message: 'hello', task_id: 'fb1' });

      // Falls back to 500/300/250 — total 1050ms
      await vi.advanceTimersByTimeAsync(1200);
      await promise;

      // message + 2x \r (retry because buffer didn't grow)
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
    });

    it('performs post-send buffer checks for delivery heuristic', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      // Simulate buffer NOT growing after first \r — same length triggers retry
      let callCount = 0;
      mockPtyGetBuffer.mockImplementation(() => {
        callCount++;
        // Call 1 (before submit): 'short' (length 5)
        // Call 2 (after first \r): still 'short' (length 5) → triggers retry \r
        return callCount <= 2 ? 'short' : 'short + agent processed message output';
      });

      const result = await sendMessage('agent-1', sendToolName, { message: 'hello', task_id: 'buf1' });
      expect(result.isError).toBeFalsy();
      // submitAfterPaste checks buffer: once before submit, once after 1st \r
      expect(mockPtyGetBuffer).toHaveBeenCalledTimes(2);
    });

    it('includes sender name without project when project not set', async () => {
      bindingManager._resetForTesting();
      resetTools();
      registerAgentTools();
      bindingManager.bind('agent-1', {
        targetId: 'agent-2', targetKind: 'agent', label: 'Agent 2',
        agentName: 'mega-camel', targetName: 'scrappy-robin',
      });
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });

      const toolName = agentToolName(makeBinding({
        agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent',
        targetName: 'scrappy-robin',
      }), 'send_message');

      const result = await sendMessage('agent-1', toolName, { message: 'hello', task_id: 'x1' });
      expect(result.isError).toBeFalsy();
      expect(mockPtyWrite.mock.calls[0][1]).toContain('[FROM:mega-camel]');
    });

    it('auto-generates task_id when not provided', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const result = await sendMessage('agent-1', sendToolName, { message: 'hello' });
      expect(result.isError).toBeFalsy();
      // Should have auto-generated a task_id starting with t_
      expect(result.content[0].text).toMatch(/task_id=t_/);
      // First write should contain the tagged message with FROM (no \r — that's the second write)
      const firstWrite = mockPtyWrite.mock.calls[0];
      expect(firstWrite[1]).toMatch(/^\[TASK:t_[a-z0-9]+\] \[FROM:mega-camel@myapp\] hello$/);
    });

    it('keeps send_message listed for a sleeping local agent, with its hint and no auto-wake (#3656)', async () => {
      mockAgentRegistryGet.mockReturnValue(undefined);
      expect(getScopedToolList('agent-1').map((t) => t.name)).toContain(sendToolName);
      lifecycle.wakeWiredAgent.mockClear();
      dispatcherDelivery.wakeDispatcher.mockClear();
      const result = await callTool('agent-1', sendToolName, { message: 'hello' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('is sleeping');
      expect(lifecycle.wakeWiredAgent).not.toHaveBeenCalled();
      expect(dispatcherDelivery.wakeDispatcher).not.toHaveBeenCalled();
      expect(mockPtyWrite).not.toHaveBeenCalled();
    });

    it('returns error for headless runtime', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'headless', orchestrator: 'claude-code' });
      const result = await callTool('agent-1', sendToolName, { message: 'hello' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('does not support input');
    });

    it('returns error when message is missing', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const result = await callTool('agent-1', sendToolName, {});
      expect(result.isError).toBe(true);
    });
  });

  describe('get_status', () => {
    it('returns running status for active agent', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const toolName = agentToolName(sourceBinding, 'get_status');
      const result = await callTool('agent-1', toolName, {});
      expect(result.isError).toBeFalsy();
      const status = JSON.parse(result.content[0].text!);
      expect(status.running).toBe(true);
      expect(status.runtime).toBe('pty');
    });

    it('says what a terminal agent\'s turn is doing, unknown until its hooks say (#4647)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const toolName = agentToolName(sourceBinding, 'get_status');
      const turnState = async () => JSON.parse((await callTool('agent-1', toolName, {})).content[0].text!).turnState;
      resetAppEventBus();
      try {
        expect(await turnState()).toBe('unknown');
        publishFromHookEvent(sourceBinding.targetId, { kind: 'notification', rawName: 'UserPromptSubmit' });
        expect(await turnState()).toBe('running');
        publishFromHookEvent(sourceBinding.targetId, { kind: 'stop', rawName: 'Stop' });
        expect(await turnState()).toBe('idle');
        mockPtyRunning.mockReturnValueOnce(false);
        expect(await turnState()).toBe('unknown');
      } finally { resetAppEventBus(); }
    });

    it('says what a chat agent\'s turn is doing from its session', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'chat', orchestrator: 'claude-code' });
      const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue({ kind: 'chat', getState: () => 'running' } as unknown as AgentRuntime);
      try {
        const result = await callTool('agent-1', agentToolName(sourceBinding, 'get_status'), {});
        expect(JSON.parse(result.content[0].text!).turnState).toBe('running');
      } finally { lookup.mockRestore(); }
    });

    it('returns not running for inactive agent', async () => {
      mockAgentRegistryGet.mockReturnValue(undefined);
      const toolName = agentToolName(sourceBinding, 'get_status');
      const result = await callTool('agent-1', toolName, {});
      const status = JSON.parse(result.content[0].text!);
      expect(status.running).toBe(false);
      expect(status).not.toHaveProperty('turnState');
    });

    it('includes bounded, scrubbed pendingQuestions when waiting_input and clears them once resolved (#4751)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'chat', orchestrator: 'claude-code' });
      const secret = 'ghp_1234567890abcdefghijklmnop';
      const questionEvent = {
        v: 2, agentId: 'agent-2', sessionId: 's1', seq: 1, ts: 1000, type: 'question',
        data: {
          requestId: 'req-1',
          routedTo: { agentId: 'orch', name: 'Lead' },
          questions: [{
            id: 'Which target?',
            header: 'Auth',
            prompt: `Auth: Which target for ${secret}?`,
            options: [
              { id: 'staging', label: 'Staging', description: 'Safe environment' },
              { id: 'prod', label: 'Production', description: 'Live environment' },
            ],
            multiSelect: false,
            allowFreeText: true,
          }],
        },
      };
      let state: 'waiting_input' | 'running' = 'waiting_input';
      let events: unknown[] = [questionEvent];
      const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue({
        kind: 'chat',
        getState: () => state,
        readTranscript: vi.fn(async () => ({ kind: 'chat', events })),
      } as unknown as AgentRuntime);
      try {
        const waitingResult = await callTool('agent-1', agentToolName(sourceBinding, 'get_status'), {});
        const waiting = JSON.parse(waitingResult.content[0].text!);
        expect(waiting.turnState).toBe('waiting_input');
        expect(waiting.pendingPermissions).toEqual([]);
        expect(waiting.pendingQuestions).toHaveLength(1);
        expect(waiting.pendingQuestions[0]).toMatchObject({
          routedTo: 'Lead',
          questions: [{
            header: 'Auth',
            options: [
              { label: 'Staging', description: 'Safe environment' },
              { label: 'Production', description: 'Live environment' },
            ],
            multiSelect: false,
            allowFreeText: true,
          }],
        });
        expect(waiting.pendingQuestions[0].questions[0].prompt).toContain('Auth: Which target for');
        expect(JSON.stringify(waiting)).not.toContain(secret);
        expect(JSON.stringify(waiting)).not.toContain('req-1');

        // Resolved in transcript while still transitioning clears pendingQuestions.
        events = [
          questionEvent,
          { v: 2, agentId: 'agent-2', sessionId: 's1', seq: 2, ts: 2000, type: 'question_resolved', data: { requestId: 'req-1', answers: { 'Which target?': 'staging' } } },
        ];
        const clearing = JSON.parse((await callTool('agent-1', agentToolName(sourceBinding, 'get_status'), {})).content[0].text!);
        expect(clearing.pendingQuestions).toEqual([]);

        // Once running again, pending arrays are omitted.
        state = 'running';
        const running = JSON.parse((await callTool('agent-1', agentToolName(sourceBinding, 'get_status'), {})).content[0].text!);
        expect(running.turnState).toBe('running');
        expect(running).not.toHaveProperty('pendingQuestions');
        expect(running).not.toHaveProperty('pendingPermissions');
      } finally { lookup.mockRestore(); }
    });

    it('includes bounded, scrubbed pendingPermissions without optionIds when waiting_permission (#4751)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'chat', orchestrator: 'claude-code' });
      const apiKey = 'sk-proj-1234567890abcdefghijklmnop';
      const permEvent = {
        v: 2, agentId: 'agent-2', sessionId: 's1', seq: 1, ts: 1000, type: 'permission_request',
        data: {
          requestId: 'perm-1',
          title: 'Run Bash',
          toolName: 'Bash',
          description: `curl -H "Authorization: Bearer hiddenbearertoken99" https://api.example.com`,
          reason: { summary: 'Needs shell approval' },
          rawInput: { command: `API_KEY=${apiKey} echo ${'y'.repeat(3000)}`, token: 'secret-token-val' },
          options: [
            { optionId: 'opt_allow_once', kind: 'allow_once', label: 'Allow once' },
            { optionId: 'opt_deny', kind: 'reject_once', label: 'Deny' },
          ],
        },
      };
      const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue({
        kind: 'chat',
        getState: () => 'waiting_permission',
        readTranscript: vi.fn(async () => ({ kind: 'chat', events: [permEvent] })),
      } as unknown as AgentRuntime);
      try {
        const result = await callTool('agent-1', agentToolName(sourceBinding, 'get_status'), {});
        const text = result.content[0].text!;
        const status = JSON.parse(text);
        expect(status.turnState).toBe('waiting_permission');
        expect(status.pendingQuestions).toEqual([]);
        expect(status.pendingPermissions).toHaveLength(1);
        expect(status.pendingPermissions[0]).toMatchObject({
          title: 'Run Bash',
          toolName: 'Bash',
          reason: 'Needs shell approval',
        });
        expect(text).not.toContain(apiKey);
        expect(text).not.toContain('hiddenbearertoken99');
        expect(text).not.toContain('secret-token-val');
        expect(text).not.toContain('opt_allow_once');
        expect(text).not.toContain('opt_deny');
        expect(text.length).toBeLessThan(3000);
      } finally { lookup.mockRestore(); }
    });

    it('caps pendingQuestions to <= 16 KiB UTF-8 and scrubs prefixed env/JSON/Auth Token secrets (#4751 H1, M1)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'chat', orchestrator: 'claude-code' });
      const bigQuestions = Array.from({ length: 10 }, (_, qi) => ({
        id: `q-${qi}`,
        header: qi === 0 ? 'Auth' : `Header-${qi}-${'漢'.repeat(50)}`,
        prompt: qi === 0
          ? 'Auth: Choose flow. Token: standard OAuth flow. DB_PASSWORD=hunter2 GITHUB_TOKEN=gh_raw_val_123 OPENAI_API_KEY=oa_raw_val_123 JWT_SECRET=jwt_raw_val_123 AWS_SECRET_ACCESS_KEY=aws_raw_val_123 {"db_password":"j_db_123","githubToken":"j_gh_123","openaiApiKey":"j_oa_123"} Authorization: Token auth_raw_val_123'
          : `Prompt-${qi}-${'漢'.repeat(300)}`,
        options: Array.from({ length: 20 }, (__, oi) => ({
          id: `o-${qi}-${oi}`,
          label: `Option-${oi}-${'字'.repeat(50)}`,
          description: `Desc-${oi}-${'語'.repeat(120)}`,
        })),
        multiSelect: false,
        allowFreeText: true,
      }));
      const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue({
        kind: 'chat',
        getState: () => 'waiting_input',
        readTranscript: vi.fn(async () => ({
          kind: 'chat',
          events: [{ v: 2, agentId: 'agent-2', sessionId: 's1', seq: 1, ts: 1000, type: 'question', data: { requestId: 'req-big', questions: bigQuestions } }],
        })),
      } as unknown as AgentRuntime);
      try {
        const result = await callTool('agent-1', agentToolName(sourceBinding, 'get_status'), {});
        const status = JSON.parse(result.content[0].text!);
        const serialized = JSON.stringify(status.pendingQuestions);
        expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(16 * 1024);
        expect(status.pendingQuestions[0].truncated).toBe(true);
        expect(serialized).toContain('Auth: Choose flow.');
        expect(serialized).toContain('Token: standard OAuth flow.');
        for (const leaked of ['hunter2', 'gh_raw_val_123', 'oa_raw_val_123', 'jwt_raw_val_123', 'aws_raw_val_123', 'j_db_123', 'j_gh_123', 'j_oa_123', 'auth_raw_val_123']) {
          expect(serialized, `leaked ${leaked}`).not.toContain(leaked);
        }
      } finally { lookup.mockRestore(); }
    });
  });

  describe('read_output', () => {
    let readToolName: string;
    beforeEach(() => { readToolName = agentToolName(sourceBinding, 'read_output'); });

    function syntheticOutputRuntime() {
      const driver = new FakeChatDriver();
      return new ChatAgentRuntime({ agentId: 'agent-2', provider: 'claude-code', driverId: driver.id, cwd: '/synthetic', level: 'ask', idleTimeoutMs: 0,
        startSession: () => driver.start({ agentId: 'agent-2', provider: 'claude-code', cwd: '/synthetic', binaryPath: '/synthetic/fake', level: 'ask' }),
      });
    }
    function syntheticOutputCause(): FederatedRequest {
      return { id: 'synthetic-output-parent', direction: 'incoming', callerId: 'synthetic-caller', targetId: 'agent-1', machineId: 'synthetic-machine',
        origin: { machineId: 'synthetic-machine', machineName: 'Synthetic', agentId: 'synthetic-caller', agentName: 'Synthetic caller' },
        originRequestId: 'synthetic-origin', localRequestId: 'synthetic-local', text: 'Synthetic input', cause: { rootId: 'synthetic-root', depth: 2 },
        epoch: { sender: 'synthetic-sender', receiver: 'synthetic-receiver' }, createdAt: Date.now(), expiresAt: Date.now() + 60_000,
        delivery: 'delivered', outcome: 'under_way', revision: 0, receivedRevision: 0, duplicates: 0 };
    }

    it('refuses causally dependent output before merging unknown ancestry and preserves known-empty reads', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'chat', orchestrator: 'claude-code' });
      const runtime = syntheticOutputRuntime();
      const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(runtime);
      const transcript = vi.spyOn(runtime, 'readTranscript').mockResolvedValue({ kind: 'chat', text: 'synthetic protected output' });
      const output = vi.spyOn(causalWork, 'localOutputInputs').mockReturnValue([syntheticOutputCause()]);
      const activate = vi.spyOn(causalWork, 'activateLocalCausalInput').mockResolvedValue(async () => {});
      const prepare = vi.spyOn(causalContext, 'prepareFederationInputs');
      let stop = causalContext.startFederationTurnTracking('agent-1');
      try {
        causalContext.markFederationInputOwnershipUnknown('agent-1');
        causalContext.prepareFederationInput('agent-1', syntheticOutputCause())?.accepted('prompt');
        const refused = await callTool('agent-1', readToolName, {});
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toContain('Causal input ancestry is unknown');
        expect(refused.content[0].text).not.toContain('synthetic protected output');
        expect(activate).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled();
        output.mockReturnValue([]);
        const unrelated = await callTool('agent-1', readToolName, {});
        expect(unrelated.isError).toBeFalsy();
        expect(unrelated.content[0].text).toBe('synthetic protected output');
        stop(); stop = causalContext.startFederationTurnTracking('agent-1');
        const ordinary = await callTool('agent-1', readToolName, {});
        expect(ordinary.isError).toBeFalsy();
        expect(ordinary.content[0].text).toBe('synthetic protected output');
        expect(activate).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled();
      } finally { stop(); lookup.mockRestore(); transcript.mockRestore(); output.mockRestore(); activate.mockRestore(); prepare.mockRestore(); }
    });

    it('does not return causally dependent output or restore old authority after replacement during activation', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'chat', orchestrator: 'claude-code' });
      const runtime = syntheticOutputRuntime();
      const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue(runtime);
      const transcript = vi.spyOn(runtime, 'readTranscript').mockResolvedValue({ kind: 'chat', text: 'synthetic protected output' });
      const output = vi.spyOn(causalWork, 'localOutputInputs').mockReturnValue([syntheticOutputCause()]);
      const rollback = vi.fn(async () => {});
      let release!: () => void;
      let entered!: () => void;
      let cancel!: () => void;
      let live = true;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const entry = new Promise<void>((resolve) => { entered = resolve; });
      const cancelled = new Promise<{ kind: 'cancelled' }>((resolve) => { cancel = () => resolve({ kind: 'cancelled' }); });
      const activate = vi.spyOn(causalWork, 'activateLocalCausalInput').mockImplementation(async () => {
        if (!live) throw new Error('Synthetic read fixture finished');
        entered(); await held;
        if (!live) throw new Error('Synthetic read fixture finished');
        return rollback;
      });
      const prepare = vi.spyOn(causalContext, 'prepareFederationInputs');
      let stop = causalContext.startFederationTurnTracking('agent-1');
      let settling: Promise<unknown> | undefined;
      let closing: Promise<void> | undefined;
      const cleanup = () => closing ??= (async () => {
        live = false; cancel(); release();
        try { await settling; }
        finally { stop(); lookup.mockRestore(); transcript.mockRestore(); output.mockRestore(); activate.mockRestore(); prepare.mockRestore(); }
      })();
      onTestFinished(cleanup);
      try {
        const reading = callTool('agent-1', readToolName, {});
        const finished = reading.then(() => ({ kind: 'settled' as const }), (error: unknown) => ({ kind: 'error' as const, error }));
        settling = finished;
        const outcome = await Promise.race([entry.then(() => ({ kind: 'entered' as const })), finished, cancelled]);
        if (outcome.kind === 'error') throw outcome.error;
        if (outcome.kind !== 'entered') throw new Error('Synthetic output read did not enter its activation barrier');
        stop(); stop = causalContext.startFederationTurnTracking('agent-1');
        release();
        const refused = await reading;
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toContain('The causal input session changed');
        expect(refused.content[0].text).not.toContain('synthetic protected output');
        expect(rollback).toHaveBeenCalledTimes(1);
        expect(prepare).not.toHaveBeenCalled();
        expect(causalContext.federationAncestryKnown('agent-1')).toBe(true);
        expect(causalContext.requireKnownFederationTurnInputs('agent-1')).toEqual([]);
      } finally { await cleanup(); }
    });

    it('renders full pending question text, options, and resolved outcome for chat agents (#4751)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'chat', orchestrator: 'claude-code' });
      const events = [
        { v: 2, agentId: 'agent-2', sessionId: 's1', seq: 1, ts: 1000, type: 'tool_call', data: { toolCallId: 'tc1', kind: 'other', title: 'AskUserQuestion', status: 'pending' } },
        {
          v: 2, agentId: 'agent-2', sessionId: 's1', seq: 2, ts: 1001, type: 'question',
          data: {
            requestId: 'q1',
            toolCallId: 'tc1',
            questions: [{
              id: 'Ship now?',
              header: 'Release',
              prompt: 'Ship now?',
              options: [{ id: 'yes', label: 'Yes', description: 'Tag immediately' }, { id: 'no', label: 'No' }],
              multiSelect: false,
              allowFreeText: true,
            }],
          },
        },
      ];
      const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockReturnValue({
        kind: 'chat',
        isRunning: () => true,
        readTranscript: vi.fn(async () => ({ kind: 'chat', events })),
      } as unknown as AgentRuntime);
      try {
        const result = await callTool('agent-1', readToolName, {});
        expect(result.isError).toBeFalsy();
        const text = result.content[0].text!;
        expect(text).toContain('1. Release. Ship now?');
        expect(text).toContain('Options: "Yes" (Tag immediately); "No"');
        expect(text).toContain('Pick one. Your own text is fine too.');
      } finally { lookup.mockRestore(); }
    });

    it('reads last N lines from PTY buffer', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      mockPtyGetBuffer.mockReturnValue('line1\nline2\nline3\nline4\nline5');

      const result = await callTool('agent-1', readToolName, { lines: 3 });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe('line3\nline4\nline5');
    });

    it('defaults to 50 lines', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join('\n');
      mockPtyGetBuffer.mockReturnValue(lines);

      const result = await callTool('agent-1', readToolName, {});
      const outputLines = result.content[0].text!.split('\n');
      expect(outputLines).toHaveLength(50);
    });

    it('caps at 500 lines', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const lines = Array.from({ length: 1000 }, (_, i) => `line${i}`).join('\n');
      mockPtyGetBuffer.mockReturnValue(lines);

      const result = await callTool('agent-1', readToolName, { lines: 999 });
      const outputLines = result.content[0].text!.split('\n');
      expect(outputLines).toHaveLength(500);
    });

    it('returns error for non-PTY agents', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'headless', orchestrator: 'claude-code' });
      const result = await callTool('agent-1', readToolName, {});
      expect(result.isError).toBe(true);
    });

    it('returns error when agent not running', async () => {
      mockAgentRegistryGet.mockReturnValue(undefined);
      const result = await callTool('agent-1', readToolName, {});
      expect(result.isError).toBe(true);
    });

    it('handles empty buffer', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      mockPtyGetBuffer.mockReturnValue(null);

      const result = await callTool('agent-1', readToolName, {});
      expect(result.content[0].text).toBe('No output available');
    });

    it('handles single-line buffer', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      mockPtyGetBuffer.mockReturnValue('only one line');

      const result = await callTool('agent-1', readToolName, { lines: 5 });
      expect(result.content[0].text).toBe('only one line');
    });

    it('handles empty string buffer', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      mockPtyGetBuffer.mockReturnValue('');

      const result = await callTool('agent-1', readToolName, {});
      expect(result.isError).toBeFalsy();
    });
  });

  describe('send_message error handling', () => {
    let sendToolName: string;
    beforeEach(() => { sendToolName = agentToolName(sourceBinding, 'send_message'); });

    it('scrubs a planted message from the earlier Dispatcher send rejection log (#1919 QA)', async () => {
      const message = 'SEND-DISPATCHER-PRIVATE-MESSAGE-1919';
      dispatcherDelivery.isDispatcherTarget.mockReturnValue(true);
      dispatcherDelivery.deliverToDispatcher.mockRejectedValueOnce(new Error(`delivery failed: ${message}`));
      const result = await callTool('agent-1', sendToolName, { message });
      const { appLog } = await import('../../log-service');
      const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'Failed to send message to the Dispatcher');
      expect(log?.[3]?.meta?.error).toBe(`delivery failed: <redacted: ${message.length} chars>`);
      expect(JSON.stringify(log)).not.toContain(message);
      expect(result.content[0].text).toContain(message);
    });

    it('scrubs a planted message from the earlier send rejection log (#1919 QA)', async () => {
      const message = 'SEND-CALLER-PRIVATE-MESSAGE-1919';
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      mockPtyWrite.mockImplementation(() => { throw new Error(`write failed: ${message}`); });
      const result = await callTool('agent-1', sendToolName, { message });
      const { appLog } = await import('../../log-service');
      const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'Failed to send message to agent');
      expect(log?.[3]?.meta?.error).toBe(`write failed: <redacted: ${message.length} chars>`);
      expect(JSON.stringify(log)).not.toContain(message);
      expect(result.content[0].text).toContain(message);
    });

    it('handles PTY write failure', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      mockPtyWrite.mockImplementation(() => { throw new Error('PTY write failed'); });

      const result = await callTool('agent-1', sendToolName, { message: 'hello' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('PTY write failed');
    });
  });

  describe('multi-agent bindings', () => {
    it('agent can send messages to multiple bound agents', async () => {
      // As in the registry, each agent has a registration of its own.
      const registrations = new Map(['agent-2', 'agent-3'].map((id) => [id, { runtime: 'pty', orchestrator: 'claude-code' }]));
      mockAgentRegistryGet.mockImplementation((id: string) => registrations.get(id));
      bindingManager.bind('agent-1', {
        targetId: 'agent-3', targetKind: 'agent', label: 'Agent 3',
        targetName: 'faithful-urchin', projectName: 'myapp',
      });

      const tools = getScopedToolList('agent-1');
      // 7 tools for agent-2 + 7 tools for agent-3 = 14
      expect(tools).toHaveLength(14);

      const sendToolAgent2 = agentToolName(sourceBinding, 'send_message');
      const sendToolAgent3 = agentToolName(makeBinding({
        agentId: 'agent-1', targetId: 'agent-3', targetKind: 'agent',
        targetName: 'faithful-urchin', projectName: 'myapp',
      }), 'send_message');

      const r1 = await sendMessage('agent-1', sendToolAgent2, { message: 'to-2', task_id: 'x1' });
      const r2 = await sendMessage('agent-1', sendToolAgent3, { message: 'to-3', task_id: 'x2' });
      expect(r1.isError).toBeFalsy();
      expect(r2.isError).toBeFalsy();
      expect(mockPtyWrite).toHaveBeenCalledWith('agent-2', expect.stringContaining('[TASK:x1]'));
      expect(mockPtyWrite).toHaveBeenCalledWith('agent-3', expect.stringContaining('[TASK:x2]'));
    });
  });

  describe('writeChunkedBracketedPaste', () => {
    it('sends start, body, end with marker delays even without chunking', async () => {
      const promise = writeChunkedBracketedPaste('agent-2', 'hello\nworld');
      // Default chunkDelayMs=30 → 30ms after start + 30ms before end = 60ms
      // Default postEndMarkerDelayMs=150 → 150ms after end marker
      await vi.advanceTimersByTimeAsync(250);
      await promise;
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
      expect(mockPtyWrite.mock.calls[0][1]).toBe('\x1b[200~');
      expect(mockPtyWrite.mock.calls[1][1]).toBe('hello\nworld');
      expect(mockPtyWrite.mock.calls[2][1]).toBe('\x1b[201~');
    });

    it('chunks body when chunkSize is set', async () => {
      const body = 'ABCDEFGHIJ'; // 10 chars
      const promise = writeChunkedBracketedPaste('agent-2', body, 4, 10, 50);
      // Need to advance timers for the sleep() calls:
      // 10ms after start marker + 10ms between chunk1-2 + 10ms between chunk2-3 + 10ms before end marker + 50ms post-end = 90ms
      await vi.advanceTimersByTimeAsync(100);
      await promise;

      // start + 3 body chunks (4+4+2) + end = 5 writes
      expect(mockPtyWrite).toHaveBeenCalledTimes(5);
      expect(mockPtyWrite.mock.calls[0][1]).toBe('\x1b[200~');
      expect(mockPtyWrite.mock.calls[1][1]).toBe('ABCD');
      expect(mockPtyWrite.mock.calls[2][1]).toBe('EFGH');
      expect(mockPtyWrite.mock.calls[3][1]).toBe('IJ');
      expect(mockPtyWrite.mock.calls[4][1]).toBe('\x1b[201~');
    });

    it('sends body as single write when it fits in one chunk', async () => {
      const promise = writeChunkedBracketedPaste('agent-2', 'hi', 256, 30, 50);
      await vi.advanceTimersByTimeAsync(150);
      await promise;
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
      expect(mockPtyWrite.mock.calls[1][1]).toBe('hi');
    });

    it('always delays after start marker and before end marker', async () => {
      const body = 'ABCDEF'; // 6 chars, chunkSize=3 → 2 chunks
      const chunkDelayMs = 20;
      const postEndMarkerDelayMs = 40;
      const promise = writeChunkedBracketedPaste('agent-2', body, 3, chunkDelayMs, postEndMarkerDelayMs);

      // At t=0: start marker written immediately
      expect(mockPtyWrite).toHaveBeenCalledTimes(1);
      expect(mockPtyWrite.mock.calls[0][1]).toBe('\x1b[200~');

      // At t=20ms: first chunk written (after post-start delay)
      await vi.advanceTimersByTimeAsync(chunkDelayMs);
      expect(mockPtyWrite).toHaveBeenCalledTimes(2);
      expect(mockPtyWrite.mock.calls[1][1]).toBe('ABC');

      // At t=40ms: second chunk written (after inter-chunk delay)
      await vi.advanceTimersByTimeAsync(chunkDelayMs);
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
      expect(mockPtyWrite.mock.calls[2][1]).toBe('DEF');

      // At t=60ms: end marker written (after pre-end delay)
      await vi.advanceTimersByTimeAsync(chunkDelayMs);
      expect(mockPtyWrite).toHaveBeenCalledTimes(4);
      expect(mockPtyWrite.mock.calls[3][1]).toBe('\x1b[201~');

      // At t=100ms: post-end-marker delay completes, function resolves
      await vi.advanceTimersByTimeAsync(postEndMarkerDelayMs);
      await promise;
    });

    it('still adds marker delays when body fits in a single write', async () => {
      // Even when body <= chunkSize, marker delays are applied
      const chunkDelayMs = 50;
      const postEndMarkerDelayMs = 80;
      const promise = writeChunkedBracketedPaste('agent-2', 'AB', 256, chunkDelayMs, postEndMarkerDelayMs);

      // At t=0: start marker written
      expect(mockPtyWrite).toHaveBeenCalledTimes(1);

      // At t=50ms: body written (after post-start delay)
      await vi.advanceTimersByTimeAsync(chunkDelayMs);
      expect(mockPtyWrite).toHaveBeenCalledTimes(2);
      expect(mockPtyWrite.mock.calls[1][1]).toBe('AB');

      // At t=100ms: end marker written (after pre-end delay)
      await vi.advanceTimersByTimeAsync(chunkDelayMs);
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
      expect(mockPtyWrite.mock.calls[2][1]).toBe('\x1b[201~');

      // At t=180ms: post-end-marker delay completes, function resolves
      await vi.advanceTimersByTimeAsync(postEndMarkerDelayMs);
      await promise;
    });

    it('post-end-marker delay prevents \\r from being folded into paste', async () => {
      // Simulates the real flow: writeChunkedBracketedPaste followed by submitAfterPaste
      // The post-end-marker delay ensures the promise doesn't resolve until
      // after the CLI has time to exit paste mode.
      const chunkDelayMs = 20;
      const postEndMarkerDelayMs = 100;
      const promise = writeChunkedBracketedPaste('agent-2', 'A\nB', 256, chunkDelayMs, postEndMarkerDelayMs);

      // Advance through chunk delays but NOT through post-end-marker delay
      // chunkDelay after start (20) + chunkDelay before end (20) = 40ms
      await vi.advanceTimersByTimeAsync(40);
      // End marker should be written
      expect(mockPtyWrite).toHaveBeenCalledTimes(3);
      expect(mockPtyWrite.mock.calls[2][1]).toBe('\x1b[201~');

      // Promise should NOT have resolved yet — post-end-marker delay still pending
      let resolved = false;
      promise.then(() => { resolved = true; });
      await vi.advanceTimersByTimeAsync(0); // flush microtasks
      expect(resolved).toBe(false);

      // After post-end-marker delay, promise resolves — safe to send \r
      await vi.advanceTimersByTimeAsync(postEndMarkerDelayMs);
      await promise;
    });
  });

  describe('Dispatcher wake and sleep (#2577)', () => {
    const toTarget = makeBinding({
      agentId: 'dispatcher-1', targetId: 'orch-1', targetKind: 'agent',
      label: 'boss', agentName: 'Dispatcher', targetName: 'boss', projectName: 'myapp',
    });
    const back = makeBinding({
      agentId: 'orch-1', targetId: 'dispatcher-1', targetKind: 'agent',
      label: 'Dispatcher', agentName: 'boss', targetName: 'Dispatcher', projectName: 'myapp',
    });
    const ok = { content: [{ type: 'text' as const, text: '{}' }] };
    const suffixes = (agentId: string) => getScopedToolList(agentId).map((t) => t.name.split('__').pop());

    beforeEach(() => {
      vi.spyOn(dispatcher, 'isDispatcherAgentId').mockImplementation((id) => id === 'dispatcher-1');
      lifecycle.sleepAgent.mockReset().mockResolvedValue(ok);
      lifecycle.wakeWiredAgent.mockReset().mockResolvedValue(ok);
      _resetDispatcherGateForTesting();
      setDispatcherAgent('dispatcher-1', true);
      bindingManager.bind('dispatcher-1', {
        targetId: 'orch-1', targetKind: 'agent', label: 'boss', agentName: 'Dispatcher', targetName: 'boss', projectName: 'myapp',
      });
      bindingManager.bind('orch-1', {
        targetId: 'dispatcher-1', targetKind: 'agent', label: 'Dispatcher', agentName: 'boss', targetName: 'Dispatcher', projectName: 'myapp',
      });
    });

    afterEach(() => { vi.restoreAllMocks(); _resetDispatcherGateForTesting(); });

    it('are registered in the dispatcher group: the Dispatcher sees them by target state', () => {
      expect(suffixes('dispatcher-1')).toEqual(['preview_provider', 'change_provider', 'send_message', 'get_status', 'wake_agent']);
      mockAgentRegistryGet.mockImplementation((id: string) => (id === 'orch-1' ? { runtime: 'chat' } : undefined));
      invalidateToolListCache();
      expect(suffixes('dispatcher-1')).toContain('sleep_agent');
      expect(suffixes('dispatcher-1')).not.toContain('wake_agent');
    });

    it('keeps provider, context and message controls unavailable for an unconnected target despite configure ANY Ask first', async () => {
      const disconnected = bindingManager.getBindingsForAgent('dispatcher-1').find(b => b.targetId === 'orch-1')!;
      bindingManager.unbind('dispatcher-1', 'orch-1');
      for (const suffix of ['change_provider', 'preview_provider', 'clear_agent', 'compact_agent', 'send_message', 'wake_agent', 'sleep_agent']) {
        const name = buildToolName(disconnected, suffix);
        expect(getScopedToolList('dispatcher-1').map((tool) => tool.name)).not.toContain(name);
        expect((await callTool('dispatcher-1', name, { provider: 'claude-code', expectedState: 'old' })).isError).toBe(true);
      }
    });

    it('are not listed for a caller that is not the Dispatcher', () => {
      expect(suffixes('agent-1')).not.toContain('preview_provider');
      expect(suffixes('agent-1')).not.toContain('change_provider');
      expect(suffixes('agent-1')).not.toContain('sleep_agent');
      expect(suffixes('agent-1')).not.toContain('wake_agent');
    });

    it.each([false, true])('keeps the ordinary provider handler four-argument invocation (change=%s)', async (change) => {
      vi.spyOn(agentGrants, 'getAgentGrantChanges').mockReturnValue({ changes: [
        { action: 'agent.configure', target: { kind: 'any' }, mode: 'allow' },
      ] });
      const control = await import('../../dispatcher-provider-control');
      const native = vi.spyOn(control, 'dispatcherProviderControl').mockResolvedValue({ status: 'preview' } as never);
      const args = { provider: 'codex-cli', ...(change && { expectedState: 'reviewed' }) };
      const result = await callTool('dispatcher-1', agentToolName(toTarget, change ? 'change_provider' : 'preview_provider'), args);
      expect(result.isError).toBeFalsy();
      expect(native).toHaveBeenCalledExactlyOnceWith('dispatcher-1', 'orch-1', change, args);
    });

    it.each([false, true])('accepts optional v2 contractVersion, model and effort (including null) on provider tools (change=%s, #4765)', async (change) => {
      vi.spyOn(agentGrants, 'getAgentGrantChanges').mockReturnValue({ changes: [
        { action: 'agent.configure', target: { kind: 'any' }, mode: 'allow' },
      ] });
      const control = await import('../../dispatcher-provider-control');
      const native = vi.spyOn(control, 'dispatcherProviderControl').mockResolvedValue({ status: change ? 'changed' : 'preview' } as never);
      const suffix = change ? 'change_provider' : 'preview_provider';
      for (const extra of [
        { contractVersion: 2, model: 'gpt-5.4', effort: 'high' },
        { contractVersion: 2, model: null, effort: null },
        { contractVersion: 2, withoutContext: true },
      ]) {
        native.mockClear();
        const args = { provider: 'codex-cli', ...(change && { expectedState: 'reviewed' }), ...extra };
        const result = await callTool('dispatcher-1', agentToolName(toTarget, suffix), args);
        expect(result.isError, JSON.stringify(result)).toBeFalsy();
        expect(native).toHaveBeenCalledExactlyOnceWith('dispatcher-1', 'orch-1', change, args);
      }
    });

    it.each(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'])('forwards v2 preview_provider and change_provider across %s with model/effort and provenance (#5886)', async (targetProvider) => {
      vi.spyOn(agentGrants, 'getAgentGrantChanges').mockReturnValue({ changes: [
        { action: 'agent.configure', target: { kind: 'any' }, mode: 'allow' },
      ] });
      const control = await import('../../dispatcher-provider-control');
      const native = vi.spyOn(control, 'dispatcherProviderControl').mockResolvedValue({ status: 'changed', savedProvider: targetProvider } as never);
      const previewArgs = { provider: targetProvider, contractVersion: 2, model: 'target-model', effort: 'high' };
      const previewRes = await callTool('dispatcher-1', agentToolName(toTarget, 'preview_provider'), previewArgs);
      expect(previewRes.isError, JSON.stringify(previewRes)).toBeFalsy();
      expect(native).toHaveBeenCalledWith('dispatcher-1', 'orch-1', false, previewArgs);

      const changeArgs = { ...previewArgs, expectedState: 'reviewed-token', reason: 'quota_exhausted', bootstrap: true };
      const changeRes = await callTool('dispatcher-1', agentToolName(toTarget, 'change_provider'), changeArgs);
      expect(changeRes.isError, JSON.stringify(changeRes)).toBeFalsy();
      expect(native).toHaveBeenCalledWith('dispatcher-1', 'orch-1', true, changeArgs);
    });

    it('forwards requireHandoff and handoffId on preview_provider and change_provider (#5886)', async () => {
      vi.spyOn(agentGrants, 'getAgentGrantChanges').mockReturnValue({ changes: [
        { action: 'agent.configure', target: { kind: 'any' }, mode: 'allow' },
      ] });
      const control = await import('../../dispatcher-provider-control');
      const native = vi.spyOn(control, 'dispatcherProviderControl').mockResolvedValue({ status: 'changed', savedProvider: 'codex-cli' } as never);

      const previewArgs = {
        provider: 'codex-cli',
        contractVersion: 2,
        model: 'gpt-5.4',
        effort: 'high',
        requireHandoff: true,
        handoffId: 'handoff-123',
      };
      const previewRes = await callTool('dispatcher-1', agentToolName(toTarget, 'preview_provider'), previewArgs);
      expect(previewRes.isError, JSON.stringify(previewRes)).toBeFalsy();
      expect(native).toHaveBeenCalledWith('dispatcher-1', 'orch-1', false, previewArgs);

      const changeArgs = { ...previewArgs, expectedState: 'reviewed-token', reason: 'manual_handoff' };
      const changeRes = await callTool('dispatcher-1', agentToolName(toTarget, 'change_provider'), changeArgs);
      expect(changeRes.isError, JSON.stringify(changeRes)).toBeFalsy();
      expect(native).toHaveBeenCalledWith('dispatcher-1', 'orch-1', true, changeArgs);
    });

    it.each([
      ['terminal_context_unverified', 'Not moved. In Terminal view, Clubhouse can’t confirm the agent gets its saved context. If Chat is available, switch the agent’s View to Chat in its settings and try again. Or ask the Dispatcher to move it without saved context.', true],
      ['terminal_context_held', 'Not moved. Messages may be waiting for this agent. Ask the Dispatcher to wake it to deliver them. Let it finish, put it to sleep, then try again. If the saved queue is damaged, Clubhouse can’t repair it in the app.', false],
      ['terminal_context_pending', 'Not moved. An earlier move still has saved context waiting for this agent. Don’t start it from the app first. If Chat is available, switch its View to Chat in its settings. Ask the Dispatcher to check whether it can wake the agent in a fresh session to deliver the context.', false],
      ['terminal_context_unreadable', 'Not moved. Clubhouse couldn’t check the saved handoff on the agent’s computer. Keep the files there and ask for help before trying again.', false],
      ['terminal_context_phone', 'Not moved. Clubhouse can’t confirm the agent gets its saved context in Terminal view. You can’t skip it from your phone. If Chat is available, switch the agent’s View to Chat in its settings on the computer it runs on, then try again.', false],
    ] as const)('shows the safe choice for %s without returning arbitrary error text', async (code, message, canMoveWithoutContext) => {
      vi.spyOn(agentGrants, 'getAgentGrantChanges').mockReturnValue({ changes: [
        { action: 'agent.configure', target: { kind: 'any' }, mode: 'allow' },
      ] });
      const { MobileControlError } = await import('../../mobile-control');
      const control = await import('../../dispatcher-provider-control');
      vi.spyOn(control, 'dispatcherProviderControl').mockRejectedValueOnce(
        new MobileControlError(code, 409, 'rejected', 'private diagnostic'),
      );
      const result = await callTool('dispatcher-1', agentToolName(toTarget, 'change_provider'), { provider: 'codex-cli', expectedState: 'tok' });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text!)).toEqual({ status: 'blocked', code, message, canMoveWithoutContext });
    });

    it('preserves structured transition diagnostics from v2 provider errors (#4765)', async () => {
      vi.spyOn(agentGrants, 'getAgentGrantChanges').mockReturnValue({ changes: [
        { action: 'agent.configure', target: { kind: 'any' }, mode: 'allow' },
      ] });
      const { MobileControlError } = await import('../../mobile-control');
      const control = await import('../../dispatcher-provider-control');
      vi.spyOn(control, 'dispatcherProviderControl').mockRejectedValueOnce(
        new MobileControlError('managed_preparation_retained', 409, 'failed', 'Native preparation may remain.', {
          transition: { status: 'not_applied', persisted: false, savedUnchanged: true, nativePreparation: 'may_remain' },
        }),
      );
      const result = await callTool('dispatcher-1', agentToolName(toTarget, 'change_provider'), { provider: 'codex-cli', expectedState: 'tok', contractVersion: 2 });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text!)).toEqual({
        status: 'blocked',
        code: 'managed_preparation_retained',
        transition: { status: 'not_applied', persisted: false, savedUnchanged: true, nativePreparation: 'may_remain' },
      });
    });

    it('get_status surfaces bounded pending approvals, questions, and queued message counts for running chat agents (#4765)', async () => {
      mockAgentRegistryGet.mockImplementation((id: string) => (id === 'orch-1' ? { runtime: 'chat', orchestrator: 'claude-code' } : undefined));
      const lookup = vi.spyOn(runtimes, 'getAgentRuntime').mockImplementation((id: string) => (id === 'orch-1' ? {
        kind: 'chat',
        getState: () => 'waiting_permission',
        getPendingSnapshot: () => ({
          pendingPermissionIds: ['p1'],
          pendingQuestionIds: ['q1', 'q2'],
          queuedMessages: [{ messageId: 'm1', source: 'user', queuedAt: 10, text: 'PRIVATE-MESSAGE-TEXT' }],
          hasActiveTurn: true,
        }),
      } as unknown as AgentRuntime : undefined));
      try {
        const res = await callTool('dispatcher-1', agentToolName(toTarget, 'get_status'), {});
        expect(res.isError).toBeFalsy();
        const body = JSON.parse(res.content[0].text!);
        expect(body).toMatchObject({
          status: 'running',
          turnState: 'waiting_permission',
          pendingApprovalCount: 1,
          pendingQuestionCount: 2,
          queuedMessages: 1,
        });
        expect(res.content[0].text).not.toContain('PRIVATE-MESSAGE-TEXT');
      } finally {
        lookup.mockRestore();
      }
    });

    it('MCP05 threads only the main-owned recipient admission and throwing authorization callbacks', async () => {
      let allowed = true;
      const locate = vi.fn();
      remoteWakeAdmission.capture.mockReturnValueOnce(Object.assign(() => allowed, { locate }));
      await callTool('dispatcher-1', agentToolName(toTarget, 'wake_agent'), { message: 'Task', admission: true, authorize: true, locate: true });
      const request = lifecycle.wakeWiredAgent.mock.calls[0][0];
      expect(request.locate).toBe(locate);
      expect(remoteWakeAdmission.capture).toHaveBeenCalledWith('orch-1', 'wake_agent', expect.objectContaining({ message: 'Task' }));
      expect(request.admission()).toBe(true);
      await expect(request.authorize()).resolves.toBeUndefined();
      allowed = false;
      expect(request.admission()).toBe(false);
      await expect(request.authorize()).rejects.toThrow('revoked');
    });

    it('wake_agent tags the message like send_message, with reply instructions', async () => {
      await callTool('dispatcher-1', agentToolName(toTarget, 'wake_agent'), { message: 'ship it' });
      const request = lifecycle.wakeWiredAgent.mock.calls[0][0];
      expect(request).toMatchObject({ callerId: 'dispatcher-1', targetId: 'orch-1', targetName: 'boss' });
      expect(request.mission).toMatch(/^\[TASK:t_\w+\] \[FROM:Dispatcher\] ship it/);
      expect(request.mission).toContain(agentToolName(back, 'send_message'));
      expect(request.missionRouted).toEqual([{ sender: { agentId: 'dispatcher-1', name: 'Dispatcher' }, text: 'ship it' }]);
    });

    it('wake_agent without a message sends no first prompt', async () => {
      await callTool('dispatcher-1', agentToolName(toTarget, 'wake_agent'), {});
      expect(lifecycle.wakeWiredAgent.mock.calls[0][0].mission).toBeUndefined();
    });

    it.each([[{}, false], [{ force: true }, true], [{ force: false }, false]])('sleep_agent %j passes force %s', async (args, force) => {
      await callTool('dispatcher-1', agentToolName(toTarget, 'sleep_agent'), args);
      expect(lifecycle.sleepAgent).toHaveBeenCalledWith({ callerId: 'dispatcher-1', targetId: 'orch-1', targetName: 'boss', force });
    });

    it('sleeping hints point the Dispatcher at wake_agent', async () => {
      const status = JSON.parse((await callTool('dispatcher-1', agentToolName(toTarget, 'get_status'), {})).content[0].text!);
      expect(status.message).toContain('wake_agent');
      expect(status.message).not.toContain('group project');
      const refused = await callTool('dispatcher-1', agentToolName(toTarget, 'send_message'), { message: 'hi' });
      expect(refused.content[0].text).toContain('Call its wake_agent tool');
    });

    it('sleeping hints stay on Clubhouse for other callers', async () => {
      bindingManager.bind('agent-1', { targetId: 'orch-1', targetKind: 'agent', label: 'boss', targetName: 'boss', projectName: 'myapp' });
      const status = JSON.parse((await callTool('agent-1', agentToolName({ ...toTarget, agentId: 'agent-1' }, 'get_status'), {})).content[0].text!);
      expect(status.message).toContain('Start it from Clubhouse');
      const refused = await callTool('agent-1', agentToolName({ ...toTarget, agentId: 'agent-1' }, 'send_message'), { message: 'hi' });
      expect(refused.content[0].text).toContain('Start it from Clubhouse');
    });
  });

  describe('an agent messaging the Dispatcher (#3037)', () => {
    const toDispatcher = makeBinding({
      agentId: 'agent-1', targetId: 'disp', targetKind: 'agent',
      label: 'Dispatcher', agentName: 'mega-camel', targetName: 'Dispatcher', projectName: 'myapp',
    });

    beforeEach(() => {
      setDispatcherIdLookup((id) => id === 'disp');
      dispatcherDelivery.isDispatcherTarget.mockImplementation((id: string) => id === 'disp');
      dispatcherDelivery.deliverToDispatcher.mockReset().mockResolvedValue({ delivered: true, woke: true });
      bindingManager.bind('agent-1', {
        targetId: 'disp', targetKind: 'agent', label: 'Dispatcher', agentName: 'mega-camel', targetName: 'Dispatcher', projectName: 'myapp',
      });
      // The Dispatcher is asleep: nothing registered for it.
      mockAgentRegistryGet.mockImplementation((id: string) => (id === 'agent-2' ? { runtime: 'pty' } : undefined));
    });

    afterEach(() => { dispatcherDelivery.isDispatcherTarget.mockReset().mockReturnValue(false); setDispatcherIdLookup(null); _resetDispatcherGateForTesting(); });

    it.each([false, true])('reports a Dispatcher send with Restart uncertainty (paired: %s)', async paired => {
      dispatcherDelivery.deliverToDispatcher.mockRejectedValueOnce(Object.assign(new Error('old send'), { code: 'chat_input_outcome_unknown' }));
      if (paired) remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
      try {
        const result = paired
          ? await runAgentToolForRemoteCaller('send_message', 'disp', 'sender@peer', { message: 'hi' })
          : await callTool('agent-1', agentToolName(toDispatcher, 'send_message'), { message: 'hi' });
        expect(result.isError).toBe(true); expect(result.content[0].text).toMatch(/^Delivery unknown\./);
        if (paired) expect(result).toMatchObject({ annexDelivery: { state: 'indeterminate', reason: 'runtime_restarted' } });
        else expect(result).not.toHaveProperty('annexDelivery');
        expect(dispatcherDelivery.deliverToDispatcher).toHaveBeenCalledTimes(1);
      } finally { remoteCaller.value = undefined; }
    });

    it.each(['send_message', 'send_file'] as const)('%s from a linked computer whose pairing is not current neither wakes nor reaches the Dispatcher', async tool => {
      const unlink = setFederationMessageLookup(() => ({ enabled: true } as unknown as ReturnType<Parameters<typeof setFederationMessageLookup>[0]>));
      remoteCaller.value = { name: 'Scout', machineName: 'Studio', agentId: 'sender', machineId: 'studio' };
      pairing.current = false;
      try {
        for (const registered of [false, true]) {
          // Asleep first, then running: a running Dispatcher takes nothing from it either.
          mockAgentRegistryGet.mockImplementation((id: string) => (registered && id === 'disp' ? { runtime: 'pty' } : undefined));
          const result = await runAgentToolForRemoteCaller(tool, 'disp', 'sender@studio', { message: 'hi', content: 'hi' });
          expect(result).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'authorization_revoked' } });
          expect(result.content[0].text).toContain('still paired');
        }
        expect(dispatcherDelivery.deliverToDispatcher).not.toHaveBeenCalled();
        expect(mockWriteFile).not.toHaveBeenCalled();
        // Still allowed: the same caller once its pairing is current.
        pairing.current = true;
        expect(await runAgentToolForRemoteCaller(tool, 'disp', 'sender@studio', { message: 'hi', content: 'hi' })).toMatchObject({ annexDelivery: { state: 'delivered' } });
        expect(dispatcherDelivery.deliverToDispatcher).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ wakeAsReceiver: true, admission: expect.any(Function) }));
      } finally { pairing.current = true; unlink(); remoteCaller.value = undefined; }
    });

    it('keeps an interrupted wake message unknown instead of claiming it was not delivered', async () => {
      bindingManager.setDisabledTools('agent-1', 'disp', [], ['wake_agent']);
      dispatcherDelivery.wakeDispatcher.mockRejectedValueOnce(Object.assign(new Error('old prompt'), { code: 'chat_input_outcome_unknown' }));
      const result = await callTool('agent-1', agentToolName(toDispatcher, 'wake_agent'), { message: 'hi' });
      expect(result.isError).toBe(true); expect(result.content[0].text).toMatch(/^Delivery unknown\./);
      expect(result.content[0].text).not.toContain('not delivered'); expect(dispatcherDelivery.wakeDispatcher).toHaveBeenCalledOnce();
    });

    it.each([undefined, 'ship it'])('wake_agent reaches the Dispatcher wake with message %s (#3465)', async (message) => {
      bindingManager.setDisabledTools('agent-1', 'disp', [], ['wake_agent']);
      dispatcherDelivery.wakeDispatcher.mockResolvedValue({ content: [{ type: 'text', text: '{"status":"running"}' }] });
      const result = await callTool('agent-1', agentToolName(toDispatcher, 'wake_agent'), message ? { message } : {});
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      expect(dispatcherDelivery.wakeDispatcher).toHaveBeenCalledWith(expect.objectContaining({
        callerId: 'agent-1', targetId: 'disp', mission: message ? expect.stringContaining(message) : undefined,
      }));
      expect(lifecycle.wakeWiredAgent).not.toHaveBeenCalled();
    });

    it.each(['off', 'ask'] as const)('wake_agent respects agent.wake set to %s (#3465)', async (mode) => {
      bindingManager.setDisabledTools('agent-1', 'disp', [], ['wake_agent']);
      vi.spyOn(agentGrants, 'getAgentGrantChanges').mockReturnValue({
        changes: [{ action: 'agent.wake', target: { kind: 'connected', onlyDispatcher: true }, mode }],
      });
      const approval = vi.spyOn(askFirst, 'askFirst').mockResolvedValue({ kind: 'asked', text: 'Awaiting approval.' });
      const result = await callTool('agent-1', agentToolName(toDispatcher, 'wake_agent'), {});
      expect(result.isError).toBe(true);
      expect(dispatcherDelivery.wakeDispatcher).not.toHaveBeenCalled();
      if (mode === 'ask') expect(approval).toHaveBeenCalled();
      else expect(approval).not.toHaveBeenCalled();
    });

    it('send_message to a sleeping Dispatcher hands the tagged message to the delivery, which wakes it', async () => {
      const toolName = agentToolName(toDispatcher, 'send_message');
      const result = await callTool('agent-1', toolName, { message: 'checkout is fixed', task_id: 'fix1' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Message sent to Dispatcher. task_id=fix1');
      expect(result.content[0].text).toContain('Dispatcher was asleep and was woken to take it.');
      expect(dispatcherDelivery.deliverToDispatcher).toHaveBeenCalledWith({
        senderId: 'agent-1', targetId: 'disp', targetName: 'Dispatcher',
        text: '[TASK:fix1] [FROM:mega-camel@myapp] checkout is fixed',
        routed: [{ sender: { agentId: 'agent-1', name: 'mega-camel' }, text: 'checkout is fixed' }],
        taskId: 'fix1', submit: true, toolName, args: { message: 'checkout is fixed', task_id: 'fix1' },
      });
      expect(mockPtyWrite).not.toHaveBeenCalled();
    });

    it('a running Dispatcher gets the message the same way, with no wake note', async () => {
      dispatcherDelivery.deliverToDispatcher.mockResolvedValue({ delivered: true, woke: false });
      const result = await callTool('agent-1', agentToolName(toDispatcher, 'send_message'), { message: 'hi', force_submit: false });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).not.toContain('was asleep');
      expect(result.content[0].text).toContain('force_submit=false');
      expect(dispatcherDelivery.deliverToDispatcher.mock.calls[0][0]).toMatchObject({ submit: false });
    });

    it('a Dispatcher that fails to start comes back to the sender as an error', async () => {
      dispatcherDelivery.deliverToDispatcher.mockResolvedValue({
        delivered: false, text: 'Dispatcher is asleep and could not be started, so the message was not delivered. Failed to wake agent: boom',
      });
      const result = await callTool('agent-1', agentToolName(toDispatcher, 'send_message'), { message: 'hi' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Dispatcher is asleep and could not be started, so the message was not delivered. Failed to wake agent: boom');
    });

    it('a delivery that throws is reported, not thrown', async () => {
      dispatcherDelivery.deliverToDispatcher.mockRejectedValue(new Error('pipe closed'));
      const result = await callTool('agent-1', agentToolName(toDispatcher, 'send_message'), { message: 'hi' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Failed to send message: pipe closed');
    });

    it('get_status on a sleeping Dispatcher says a message wakes it, not to start it first', async () => {
      const status = JSON.parse((await callTool('agent-1', agentToolName(toDispatcher, 'get_status'), {})).content[0].text!);
      expect(status).toMatchObject({ status: 'sleeping', running: false });
      expect(status.message).toBe('Agent is sleeping. send_message wakes it and delivers the message.');
      expect(dispatcherDelivery.sleepingDispatcherHint).toHaveBeenCalledWith('agent-1');
    });

    it('other agents are unaffected: a sleeping one still says to start it', async () => {
      mockAgentRegistryGet.mockReturnValue(undefined);
      const result = await callTool('agent-1', agentToolName(sourceBinding, 'send_message'), { message: 'hi' });
      expect(result.content[0].text).toContain('Start it from Clubhouse');
      expect(dispatcherDelivery.deliverToDispatcher).not.toHaveBeenCalled();
    });
  });

  describe('a client that lists every connection tool (#2603)', () => {
    const wire = makeBinding({
      agentId: 'dispatcher', targetId: 'target', targetKind: 'agent',
      label: 'Boss', agentName: 'Dispatcher', targetName: 'boss', projectName: 'app',
    });
    const call = (suffix: string, args: Record<string, unknown> = {}) => callTool('dispatcher', agentToolName(wire, suffix), args);

    beforeEach(() => {
      setDispatcherAgent('dispatcher', true);
      bindingManager.bind('dispatcher', wire);
      mockAgentRegistryGet.mockImplementation((id: string) => (id === 'dispatcher' ? { orchestrator: 'codex-cli' } : undefined));
      mockGetProvider.mockImplementation((id: string) => ({
        getCapabilities: () => ({
          ignoresToolListChanged: id === 'codex-cli' || id === 'antigravity-cli',
          prefersCallWireTool: id === 'antigravity-cli',
        }),
        getPasteSubmitTiming: () => ({ initialDelayMs: 500, retryDelayMs: 300, finalCheckDelayMs: 250, chunkSize: 512, chunkDelayMs: 50, postEndMarkerDelayMs: 150 }),
      }));
      lifecycle.sleepAgent.mockReset();
      lifecycle.wakeWiredAgent.mockReset();
    });

    afterEach(() => _resetDispatcherGateForTesting());

    it('lists them all for a sleeping target', () => {
      const suffixes = getScopedToolList('dispatcher').filter((t) => t.name.startsWith('clubhouse__')).map((t) => t.name.split('__').pop());
      expect(suffixes).toEqual(expect.arrayContaining([
        'send_message', 'get_status', 'read_output', 'check_connectivity', 'send_file', 'clear_agent', 'compact_agent', 'wake_agent', 'sleep_agent',
      ]));
    });

    it.each([
      ['send_message', { message: 'hi' }, 'sending messages'],
      ['read_output', {}, 'reading output'],
      ['check_connectivity', {}, 'checking connectivity'],
      ['send_file', { content: 'x' }, 'sending files'],
      ['clear_agent', {}, 'clearing context'],
      ['compact_agent', {}, 'compacting context'],
    ])('%s on a sleeping target says to call wake_agent', async (suffix, args, action) => {
      const result = await call(suffix, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(`Agent target is sleeping. Call its wake_agent tool before ${action}.`);
      expect(mockMkdir).not.toHaveBeenCalled();
    });

    it('get_status on a sleeping target reports it and points at wake_agent', async () => {
      const status = JSON.parse((await call('get_status')).content[0].text as string);
      expect(status).toMatchObject({ status: 'sleeping', running: false });
      expect(status.message).toContain('wake_agent');
    });

    it('wake_agent and sleep_agent reach the handlers in either state', async () => {
      lifecycle.wakeWiredAgent.mockResolvedValue({ content: [{ type: 'text', text: 'already_running' }] });
      lifecycle.sleepAgent.mockResolvedValue({ content: [{ type: 'text', text: 'already_sleeping' }] });
      expect((await call('wake_agent')).content[0].text).toBe('already_running');
      expect((await call('sleep_agent')).content[0].text).toBe('already_sleeping');
      expect(lifecycle.wakeWiredAgent).toHaveBeenCalledWith(expect.objectContaining({ callerId: 'dispatcher', targetId: 'target' }));
      expect(lifecycle.sleepAgent).toHaveBeenCalledWith(expect.objectContaining({ callerId: 'dispatcher', targetId: 'target', force: false }));
    });

    it('send_message from the first list works after the target wakes, repeatedly', async () => {
      const listed = getScopedToolList('dispatcher').map((t) => t.name);
      const sendTool = agentToolName(wire, 'send_message');
      expect(listed).toContain(sendTool);

      mockAgentRegistryGet.mockImplementation((id: string) =>
        id === 'dispatcher' ? { orchestrator: 'codex-cli' } : { runtime: 'pty', orchestrator: 'claude-code' });

      for (const message of ['message one', 'message two']) {
        const result = await sendMessage('dispatcher', sendTool, { message });
        expect(result.isError).toBeUndefined();
      }
      const written = mockPtyWrite.mock.calls.map(([, data]) => data).join('');
      expect(written).toContain('message one');
      expect(written).toContain('message two');
    });

    describe('call_wire_tool', () => {
      const via = (target: string, tool: string, args?: Record<string, unknown>) =>
        callTool('dispatcher', 'call_wire_tool', { target, tool, ...(args && { arguments: args }) });

      it('reaches a connection added after the session listed its tools', async () => {
        const first = getScopedToolList('dispatcher').map((t) => t.name);
        expect(first).toContain('call_wire_tool');
        const late = makeBinding({ agentId: 'dispatcher', targetId: 'late', targetKind: 'agent', label: 'Late', targetName: 'late', projectName: 'app' });
        bindingManager.bind('dispatcher', late);
        expect(first).not.toContain(agentToolName(late, 'get_status'));

        const status = JSON.parse((await via('late', 'get_status')).content[0].text as string);
        expect(status.status).toBe('sleeping');
        expect((await via('late', 'send_message', { message: 'hi' })).content[0].text).toContain('wake_agent');
      });

      it('validates the inner tool\'s arguments', async () => {
        const result = await via('target', 'send_message');
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe('Missing required argument: message');
      });

      it('lists the caller\'s connections when it has none to that target', async () => {
        const result = await via('stranger', 'get_status');
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe('You have no connection to stranger. Your connections: boss (target).');
      });

      it('refuses a tool turned off on the connection', async () => {
        bindingManager.setDisabledTools('dispatcher', 'target', ['send_message']);
        const result = await via('target', 'send_message', { message: 'hi' });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe('send_message is turned off on this connection.');
        expect(refusalReasonOf(result)).toBe('tool_denied');
      });

      it('refuses an unknown tool, and itself', async () => {
        expect((await via('target', 'no_such_tool')).content[0].text).toBe('Unknown tool action: no_such_tool');
        expect((await via('target', 'call_wire_tool')).content[0].text).toBe('Unknown tool action: call_wire_tool');
      });

      it('is not listed for, and refuses, a CLI that refreshes', async () => {
        mockAgentRegistryGet.mockImplementation((id: string) => (id === 'dispatcher' ? { orchestrator: 'claude-code' } : undefined));
        expect(getScopedToolList('dispatcher').map((t) => t.name)).not.toContain('call_wire_tool');
        const result = await via('target', 'get_status');
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('refreshes its tool list');
      });
    });

    it('tells a target on such a CLI how to reply if it lacks the reply tool', async () => {
      const reply = (agent: { runtime: string; orchestrator: string }) => {
        mockPtyWrite.mockClear();
        mockAgentRegistryGet.mockImplementation(() => agent);
        return sendMessage('dispatcher', agentToolName(wire, 'send_message'), { message: 'hi', task_id: 'reply-1' })
          .then(() => mockPtyWrite.mock.calls.map(([, data]) => data).join(''));
      };
      bindingManager.bind('target', makeBinding({ agentId: 'target', targetId: 'dispatcher', targetKind: 'agent', label: 'D', targetName: 'Dispatcher' }));

      const codexReply = await reply({ runtime: 'pty', orchestrator: 'codex-cli' });
      expect(codexReply).toContain('use call_wire_tool with target="dispatcher" and tool="send_message"');
      expect(codexReply).toContain('clubhouse__');

      const claudeReply = await reply({ runtime: 'pty', orchestrator: 'claude-code' });
      expect(claudeReply).not.toContain('call_wire_tool');
      expect(claudeReply).toContain('clubhouse__');

      // Antigravity leaves per-connection wire tools disabled, so direct it
      // straight to call_wire_tool without naming clubhouse__* (#5887).
      const agyReply = await reply({ runtime: 'pty', orchestrator: 'antigravity-cli' });
      expect(agyReply).toContain('Reply to Dispatcher via tool "call_wire_tool" with target="dispatcher", tool="send_message", and arguments={"message": "...", "task_id": "reply-1"}.');
      expect(agyReply).toContain('Prefix your response with TASK_RESULT:reply-1.');
      expect(agyReply).not.toContain('clubhouse__');
    });

    it('exposes and routes call_wire_tool for an Antigravity caller (#5887)', async () => {
      mockAgentRegistryGet.mockImplementation((id: string) => (id === 'dispatcher' ? { orchestrator: 'antigravity-cli' } : undefined));
      expect(getScopedToolList('dispatcher').map((t) => t.name)).toContain('call_wire_tool');
      const status = JSON.parse((await callTool('dispatcher', 'call_wire_tool', { target: 'target', tool: 'get_status' })).content[0].text as string);
      expect(status.status).toBe('sleeping');
    });
  });

  describe('Dispatcher sender label (#2548)', () => {
    // The two directions of a Dispatcher <-> orchestrator pair, as
    // dispatcher-wire-source's pairBindings builds them: both carry the
    // orchestrator's project.
    const toOrchestrator = makeBinding({
      agentId: 'dispatcher-1', targetId: 'orch-1', targetKind: 'agent',
      label: 'boss', agentName: 'Dispatcher', targetName: 'boss', projectName: 'myapp',
    });
    const toDispatcher = makeBinding({
      agentId: 'orch-1', targetId: 'dispatcher-1', targetKind: 'agent',
      label: 'Dispatcher', agentName: 'boss', targetName: 'Dispatcher', projectName: 'myapp',
    });

    beforeEach(() => {
      vi.spyOn(dispatcher, 'isDispatcherAgentId').mockImplementation((id) => id === 'dispatcher-1');
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      for (const b of [toOrchestrator, toDispatcher]) {
        const { agentId, ...rest } = b;
        bindingManager.bind(agentId, rest);
      }
      setDispatcherAgent('dispatcher-1', true);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      _resetDispatcherGateForTesting();
    });

    it('keeps the orchestrator project in the Dispatcher tool names', () => {
      const names = getScopedToolList('dispatcher-1').map(t => t.name);
      expect(names).toContain(agentToolName(toOrchestrator, 'send_message'));
      expect(agentToolName(toOrchestrator, 'send_message')).toMatch(/^clubhouse__[A-Za-z0-9_]+_[a-z0-9]{25}_[a-z0-9]+__send_message$/);
    });

    it('labels controller messages without changing the reply tool', async () => {
      vi.spyOn(dispatcher, 'dispatcherDisplayName').mockReturnValue('Rosie');
      const result = await sendMessage('dispatcher-1', agentToolName(toOrchestrator, 'send_message'), { message: 'hi', task_id: 'd1' });
      expect(result.isError).toBeFalsy();
      // Two-way pairs add reply instructions, so the message goes as a bracketed paste.
      expect(mockPtyWrite.mock.calls[0][0]).toBe('orch-1');
      expect(mockPtyWrite.mock.calls.map(c => c[1]).join('')).not.toContain('Dispatcher@');
      expect(mockPtyWrite.mock.calls.map(c => c[1]).join('')).toContain('[TASK:d1] [FROM:Rosie] hi');
      expect(mockPtyWrite.mock.calls.map(c => c[1]).join('')).toContain(`Reply to Rosie via tool "${agentToolName(toDispatcher, 'send_message')}"`);
    });

    it('labels an orchestrator message to the Dispatcher with its project', async () => {
      vi.spyOn(dispatcher, 'dispatcherDisplayName').mockReturnValue('Rosie');
      const result = await sendMessage('orch-1', agentToolName(toDispatcher, 'send_message'), { message: 'hi', task_id: 'd2' });
      expect(result.isError).toBeFalsy();
      // Two-way pairs add reply instructions, so the message goes as a bracketed paste.
      expect(mockPtyWrite.mock.calls[0][0]).toBe('dispatcher-1');
      expect(mockPtyWrite.mock.calls.map(c => c[1]).join('')).toContain('[TASK:d2] [FROM:boss@myapp] hi');
      expect(result.content[0].text).toContain('Message sent to Rosie.');
      expect(agentToolName(toDispatcher, 'send_message')).toMatch(/^clubhouse__[A-Za-z0-9_]+_[a-z0-9]{25}_[a-z0-9]+__send_message$/);
    });

    it('labels controller file notices', async () => {
      const promise = callTool('dispatcher-1', agentToolName(toOrchestrator, 'send_file'), { content: 'x', task_id: 'd3' });
      await vi.advanceTimersByTimeAsync(600);
      const result = await promise;
      expect(result.isError).toBeFalsy();
      expect(mockPtyWrite.mock.calls[0][1]).toContain('[FROM:Dispatcher] File delivered');
      expect(mockPtyWrite.mock.calls[0][1]).not.toContain('Dispatcher@');
    });

    it('preserves the physical sender id in chat message and file metadata', async () => {
      const receive = vi.fn().mockResolvedValue({ delivery: 'prompt' });
      registerChatRuntime({ agentId: 'orch-1', kind: 'chat', isRunning: () => true, getState: () => 'idle', sendMessage: receive } as unknown as AgentRuntime);
      try {
        expect((await callTool('dispatcher-1', agentToolName(toOrchestrator, 'send_message'), { message: 'hi', task_id: 'chat-message' })).isError).toBeFalsy();
        expect(receive).toHaveBeenLastCalledWith(expect.stringContaining('[FROM:Dispatcher] hi'), expect.objectContaining({
          routed: [{ sender: { agentId: 'dispatcher-1', name: 'Dispatcher' }, text: 'hi' }],
        }));
        expect((await callTool('dispatcher-1', agentToolName(toOrchestrator, 'send_file'), { content: 'x', task_id: 'chat-file' })).isError).toBeFalsy();
        expect(receive).toHaveBeenLastCalledWith(expect.stringContaining('[FROM:Dispatcher] File delivered'), expect.objectContaining({
          routed: [{ sender: { agentId: 'dispatcher-1', name: 'Dispatcher' }, text: expect.stringContaining('File delivered:') }],
        }));
      } finally {
        unregisterChatRuntime('orch-1');
      }
    });

    it('uses the controller identity even if the live gate no longer tracks it', async () => {
      setDispatcherAgent('dispatcher-1', false);
      const call = runAgentToolForRemoteCaller('send_message', 'orch-1', 'dispatcher-1', { message: 'hi', task_id: 'late' });
      await vi.advanceTimersByTimeAsync(1500);
      expect((await call).isError).toBeFalsy();
      expect(mockPtyWrite.mock.calls.map(c => c[1]).join('')).toContain('[FROM:Dispatcher] hi');
    });

    it('keeps the chat and ordinary agents named from their own bindings', async () => {
      const chat = makeBinding({ ...toOrchestrator, agentId: 'chat-1', agentName: 'Sage' });
      bindingManager.bind('chat-1', chat);
      setDispatcherChatAgent('chat-1', true);
      // The chat's tool gate does not expose wire tools; exercise the sender
      // handler directly without changing that gate.
      const chatCall = runAgentToolForRemoteCaller('send_message', 'orch-1', 'chat-1', { message: 'hi', task_id: 'chat' });
      await vi.advanceTimersByTimeAsync(1500);
      expect((await chatCall).isError).toBeFalsy();
      expect(mockPtyWrite.mock.calls.map(c => c[1]).join('')).toContain('[FROM:Sage] hi');
      mockPtyWrite.mockClear();
      const ordinary = makeBinding({ ...toOrchestrator, agentId: 'other-1', agentName: 'Sage' });
      bindingManager.bind('other-1', ordinary);
      await sendMessage('other-1', agentToolName(ordinary, 'send_message'), { message: 'hi', task_id: 'other' });
      expect(mockPtyWrite.mock.calls.map(c => c[1]).join('')).toContain('[FROM:Sage@myapp] hi');
    });

    it('keeps a remote sender identity even when its id matches the local controller', async () => {
      remoteCaller.value = { name: 'Scout', machineName: 'Studio', projectName: 'Atlas', targetName: 'boss' };
      try {
        const pending = runAgentToolForRemoteCaller('send_message', 'orch-1', 'dispatcher-1', { message: 'hi', task_id: 'remote' });
        await vi.advanceTimersByTimeAsync(1500);
        const result = await pending;
        expect(result.isError).toBeFalsy();
        expect(mockPtyWrite.mock.calls.map(c => c[1]).join('')).toContain('[FROM:Scout@Atlas on Studio] hi');
      } finally {
        remoteCaller.value = undefined;
      }
    });
  });

  describe('send_file', () => {
    let sendFileToolName: string;
    beforeEach(() => { sendFileToolName = agentToolName(sourceBinding, 'send_file'); });

    it('writes content to retained file and sends single-line PTY notification', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const promise = callTool('agent-1', sendFileToolName, {
        content: 'multi\nline\ncontent',
        task_id: 'sf1',
      });
      await vi.advanceTimersByTimeAsync(600);
      const result = await promise;

      expect(result.isError).toBeFalsy();
      expect(mockMkdtemp).toHaveBeenCalledWith(expect.stringContaining(path.join(os.tmpdir(), 'clubhouse-test', 'message-deliveries', 'clubhouse-a2a-')));
      expect(mockWriteFile).toHaveBeenCalledWith(
        expect.stringMatching(/[a-f0-9-]{36}\.md$/),
        'multi\nline\ncontent',
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );

      // PTY write: single-line notification + Enter
      const writes = mockPtyWrite.mock.calls.map(c => c[1]);
      expect(writes[0]).toContain('[TASK:sf1]');
      expect(writes[0]).toContain('File delivered');
      expect(writes[0]).not.toContain('\n');
      expect(writes[1]).toBe('\r');

      expect(result.content[0].text).toContain('File delivered');
      expect(result.content[0].text).toContain('task_id=sf1');
    });

    it('returns error for headless runtime', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'headless', orchestrator: 'claude-code' });
      const result = await callTool('agent-1', sendFileToolName, {
        content: 'data',
        task_id: 'sf2',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('does not support input');
      expect(mockPtyWrite).not.toHaveBeenCalled();
    });

    it('returns error when agent not running', async () => {
      mockAgentRegistryGet.mockReturnValue(undefined);
      const result = await callTool('agent-1', sendFileToolName, { content: 'test' });
      expect(result.isError).toBe(true);
    });

    it('returns error when content is missing', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const result = await callTool('agent-1', sendFileToolName, {});
      expect(result.isError).toBe(true);
    });

    it('keeps task ids and filename traversal out of the storage path', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const promise = callTool('agent-1', sendFileToolName, {
        content: 'pwned',
        task_id: '../sf_evil',
        filename: '../../etc/passwd',
      });
      await vi.advanceTimersByTimeAsync(600);
      await promise;

      // Both hints are metadata; the directory and basename come from the app.
      expect(mockWriteFile).toHaveBeenCalledWith(
        expect.stringMatching(/[a-f0-9-]{36}\.md$/),
        'pwned',
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );
      // Must NOT contain directory traversal in the written path
      const writtenPath = mockWriteFile.mock.calls[0][0] as string;
      expect(writtenPath).not.toContain('..');
      expect(writtenPath).not.toContain('sf_evil');
      expect(path.dirname(writtenPath)).toBe(`${mockMkdtemp.mock.calls.at(-1)![0]}test-isolated`);
    });

    it('keeps a custom filename as delivery metadata', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const promise = callTool('agent-1', sendFileToolName, {
        content: '{}',
        task_id: 'sf3',
        filename: 'data.json',
      });
      await vi.advanceTimersByTimeAsync(600);
      await promise;
      expect(mockPtyWrite.mock.calls[0][1]).toContain('Filename hint: "data.json"');

      expect(mockWriteFile).toHaveBeenCalledWith(
        expect.stringMatching(/[a-f0-9-]{36}\.md$/),
        '{}',
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );
    });
  });

  describe('check_connectivity', () => {
    let connectToolName: string;
    beforeEach(() => { connectToolName = agentToolName(sourceBinding, 'check_connectivity'); });

    it('returns unidirectional when no reverse binding exists', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      const result = await callTool('agent-1', connectToolName, {});
      expect(result.isError).toBeFalsy();
      const data = JSON.parse(result.content[0].text!);
      expect(data.direction).toBe('unidirectional');
      expect(data.guidance).toContain('CANNOT send messages back');
    });

    it('returns bidirectional when reverse binding exists', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      // Create the reverse binding: agent-2 → agent-1
      bindingManager.bind('agent-2', {
        targetId: 'agent-1', targetKind: 'agent', label: 'Agent 1',
        agentName: 'scrappy-robin', targetName: 'mega-camel', projectName: 'myapp',
      });

      const result = await callTool('agent-1', connectToolName, {});
      expect(result.isError).toBeFalsy();
      const data = JSON.parse(result.content[0].text!);
      expect(data.direction).toBe('bidirectional');
      expect(data.guidance).toContain('send messages back to you directly');
    });

    it('includes reply tool name when bidirectional', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code' });
      bindingManager.bind('agent-2', {
        targetId: 'agent-1', targetKind: 'agent', label: 'Agent 1',
        agentName: 'scrappy-robin', targetName: 'mega-camel', projectName: 'myapp',
      });

      const result = await callTool('agent-1', connectToolName, {});
      const data = JSON.parse(result.content[0].text!);
      expect(data.replyTool).toBeDefined();
      expect(data.replyTool).toMatch(/^clubhouse__/);
      expect(data.replyTool).toContain('send_message');
    });

    it('reports call_wire_tool for a bidirectional Antigravity target (#5887)', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'chat', orchestrator: 'antigravity-cli' });
      mockGetProvider.mockReturnValue({
        getCapabilities: () => ({ ignoresToolListChanged: true, prefersCallWireTool: true }),
        getPasteSubmitTiming: () => ({ initialDelayMs: 500, retryDelayMs: 300, finalCheckDelayMs: 250 }),
      });
      bindingManager.bind('agent-2', {
        targetId: 'agent-1', targetKind: 'agent', label: 'Agent 1',
        agentName: 'scrappy-robin', targetName: 'mega-camel', projectName: 'myapp',
      });

      const result = await callTool('agent-1', connectToolName, {});
      const data = JSON.parse(result.content[0].text!);
      expect(data.direction).toBe('bidirectional');
      expect(data.replyTool).toBe('call_wire_tool');
      expect(data.guidance).toContain('use tool "call_wire_tool" with target="agent-1" and tool="send_message"');
      expect(data.guidance).not.toContain('clubhouse__');
    });

    it('returns error when target agent not running', async () => {
      mockAgentRegistryGet.mockReturnValue(undefined);
      const result = await callTool('agent-1', connectToolName, {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('is sleeping');
    });
  });

  describe('waitForBufferQuiescence', () => {
    it('resolves quiet=true after buffer is unchanged for quiescenceMs', async () => {
      mockPtyGetBuffer.mockReturnValue('stable-12345');

      const promise = waitForBufferQuiescence('agent-x', {
        quiescenceMs: 100,
        maxWaitMs: 500,
        pollMs: 25,
      });

      await vi.advanceTimersByTimeAsync(150);
      const result = await promise;

      expect(result.quiet).toBe(true);
      expect(result.waitedMs).toBeLessThan(200);
    });

    it('resolves quiet=false when buffer keeps changing past maxWaitMs', async () => {
      let len = 0;
      mockPtyGetBuffer.mockImplementation(() => 'x'.repeat(++len));

      const promise = waitForBufferQuiescence('agent-x', {
        quiescenceMs: 100,
        maxWaitMs: 200,
        pollMs: 25,
      });

      await vi.advanceTimersByTimeAsync(250);
      const result = await promise;

      expect(result.quiet).toBe(false);
      expect(result.waitedMs).toBeGreaterThanOrEqual(200);
    });

    it('resolves quiet=true after buffer settles following an initial growth burst', async () => {
      let calls = 0;
      mockPtyGetBuffer.mockImplementation(() => {
        calls++;
        // Initial read + first 3 polls show growth, then stable
        const len = calls < 5 ? calls * 10 : 50;
        return 'x'.repeat(len);
      });

      const promise = waitForBufferQuiescence('agent-x', {
        quiescenceMs: 100,
        maxWaitMs: 1000,
        pollMs: 25,
      });

      await vi.advanceTimersByTimeAsync(300);
      const result = await promise;

      expect(result.quiet).toBe(true);
    });
  });

  describe('a terminal agent that is waiting for an answer', () => {
    const calls = [
      ['send_message', { message: 'hi', task_id: 'w' }], ['send_file', { content: 'hi', task_id: 'w' }], ['clear_agent', {}], ['compact_agent', {}],
    ] as const;
    afterEach(() => { terminalPromptState.clear('agent-2'); remoteCaller.value = undefined; });

    it.each(calls)('%s types nothing and tells the sender', async (tool, args) => {
      terminalPromptState.hookTimedOut('agent-2');
      const result = await callTool('agent-1', agentToolName(sourceBinding, tool), args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('scrappy-robin is waiting for an answer in its terminal');
      expect(result.content[0].text).toContain('was not delivered');
      expect(mockPtyWrite).not.toHaveBeenCalled();
      // Refused, not held: nothing is typed once the prompt is over.
      terminalPromptState.clear('agent-2');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockPtyWrite).not.toHaveBeenCalled();
    });

    it.each(calls)('%s from a paired computer is refused for good, so it is not retried', async (tool, args) => {
      terminalPromptState.hookTimedOut('agent-2');
      remoteCaller.value = { name: 'Scout', machineName: 'Studio' };
      expect(await runAgentToolForRemoteCaller(tool, 'agent-2', 'sender@peer', args))
        .toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'target_waiting_for_answer' } });
      expect(mockPtyWrite).not.toHaveBeenCalled();
    });

    it.each(calls.slice(0, 2))('%s does not claim delivery when the prompt appears while typing', async (tool, args) => {
      mockPtyWrite.mockImplementationOnce(() => { terminalPromptState.hookTimedOut('agent-2'); });
      const sending = callTool('agent-1', agentToolName(sourceBinding, tool), args);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await sending;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('The message was not submitted');
      expect(mockPtyWrite.mock.calls.map((call) => call[1])).not.toContain('\r');
    });
  });

  describe('clear_agent (A2A)', () => {
    let binding: McpBinding;

    beforeEach(() => {
      binding = makeBinding({ agentId: 'caller-1', targetId: 'target-agent', targetKind: 'agent', targetName: 'target', projectName: 'proj' });
      bindingManager.bind(binding.agentId, {
        targetId: binding.targetId,
        targetKind: binding.targetKind,
        label: binding.label,
        targetName: binding.targetName,
        projectName: binding.projectName,
      });
    });

    it('injects /clear into running agent PTY', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code', projectPath: '/test' });
      const toolName = agentToolName(binding, 'clear_agent');
      const result = await callTool('caller-1', toolName, {});

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('/clear');
      expect(mockPtyWrite).toHaveBeenCalledWith('target-agent', '/clear');
    });

    it('returns error when target is sleeping', async () => {
      mockAgentRegistryGet.mockReturnValue(undefined);
      const toolName = agentToolName(binding, 'clear_agent');
      const result = await callTool('caller-1', toolName, {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('sleeping');
    });

    it('returns error for non-pty runtime', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'headless', orchestrator: 'claude-code' });
      const toolName = agentToolName(binding, 'clear_agent');
      const result = await callTool('caller-1', toolName, {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('does not support /clear');
    });
  });

  describe('compact_agent (A2A)', () => {
    let binding: McpBinding;

    beforeEach(() => {
      binding = makeBinding({ agentId: 'caller-1', targetId: 'target-agent', targetKind: 'agent', targetName: 'target', projectName: 'proj' });
      bindingManager.bind(binding.agentId, {
        targetId: binding.targetId,
        targetKind: binding.targetKind,
        label: binding.label,
        targetName: binding.targetName,
        projectName: binding.projectName,
      });
    });

    it('injects /compact into running agent PTY', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'pty', orchestrator: 'claude-code', projectPath: '/test' });
      const toolName = agentToolName(binding, 'compact_agent');
      const result = await callTool('caller-1', toolName, {});

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('/compact');
      expect(mockPtyWrite).toHaveBeenCalledWith('target-agent', '/compact');
    });

    it('returns error when target is sleeping', async () => {
      mockAgentRegistryGet.mockReturnValue(undefined);
      const toolName = agentToolName(binding, 'compact_agent');
      const result = await callTool('caller-1', toolName, {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('sleeping');
    });

    it('returns error for non-pty runtime', async () => {
      mockAgentRegistryGet.mockReturnValue({ runtime: 'headless', orchestrator: 'claude-code' });
      const toolName = agentToolName(binding, 'compact_agent');
      const result = await callTool('caller-1', toolName, {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('does not support /compact');
    });
  });
});
