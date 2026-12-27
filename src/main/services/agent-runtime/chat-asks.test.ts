import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatDriverSession, ChatEventDataMap, ChatEventDraft, ChatSessionState, PermissionLevel } from '../../../shared/chat';
import { PendingChatRequestError } from '../../../shared/chat';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import * as permissionQueue from '../annex-permission-queue';
import { ChatAsks, type ChatAskOptions } from './chat-asks';
import { TelemetryExportToolDisplay } from './telemetry-export-tool-display';

type Request = ChatEventDataMap['permission_request'];
type Question = ChatEventDataMap['question'];

const OPTIONS: Request['options'] = [
  { optionId: 'yes', label: 'Allow', kind: 'allow_once' },
  { optionId: 'no', label: 'Deny', kind: 'reject_once' },
];
const request = (requestId: string, extra: Partial<Request> = {}): Request => ({ requestId, title: `Run ${requestId}`, toolName: 'Bash', rawInput: { command: requestId }, options: OPTIONS, ...extra });
const question = (requestId: string): Question => ({ requestId, questions: [{ id: 'q1', prompt: 'Which one?', allowFreeText: true }] });

/** The approvals of one agent, with a session whose answers a test can hold or refuse. */
function setUp(opts: Partial<ChatAskOptions> = {}) {
  const sent: Array<[string, unknown]> = [];
  const session = {
    respondPermission: vi.fn(async (id: string, optionId: string) => { sent.push([id, optionId]); }),
    answerQuestion: vi.fn(async (id: string, answers: unknown) => { sent.push([id, answers]); }),
  } as unknown as ChatDriverSession & { respondPermission: ReturnType<typeof vi.fn>; answerQuestion: ReturnType<typeof vi.fn> };
  const run = { session: session as ChatDriverSession | undefined, state: 'running' as ChatSessionState, level: 'full_access' as PermissionLevel, events: [] as ChatEventDraft[], resumed: 0 };
  const asks = new ChatAsks({ provider: 'claude-code', cwd: '/repo', ...opts }, new TelemetryExportToolDisplay(), {
    agentId: 'agent-1',
    now: () => 1000,
    session: () => run.session,
    requireSession: () => {
      if (!run.session) throw new Error('not running');
      return run.session;
    },
    isSameLiveSession: (s): s is ChatDriverSession => !!s && s === run.session,
    liveLevel: () => run.level,
    state: () => run.state,
    setState: async (state) => { run.state = state; },
    emit: async (draft) => { run.events.push(draft); },
    resumeAfterWait: async () => { run.resumed++; },
  });
  return { asks, run, session, sent };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => permissionQueue.reset());
afterEach(() => permissionQueue.reset());

