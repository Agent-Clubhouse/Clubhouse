import { redactActiveRunText } from '../../../shared/log-redaction';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_CONTRACT_VERSION, COMPACTION_STARTED, isChatEvent, type ChatEventDraft } from '../../../shared/chat/events';
import { ChatNonAdmissionError, isChatNonAdmissionError, type ChatDriverStartOptions } from '../../../shared/chat/runtime';
import {
  ClaudeChatDriver,
  CLAUDE_RESTART_DRAIN_MS,
  claudeCapabilities,
  claudeImageInput,
  claudeInputDiff,
  claudeQuestionInput,
  claudeTurnErrorCode,
  claudeContextWindow,
  claudeTransportOptions,
  contextLimitsFromUsage,
  claudeModeFromLevel,
  planLimitsFromWire,
  claudeModelRow,
  claudeMcpServersFromStatus,
  mergeClaudeMcpServers,
  MCP_STATUS_TIMEOUT_MS,
  APPLIED_SETTINGS_TIMEOUT_MS,
  claudePermissionOptions,
  CLAUDE_OPTION_ALLOW,
  claudeToolContent,
  claudeToolKind,
  claudeToolTitle,
  levelFromClaudeMode,
  registerClaudeChatDrivers,
  type ClaudeChatDriverId,
  type ClaudeChatDriverSession,
  type ClaudeTransportFactory,
} from './driver';
import { AsyncQueue } from '../../orchestrators/adapters/async-queue';
import type { ClaudeChatEvent, ClaudeChatEventBody } from './events';
import { evaluateCliVersion, type CliVersionPolicy } from '../../services/agent-runtime/chat-version-policy';
import { clearClaudeCliVersionCache, lookupClaudeCliVersion, type ClaudeVersionLookup } from './cli-version';
import { ClaudeNormalizer } from './normalizer';
import { ClaudeSdkTransport } from './sdk-transport';
import { spawnClaude } from './spawn';
import { ClaudeStreamTransport } from './stream-transport';
import type { ClaudePermissionDecision, ClaudeTransport, ClaudeUserInput } from './transport';

vi.mock('../../util/shell', async (importActual) => {
  const actual = await importActual<typeof import('../../util/shell')>();
  return { ...actual, getShellEnvironment: () => ({ ...process.env }) as Record<string, string> };
});

vi.mock('../../services/settings-store', () => ({
  createSettingsStore: () => ({ get: () => ({ entries: [] }), save: async () => {} }),
}));

const FAKE_CLAUDE = path.join(__dirname, '__fixtures__', 'fake-claude.mjs');

/** Real transports; the stream one runs the fake through node (Windows can't exec .mjs). */
const transportFactory: ClaudeTransportFactory = (id, opts) =>
  id === 'claude_agent_sdk'
    ? new ClaudeSdkTransport(opts)
    : new ClaudeStreamTransport(opts, (o) => (o.binary === FAKE_CLAUDE
      ? spawnClaude({ ...o, binary: process.execPath, args: [FAKE_CLAUDE, ...o.args] })
      : spawnClaude(o)));

type DraftOf<T extends ChatEventDraft['type']> = Extract<ChatEventDraft, { type: T }>;

class Drafts {
  readonly all: ChatEventDraft[] = [];
  readonly done: Promise<void>;
  private wake: Array<() => void> = [];

  constructor(events: AsyncIterable<ChatEventDraft>) {
    this.done = (async () => {
      for await (const d of events) {
        this.all.push(d);
        for (const w of this.wake.splice(0)) w();
      }
      for (const w of this.wake.splice(0)) w();
    })();
  }

