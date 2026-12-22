import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent, ChatEventDraft, PermissionLevel, PermissionOption } from '../../../shared/chat';

// The real ChatAgentRuntime over the in-memory driver: only the CLI is fake.

vi.mock('./chat-transcript', () => ({
  appendChatEvent: vi.fn(async () => undefined),
  readChatTranscript: vi.fn(async (): Promise<ChatEvent[]> => []),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

import * as permissionQueue from '../annex-permission-queue';
import { removeAllChatEventListeners } from './chat-event-bus';
import { runChatOneShot, startChatOneShot, type ChatOneShotOptions } from './chat-one-shot';
import { FakeChatDriver } from './fake-chat-driver';

const CANCELLED = 143;
const LEVELS: PermissionLevel[] = ['plan', 'ask', 'auto_edit', 'auto', 'full_access'];

let driver: FakeChatDriver;

beforeEach(() => {
  removeAllChatEventListeners();
  permissionQueue.reset();
  driver = new FakeChatDriver();
});

afterEach(() => {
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
    const run = startChatOneShot(options({ allowedTools: ['Read'], disallowedTools: ['Write'] }));
    await missionSent();
    emit(turnStarted, turnEnded('end_turn'));
    await run.result;
    expect(driver.last.startOptions).toMatchObject({ allowedTools: ['Read'], disallowedTools: ['Write'] });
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