describe('ChatAsks', () => {
  it('writes one answer, drops the driver\'s own report of it, and refuses a second answer', async () => {
    const { asks, run, sent } = setUp();
    asks.recordPermission(request('a'), 'turn-1');
    run.state = 'waiting_permission';

    await asks.respondPermission('a', 'yes');

    expect(sent).toEqual([['a', 'yes']]);
    expect(run.events).toEqual([{ type: 'permission_resolved', turnId: 'turn-1', data: { requestId: 'a', optionId: 'yes', decision: 'allow', by: 'user' } }]);
    expect(run.resumed).toBe(1);
    const echo: ChatEventDraft = { type: 'permission_resolved', data: { requestId: 'a', decision: 'allow', by: 'user' } };
    expect(asks.isEchoedAnswer(echo)).toBe(true);
    // One answer has one echo: the same report again is news.
    expect(asks.isEchoedAnswer(echo)).toBe(false);
    await expect(asks.respondPermission('a', 'no')).rejects.toBeInstanceOf(PendingChatRequestError);
  });

  it('opens an approval again when the driver refuses the answer', async () => {
    const { asks, run, session } = setUp();
    asks.recordPermission(request('a'));
    session.respondPermission.mockRejectedValueOnce(new Error('pipe closed'));

    const answer = asks.respondPermission('a', 'yes');
    expect(asks.getPendingPermissionOptions('a')).toBeUndefined();
    await expect(answer).rejects.toThrow('pipe closed');

    expect(asks.getPendingPermissionOptions('a')).toEqual(OPTIONS);
    expect(asks.hasUnsettledPermissions()).toBe(true);
    // The refused answer leaves nothing to drop: the provider's own end of it goes through.
    expect(asks.isEchoedAnswer({ type: 'permission_resolved', data: { requestId: 'a', decision: 'cancelled', by: 'user' } })).toBe(false);
    expect(run.events).toEqual([]);
  });

  it('keeps what the provider decided when it closed the approval before refusing the answer', async () => {
    const { asks, run, session } = setUp();
    asks.recordPermission(request('a'), 'turn-1');
    const closed: ChatEventDraft = { type: 'permission_resolved', data: { requestId: 'a', decision: 'cancelled', by: 'user' } };
    session.respondPermission.mockImplementationOnce(async () => {
      expect(asks.isEchoedAnswer(closed)).toBe(true);
      throw new Error('already closed');
    });

    await expect(asks.respondPermission('a', 'yes')).rejects.toThrow('already closed');

    expect(run.events).toEqual([{ ...closed, turnId: 'turn-1' }]);
    expect(asks.pendingIds()).toEqual({ permissions: [], questions: [] });
  });

  it('writes nothing for an answer that lands after its session was replaced', async () => {
    const { asks, run, session } = setUp();
    asks.recordPermission(request('a'));
    session.respondPermission.mockImplementationOnce(async () => { run.session = {} as ChatDriverSession; });

    await asks.respondPermission('a', 'yes');

    expect(run.events).toEqual([]);
    expect(run.resumed).toBe(0);
    expect(asks.hasUnsettledPermissions()).toBe(false);
  });

  it('ends only the asks of the turn that ended', async () => {
    const { asks } = setUp();
    asks.recordPermission(request('mine'), 'turn-1');
    asks.recordPermission(request('other'), 'turn-2');
    asks.recordPermission(request('unknown'));
    await asks.offerQuestion(question('q-mine'), 'turn-1');
    await asks.offerQuestion(question('q-unknown'));

    asks.endTurn('turn-1');

    expect(asks.pendingIds()).toEqual({ permissions: ['other', 'unknown'], questions: ['q-unknown'] });
    expect(asks.pendingCards().questions.map((q) => q.requestId)).toEqual(['q-unknown']);
  });

  it('keeps a question its parent has away from the user until it is passed on', async () => {
    const parent = { agentId: 'parent', name: 'Parent' };
    const { asks, run } = setUp({ routeQuestion: async () => parent });
    const asked = question('q');
    await asks.offerQuestion(asked, 'turn-1');

    expect(asked.routedTo).toBe(parent);
    expect(asks.hasOpenQuestions()).toBe(true);
    expect(asks.hasUnroutedQuestions()).toBe(false);
    expect(asks.isQuestionForUser('q')).toBe(false);
    expect(asks.pendingCards().questions).toEqual([]);

    expect(await asks.escalateQuestion('q', 'No answer from Parent.')).toBe(true);

    expect(run.events.map((e) => e.type)).toEqual(['notice', 'question']);
    expect(run.events[1]).toMatchObject({ turnId: 'turn-1', data: { requestId: 'q' } });
    expect((run.events[1].data as Question).routedTo).toBeUndefined();
    expect(run.state).toBe('waiting_input');
    expect(asks.isQuestionForUser('q')).toBe(true);
    expect(await asks.escalateQuestion('q', 'Again.')).toBe(false);
  });

  it('takes an answer that arrives while the question is still being offered to the parent', async () => {
    let decide!: (route: null) => void;
    const { asks } = setUp({ routeQuestion: () => new Promise((resolve) => { decide = resolve; }) });
    const offered = asks.offerQuestion(question('q'));

    await asks.answerQuestion('q', { q1: 'this' });
    decide(null);
    await offered;

    expect(asks.hasPendingQuestion('q')).toBe(false);
    expect(asks.pendingCards().questions).toEqual([]);
  });

  it('keeps an expired session decision closed when a click races its withdrawal', async () => {
    const { asks, session } = setUp();
    await asks.offerQuestion({ ...question('q'), userOnly: true });
    session.answerQuestion.mockImplementationOnce(async () => {
      expect(asks.isEchoedAnswer({ type: 'question_resolved', data: { requestId: 'q', answers: {}, cancelled: true } })).toBe(false);
      asks.questionClosed('q');
      await asks.settleQuestionClosure('q', session);
      throw new Error('expired');
    });
    await expect(asks.answerQuestion('q', { decision: 'compact' })).rejects.toThrow('expired');
    expect(asks.hasPendingQuestion('q')).toBe(false);
    expect(asks.pendingCards().questions).toEqual([]);
  });

  it('opens a question again when its answer could not be sent', async () => {
    const { asks, session } = setUp();
    await asks.offerQuestion(question('q'));
    session.answerQuestion.mockRejectedValueOnce(new Error('pipe closed'));

    await expect(asks.answerQuestion('q', { q1: 'this' })).rejects.toThrow('pipe closed');
    expect(asks.hasPendingQuestion('q')).toBe(true);

    await asks.answerQuestion('q', { q1: 'this' });
    await expect(asks.answerQuestion('q', { q1: 'this' })).rejects.toBeInstanceOf(PendingChatRequestError);
  });

  it('answers from the shared queue, and leaves the approval to chat when the queue lets go of it', async () => {
    const { asks, run, sent } = setUp();
    for (const id of ['queued', 'expired']) {
      asks.recordPermission(request(id));
      asks.mirrorPermission(request(id));
    }
    const [queued, expired] = permissionQueue.listPending();

    permissionQueue.resolvePermission(queued.requestId, 'allow');
    permissionQueue.cancelPermission(expired.requestId, 'gone');
    await flush();

    expect(sent).toEqual([['queued', 'yes']]);
    expect(run.events).toEqual([{ type: 'permission_resolved', data: { requestId: 'queued', optionId: 'yes', decision: 'allow', by: 'annex' } }]);
    expect(asks.pendingIds().permissions).toEqual(['expired']);
    await asks.respondPermission('expired', 'no');
    expect(sent[1]).toEqual(['expired', 'no']);
  });

  it('withdraws every queued prompt when the session goes away', () => {
    const { asks } = setUp();
    asks.recordPermission(request('a'));
    asks.mirrorPermission(request('a'));
    expect(permissionQueue.listPending()).toHaveLength(1);

    asks.settleAll();

    expect(permissionQueue.listPending()).toEqual([]);
    expect(asks.listPendingPermissions()).toEqual([]);
  });

  describe('when nobody watches the agent', () => {
    const native = (id: string, extra: Partial<Request> = {}) => ({ type: 'permission_request' as const, data: request(id, { rawInput: { command: 'rm -rf build' }, reason: { summary: 'Dangerous command', type: 'safetyCheck', keptInFullAccess: true }, ...extra }) });
    const ask = async (asks: ChatAsks, id: string, extra?: Partial<Request>) => {
      const draft = native(id, extra);
      asks.recordPermission(draft.data);
      return asks.denyUnattended(draft, draft);
    };

    it('denies the CLI\'s own check, and leaves the same call to a person after three in a row', async () => {
      const { asks, sent } = setUp({ unattended: () => true });
      expect([await ask(asks, '1'), await ask(asks, '2'), await ask(asks, '3'), await ask(asks, '4')]).toEqual([true, true, true, false]);
      expect(sent).toEqual([['1', 'no'], ['2', 'no'], ['3', 'no']]);

      asks.resetDenials();
      expect(await ask(asks, '5')).toBe(true);
    });

    it('asks as usual below Full access, for a question to a person, and without a plain refusal', async () => {
      const { asks, run, sent } = setUp({ unattended: () => true });
      expect(await ask(asks, 'plan', { toolName: 'ExitPlanMode' })).toBe(false);
      expect(await ask(asks, 'no-refusal', { options: [OPTIONS[0]] })).toBe(false);
      run.level = 'ask';
      expect(await ask(asks, 'lower')).toBe(false);
      expect(sent).toEqual([]);
    });
  });
});
