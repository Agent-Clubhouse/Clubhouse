import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatDriverSession, ChatDriverStartOptions } from '../../../shared/chat/runtime';
import type { ChatEvent, ChatEventDraft } from '../../../shared/chat/events';
import type { InitializeResponse, SessionConfigOption, SessionUpdate } from './protocol';
import { AcpModelUnavailableError, createAcpChatDriver, type AcpLaunchSpec } from './driver';
import { ACP_LEGACY_SET_MODEL, readLegacyModels, type LegacySessionModelState } from './legacy-models';
import { ScriptedAcpAgent, type ScriptedAgentOptions } from './testing/scripted-agent';

const disk = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => disk.root } }));
vi.mock('../../services/log-service', () => ({ appLog: vi.fn() }));
import { appendChatEvent, flushAllTranscripts, readChatTranscript, resetTranscriptCache } from '../../services/agent-runtime/chat-transcript';

const MODELS: LegacySessionModelState = { currentModelId: 'legacy-a', availableModels: [
  { modelId: 'legacy-a', name: 'Legacy A' }, { modelId: 'legacy-b', name: 'Legacy B' }, { modelId: 'legacy-c', name: 'Legacy C' },
] };
const CONFIG: SessionConfigOption[] = [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'config-alias', options: [{ value: 'config-alias', name: 'Config Alias' }] },
  { id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
];
const INIT: InitializeResponse = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } };
const SPEC: AcpLaunchSpec = { id: 'antigravity_acp', provider: 'antigravity-cli', args: () => ['acp'], legacyModels: true, unofferedModel: 'refuse' };
const START: ChatDriverStartOptions = { agentId: 'models', provider: 'antigravity-cli', cwd: '/inert', binaryPath: '/inert/agy', level: 'ask' };
const sessions: ChatDriverSession[] = [];

