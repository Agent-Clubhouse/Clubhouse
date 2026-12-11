/** Contract test: no CLI, socket, model, auth service, or real SDK is started. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import { COPILOT_QUESTION_BOUNDARY as boundary } from '../../../../test/copilot-question-boundary';
import { isChatNonAdmissionError, type ChatEventDraft } from '../../../shared/chat';

const fake = vi.hoisted(() => ({ configs: [] as any[], clients: [] as unknown[], launch: vi.fn(), create: vi.fn(), resume: vi.fn(), forceStop: vi.fn(), kill: vi.fn(), status: vi.fn(), auth: vi.fn() }));
vi.mock('./launch', () => ({
  CopilotLaunchError: class extends Error {},
  launchCopilotServer: fake.launch,
}));
vi.mock('./sdk-loader', () => ({
  loadCopilotSdk: async () => ({
    RuntimeConnection: { forTcp: (host: string, port: number) => ({ kind: 'tcp', host, port }) },
    CopilotClient: class {
      constructor(options: unknown) { fake.clients.push(options); }
      start = async () => {};
      getStatus = fake.status;
      getAuthStatus = fake.auth;
      listModels = async () => [];
      createSession = fake.create;
      resumeSession = fake.resume;
      stop = async () => {};
      forceStop = fake.forceStop;
    },
  }),
}));
import { COPILOT_EAGER_TOOL_CEILING, CopilotSdkChatDriver } from './driver';

const sdkSession = () => ({
  sessionId: 'fake-session',
  send: async () => 'message-1',
  rpc: { mode: { set: async () => {} }, model: { getCurrent: async () => ({ modelId: 'fake' }) }, commands: { list: async () => ({ commands: [] }) } },
  disconnect: async () => {},
});

beforeEach(() => {
  fake.forceStop.mockReset().mockResolvedValue(undefined);
  fake.kill.mockReset();
  fake.status.mockReset().mockResolvedValue({ version: 'fixture' });
  fake.auth.mockReset().mockResolvedValue({ isAuthenticated: true });
  fake.configs.length = 0;
  fake.clients.length = 0;
  fake.launch.mockReset().mockImplementation(() => {
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => { exit = resolve; });
    return { host: '127.0.0.1', port: 12345, connectionToken: 'fake', exited, kill: fake.kill.mockImplementation(async () => exit()), stderrTail: () => '', exitCode: () => null };
  });
  fake.create.mockReset().mockImplementation(async (config) => { fake.configs.push(config); return sdkSession(); });
  fake.resume.mockReset().mockImplementation(async (_id, config) => { fake.configs.push(config); return sdkSession(); });
});

describe('Copilot SDK callback wiring with fake transport', () => {
  it('refuses scoped input after command preparation without fencing later local input', async () => {
    const send = vi.fn(async () => 'message-1');
    fake.create.mockResolvedValueOnce({ ...sdkSession(), send });
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask' });
    let live = true;
    const fence = vi.fn(() => { if (!live) throw new Error('authority retired'); });
    const pending = session.send([{ type: 'text', text: 'scoped' }], 'prompt', fence);
    live = false;
    await expect(pending).rejects.toThrow('authority retired');
    expect(send).not.toHaveBeenCalled();
    const calls = fence.mock.calls.length;
    await session.send([{ type: 'text', text: 'local' }], 'prompt');
    expect(send).toHaveBeenCalledTimes(1);
    expect(fence).toHaveBeenCalledTimes(calls);
    await session.close();
  });

  it('uses explicit TCP and coding-agent mode even when ambient SDK defaults request native hosting', async () => {
    const prior = process.env.COPILOT_SDK_DEFAULT_CONNECTION;
    process.env.COPILOT_SDK_DEFAULT_CONNECTION = 'inprocess';
    try {
      const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask' });
      expect(fake.clients).toEqual([{ runtime: { kind: 'tcp', host: '127.0.0.1', port: 12345 }, mode: 'coding-agent' }]);
      await session.close();
    } finally {
      if (prior === undefined) delete process.env.COPILOT_SDK_DEFAULT_CONNECTION;
      else process.env.COPILOT_SDK_DEFAULT_CONNECTION = prior;
    }
  });

  it('passes no runtime startup option the SDK refuses on an attached (TCP) runtime', async () => {
    // @microsoft/copilot-sdk 2.0.2 throws "Cannot configure runtime startup options for an
    // attached runtime" for any of these; observability.logLevel broke every start once.
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask' });
    await session.close();
    expect(fake.clients.length).toBeGreaterThan(0);
    for (const options of fake.clients as Array<Record<string, any>>) {
      expect(options.runtime?.kind).toBe('tcp');
      const forbidden = {
        'runtime.baseDirectory': options.runtime?.baseDirectory,
        'runtime.sessionIdleTimeoutSeconds': options.runtime?.sessionIdleTimeoutSeconds,
        'github.token': options.github?.token,
        'github.useLoggedInUser': options.github?.useLoggedInUser,
        'observability.logLevel': options.observability?.logLevel,
        'observability.telemetry': options.observability?.telemetry,
        internalTestOptions: options.internalTestOptions,
      };
      expect(Object.entries(forbidden).filter(([, value]) => value !== undefined).map(([key]) => key)).toEqual([]);
    }
  });

  it.each([undefined, 'prior-session'])('preserves grouped config, MCP, provider, saved model and context on create/resume (%s)', async (resumeNativeSessionId) => {
    const session = await new CopilotSdkChatDriver().start({
      agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask', resumeNativeSessionId,
      model: 'saved-model', contextWindow: 'long_context',
      env: { COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:0/v1', COPILOT_PROVIDER_MODEL_ID: 'base-model', COPILOT_PROVIDER_WIRE_MODEL: 'deployment', COPILOT_MODEL: 'env-model' },
      mcpServers: { local: { command: 'node', args: ['bridge.js'] } },
    });
    expect(fake.configs[0]).toMatchObject({
      model: 'saved-model', workingDirectory: '/synthetic', enableConfigDiscovery: true,
      events: { streaming: true, onEvent: expect.any(Function) },
      permissions: { onRequest: expect.any(Function) },
      interaction: { onUserInputRequest: expect.any(Function), onExitPlanModeRequest: expect.any(Function), onElicitationRequest: expect.any(Function) },
      inference: { contextTier: 'long_context', defaultProvider: 'clubhouse-env', providers: [{ name: 'clubhouse-env', baseUrl: 'http://127.0.0.1:0/v1' }], models: [{ id: 'saved-model', provider: 'clubhouse-env', modelId: 'base-model', wireModel: 'deployment' }] },
      github: { capi: { enabled: false } },
      mcp: { servers: { local: { type: 'stdio', command: 'node', args: ['bridge.js'] } } },
    });
    for (const removed of ['provider', 'streaming', 'contextTier', 'mcpServers', 'onEvent', 'onPermissionRequest', 'toolSearch']) expect(fake.configs[0]).not.toHaveProperty(removed);
    await session.close();
    const events: ChatEventDraft[] = [];
    for await (const event of session.events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'session_info', data: expect.objectContaining({ contextRequest: { provider: 'copilot-cli', operation: resumeNativeSessionId ? 'resume' : 'create', model: 'saved-model', configuredModel: 'saved-model', tier: 'long_context' } }) }));
  });

  it('records create fallback and CLI default without claiming a tier or token limit', async () => {
    fake.resume.mockRejectedValueOnce(new Error('session not found'));
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'ask', resumeNativeSessionId: 'gone' });
    await session.close();
    const events: ChatEventDraft[] = [];
    for await (const event of session.events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'session_info', data: expect.objectContaining({ contextRequest: { provider: 'copilot-cli', operation: 'create', model: null, configuredModel: null, tier: null } }) }));
  });

  it.each([false, true])('carries BYOK model defaults through live switching, including existing resumed rows (%s)', async (exists) => {
    const list = vi.fn(async () => ({ list: exists ? [{ id: 'clubhouse-env/next-model' }] : [] }));
    const add = vi.fn(async () => ({}));
    const updateModel = vi.fn(async () => {});
    const setModel = vi.fn(async () => {});
    fake.create.mockImplementationOnce(async (config) => {
      fake.configs.push(config);
      const sdk = sdkSession();
      return { ...sdk, setModel, rpc: { ...sdk.rpc, model: { ...sdk.rpc.model, list }, provider: { add, updateModel } } };
    });
    const session = await new CopilotSdkChatDriver().start({
      agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask', model: 'saved-model',
      env: { COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:0', COPILOT_PROVIDER_MODEL_ID: 'base-model', COPILOT_PROVIDER_MAX_PROMPT_TOKENS: '1000' },
    });
    await session.setModel('next-model');
    const definition = { id: 'next-model', provider: 'clubhouse-env', modelId: 'base-model', wireModel: 'base-model', maxPromptTokens: 1000 };
    if (exists) {
      expect(updateModel).toHaveBeenCalledWith({ model: definition });
      expect(add).not.toHaveBeenCalled();
    } else {
      expect(add).toHaveBeenCalledWith({ models: [definition] });
      expect(updateModel).not.toHaveBeenCalled();
    }
    expect(setModel).toHaveBeenCalledWith('next-model', undefined);
    await session.setModel('clubhouse-env/next-model');
    expect(list).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it.each(['empty_response', 'query'])('scrubs planted turn/system prompts from %s errors and exit stderr (#1919)', async (errorType) => {
    const prompt = `COPILOT-${errorType}-PRIVATE-TURN-1919`;
    const system = `COPILOT-${errorType}-PRIVATE-SYSTEM-1919`;
    let exit!: () => void;
    fake.launch.mockResolvedValue({ host: '127.0.0.1', port: 12345, connectionToken: 'fake', exited: new Promise<void>((r) => { exit = r; }), kill: fake.kill.mockImplementation(async () => exit()), stderrTail: () => `warning: ${system} ${prompt}`, exitCode: () => 1 });
    const send = vi.fn(async () => 'message-1');
    fake.create.mockImplementationOnce(async (config) => { fake.configs.push(config); return { ...sdkSession(), send }; });
    const log = vi.fn();
    const session = await new CopilotSdkChatDriver({ log }).start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit' });
    await session.send([{ type: 'text', text: system }, { type: 'text', text: prompt }], 'prompt');
    fake.configs[0].events.onEvent({ type: 'session.error', data: { errorType, errorCode: errorType, message: `rejected: ${system} ${prompt}` } });
    exit();
    await new Promise((r) => setImmediate(r));
    const errorLog = log.mock.calls.find((c) => c[1] === (errorType === 'empty_response' ? 'Copilot returned no response' : 'Copilot session error'));
    expect(errorLog?.[2]?.message).toContain('rejected: <redacted:');
    const exitLog = log.mock.calls.find((c) => c[1] === 'Copilot CLI exited');
    expect(exitLog?.[2]).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('warning: <redacted:') });
    expect(JSON.stringify(log.mock.calls)).not.toContain(prompt);
    expect(JSON.stringify(log.mock.calls)).not.toContain(system);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ prompt: `${system}\n${prompt}` }));
    await session.close();
  });

  it.each([
    { errorType: 'query', message: 'No response was returned. Send your message again to retry.' },
    { errorType: 'empty_response', message: 'Empty answer' },
    { errorType: 'query', errorCode: 'empty_response', message: 'Empty answer' },
  ])('ends an empty acknowledgement normally with a quiet notice (%j)', async (data) => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: path.resolve('synthetic'), binaryPath: 'fake', level: 'auto_edit' });
    const config = fake.configs[0];
    await session.send([{ type: 'text', text: '[TASK:sample] [FROM:sample-agent] TASK_RESULT:sample: Acknowledged; closed.' }], 'prompt');
    config.events.onEvent({ type: 'session.error', data });
    config.events.onEvent({ type: 'session.idle', data: {} });
    // A later turn still works, and idle does not end the empty turn twice.
    await session.send([{ type: 'text', text: 'next' }], 'prompt');
    config.events.onEvent({ type: 'assistant.message', data: { messageId: 'reply', content: 'Ready' } });
    config.events.onEvent({ type: 'session.idle', data: {} });
    await session.close();
    const events: ChatEventDraft[] = [];
    for await (const event of session.events) events.push(event);
    expect(events.filter((event) => event.type === 'error')).toEqual([]);
    expect(events.filter((event) => event.type === 'notice')).toContainEqual(expect.objectContaining({
      turnId: 'turn-1', data: { level: 'info', code: 'empty_response', message: 'No response' },
    }));
    expect(events.filter((event) => event.type === 'turn_ended')).toMatchObject([
      { turnId: 'turn-1', data: { stopReason: 'end_turn' } },
      { turnId: 'turn-2', data: { stopReason: 'end_turn' } },
    ]);
  });

  it('still fails a genuine provider error', async () => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: path.resolve('synthetic'), binaryPath: 'fake', level: 'auto_edit' });
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    fake.configs[0].events.onEvent({ type: 'session.error', data: { errorType: 'query', message: 'Something broke' } });
    await session.close();
    const events: ChatEventDraft[] = [];
    for await (const event of session.events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', data: { code: 'unknown', message: 'Something broke', fatal: false } }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_ended', data: { stopReason: 'error' } }));
  });

  it('does not log SDK error content while closing for an update', async () => {
    let exited!: () => void;
    fake.launch.mockResolvedValue({
      host: '127.0.0.1', port: 12345, connectionToken: 'fake', exited: new Promise<void>((resolve) => { exited = resolve; }),
      kill: async () => { exited(); }, stderrTail: () => '', exitCode: () => null,
    });
    fake.create.mockResolvedValue({
      ...sdkSession(),
      disconnect: async () => { throw new Error('private prompt /private/chat/path'); },
    });
    const log = vi.fn();
    const session = await new CopilotSdkChatDriver({ log }).start({
      agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit',
    });

    await session.close();

    expect(log).toHaveBeenCalledWith('warn', 'Copilot did not close cleanly');
    expect(JSON.stringify(log.mock.calls)).not.toContain('private prompt');
    expect(JSON.stringify(log.mock.calls)).not.toContain('/private/chat/path');
  });

  it.each([undefined, 'prior-session'])('registers callbacks once for create or resume (%s)', async (resumeNativeSessionId) => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit', resumeNativeSessionId });
    expect(fake.configs).toHaveLength(1);
    const config = fake.configs[0];
    expect(config.enableConfigDiscovery).toBe(true);
    expect(config.hooks).toBeUndefined();
    expect(config.events.onEvent).toBeTypeOf('function');
    expect(config.permissions.onRequest).toBeTypeOf('function');
    expect(await config.permissions.onRequest({ kind: 'write' })).toEqual({ kind: 'approve-once' });
    config.events.onEvent({ type: 'tool.execution_start', data: { toolCallId: 'call-1', toolName: 'view', arguments: {} } });
    const iterator = session.events[Symbol.asyncIterator]();
    const events = [];
    for (let i = 0; i < 8; i++) {
      const next = await iterator.next();
      events.push(next.value);
      if (next.value?.type === 'tool_call') break;
    }
    expect(events.filter((event) => event?.type === 'tool_call')).toHaveLength(1);
    expect(fake.create).toHaveBeenCalledTimes(resumeNativeSessionId ? 0 : 1);
    expect(fake.resume).toHaveBeenCalledTimes(resumeNativeSessionId ? 1 : 0);
  });

  it.each([undefined, 'prior-session'])('raises the tool search threshold to the ceiling on create and resume when the start loads all tools, without turning search on (#3615) (%s)', async (resumeNativeSessionId) => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit', resumeNativeSessionId, loadAllTools: true });
    expect(fake.configs[0].tools?.search).toEqual({ deferThreshold: COPILOT_EAGER_TOOL_CEILING });
    expect(COPILOT_EAGER_TOOL_CEILING).toBe(120);
    await session.close();
  });

  it('leaves tool search to the CLI for any other start (#3615)', async () => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit' });
    expect(fake.configs[0]).not.toHaveProperty('tools.search');
    await session.close();
  });

  it('keeps a lower default\'s search on and raises only its threshold (#3615)', async () => {
    const session = await new CopilotSdkChatDriver({ sessionDefaults: { tools: { search: { enabled: true } } } }).start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit', loadAllTools: true });
    expect(fake.configs[0].tools?.search).toEqual({ enabled: true, deferThreshold: COPILOT_EAGER_TOOL_CEILING });
    await session.close();
  });

  it('warns once when a start that loads every tool goes over the ceiling, with counts and no tool names (#3615)', async () => {
    let count = COPILOT_EAGER_TOOL_CEILING;
    const tool = (i: number) => ({ name: `secret_tool_${i}`, description: 'd' });
    // Search back on adds tool_search_tool to the list; the ceiling doesn't count it.
    const getCurrentMetadata = vi.fn(async () => ({ tools: [...Array.from({ length: count }, (_, i) => tool(i)), { name: 'tool_search_tool', description: 's' }] }));
    fake.create.mockImplementationOnce(async (config) => {
      fake.configs.push(config);
      const s = sdkSession();
      return { ...s, rpc: { ...s.rpc, tools: { getCurrentMetadata } } };
    });
    const log = vi.fn();
    const session = await new CopilotSdkChatDriver({ log }).start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit', loadAllTools: true });
    const idle = async () => {
      fake.configs[0].events.onEvent({ type: 'session.idle', data: {} });
      await vi.waitFor(() => expect(getCurrentMetadata).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      getCurrentMetadata.mockClear();
    };
    const warned = () => log.mock.calls.filter(([level, message]) => level === 'warn' && String(message).includes('ceiling'));
    await idle();
    expect(warned()).toEqual([]);
    count = COPILOT_EAGER_TOOL_CEILING + 1;
    await idle();
    expect(warned()).toHaveLength(1);
    expect(warned()[0][2]).toEqual({ agentId: 'fixture', total: COPILOT_EAGER_TOOL_CEILING + 1, ceiling: COPILOT_EAGER_TOOL_CEILING });
    expect(JSON.stringify(warned())).not.toContain('secret_tool');
    expect(String(warned()[0][1])).toContain('#3641');
    fake.configs[0].events.onEvent({ type: 'session.idle', data: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(getCurrentMetadata).not.toHaveBeenCalled();
    expect(warned()).toHaveLength(1);
    await session.close();
  });

  it('never reads the tool count for a start that doesn\'t load every tool (#3615)', async () => {
    const getCurrentMetadata = vi.fn(async () => ({ tools: [] }));
    fake.create.mockImplementationOnce(async (config) => {
      fake.configs.push(config);
      const s = sdkSession();
      return { ...s, rpc: { ...s.rpc, tools: { getCurrentMetadata } } };
    });
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit' });
    fake.configs[0].events.onEvent({ type: 'session.idle', data: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(getCurrentMetadata).not.toHaveBeenCalled();
    await session.close();
  });

  it('lets an explicit session override of tool search beat loading all tools (#3615)', async () => {
    const session = await new CopilotSdkChatDriver({ sessionOverrides: { tools: { search: { enabled: true } } } }).start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit', loadAllTools: true });
    expect(fake.configs[0].tools?.search).toEqual({ enabled: true });
    await session.close();
  });

  it('reports enabled loaded skills by name only, once per change, never a subagent\'s list (#2855)', async () => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: path.resolve('synthetic'), binaryPath: 'fake', level: 'auto_edit' });
    const config = fake.configs[0];
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    const loaded = { type: 'session.skills_loaded', data: { skills: [
      { name: 'review', enabled: true, description: 'd', source: 'project', userInvocable: true, path: path.resolve('secret-path', 'SKILL.md') },
      { name: 'off', enabled: false, description: 'd', source: 'project', userInvocable: true },
    ] } };
    config.events.onEvent(loaded);
    config.events.onEvent(loaded);
    config.events.onEvent({ ...loaded, agentId: 'sub-1', data: { skills: [{ name: 'sub-only', enabled: true, description: 'd', source: 'project', userInvocable: true }] } });
    config.events.onEvent({ type: 'session.skills_loaded', data: { skills: 'bad' } });
    config.events.onEvent({ type: 'session.idle', data: {} });
    await session.close();
    const reports: unknown[] = [];
    for await (const event of session.events) if (event.type === 'session_info' && event.data.providerInventory) reports.push(event.data.providerInventory);
    expect(reports).toEqual([
      { provider: 'copilot', driver: 'copilot_sdk', source: 'session.skills_loaded', nativeSessionId: 'fake-session', skills: ['review'] },
      { provider: 'copilot', driver: 'copilot_sdk', source: 'session.skills_loaded', nativeSessionId: 'fake-session', skills: null },
    ]);
    expect(JSON.stringify(reports)).not.toContain('secret-path');
  });

  it('reports a turn and the session as inclusive of subagent calls, keeping zeros and leaving unreported figures out', async () => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'auto_edit' });
    const config = fake.configs[0];
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    config.events.onEvent({ type: 'assistant.usage', data: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 } });
    config.events.onEvent({ type: 'assistant.usage', data: { inputTokens: 50, outputTokens: 5 } });
    config.events.onEvent({ type: 'session.idle', data: {} });
    const usage: Array<{ scope: string; coverage?: string; tokens?: Record<string, number> }> = [];
    const iterator = session.events[Symbol.asyncIterator]();
    for (let i = 0; i < 12; i++) {
      const next = await iterator.next();
      if (next.value?.type === 'usage') usage.push(next.value.data);
      if (next.value?.type === 'turn_ended') break;
    }
    expect(usage.map((u) => [u.scope, u.coverage])).toEqual([['turn', 'inclusive'], ['session', 'inclusive']]);
    expect(usage[0].tokens).toMatchObject({ input: 150, output: 15, cachedInput: 0, total: 165 });
    expect(usage[0].tokens).not.toHaveProperty('reasoning');
  });
});

describe('Copilot question/reasoning boundary investigation (#4251)', () => {
  it.each([
    { choices: true, finalFirst: true }, { choices: true, finalFirst: false },
    { choices: false, finalFirst: true }, { choices: false, finalFirst: false },
  ].flatMap(test => [undefined, 'synthetic-native'].map(resumeNativeSessionId => ({ ...test, resumeNativeSessionId }))))('preserves explicit callback fields independently of reasoning order on create/resume (%o)', async ({ choices, finalFirst, resumeNativeSessionId }) => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: path.resolve('synthetic'), binaryPath: 'fake', level: 'ask', resumeNativeSessionId });
    const events: ChatEventDraft[] = [];
    const reading = (async () => { for await (const event of session.events) events.push(event); })();
    try {
      const config = fake.configs[0];
      await session.send([{ type: 'text', text: 'Synthetic boundary request' }], 'prompt');
      config.events.onEvent({ type: 'assistant.reasoning_delta', data: { reasoningId: 'synthetic-thought', deltaContent: boundary.thoughtChunk } });
      const final = { type: 'assistant.reasoning', data: { reasoningId: 'synthetic-thought', content: boundary.thoughtFinal } };
      if (finalFirst) config.events.onEvent(final);
      config.events.onEvent({ type: 'tool.execution_start', data: { toolCallId: 'synthetic-tool', toolName: 'ask_user', arguments: {} } });
      let answered = false;
      const native = Promise.resolve(config.interaction.onUserInputRequest({
        question: boundary.prompt, ...(choices && { choices: [...boundary.choices] }), allowFreeform: !choices,
      })).then(value => { answered = true; return value; });
      await vi.waitFor(() => expect(events.some(event => event.type === 'question')).toBe(true));
      expect(answered).toBe(false);
      const questions = events.filter(event => event.type === 'question');
      expect(questions).toHaveLength(1);
      const question = questions[0];
      expect(question.data).toMatchObject({ toolCallId: 'synthetic-tool', questions: [{ prompt: boundary.prompt, allowFreeText: !choices }] });
      expect(question.data.questions[0].options).toEqual(choices ? boundary.choices.map(value => ({ id: value, label: value })) : undefined);
      // Reasoning arriving while the callback is pending must neither alter nor resolve it.
      config.events.onEvent({ type: 'assistant.reasoning_delta', data: { reasoningId: 'synthetic-during', deltaContent: boundary.thoughtDuring } });
      if (!finalFirst) config.events.onEvent(final);
      config.events.onEvent({ type: 'assistant.reasoning', data: { reasoningId: 'synthetic-during', content: boundary.thoughtDuring } });
      await vi.waitFor(() => expect(events.filter(event => event.type === 'agent_thought')).toHaveLength(2));
      expect(events.filter(event => event.type === 'question')).toEqual([question]);
      expect(events.some(event => event.type === 'question_resolved')).toBe(false);
      expect(answered).toBe(false);
      expect(events.filter(event => event.type === 'agent_thought_chunk')).toMatchObject([{ data: { text: boundary.thoughtChunk } }, { data: { text: boundary.thoughtDuring } }]);
      expect(events.filter(event => event.type === 'agent_thought' && event.data.messageId === 'synthetic-thought')).toMatchObject([{ data: { text: boundary.thoughtFinal } }]);
      // Only this explicit answer call resolves the SDK callback; reasoning never does.
      const answer = choices ? boundary.choices[1] : boundary.freeAnswer;
      await session.answerQuestion(question.data.requestId, { [question.data.questions[0].id]: answer });
      await expect(native).resolves.toEqual({ answer, wasFreeform: !choices });
      config.events.onEvent({ type: 'assistant.reasoning', data: { reasoningId: 'synthetic-after', content: boundary.thoughtAfter } });
      await vi.waitFor(() => expect(events.some(event => event.type === 'agent_thought' && event.data.text === boundary.thoughtAfter)).toBe(true));
      expect(events.filter(event => event.type === 'question')).toEqual([question]);
      expect(resumeNativeSessionId ? fake.resume : fake.create).toHaveBeenCalledOnce();
    } finally { await session.close(); await reading; }
    expect(events.filter(event => event.type === 'question_resolved' && !event.data.cancelled)).toHaveLength(1);
  });

  it.each([undefined, 'synthetic-native'])('keeps a streamed prose question without a callback as prose on create/resume (%s)', async resumeNativeSessionId => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: path.resolve('synthetic'), binaryPath: 'fake', level: 'ask', resumeNativeSessionId });
    const events: ChatEventDraft[] = [];
    const reading = (async () => { for await (const event of session.events) events.push(event); })();
    try {
      const config = fake.configs[0];
      await session.send([{ type: 'text', text: 'Synthetic prose case' }], 'prompt');
      config.events.onEvent({ type: 'assistant.reasoning_delta', data: { reasoningId: 'synthetic-thought', deltaContent: boundary.thoughtChunk } });
      config.events.onEvent({ type: 'assistant.message_delta', data: { messageId: 'synthetic-prose', deltaContent: boundary.prose } });
      config.events.onEvent({ type: 'assistant.reasoning_delta', data: { reasoningId: 'synthetic-during', deltaContent: boundary.thoughtDuring } });
      config.events.onEvent({ type: 'assistant.reasoning', data: { reasoningId: 'synthetic-thought', content: boundary.thoughtFinal } });
      config.events.onEvent({ type: 'assistant.message', data: { messageId: 'synthetic-prose', content: boundary.prose } });
      config.events.onEvent({ type: 'assistant.reasoning', data: { reasoningId: 'synthetic-during', content: boundary.thoughtDuring } });
      config.events.onEvent({ type: 'assistant.reasoning', data: { reasoningId: 'synthetic-after', content: boundary.thoughtAfter } });
      config.events.onEvent({ type: 'session.idle', data: {} });
    } finally { await session.close(); await reading; }
    expect(events.filter(event => event.type === 'question' || event.type === 'question_resolved')).toEqual([]);
    expect(events.filter(event => event.type === 'agent_message')).toMatchObject([{ data: { text: boundary.prose } }]);
    expect(events.filter(event => event.type === 'agent_thought')).toMatchObject([{ data: { text: boundary.thoughtFinal } }, { data: { text: boundary.thoughtDuring } }, { data: { text: boundary.thoughtAfter } }]);
  });
});

describe('Copilot open tool calls (#4486)', () => {
  async function open() {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: path.resolve('synthetic'), binaryPath: 'fake', level: 'ask' });
    const events: ChatEventDraft[] = [];
    const reading = (async () => { for await (const event of session.events) events.push(event); })();
    const config = fake.configs[0];
    const emit = (type: string, data: Record<string, unknown> = {}, agentId?: string) => config.events.onEvent({ type, data, ...(agentId && { agentId }) });
    const kept = session as unknown as Record<'tools' | 'agents', Map<string, unknown>>;
    return { session, events, reading, config, emit, kept };
  }

  it('does not bind a question to a call left open by an interrupted turn', async () => {
    const { session, events, reading, config, emit, kept } = await open();
    try {
      await session.send([{ type: 'text', text: 'first' }], 'prompt');
      emit('tool.execution_start', { toolCallId: 'stale', toolName: 'ask_user', arguments: {} });
      emit('abort');
      emit('session.idle', { aborted: true });
      expect(kept.tools.size).toBe(0);
      await session.send([{ type: 'text', text: 'second' }], 'prompt');
      void config.interaction.onUserInputRequest({ question: 'Which?', allowFreeform: true });
      await vi.waitFor(() => expect(events.some((event) => event.type === 'question')).toBe(true));
      const question = events.find((event) => event.type === 'question');
      expect(question?.type === 'question' && question.data.toolCallId).toBeUndefined();
    } finally { await session.close(); await reading; }
  });

  it('still reports a subagent call that finishes after the run went idle', async () => {
    const { session, events, reading, emit, kept } = await open();
    try {
      await session.send([{ type: 'text', text: 'go' }], 'prompt');
      emit('subagent.started', { toolCallId: 'task', agentName: 'helper' }, 'agent-1');
      emit('tool.execution_start', { toolCallId: 'main', toolName: 'view', arguments: {} });
      emit('tool.execution_start', { toolCallId: 'sub', toolName: 'view', arguments: {} }, 'agent-1');
      emit('session.idle');
      expect([...kept.tools.keys()]).toEqual(['sub']);
      emit('tool.execution_complete', { toolCallId: 'sub', success: true, result: { content: 'ok' } }, 'agent-1');
      await vi.waitFor(() => expect(events.some((event) => event.type === 'tool_call_update' && event.data.toolCallId === 'sub')).toBe(true));
      expect(kept.tools.size).toBe(0);
    } finally { await session.close(); await reading; }
  });

  it('remembers only recent subagents', async () => {
    const { session, events, reading, emit, kept } = await open();
    try {
      await session.send([{ type: 'text', text: 'go' }], 'prompt');
      for (let i = 0; i < 1000; i++) emit('subagent.started', { toolCallId: `task-${i}`, agentName: 'helper' }, `agent-${i}`);
      expect(kept.agents.size).toBeLessThanOrEqual(256);
      emit('assistant.message', { messageId: 'late', content: 'done' }, 'agent-999');
      await vi.waitFor(() => expect(events.some((event) => event.type === 'agent_message')).toBe(true));
      expect(events.find((event) => event.type === 'agent_message')).toMatchObject({ data: { subagentId: 'task-999' } });
    } finally { await session.close(); await reading; }
  });
});

describe('Copilot replacement creation authority', () => {
  const opts = { agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask' as const };
  it('preserves a rejected guard and cleans up without creating', async () => {
    const error = new Error('group_call_authority_retired');
    const assertAuthorized = vi.fn(() => {
      expect(fake.status).toHaveBeenCalledOnce();
      expect(fake.auth).toHaveBeenCalledOnce();
      throw error;
    });
    await expect(new CopilotSdkChatDriver().start({ ...opts, assertAuthorized })).rejects.toBe(error);
    expect(assertAuthorized).toHaveBeenCalledOnce();
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.forceStop).toHaveBeenCalledOnce();
    expect(fake.kill).toHaveBeenCalledOnce();
  });
  it.each([false, true])('creates exactly once with optional guard (%s)', async guarded => {
    const assertAuthorized = vi.fn(() => {
      expect(fake.status).toHaveBeenCalledOnce();
      expect(fake.auth).toHaveBeenCalledOnce();
      expect(fake.create).not.toHaveBeenCalled();
    });
    fake.create.mockImplementationOnce(async () => {
      expect(assertAuthorized).toHaveBeenCalledTimes(guarded ? 1 : 0);
      return sdkSession();
    });
    const session = await new CopilotSdkChatDriver().start({ ...opts, ...(guarded && { assertAuthorized }) });
    expect(fake.create).toHaveBeenCalledOnce();
    await session.close();
  });
});

describe('Copilot pre-write NonAdmission contract (#5187)', () => {
  const opts = { agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask' as const };

  it('wraps pre-write image, beforeInput (called once), and closed-session errors in attempt-bound ChatNonAdmissionError without calling onHandoffEntered', async () => {
    const sdkSend = vi.fn(async () => 'msg-1');
    fake.create.mockResolvedValueOnce({ ...sdkSession(), send: sdkSend });
    const session = await new CopilotSdkChatDriver().start(opts);
    const handoff = vi.fn();
    const expectNonAdmission = async (p: Promise<unknown>, attemptId: string, code: string) => {
      const err = await p.catch((e) => e);
      expect(isChatNonAdmissionError(err, attemptId)).toBe(true);
      expect(err).toMatchObject({ stage: 'before_write', code, attemptId });
    };

    await expectNonAdmission(
      session.send([{ type: 'image', mimeType: 'image/png', uri: 'https://example.com/a.png' }], 'prompt', undefined, { attemptId: 'cop-img', onHandoffEntered: handoff }),
      'cop-img',
      'invalid_image',
    );
    expect(handoff).not.toHaveBeenCalled();

    const fence = vi.fn();
    await session.send([{ type: 'text', text: 'ok' }], 'prompt', fence, { attemptId: 'cop-ok', onHandoffEntered: handoff });
    expect(fence).toHaveBeenCalledTimes(1);
    expect(handoff).toHaveBeenCalledTimes(1);

    const failFence = vi.fn(() => { throw new Error('retired'); });
    await expectNonAdmission(
      session.send([{ type: 'text', text: 'blocked' }], 'prompt', failFence, { attemptId: 'cop-fence', onHandoffEntered: handoff }),
      'cop-fence',
      'before_input_refused',
    );
    expect(failFence).toHaveBeenCalledTimes(1);
    expect(handoff).toHaveBeenCalledTimes(1);

    await session.close();
    await expectNonAdmission(
      session.send([{ type: 'text', text: 'after close' }], 'prompt', undefined, { attemptId: 'cop-closed', onHandoffEntered: handoff }),
      'cop-closed',
      'session_not_open',
    );
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(sdkSend).toHaveBeenCalledTimes(1);
  });

  it('reports local-only command_hidden and command_busy via onLocalOnly without invoking onHandoffEntered', async () => {
    const sdkSend = vi.fn(async () => 'msg-1');
    fake.create.mockResolvedValueOnce({
      ...sdkSession(),
      send: sdkSend,
      rpc: {
        mode: { set: async () => {} },
        model: { getCurrent: async () => ({ modelId: 'fake' }) },
        commands: { list: async () => ({ commands: [{ name: 'compact', description: 'Compact', allowDuringAgentExecution: false }] }) },
      },
    });
    const session = await new CopilotSdkChatDriver().start(opts);
    const handoff = vi.fn();
    const localOnly = vi.fn();

    await session.send([{ type: 'text', text: '/allow-all on' }], 'prompt', undefined, { attemptId: 'cop-hidden', onHandoffEntered: handoff, onLocalOnly: localOnly });
    expect(localOnly).toHaveBeenCalledWith('command_hidden');
    expect(handoff).not.toHaveBeenCalled();

    // Start a turn so /compact hits command_busy.
    await session.send([{ type: 'text', text: 'go' }], 'prompt', undefined, { attemptId: 'cop-go', onHandoffEntered: handoff });
    expect(handoff).toHaveBeenCalledTimes(1);

    await session.send([{ type: 'text', text: '/compact' }], 'steer', undefined, { attemptId: 'cop-busy', onHandoffEntered: handoff, onLocalOnly: localOnly });
    expect(localOnly).toHaveBeenCalledWith('command_busy');
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(sdkSend).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it('keeps post-write sdk.send rejections ambiguous (not ChatNonAdmissionError)', async () => {
    const sdkSend = vi.fn(async () => { throw new Error('socket closed mid-send'); });
    fake.create.mockResolvedValueOnce({ ...sdkSession(), send: sdkSend });
    const session = await new CopilotSdkChatDriver().start(opts);
    const handoff = vi.fn();

    const err = await session.send([{ type: 'text', text: 'boom' }], 'prompt', undefined, { attemptId: 'cop-post', onHandoffEntered: handoff }).catch((e) => e);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(Error);
    expect(isChatNonAdmissionError(err)).toBe(false);
    await session.close();
  });
});
