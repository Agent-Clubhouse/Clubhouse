/** Contract test: no CLI, socket, model, auth service, or real SDK is started. */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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
import { COPILOT_EAGER_TOOL_CEILING, CopilotSdkChatDriver, copilotCeilingExclusions } from './driver';
import { DISPATCHER_CORE_TOOLS, DISPATCHER_MENTIONED_TOOLS, isDispatcherCoreTool } from '../../services/dispatcher/dispatcher-internal-tools';

const sdkSession = () => ({
  sessionId: 'fake-session',
  send: async () => 'message-1',
  rpc: { mode: { set: async () => {} }, model: { getCurrent: async () => ({ modelId: 'fake' }) }, commands: { list: async () => ({ commands: [] }) } },
  disconnect: async () => {},
});

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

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
  it.each(['resume', 'new driver'] as const)('refuses old cards after %s of the same session', async (replacement) => {
    for (const kind of ['permission', 'question'] as const) {
      const driver = new CopilotSdkChatDriver();
      const options = { agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'ask' as const, resumeNativeSessionId: 'fake-session' };
      const raise = async (session: Awaited<ReturnType<typeof driver.start>>) => {
        const events: ChatEventDraft[] = [];
        const reading = (async () => { for await (const event of session.events) events.push(event); })();
        const config = fake.configs.at(-1);
        let answered = false;
        const answer = Promise.resolve(kind === 'permission'
          ? config.permissions.onRequest({ kind: 'shell', fullCommandText: 'printf synthetic' })
          : config.interaction.onUserInputRequest({ question: 'Synthetic choice?', choices: ['Yes'], allowFreeform: false })).then((result) => { answered = true; return result; });
        await vi.waitFor(() => expect(events.some((event) => event.type === (kind === 'permission' ? 'permission_request' : 'question'))).toBe(true));
        const request = events.find((event) => event.type === (kind === 'permission' ? 'permission_request' : 'question'))!;
        const requestId = (request.data as { requestId: string }).requestId;
        return { requestId, answer, reading, answered: () => answered, events };
      };
      const first = await driver.start(options);
      const old = await raise(first);
      await first.close();
      await old.answer;
      await old.reading;
      const next = await (replacement === 'resume' ? driver : new CopilotSdkChatDriver()).start(options);
      const current = await raise(next);
      try {
        expect(next.nativeSessionId).toBe(first.nativeSessionId);
        if (kind === 'permission') await expect(next.respondPermission(old.requestId, 'allow')).rejects.toThrow(/No pending/);
        else await expect(next.answerQuestion(old.requestId, { answer: 'Yes' })).rejects.toThrow(/No pending/);
        expect(current.answered()).toBe(false);
        expect(current.events.filter((event) => event.type === (kind === 'permission' ? 'permission_resolved' : 'question_resolved'))).toEqual([]);
        if (kind === 'permission') await next.respondPermission(current.requestId, 'allow');
        else {
          const question = current.events.find((event) => event.type === 'question');
          if (question?.type !== 'question') throw new Error('Synthetic question missing');
          await next.answerQuestion(current.requestId, { [question.data.questions[0].id]: 'Yes' });
        }
        await current.answer;
        expect(current.answered()).toBe(true);
      } finally { await next.close(); await current.answer; await current.reading; }
    }
  });

  it('returns the owned server child exit evidence for a restart stop', async () => {
    let exited = false;
    let finish!: () => void;
    const ended = new Promise<void>(resolve => { finish = resolve; });
    fake.launch.mockResolvedValueOnce({ host: '127.0.0.1', port: 12345, connectionToken: 'fake', exited: ended, kill: async () => { finish(); }, stderrTail: () => '', exitCode: () => null, exitConfirmed: () => exited });
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask' });
    expect(await session.stopForRestart!()).toEqual({ exitConfirmed: false });
    expect(session.hasExited!()).toBe(false);
    exited = true;
    expect(await session.stopForRestart!()).toEqual({ exitConfirmed: true });
    expect(session.hasExited!()).toBe(true);
  });

  it('acknowledges input only when its own user.message shows the agent read it, not when the SDK takes it', async () => {
    const answers: Array<(messageId: string) => void> = [];
    const send = vi.fn(() => new Promise<string>(resolve => { answers.push(resolve); }));
    fake.create.mockImplementationOnce(async (config) => { fake.configs.push(config); return { ...sdkSession(), send }; });
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask' });
    const read = (messageId: string, delivery: 'idle' | 'steering' | 'queued', agentId?: string) => fake.configs[0].events.onEvent({
      type: 'user.message', data: { content: 'go', messageId, delivery }, ...(agentId && { agentId }) });
    const post = async (delivery: 'prompt' | 'steer' | 'queued') => {
      const onAcknowledged = vi.fn(), count = send.mock.calls.length;
      const taken = session.send([{ type: 'text', text: 'go' }], delivery, undefined, { onAcknowledged });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(count + 1));
      return { onAcknowledged, answer: async (messageId: string) => { answers[count](messageId); await taken; } };
    };
    const idle = await post('prompt');
    await idle.answer('m1');
    read('someone-else', 'idle'); read('m1', 'idle', 'subagent');
    expect(idle.onAcknowledged).not.toHaveBeenCalled();
    read('m1', 'idle');
    expect(idle.onAcknowledged).toHaveBeenCalledOnce();

    // The event can come before the send is answered with the id.
    const steer = await post('steer');
    read('m2', 'steering');
    expect(steer.onAcknowledged).not.toHaveBeenCalled();
    await steer.answer('m2');
    expect(steer.onAcknowledged).toHaveBeenCalledOnce();

    const queued = await post('queued');
    await queued.answer('m3');
    expect(queued.onAcknowledged).not.toHaveBeenCalled();
    read('m3', 'queued');
    expect(queued.onAcknowledged).toHaveBeenCalledOnce();
    await session.close();
  });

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
    const switchModel = vi.fn(async () => ({ status: 'applied' }));
    fake.create.mockImplementationOnce(async (config) => {
      fake.configs.push(config);
      const sdk = sdkSession();
      return { ...sdk, switchModel, rpc: { ...sdk.rpc, model: { ...sdk.rpc.model, list }, provider: { add, updateModel } } };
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
    expect(switchModel).toHaveBeenCalledWith('next-model', undefined);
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
      await flushMicrotasks();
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
    // It keeps checking, since a sleep can bring the count back down (#3641), but says so once.
    count = COPILOT_EAGER_TOOL_CEILING + 2;
    await idle();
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
    await flushMicrotasks();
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

/**
 * A fake runtime catalog for #3641: the CLI's own tools, the user's MCP server
 * and the Clubhouse bridge, with the session's exclusions applied the way the
 * runtime applies tools.excludedTools (`mcp:<model-facing name>`). Until the
 * session's tools are initialized, getCurrentMetadata answers null, as the
 * runtime does.
 */
function fakeCatalog(opts: { own?: number; user?: number; clubhouse: string[]; initialized?: boolean }) {
  const own = Array.from({ length: opts.own ?? 20 }, (_, i) => ({ name: `builtin_${i}`, description: 'd' }));
  const user = Array.from({ length: opts.user ?? 0 }, (_, i) => ({ name: `mine-tool_${i}`, description: 'd', mcpServerName: 'mine', mcpToolName: `tool_${i}` }));
  const state = { clubhouse: [...opts.clubhouse], excluded: [] as string[], initialized: opts.initialized ?? true, history: [] as number[] };
  const clubhouse = () => state.clubhouse.map((bare) => ({ name: `clubhouse-${bare}`, description: 'd', mcpServerName: 'clubhouse', mcpToolName: bare }));
  const all = () => [...own, ...user, ...clubhouse()];
  const visible = () => all().filter((t) => !state.excluded.includes(`mcp:${t.name}`));
  const getCurrentMetadata = vi.fn(async () => {
    if (!state.initialized) return { tools: null };
    const tools = visible();
    // Over the ceiling the runtime defers every MCP tool and adds its search.
    return { tools: tools.length > COPILOT_EAGER_TOOL_CEILING ? [...tools.map((t) => ('mcpServerName' in t ? { ...t, deferLoading: true } : t)), { name: 'tool_search_tool', description: 's' }] : tools };
  });
  const initializeAndValidate = vi.fn(async () => { state.initialized = true; return {}; });
  const update = vi.fn(async (params: { tools?: { excludedTools?: string[] } }) => {
    state.excluded = [...(params.tools?.excludedTools ?? [])];
    // What the session offers after each update: a window over the ceiling would show here.
    state.history.push(visible().length);
    return {};
  });
  /** What the model gets up front: every visible tool at or under the ceiling, none of the MCP ones over it. */
  const upFront = () => {
    const tools = visible();
    return tools.length > COPILOT_EAGER_TOOL_CEILING ? tools.filter((t) => !('mcpServerName' in t)).map((t) => t.name) : tools.map((t) => t.name);
  };
  return { state, all, visible, upFront, getCurrentMetadata, initializeAndValidate, update };
}

/** Wire tools as tool-registry buildToolName names them, for a connected agent. */
const wires = (agent: string) => ['send_message', 'read_output', 'get_status', 'sleep_agent', 'check_connectivity', 'read_card', 'set_model'].map((s) => `clubhouse__${agent}_1_0__${s}`);
/** Clubhouse tools outside the core set, which the Dispatcher's text never mentions. */
const extras = (n: number) => Array.from({ length: n }, (_, i) => `extra_tool_${String(i).padStart(3, '0')}`);
const CORE = [...DISPATCHER_CORE_TOOLS];
/** Tools the Dispatcher's text names that aren't core, such as list_remote_requests. */
const MENTIONED = ['list_remote_requests', 'triage_remote_request', 'report_remote_request', 'list_other_dispatchers', 'list_handoffs', 'subscribe'];
/** The fake runtime answers at once, so a fit's RPCs settle within a few microtasks. */
const settleFit = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

describe('Copilot Dispatcher above the eager-tool ceiling (#3641)', () => {
  it('pins the Dispatcher\'s core tools and counts every connection tool as core', () => {
    expect([...DISPATCHER_CORE_TOOLS].sort()).toEqual([
      'answer_helper_question', 'connect_agents', 'create_managed_agent', 'delete_agents', 'disconnect_agents', 'dispose_helper', 'hand_off',
      'inspect_helper', 'list_abilities', 'list_agents', 'list_connections', 'list_helpers', 'list_pending_approvals', 'list_projects',
      'notify_user', 'read_memory', 'search_memory', 'sleep_helper', 'start_helper', 'start_work', 'tell_user', 'voice_call_context',
      'wake_helper', 'write_memory',
    ]);
    for (const wire of [...wires('worker'), 'group__g_1__post_message', 'browser__b1__navigate', 'terminal__t1__run']) expect(isDispatcherCoreTool(wire)).toBe(true);
    for (const other of ['list_settings', 'update_agent', 'clubhouse__not_a_wire', 'run_action']) expect(isDispatcherCoreTool(other)).toBe(false);
  });

  it('reads the tools the Dispatcher is told to use from its instructions and skills', () => {
    for (const name of MENTIONED) expect(DISPATCHER_MENTIONED_TOOLS.has(name)).toBe(true);
    for (const name of extras(3)) expect(DISPATCHER_MENTIONED_TOOLS.has(name)).toBe(false);
  });

  it('hides nothing at or under the ceiling', () => {
    for (const n of [0, 1, COPILOT_EAGER_TOOL_CEILING - 1, COPILOT_EAGER_TOOL_CEILING]) {
      const catalog = fakeCatalog({ own: 0, clubhouse: extras(n) });
      expect(copilotCeilingExclusions(catalog.all())).toEqual({ total: n, exclude: [], fits: true });
    }
    // tool_search_tool doesn't count toward it.
    const atCeiling = fakeCatalog({ own: 0, clubhouse: extras(COPILOT_EAGER_TOOL_CEILING) }).all();
    expect(copilotCeilingExclusions([...atCeiling, { name: 'tool_search_tool' }]).exclude).toEqual([]);
  });

  it('hides exactly the overflow, only from non-core Clubhouse tools, never core, user or CLI tools', () => {
    for (const over of [1, 7, 30]) {
      const catalog = fakeCatalog({ own: 20, user: 15, clubhouse: [...CORE, ...wires('a'), ...wires('b'), ...extras(COPILOT_EAGER_TOOL_CEILING - 20 - 15 - CORE.length - 14 + over)] });
      const { total, exclude, fits } = copilotCeilingExclusions(catalog.all());
      expect(total).toBe(COPILOT_EAGER_TOOL_CEILING + over);
      expect(fits).toBe(true);
      expect(exclude).toHaveLength(over);
      for (const name of exclude) expect(name).toMatch(/^clubhouse-extra_tool_\d{3}$/);
      // The most recently listed go first, so the same catalog always hides the same tools.
      expect(exclude).toEqual(copilotCeilingExclusions(catalog.all()).exclude);
    }
  });

  it('hides tools the Dispatcher\'s text mentions only after every tool it doesn\'t', () => {
    // Mentioned tools listed last, where list order alone would hide them first; 12 over the ceiling.
    const crowded = fakeCatalog({ own: COPILOT_EAGER_TOOL_CEILING - CORE.length - 10 - MENTIONED.length + 12, clubhouse: [...CORE, ...extras(10), ...MENTIONED] });
    const { exclude, fits } = copilotCeilingExclusions(crowded.all());
    expect(fits).toBe(true);
    expect(exclude).toHaveLength(crowded.all().length - COPILOT_EAGER_TOOL_CEILING);
    // Every unmentioned tool first, then mentioned ones, most recently listed first.
    expect(exclude.slice(0, 10).sort()).toEqual(extras(10).map((n) => `clubhouse-${n}`));
    expect(exclude.slice(10)).toEqual(MENTIONED.slice().reverse().slice(0, exclude.length - 10).map((n) => `clubhouse-${n}`));
  });

  it('hides nothing when hiding every non-core Clubhouse tool still wouldn\'t fit', () => {
    const catalog = fakeCatalog({ own: 20, user: 100, clubhouse: [...CORE, ...extras(5)] });
    expect(copilotCeilingExclusions(catalog.all())).toEqual({ total: 20 + 100 + CORE.length + 5, exclude: [], fits: false });
  });

  const start = async (catalog: ReturnType<typeof fakeCatalog>, opts: { loadAllTools?: boolean; defaults?: Record<string, unknown> } = {}) => {
    const send = vi.fn(async () => 'message-1');
    fake.create.mockImplementationOnce(async (config) => {
      fake.configs.push(config);
      const s = sdkSession();
      return { ...s, send, rpc: { ...s.rpc, tools: { getCurrentMetadata: catalog.getCurrentMetadata, initializeAndValidate: catalog.initializeAndValidate }, options: { update: catalog.update } } };
    });
    const log = vi.fn();
    const session = await new CopilotSdkChatDriver({ log, ...(opts.defaults && { sessionDefaults: opts.defaults }) })
      .start({ agentId: 'dispatcher', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'ask', loadAllTools: opts.loadAllTools ?? true });
    const config = fake.configs.at(-1);
    const emit = async (type: string) => {
      config.events.onEvent({ type, data: {} });
      await settleFit();
    };
    return { session, log, emit, send };
  };
  const coreNames = (catalog: ReturnType<typeof fakeCatalog>) => catalog.all().filter((t) => 'mcpToolName' in t && isDispatcherCoreTool(String(t.mcpToolName))).map((t) => t.name);
  const warns = (log: ReturnType<typeof vi.fn>) => log.mock.calls.filter(([level]) => level === 'warn');

  it('fits before the start returns, initializing tools first, so the first message never goes over the ceiling', async () => {
    const catalog = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(100)], initialized: false });
    const { session } = await start(catalog);
    // No event yet: the start itself built the tool list and fitted it.
    expect(catalog.initializeAndValidate).toHaveBeenCalled();
    expect(catalog.visible()).toHaveLength(COPILOT_EAGER_TOOL_CEILING);
    for (const name of coreNames(catalog)) expect(catalog.upFront()).toContain(name);
    await session.close();
  });

  it('starts a turn only once a fit under way has applied, so the message goes out on the fitted list', async () => {
    const catalog = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(100)] });
    const { session, send, emit } = await start(catalog);
    // A wake lands and the runtime's answer about it is slow.
    catalog.state.clubhouse.push(...wires('w1'));
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    catalog.getCurrentMetadata.mockImplementationOnce(async () => { await slow; return { tools: catalog.visible() }; });
    await emit('session.tools_updated');
    const sent = session.send([{ type: 'text', text: 'go' }], 'prompt');
    await settleFit();
    expect(send).not.toHaveBeenCalled();
    answer();
    await sent;
    expect(send).toHaveBeenCalledTimes(1);
    // The wake's wire tools were fitted before the message went out.
    expect(catalog.visible()).toHaveLength(COPILOT_EAGER_TOOL_CEILING);
    expect(catalog.upFront().filter((n) => n.endsWith('__send_message'))).toHaveLength(1);
    await session.close();
  });

  it('treats an uninitialized tool list as unknown, not empty', async () => {
    const catalog = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(100)], initialized: false });
    catalog.initializeAndValidate.mockImplementation(async () => ({}));
    const { session, emit } = await start(catalog);
    expect(catalog.update).not.toHaveBeenCalled();
    // Once the runtime has built it, the next check fits it.
    catalog.state.initialized = true;
    await emit('session.tools_updated');
    expect(catalog.visible()).toHaveLength(COPILOT_EAGER_TOOL_CEILING);
    await session.close();
  });

  it('keeps every core Dispatcher tool up front with more than 120 tools loaded, and offers the rest when a sleep makes room', async () => {
    // 20 CLI tools, 10 of the user's, the core set, one awake agent's wire tools and enough other Clubhouse tools to cross.
    const catalog = fakeCatalog({ own: 20, user: 10, clubhouse: [...CORE, ...wires('w1'), ...extras(COPILOT_EAGER_TOOL_CEILING - 20 - 10 - CORE.length - 7 + 9)], initialized: false });
    expect(catalog.all()).toHaveLength(COPILOT_EAGER_TOOL_CEILING + 9);
    // Without the fit, the defect: every Clubhouse tool behind search.
    expect(catalog.upFront()).not.toContain('clubhouse-create_managed_agent');

    const { session, log, emit } = await start(catalog);
    expect(catalog.visible()).toHaveLength(COPILOT_EAGER_TOOL_CEILING);
    for (const name of coreNames(catalog)) expect(catalog.upFront()).toContain(name);
    expect(catalog.upFront()).toContain('clubhouse-create_managed_agent');
    expect(catalog.upFront()).toContain('clubhouse-start_work');
    expect(catalog.upFront().filter((n) => n.startsWith('mine-'))).toHaveLength(10);
    expect(catalog.state.excluded).toHaveLength(9);
    for (const entry of catalog.state.excluded) expect(entry).toMatch(/^mcp:clubhouse-extra_tool_/);

    // A second agent wakes: 7 more wire tools, and the runtime says its tools changed.
    catalog.state.clubhouse.push(...wires('w2'));
    await emit('session.tools_updated');
    expect(catalog.visible()).toHaveLength(COPILOT_EAGER_TOOL_CEILING);
    for (const name of coreNames(catalog)) expect(catalog.upFront()).toContain(name);
    expect(catalog.upFront().filter((n) => n.endsWith('__send_message'))).toHaveLength(2);
    expect(catalog.state.excluded).toHaveLength(16);

    // Both sleep: room again, so nothing stays hidden that needn't be.
    catalog.state.clubhouse = catalog.state.clubhouse.filter((n) => !n.includes('__'));
    await emit('session.idle');
    expect(catalog.state.excluded).toHaveLength(2);
    expect(catalog.visible()).toHaveLength(COPILOT_EAGER_TOOL_CEILING);
    // Each refit was one update, never everything shown in between.
    expect(catalog.update).toHaveBeenCalledTimes(3);
    expect(catalog.state.history.every((n) => n <= COPILOT_EAGER_TOOL_CEILING)).toBe(true);
    expect(warns(log)).toEqual([]);
    // Counts only in the log, never a tool name.
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/extra_tool|mine-tool/);
    await session.close();
  });

  it('never duplicates a tool or hides one twice across repeated changes', async () => {
    const catalog = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(100)] });
    const { session, emit } = await start(catalog);
    for (const type of ['session.idle', 'session.tools_updated', 'session.idle', 'session.mcp_server_tools_loaded']) {
      await emit(type);
      const names = catalog.visible().map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
      expect(new Set(catalog.state.excluded).size).toBe(catalog.state.excluded.length);
      expect(names).toHaveLength(COPILOT_EAGER_TOOL_CEILING);
    }
    // An unchanged list asks the runtime for nothing more.
    expect(catalog.update).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it('applies no exclusions when hiding can\'t make it fit, and shows again what it hid once that happens', async () => {
    const crowded = fakeCatalog({ own: 20, user: 100, clubhouse: [...CORE, ...extras(5)] });
    const first = await start(crowded);
    await first.emit('session.idle');
    expect(crowded.update).not.toHaveBeenCalled();
    expect(crowded.state.excluded).toEqual([]);
    expect(warns(first.log)).toHaveLength(1);
    expect(warns(first.log)[0][2]).toEqual({ agentId: 'dispatcher', total: 20 + 100 + CORE.length + 5, ceiling: COPILOT_EAGER_TOOL_CEILING });
    await first.session.close();

    // Fitting at first, then a user server grows past what hiding can make up.
    const growing = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(100)] });
    const second = await start(growing);
    expect(growing.state.excluded).toHaveLength(20 + CORE.length + 100 - COPILOT_EAGER_TOOL_CEILING);
    growing.state.clubhouse.push(...Array.from({ length: 110 }, (_, i) => `clubhouse__agent${i}_1_0__send_message`));
    await second.emit('session.tools_updated');
    expect(growing.state.excluded).toEqual([]);
    await second.session.close();
  });

  it('changes nothing at or under the ceiling, and nothing for a start that doesn\'t load every tool', async () => {
    const at = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(COPILOT_EAGER_TOOL_CEILING - 20 - CORE.length)] });
    const first = await start(at);
    await first.emit('session.idle');
    await first.emit('session.tools_updated');
    expect(at.update).not.toHaveBeenCalled();
    expect(at.upFront()).toHaveLength(COPILOT_EAGER_TOOL_CEILING);
    await first.session.close();

    const over = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(200)] });
    const other = await start(over, { loadAllTools: false });
    await other.emit('session.idle');
    await other.emit('session.tools_updated');
    expect(over.getCurrentMetadata).not.toHaveBeenCalled();
    expect(over.initializeAndValidate).not.toHaveBeenCalled();
    expect(over.update).not.toHaveBeenCalled();
    await other.session.close();
  });

  it('keeps the exclusions the session started with under its own', async () => {
    const catalog = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(110)] });
    const { session } = await start(catalog, { defaults: { tools: { excludedTools: ['builtin:web_fetch'] } } });
    expect(catalog.state.excluded[0]).toBe('builtin:web_fetch');
    expect(catalog.state.excluded.slice(1).every((e) => e.startsWith('mcp:clubhouse-extra_tool_'))).toBe(true);
    await session.close();
  });

  it('falls back to the runtime\'s search with exactly one count-only warning when the runtime refuses to hide tools', async () => {
    const catalog = fakeCatalog({ own: 20, clubhouse: [...CORE, ...extras(110)] });
    catalog.update.mockRejectedValue(new Error('synthetic refusal with detail'));
    const { session, log, emit } = await start(catalog);
    catalog.state.clubhouse.push('extra_more');
    await emit('session.idle');
    expect(catalog.update).toHaveBeenCalledTimes(1);
    expect(warns(log)).toHaveLength(1);
    expect(warns(log)[0][2]).toEqual({ agentId: 'dispatcher', total: 20 + CORE.length + 110, ceiling: COPILOT_EAGER_TOOL_CEILING, hidingRefused: true });
    expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic refusal');
    await session.close();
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

describe('Copilot sandbox state reports (#3885)', () => {
  const state = (revision: number, enabled: boolean, extra: Record<string, unknown> = {}) => ({
    type: 'session.sandbox_state_changed',
    data: { incarnation: 1, revision, config: { enabled }, configSource: 'managed', autoApproveBypass: false, disabledForSession: false, sessionOverride: null },
    ...extra,
  });

  it('says what the provider reports, skips stale and subagent reports, and leaves the level alone', async () => {
    const session = await new CopilotSdkChatDriver().start({ agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'full_access' });
    const drafts: Array<{ type: string; data: any }> = [];
    const done = (async () => { for await (const d of session.events) drafts.push(d as never); })();
    const emit = (event: unknown) => (fake.configs[0] as any).events.onEvent(event);

    emit(state(2, true));
    emit(state(1, false)); // older than the last one
    emit(state(2, false)); // a repeat of its revision
    emit(state(3, true)); // newer, nothing different to say
    emit(state(4, false, { agentId: 'subagent-1' }));
    emit(state(5, false));
    await session.close();
    await done;

    expect(drafts.filter((d) => d.type === 'notice' && d.data.code === 'sandbox_state').map((d) => d.data.message)).toEqual([
      'Copilot reports its sandbox is on, which can limit what this level allows.',
      'Copilot reports its sandbox is off.',
    ]);
    expect(drafts.filter((d) => d.type === 'mode_changed')).toEqual([]);
    expect(drafts.filter((d) => d.type === 'protocol_unknown')).toEqual([]);
  });
});

describe('Copilot model-switch compaction (#6308)', () => {
  const confirmation = { targetModelDisplayName: 'Smaller', currentTokens: 120_000, targetLimit: 80_000 };
  const ask = { status: 'confirmation_required', modelId: 'original', confirmation };
  const applied = { status: 'applied', modelState: { modelId: 'small', reasoningEffort: 'high' } };

  async function open(opts: { resumeNativeSessionId?: string; effort?: string; model?: string } = {}, startupFailure?: Error) {
    const switchModel = vi.fn().mockResolvedValue(ask);
    if (startupFailure) switchModel.mockRejectedValueOnce(startupFailure);
    const invoke = vi.fn().mockResolvedValue({ kind: 'set-model', model: 'small', reasoningEffort: 'high' });
    const sdk = sdkSession();
    const create = async (config: unknown) => {
      fake.configs.push(config);
      return {
        ...sdk, switchModel, abort: vi.fn(async () => {}),
        rpc: {
          ...sdk.rpc,
          model: { getCurrent: async () => ({ modelId: 'original', reasoningEffort: 'low' }) },
          commands: { list: async () => ({ commands: [{ name: 'model' }] }), invoke },
        },
      };
    };
    fake.create.mockImplementationOnce(create);
    fake.resume.mockImplementationOnce((_id, config) => create(config));
    const session = await new CopilotSdkChatDriver().start({
      agentId: 'a', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake', level: 'full_access', ...opts,
    });
    const config = fake.configs.at(-1);
    const emit = (type: string, data: object = {}) => config.events.onEvent({ type, data });
    const events: ChatEventDraft[] = [];
    const reading = (async () => { for await (const e of session.events) events.push(e); })();
    onTestFinished(async () => {
      await session.close();
      await reading;
    });
    const questions = () => events.filter(e => e.type === 'question');
    const changes = () => events.filter(e => e.type === 'model_changed');
    const warnings = () => events.filter(e => e.type === 'error' || (e.type === 'notice' && e.data.level === 'warn'));
    await flushMicrotasks();
    return { session, switchModel, invoke, config, events, questions, changes, warnings, emit, reading };
  }

  it('asks once at Full access, preserves the exact target and effort, and reports only applied changes', async () => {
    const { session, switchModel, questions, changes, events, emit } = await open();
    const result = await session.setModel('small', 'high');
    await flushMicrotasks();
    const { requestId, questions: choices } = questions()[0].data;
    expect(result).toEqual({ status: 'confirmation_required', requestId });
    expect(questions()[0].data.userOnly).toBe(true);
    expect(choices).toEqual([{
      id: 'decision', prompt: expect.stringMatching(/Smaller.*high.*summarize/), allowFreeText: false, cancelOptionId: 'cancel',
      options: [{ id: 'compact', label: 'Compact and switch' }, { id: 'cancel', label: 'Keep current model' }],
    }]);
    expect(changes()).toEqual([]);
    await expect(session.setModel('different')).rejects.toThrow(/Finish the current/);
    await expect(session.answerQuestion(requestId, { decision: ['compact'] })).rejects.toThrow(/Choose/);
    expect(switchModel).toHaveBeenCalledTimes(1);
    switchModel.mockImplementationOnce(async () => {
      emit('session.compaction_start');
      emit('session.compaction_complete', { success: true });
      emit('session.model_change', { newModel: 'small', reasoningEffort: 'high' });
      return applied;
    });
    await session.answerQuestion(requestId, { decision: 'compact' });
    await expect(session.answerQuestion(requestId, { decision: 'compact' })).rejects.toThrow(/No pending/);
    expect(switchModel.mock.calls).toEqual([
      ['small', { reasoningEffort: 'high' }], ['small', { reasoningEffort: 'high', compactionDecision: 'compact' }],
    ]);
    expect(questions()).toHaveLength(1);
    expect(changes().map(e => e.data)).toEqual([{ modelId: 'small', effort: 'high' }]);
    expect(events.filter(e => e.type === 'notice').map(e => e.data.code)).toContain('compacted');
    switchModel.mockResolvedValueOnce({ status: 'applied', modelId: 'next' });
    await session.setModel('next');
    expect(switchModel).toHaveBeenLastCalledWith('next', { reasoningEffort: 'high' });
  });

  it('cancels cleanly and refuses a stale reply after a new selection, retaining the original effort', async () => {
    const { session, switchModel, questions, changes, warnings } = await open();
    await session.setModel('small', 'high');
    const { requestId } = questions()[0].data;
    switchModel.mockResolvedValueOnce({ status: 'cancelled', modelId: 'original' });
    await session.answerQuestion(requestId, { decision: 'cancel' });
    expect(switchModel).toHaveBeenLastCalledWith('small', { reasoningEffort: 'high', compactionDecision: 'cancel' });
    await session.setModel('another');
    await expect(session.answerQuestion(requestId, { decision: 'compact' })).rejects.toThrow(/No pending/);
    expect(switchModel).toHaveBeenLastCalledWith('another', { reasoningEffort: 'low' });
    expect(questions()[1].data.requestId).not.toBe(requestId);
    expect(changes()).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it.each(['compact', 'cancel'])('takes the same decision for /model (%s), without a failed command or open turn', async decision => {
    const { session, switchModel, invoke, questions, changes, events, warnings } = await open();
    await session.send([{ type: 'text', text: '/model small high' }], 'prompt');
    await flushMicrotasks(32);
    expect(invoke).toHaveBeenCalledWith({ name: 'model', input: 'small high' });
    expect(questions()[0].turnId).toBeUndefined();
    expect(events.filter(e => e.type === 'turn_ended')).toHaveLength(1);
    switchModel.mockResolvedValueOnce(decision === 'compact' ? applied : { status: 'cancelled' });
    await session.answerQuestion(questions()[0].data.requestId, { decision });
    expect(switchModel).toHaveBeenLastCalledWith('small', { reasoningEffort: 'high', compactionDecision: decision });
    expect(changes()).toHaveLength(decision === 'compact' ? 1 : 0);
    expect(warnings()).toEqual([]);
  });

  it.each([undefined, 'resumed'])('opens before an effort decision on create/resume (%s), reporting the real model', async resumeNativeSessionId => {
    const { session, switchModel, config, events, questions, changes, warnings } = await open({ model: 'small', effort: 'high', resumeNativeSessionId });
    expect(config.github?.interactiveUser).toBeUndefined();
    expect(switchModel).toHaveBeenCalledExactlyOnceWith('small', { reasoningEffort: 'high' });
    expect(events.find(e => e.type === 'session_info')?.data).toMatchObject({ model: 'original', effort: 'low' });
    expect(changes()).toEqual([]);
    switchModel.mockResolvedValueOnce(applied);
    await session.answerQuestion(questions()[0].data.requestId, { decision: 'compact' });
    expect(changes().map(e => e.data)).toEqual([{ modelId: 'small', effort: 'high' }]);
    expect(warnings()).toEqual([]);
  });

  it('explains an extra conversion request, with a safe fallback if the optional projection is absent', async () => {
    const { session, switchModel, questions } = await open();
    switchModel.mockResolvedValueOnce({ ...ask, confirmation: { ...confirmation, historyConversionModelDisplayName: 'Earlier' } });
    await session.setModel('small');
    expect(questions()[0].data.questions[0].prompt).toMatch(/Smaller.*Earlier.*extra model request/);
    switchModel.mockResolvedValueOnce({ status: 'cancelled' }).mockResolvedValueOnce({ status: 'confirmation_required' });
    await session.answerQuestion(questions()[0].data.requestId, { decision: 'cancel' });
    await session.setModel('new-target');
    expect(questions()[1].data.questions[0].prompt).toContain('new-target');
  });

  it('keeps startup usable after an effort failure and reports why it was not applied', async () => {
    const { session, switchModel, warnings, changes } = await open({ effort: 'high' }, new Error('unsupported effort'));
    expect(warnings()).toMatchObject([{ data: { code: 'effort_not_applied', message: expect.stringContaining('unsupported effort') } }]);
    expect(changes()).toEqual([]);
    await session.setModel('small');
    expect(switchModel).toHaveBeenLastCalledWith('small', { reasoningEffort: 'low' });
  });

  it.each(['rejection', 'failed', 'confirmation_required'])('surfaces a failed retry (%s) once and allows a fresh selection', async failure => {
    const { session, switchModel, questions, changes, warnings } = await open();
    await session.setModel('small', 'high');
    if (failure === 'rejection') switchModel.mockRejectedValueOnce(new Error('compaction failed'));
    else switchModel.mockResolvedValueOnce({ status: failure, message: 'compaction failed' });
    await session.answerQuestion(questions()[0].data.requestId, { decision: 'compact' });
    await flushMicrotasks();
    expect(warnings()).toMatchObject([{ type: 'notice', data: { code: 'model_switch_failed', message: expect.stringMatching(/small.*retry/) } }]);
    expect(changes()).toEqual([]);
    expect(questions()).toHaveLength(1);
    await session.setModel('small');
    expect(switchModel).toHaveBeenLastCalledWith('small', { reasoningEffort: 'low' });
    switchModel.mockResolvedValueOnce(applied);
    await session.answerQuestion(questions()[1].data.requestId, { decision: 'compact' });
    expect(changes()).toHaveLength(1);
  });

  it('avoids claiming a deferred switch until the CLI reports it', async () => {
    const { session, switchModel, emit, changes } = await open();
    switchModel.mockResolvedValueOnce({ deferred: true, modelId: 'original', status: 'applied' });
    expect(await session.setModel('small')).toEqual({ status: 'deferred' });
    expect(changes()).toEqual([]);
    emit('session.model_change', { newModel: 'small' });
    await flushMicrotasks();
    expect(changes().map(e => e.data)).toEqual([{ modelId: 'small' }]);
  });

  it.each(['interrupt', 'close', 'exit', 'shutdown', 'model change', 'abort', 'aborted idle', 'expiry'])('retires the question on %s without authorizing compaction', async how => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { session, switchModel, emit, questions, events, reading } = await open();
    await session.setModel('small');
    const { requestId } = questions()[0].data;
    if (how === 'close') await session.close();
    if (how === 'interrupt') await session.interrupt();
    if (how === 'exit') { await fake.kill(); await reading; }
    if (how === 'shutdown') emit('session.shutdown');
    if (how === 'abort') emit('abort');
    if (how === 'aborted idle') emit('session.idle', { aborted: true });
    if (how === 'model change') emit('session.model_change', { newModel: 'different' });
    if (how === 'expiry') await vi.advanceTimersByTimeAsync(300_000);
    await flushMicrotasks();
    await expect(session.answerQuestion(requestId, { decision: 'compact' })).rejects.toThrow(/No pending/);
    expect(events.filter(e => e.type === 'question_resolved')).toMatchObject([{ data: { requestId, cancelled: true } }]);
    expect(switchModel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores an interrupted /model result after idle without ending a later turn', async () => {
    const { session, switchModel, invoke, emit, events } = await open();
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await session.send([{ type: 'text', text: '/model small' }], 'prompt');
    await session.interrupt();
    emit('session.idle', { aborted: true });
    await session.send([{ type: 'text', text: 'continue' }], 'prompt');
    finish({ kind: 'set-model', model: 'small' });
    await flushMicrotasks();
    expect(switchModel).not.toHaveBeenCalled();
    expect(events.filter(e => e.type === 'turn_started')).toHaveLength(2);
    expect(events.filter(e => e.type === 'turn_ended')).toHaveLength(1);
  });

  it('fences the SDK call when interrupted before registration finishes', async () => {
    const { session, switchModel } = await open();
    const switching = session.setModel('small');
    await session.interrupt();
    expect(await switching).toEqual({ status: 'cancelled' });
    expect(switchModel).not.toHaveBeenCalled();
  });

  it('never substitutes a requested model for an unchanged or cancelled result', async () => {
    const { session, switchModel, changes } = await open();
    for (const status of ['unchanged', 'cancelled']) {
      switchModel.mockResolvedValueOnce({ status });
      expect(await session.setModel('small', 'high')).toEqual({ status });
    }
    expect(changes()).toEqual([]);
  });

  it.each([true, false])('settles a failed compaction once, even if the completion is missing (reported: %s)', async reported => {
    const { session, switchModel, questions, warnings, emit, changes } = await open();
    await session.setModel('small');
    switchModel.mockImplementationOnce(async () => {
      emit('session.compaction_start');
      if (reported) emit('session.compaction_complete', { success: false, error: 'cannot summarize' });
      throw new Error('cannot summarize');
    });
    await session.answerQuestion(questions()[0].data.requestId, { decision: 'compact' });
    await flushMicrotasks();
    expect(warnings()).toMatchObject([{ data: { code: 'compaction_failed', message: expect.stringContaining('cannot summarize') } }]);
    expect(changes()).toEqual([]);
  });

  it('keeps the CLI-reported effort over a conflicting immediate result', async () => {
    const { session, switchModel, changes, emit } = await open();
    switchModel.mockImplementationOnce(async () => {
      emit('session.model_change', { newModel: 'original', reasoningEffort: 'medium' });
      return { status: 'applied', modelId: 'original' };
    });
    await session.setModel('original', 'high');
    expect(changes().map(e => e.data)).toEqual([{ modelId: 'original', effort: 'medium' }]);
  });

  it('bounds a stuck confirmation RPC and ignores its late result', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { session, switchModel, questions, warnings, changes } = await open();
    await session.setModel('small');
    let finish!: (value: unknown) => void;
    switchModel.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const answering = session.answerQuestion(questions()[0].data.requestId, { decision: 'compact' });
    await vi.advanceTimersByTimeAsync(120_000);
    await answering;
    expect(warnings()).toMatchObject([{ data: { code: 'model_switch_failed' } }]);
    finish(applied);
    await flushMicrotasks();
    expect(changes()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('settles an in-flight SDK call on close and ignores a late result (retry: %s)', async retry => {
    const { session, switchModel, questions, changes, reading } = await open();
    if (retry) await session.setModel('small');
    let finish!: (value: unknown) => void;
    switchModel.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = retry ? session.answerQuestion(questions()[0].data.requestId, { decision: 'compact' }) : session.setModel('small');
    await flushMicrotasks();
    await expect(session.setModel('other')).rejects.toThrow(/Finish the current/);
    await session.close();
    await pending;
    finish(retry ? applied : ask);
    await reading;
    expect(questions()).toHaveLength(retry ? 1 : 0);
    expect(changes()).toEqual([]);
  });
});