  async waitFor<T extends ChatEventDraft['type']>(type: T, pred: (d: DraftOf<T>) => boolean = () => true): Promise<DraftOf<T>> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const hit = this.all.find((d): d is DraftOf<T> => d.type === type && pred(d as DraftOf<T>));
      if (hit) return hit;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for ${type}; saw ${this.types().join(', ')}`);
      await new Promise<void>((resolve, reject) => {
        const onWake = () => { clearTimeout(t); resolve(); };
        const t = setTimeout(() => {
          const i = this.wake.indexOf(onWake);
          if (i >= 0) this.wake.splice(i, 1);
          reject(new Error(`Timed out waiting for ${type}; saw ${this.types().join(', ')}`));
        }, left);
        this.wake.push(onWake);
      });
    }
  }

  of<T extends ChatEventDraft['type']>(type: T): Array<DraftOf<T>> {
    return this.all.filter((d): d is DraftOf<T> => d.type === type);
  }

  types(): string[] {
    return this.all.map((d) => d.type);
  }
}

describe.each<ClaudeChatDriverId>(['claude_agent_sdk', 'claude_stream_json'])('ClaudeChatDriver %s (fake claude)', (id) => {
  let tmp: string;
  let session: ClaudeChatDriverSession | null = null;
  let drafts: Drafts;
  const driver = new ClaudeChatDriver(id, { createTransport: transportFactory });

  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-claude-driver-')); });
  afterEach(async () => {
    await session?.close();
    session = null;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function start(extra: Partial<ChatDriverStartOptions> = {}): Promise<ClaudeChatDriverSession> {
    session = await driver.start({ agentId: 'a1', provider: 'claude-code', cwd: tmp, binaryPath: FAKE_CLAUDE, level: 'ask', ...extra });
    drafts = new Drafts(session.events);
    return session;
  }

  it.each(['resume', 'new driver'] as const)('refuses old cards after %s of the same session', async (replacement) => {
    for (const kind of ['permission', 'question'] as const) {
      const transports: ClaudeTransport[] = [];
      const factory: ClaudeTransportFactory = (driverId, options) => {
        const transport = transportFactory(driverId, options);
        vi.spyOn(transport, 'respondToPermission');
        transports.push(transport);
        return transport;
      };
      const firstDriver = new ClaudeChatDriver(id, { createTransport: factory });
      const options: ChatDriverStartOptions = { agentId: 'a1', provider: 'claude-code', cwd: tmp, binaryPath: FAKE_CLAUDE, level: 'ask', resumeNativeSessionId: 'shared-session' };
      const first = await firstDriver.start(options);
      const firstEvents = new Drafts(first.events);
      await first.send([{ type: 'text', text: kind === 'permission' ? 'tool' : 'ask' }], 'prompt');
      const old = await firstEvents.waitFor(kind === 'permission' ? 'permission_request' : 'question');
      await first.close();
      const nextDriver = replacement === 'resume' ? firstDriver : new ClaudeChatDriver(id, { createTransport: factory });
      session = await nextDriver.start(options);
      const currentEvents = new Drafts(session.events);
      try {
        await session.send([{ type: 'text', text: kind === 'permission' ? 'tool' : 'ask' }], 'prompt');
        const current = await currentEvents.waitFor(kind === 'permission' ? 'permission_request' : 'question');
        expect(session.nativeSessionId).toBe(first.nativeSessionId);
        expect(current.data.requestId).not.toBe(old.data.requestId);
        expect(current.data.requestId.length).toBeLessThanOrEqual(256);
        if (kind === 'permission') await expect(session.respondPermission(old.data.requestId, 'allow')).rejects.toThrow(/No pending/);
        else await expect(session.answerQuestion(old.data.requestId, { 'Which DB?': 'SQLite' })).rejects.toThrow(/No pending/);
        expect(transports[1].respondToPermission).not.toHaveBeenCalled();
        expect(currentEvents.of(kind === 'permission' ? 'permission_resolved' : 'question_resolved')).toHaveLength(0);
        if (kind === 'permission') await session.respondPermission(current.data.requestId, 'allow');
        else await session.answerQuestion(current.data.requestId, { 'Which DB?': 'SQLite' });
        await currentEvents.waitFor('turn_ended');
        expect(transports[1].respondToPermission).toHaveBeenCalledOnce();
      } finally { await session.close(); session = null; }
    }
  });

  it('probes with the zero-token handshake', async () => {
    const probe = await driver.probe(FAKE_CLAUDE);
    expect(probe).toMatchObject({ handshakeOk: true, cliVersion: '2.1.300-fake' });
  });

  describe('probe version when initialize omits claude_code_version (#2275)', () => {
    const OMIT = { FAKE_CLAUDE_OMIT_INIT_VERSION: '1' };
    let versionSpawns: number;
    /** The real cached `--version` lookup; it runs the .mjs fake as `node <fake> --version`, with this node. */
    const lookupVersion = vi.fn<ClaudeVersionLookup>((binary, opts) => lookupClaudeCliVersion(binary, opts, {
      spawn: (o) => {
        versionSpawns++;
        expect(o).toMatchObject({ binary: 'node', args: [FAKE_CLAUDE, '--version'] });
        return spawnClaude({ ...o, binary: process.execPath });
      },
    }));
    const fallbackDriver = new ClaudeChatDriver(id, { createTransport: transportFactory, lookupVersion });
    const policy = (over: Partial<CliVersionPolicy> = {}): CliVersionPolicy => ({ tested: {}, denylist: [], ...over });

    beforeEach(() => {
      clearClaudeCliVersionCache();
      lookupVersion.mockClear();
      versionSpawns = 0;
    });

    it('uses the initialize field when present, without a lookup', async () => {
      const probe = await fallbackDriver.probe(FAKE_CLAUDE);
      expect(probe).toMatchObject({ handshakeOk: true, cliVersion: '2.1.300-fake' });
      expect(lookupVersion).not.toHaveBeenCalled();
    });

    it('falls back to `claude --version` for the same executable and env', async () => {
      const probe = await fallbackDriver.probe(FAKE_CLAUDE, { ...OMIT, FAKE_CLAUDE_VERSION: '2.1.150 (Claude Code)' });
      expect(probe).toMatchObject({ handshakeOk: true, cliVersion: '2.1.150' });
      expect(lookupVersion).toHaveBeenCalledWith(FAKE_CLAUDE, { env: { ...OMIT, FAKE_CLAUDE_VERSION: '2.1.150 (Claude Code)' }, commandPrefix: undefined });
    });

    it('applies the denylist and minimum version to the fallback version', async () => {
      const probe = await fallbackDriver.probe(FAKE_CLAUDE, { ...OMIT, FAKE_CLAUDE_VERSION: '2.1.150' });
      expect(evaluateCliVersion(id, 'claude-code', probe.cliVersion, policy({
        denylist: [{ driver: id, versions: ['2.1.150'], reason: 'test entry' }],
      }))).toMatchObject({ status: 'known_bad', version: '2.1.150' });
      expect(evaluateCliVersion(id, 'claude-code', probe.cliVersion, policy({
        tested: { [id]: { minVersion: '2.1.200' } },
      }))).toMatchObject({ status: 'below_min', version: '2.1.150' });
    });

    it('is unknown only when both sources fail', async () => {
      const probe = await fallbackDriver.probe(FAKE_CLAUDE, { ...OMIT, FAKE_CLAUDE_VERSION: 'no version here' });
      expect(probe).toMatchObject({ handshakeOk: true, versionTransient: true });
      expect(probe.cliVersion).toBeUndefined();
      expect(evaluateCliVersion(id, 'claude-code', probe.cliVersion, policy())).toEqual({ status: 'unknown' });
    });

    it('caches the fallback per executable across probes', async () => {
      await fallbackDriver.probe(FAKE_CLAUDE, OMIT);
      const again = await fallbackDriver.probe(FAKE_CLAUDE, OMIT);
      expect(again.cliVersion).toBe('2.1.300-fake');
      expect(lookupVersion).toHaveBeenCalledTimes(2);
      expect(versionSpawns).toBe(1);
    });
  });

  it('reports a failed probe without throwing', async () => {
    const probe = await driver.probe(path.join(tmp, 'no-such-claude'));
    expect(probe.handshakeOk).toBe(false);
    expect(probe.error).toBeTruthy();
  });

  it('starts with session_started and commands, before any prompt', async () => {
    await start({ resumeNativeSessionId: 'resumed-1' });
    const started = await drafts.waitFor('session_started');
    expect(started.data).toMatchObject({
      driver: id, provider: 'claude-code', cwd: tmp, resumed: true, nativeSessionId: 'resumed-1',
      cliVersion: '2.1.300-fake', level: 'ask', capabilities: claudeCapabilities('ask'),
    });
    expect((await drafts.waitFor('commands_available')).data.commands).toEqual([{ name: 'review', description: 'Review a PR', inputHint: '<pr>' }]);
    expect(drafts.of('turn_started')).toHaveLength(0);
  });

  it('maps a streamed turn with turn ids and usage', async () => {
    const s = await start();
    expect(await s.send([{ type: 'text', text: 'hello' }], 'steer')).toBe('prompt');
    const ended = await drafts.waitFor('turn_ended');
    expect(ended).toMatchObject({ turnId: 'turn-1', data: { stopReason: 'end_turn', costUsd: 0.0012, usage: { input: 110, cachedInput: 100, output: 5, total: 115 } } });
    const turnTypes = drafts.all.filter((d) => d.turnId === 'turn-1').map((d) => d.type);
    expect(turnTypes).toEqual(['turn_started', 'agent_message_chunk', 'agent_message_chunk', 'agent_message', 'usage', 'usage', 'turn_ended']);
    const turnUsage = drafts.of('usage').filter((d) => d.turnId === 'turn-1');
    expect(turnUsage.map((d) => [d.data.scope, d.data.costUsd])).toEqual([['turn', 0.0012], ['session', 0.0012]]);
    // The turn figure is the main loop's; the session total (modelUsage) also counts subagents and compaction.
    // Documented for the Agent SDK only; the stream-json transport says nothing, so it is unscoped.
    expect(turnUsage.map((d) => [d.data.scope, d.data.coverage])).toEqual(id === 'claude_agent_sdk' ? [['turn', 'main'], ['session', 'inclusive']] : [['turn', undefined], ['session', undefined]]);
    expect(drafts.of('agent_message')[0].data).toEqual({ messageId: 'msg_hello', text: 'Hello' });
    // Context is the last main-loop call's prompt (2,000 + 30,000 cache read + 8,000 cache write)
    // against the model's window from modelUsage.
    expect(turnUsage[0].data).toMatchObject({ scope: 'turn', costIsEstimate: true, context: { used: 40_000, size: 200_000 } });
    // TokenUsage.input is the total input, cache included, for turn and session totals alike (#2170).
    for (const u of turnUsage) {
      const t = u.data.tokens;
      if (t) expect(t.input).toBe((t.total ?? 0) - (t.output ?? 0));
    }
    expect(s.nativeSessionId).toBe('fake-session-1');
    // system/init arrives with the first prompt: native id and model via session_info.
    // ...and the MCP servers it loaded, in the shared status words (#2093).
    expect(drafts.of('session_info').filter((d) => d.data.nativeSessionId).map((d) => d.data)).toEqual([{
      nativeSessionId: 'fake-session-1', cliVersion: '2.1.300-fake', model: 'claude-fake-1',
      mcpServers: [{ name: 'clubhouse', status: 'connected' }, { name: 'github', status: 'needs_auth' }],
      providerSkills: { provider: 'claude-code', driver: id, source: 'system/init', nativeSessionId: 'fake-session-1', names: [] },
      providerInventory: { provider: 'claude-code', driver: id, source: 'system/init', nativeSessionId: 'fake-session-1', skills: [], mcpTools: [] },
    }]);
    // The CLI's model id maps onto its menu row, so the chip names it.
    expect(drafts.of('model_changed').map((d) => d.data.modelId)).toEqual(['fake']);
    // Every draft becomes a valid envelope once stamped.
    drafts.all.forEach((d, i) => {
      expect(isChatEvent({ ...d, v: CHAT_CONTRACT_VERSION, agentId: 'a1', sessionId: 's', seq: i + 1, ts: 1 })).toBe(true);
    });
  });

  it('says why an MCP server failed, from mcp_status, with no env values or secrets (#2896, D95)', async () => {
    const s = await start({ env: { FAKE_CLAUDE_MCP_FAILED: '1' } });
    await s.send([{ type: 'text', text: 'hello' }], 'prompt');
    const fromStatus = await drafts.waitFor('session_info', (d) => !!d.data.mcpServers?.some((m) => m.error));
    expect(fromStatus.data).toEqual({ mcpServers: [
      { name: 'clubhouse', status: 'connected' },
      { name: 'github', status: 'needs_auth' },
      { name: 'workiq', status: 'failed', error: 'MCP error -32000: Connection closed (Authorization: Bearer <redacted>)' },
    ] });
    // init said only "failed"; that list went out first.
    const fromInit = drafts.of('session_info').find((d) => d.data.nativeSessionId);
    expect(fromInit?.data.mcpServers).toContainEqual({ name: 'workiq', status: 'failed' });
    // The reply's config (env, command) and the error's later lines never reach the chat.
    const sent = JSON.stringify(drafts.all);
    for (const leak of ['fake-tenant-value', 'WORKIQ_TENANT', 'fake-secret-token', 'Client.connect', 'workiq-mcp']) expect(sent).not.toContain(leak);
  });

  it('maps a permission with native options and "always allow"', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'tool' }], 'prompt');
    const req = await drafts.waitFor('permission_request');
    expect(req.data).toMatchObject({ title: 'Claude wants to run ls', toolCallId: 'toolu_1', toolName: 'Bash', rawInput: { command: 'ls' } });
    expect(req.data.options.map((o) => [o.optionId, o.kind])).toEqual([['allow', 'allow_once'], ['allow_always', 'allow_always'], ['deny', 'reject_once']]);
    expect(req.data.options[1].scope).toBe('Bash(ls)');
    expect((await drafts.waitFor('tool_call')).data).toMatchObject({ kind: 'execute', title: 'ls', status: 'pending' });

    await s.respondPermission(req.data.requestId, 'allow_always');
    expect((await drafts.waitFor('permission_resolved')).data).toEqual({ requestId: req.data.requestId, optionId: 'allow_always', decision: 'allow', by: 'user' });
    // Approved: it runs now (#2183 review), then completes.
    expect((await drafts.waitFor('tool_call_update')).data).toEqual({ toolCallId: 'toolu_1', status: 'in_progress' });
    const update = await drafts.waitFor('tool_call_update', (d) => d.data.status === 'completed');
    expect(update.data).toMatchObject({ toolCallId: 'toolu_1', status: 'completed', content: [{ type: 'terminal', command: 'ls', output: 'file.txt' }] });
    await drafts.waitFor('agent_message', (d) => d.data.text === `allowed:{"command":"ls"}:${JSON.stringify([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], behavior: 'allow', destination: 'localSettings' }])}`);
    await drafts.waitFor('turn_ended');
    await expect(s.respondPermission(req.data.requestId, 'allow')).rejects.toThrow(/No pending/);
  });

  it('surfaces AskUserQuestion as a question and answers it', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'ask' }], 'prompt');
    const q = await drafts.waitFor('question');
    expect(q.data).toMatchObject({
      toolCallId: 'toolu_ask',
      questions: [{
        id: 'Which DB?', prompt: 'Which DB?', header: 'DB', multiSelect: false, allowFreeText: true,
        options: [{ id: 'Postgres', label: 'Postgres', description: 'SQL' }, { id: 'SQLite', label: 'SQLite' }],
      }],
    });
    expect(drafts.of('permission_request')).toHaveLength(0);
    await s.answerQuestion(q.data.requestId, { 'Which DB?': 'SQLite' });
    await drafts.waitFor('agent_message', (d) => d.data.text === 'answers:{"Which DB?":"SQLite"}');
    expect((await drafts.waitFor('question_resolved')).data).toEqual({ requestId: q.data.requestId, answers: { 'Which DB?': 'SQLite' } });
  });

  it('declines AskUserQuestion with a deny the CLI receives (#5456)', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'ask' }], 'prompt');
    const q = await drafts.waitFor('question');
    await s.declineQuestion(q.data.requestId, 'Nobody is here.');
    await drafts.waitFor('agent_message', (d) => d.data.text === 'declined:Nobody is here.');
    expect(drafts.of('question_resolved').map((d) => d.data)).toEqual([{ requestId: q.data.requestId, answers: {}, cancelled: true }]);
  });

  it('tags subagent text and tools with the Task call id', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'sub' }], 'prompt');
    await drafts.waitFor('turn_ended');
    expect(drafts.of('subagent').map((d) => [d.data.subagentId, d.data.status, d.data.name])).toEqual([
      ['toolu_task', 'running', 'Explore'], ['toolu_task', 'completed', 'Explore'],
    ]);
    expect(drafts.of('agent_message').find((d) => d.data.text === 'Looking around')?.data.subagentId).toBe('toolu_task');
    expect(drafts.of('tool_call').find((d) => d.data.toolCallId === 'toolu_sub_read')?.data.subagentId).toBe('toolu_task');
  });

  it('shows why a safety check asked, ahead of the tool description (#4791)', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'safety' }], 'prompt');
    const req = await drafts.waitFor('permission_request');
    expect(req.data.reason).toMatchObject({
      summary: "Claude Code's safety check asks about this in every permission mode, Full access included",
      detail: expect.stringContaining("can't rule out a dangerous removal"),
      type: 'safetyCheck',
      keptInFullAccess: true,
    });
    // classifier_approvable reaches Clubhouse on the wire only; the SDK does not pass it on.
    expect(req.data.reason?.classifierApprovable).toBe(id === 'claude_stream_json' ? false : undefined);
    expect(req.data.description).toMatch(/^Claude Code's safety check asks about this.*can't rule out a dangerous removal/);
    expect(req.data.description).not.toBe('Write a.js');
    await s.respondPermission(req.data.requestId, 'deny', { message: 'no' });
    await drafts.waitFor('agent_message', (d) => d.data.text === 'safety:denied:no');
  });

  it('passes a denial message and an edited input through', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'tool' }], 'prompt');
    const req = await drafts.waitFor('permission_request');
    await s.respondPermission(req.data.requestId, 'allow', { updatedInput: { command: 'ls -la' } });
    await drafts.waitFor('agent_message', (d) => d.data.text === 'allowed:{"command":"ls -la"}:null');
  });

  it('denies, and reports an unknown option without consuming the request', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'tool' }], 'prompt');
    const req = await drafts.waitFor('permission_request');
    await expect(s.respondPermission(req.data.requestId, 'bogus')).rejects.toThrow(/Unknown/);
    await s.respondPermission(req.data.requestId, 'deny', { message: 'Use git status instead' });
    expect((await drafts.waitFor('tool_call_update')).data).toMatchObject({ status: 'failed', error: 'Use git status instead' });
  });

  it('interrupt cancels the pending permission and ends the turn as cancelled', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'tool' }], 'prompt');
    const req = await drafts.waitFor('permission_request');
    await s.interrupt();
    expect((await drafts.waitFor('permission_resolved')).data).toMatchObject({ requestId: req.data.requestId, decision: 'cancelled', by: 'agent' });
    expect((await drafts.waitFor('turn_ended')).data.stopReason).toBe('cancelled');
    expect(drafts.of('error')).toHaveLength(0);
  });

  it('switches level and model live; full_access needs a full_access start', async () => {
    const s = await start();
    await s.setLevel('plan');
    await s.setModel('haiku');
    expect(drafts.of('mode_changed').map((d) => d.data)).toEqual([{ level: 'plan', nativeMode: 'plan' }]);
    expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'haiku' });
    await expect(s.setLevel('full_access')).rejects.toThrow(/restarting/);
  });

  it('records the mode the CLI says is in effect when it keeps another one (#3885)', async () => {
    const s = await start({ env: { FAKE_CLAUDE_REFUSE_MODE: 'auto' } });
    await s.setLevel('plan');
    await expect(s.setLevel('auto')).resolves.toBe('plan');
    const notice = await drafts.waitFor('notice', (d) => d.data.code === 'level_not_applied');
    expect(notice.data.message).toBe("Claude didn't switch to Auto. It's in Plan.");
    expect(drafts.of('mode_changed').map((d) => d.data)).toEqual([{ level: 'plan', nativeMode: 'plan' }]);
  });

  it('claims no native mode when the CLI names none (#3885)', async () => {
    const s = await start({ env: { FAKE_CLAUDE_OMIT_MODE: '1' } });
    await expect(s.setLevel('plan')).resolves.toBeUndefined();
    await drafts.waitFor('mode_changed');
    expect(drafts.of('mode_changed')[0].data).toEqual({ level: 'plan' });
    expect(drafts.of('notice').filter((d) => d.data.code === 'level_not_applied')).toEqual([]);
  });

  it('offers the model menu with each model\'s effort levels, and reports the applied model and effort (#2091)', async () => {
    await start();
    const menu = await drafts.waitFor('session_info', (d) => !!d.data.models);
    expect(menu.data.models).toEqual([
      { id: 'default', label: 'Default' },
      { id: 'fake', label: 'Fake 1' },
      { id: 'haiku', label: 'Haiku' },
    ]);
    // No effort chosen at launch: the level shown is Claude's default.
    expect((await drafts.waitFor('model_changed')).data).toEqual({ modelId: 'fake', effort: 'medium', effortIsDefault: true });
    expect((await drafts.waitFor('session_info', (d) => !!d.data.efforts)).data.efforts).toEqual(['low', 'medium', 'high']);
    expect(claudeCapabilities('ask').effortSwitch).toBe('live');
  });

  it('changes effort live, and drops it for a model without effort (#2091)', async () => {
    const s = await start();
    await drafts.waitFor('model_changed');
    await s.setModel('fake', 'high');
    expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'fake', effort: 'high' });
    await s.setModel('haiku');
    expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'haiku' });
    expect(drafts.of('session_info').filter((d) => d.data.efforts).at(-1)?.data.efforts).toEqual([]);
  });

  it('follows /model and /effort typed as messages (#2091)', async () => {
    const s = await start();
    await drafts.waitFor('model_changed');
    await s.send([{ type: 'text', text: '/effort low' }], 'prompt');
    await drafts.waitFor('model_changed', (d) => d.data.effort === 'low');
    await s.send([{ type: 'text', text: '/model haiku' }], 'prompt');
    expect((await drafts.waitFor('model_changed', (d) => d.data.modelId === 'haiku')).data).toEqual({ modelId: 'haiku' });
  });

  it('steers into the running turn instead of cutting it', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'tool' }], 'prompt');
    const req = await drafts.waitFor('permission_request');
    expect(await s.send([{ type: 'text', text: 'also check git' }], 'steer')).toBe('steer');
    await s.respondPermission(req.data.requestId, 'allow');
    await drafts.waitFor('agent_message', (d) => d.data.text === 'allowed:{"command":"ls"}:null|steered:also check git');
    const ended = await drafts.waitFor('turn_ended');
    expect(ended.data.stopReason).toBe('end_turn');
    expect(drafts.of('turn_started')).toHaveLength(1);
    expect(drafts.of('error')).toHaveLength(0);
  });

  it('maps steer and queue to Claude priorities while a turn runs', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'tool' }], 'prompt');
    await drafts.waitFor('permission_request');
    expect(await s.send([{ type: 'text', text: 'later one' }], 'queued')).toBe('queued');
    await s.interrupt();
    // The queued message runs as its own turn once the interrupted one ends.
    const second = await drafts.waitFor('turn_ended', (d) => d.turnId === 'turn-2');
    expect(second.data.stopReason).toBe('end_turn');
    expect(drafts.of('turn_started').map((d) => d.data.trigger)).toEqual(['prompt', 'queued']);
  });

  it('maps rate limits to session usage, and unknown messages to protocol_unknown', async () => {
    const s = await start();
    await s.send([{ type: 'text', text: 'limit' }], 'prompt');
    expect((await drafts.waitFor('usage', (d) => d.data.limits?.length === 1)).data.limits).toEqual([
      { window: '5h', utilization: 0.91, status: 'warning', resetsAt: 1760000000000 },
    ]);
    await drafts.waitFor('turn_ended');
    await s.send([{ type: 'text', text: 'novel' }], 'prompt');
    expect((await drafts.waitFor('protocol_unknown')).data).toEqual({ driver: id, kind: 'field', name: 'system/brand_new_thing' });
  });

  it('reads every plan window from get_usage at start: 5-hour, weekly and per-model', async () => {
    await start();
    const usage = await drafts.waitFor('usage', (d) => (d.data.limits?.length ?? 0) > 1);
    expect(usage.data).toEqual({
      scope: 'session',
      limits: [
        { window: '5h', utilization: 0.42, resetsAt: Date.parse('2026-10-18T15:00:00.000Z') },
        { window: 'week', utilization: 0.71, resetsAt: Date.parse('2026-10-21T09:00:00.000Z') },
        { window: 'week_sonnet', utilization: 0.12, resetsAt: Date.parse('2026-10-21T09:00:00.000Z') },
        { window: 'week:Fable', utilization: 0.05, resetsAt: Date.parse('2026-10-21T09:00:00.000Z') },
      ],
    });
  });

  it('ends with session_ended: stopped on close, error on crash', async () => {
    const s = await start();
    await s.close();
    await drafts.done;
    expect(drafts.all[drafts.all.length - 1]).toMatchObject({ type: 'session_ended', data: { reason: 'stopped' } });
    session = null;

    const crashing = await start();
    await crashing.send([{ type: 'text', text: 'crash' }], 'prompt');
    await drafts.done;
    expect(drafts.of('session_ended')[0].data.reason).toBe('error');
  });
});

describe('registerClaudeChatDrivers', () => {
  it('registers the SDK driver first, then stream-json, and unregisters both', () => {
    const registered: string[] = [];
    const unregister = registerClaudeChatDrivers((d) => {
      registered.push(`${d.provider}:${d.id}`);
      return () => registered.splice(registered.indexOf(`${d.provider}:${d.id}`), 1);
    });
    expect(registered).toEqual(['claude-code:claude_agent_sdk', 'claude-code:claude_stream_json']);
    unregister();
    expect(registered).toEqual([]);
  });
});

describe('Claude contract mapping helpers', () => {
  it('reads mcp_status replies: name, status and a failed server\'s safe error only (D95)', () => {
    const token = `ghp_${'b'.repeat(36)}`;
    expect(claudeMcpServersFromStatus([
      { name: 'a', status: 'failed', error: `Bearer abcdefghijklmnop rejected; key ${token}\nsecond line`, config: { env: { K: 'v' } }, tools: [] },
      { name: 'b', status: 'connected', error: 'ignored' },
      { name: 'c', status: 'needs-auth' },
      { status: 'failed' },
      'junk',
    ])).toEqual([
      { name: 'a', status: 'failed', error: 'Bearer <redacted> rejected; key <redacted>' },
      { name: 'b', status: 'connected' },
      { name: 'c', status: 'needs_auth' },
    ]);
    expect(claudeMcpServersFromStatus({ mcpServers: [] })).toBeUndefined();
    expect(claudeMcpServersFromStatus(undefined)).toBeUndefined();
  });

  it('merges mcp_status into init\'s list in init\'s order', () => {
    expect(mergeClaudeMcpServers(
      [{ name: 'a', status: 'connected' }, { name: 'b', status: 'pending' }],
      [{ name: 'c', status: 'connected' }, { name: 'b', status: 'failed', error: 'exit 1' }],
    )).toEqual([{ name: 'a', status: 'connected' }, { name: 'b', status: 'failed', error: 'exit 1' }, { name: 'c', status: 'connected' }]);
  });


  it('maps the permission ladder both ways', () => {
    for (const level of ['plan', 'ask', 'auto_edit', 'auto', 'full_access'] as const) {
      expect(levelFromClaudeMode(claudeModeFromLevel(level))).toBe(level);
    }
    expect(levelFromClaudeMode('dontAsk')).toBe('ask');
    expect(levelFromClaudeMode('manual')).toBe('ask');
    expect(claudeCapabilities('full_access').liveLevels).toContain('full_access');
    expect(claudeCapabilities('ask').permissionExtras).toEqual({ denyMessage: true, updatedInput: true });
    expect(claudeCapabilities('auto').liveLevels).not.toContain('full_access');
  });

  it('classifies and titles tools', () => {
    const cwd = path.join(os.tmpdir(), 'proj');
    expect(claudeToolKind('Edit')).toBe('edit');
    expect(claudeToolKind('mcp__clubhouse__send_message')).toBe('other');
    expect(claudeToolTitle('Edit', { file_path: path.join(cwd, 'src', 'a.ts') }, cwd)).toBe(`Edit ${path.join('src', 'a.ts')}`);
    expect(claudeToolTitle('Bash', { command: 'npm test', description: 'Run tests' }, cwd)).toBe('Run tests');
    expect(claudeToolTitle('Grep', { pattern: 'TODO' }, cwd)).toBe('Search for TODO');
  });

  it('builds diff content from Edit and Write results', () => {
    expect(claudeToolContent('Edit', {}, { filePath: 'a.ts', oldString: 'x', newString: 'y', structuredPatch: [] }, 'ok', '')).toEqual([
      { type: 'diff', path: 'a.ts', oldText: 'x', newText: 'y' },
    ]);
    expect(claudeToolContent('Write', {}, { type: 'create', filePath: 'b.ts', content: 'new', originalFile: null }, 'ok', '')).toEqual([
      { type: 'diff', path: 'b.ts', oldText: undefined, newText: 'new' },
    ]);
    expect(claudeToolContent('Read', {}, undefined, 'contents', '')).toEqual([{ type: 'text', text: 'contents' }]);
  });

  it('offers "always" only when Claude suggests a rule', () => {
    expect(claudePermissionOptions([]).map((o) => o.kind)).toEqual(['allow_once', 'reject_once']);
    expect(claudePermissionOptions([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])[1]).toMatchObject({
      kind: 'allow_always', scope: 'Auto-accept edits',
    });
  });
});

// ── Mapping against a scripted transport ────────────────────────────────────


/** An in-memory transport: the test emits normalized events, the driver's calls are recorded. */
class ScriptedTransport implements ClaudeTransport {
  readonly kind = 'sdk' as const;
  readonly sent: ClaudeUserInput[] = [];
  readonly answers: Array<[string, ClaudePermissionDecision]> = [];
  sessionId = '';
  private readonly queue = new AsyncQueue<ClaudeChatEvent>();
  private seq = 0;
  get events(): AsyncIterable<ClaudeChatEvent> { return this.queue; }
  emit(body: ClaudeChatEventBody): void {
    this.queue.push({ ...body, sessionId: this.sessionId, turnId: 0, seq: ++this.seq } as ClaudeChatEvent);
  }
  async start(): Promise<void> { this.emit({ kind: 'initialized', commands: [], models: this.models, raw: { claude_code_version: '2.1.300' } }); }
  send(input: ClaudeUserInput, onBeforeWrite?: () => void): void { onBeforeWrite?.(); this.sent.push(input); }
  /** False: the CLI has withdrawn the request, as ClaudeTransportBase reports it. */
  openRequests = true;
  respondToPermission(requestId: string, decision: ClaudePermissionDecision): boolean {
    if (!this.openRequests) return false;
    this.answers.push([requestId, decision]);
    return true;
  }
  async interrupt(): Promise<void> {}
  async setPermissionMode(): Promise<string | void> {}
  readonly calls: string[] = [];
  async setModel(model?: string): Promise<void> { this.calls.push(`model:${model ?? 'default'}`); }
  async setEffort(effort: string): Promise<void> {
    this.calls.push(`effort:${effort}`);
    if (this.effortError) throw this.effortError;
  }
  effortError: Error | undefined;
  applied: { model?: string; effort?: string | null } = {};
  models: Extract<ClaudeChatEventBody, { kind: 'initialized' }>['models'] = [];
  /** Replace to make the read hang or fail. */
  readApplied: () => Promise<{ model?: string; effort?: string | null }> = async () => this.applied;
  appliedSettings() { return this.readApplied(); }
  async close(): Promise<void> { this.emit({ kind: 'session_ended', exitCode: 0, signal: null }); this.queue.finish(); }
  end(exitCode: number | null): void { this.emit({ kind: 'session_ended', exitCode, signal: null }); this.queue.finish(); }
}

describe('ClaudeChatDriverSession mapping (scripted transport)', () => {
  async function scripted(extra: Partial<ChatDriverStartOptions> = {}, setup?: (t: ScriptedTransport) => void) {
    const transport = new ScriptedTransport();
    setup?.(transport);
    const driver = new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport });
    const session = await driver.start({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask', ...extra });
    const drafts = new Drafts(session.events);
    await drafts.waitFor('session_started');
    return { transport, session, drafts };
  }
  it.each(['missing', 'scalar', 'malformed', 'foreign', 'duplicate', 'capped'] as const)('keeps %s consumption evidence unknown', async (variant) => {
    const { session, transport, drafts } = await scripted();
    const receipts: Array<{ turnId: string; inputIds?: readonly string[] }> = [];
    session.onTurnInputReceipt!(receipt => receipts.push(receipt));
    await session.send([{ type: 'text', text: 'synthetic first' }], 'prompt');
    const id = transport.sent[0].uuid!;
    if (variant === 'capped') for (let i = 1; i < 64; i++) await session.send([{ type: 'text', text: `synthetic member ${i}` }], 'steer');
    if (variant !== 'missing' && variant !== 'scalar') transport.emit({ kind: 'input_receipt', inputIds:
      variant === 'malformed' ? [id, 17] : variant === 'foreign' ? [id, 'synthetic-foreign-id'] : variant === 'duplicate' ? [id, id] : transport.sent.map(input => input.uuid!),
    });
    transport.emit({ kind: 'message', messageId: 'synthetic-reply', text: 'Synthetic reply' });
    await drafts.waitFor('agent_message');
    expect(receipts.at(-1)?.inputIds).toBeUndefined();
    expect(JSON.stringify(drafts.all)).not.toContain(id);
    await session.close();
  });

  it('reports a complete combined list without a scalar echo or a version-based assumption', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'synthetic first' }], 'prompt');
    await session.send([{ type: 'text', text: 'synthetic second' }], 'steer');
    const ids = transport.sent.map(input => input.uuid!);
    transport.emit({ kind: 'input_receipt', inputIds: ids });
    transport.emit({ kind: 'message', messageId: 'synthetic-combined', text: 'Synthetic combined reply' });
    await drafts.waitFor('agent_message');
    const receipts: Array<{ turnId: string; inputIds?: readonly string[] }> = [];
    const off = session.onTurnInputReceipt!(receipt => receipts.push(receipt));
    expect(receipts.at(-1)).toEqual({ turnId: 'turn-1', inputIds: ids });
    off(); await session.close();
  });

  it('refuses scoped input after attachment preparation without retaining its fence', async () => {
    const { session, transport } = await scripted();
    let live = true;
    const fence = vi.fn(() => { if (!live) throw new Error('authority retired'); });
    const pending = session.send([{ type: 'text', text: 'scoped' }], 'prompt', fence);
    live = false;
    await expect(pending).rejects.toThrow('authority retired');
    expect(transport.sent).toEqual([]);
    const calls = fence.mock.calls.length;
    await session.send([{ type: 'text', text: 'local' }], 'prompt');
    expect(transport.sent).toHaveLength(1);
    expect(fence).toHaveBeenCalledTimes(calls);
    await session.close();
  });

  it('scrubs a planted system prompt from driver-level RPC error diagnostics (#1919)', async () => {
    const marker = 'CLAUDE-DRIVER-PRIVATE-SYSTEM-1919';
    const transport = new ScriptedTransport();
    const fail = async () => { throw new Error(`read failed: ${marker}`); };
    Object.assign(transport, { contextUsage: fail, planUsage: fail });
    transport.readApplied = fail;
    const log = vi.fn();
    const session = await new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport, log }).start({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask', systemPrompt: marker });
    await new Promise((r) => setImmediate(r));
    for (const suffix of ['Could not read the context limits', 'Could not read plan usage', 'Could not read the applied model and effort']) {
      const entry = log.mock.calls.find((c) => c[1].endsWith(suffix));
      expect(entry?.[2]?.error, suffix).toBe(`read failed: <redacted: ${marker.length} chars>`);
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
    expect(redactActiveRunText(marker)).not.toContain(marker);
    await session.close();
    expect(redactActiveRunText(marker)).toBe(marker);
  });

  const result = (over: Partial<Extract<ClaudeChatEventBody, { kind: 'turn_ended' }>> = {}): ClaudeChatEventBody =>
    ({ kind: 'turn_ended', subtype: 'success', isError: false, ...over });
  const settle = () => new Promise((r) => setImmediate(r));

  it("keeps the CLI's exact reason while a request is open, and only a shortened copy in the event", async () => {
    const { transport, session, drafts } = await scripted();
    const exact = `  Contains ${'x'.repeat(2000)} \${(f)var}\n`;
    const ask = (requestId: string) => transport.emit({
      kind: 'permission_request', requestId, toolName: 'Bash', input: { command: 'ls' }, suggestions: [], decisionReason: exact, decisionReasonType: 'safetyCheck',
    });
    ask('p1');
    const request = await drafts.waitFor('permission_request');
    expect(session.permissionReasonText?.('p1')).toBe(exact);
    expect(request.data.reason?.detail).toHaveLength(500);
    expect(JSON.stringify(request)).not.toContain('x'.repeat(600));
    transport.openRequests = false;
    await expect(session.respondPermission('p1', 'deny')).rejects.toThrow('no longer open');
    expect(session.permissionReasonText?.('p1')).toBe(exact);
    transport.openRequests = true;
    await session.respondPermission('p1', 'deny');
    expect(session.permissionReasonText?.('p1')).toBeUndefined();
    ask('p2');
    await drafts.waitFor('permission_request', (d) => d.data.requestId === 'p2');
    transport.emit({ kind: 'permission_cancelled', requestId: 'p2' });
    await drafts.waitFor('permission_resolved', (d) => d.data.requestId === 'p2');
    expect(session.permissionReasonText?.('p2')).toBeUndefined();
    await session.close();
  });

  it('refuses an answer to a request the CLI has withdrawn, and records the cancellation (#4413)', async () => {
    const { transport, session, drafts } = await scripted();
    transport.emit({ kind: 'permission_request', requestId: 'p1', toolName: 'Bash', input: { command: 'ls' }, suggestions: [] });
    await drafts.waitFor('permission_request');
    // The transport drops the request before the driver has read its permission_cancelled.
    transport.openRequests = false;
    await expect(session.respondPermission('p1', CLAUDE_OPTION_ALLOW)).rejects.toThrow('no longer open');
    transport.emit({ kind: 'permission_cancelled', requestId: 'p1' });
    await drafts.waitFor('permission_resolved');
    expect(drafts.of('permission_resolved').map((d) => d.data)).toEqual([{ requestId: 'p1', decision: 'cancelled', by: 'agent' }]);
    await session.close();
  });

  it('declines a question once, and keeps it pending when the CLI no longer takes the reply (#5456)', async () => {
    const { transport, session, drafts } = await scripted();
    const input = { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] };
    transport.emit({ kind: 'permission_request', requestId: 'q1', toolName: 'AskUserQuestion', input, suggestions: [] });
    await drafts.waitFor('question');
    await expect(session.declineQuestion('unknown')).rejects.toThrow('No pending Claude question');
    transport.openRequests = false;
    await expect(session.declineQuestion('q1')).rejects.toThrow('no longer open');
    transport.openRequests = true;
    await session.declineQuestion('q1');
    await drafts.waitFor('question_resolved');
    expect(transport.answers).toEqual([['q1', { behavior: 'deny', message: 'No interactive user available to answer.' }]]);
    expect(drafts.of('question_resolved').map((d) => d.data)).toEqual([{ requestId: 'q1', answers: {}, cancelled: true }]);
    await expect(session.declineQuestion('q1')).rejects.toThrow('No pending Claude question');
    await session.close();
  });

  it('refuses an answer to a question the CLI has withdrawn, and records the cancellation (#4413)', async () => {
    const { transport, session, drafts } = await scripted();
    const input = { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] };
    transport.emit({ kind: 'permission_request', requestId: 'q1', toolName: 'AskUserQuestion', input, suggestions: [] });
    await drafts.waitFor('question');
    transport.openRequests = false;
    await expect(session.answerQuestion('q1', { 'Which?': 'A' })).rejects.toThrow('no longer open');
    transport.emit({ kind: 'permission_cancelled', requestId: 'q1' });
    await drafts.waitFor('question_resolved');
    expect(drafts.of('question_resolved').map((d) => d.data)).toEqual([{ requestId: 'q1', answers: {}, cancelled: true }]);
    await session.close();
  });

  it('sends the provider inventory (skills and MCP tool names only) when it changes, for verified activation (#2855)', async () => {
    const { transport, drafts } = await scripted();
    const normalizer = new ClaudeNormalizer();
    transport.sessionId = 'native';
    const init = (tools: unknown) => normalizer.normalize({ type: 'system', subtype: 'init', session_id: 'native', skills: ['review'], tools })[0];
    for (const tools of [['Read', 'mcp__tickets__search'], ['Read', 'mcp__tickets__search'], ['mcp__tickets__search', 'mcp__clubhouse__send_message'], 'not-a-list']) {
      transport.emit(init(tools));
      await settle();
    }
    const reports = drafts.of('session_info').filter((d) => d.data.providerInventory).map((d) => d.data.providerInventory);
    expect(reports).toEqual([
      { provider: 'claude-code', driver: 'claude_agent_sdk', source: 'system/init', nativeSessionId: 'native', skills: ['review'], mcpTools: ['mcp__tickets__search'] },
      { provider: 'claude-code', driver: 'claude_agent_sdk', source: 'system/init', nativeSessionId: 'native', skills: ['review'], mcpTools: ['mcp__tickets__search', 'mcp__clubhouse__send_message'] },
      { provider: 'claude-code', driver: 'claude_agent_sdk', source: 'system/init', nativeSessionId: 'native', skills: ['review'], mcpTools: null },
    ]);
  });

  it('passively forwards root init skills, unknown and explicit empty, never commands or subagent lists', async () => {
    const { transport, session, drafts } = await scripted();
    expect(drafts.of('session_info').some((d) => d.data.providerSkills)).toBe(false);
    const normalizer = new ClaudeNormalizer();
    transport.sessionId = 'native';
    for (const skills of [['review'], undefined, ['review', 3], []]) {
      const [event] = normalizer.normalize({ type: 'system', subtype: 'init', session_id: 'native', skills });
      transport.emit(event);
      await settle();
    }
    const reports = drafts.of('session_info').filter((d) => d.data.providerSkills).map((d) => d.data.providerSkills);
    expect(reports.map((r) => r?.names)).toEqual([['review'], null, null, []]);
    expect(reports[0]).toEqual({ provider: 'claude-code', driver: 'claude_agent_sdk', source: 'system/init', nativeSessionId: 'native', names: ['review'] });
    transport.sessionId = 'replacement-native';
    transport.emit(normalizer.normalize({ type: 'system', subtype: 'init', session_id: 'replacement-native', model: 'replacement-model', skills: ['replacement-skill'] })[0]);
    await settle();
    expect(drafts.of('session_info').find((d) => d.data.nativeSessionId === 'replacement-native')?.data).toMatchObject({
      nativeSessionId: 'replacement-native', model: 'replacement-model',
      providerSkills: { nativeSessionId: 'replacement-native', names: ['replacement-skill'] },
    });
    const count = drafts.all.length;
    transport.emit(normalizer.normalize({ type: 'system', subtype: 'init', session_id: 'child', parent_tool_use_id: 'task', skills: ['child-only'] })[0]);
    await settle();
    expect(drafts.all).toHaveLength(count);
    expect(transport.sent).toEqual([]);
    expect(transport.calls).toEqual([]);
    await session.close();
  });

  const menuRows = [
    { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', efforts: ['low', 'high'] },
    { value: 'haiku', displayName: 'Haiku', resolvedModel: 'claude-haiku-5-5', efforts: [] },
  ];

  describe('MCP failure reasons from mcpServerStatus() (#2896, D95)', () => {
    type WithStatus = ScriptedTransport & { mcpServerStatus?: () => Promise<unknown> };
    const init = (mcp_servers: unknown[]): ClaudeChatEventBody => new ClaudeNormalizer().normalize({ type: 'system', subtype: 'init', session_id: 'native', mcp_servers })[0];
    const mcpLists = (drafts: Drafts) => drafts.of('session_info').filter((d) => d.data.mcpServers).map((d) => d.data.mcpServers);
    const failedReply = [
      { name: 'ok', status: 'connected', error: 'stale text from an earlier failure' },
      { name: 'workiq', status: 'failed', error: 'spawn workiq-mcp ENOENT token=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa\n  at spawn', config: { type: 'stdio', command: 'x', env: { WORKIQ_TENANT: 'tenant-value' } } },
    ];

    it('reports a failed server\'s redacted first line; a connected one gets no reason', async () => {
      const calls: number[] = [];
      const { transport, drafts } = await scripted({}, (t) => {
        (t as WithStatus).mcpServerStatus = async () => { calls.push(1); return failedReply; };
      });
      transport.emit(init([{ name: 'ok', status: 'connected' }, { name: 'workiq', status: 'failed' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers?.some((m) => m.error));
      expect(mcpLists(drafts)).toEqual([
        [{ name: 'ok', status: 'connected' }, { name: 'workiq', status: 'failed' }],
        [{ name: 'ok', status: 'connected' }, { name: 'workiq', status: 'failed', error: 'spawn workiq-mcp ENOENT token=<redacted>' }],
      ]);
      expect(JSON.stringify(drafts.all)).not.toMatch(/ghp_|tenant-value|WORKIQ_TENANT|at spawn/);
      // The same init list again (the next turn's) is not read again.
      transport.emit(init([{ name: 'ok', status: 'connected' }, { name: 'workiq', status: 'failed' }]));
      await settle(); await settle();
      expect(calls).toHaveLength(1);
    });

    it('does not ask when every server is connected', async () => {
      const read = vi.fn(async () => failedReply);
      const { transport, drafts } = await scripted({}, (t) => { (t as WithStatus).mcpServerStatus = read; });
      transport.emit(init([{ name: 'ok', status: 'connected' }, { name: 'gh', status: 'needs-auth' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers);
      await settle(); await settle();
      expect(read).not.toHaveBeenCalled();
      expect(mcpLists(drafts)).toEqual([[{ name: 'ok', status: 'connected' }, { name: 'gh', status: 'needs_auth' }]]);
    });

    it('stays quiet when the SDK has no mcpServerStatus(), and stops asking', async () => {
      // No method on the transport at all.
      const bare = await scripted();
      bare.transport.emit(init([{ name: 'workiq', status: 'failed' }]));
      await bare.drafts.waitFor('session_info', (d) => !!d.data.mcpServers);
      await settle();
      expect(mcpLists(bare.drafts)).toEqual([[{ name: 'workiq', status: 'failed' }]]);
      await bare.session.close();

      // The SDK transport over a Query without the method resolves undefined.
      const sdk = new ClaudeSdkTransport({ binary: 'claude', cwd: os.tmpdir() } as ConstructorParameters<typeof ClaudeSdkTransport>[0]);
      (sdk as unknown as { query: object }).query = {};
      await expect(sdk.mcpServerStatus()).resolves.toBeUndefined();

      const read = vi.fn(async () => undefined);
      const { transport, drafts } = await scripted({}, (t) => { (t as WithStatus).mcpServerStatus = read; });
      transport.emit(init([{ name: 'workiq', status: 'failed' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers);
      await settle(); await settle();
      transport.emit(init([{ name: 'workiq', status: 'pending' }]));
      await settle(); await settle();
      expect(read).toHaveBeenCalledTimes(1);
      expect(mcpLists(drafts).every((l) => l?.every((m) => !m.error))).toBe(true);
    });

    it('a failed read is logged at debug and changes nothing', async () => {
      const log = vi.fn();
      const transport = new ScriptedTransport();
      (transport as WithStatus).mcpServerStatus = async () => { throw new Error('mcp_status unsupported'); };
      const session = await new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport, log }).start({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask' });
      const drafts = new Drafts(session.events);
      transport.emit(init([{ name: 'workiq', status: 'failed' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers);
      await settle(); await settle();
      expect(mcpLists(drafts)).toEqual([[{ name: 'workiq', status: 'failed' }]]);
      expect(log).toHaveBeenCalledWith('debug', '[claude-chat] Could not read the MCP server status', { error: 'mcp_status unsupported' });
      await session.close();
    });

    it('gives up on a read that doesn\'t answer in time', async () => {
      const log = vi.fn();
      const transport = new ScriptedTransport();
      (transport as WithStatus).mcpServerStatus = () => new Promise(() => {});
      const session = await new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport, log }).start({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask' });
      const drafts = new Drafts(session.events);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        transport.emit(init([{ name: 'workiq', status: 'failed' }]));
        await settle(); await settle();
        await vi.advanceTimersByTimeAsync(MCP_STATUS_TIMEOUT_MS);
      } finally {
        vi.useRealTimers();
      }
      expect(log).toHaveBeenCalledWith('debug', '[claude-chat] Could not read the MCP server status', { error: `mcp_status timed out after ${MCP_STATUS_TIMEOUT_MS}ms` });
      expect(mcpLists(drafts)).toEqual([[{ name: 'workiq', status: 'failed' }]]);
      await session.close();
    });

    it('a reply that arrives after the next init with the same list still shows the reason', async () => {
      let answer!: (v: unknown) => void;
      const read = vi.fn(() => new Promise((r) => { answer = r; }));
      const { transport, drafts } = await scripted({}, (t) => { (t as WithStatus).mcpServerStatus = read; });
      transport.emit(init([{ name: 'workiq', status: 'failed' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers);
      await settle();
      // The next turn's init, same list, before the reply: no second read.
      transport.emit(init([{ name: 'workiq', status: 'failed' }]));
      await settle(); await settle();
      expect(read).toHaveBeenCalledTimes(1);
      answer(failedReply.slice(1));
      const shown = await drafts.waitFor('session_info', (d) => !!d.data.mcpServers?.some((m) => m.error));
      expect(shown.data.mcpServers).toEqual([{ name: 'workiq', status: 'failed', error: 'spawn workiq-mcp ENOENT token=<redacted>' }]);
    });

    it('drops a reply for an init list a newer one replaced', async () => {
      let answer!: (v: unknown) => void;
      const read = vi.fn(() => new Promise((r) => { answer = r; }));
      const { transport, drafts } = await scripted({}, (t) => { (t as WithStatus).mcpServerStatus = read; });
      transport.emit(init([{ name: 'workiq', status: 'failed' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers);
      await settle();
      transport.emit(init([{ name: 'workiq', status: 'connected' }]));
      await settle(); await settle();
      answer(failedReply.slice(1));
      await settle(); await settle();
      expect(mcpLists(drafts)).toEqual([[{ name: 'workiq', status: 'failed' }], [{ name: 'workiq', status: 'connected' }]]);
    });

    it.each(['throws', 'times out'])('reads again at the next init after a read that %s, once per init', async (how) => {
      const replies: Array<() => Promise<unknown>> = [
        how === 'throws' ? async () => { throw new Error('busy'); } : () => new Promise(() => {}),
        async () => failedReply.slice(1),
      ];
      const read = vi.fn(() => replies.shift()!());
      const { transport, drafts } = await scripted({}, (t) => { (t as WithStatus).mcpServerStatus = read; });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        transport.emit(init([{ name: 'workiq', status: 'pending' }]));
        await settle(); await settle();
        await vi.advanceTimersByTimeAsync(MCP_STATUS_TIMEOUT_MS);
      } finally {
        vi.useRealTimers();
      }
      expect(read).toHaveBeenCalledTimes(1);
      expect(mcpLists(drafts)).toEqual([[{ name: 'workiq', status: 'pending' }]]);
      transport.emit(init([{ name: 'workiq', status: 'pending' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers?.some((m) => m.error));
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('asks again at the next init while a server is still starting', async () => {
      const replies: unknown[] = [[{ name: 'workiq', status: 'pending' }], failedReply.slice(1)];
      const read = vi.fn(async () => replies.shift());
      const { transport, drafts } = await scripted({}, (t) => { (t as WithStatus).mcpServerStatus = read; });
      transport.emit(init([{ name: 'workiq', status: 'pending' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers);
      await settle(); await settle();
      transport.emit(init([{ name: 'workiq', status: 'pending' }]));
      await drafts.waitFor('session_info', (d) => !!d.data.mcpServers?.some((m) => m.error));
      expect(read).toHaveBeenCalledTimes(2);
      expect(mcpLists(drafts).at(-1)).toEqual([{ name: 'workiq', status: 'failed', error: 'spawn workiq-mcp ENOENT token=<redacted>' }]);
    });
  });

  it('reports context fill per turn from the last main-loop call, against the 1M window', async () => {
    const { transport, session, drafts } = await scripted({ model: 'claude-opus-5-5[1m]' });
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    const usage = { inputTokens: 3, outputTokens: 400, cacheReadInputTokens: 150_000, cacheCreationInputTokens: 49_997 };
    transport.emit({ kind: 'assistant_usage', messageId: 'm1', model: 'claude-opus-5-5', usage: { ...usage, cacheReadInputTokens: 10 } });
    transport.emit({ kind: 'assistant_usage', messageId: 'm2', model: 'claude-opus-5-5', usage });
    transport.emit(result({ modelUsage: { 'claude-opus-5-5[1m]': { inputTokens: 6, outputTokens: 800, contextWindow: 1_000_000 } } }));
    const turn = await drafts.waitFor('usage', (d) => d.data.scope === 'turn');
    expect(turn.data.context).toEqual({ used: 200_000, size: 1_000_000 });
  });

  it('maps every rate-limit window, extra usage, and keeps the status on get_usage windows', async () => {
    let answer!: (v: unknown) => void;
    const { transport, drafts } = await scripted({}, (t) => {
      (t as ScriptedTransport & { planUsage: () => Promise<unknown> }).planUsage = () => new Promise((r) => { answer = r; });
    });
    transport.emit({ kind: 'rate_limit', status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.71, resetsAt: 1_760_000_000, overageStatus: 'allowed', overageResetsAt: 1_760_500_000 });
    expect((await drafts.waitFor('usage', (d) => !!d.data.limits)).data.limits).toEqual([
      { window: 'week', utilization: 0.71, status: 'warning', resetsAt: 1_760_000_000_000 },
      { window: 'overage', status: 'ok', resetsAt: 1_760_500_000_000 },
    ]);
    transport.emit({ kind: 'rate_limit', status: 'allowed', rateLimitType: 'seven_day_opus' });
    expect((await drafts.waitFor('usage', (d) => d.data.limits?.[0]?.window === 'week_opus')).data.limits).toEqual([{ window: 'week_opus', status: 'ok' }]);
    answer({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 30, resets_at: null }, seven_day: { utilization: 72, resets_at: null } } });
    expect((await drafts.waitFor('usage', (d) => d.data.limits?.length === 2 && d.data.limits[0].window === '5h')).data.limits).toEqual([
      { window: '5h', utilization: 0.3 },
      { window: 'week', utilization: 0.72, status: 'warning' },
    ]);
  });

  it('ignores overageStatus "rejected" when extra usage is turned off (not a reached limit)', async () => {
    const { transport, drafts } = await scripted({});
    transport.emit({ kind: 'rate_limit', status: 'allowed', rateLimitType: 'five_hour', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled' });
    expect((await drafts.waitFor('usage', (d) => !!d.data.limits)).data.limits).toEqual([{ window: '5h', status: 'ok' }]);
  });

  describe('startup cancellation (#2273)', () => {
    const startOpts = (signal: AbortSignal): ChatDriverStartOptions =>
      ({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask', signal });

    it.each<ClaudeChatDriverId>(['claude_agent_sdk', 'claude_stream_json'])('%s: a cancelled start creates no transport', async (id) => {
      const createTransport = vi.fn(() => new ScriptedTransport());
      const ac = new AbortController();
      ac.abort();
      await expect(new ClaudeChatDriver(id, { createTransport }).start(startOpts(ac.signal))).rejects.toThrow('Chat start cancelled');
      expect(createTransport).not.toHaveBeenCalled();
    });

    it('passes the signal to the transport', async () => {
      const ac = new AbortController();
      let seen: AbortSignal | undefined;
      const driver = new ClaudeChatDriver('claude_agent_sdk', { createTransport: (_id, o) => { seen = o.signal; return new ScriptedTransport(); } });
      await (await driver.start(startOpts(ac.signal))).close();
      expect(seen).toBe(ac.signal);
    });

    it('settles a start cancelled mid-initialization and closes the transport', async () => {
      const transport = new ScriptedTransport();
      transport.start = () => new Promise<void>(() => {});
      const close = vi.spyOn(transport, 'close');
      const ac = new AbortController();
      const pending = new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport }).start(startOpts(ac.signal));
      await new Promise((r) => setImmediate(r));
      ac.abort();
      await expect(pending).rejects.toThrow('Chat start cancelled');
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('a later abort does not touch a started session', async () => {
      const transport = new ScriptedTransport();
      const close = vi.spyOn(transport, 'close');
      const ac = new AbortController();
      const session = await new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport }).start(startOpts(ac.signal));
      ac.abort();
      expect(close).not.toHaveBeenCalled();
      await session.close();
    });
  });

  it('starts even when get_settings never answers (#2091)', async () => {
    vi.useFakeTimers();
    try {
      const transport = new ScriptedTransport();
      transport.readApplied = () => new Promise(() => {});
      const driver = new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport });
      let started = false;
      const pending = driver.start({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask' }).then((s) => { started = true; return s; });
      await vi.advanceTimersByTimeAsync(APPLIED_SETTINGS_TIMEOUT_MS - 1);
      expect(started).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await (await pending).close();
      expect(started).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('without get_settings, drops the effort for a model that has none, and the levels with it', async () => {
    const { session, drafts } = await scripted({ model: 'opus', effort: 'high' }, (t) => {
      t.models = menuRows;
      t.readApplied = async () => { throw new Error('unknown subtype get_settings'); };
    });
    await session.setModel('haiku');
    await settle();
    expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'haiku' });
    expect(drafts.of('session_info').filter((d) => d.data.efforts).at(-1)?.data.efforts).toEqual([]);
    await session.setModel('opus', 'low');
    await settle();
    expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'opus', effort: 'low' });
    await session.setModel('claude-unlisted');
    await settle();
    expect(drafts.of('session_info').filter((d) => d.data.efforts).at(-1)?.data.efforts).toEqual([]);
  });

  it('reports the model that did change when the effort change fails, then rethrows', async () => {
    const { session, transport, drafts } = await scripted({}, (t) => {
      t.models = menuRows;
      t.effortError = new Error('effort refused');
    });
    transport.applied = { model: 'claude-opus-5-5', effort: 'medium' };
    await expect(session.setModel('opus', 'high')).rejects.toThrow('effort refused');
    await settle();
    expect(transport.calls).toEqual(['model:opus', 'effort:high']);
    expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'opus', effort: 'medium', effortIsDefault: true });
  });

  it('returns the effort to the model default with null, then reports what applies (#2136)', async () => {
    const { session, transport, drafts } = await scripted({}, (t) => {
      t.models = menuRows;
      t.applied = { model: 'claude-opus-5-5', effort: 'low' };
    });
    await settle();
    expect(claudeCapabilities('ask').effortDefault).toBe(true);
    transport.applied = { model: 'claude-opus-5-5', effort: 'high' };
    await session.setModel('opus', null);
    await settle();
    expect(transport.calls).toEqual(['effort:null']);
    // The level Claude resolves to shows, marked as the default.
    expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'opus', effort: 'high', effortIsDefault: true });

    // Choosing that same level pins it: it's sent, and no longer the default.
    await session.setModel('opus', 'high');
    await settle();
    expect(transport.calls).toEqual(['effort:null', 'effort:high']);
    expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'opus', effort: 'high' });
  });

  it('an effort chosen at launch or with /effort is not the default', async () => {
    const launched = await scripted({ effort: 'low' }, (t) => {
      t.models = menuRows;
      t.applied = { model: 'claude-opus-5-5', effort: 'low' };
    });
    await settle();
    expect(launched.drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'opus', effort: 'low' });

    const { session, transport, drafts } = await scripted({}, (t) => {
      t.models = menuRows;
      t.applied = { model: 'claude-opus-5-5', effort: 'medium' };
    });
    await settle();
    expect(drafts.of('model_changed').at(-1)?.data).toMatchObject({ effortIsDefault: true });
    transport.applied = { model: 'claude-opus-5-5', effort: 'high' };
    await session.send([{ type: 'text', text: '/effort high' }], 'prompt');
    transport.emit(result());
    await vi.waitFor(() => expect(drafts.of('model_changed').at(-1)?.data).toEqual({ modelId: 'opus', effort: 'high' }));
  });

  it('/effort pins only with a known level at the start; /effort auto goes back to the default', async () => {
    const { session, transport, drafts } = await scripted({}, (t) => {
      t.models = menuRows;
      t.applied = { model: 'claude-opus-5-5', effort: 'medium' };
    });
    await settle();
    const turn = async (text: string) => {
      await session.send([{ type: 'text', text }], 'prompt');
      transport.emit(result());
      await settle();
      await settle();
    };
    const last = () => drafts.of('model_changed').at(-1)?.data;
    for (const text of ['please read about /effort high first', '/effort', '/effort turbo']) {
      await turn(text);
      expect(last()).toEqual({ modelId: 'opus', effort: 'medium', effortIsDefault: true });
    }
    transport.applied = { model: 'claude-opus-5-5', effort: 'high' };
    await turn('  /effort HIGH');
    expect(last()).toEqual({ modelId: 'opus', effort: 'high' });
    transport.applied = { model: 'claude-opus-5-5', effort: 'medium' };
    await turn('/effort auto');
    expect(last()).toEqual({ modelId: 'opus', effort: 'medium', effortIsDefault: true });
  });

  it('refuses an effort level Claude does not have, without touching the session', async () => {
    const { session, transport } = await scripted();
    await expect(session.setModel('opus', 'ultra')).rejects.toThrow(/no effort level "ultra"/);
    expect(transport.calls).toEqual([]);
  });

  it('names a [1m] variant on one line as its own menu row, and keeps it across turns (#2112)', async () => {
    const { session, transport, drafts } = await scripted({}, (t) => {
      t.models = [
        { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5', efforts: ['low', 'high'] },
        { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', efforts: ['low', 'high'] },
      ];
      t.applied = { model: 'claude-opus-5-5[1m]', effort: 'high' };
    });
    await settle();
    expect(drafts.of('model_changed').map((d) => d.data)).toEqual([{ modelId: 'opus[1m]', effort: 'high', effortIsDefault: true }]);
    const menu = drafts.of('session_info').filter((d) => d.data.models).at(-1)?.data.models;
    expect(menu?.at(-1)).toEqual({ id: 'opus[1m]', label: 'Opus 5.5 · 1M' });
    expect(menu).toHaveLength(3);
    // The per-turn init reports the same id: no flip back to the raw model.
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    transport.emit({ kind: 'session_started', model: 'claude-opus-5-5[1m]', cwd: '/', permissionMode: 'default', cliVersion: '2.1.300', tools: [], slashCommands: [] });
    await settle();
    expect(drafts.of('model_changed')).toHaveLength(1);
    expect(drafts.of('session_info').filter((d) => d.data.models)).toHaveLength(2);
  });

  it('marks Claude Code\'s own commands start-only, not skills (#2135)', async () => {
    const transport = new ScriptedTransport();
    transport.start = async () => transport.emit({
      kind: 'initialized',
      commands: [{ name: 'compact', description: 'Compact', builtin: true }, { name: 'code-review', argumentHint: '<pr>' }],
      models: [],
      raw: {},
    });
    const driver = new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport });
    const session = await driver.start({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask' });
    const drafts = new Drafts(session.events);
    expect((await drafts.waitFor('commands_available')).data.commands).toEqual([
      { name: 'compact', description: 'Compact', inputHint: undefined, startOnly: true },
      { name: 'code-review', description: undefined, inputHint: '<pr>' },
    ]);
    await session.close();
  });

  it('reports per-turn cost from the CLI running total, and the total as session usage', async () => {
    const { session, transport, drafts } = await scripted();
    for (const total of [0.01, 0.03, 0.005]) {
      await session.send([{ type: 'text', text: 'go' }], 'prompt');
      transport.emit(result({ totalCostUsd: total, usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }));
    }
    await settle();
    const turnCosts = drafts.of('turn_ended').map((d) => d.data.costUsd);
    expect(turnCosts[0]).toBeCloseTo(0.01);
    expect(turnCosts[1]).toBeCloseTo(0.02);
    // A /clear reset the running total: the new total is this turn's cost.
    expect(turnCosts[2]).toBeCloseTo(0.005);
    expect(drafts.of('usage').filter((d) => d.data.scope === 'session').map((d) => d.data.costUsd)).toEqual([0.01, 0.03, 0.005]);
  });

  it('leaves the first turn cost of a resumed session unknown', async () => {
    const { session, transport, drafts } = await scripted({ resumeNativeSessionId: 'old' });
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    transport.emit(result({ totalCostUsd: 1.5 }));
    await session.send([{ type: 'text', text: 'again' }], 'prompt');
    transport.emit(result({ totalCostUsd: 1.75 }));
    await settle();
    expect(drafts.of('turn_ended').map((d) => d.data.costUsd)).toEqual([undefined, 0.25]);
  });

  it('counts a continued latest session as resumed (#5456)', async () => {
    const { session, transport, drafts } = await scripted({ continueLatest: true });
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    transport.emit(result({ totalCostUsd: 1.5 }));
    await settle();
    expect(drafts.of('session_started').map((d) => d.data.resumed)).toEqual([true]);
    expect(drafts.of('turn_ended').map((d) => d.data.costUsd)).toEqual([undefined]);
  });

  it('refuses both a session id and continueLatest before making a transport (#5456)', async () => {
    const createTransport = vi.fn(() => new ScriptedTransport());
    const driver = new ClaudeChatDriver('claude_agent_sdk', { createTransport });
    await expect(driver.start({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask', resumeNativeSessionId: 'old', continueLatest: true }))
      .rejects.toThrow('continue the latest one');
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('reports exactly one error per failed turn, with a contract code', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    transport.emit({ kind: 'error', message: 'authentication_failed', fatal: false, apiError: 'authentication_failed' });
    transport.emit(result({ subtype: 'error_during_execution', isError: true, errors: ['Invalid API key'] }));
    await session.send([{ type: 'text', text: 'big' }], 'prompt');
    transport.emit(result({ subtype: 'error_during_execution', isError: true, terminalReason: 'prompt_too_long' }));
    await settle();
    expect(drafts.of('error').map((d) => [d.turnId, d.data.code, d.data.message])).toEqual([
      ['turn-1', 'auth_required', 'Invalid API key'],
      ['turn-2', 'context_overflow', 'Turn failed (error_during_execution)'],
    ]);
  });

  it('maps max_tokens and refusal stop reasons without an error', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'a' }], 'prompt');
    transport.emit(result({ stopReason: 'max_tokens' }));
    await session.send([{ type: 'text', text: 'b' }], 'prompt');
    transport.emit(result({ stopReason: 'refusal' }));
    await settle();
    expect(drafts.of('turn_ended').map((d) => d.data.stopReason)).toEqual(['max_tokens', 'refusal']);
    expect(drafts.of('error')).toHaveLength(0);
  });

  it('maps TodoWrite to plan (main thread only) and ExitPlanMode to plan_document', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'plan' }], 'prompt');
    const todos = { todos: [{ content: 'Read', status: 'completed' }, { content: 'Fix', status: 'in_progress' }, { content: 'Test', status: 'pending' }] };
    transport.emit({ kind: 'tool_call', toolCallId: 't1', name: 'TodoWrite', input: todos });
    transport.emit({ kind: 'tool_call', toolCallId: 't2', name: 'TodoWrite', input: { todos: [{ content: 'sub step', status: 'pending' }] }, parentToolCallId: 'task' });
    transport.emit({ kind: 'tool_call', toolCallId: 't3', name: 'ExitPlanMode', input: { plan: '# Plan\n1. Fix' } });
    await settle();
    expect(drafts.of('plan').map((d) => d.data.entries)).toEqual([[
      { content: 'Read', status: 'completed' }, { content: 'Fix', status: 'in_progress' }, { content: 'Test', status: 'pending' },
    ]]);
    expect(drafts.of('plan_document').map((d) => d.data)).toEqual([{ planId: 't3', markdown: '# Plan\n1. Fix', status: 'ready', toolCallId: 't3' }]);
  });

  it('keeps nothing for finished tool calls, however long the session runs (#4486)', async () => {
    const { session, transport, drafts } = await scripted();
    const kept = session as unknown as Record<'tools' | 'runningTools' | 'finishedTools', Map<string, unknown> | Set<string>>;
    for (let turn = 0; turn < 5; turn++) {
      await session.send([{ type: 'text', text: 'run' }], 'prompt');
      for (let call = 0; call < 200; call++) {
        const toolCallId = `t${turn}-${call}`;
        transport.emit({ kind: 'tool_call', toolCallId, name: 'Write', input: { file_path: '/work/a.txt', content: 'x'.repeat(100) } });
        transport.emit({ kind: 'tool_progress', toolCallId, toolName: 'Write', elapsedSeconds: 1, heartbeat: false });
        transport.emit({ kind: 'tool_call_update', toolCallId, name: 'Write', status: 'completed', content: 'ok' });
      }
      transport.emit(result({}));
    }
    await settle();
    expect(drafts.of('turn_ended')).toHaveLength(5);
    expect(drafts.of('tool_call_update').filter((d) => d.data.status === 'completed')).toHaveLength(1000);
    expect([kept.tools.size, kept.runningTools.size, kept.finishedTools.size]).toEqual([0, 0, 0]);
  });

  it('keeps an open call across a turn end, for its title, subagent and plan (#4486)', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'run' }], 'prompt');
    transport.emit({ kind: 'tool_call', toolCallId: 'bg', name: 'Bash', input: { command: 'npm test' }, parentToolCallId: 'task' });
    transport.emit(result({}));
    transport.emit({ kind: 'permission_request', requestId: 'p1', toolName: 'Bash', toolCallId: 'bg', input: { command: 'npm test' }, suggestions: [] });
    const request = await drafts.waitFor('permission_request');
    expect(request.data.subagentId).toBe('task');
    expect(request.data.title).toContain('npm test');
  });

  it('marks a tool running on its first progress report, once, and never after it finished (#2109)', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'run' }], 'prompt');
    transport.emit({ kind: 'tool_call', toolCallId: 'b1', name: 'Bash', input: { command: 'npm test' } });
    transport.emit({ kind: 'tool_progress', toolCallId: 'b1', toolName: 'Bash', elapsedSeconds: 3, heartbeat: false });
    transport.emit({ kind: 'tool_progress', toolCallId: 'b1', toolName: 'Bash', elapsedSeconds: 6, heartbeat: false });
    transport.emit({ kind: 'tool_progress', toolCallId: 'b1', toolName: 'Bash', elapsedSeconds: 9, heartbeat: true });
    transport.emit({ kind: 'tool_call_update', toolCallId: 'b1', name: 'Bash', status: 'completed', content: 'ok' });
    transport.emit({ kind: 'tool_progress', toolCallId: 'b1', toolName: 'Bash', elapsedSeconds: 12, heartbeat: true });
    // Progress for a tool this session never saw adds nothing.
    transport.emit({ kind: 'tool_progress', toolCallId: 'ghost', toolName: 'Bash', elapsedSeconds: 1, heartbeat: false });
    await settle();
    expect(drafts.of('tool_call_update').map((d) => [d.data.toolCallId, d.data.status])).toEqual([['b1', 'in_progress'], ['b1', 'completed']]);
    expect(drafts.of('tool_call_update')[0].turnId).toBe('turn-1');
  });

  it('turns a subagent retry into a notice (#2109)', async () => {
    const { transport, drafts } = await scripted();
    transport.emit({
      kind: 'tool_progress', toolCallId: 'task', toolName: 'Task', elapsedSeconds: 0, heartbeat: false, subagentType: 'Explore',
      retry: { attempt: 2, maxRetries: 10, retryDelayMs: 4000, errorStatus: 529, errorCategory: 'overloaded' },
    });
    await settle();
    expect(drafts.of('notice').map((d) => d.data)).toContainEqual({
      level: 'info', code: 'subagent_retry', message: 'Explore is retrying its request after a 529 error (attempt 2 of 10).',
    });
  });

  it('turns a main-loop API retry into a notice, inside the turn', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    transport.emit({ kind: 'api_retry', attempt: 2, maxRetries: 10, retryDelayMs: 4000, errorStatus: 529, error: 'overloaded', noResponse: false });
    transport.emit({ kind: 'api_retry', attempt: 3, maxRetries: 10, error: 'server_error', noResponse: false });
    transport.emit({ kind: 'api_retry', attempt: 1, maxRetries: 1, noResponse: true });
    transport.emit(result());
    await drafts.waitFor('turn_ended');
    expect(drafts.of('notice').map((d) => [d.turnId, d.data])).toEqual([
      ['turn-1', { level: 'info', code: 'api_retry', message: 'Retrying after a 529 error (attempt 2 of 10).' }],
      ['turn-1', { level: 'info', code: 'api_retry', message: 'Retrying after an API error (attempt 3 of 10).' }],
      ['turn-1', { level: 'info', code: 'api_retry', message: 'Retrying after the API did not respond (attempt 1 of 1).' }],
    ]);
    // A retry is not a failure: the turn still ends without an error.
    expect(drafts.of('error')).toHaveLength(0);
  });

  it('replaces the command list on commands_changed', async () => {
    const { transport, drafts } = await scripted();
    transport.emit({ kind: 'commands_changed', commands: [{ name: 'mission', description: 'Do a task', argumentHint: '<task>' }, { name: 'cost', builtin: true }] });
    await settle();
    expect(drafts.of('commands_available').at(-1)?.data.commands).toEqual([
      { name: 'mission', description: 'Do a task', inputHint: '<task>' },
      { name: 'cost', description: undefined, inputHint: undefined, startOnly: true },
    ]);
    expect(drafts.of('turn_started')).toHaveLength(0);
  });

  it('shows local slash-command output as the command\'s reply', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: '/cost' }], 'prompt');
    transport.emit({ kind: 'message', messageId: 'u1', text: 'Total cost: $0.12' });
    transport.emit(result());
    await drafts.waitFor('turn_ended');
    expect(drafts.of('agent_message').map((d) => [d.turnId, d.data])).toEqual([['turn-1', { messageId: 'u1', text: 'Total cost: $0.12' }]]);
  });

  it('passes CLI notices through (informational, notification, refusals, plugin installs)', async () => {
    const { transport, drafts } = await scripted();
    transport.emit({ kind: 'notice', level: 'warn', code: 'model_refusal', message: 'The model declined this request.' });
    transport.emit({ kind: 'notice', level: 'info', code: 'claude_informational', message: 'Try /compact' });
    await settle();
    expect(drafts.of('notice').map((d) => d.data)).toEqual([
      { level: 'warn', code: 'model_refusal', message: 'The model declined this request.' },
      { level: 'info', code: 'claude_informational', message: 'Try /compact' },
    ]);
    expect(drafts.of('turn_started')).toHaveLength(0);
  });

  it('reports no protocol_unknown for any SDK 0.3.301 system subtype', async () => {
    const { transport, drafts } = await scripted();
    const frames: Array<Record<string, unknown>> = [
      { subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 500, error_status: 500, error: 'server_error' },
      { subtype: 'commands_changed', commands: [] },
      { subtype: 'control_request_progress', request_id: 'r', status: 'started' },
      { subtype: 'elicitation_complete', mcp_server_name: 'm', elicitation_id: 'e' },
      { subtype: 'files_persisted', files: [], failed: [], processed_at: 'now' },
      { subtype: 'hook_started', hook_id: 'h', hook_name: 'n', hook_event: 'Stop' },
      { subtype: 'hook_progress', hook_id: 'h', hook_name: 'n', hook_event: 'Stop', stdout: '', stderr: '', output: '' },
      { subtype: 'hook_response', hook_id: 'h', hook_name: 'n', hook_event: 'Stop', stdout: '', stderr: '', output: '', outcome: 'success' },
      { subtype: 'informational', content: 'hi', level: 'notice' },
      { subtype: 'local_command_output', content: 'out' },
      { subtype: 'memory_recall', mode: 'select', memories: [] },
      { subtype: 'mirror_error', error: 'e', key: { projectKey: 'p', sessionId: 's' } },
      { subtype: 'model_refusal_fallback', original_model: 'a', fallback_model: 'b', content: 'fell back' },
      { subtype: 'model_refusal_no_fallback', original_model: 'a', content: 'refused' },
      { subtype: 'notification', key: 'k', text: 't', priority: 'low' },
      { subtype: 'plugin_install', status: 'completed' },
      { subtype: 'session_state_changed', state: 'idle' },
      { subtype: 'worker_shutting_down', reason: 'host_exit' },
    ];
    const n = new ClaudeNormalizer();
    for (const f of frames) for (const ev of n.normalize({ type: 'system', session_id: 's', uuid: 'u', ...f })) transport.emit(ev);
    await settle();
    expect(drafts.of('protocol_unknown')).toEqual([]);
  });

  it('maps VCS changes to workspace_changed and treats background tasks as known (#2109)', async () => {
    const { transport, drafts } = await scripted();
    transport.emit({ kind: 'vcs_changed', vcsKind: 'commit', branch: 'fix/x', cwd: '/repo' });
    transport.emit({ kind: 'background_tasks', tasks: [{ taskId: 't1', taskType: 'local_bash', description: 'dev server', ambient: false }] });
    await settle();
    expect(drafts.of('workspace_changed').map((d) => d.data)).toEqual([{ reason: 'vcs', vcsKind: 'commit', branch: 'fix/x' }]);
    expect(drafts.of('protocol_unknown')).toHaveLength(0);
    expect(drafts.of('turn_started')).toHaveLength(0);
  });

  it('ignores an older permission answer that arrives after a newer one (#3885)', async () => {
    const answers: Array<(mode: string) => void> = [];
    const { session, drafts } = await scripted({}, (t) => {
      t.setPermissionMode = () => new Promise<string>((resolve) => { answers.push(resolve); });
    });
    const older = session.setLevel('auto');
    const newer = session.setLevel('plan');
    answers[1]('plan');
    await newer;
    answers[0]('auto');
    await older;
    await settle();
    expect(drafts.of('mode_changed').map((d) => d.data)).toEqual([{ level: 'plan', nativeMode: 'plan' }]);
  });

  it('reports a change from the mode the handshake named, even back to the level asked for', async () => {
    const { session, transport, drafts } = await scripted({ level: 'full_access' });
    const handshake = () => transport.emit({ kind: 'initialized', commands: [], models: [], raw: { current_permission_mode: 'default' } });
    handshake();
    await settle();
    await session.setLevel('full_access');
    // A late one doesn't undo the change.
    handshake();
    await session.setLevel('full_access');
    await settle();
    expect(drafts.of('mode_changed').map((d) => d.data.level)).toEqual(['full_access']);
  });

  it('keeps the level set over a late system/init, and still reports a newer native change', async () => {
    const { session, transport, drafts } = await scripted();
    // As the real transports do from the frame's session_id; this one stamps its own on every event.
    transport.sessionId = 'native-1';
    const levels = () => drafts.of('mode_changed').map((d) => d.data.level);
    const init = (permissionMode: string) => transport.emit(new ClaudeNormalizer().normalize({
      type: 'system', subtype: 'init', session_id: 'native-1', model: 'opus', cwd: '/', permissionMode, claude_code_version: '2.1.300', tools: [], slash_commands: [],
    })[0]);
    // Before any change it is the CLI's own word.
    init('acceptEdits');
    await settle();
    expect(levels()).toEqual(['auto_edit']);

    await session.setLevel('plan');
    init('acceptEdits');
    await settle();
    expect(levels()).toEqual(['auto_edit', 'plan']);
    // Its other facts are still taken.
    expect(drafts.of('session_info').filter((d) => d.data.nativeSessionId === 'native-1')).toHaveLength(2);

    transport.emit({ kind: 'mode_changed', permissionMode: 'default' });
    await settle();
    expect(levels()).toEqual(['auto_edit', 'plan', 'ask']);
  });

  it('maps system/status permission mode changes', async () => {
    const { transport, drafts } = await scripted();
    transport.emit({ kind: 'mode_changed', permissionMode: 'acceptEdits' });
    transport.emit({ kind: 'mode_changed', permissionMode: 'acceptEdits' });
    await settle();
    expect(drafts.of('mode_changed').map((d) => d.data)).toEqual([{ level: 'auto_edit', nativeMode: 'acceptEdits' }]);
    expect(drafts.of('mode_changed')[0].turnId).toBeUndefined();
  });

  it('shows a running compaction notice for /compact and settles it on compact_boundary', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: '/compact' }], 'prompt');
    transport.emit({ kind: 'compaction', phase: 'started' });
    // The CLI can repeat the status; one start notice goes out.
    transport.emit({ kind: 'compaction', phase: 'started' });
    transport.emit({ kind: 'compacted', trigger: 'manual', preTokens: 180_000 });
    transport.emit(result());
    await drafts.waitFor('turn_ended');
    expect(drafts.of('notice').map((d) => [d.turnId, d.data.code, d.data.message])).toEqual([
      ['turn-1', COMPACTION_STARTED, 'Compacting context…'],
      ['turn-1', 'compacted', 'Context compacted'],
    ]);
  });

  it('reports a failed compaction, then starts a new one on the next status', async () => {
    const { transport, drafts } = await scripted();
    transport.emit({ kind: 'compaction', phase: 'failed', error: 'ignored: nothing running' });
    transport.emit({ kind: 'compaction', phase: 'started' });
    transport.emit({ kind: 'compaction', phase: 'failed', error: 'summary too long' });
    transport.emit({ kind: 'compaction', phase: 'started' });
    transport.emit({ kind: 'conversation_reset', trigger: 'clear' });
    await drafts.waitFor('notice', (d) => d.data.code === 'conversation_reset');
    expect(drafts.of('notice').map((d) => [d.data.level, d.data.code, d.data.message])).toEqual([
      ['info', COMPACTION_STARTED, 'Compacting context…'],
      ['warn', 'compaction_failed', 'Context compaction failed: summary too long'],
      ['info', COMPACTION_STARTED, 'Compacting context…'],
      ['info', 'conversation_reset', 'Context cleared'],
    ]);
    expect(drafts.of('protocol_unknown')).toHaveLength(0);
  });

  it('does not open a turn for an idle crash or session-level events', async () => {
    const { transport, drafts } = await scripted();
    transport.emit({ kind: 'rate_limit', status: 'allowed' });
    transport.emit({ kind: 'subagent', phase: 'notification', taskId: 'x', raw: { status: 'completed' } });
    transport.emit({ kind: 'compacted', trigger: 'auto' });
    transport.emit({ kind: 'error', message: 'stream broke', fatal: true });
    transport.end(1);
    await drafts.done;
    expect(drafts.of('turn_started')).toHaveLength(0);
    expect(drafts.of('turn_ended')).toHaveLength(0);
    expect(drafts.of('error')[0].data).toMatchObject({ code: 'driver_stream_failed', fatal: true });
    expect(drafts.all.every((d) => d.turnId === undefined)).toBe(true);
    expect(drafts.of('session_ended')[0].data.reason).toBe('error');
  });

  it('names a finished subagent from its start after dropping the name it kept (#3250)', async () => {
    const { transport, drafts } = await scripted();
    transport.emit({ kind: 'subagent', phase: 'started', taskId: 't1', raw: { tool_use_id: 'tu-1', subagent_type: 'Explore', description: 'Find it' } });
    transport.emit({ kind: 'subagent', phase: 'notification', taskId: 't1', raw: { tool_use_id: 'tu-1', status: 'completed' } });
    await drafts.waitFor('subagent', (d) => d.data.status === 'completed');
    expect(drafts.of('subagent').map((d) => [d.data.subagentId, d.data.name, d.data.status])).toEqual([
      ['tu-1', 'Explore', 'running'],
      ['tu-1', 'Explore', 'completed'],
    ]);
  });

  it('ends a running turn when the CLI dies mid-turn', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    transport.end(3);
    await drafts.done;
    expect(drafts.types().slice(-2)).toEqual(['turn_ended', 'session_ended']);
    expect(drafts.of('turn_ended')[0]).toMatchObject({ turnId: 'turn-1', data: { stopReason: 'error' } });
  });

  it('answers long questions under their exact text (#2676)', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'ask' }], 'prompt');
    const long = `  Which ${'x'.repeat(349 - 11)}?  `;
    const shorter = `Which é ${'y'.repeat(212 - 9)}?`;
    expect([long.length, shorter.length]).toEqual([349, 212]);
    const input = { questions: [{ question: long, options: [{ label: 'A' }] }, { question: shorter, options: [{ label: 'B' }] }] };
    transport.emit({ kind: 'permission_request', requestId: 'q1', toolName: 'AskUserQuestion', input, suggestions: [] });
    const q = await drafts.waitFor('question');
    expect(q.data.questions.map((x) => x.id)).toEqual([long, shorter]);
    await session.answerQuestion('q1', { [long]: 'A', [shorter]: 'B' });
    expect(transport.answers).toEqual([['q1', { behavior: 'allow', updatedInput: { ...input, answers: { [long]: 'A', [shorter]: 'B' } } }]]);
  });

  it('joins multiSelect answers for AskUserQuestion', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'ask' }], 'prompt');
    const input = { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }] };
    transport.emit({ kind: 'permission_request', requestId: 'q1', toolName: 'AskUserQuestion', input, suggestions: [] });
    const q = await drafts.waitFor('question');
    expect(q.data.questions[0].multiSelect).toBe(true);
    await session.answerQuestion('q1', { 'Which?': ['A', 'B'] });
    expect(transport.answers).toEqual([['q1', { behavior: 'allow', updatedInput: { ...input, answers: { 'Which?': 'A, B' } } }]]);
    expect(claudeQuestionInput({}, { x: 'one' })).toEqual({ answers: { x: 'one' } });
  });

  it('attaches images from local files and rejects remote ones', async () => {
    const { session, transport } = await scripted();
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-img-')), 'shot.png');
    fs.writeFileSync(file, Buffer.from([1, 2, 3]));
    await session.send([{ type: 'text', text: 'see' }, { type: 'image', mimeType: 'image/png', path: file }], 'prompt');
    expect(transport.sent[0].images).toEqual([{ mediaType: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64') }]);
    await expect(claudeImageInput({ type: 'image', mimeType: 'image/png', uri: 'https://example.com/a.png' })).rejects.toThrow(/only inline data or local files/);
    await expect(claudeImageInput({ type: 'image', mimeType: 'image/tiff', data: 'AA' })).rejects.toThrow(/image\/tiff/);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('attaches the input diff to a pending Edit call', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'edit' }], 'prompt');
    transport.emit({ kind: 'tool_call', toolCallId: 'toolu_edit', name: 'Edit', input: { file_path: '/work/PRINCIPLES.md', old_string: '2026-10-18', new_string: '2026-10-19' } });
    const call = await drafts.waitFor('tool_call');
    expect(call.data).toMatchObject({ status: 'pending', content: [{ type: 'diff', path: '/work/PRINCIPLES.md', oldText: '2026-10-18', newText: '2026-10-19' }] });
  });

  it('re-emits the plan document with the edited text when an edited plan is approved (#2167)', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'plan' }], 'prompt');
    transport.emit({ kind: 'tool_call', toolCallId: 'toolu_plan', name: 'ExitPlanMode', input: { plan: 'Ship on 2026-10-18' } });
    transport.emit({ kind: 'permission_request', requestId: 'p1', toolName: 'ExitPlanMode', toolCallId: 'toolu_plan', input: { plan: 'Ship on 2026-10-18' }, suggestions: [] });
    await drafts.waitFor('permission_request');
    await session.respondPermission('p1', 'allow', { updatedInput: { plan: 'Ship on 2026-10-19' } });
    await drafts.waitFor('permission_resolved');
    const plans = drafts.of('plan_document');
    expect(plans.map((p) => p.data.markdown)).toEqual(['Ship on 2026-10-18', 'Ship on 2026-10-19']);
    expect(plans[1].data).toMatchObject({ planId: 'toolu_plan', toolCallId: 'toolu_plan', status: 'ready' });
    // The updated plan comes before the resolution, so the card is current when it's marked approved.
    const types = drafts.types();
    expect(types.lastIndexOf('plan_document')).toBeLessThan(types.lastIndexOf('permission_resolved'));
  });

  it('leaves the plan alone when it is denied or approved unedited', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'plan' }], 'prompt');
    transport.emit({ kind: 'tool_call', toolCallId: 'toolu_plan', name: 'ExitPlanMode', input: { plan: 'P' } });
    transport.emit({ kind: 'permission_request', requestId: 'p1', toolName: 'ExitPlanMode', toolCallId: 'toolu_plan', input: { plan: 'P' }, suggestions: [] });
    await drafts.waitFor('permission_request');
    await session.respondPermission('p1', 'deny', { message: 'no' });
    await drafts.waitFor('permission_resolved');
    expect(drafts.of('plan_document')).toHaveLength(1);
  });

  it('marks an approved tool call in progress, and leaves a denied one alone', async () => {
    const { session, transport, drafts } = await scripted();
    await session.send([{ type: 'text', text: 'run' }], 'prompt');
    transport.emit({ kind: 'tool_call', toolCallId: 'toolu_ok', name: 'Bash', input: { command: 'ls' } });
    transport.emit({ kind: 'permission_request', requestId: 'p1', toolName: 'Bash', toolCallId: 'toolu_ok', input: { command: 'ls' }, suggestions: [] });
    await drafts.waitFor('permission_request');
    await session.respondPermission('p1', 'allow');
    transport.emit({ kind: 'tool_call', toolCallId: 'toolu_no', name: 'Bash', input: { command: 'rm -rf /' } });
    transport.emit({ kind: 'permission_request', requestId: 'p2', toolName: 'Bash', toolCallId: 'toolu_no', input: { command: 'rm -rf /' }, suggestions: [] });
    await drafts.waitFor('permission_request', (d) => d.data.requestId === 'p2');
    await session.respondPermission('p2', 'deny', { message: 'no' });
    const running = drafts.of('tool_call_update').filter((d) => d.data.status === 'in_progress').map((d) => d.data.toolCallId);
    expect(running).toEqual(['toolu_ok']);
    const types = drafts.types();
    expect(types.indexOf('tool_call_update')).toBeGreaterThan(types.indexOf('permission_resolved'));
  });
});

describe('Claude chat UI fixes (chat-itest-2026-10-18)', () => {
  it('previews Edit, MultiEdit and Write changes from the tool input (#2168)', () => {
    expect(claudeInputDiff('Edit', { file_path: '/p/PRINCIPLES.md', old_string: 'a', new_string: 'b' }))
      .toEqual([{ type: 'diff', path: '/p/PRINCIPLES.md', oldText: 'a', newText: 'b' }]);
    expect(claudeInputDiff('MultiEdit', { file_path: '/p/x.ts', edits: [{ old_string: '1', new_string: '2' }, { old_string: '3', new_string: '4' }] }))
      .toHaveLength(2);
    const write = claudeInputDiff('Write', { file_path: '/p/new.md', content: 'one\ntwo\n' });
    expect(write).toEqual([{ type: 'diff', path: '/p/new.md', newText: 'one\ntwo\n', unifiedDiff: '@@ -0,0 +1,2 @@\n+one\n+two' }]);
    expect(claudeInputDiff('Bash', { command: 'ls' })).toBeUndefined();
    expect(claudeInputDiff('Edit', { old_string: 'a', new_string: 'b' })).toBeUndefined();
  });

  it('names an always-allow mode switch by its level (#2169)', () => {
    const [, always] = claudePermissionOptions([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
    expect(always.scope).toBe('Auto-accept edits');
    expect(claudePermissionOptions([{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }])[1].scope).toBe('Full access');
  });

});

describe('Claude usage helpers', () => {
  it('reads plan windows from get_usage, skipping empty ones and accounts without plan limits', () => {
    expect(planLimitsFromWire({ rate_limits_available: false, rate_limits: null })).toBeNull();
    expect(planLimitsFromWire({ rate_limits_available: true, rate_limits: { five_hour: null, seven_day: { utilization: null, resets_at: null } } })).toBeNull();
    expect(planLimitsFromWire({
      rate_limits_available: true,
      rate_limits: {
        seven_day_oauth_apps: { utilization: 3, resets_at: '2026-10-21T09:00:00Z' },
        extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 10, utilization: 20 },
      },
    })).toEqual([
      { window: 'week_oauth_apps', utilization: 0.03, resetsAt: Date.parse('2026-10-21T09:00:00Z') },
      { window: 'overage', utilization: 0.2 },
    ]);
    // get_usage reports percent: 1 is 1%, not 100%; 0.5 is 0.5%.
    expect(planLimitsFromWire({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 1, resets_at: null }, seven_day: { utilization: 0.5, resets_at: null } } })).toEqual([
      { window: '5h', utilization: 0.01 },
      { window: 'week', utilization: 0.005 },
    ]);
  });

  it('finds the context window of the model that served the call: modelUsage, then the [1m] suffix, then 200K', () => {
    const mu = { 'claude-opus-5-5[1m]': { contextWindow: 1_000_000 }, 'claude-haiku-5-5': { contextWindow: 200_000 } };
    expect(claudeContextWindow('claude-opus-5-5', mu, 'claude-opus-5-5[1m]')).toBe(1_000_000);
    // A different model served the call (a fallback): its own window.
    expect(claudeContextWindow('claude-haiku-5-5', mu, 'claude-opus-5-5[1m]')).toBe(200_000);
    expect(claudeContextWindow('claude-haiku-5-5', mu)).toBe(200_000);
    expect(claudeContextWindow('claude-opus-5-5', undefined, 'opus[1m]')).toBe(1_000_000);
    expect(claudeContextWindow('claude-sonnet-5-5', undefined)).toBe(200_000);
    expect(claudeContextWindow(undefined, undefined)).toBeUndefined();
  });
});

describe('claudeModelRow', () => {
  const rows = [
    { value: 'default', resolvedModel: 'claude-opus-5-5', efforts: ['high'] },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', efforts: ['high'] },
    { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', efforts: [] },
  ];
  it('matches by id, then by the resolved model with any [suffix] dropped, never via default', () => {
    expect(claudeModelRow(rows, 'default')?.value).toBe('default');
    expect(claudeModelRow(rows, 'claude-opus-5-5[1m]')?.value).toBe('opus');
    expect(claudeModelRow(rows, 'claude-opus-4-6')?.value).toBe('claude-opus-4-6');
    expect(claudeModelRow(rows, 'claude-unknown')).toBeUndefined();
    expect(claudeModelRow(rows, undefined)).toBeUndefined();
  });
});

describe('claudeTurnErrorCode', () => {
  it('prefers the API error, then terminal reason, then stop reason', () => {
    expect(claudeTurnErrorCode('rate_limit', 'prompt_too_long')).toBe('rate_limited');
    expect(claudeTurnErrorCode('billing_error')).toBe('account_issue');
    expect(claudeTurnErrorCode('account_on_hold')).toBe('account_issue');
    expect(claudeTurnErrorCode('authentication_failed')).toBe('auth_required');
    // An outage is the service's, never the session's (#3240); a bad request still counts against the session.
    expect(claudeTurnErrorCode('overloaded')).toBe('service_unavailable');
    expect(claudeTurnErrorCode('server_error')).toBe('service_unavailable');
    expect(claudeTurnErrorCode('invalid_request')).toBe('unknown');
    // A model setting, not the session.
    expect(claudeTurnErrorCode('model_not_found')).toBe('model_not_found');
    expect(claudeTurnErrorCode(undefined, 'blocking_limit')).toBe('rate_limited');
    expect(claudeTurnErrorCode(undefined, 'api_error', 'refusal')).toBe('refusal');
    expect(claudeTurnErrorCode(undefined, undefined, 'max_tokens')).toBe('max_tokens');
    expect(claudeTurnErrorCode(undefined)).toBe('unknown');
  });
});

describe('context limits (#2660)', () => {
  it('reads the working window, compaction point and reserve from get_context_usage', () => {
    expect(contextLimitsFromUsage({ maxTokens: 300000, autoCompactThreshold: 267000, isAutoCompactEnabled: true })).toMatchObject({
      effectiveTokens: 300000, compactAtTokens: 267000, reservedTokens: 33000,
    });
  });

  it('reports no compaction point when auto-compact is off, and nothing from a reply without a size', () => {
    expect(contextLimitsFromUsage({ maxTokens: 300000, autoCompactThreshold: 267000, isAutoCompactEnabled: false })).toMatchObject({ compactAtTokens: null, reservedTokens: null });
    expect(contextLimitsFromUsage({})).toBeUndefined();
    expect(contextLimitsFromUsage(null)).toBeUndefined();
  });

  it('says its figure is not the model\'s own window', () => {
    expect(contextLimitsFromUsage({ maxTokens: 300000 })?.note).toMatch(/isn't changed/);
  });

  it('carries the choice to the transport as --autocompact, and not otherwise', () => {
    const opts = { agentId: 'a', provider: 'claude-code', cwd: '/', binaryPath: 'claude', level: 'ask' as const };
    expect(claudeTransportOptions({ ...opts, contextWindow: '300000' }).autocompact).toBe('300000');
    expect(claudeTransportOptions(opts)).not.toHaveProperty('autocompact');
  });
});

describe('a session that is not saved (#5456)', () => {
  const opts = { agentId: 'a', provider: 'claude-code', cwd: '/', binaryPath: 'claude', level: 'ask' as const };

  it('is asked of the transport only for persistSession: false', () => {
    expect(claudeTransportOptions({ ...opts, persistSession: false }).persistSession).toBe(false);
    expect(claudeTransportOptions(opts)).not.toHaveProperty('persistSession');
    expect(claudeTransportOptions({ ...opts, persistSession: true })).not.toHaveProperty('persistSession');
  });
});

describe('continuing the latest session (#5456)', () => {
  const opts = { agentId: 'a', provider: 'claude-code', cwd: '/', binaryPath: 'claude', level: 'ask' as const };

  it('is asked of the transport only for continueLatest: true', () => {
    expect(claudeTransportOptions({ ...opts, continueLatest: true }).continueLatest).toBe(true);
    expect(claudeTransportOptions(opts)).not.toHaveProperty('continueLatest');
    expect(claudeTransportOptions({ ...opts, continueLatest: false })).not.toHaveProperty('continueLatest');
  });
});

describe('pre-approved Clubhouse tools (#3578)', () => {
  const opts = { agentId: 'a', provider: 'claude-code', cwd: '/', binaryPath: 'claude', level: 'auto' as const };

  it('become allow rules on the Clubhouse server\'s tool names, and a start without them allows nothing', () => {
    expect(claudeTransportOptions({ ...opts, preapprovedClubhouseTools: ['start_work', 'tell_user'] }).allowedTools)
      .toEqual(['mcp__clubhouse__start_work', 'mcp__clubhouse__tell_user']);
    expect(claudeTransportOptions(opts)).not.toHaveProperty('allowedTools');
    expect(claudeTransportOptions({ ...opts, preapprovedClubhouseTools: [] })).not.toHaveProperty('allowedTools');
    // The level stays the agent's: Auto is still Auto for every other tool.
    expect(claudeTransportOptions({ ...opts, preapprovedClubhouseTools: ['start_work'] }).permissionMode).toBe('auto');
  });

  it('join the caller\'s own tool rules (#5455), which a start without them does not have', () => {
    const rules = claudeTransportOptions({ ...opts, allowedTools: ['Read'], disallowedTools: ['Write'], preapprovedClubhouseTools: ['start_work'] });
    expect(rules.allowedTools).toEqual(['Read', 'mcp__clubhouse__start_work']);
    expect(rules.disallowedTools).toEqual(['Write']);
    expect(claudeTransportOptions(opts)).not.toHaveProperty('disallowedTools');
    expect(claudeTransportOptions({ ...opts, allowedTools: [], disallowedTools: [] })).not.toHaveProperty('disallowedTools');
  });

  it('a denial logs which check refused it, never the call\'s input', async () => {
    const log = vi.fn();
    const transport = new ScriptedTransport();
    const session = await new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport, log }).start(opts);
    const drafts = new Drafts(session.events);
    const raw = {
      type: 'system', subtype: 'permission_denied', tool_name: 'mcp__clubhouse__start_work', tool_use_id: 't1',
      decision_reason_type: 'classifier', decision_reason: 'Relays an approval the user did not give in this session',
      message: 'denied', tool_input: { request: 'PRIVATE-REQUEST-3578' },
    };
    transport.emit(new ClaudeNormalizer().normalize(raw)[0]);
    await drafts.waitFor('notice', (d) => d.data.code === 'permission_denied');
    expect(log).toHaveBeenCalledWith('info', '[claude-chat] Tool call denied by the permission mode', {
      toolName: 'mcp__clubhouse__start_work', reasonType: 'classifier', reason: 'Relays an approval the user did not give in this session',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE-REQUEST-3578');
    await session.close();
  });

  it.each(['mcp__clubhouse__update_telemetry_export', 'mcp__clubhouse__get_telemetry_export', undefined])('a denial of %s logs none of the CLI\'s own words', async (toolName) => {
    const log = vi.fn();
    const transport = new ScriptedTransport();
    const session = await new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport, log }).start(opts);
    const drafts = new Drafts(session.events);
    const secret = 'InstrumentationKey=private-denied';
    transport.emit(new ClaudeNormalizer().normalize({
      type: 'system', subtype: 'permission_denied', ...(toolName && { tool_name: toolName }), tool_use_id: 't1',
      decision_reason_type: secret, decision_reason: `because of ${secret}`, message: secret, tool_input: { connection_string: secret },
    })[0]);
    const notice = await drafts.waitFor('notice', (d) => d.data.code === 'permission_denied');
    expect(log).toHaveBeenCalledWith('info', '[claude-chat] Tool call denied by the permission mode', { toolName, reasonType: 'unknown' });
    expect(JSON.stringify([log.mock.calls, notice])).not.toContain(secret);
    await session.close();
  });
});

describe('Claude pre-write NonAdmission contract (#5187)', () => {
  const opts = { agentId: 'a', provider: 'claude-code', cwd: '/', binaryPath: 'claude', level: 'ask' as const };
  async function openSession() {
    const transport = new ScriptedTransport();
    const session = await new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport }).start(opts);
    const drafts = new Drafts(session.events);
    return { session, transport, drafts };
  }

  it('matches ChatNonAdmissionError strictly by attemptId when supplied', () => {
    const tagged = new ChatNonAdmissionError('bad input', { stage: 'before_write', code: 'invalid_image', attemptId: 'att-1' });
    const untagged = new ChatNonAdmissionError('bad input', { stage: 'before_write', code: 'invalid_image' });
    expect(isChatNonAdmissionError(tagged)).toBe(true);
    expect(isChatNonAdmissionError(tagged, 'att-1')).toBe(true);
    expect(isChatNonAdmissionError(tagged, 'att-2')).toBe(false);
    expect(isChatNonAdmissionError(untagged)).toBe(true);
    expect(isChatNonAdmissionError(untagged, 'att-1')).toBe(false);
    expect(isChatNonAdmissionError(new Error('plain'))).toBe(false);
  });

  it('throws attempt-bound ChatNonAdmissionError before handoff on invalid image, beforeInput, and closed transport without starting a turn', async () => {
    const { session, transport, drafts } = await openSession();
    const handoff = vi.fn();
    const expectNonAdmission = async (p: Promise<unknown>, attemptId: string, code: string) => {
      const err = await p.catch((e) => e);
      expect(isChatNonAdmissionError(err, attemptId)).toBe(true);
      expect(err).toMatchObject({ stage: 'before_write', code, attemptId });
      return err as Error;
    };

    await expectNonAdmission(
      session.send([{ type: 'image', mimeType: 'image/tiff', data: 'AA' }], 'prompt', undefined, { attemptId: 'att-img', onHandoffEntered: handoff }),
      'att-img',
      'invalid_image',
    );
    expect(handoff).not.toHaveBeenCalled();

    const fenceErr = await expectNonAdmission(
      session.send([{ type: 'text', text: 'blocked' }], 'prompt', () => { throw new Error('fence rejected'); }, { attemptId: 'att-fence', onHandoffEntered: handoff }),
      'att-fence',
      'before_input_refused',
    );
    expect(fenceErr.message).toBe('fence rejected');
    expect(handoff).not.toHaveBeenCalled();

    // Transport refusal before write (e.g. unwritable stdin / closed transport) leaves turnRunning clean.
    const originalSend = transport.send.bind(transport);
    transport.send = () => {
      throw new ChatNonAdmissionError('Claude stream-json stdin is not writable', { stage: 'before_write', code: 'transport_not_writable' });
    };
    await expectNonAdmission(
      session.send([{ type: 'text', text: 'unwritable' }], 'prompt', undefined, { attemptId: 'att-stdin', onHandoffEntered: handoff }),
      'att-stdin',
      'transport_not_writable',
    );
    expect(handoff).not.toHaveBeenCalled();
    expect(drafts.of('turn_started')).toHaveLength(0);

    // Session stays clean: a subsequent valid send starts a normal prompt turn and invokes onHandoffEntered once.
    transport.send = originalSend;
    expect(await session.send([{ type: 'text', text: 'ok' }], 'steer', undefined, { attemptId: 'att-ok', onHandoffEntered: handoff })).toBe('prompt');
    expect(handoff).toHaveBeenCalledTimes(1);

    // Closed session throws session_not_open before handoff.
    transport.emit({ kind: 'session_ended', exitCode: 0, signal: null });
    await drafts.waitFor('session_ended');
    await expectNonAdmission(
      session.send([{ type: 'text', text: 'after end' }], 'prompt', undefined, { attemptId: 'att-closed', onHandoffEntered: handoff }),
      'att-closed',
      'session_not_open',
    );
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('keeps errors thrown after onHandoffEntered ambiguous (not ChatNonAdmissionError)', async () => {
    const { session, transport } = await openSession();
    const handoff = vi.fn();
    transport.send = (_input: ClaudeUserInput, onBeforeWrite?: () => void) => {
      onBeforeWrite?.();
      throw new Error('EPIPE mid-write');
    };
    const err = await session.send([{ type: 'text', text: 'mid-write' }], 'prompt', undefined, { attemptId: 'att-epipe', onHandoffEntered: handoff }).catch((e) => e);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(Error);
    expect(isChatNonAdmissionError(err)).toBe(false);
    await session.close();
  });
});

it('bounds the event pump drain after Restart has physical exit proof', async () => {
  const transport = new ScriptedTransport();
  Object.assign(transport, { stopForRestart: async () => ({ exitConfirmed: true }) });
  const session = await new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => transport }).start({ agentId: 'a', provider: 'claude-code', cwd: os.tmpdir(), binaryPath: 'claude', level: 'ask' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const stopping = session.stopForRestart!();
    await vi.advanceTimersByTimeAsync(CLAUDE_RESTART_DRAIN_MS);
    expect(await stopping).toEqual({ exitConfirmed: true });
  } finally { vi.useRealTimers(); await transport.close(); }
});
