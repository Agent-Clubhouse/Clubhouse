import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent, ChatEventDraft, PermissionLevel, PermissionOption } from '../../../shared/chat';

// The real ChatAgentRuntime over the in-memory driver: only the CLI is fake.

vi.mock('./chat-transcript', () => ({
  appendChatEvent: vi.fn(async () => undefined),
  readChatTranscript: vi.fn(async (): Promise<ChatEvent[]> => []),
  listChatSessions: vi.fn(async () => []),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
// The registry, loaded for `registerRuntime`, also looks after terminals. No test here has one.
vi.mock('../pty-manager', () => ({ isRunning: () => false, processIdentity: () => undefined }));
vi.mock('./pty-runtime', () => ({ PtyAgentRuntime: class {} }));

import * as permissionQueue from '../annex-permission-queue';
import { installationDelivery } from '../mcp-installations/launch-plan';
import { removeAllChatEventListeners } from './chat-event-bus';
import { runChatOneShot, startChatOneShot, type ChatOneShotOptions } from './chat-one-shot';
import { ChatAgentRuntime } from './chat-runtime';
import { FakeChatDriver, type FakeChatDriverSession } from './fake-chat-driver';
import { clearChatRuntimes, getAgentRuntime, listChatRuntimes } from './index';

const CANCELLED = 143;
const LEVELS: PermissionLevel[] = ['plan', 'ask', 'auto_edit', 'auto', 'full_access'];

let driver: FakeChatDriver;

beforeEach(() => {
  removeAllChatEventListeners();
  permissionQueue.reset();
  driver = new FakeChatDriver();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearChatRuntimes();
  removeAllChatEventListeners();
  permissionQueue.reset();
});

const options = (extra: Partial<ChatOneShotOptions> = {}): ChatOneShotOptions => ({
  driver, agentId: 'one-shot', provider: 'claude-code', cwd: '/project', binaryPath: 'claude', level: 'auto',
  mission: 'Summarize the readme', ...extra,
});

/** Resolves once the driver has been sent the mission. */
async function missionSent(): Promise<void> {
  await vi.waitFor(() => expect(driver.last.sent).toHaveLength(1));
}

function emit(...drafts: ChatEventDraft[]): void {
  for (const draft of drafts) driver.last.emit(draft);
}

const turnStarted: ChatEventDraft = { type: 'turn_started', data: { trigger: 'prompt' } };
const message = (text: string, subagentId?: string): ChatEventDraft => ({
  type: 'agent_message', data: { messageId: `m-${text}`, text, ...(subagentId && { subagentId }) },
});
const turnEnded = (stopReason: Extract<ChatEventDraft, { type: 'turn_ended' }>['data']['stopReason']): ChatEventDraft => ({
  type: 'turn_ended', data: { stopReason },
});

const ALLOW: PermissionOption = { optionId: 'allow', kind: 'allow_once', label: 'Allow' };
const DENY: PermissionOption = { optionId: 'deny', kind: 'reject_once', label: 'Deny' };
const permission = (requestId: string, permissionOptions: PermissionOption[] = [ALLOW, DENY]): ChatEventDraft => ({
  type: 'permission_request',
  data: { requestId, title: 'Run rm -rf build', toolName: 'Bash', toolCallId: 'tool-1', options: permissionOptions },
});

describe('a run that completes', () => {
  it('sends the mission once, reports the summary, usage and events, and stops the CLI', async () => {
    const run = startChatOneShot(options({ model: 'opus' }));
    await missionSent();
    expect(driver.last.sent[0].content).toEqual([expect.objectContaining({ type: 'text', text: 'Summarize the readme' })]);
    emit(
      turnStarted,
      message('First thought'),
      message('Subagent text', 'sub-1'),
      message('All done'),
      {
        type: 'turn_ended',
        data: { stopReason: 'end_turn', usage: { input: 325, output: 27, cachedInput: 260, cacheWrite: 50 }, costUsd: 0.02 },
      },
    );

    const result = await run.result;

    expect(result).toMatchObject({
      status: 'completed',
      exitCode: 0,
      summary: 'All done',
      usage: { inputTokens: 325, outputTokens: 27, cacheReadTokens: 260, cacheCreationTokens: 50, costUsd: 0.02 },
      appliedPermissions: [],
    });
    expect(result).not.toHaveProperty('error');
    expect(result.events.map((e) => e.type)).toEqual(expect.arrayContaining(['session_started', 'turn_started', 'agent_message', 'turn_ended']));
    expect(driver.last.closed).toBe(true);
    expect(driver.sessions).toHaveLength(1);
    expect(driver.last.startOptions).toMatchObject({ level: 'auto', model: 'opus', cwd: '/project' });
  });

  it('leaves out figures nobody reported, and reads the summary from streamed text', async () => {
    const run = startChatOneShot(options({ model: 'default' }));
    await missionSent();
    emit(
      turnStarted,
      { type: 'agent_message_chunk', data: { messageId: 'm1', text: 'Hel' } },
      { type: 'agent_message_chunk', data: { messageId: 'm1', text: 'lo' } },
      turnEnded('end_turn'),
    );

    const result = await run.result;

    expect(result.summary).toBe('Hello');
    expect(result.usage).toEqual({});
    // 'default' means the CLI's own choice, as headless treats it.
    expect(driver.last.startOptions).not.toHaveProperty('model');
  });

  it('passes the tool rules to the driver', async () => {
    driver.supportsToolRules = true;
    const run = startChatOneShot(options({ allowedTools: ['Read'], disallowedTools: ['Write'] }));
    await missionSent();
    emit(turnStarted, turnEnded('end_turn'));
    await run.result;
    expect(driver.last.startOptions).toMatchObject({ allowedTools: ['Read'], disallowedTools: ['Write'] });
  });

  it('passes persistSession: false to a driver that honours it (#5456)', async () => {
    driver.supportsNoSessionPersistence = true;
    const run = startChatOneShot(options({ persistSession: false }));
    await missionSent();
    emit(turnStarted, turnEnded('end_turn'));
    expect(await run.result).toMatchObject({ status: 'completed' });
    expect(driver.last.startOptions).toMatchObject({ persistSession: false });
  });

  it('refuses persistSession: false before making a runtime on a driver that saves anyway (#5456)', async () => {
    const createRuntime = vi.fn(() => { throw new Error('no runtime expected'); });
    expect(await runChatOneShot(options({ persistSession: false, createRuntime }))).toMatchObject({
      status: 'failed', exitCode: 1, error: `Driver "${driver.id}" cannot run without saving a session`, events: [],
    });
    expect(createRuntime).not.toHaveBeenCalled();
    expect(driver.sessions).toHaveLength(0);
  });

  it.each([undefined, true])('runs on any driver with persistSession %s (#5456)', async (persistSession) => {
    const run = startChatOneShot(options({ persistSession }));
    await missionSent();
    emit(turnStarted, turnEnded('end_turn'));
    expect(await run.result).toMatchObject({ status: 'completed' });
  });

  it.each([
    { continueLatest: true, continues: true },
    { continueLatest: false, continues: false },
    { continueLatest: undefined, continues: false },
  ])('continueLatest $continueLatest reaches the driver, and marks the run resumed only when true (#5456)', async ({ continueLatest, continues }) => {
    driver.supportsContinueLatest = true;
    const run = startChatOneShot(options({ continueLatest }));
    await missionSent();
    emit(turnStarted, turnEnded('end_turn'));
    const { events } = await run.result;
    expect(driver.last.startOptions?.continueLatest === true).toBe(continues);
    expect(events.find((e) => e.type === 'session_started')?.data).toMatchObject({ resumed: continues });
  });

  it.each([
    { supported: false, resumeNativeSessionId: undefined, error: /cannot continue the latest session/ },
    { supported: true, resumeNativeSessionId: 'native-1', error: /cannot both resume a session id and continue the latest one/ },
  ])('refuses continueLatest before making a runtime (driver support: $supported) (#5456)', async ({ supported, resumeNativeSessionId, error }) => {
    driver.supportsContinueLatest = supported;
    const createRuntime = vi.fn(() => { throw new Error('no runtime expected'); });
    const result = await runChatOneShot(options({ continueLatest: true, resumeNativeSessionId, createRuntime }));
    expect(result).toMatchObject({ status: 'failed', exitCode: 1, events: [] });
    expect(result.error).toMatch(error);
    expect(createRuntime).not.toHaveBeenCalled();
    expect(driver.sessions).toHaveLength(0);
  });

  it('continues the latest session once: a cleared session opens fresh (#5456)', async () => {
    driver.supportsContinueLatest = true;
    let runtime: ChatAgentRuntime | undefined;
    const run = startChatOneShot(options({
      continueLatest: true,
      createRuntime: (o) => {
        runtime = new ChatAgentRuntime(o);
        return runtime;
      },
    }));
    await missionSent();
    await runtime?.clearContext();
    run.cancel();
    const { events } = await run.result;
    expect(driver.sessions.map((s) => s.startOptions?.continueLatest)).toEqual([true, undefined]);
    expect(events.flatMap((e) => (e.type === 'session_started' ? [e.data.resumed] : []))).toEqual([true, false]);
  });

  it('does not end on a turn the agent started for its own work', async () => {
    const run = startChatOneShot(options());
    await missionSent();
    emit(
      { type: 'turn_started', data: { trigger: 'system' } }, turnEnded('end_turn'),
      turnStarted, message('The real answer'), turnEnded('end_turn'),
    );
    expect(await run.result).toMatchObject({ status: 'completed', summary: 'The real answer' });
  });
});

describe('a run that fails', () => {
  it('reports a failed turn with exit code 1 and stops a CLI that is still up', async () => {
    const run = startChatOneShot(options());
    await missionSent();
    emit(turnStarted, { type: 'error', data: { code: 'unknown', message: 'API error 500', fatal: false } }, turnEnded('error'));
    // Takes the run's one-second wait for the CLI's own exit code, which never comes.
    expect(await run.result).toMatchObject({ status: 'failed', exitCode: 1, error: 'API error 500' });
    expect(driver.last.closed).toBe(true);
  });

  it("reports the CLI's own exit code when it dies mid-turn", async () => {
    const run = startChatOneShot(options());
    await missionSent();
    emit(turnStarted, message('Halfway'), turnEnded('error'), { type: 'session_ended', data: { reason: 'error', exitCode: 3 } });
    driver.last.exit();
    expect(await run.result).toMatchObject({ status: 'failed', exitCode: 3, summary: 'Halfway' });
  });

  it('fails when the CLI exits before the turn ends', async () => {
    const run = startChatOneShot(options());
    await missionSent();
    emit(turnStarted);
    // The stream just ends, which the runtime reports as exit code 0: still not a success.
    driver.last.exit();
    expect(await run.result).toMatchObject({ status: 'failed', exitCode: 1, error: expect.any(String) });
  });

  it('fails when the CLI cannot start', async () => {
    driver.start = async () => { throw new Error('claude not found'); };
    expect(await runChatOneShot(options())).toMatchObject({ status: 'failed', exitCode: 1, summary: null });
  });

  it('fails instead of rejecting when the runtime cannot be made', async () => {
    const createRuntime = () => { throw new Error('no runtime'); };
    expect(await runChatOneShot(options({ createRuntime }))).toMatchObject({ status: 'failed', exitCode: 1, error: 'no runtime', events: [] });
    expect(driver.sessions).toHaveLength(0);
  });

  it('refuses a blank mission without starting anything', () => {
    expect(() => startChatOneShot(options({ mission: '  \n' }))).toThrow('needs a mission');
    expect(driver.sessions).toHaveLength(0);
  });
});

describe('a run that is cancelled', () => {
  it.each(['cancel()', 'an abort signal'])('stops mid-turn on %s', async (how) => {
    const controller = new AbortController();
    const run = startChatOneShot(options({ signal: controller.signal }));
    await missionSent();
    emit(turnStarted, message('Halfway'), permission('seen'));
    // The answered request shows the run has read the turn's events.
    await vi.waitFor(() => expect(driver.last.responses).toHaveLength(1));

    if (how === 'cancel()') run.cancel();
    else controller.abort();

    expect(await run.result).toMatchObject({ status: 'cancelled', exitCode: CANCELLED, summary: 'Halfway' });
    expect(driver.last.interrupts).toBe(1);
    expect(driver.last.closed).toBe(true);
  });

  it('starts nothing when the signal is already aborted', async () => {
    const result = await runChatOneShot(options({ signal: AbortSignal.abort() }));
    expect(result).toMatchObject({ status: 'cancelled', exitCode: CANCELLED, summary: null, events: [] });
    expect(driver.sessions).toHaveLength(0);
  });

  it('ignores a cancel after the run finished', async () => {
    const run = startChatOneShot(options());
    await missionSent();
    emit(turnStarted, turnEnded('end_turn'));
    const result = await run.result;
    run.cancel();
    expect(result.status).toBe('completed');
    expect(driver.last.interrupts).toBe(0);
  });
});

describe('requests nobody is there to answer', () => {
  it.each(LEVELS)('denies a permission request at once at level %s, and records it', async (level) => {
    const run = startChatOneShot(options({ level }));
    await missionSent();
    emit(turnStarted, permission('p1'));
    await vi.waitFor(() => expect(driver.last.responses).toHaveLength(1));
    expect(driver.last.responses[0]).toMatchObject({ requestId: 'p1', optionId: 'deny', extras: { message: expect.stringContaining('unattended') } });
    emit(message('Left it'), turnEnded('end_turn'));

    const result = await run.result;

    expect(result.status).toBe('completed');
    expect(result.appliedPermissions).toEqual([
      { requestId: 'p1', toolName: 'Bash', toolCallId: 'tool-1', title: 'Run rm -rf build', decision: 'deny', optionId: 'deny' },
    ]);
  });

  it("tells the agent the CLI's own reason with the denial", async () => {
    const run = startChatOneShot(options({ level: 'full_access' }));
    await missionSent();
    const detail = "Can't rule out a dangerous removal: rm -rf $DIR/*";
    const request = permission('p1');
    if (request.type !== 'permission_request') throw new Error('fixture');
    emit(turnStarted, { ...request, data: { ...request.data, description: 'Clean the build', reason: { summary: 'Safety check', detail, type: 'safetyCheck', keptInFullAccess: true } } });
    await vi.waitFor(() => expect(driver.last.responses).toHaveLength(1));
    expect(driver.last.responses[0].extras?.message).toBe(`This run is unattended, so nobody can approve this. Continue without it. Reason: ${detail}`);
    driver.last.permissionReasonText = () => ' the exact, uncut reason ';
    emit({ ...request, data: { ...request.data, requestId: 'p2' } });
    await vi.waitFor(() => expect(driver.last.responses).toHaveLength(2));
    expect(driver.last.responses[1].extras?.message).toMatch(/Reason: {2}the exact, uncut reason $/);
    emit(turnEnded('end_turn'));
    expect(await run.result).toMatchObject({ status: 'completed' });
  });

  it('never picks a refusal that saves a rule', async () => {
    const run = startChatOneShot(options());
    await missionSent();
    emit(turnStarted, permission('p1', [
      ALLOW, { optionId: 'never', kind: 'reject_always', label: 'Never' }, { optionId: 'stop', kind: 'cancel_turn', label: 'Stop' },
    ]));
    await vi.waitFor(() => expect(driver.last.responses).toHaveLength(1));
    expect(driver.last.responses[0].optionId).toBe('stop');
    emit(turnEnded('cancelled'));
    expect(await run.result).toMatchObject({ status: 'cancelled', exitCode: CANCELLED });
  });

  it('fails instead of allowing or hanging when a request offers no refusal', async () => {
    const run = startChatOneShot(options({ level: 'full_access' }));
    await missionSent();
    emit(turnStarted, permission('p1', [ALLOW]));
    expect(await run.result).toMatchObject({ status: 'failed', exitCode: 1, appliedPermissions: [] });
    expect(driver.last.responses).toEqual([]);
    expect(driver.last.closed).toBe(true);
  });

  it('fails instead of hanging when the refusal cannot be delivered', async () => {
    const run = startChatOneShot(options());
    await missionSent();
    driver.last.respondPermission = async () => { throw new Error('pipe closed'); };
    emit(turnStarted, permission('p1'));
    expect(await run.result).toMatchObject({ status: 'failed', exitCode: 1, appliedPermissions: [] });
    expect(driver.last.closed).toBe(true);
  });

  it('dismisses a question at once with no answers', async () => {
    const run = startChatOneShot(options());
    await missionSent();
    emit(turnStarted, {
      type: 'question', data: { requestId: 'q1', questions: [{ id: 'db', prompt: 'Which DB?', allowFreeText: true }] },
    });
    await vi.waitFor(() => expect(driver.last.answers).toEqual([{ requestId: 'q1', answers: {} }]));
    emit(message('Picked one myself'), turnEnded('end_turn'));
    expect(await run.result).toMatchObject({ status: 'completed', summary: 'Picked one myself' });
  });
});

describe('a question nobody can answer', () => {
  it('is declined where the driver can decline (#5456)', async () => {
    driver.declinesQuestions = true;
    const run = startChatOneShot(options());
    await missionSent();
    emit(turnStarted, {
      type: 'question', data: { requestId: 'q1', questions: [{ id: 'db', prompt: 'Which DB?', allowFreeText: true }] },
    });
    await vi.waitFor(() => expect(driver.last.declined).toEqual([
      { requestId: 'q1', reason: 'One-shot run has no interactive user to answer questions.' },
    ]));
    emit(turnEnded('end_turn'));
    const result = await run.result;
    expect(result).toMatchObject({ status: 'completed' });
    expect(driver.last.answers).toEqual([]);
    expect(result.events.flatMap((e) => (e.type === 'question_resolved' ? [e.data] : [])))
      .toEqual([{ requestId: 'q1', answers: {}, cancelled: true }]);
  });
});

describe('a run that could not be honoured', () => {
  it.each([{ allowedTools: ['Read'] }, { disallowedTools: ['Write'] }])(
    'refuses tool rules a driver does not enforce, before starting it: %o',
    async (rules) => {
      const createRuntime = vi.fn();
      const result = await runChatOneShot(options({ ...rules, createRuntime }));
      expect(result).toMatchObject({
        status: 'failed', exitCode: 1, error: 'Driver "claude_stream_json" does not enforce allowedTools/disallowedTools', events: [],
      });
      expect(createRuntime).not.toHaveBeenCalled();
      expect(driver.sessions).toHaveLength(0);
    },
  );

  it('accepts empty tool rules on such a driver', async () => {
    const run = startChatOneShot(options({ allowedTools: [], disallowedTools: [] }));
    await missionSent();
    emit(turnStarted, turnEnded('end_turn'));
    expect(await run.result).toMatchObject({ status: 'completed' });
  });

  it('refuses an agent whose permission requests would not be published', async () => {
    vi.spyOn(installationDelivery, 'require').mockImplementation(() => { throw new Error('installation'); });
    const result = await runChatOneShot(options());
    expect(result).toMatchObject({ status: 'failed', exitCode: 1, error: expect.stringContaining('MCP installation') });
    expect(driver.sessions).toHaveLength(0);
  });
});

describe('a mission that gets no turn of its own', () => {
  const systemStarted: ChatEventDraft = { type: 'turn_started', data: { trigger: 'system' } };

  /** The driver folds the mission into a turn already running. */
  function steerTheMission(): void {
    const start = driver.start.bind(driver);
    driver.start = async (opts) => {
      const session = await start(opts) as FakeChatDriverSession;
      const send = session.send.bind(session);
      session.send = (content) => send(content, 'steer');
      return session;
    };
  }

  it.each(['command_hidden', 'command_busy'] as const)('fails when the driver keeps it to itself (%s)', async (code) => {
    const run = startChatOneShot(options({ mission: '/allow-all' }));
    await missionSent();
    emit({ type: 'notice', data: { level: 'info', code, message: 'Not sent to the CLI.' } });
    expect(await run.result).toMatchObject({ status: 'failed', exitCode: 1, error: 'Not sent to the CLI.' });
    expect(driver.last.closed).toBe(true);
  });

  it("ends with the agent's own turn when the mission was steered into it", async () => {
    steerTheMission();
    const run = startChatOneShot(options());
    await missionSent();
    emit(systemStarted, message('Answered in passing'), turnEnded('end_turn'));
    expect(await run.result).toMatchObject({ status: 'completed', summary: 'Answered in passing' });
  });

  it('waits for a turn that starts right after instead', async () => {
    steerTheMission();
    const run = startChatOneShot(options());
    await missionSent();
    emit(systemStarted, turnEnded('end_turn'), turnStarted, message('The real answer'), turnEnded('end_turn'));
    expect(await run.result).toMatchObject({ status: 'completed', summary: 'The real answer' });
  });
});

describe('the runtime registry', () => {
  it.each([true, false])('lists the runtime while it runs only when asked: %s', async (registerRuntime) => {
    const run = startChatOneShot(options({ registerRuntime }));
    await missionSent();
    expect(listChatRuntimes()).toHaveLength(registerRuntime ? 1 : 0);
    emit(turnStarted, turnEnded('end_turn'));
    await run.result;
    expect(listChatRuntimes()).toHaveLength(0);
  });

  it('reports a registered run stopped by someone else as cancelled', async () => {
    const run = startChatOneShot(options({ registerRuntime: true }));
    await missionSent();
    emit(turnStarted);
    await getAgentRuntime('one-shot')!.stop();
    expect(await run.result).toMatchObject({ status: 'cancelled', exitCode: CANCELLED });
    expect(listChatRuntimes()).toHaveLength(0);
  });

  it('does not take over an agent that already has a chat runtime', async () => {
    const first = startChatOneShot(options({ registerRuntime: true }));
    await missionSent();
    const listed = getAgentRuntime('one-shot');
    expect(await runChatOneShot(options({ registerRuntime: true }))).toMatchObject({ status: 'failed', exitCode: 1 });
    expect(getAgentRuntime('one-shot')).toBe(listed);
    expect(driver.sessions).toHaveLength(1);
    first.cancel();
    await first.result;
  });
});

describe('bounded event capture', () => {
  it.each([0, 2])('keeps the latest %i events, with the same summary and usage', async (maxEvents) => {
    const run = startChatOneShot(options({ maxEvents }));
    await missionSent();
    emit(turnStarted, message('All done'), { type: 'turn_ended', data: { stopReason: 'end_turn', costUsd: 0.02 } });

    const result = await run.result;

    expect(result).toMatchObject({ summary: 'All done', usage: { costUsd: 0.02 }, eventsTruncated: true });
    expect(result.events).toHaveLength(maxEvents);
  });

  it('keeps everything by default', async () => {
    const run = startChatOneShot(options());
    await missionSent();
    emit(turnStarted, turnEnded('end_turn'));
    const result = await run.result;
    expect(result).not.toHaveProperty('eventsTruncated');
    expect(result.events.map((e) => e.type)).toContain('session_started');
  });
});