class Sink {
  readonly drafts: ChatEventDraft[] = [];
  private writes: Promise<unknown> = Promise.resolve();
  constructor(session: ChatDriverSession, persist = false) {
    void (async () => {
      for await (const draft of session.events) {
        this.drafts.push(draft);
        if (persist) {
          const event = { ...draft, v: 2, agentId: 'models', sessionId: 'app', seq: this.drafts.length, ts: this.drafts.length } as ChatEvent;
          this.writes = this.writes.then(() => appendChatEvent(event));
        }
      }
    })();
  }
  async flush() { for (let i = 0; i < 16; i++) await Promise.resolve(); await this.writes; await flushAllTranscripts(); }
  info() { return this.drafts.filter((d) => d.type === 'session_info'); }
}
async function open(agentOptions: ScriptedAgentOptions = {}, start: Partial<ChatDriverStartOptions> = {}, spec = SPEC, persist = false) {
  const agent = new ScriptedAcpAgent({ initialize: INIT, legacyModels: MODELS, configOptions: CONFIG, ...agentOptions });
  const driver = createAcpChatDriver(spec, { connect: () => agent.connector, timeouts: { requestMs: 60, loadMs: 100 } });
  const session = await driver.start({ ...START, ...start });
  sessions.push(session);
  const sink = new Sink(session, persist);
  await vi.waitFor(() => expect(sink.info().length).toBeGreaterThan(0));
  return { agent, session, sink };
}
const conversation = (drafts: Array<{ type: string }>) => drafts.filter((d) => !['session_info', 'model_changed'].includes(d.type));
beforeEach(() => { disk.root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-model-fixture-')); resetTranscriptCache(); });
afterEach(async () => { for (const session of sessions.splice(0)) await session.close(); await flushAllTranscripts(); resetTranscriptCache(); fs.rmSync(disk.root, { recursive: true, force: true }); });

describe('opted-in legacy ACP models', () => {
  it('uses the advertised legacy catalogue/current id, keeping the unrelated config alias out of the picker', async () => {
    const { session, sink } = await open();
    expect(session.capabilities.modelSwitch).toBe('per_turn');
    expect(sink.info().at(-1)?.data).toMatchObject({ model: 'legacy-a', models: [{ id: 'legacy-a', label: 'Legacy A' }, { id: 'legacy-b', label: 'Legacy B' }, { id: 'legacy-c', label: 'Legacy C' }], efforts: ['low', 'high'] });
  });

  it.each(['new', 'resume', 'load'] as const)('applies and confirms a requested model on %s without replay or a new process', async (surface) => {
    const { agent, session, sink } = await open({
      initialize: { ...INIT, agentCapabilities: { ...INIT.agentCapabilities, ...(surface === 'resume' && { sessionCapabilities: { resume: {}, close: {} } }) } },
      sessions: { existing: [] },
    }, { ...(surface !== 'new' && { resumeNativeSessionId: 'existing' }), model: 'legacy-b' });
    expect(sink.info().at(-1)?.data.model).toBe('legacy-b');
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([{ sessionId: session.nativeSessionId, modelId: 'legacy-b' }]);
    expect(agent.sentRequests('session/load').length).toBe(surface === 'load' ? 2 : 1);
    expect(agent.connections).toBe(1);
    expect(agent.promptsWritten).toBe(0);
    expect(conversation(sink.drafts)).toEqual([]);
  });

  it.each(['default', 'Default', '  DEFAULT  ', '', '   ', undefined])('treats startup model %j as unset: no model request, the CLI keeps its own model', async (model) => {
    const { agent, session, sink } = await open({}, { model });
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([]);
    expect(agent.sentRequests('session/set_config_option')).toEqual([]);
    expect(sink.info().at(-1)?.data.model).toBe('legacy-a');
    expect(session.capabilities.modelSwitch).toBe('per_turn');
    expect(agent.promptsWritten).toBe(0);
  });

  it('still applies effort when the startup model is "default"', async () => {
    const { agent } = await open({}, { model: 'default', effort: 'high' });
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([]);
    expect(agent.sentRequests('session/set_config_option')).toEqual([{ sessionId: 'session-1', configId: 'thinking', value: 'high' }]);
  });

  it('still sets an advertised concrete startup model, trimmed', async () => {
    const { agent, session, sink } = await open({}, { model: ' legacy-c ' });
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([{ sessionId: session.nativeSessionId, modelId: 'legacy-c' }]);
    expect(sink.info().at(-1)?.data.model).toBe('legacy-c');
  });

  it('refuses a concrete startup model the account does not offer with one unwrapped AcpModelUnavailableError', async () => {
    const agent = new ScriptedAcpAgent({ initialize: INIT, legacyModels: MODELS, configOptions: CONFIG });
    const driver = createAcpChatDriver(SPEC, { connect: () => agent.connector });
    const error = await driver.start({ ...START, model: 'legacy-z' }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AcpModelUnavailableError);
    expect(error).toMatchObject({ name: 'AcpModelUnavailableError', code: 'model_unavailable', model: 'legacy-z' });
    expect((error as Error).message).toBe('legacy-z is not available for this account. Choose another model and start again.');
    expect((error as Error).cause).toBeUndefined();
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([]);
    expect(agent.promptsWritten).toBe(0);
  });

  it.each(['default', ' Default ', '', undefined])('treats startup model %j as unset on a modern-only provider too', async (model) => {
    const { agent, sink } = await open({}, { model }, { ...SPEC, legacyModels: undefined });
    expect(agent.sentRequests('session/set_config_option')).toEqual([]);
    expect(sink.info().at(-1)?.data.model).toBe('config-alias');
    expect(sink.drafts.some((d) => d.type === 'notice')).toBe(false);
  });

  it('refuses an unoffered startup model on a modern-only provider with one AcpModelUnavailableError', async () => {
    const agent = new ScriptedAcpAgent({ initialize: INIT, configOptions: CONFIG });
    const driver = createAcpChatDriver({ ...SPEC, legacyModels: undefined }, { connect: () => agent.connector });
    const error = await driver.start({ ...START, model: 'legacy-z' }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AcpModelUnavailableError);
    expect((error as Error).message).toBe('legacy-z is not available for this account. Choose another model and start again.');
    expect(agent.sentRequests('session/set_config_option')).toEqual([]);
  });

  it.each((['new', 'resume', 'load'] as const).flatMap((surface) => (['missing', 'wrong'] as const).map((reply) => [surface, reply] as const)))('refuses an unconfirmed startup model after %s (%s), with no prompt or restart', async (surface, reply) => {
    const agent: ScriptedAcpAgent = new ScriptedAcpAgent({
      initialize: { ...INIT, agentCapabilities: { ...INIT.agentCapabilities, ...(surface === 'resume' && { sessionCapabilities: { resume: {}, close: {} } }) } },
      sessions: { existing: [] }, legacyModels: MODELS, configOptions: CONFIG,
      loadResponse: (response) => agent.sentRequests(ACP_LEGACY_SET_MODEL).length ? { ...response, models: reply === 'missing' ? undefined : MODELS } : response,
    });
    const driver = createAcpChatDriver(SPEC, { connect: () => agent.connector });
    await expect(driver.start({ ...START, ...(surface !== 'new' && { resumeNativeSessionId: 'existing' }), model: 'legacy-b' })).rejects.toThrow(/readback.*(current legacy model|requested model)/);
    expect(agent.promptsWritten).toBe(0);
    expect(agent.connections).toBe(1);
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toHaveLength(1);
    expect(agent.isOpen).toBe(false);
  });

  it('keeps legacy state out of modern-only providers and uses their unchanged config picker', async () => {
    const { agent, session, sink } = await open({}, {}, { ...SPEC, legacyModels: undefined });
    expect(sink.info().at(-1)?.data).toMatchObject({ model: 'config-alias', models: [{ id: 'config-alias', label: 'Config Alias' }] });
    expect(session.capabilities.modelSwitch).toBe('live');
    await expect(session.setModel('legacy-b')).rejects.toThrow(/doesn't offer/);
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([]);
  });

  it('keeps the modern Antigravity path when no legacy catalogue is advertised', async () => {
    const { session, sink } = await open({ legacyModels: undefined });
    expect(sink.info().at(-1)?.data.model).toBe('config-alias');
    await session.setModel('config-alias', 'high');
    expect(session.capabilities.modelSwitch).toBe('live');
  });

  it('refuses a model change during a turn before any model or load request, with nothing queued', async () => {
    const { agent, session, sink } = await open();
    await session.send([{ type: 'text', text: 'inert running turn' }], 'prompt');
    const turn = await agent.nextPrompt();
    await expect(session.setModel('legacy-b')).rejects.toThrow(/idle.*nothing was queued/);
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([]);
    expect(agent.sentRequests('session/load')).toEqual([]);
    turn.end('end_turn');
    await vi.waitFor(() => expect(sink.drafts.some((event) => event.type === 'turn_ended')).toBe(true));
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([]);
  });

  it('preserves a same-model effort-only change during a turn, without reloading the conversation', async () => {
    const { agent, session, sink } = await open();
    await session.send([{ type: 'text', text: 'inert' }], 'prompt');
    const turn = await agent.nextPrompt();
    await session.setModel('legacy-a', 'high');
    expect(agent.sentRequests('session/set_config_option')).toEqual([{ sessionId: session.nativeSessionId, configId: 'thinking', value: 'high' }]);
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([]);
    expect(agent.sentRequests('session/load')).toEqual([]);
    await vi.waitFor(() => expect(sink.drafts).toContainEqual({ type: 'model_changed', data: { modelId: 'legacy-a', effort: 'high' } }));
    turn.end('end_turn');
  });

  it('never guesses an id/default and refuses when load readback is unsupported', async () => {
    const { agent, session } = await open({ initialize: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
    expect(session.capabilities.modelSwitch).toBe('none');
    await expect(session.setModel('legacy-b')).rejects.toThrow(/cannot confirm/);
    await expect(session.setModel('default')).rejects.toThrow(/not available/);
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toEqual([]);
  });

  it('suppresses every replayed conversation/tool event at the driver and real Clubhouse transcript boundary', async () => {
    const history: SessionUpdate[] = [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old user message' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old agent reply' } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'old thought' } },
      { sessionUpdate: 'tool_call', toolCallId: 'old-tool', title: 'Old read', kind: 'read', status: 'completed' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'old-tool', status: 'completed' },
    ];
    const { agent, session, sink } = await open({ initialize: { ...INIT, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } }, sessions: { existing: history } }, { resumeNativeSessionId: 'existing' }, SPEC, true);
    await sink.flush();
    const before = await readChatTranscript('models', { sessionId: 'app' });
    await session.setModel('legacy-b');
    await vi.waitFor(() => expect(sink.info().at(-1)?.data.model).toBe('legacy-b'));
    await sink.flush();
    const after = await readChatTranscript('models', { sessionId: 'app' });
    expect(conversation(sink.drafts)).toEqual([]);
    expect(conversation(after)).toEqual(conversation(before));
    expect(after.some((event) => JSON.stringify(event).includes('old agent reply'))).toBe(false);
    expect(agent.promptsWritten).toBe(0);
    expect(agent.clientRequestIds).toEqual([]);
    expect(agent.connections).toBe(1);
    expect(agent.sentRequests('session/load')).toHaveLength(1);
  });

  it.each(['missing', 'wrong'] as const)('refuses %s readback and reports the actual current model or unknown, never the requested guess', async (kind) => {
    const { agent, session, sink } = await open({ loadResponse: (response) => ({ ...response, models: kind === 'missing' ? undefined : MODELS }) });
    await expect(session.setModel('legacy-b')).rejects.toThrow(/readback.*(report|confirm)/);
    await vi.waitFor(() => expect(sink.info().at(-1)?.data.model).toBe(kind === 'missing' ? null : 'legacy-a'));
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toHaveLength(1);
    expect(agent.sentRequests('session/load')).toHaveLength(1);
    expect(agent.promptsWritten).toBe(0);
    if (kind === 'missing') await expect(session.send([{ type: 'text', text: 'must not run unknown model' }], 'prompt')).rejects.toThrow(/unconfirmed/);
  });

  it('refuses timeout and late readback, suppressing late history and requiring an explicit reopen', async () => {
    let finish!: (value: unknown) => void;
    const { agent, session, sink } = await open({ loadResponse: () => new Promise((resolve) => { finish = resolve; }) });
    await expect(session.setModel('legacy-b')).rejects.toThrow(/timed out/);
    await vi.waitFor(() => expect(sink.info().at(-1)?.data.model).toBeNull());
    agent.update(session.nativeSessionId!, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late replay' } });
    finish({ configOptions: CONFIG, models: { ...MODELS, currentModelId: 'legacy-b' } });
    await sink.flush();
    expect(conversation(sink.drafts)).toEqual([]);
    expect(sink.info().at(-1)?.data.model).toBeNull();
    await expect(session.send([{ type: 'text', text: 'not sent' }], 'prompt')).rejects.toThrow(/Stop and reopen/);
    await expect(session.setModel('legacy-c')).rejects.toThrow(/Stop and reopen/);
    expect(agent.promptsWritten).toBe(0);
    expect(agent.connections).toBe(1);
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toHaveLength(1);
  });

  it('keeps an ambiguous setter timeout locked until explicit reopen, even if the old setter applies late', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { agent, session, sink } = await open({ beforeLegacyModelSet: (modelId) => modelId === 'legacy-b' ? held : Promise.resolve() });
    await expect(session.setModel('legacy-b')).rejects.toThrow(/timed out/);
    const second = await session.setModel('legacy-c').then(() => ({ ok: true }), (error: Error) => ({ ok: false, error: error.message }));
    const prompt = await session.send([{ type: 'text', text: 'must stay blocked' }], 'prompt').then(() => ({ ok: true }), (error: Error) => ({ ok: false, error: error.message }));
    // Settle the inert old request even on the failing pre-fix implementation.
    release();
    await vi.waitFor(() => expect(agent.currentLegacyModelId).toBe('legacy-b'));
    agent.update(session.nativeSessionId!, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late old operation' } });
    if (agent.promptsWritten) (await agent.nextPrompt()).end('end_turn');
    await sink.flush();
    expect.soft(second).toMatchObject({ ok: false, error: expect.stringMatching(/Stop and reopen/) });
    expect.soft(prompt).toMatchObject({ ok: false, error: expect.stringMatching(/Stop and reopen/) });
    expect.soft(sink.info().at(-1)?.data.model).toBeNull();
    expect.soft(conversation(sink.drafts)).toEqual([]);
    expect.soft(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toHaveLength(1);
    expect.soft(agent.sentRequests('session/load')).toEqual([]);
    expect.soft(agent.promptsWritten).toBe(0);
    expect(agent.connections).toBe(1);
    await session.close();
    const reopened = await open({ legacyModels: { ...MODELS, currentModelId: 'legacy-b' } });
    await reopened.session.setModel('legacy-c');
    await vi.waitFor(() => expect(reopened.sink.info().at(-1)?.data.model).toBe('legacy-c'));
    expect(reopened.agent.promptsWritten).toBe(0);
  });

  it('blocks a racing prompt while confirmation is in flight', async () => {
    let finish!: (value: unknown) => void;
    const { agent, session } = await open({ loadResponse: () => new Promise((resolve) => { finish = resolve; }) });
    const selected = session.setModel('legacy-b');
    await vi.waitFor(() => expect(agent.sentRequests('session/load')).toHaveLength(1));
    await expect(session.send([{ type: 'text', text: 'not sent' }], 'prompt')).rejects.toThrow(/Wait for legacy/);
    finish({ configOptions: CONFIG, models: { ...MODELS, currentModelId: 'legacy-b' } });
    await selected;
    expect(agent.promptsWritten).toBe(0);
  });

  it.each(['wrong', 'missing'] as const)('stops rather than running on an unverified access mode after model readback (%s)', async (mode) => {
    const policy = { mode: () => 'default', startMode: () => 'default' };
    const { agent, session, sink } = await open({
      modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Ask' }, { id: 'auto', name: 'Auto' }] },
      confirmModeChanges: true,
      loadResponse: (response) => ({ ...response, modes: mode === 'missing' ? undefined : { currentModeId: 'auto', availableModes: [] } }),
    }, {}, { ...SPEC, levels: policy });
    await expect(session.setModel('legacy-b')).rejects.toThrow(/requested access mode.*stopped/);
    expect(agent.connections).toBe(1);
    expect(agent.isOpen).toBe(false);
    expect(agent.promptsWritten).toBe(0);
    await vi.waitFor(() => expect(sink.info().some((event) => event.data.model === 'legacy-b')).toBe(true));
  });

  it('uses the same session/workspace/MCP setup for readback, without changing launch or bridge identity', async () => {
    const { agent, session } = await open({}, { mcpServers: { clubhouse: { command: 'node', args: ['inert-bridge.mjs'] } } });
    const initial = agent.sentRequests('session/new')[0] as Record<string, unknown>;
    await session.setModel('legacy-b');
    expect(agent.sentRequests('session/load')).toEqual([{ sessionId: session.nativeSessionId, ...initial }]);
    expect(agent.connections).toBe(1);
    expect(agent.clientRequestIds).toEqual([]);
  });

  it('does not turn a model-set RPC error into a load retry or a guessed current model', async () => {
    const { agent, session, sink } = await open({ legacyModelError: { code: -32603, message: 'inert failure' } });
    await expect(session.setModel('legacy-b')).rejects.toThrow('inert failure');
    await vi.waitFor(() => expect(sink.info().at(-1)?.data.model).toBeNull());
    expect(agent.sentRequests(ACP_LEGACY_SET_MODEL)).toHaveLength(1);
    expect(agent.sentRequests('session/load')).toEqual([]);
    expect(agent.promptsWritten).toBe(0);
  });

  it('refuses unexpected client operations during readback without a tool effect or an automatic approval', async () => {
    let requested!: ReturnType<ScriptedAcpAgent['requestPermission']>;
    const opened = await open({ loadResponse: (response) => {
      requested = agent.requestPermission('session-1', { toolCallId: 'not-run', title: 'Inert operation' });
      return response;
    } });
    const agent: ScriptedAcpAgent = opened.agent;
    await opened.session.setModel('legacy-b');
    expect(await requested.response).toMatchObject({ error: { code: -32600 } });
    expect(agent.answers).toBe(0);
    expect(agent.promptsWritten).toBe(0);
    expect(opened.sink.drafts.some((event) => event.type === 'permission_request' || event.type === 'tool_call')).toBe(false);
  });

  it('does not let a config-model alias update overwrite the reported legacy current id', async () => {
    const { agent, session, sink } = await open();
    agent.update(session.nativeSessionId!, { sessionUpdate: 'config_option_update', configOptions: [{ ...CONFIG[0], currentValue: 'another-alias' }, CONFIG[1]] as SessionConfigOption[] });
    await sink.flush();
    expect(sink.info().at(-1)?.data.model).toBe('legacy-a');
    expect(sink.drafts.filter((event) => event.type === 'model_changed')).toEqual([]);
    await session.setModel('legacy-b');
    await vi.waitFor(() => expect(sink.info().at(-1)?.data.model).toBe('legacy-b'));
  });

  it('rejects malformed/duplicate metadata instead of inventing or silently widening choices', () => {
    expect(() => readLegacyModels({ currentModelId: 'x', availableModels: [{ modelId: 'x', name: 'X' }, { modelId: 'x', name: 'Other' }] })).toThrow(/invalid legacy/);
    expect(() => readLegacyModels({ currentModelId: 0, availableModels: [] })).toThrow(/invalid legacy/);
  });
});
