import { PendingChatRequestError } from '../../../../shared/chat';
import * as path from 'path';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type { DurableAgentConfig } from '../../../../shared/types';
import type { ChatEventDataMap, ChatQuestion, RuntimeSendOptions } from '../../../../shared/chat';

// ── Mocks: no CLI or disk is touched ───────────────────────────────────────

const agents = new Map<string, DurableAgentConfig>();
vi.mock('../../agent-config-queries', () => import('../../agent-config'));
vi.mock('../../agent-config', () => ({
  getDurableConfig: vi.fn(async (_projectPath: string, id: string) => agents.get(id) ?? null),
}));

// The parent is read from its own project: parentProjectPath when set (#2513).
vi.mock('../../helper-index', () => ({
  findParent: vi.fn(async (helperPath: string, helper: DurableAgentConfig) => {
    const config = helper.parentAgentId ? agents.get(helper.parentAgentId) : undefined;
    return config ? { projectPath: helper.parentProjectPath || helperPath, config } : null;
  }),
}));

const access = vi.hoisted(() => ({ value: 'open' as 'open' | 'closed' }));
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => access.value }));

const mockGetPolicy = vi.fn();
vi.mock('../../orchestration-policy', () => ({
  getOrchestrationPolicy: (...args: unknown[]) => mockGetPolicy(...args),
}));

interface FakeRuntime {
  sent: string[];
  attempts: Array<{ text: string; options: RuntimeSendOptions }>;
  pending: Set<string>;
  answers: Array<{ requestId: string; answers: unknown }>;
  escalated: Array<{ requestId: string; notice: string }>;
  exitListeners: Set<() => void>;
  refuse?: boolean;
  running?: boolean;
  kind?: 'chat' | 'pty';
  sendError?: Error;
  afterSend?: () => void;
  racedAnswer?: boolean;
  /** Sources of the messages its running turn carries. */
  turnSources?: string[];
}
const runtimes = new Map<string, FakeRuntime>();
function fakeRuntime(id: string): FakeRuntime {
  const rt: FakeRuntime = { sent: [], attempts: [], pending: new Set(), answers: [], escalated: [], exitListeners: new Set() };
  runtimes.set(id, rt);
  return rt;
}
vi.mock('../../agent-runtime/registry', () => import('../../agent-runtime'));
vi.mock('../../agent-runtime', () => ({
  getAgentRuntime: (id: string) => {
    const rt = runtimes.get(id);
    if (!rt) return undefined;
    return {
      agentId: id,
      kind: rt.kind ?? 'pty',
      getState: () => 'idle',
      isRunning: () => rt.running !== false,
      sendMessage: async (text: string, options: RuntimeSendOptions) => {
        rt.attempts.push({ text, options });
        if (rt.refuse) throw new AgentStoppingError(id);
        if (rt.sendError) throw rt.sendError;
        rt.sent.push(text);
        rt.afterSend?.();
        return { delivery: 'prompt' };
      },
      hasPendingQuestion: (requestId: string) => rt.pending.has(requestId),
      getCurrentTurnSources: () => new Set(rt.turnSources ?? []),
      answerQuestion: async (requestId: string, answers: unknown) => {
        if (rt.racedAnswer) throw new PendingChatRequestError();
        rt.pending.delete(requestId);
        rt.answers.push({ requestId, answers });
      },
      escalateQuestion: async (requestId: string, notice: string) => {
        if (!rt.pending.has(requestId)) return false;
        rt.escalated.push({ requestId, notice });
        return true;
      },
      onExit: (listener: () => void) => {
        rt.exitListeners.add(listener);
        return () => { rt.exitListeners.delete(listener); };
      },
    };
  },
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));

// The Dispatcher: off unless a test turns it on (disp.id).
const disp = vi.hoisted(() => ({ id: null as string | null, chat: [] as unknown[], woken: [] as unknown[] }));
vi.mock('../../dispatcher/dispatcher-service', async (original) => ({
  ...await original<typeof import('../../dispatcher/dispatcher-service')>(),
  getDispatcherAgentId: () => disp.id,
  isDispatcherAgentId: (id: string | null | undefined) => !!id && id === disp.id,
  isDispatcherEnabled: () => !!disp.id,
  dispatcherDisplayName: () => 'Dispatcher',
}));
vi.mock('../dispatcher-gate', async (original) => ({
  ...await original<typeof import('../dispatcher-gate')>(),
  isDispatcherCoordinatorId: (id: string) => !!id && id === disp.id,
}));
vi.mock('../../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => !!disp.id,
}));
vi.mock('../../dispatcher/dispatcher-channel', () => ({
  deliverToChat: vi.fn(),
}));
vi.mock('./dispatcher-delivery', () => ({
  deliverToDispatcher: vi.fn(),
}));

import { AgentStoppingError } from '../../agent-runtime/agent-stopping';
import { SubmitUnconfirmedError } from '../../agent-runtime/submit-unconfirmed';
import { AgentWaitingError } from '../../agent-runtime/terminal-input-guard';
import { appLog } from '../../log-service';
import { deliverToChat } from '../../dispatcher/dispatcher-channel';
import { deliverToDispatcher } from './dispatcher-delivery';
import {
  formatHelperQuestion,
  parseHelperAnswers,
  registerHelperQuestionTools,
  rerouteHelperQuestionsOnTransfer,
  routeHelperQuestion,
  _resetHelperQuestionsForTesting,
} from './helper-question-tools';
import { deliverHelperUpdate, flushHelperUpdates, _resetHelperDeliveryForTesting } from './helper-delivery';
import * as os from 'os';
import * as fs from 'fs';
import {
  flushOwnerInbox, listPending, listRoutedQuestions, _reloadOwnerInboxForTesting, _setOwnerInboxDepsForTesting,
} from '../../helper-ownership/owner-inbox';
import { drainOwner, stopOwnerDelivery } from '../../helper-ownership/owner-delivery';
import { callTool, _resetForTesting, registerGlobalTool } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import { notifyToolGateChange, setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';

// ── Fixtures ───────────────────────────────────────────────────────────────

const PROJECT = path.join(path.sep, 'tmp', 'project');

const BRANCH: ChatQuestion = {
  id: 'Which branch?',
  prompt: 'Which branch?',
  header: 'Branch',
  options: [{ id: 'main', label: 'main', description: 'The default' }, { id: 'dev', label: 'dev' }],
  multiSelect: false,
  allowFreeText: true,
};
const AREAS: ChatQuestion = {
  id: 'areas',
  prompt: 'Which areas?',
  options: [{ id: 'ui', label: 'UI' }, { id: 'api', label: 'API' }],
  multiSelect: true,
  allowFreeText: false,
};

function addAgent(config: Partial<DurableAgentConfig> & { id: string }): void {
  agents.set(config.id, { name: config.id, color: 'indigo', createdAt: '2026-10-19T10:00:00.000Z', orchestrator: 'claude-code', ...config });
}

function run(id: string, orchestrate = false): FakeRuntime {
  agentRegistry.register(id, { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
  setOrchestrationEnabled(id, orchestrate);
  return fakeRuntime(id);
}

function question(requestId: string, questions: ChatQuestion[]): ChatEventDataMap['question'] {
  return { requestId, questions };
}

/** Route a question from `helper` and return the request id the parent was given. */
async function ask(helper: FakeRuntime, requestId: string, questions: ChatQuestion[], parent: FakeRuntime): Promise<string> {
  helper.pending.add(requestId);
  const route = await routeHelperQuestion('helper', question(requestId, questions));
  expect(route).toEqual({ agentId: 'orch', name: 'Orch' });
  const id = /requestId "(hq_[a-z0-9]+)"/.exec(parent.sent[parent.sent.length - 1] ?? '')?.[1];
  expect(id).toBeDefined();
  return id!;
}

let orch: FakeRuntime;
let helper: FakeRuntime;
let inboxDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  disp.id = null;
  disp.chat = [];
  disp.woken = [];
  vi.mocked(deliverToDispatcher).mockImplementation(async (req: unknown) => {
    disp.woken.push(req);
    return { delivered: true, woke: true };
  });
  vi.mocked(deliverToChat).mockImplementation(async (_caller: string, report: unknown) => {
    disp.chat.push(report);
    return { outcome: 'delivered' };
  });
  inboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-owner-inbox-'));
  _setOwnerInboxDepsForTesting({ file: () => path.join(inboxDir, 'inbox.json'), now: () => Date.now() });
  agents.clear();
  runtimes.clear();
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  _resetForTesting();
  _resetOrchestrationGateForTesting();
  _resetHelperQuestionsForTesting();
  _resetHelperDeliveryForTesting();
  registerHelperQuestionTools(registerGlobalTool);

  mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5 });
  addAgent({ id: 'orch', name: 'Orch' });
  addAgent({ id: 'helper', name: 'Fixer', parentAgentId: 'orch' });
  orch = run('orch', true);
  helper = run('helper');
});

afterEach(async () => {
  stopOwnerDelivery();
  await flushOwnerInbox();
  _setOwnerInboxDepsForTesting(null);
  fs.rmSync(inboxDir, { recursive: true, force: true });
});

// ── Routing ────────────────────────────────────────────────────────────────

describe('routeHelperQuestion', () => {
  it('preserves runtime options, the routing record, the sent log and the parent exit watch', async () => {
    const id = await ask(helper, 'q-options', [BRANCH], orch);
    expect(orch.attempts).toEqual([{
      text: formatHelperQuestion({ id: 'helper', name: 'Fixer' }, id, [BRANCH]),
      options: {
        source: 'mcp', taskId: `helper_question_${id}`,
        routed: [{ sender: { agentId: 'helper', name: 'Fixer' }, text: [
          '1. Branch. Which branch?', '   Options: "main" (The default); "dev"', '   Pick one. Your own text is fine too.',
        ].join('\n') }],
      },
    }]);
    expect(orch.exitListeners.size).toBe(1);
    expect(listPending()).toEqual([]);
    expect(listRoutedQuestions()).toEqual([expect.objectContaining({
      id, helperId: 'helper', helperName: 'Fixer', ownerId: 'orch', requestId: 'q-options', questions: [BRANCH],
    })]);
    expect(appLog).toHaveBeenCalledWith('core:mcp', 'info', 'Helper question sent to its owner', {
      meta: { helperId: 'helper', ownerId: 'orch', questionId: id, questions: 1, outcome: 'sent' },
    });
  });

  it.each([false, true])('delegates to deliverToOwner for the Dispatcher (running=%s)', async (running) => {
    disp.id = 'disp';
    addAgent({ id: 'helper', name: 'Fixer', parentAgentId: 'disp' });
    const dispatcher = running ? run('disp', true) : undefined;
    // An idle chat Dispatcher takes owner-delivery's helper update immediately.
    if (dispatcher) dispatcher.kind = 'chat';
    helper.pending.add('q-dispatcher');
    expect(await routeHelperQuestion('helper', question('q-dispatcher', [BRANCH]))).toEqual({ agentId: 'disp', name: 'Dispatcher' });
    const record = listRoutedQuestions()[0];
    expect(record).toMatchObject({ helperId: 'helper', ownerId: 'disp', requestId: 'q-dispatcher' });
    const text = formatHelperQuestion({ id: 'helper', name: 'Fixer' }, record.id, [BRANCH]);
    expect(deliverToDispatcher).toHaveBeenCalledTimes(running ? 0 : 1);
    expect(disp.woken).toHaveLength(running ? 0 : 1);
    if (dispatcher) {
      expect(dispatcher.attempts).toEqual([{ text, options: expect.objectContaining({ source: 'mcp', taskId: expect.stringMatching(/^helper_/) }) }]);
      expect(dispatcher.attempts[0].options.taskId).not.toBe(`helper_question_${record.id}`);
    } else {
      expect(disp.woken[0]).toMatchObject({ text });
    }
    expect(dispatcher?.exitListeners.size ?? 0).toBe(0);
    expect(appLog).toHaveBeenCalledWith('core:mcp', 'info', 'Helper question sent to its owner', {
      meta: { helperId: 'helper', ownerId: 'disp', questionId: record.id, questions: 1, outcome: 'sent' },
    });
  });

  it('keeps a refused Dispatcher delivery queued through the owner delivery path', async () => {
    disp.id = 'disp';
    addAgent({ id: 'helper', name: 'Fixer', parentAgentId: 'disp' });
    vi.mocked(deliverToDispatcher).mockResolvedValueOnce({ delivered: false, text: 'Dispatcher unavailable' });
    helper.pending.add('q-dispatcher');
    expect(await routeHelperQuestion('helper', question('q-dispatcher', [BRANCH]))).toEqual({ agentId: 'disp', name: 'Dispatcher' });
    expect(deliverToDispatcher).toHaveBeenCalledTimes(1);
    expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'disp', kind: 'question', helperId: 'helper' })]);
    expect(appLog).toHaveBeenCalledWith('core:mcp', 'info', 'Helper question sent to its owner', {
      meta: { helperId: 'helper', ownerId: 'disp', questionId: listRoutedQuestions()[0].id, questions: 1, outcome: 'queued' },
    });
    expect(orch.attempts).toEqual([]);
  });

  it('holds a registered sleeping parent in the owner inbox without sending or watching it', async () => {
    orch.running = false;
    helper.pending.add('q-asleep');
    expect(await routeHelperQuestion('helper', question('q-asleep', [BRANCH]))).toEqual({ agentId: 'orch', name: 'Orch' });
    const record = listRoutedQuestions()[0];
    expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', questionId: record.id, kind: 'question' })]);
    expect(orch.attempts).toEqual([]);
    expect(orch.exitListeners.size).toBe(0);
    expect(appLog).toHaveBeenCalledWith('core:mcp', 'info', 'Helper question sent to its owner', {
      meta: { helperId: 'helper', ownerId: 'orch', questionId: record.id, questions: 1, outcome: 'queued' },
    });
  });

  it('reports other runtime failures and leaves the question with the person without retrying', async () => {
    orch.sendError = new Error('send failed');
    helper.pending.add('q-failed');
    expect(await routeHelperQuestion('helper', question('q-failed', [BRANCH]))).toBeNull();
    expect(orch.attempts).toHaveLength(1);
    expect(orch.sent).toEqual([]);
    expect(orch.exitListeners.size).toBe(0);
    expect(appLog).toHaveBeenCalledWith('core:mcp', 'warn', 'Could not send a helper question to its owner', {
      meta: { helperId: 'helper', error: 'send failed' },
    });
  });

  it('sends a helper\'s question to its owner, not the user', async () => {
    const id = await ask(helper, 'q1', [BRANCH], orch);
    const text = orch.sent[0];
    expect(text).toContain('[QUESTION FROM HELPER:Fixer (helper)]');
    expect(text).toContain(`answer_helper_question, requestId "${id}"`);
    expect(text).toContain('escalate: true');
    expect(text).toContain('1. Branch. Which branch?');
    expect(text).toContain('Options: "main" (The default); "dev"');
  });

  it.each([
    ['ask-before-start', true], ['ask-everything', true], ['hands-off', false],
  ] as const)('sends it to the owner whatever its control level (%s, orchestrate %s)', async (control, orchestrate) => {
    mockGetPolicy.mockResolvedValue({ orchestrate, access: 'same', control, maxHelpers: 5 });
    await ask(helper, 'q1', [BRANCH], orch);
    expect(orch.sent).toHaveLength(1);
  });

  it('leaves an agent without a parent asking the user', async () => {
    addAgent({ id: 'plain' });
    run('plain');
    expect(await routeHelperQuestion('plain', question('q1', [BRANCH]))).toBeNull();
    expect(orch.sent).toEqual([]);
  });

  it('sends it to the owner\'s own owner when the owner was disposed, and to the Dispatcher at the top', async () => {
    addAgent({ id: 'lead', name: 'Lead' });
    const lead = run('lead', true);
    addAgent({ id: 'orch', name: 'Orch', parentAgentId: 'lead', disposedAt: '2026-10-19T11:00:00.000Z' });
    helper.pending.add('q1');
    expect(await routeHelperQuestion('helper', question('q1', [BRANCH]))).toEqual({ agentId: 'lead', name: 'Lead' });
    expect(lead.sent[0]).toContain('[QUESTION FROM HELPER:Fixer (helper)]');
    expect(orch.sent).toEqual([]);

    // No owner left: the Dispatcher takes it, woken if it sleeps.
    addAgent({ id: 'lead', name: 'Lead', disposedAt: '2026-10-19T11:00:00.000Z' });
    disp.id = 'disp';
    helper.pending.add('q2');
    expect(await routeHelperQuestion('helper', question('q2', [BRANCH]))).toEqual({ agentId: 'disp', name: 'Dispatcher' });
    expect(disp.woken).toHaveLength(1);
    expect((disp.woken[0] as { text: string }).text).toContain('[QUESTION FROM HELPER:Fixer (helper)]');
  });

  it('leaves it with the person in the helper\'s chat only when nobody can take it (owner gone, Dispatcher off)', async () => {
    addAgent({ id: 'orch', name: 'Orch', disposedAt: '2026-10-19T11:00:00.000Z' });
    expect(await routeHelperQuestion('helper', question('q1', [BRANCH]))).toBeNull();
  });

  it('sends the question to an owner in another project', async () => {
    const orchProject = path.join(path.sep, 'tmp', 'orchestrator-project');
    addAgent({ id: 'helper', name: 'Fixer', parentAgentId: 'orch', parentProjectPath: orchProject });
    await ask(helper, 'q1', [BRANCH], orch);
    expect(orch.sent[0]).toContain('[QUESTION FROM HELPER:Fixer (helper)]');
  });

  it('keeps the question for a sleeping owner and delivers it when the owner wakes, never to the person', async () => {
    runtimes.delete('orch');
    helper.pending.add('q1');
    expect(await routeHelperQuestion('helper', question('q1', [BRANCH]))).toEqual({ agentId: 'orch', name: 'Orch' });
    expect(helper.escalated).toEqual([]);
    expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', kind: 'question', helperId: 'helper' })]);

    const woken = fakeRuntime('orch');
    await drainOwner('orch');
    await flushHelperUpdates('orch');
    expect(woken.sent).toHaveLength(1);
    expect(woken.sent[0]).toContain('This was kept until you could take it, about your helpers:');
    const id = /requestId "(hq_[a-z0-9]+)"/.exec(woken.sent[0])?.[1];
    expect(listPending()).toEqual([]);
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'dev' });
    expect(result.isError).toBeFalsy();
    expect(helper.answers).toEqual([{ requestId: 'q1', answers: { 'Which branch?': 'dev' } }]);
  });

  it('keeps a sleeping owner\'s question across a restart', async () => {
    runtimes.delete('orch');
    helper.pending.add('q1');
    await routeHelperQuestion('helper', question('q1', [BRANCH]));
    await flushOwnerInbox();
    // A restart: memory is gone, the file is read again.
    _reloadOwnerInboxForTesting();
    expect(listRoutedQuestions()).toEqual([expect.objectContaining({ helperId: 'helper', ownerId: 'orch', requestId: 'q1' })]);
    expect(listPending()).toHaveLength(1);
    const woken = fakeRuntime('orch');
    await drainOwner('orch');
    await flushHelperUpdates('orch');
    const id = /requestId "(hq_[a-z0-9]+)"/.exec(woken.sent[0] ?? '')?.[1];
    expect(id).toBeDefined();
    expect((await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'main' })).isError).toBeFalsy();
  });

  it('passes it up when the owner is shutting down', async () => {
    addAgent({ id: 'lead', name: 'Lead' });
    const lead = run('lead', true);
    addAgent({ id: 'orch', name: 'Orch', parentAgentId: 'lead' });
    orch.refuse = true;
    helper.pending.add('q1');
    expect(await routeHelperQuestion('helper', question('q1', [BRANCH]))).toEqual({ agentId: 'lead', name: 'Lead' });
    expect(lead.sent).toHaveLength(1);
    expect(orch.attempts).toHaveLength(1);
    expect(orch.sent).toEqual([]);
    expect(orch.exitListeners.size).toBe(0);
    expect(lead.attempts).toHaveLength(1);
    expect(lead.exitListeners.size).toBe(1);
    expect(listRoutedQuestions()).toEqual([expect.objectContaining({ ownerId: 'lead', requestId: 'q1' })]);
    expect(listPending()).toEqual([]);
  });
});

describe('a question that waited for a sleeping owner', () => {
  /** Route q1 while orch sleeps, optionally restart, then wake orch (orchestration on or off). */
  async function queueThenWake(opts: { restart?: boolean; orchestrate: boolean }): Promise<FakeRuntime> {
    runtimes.delete('orch');
    helper.pending.add('q1');
    expect(await routeHelperQuestion('helper', question('q1', [BRANCH]))).toEqual({ agentId: 'orch', name: 'Orch' });
    if (opts.restart) {
      await flushOwnerInbox();
      _reloadOwnerInboxForTesting();
      expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', kind: 'question' })]);
    }
    setOrchestrationEnabled('orch', opts.orchestrate);
    const woken = fakeRuntime('orch');
    await drainOwner('orch');
    await flushHelperUpdates('orch');
    return woken;
  }

  function withLead(): FakeRuntime {
    addAgent({ id: 'lead', name: 'Lead' });
    addAgent({ id: 'orch', name: 'Orch', parentAgentId: 'lead' });
    return run('lead', true);
  }

  for (const restart of [false, true]) {
    const when = restart ? ' (after a restart)' : '';

    it(`goes to the owner above when the owner wakes unable to answer${when}`, async () => {
      const lead = withLead();
      const woken = await queueThenWake({ restart, orchestrate: false });
      // The woken owner gets nothing it couldn't answer; the queue no longer holds it for orch.
      expect(woken.sent).toEqual([]);
      expect(listPending().filter((i) => i.ownerId === 'orch')).toEqual([]);
      await flushHelperUpdates('lead');
      const id = /requestId "(hq_[a-z0-9]+)"/.exec(lead.sent[lead.sent.length - 1] ?? '')?.[1];
      expect(id).toBeDefined();
      expect(listRoutedQuestions()).toEqual([expect.objectContaining({ id, ownerId: 'lead' })]);
      expect((await callTool('lead', 'answer_helper_question', { requestId: id, answer: 'dev' })).isError).toBeFalsy();
      expect(helper.answers).toEqual([{ requestId: 'q1', answers: { 'Which branch?': 'dev' } }]);
      expect(helper.escalated).toEqual([]);
    });

    it(`goes to the person when the owner wakes unable to answer and nobody is above it${when}`, async () => {
      const woken = await queueThenWake({ restart, orchestrate: false });
      expect(woken.sent).toEqual([]);
      expect(listPending()).toEqual([]);
      expect(listRoutedQuestions()).toEqual([]);
      expect(helper.escalated).toEqual([expect.objectContaining({ requestId: 'q1' })]);
    });

    it(`goes up when the owner that got it on waking stops before answering${when}`, async () => {
      const lead = withLead();
      const woken = await queueThenWake({ restart, orchestrate: true });
      expect(woken.sent).toHaveLength(1);
      expect(listPending()).toEqual([]);
      // Watched as a question sent at once is.
      expect(woken.exitListeners.size).toBe(1);
      for (const listener of [...woken.exitListeners]) listener();
      await vi.waitFor(() => expect(listRoutedQuestions()).toEqual([expect.objectContaining({ ownerId: 'lead' })]));
      await flushHelperUpdates('lead');
      const id = /requestId "(hq_[a-z0-9]+)"/.exec(lead.sent[lead.sent.length - 1] ?? '')?.[1];
      expect((await callTool('lead', 'answer_helper_question', { requestId: id, answer: 'main' })).isError).toBeFalsy();
      expect(helper.escalated).toEqual([]);
    });
  }

  it('skips an owner above that is stopping for the next one, and never orphans the question', async () => {
    addAgent({ id: 'top', name: 'Top' });
    const top = run('top', true);
    addAgent({ id: 'lead', name: 'Lead', parentAgentId: 'top' });
    const lead = run('lead', true);
    addAgent({ id: 'orch', name: 'Orch', parentAgentId: 'lead' });
    lead.refuse = true; // Still running, but sendMessage throws AgentStoppingError.
    const woken = await queueThenWake({ orchestrate: false });
    await flushHelperUpdates('top');
    expect(woken.sent).toEqual([]);
    expect(lead.sent).toEqual([]);
    expect(listPending()).toEqual([]);
    expect(listRoutedQuestions()).toEqual([expect.objectContaining({ ownerId: 'top' })]);
    const id = /requestId "(hq_[a-z0-9]+)"/.exec(top.sent[top.sent.length - 1] ?? '')?.[1];
    expect((await callTool('top', 'answer_helper_question', { requestId: id, answer: 'main' })).isError).toBeFalsy();
    expect(helper.answers).toEqual([{ requestId: 'q1', answers: { 'Which branch?': 'main' } }]);
    expect(helper.escalated).toEqual([]);
  });

  it('gives it to the person when every owner above is stopping', async () => {
    const lead = withLead();
    lead.refuse = true;
    const woken = await queueThenWake({ orchestrate: false });
    expect(woken.sent).toEqual([]);
    expect(listPending()).toEqual([]);
    expect(listRoutedQuestions()).toEqual([]);
    expect(helper.escalated).toEqual([expect.objectContaining({ requestId: 'q1' })]);
  });

  it('still delivers taps and reports to an owner that wakes unable to answer questions', async () => {
    runtimes.delete('orch');
    const { deliverToOwner } = await import('../../helper-ownership/owner-delivery');
    expect(await deliverToOwner('orch', { kind: 'tap', text: 'tap!', helperId: 'helper' })).toBe('queued');
    setOrchestrationEnabled('orch', false);
    const woken = fakeRuntime('orch');
    await drainOwner('orch');
    await flushHelperUpdates('orch');
    expect(woken.sent).toHaveLength(1);
    expect(woken.sent[0]).toContain('tap!');
    expect(listPending()).toEqual([]);
  });
});

describe('an owner the call gate keeps closed', () => {
  afterEach(() => { access.value = 'open'; });

  it('never gets the question: it couldn\'t call answer_helper_question, so the owner above it does', async () => {
    addAgent({ id: 'top', name: 'Top' });
    addAgent({ id: 'lead', parentAgentId: 'top' });
    addAgent({ id: 'worker', parentAgentId: 'lead' });
    const parent = run('lead', true);
    run('worker');
    access.value = 'closed';
    // Its owner above is asleep: the question waits for it, never for the person.
    expect(await routeHelperQuestion('worker', question('q1', [BRANCH]))).toEqual({ agentId: 'top', name: 'Top' });
    expect(parent.sent).toEqual([]);
    expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'top', kind: 'question' })]);
  });

  it('passes an open question up when the owner loses its Clubhouse tools, so the helper isn\'t left waiting', async () => {
    addAgent({ id: 'top', name: 'Top' });
    addAgent({ id: 'lead', parentAgentId: 'top' });
    addAgent({ id: 'worker', parentAgentId: 'lead' });
    run('lead', true);
    const top = run('top', true);
    const helper = run('worker');
    helper.pending.add('q1');
    registerHelperQuestionTools(registerGlobalTool);
    expect(await routeHelperQuestion('worker', question('q1', [BRANCH]))).toEqual({ agentId: 'lead', name: 'lead' });

    // A gate change that leaves it open passes nothing on.
    notifyToolGateChange('lead');
    expect(top.sent).toEqual([]);

    access.value = 'closed';
    notifyToolGateChange('lead');
    access.value = 'open';
    await vi.waitFor(() => expect(top.sent).toHaveLength(1));
    expect(top.sent[0]).toContain('[QUESTION FROM HELPER:worker (worker)]');
    expect(helper.escalated).toEqual([]);
    expect(listRoutedQuestions()).toEqual([expect.objectContaining({ ownerId: 'top' })]);
  });

  it('gives it to the person only when nobody above can take it', async () => {
    addAgent({ id: 'lead' });
    addAgent({ id: 'worker', parentAgentId: 'lead' });
    run('lead', true);
    const helper = run('worker');
    helper.pending.add('q1');
    registerHelperQuestionTools(registerGlobalTool);
    await routeHelperQuestion('worker', question('q1', [BRANCH]));
    access.value = 'closed';
    notifyToolGateChange('lead');
    await vi.waitFor(() => expect(helper.escalated).toHaveLength(1));
    expect(helper.escalated[0].notice).toContain('nobody else can take it');
  });
});

describe('answer_helper_question', () => {
  it.each(['answer', 'escalate'] as const)('refuses a saved question from a previous run when asked to %s', async (action) => {
    const id = await ask(helper, 'acp-question-old-run-1', [BRANCH], orch);
    helper.pending.clear();
    helper.pending.add('acp-question-new-run-1');
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, ...(action === 'answer' ? { answer: 'main' } : { escalate: true }) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no longer open');
    expect(helper.pending.has('acp-question-new-run-1')).toBe(true);
    expect(helper.answers).toEqual([]);
    expect(helper.escalated).toEqual([]);
  });

  it.each(['perm-1', 'acp-question-2', '7'].flatMap((oldId) => ['answer', 'escalate'].map((action) => [oldId, action])))('refuses the saved old id %s after loading the inbox again (%s)', async (oldId, action) => {
    const id = await ask(helper, oldId, [BRANCH], orch);
    await flushOwnerInbox();
    _reloadOwnerInboxForTesting();
    helper = fakeRuntime('helper');
    helper.pending.add('acp-question-12345678-1234-4123-8123-123456789abc-1');
    expect(listRoutedQuestions().some((entry) => entry.id === id && entry.requestId === oldId)).toBe(true);
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, ...(action === 'answer' ? { answer: 'main' } : { escalate: true }) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no longer open');
    expect(helper.pending.size).toBe(1);
    expect(helper.answers).toEqual([]);
    expect(helper.escalated).toEqual([]);
  });

  it.each(['stops', 'wakes'] as const)('refuses an old saved question when its owner %s', async (transition) => {
    if (transition === 'wakes') runtimes.delete('orch');
    helper.pending.add('7');
    await routeHelperQuestion('helper', question('7', [BRANCH]));
    const id = listRoutedQuestions()[0].id;
    await flushOwnerInbox();
    _reloadOwnerInboxForTesting();
    helper.pending.clear();
    helper.pending.add('acp-question-new-run-1');
    if (transition === 'stops') {
      for (const listener of [...orch.exitListeners]) listener();
      await vi.waitFor(() => expect(listRoutedQuestions()).toEqual([]));
    } else {
      const woken = fakeRuntime('orch');
      await drainOwner('orch');
      await flushHelperUpdates('orch');
      expect(woken.sent).toEqual([]);
    }
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'main' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/No open helper question|no longer open/);
    expect(helper.pending.has('acp-question-new-run-1')).toBe(true);
    expect(helper.answers).toEqual([]);
    expect(helper.escalated).toEqual([]);
  });

  it('reports a human answer race in friendly words and removes the routed question', async () => {
    const id = await ask(helper, 'q-race', [BRANCH], orch);
    helper.racedAnswer = true;
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'DEV' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('already answered or has ended');
    expect(helper.answers).toEqual([]);
    helper.racedAnswer = false;
    expect((await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'DEV' })).isError).toBe(true);
  });

  it('answers the helper, matching option labels', async () => {
    const id = await ask(helper, 'q1', [BRANCH], orch);
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'DEV' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('Answered. Fixer carries on.');
    expect(helper.answers).toEqual([{ requestId: 'q1', answers: { 'Which branch?': 'dev' } }]);

    // The question is gone once answered.
    const again = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'main' });
    expect(again.isError).toBe(true);
  });

  // 'system' is how a remote service's activity reaches an agent.
  it.each([[['voice']], [['system']], [['voice', 'system']]])('won\'t answer in a turn only %j started, but still passes the question on', async (sources) => {
    const id = await ask(helper, 'q1', [BRANCH], orch);
    orch.turnSources = sources;
    const refused = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'main' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('escalate: true');
    expect(helper.answers).toEqual([]);
    const passed = await callTool('orch', 'answer_helper_question', { requestId: id, escalate: true });
    expect(passed.isError).toBeFalsy();
    expect(helper.escalated).toHaveLength(1);
  });

  it.each([[['voice', 'user']], [['system', 'user']], [['mcp']], [[]]])('answers when the turn carries %j', async (sources) => {
    const id = await ask(helper, 'q1', [BRANCH], orch);
    orch.turnSources = sources;
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'main' });
    expect(result.isError).toBeFalsy();
    expect(helper.answers).toHaveLength(1);
  });

  it('takes several answers keyed by question number', async () => {
    const id = await ask(helper, 'q1', [BRANCH, AREAS], orch);
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, answers: { 1: 'release/2', 2: ['ui', 'Api'] } });
    expect(result.isError).toBeFalsy();
    expect(helper.answers[0].answers).toEqual({ 'Which branch?': 'release/2', areas: ['ui', 'api'] });
  });

  it('escalates to the person through the Dispatcher\'s chat when asked, not as a Needs you row', async () => {
    disp.id = 'disp';
    const id = await ask(helper, 'q1', [BRANCH], orch);
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, escalate: true });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('through the Dispatcher\'s chat');
    expect(helper.escalated).toEqual([{ requestId: 'q1', notice: 'Orch passed this question to you.' }]);
    expect(helper.answers).toEqual([]);
    expect(disp.chat).toEqual([expect.objectContaining({ kind: 'needs_user', from: 'Fixer' })]);
    expect((disp.chat[0] as { message: string }).message).toContain('Answer it in Fixer\'s chat.');
  });

  it('escalates into the helper\'s chat, and says to tell the person, while the Dispatcher is off', async () => {
    const id = await ask(helper, 'q1', [BRANCH], orch);
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, escalate: true });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('notify_user');
    expect(helper.escalated).toHaveLength(1);
    expect(disp.chat).toEqual([]);
  });

  it('passes open questions up when the owner stops before answering', async () => {
    addAgent({ id: 'lead', name: 'Lead' });
    const lead = run('lead', true);
    addAgent({ id: 'orch', name: 'Orch', parentAgentId: 'lead' });
    const id = await ask(helper, 'q1', [BRANCH], orch);
    await ask(helper, 'q2', [BRANCH], orch);
    expect(orch.exitListeners.size).toBe(1);
    for (const listener of [...orch.exitListeners]) listener();
    await vi.waitFor(() => expect(lead.sent).toHaveLength(2));
    expect(helper.escalated).toEqual([]);
    expect(orch.exitListeners.size).toBe(0);
    // The stopped owner's id no longer answers; the owner above has it now.
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'main' });
    expect(result.isError).toBe(true);
    expect((await callTool('lead', 'answer_helper_question', { requestId: id, answer: 'main' })).isError).toBeFalsy();
  });

  it.each([
    ['waits for an answer', new AgentWaitingError('lead'), undefined],
    ['did not confirm it', new SubmitUnconfirmedError('lead'), 1],
  ] as const)('keeps a question passed up to an owner that %s, for that owner', async (_name, error, unconfirmed) => {
    addAgent({ id: 'lead', name: 'Lead' });
    const lead = run('lead', true);
    addAgent({ id: 'orch', name: 'Orch', parentAgentId: 'lead' });
    const id = await ask(helper, 'q1', [BRANCH], orch);
    lead.sendError = error;
    for (const listener of [...orch.exitListeners]) listener();
    await vi.waitFor(() => expect(listPending()).toHaveLength(1));
    expect(listPending()[0]).toMatchObject({ ownerId: 'lead', kind: 'question', questionId: id });
    expect(listPending()[0].unconfirmed).toBe(unconfirmed);
    expect(helper.escalated).toEqual([]);

    lead.sendError = undefined;
    await drainOwner('lead');
    await flushHelperUpdates('lead');
    expect(lead.sent.join('\n')).toContain(id);
    expect((await callTool('lead', 'answer_helper_question', { requestId: id, answer: 'main' })).isError).toBeFalsy();
  });

  it('marks a transferred question as a possible repeat when the new owner may have it', async () => {
    addAgent({ id: 'lead', name: 'Lead' });
    const lead = run('lead', true);
    await ask(helper, 'q1', [BRANCH], orch);
    lead.sendError = new SubmitUnconfirmedError('lead');
    expect(await rerouteHelperQuestionsOnTransfer('helper', 'orch', { ownerId: 'lead', ownerName: 'Lead' })).toBe(1);
    expect(lead.attempts).toHaveLength(1);
    expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'lead', kind: 'question', unconfirmed: 1 })]);
  });

  it('gives open questions to the person when the owner stops and nobody can take them', async () => {
    await ask(helper, 'q1', [BRANCH], orch);
    for (const listener of [...orch.exitListeners]) listener();
    await vi.waitFor(() => expect(helper.escalated).toHaveLength(1));
    expect(helper.escalated[0].notice).toContain('stopped before answering');
  });

  it('refuses another orchestrator\'s question', async () => {
    const id = await ask(helper, 'q1', [BRANCH], orch);
    addAgent({ id: 'other', name: 'Other' });
    run('other', true);
    const result = await callTool('other', 'answer_helper_question', { requestId: id, answer: 'main' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('No open helper question');
    expect(helper.answers).toEqual([]);
  });

  it('says so when the user answered first', async () => {
    const id = await ask(helper, 'q1', [BRANCH], orch);
    helper.pending.delete('q1');
    const result = await callTool('orch', 'answer_helper_question', { requestId: id, answer: 'main' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no longer open');
  });

  it('is only for agents with orchestration on', async () => {
    setOrchestrationEnabled('orch', false);
    const result = await callTool('orch', 'answer_helper_question', { requestId: 'hq_x', answer: 'main' });
    expect(result.isError).toBe(true);
  });
});

describe('parseHelperAnswers', () => {
  it('refuses an answer that is not an option when free text is off', () => {
    expect(() => parseHelperAnswers([AREAS], { answer: 'docs' })).toThrow('"docs" is not an option for question 1. Pick one of: "UI", "API".');
  });

  it('refuses several answers to a pick-one question', () => {
    expect(() => parseHelperAnswers([BRANCH], { answer: ['main', 'dev'] })).toThrow('Question 1 takes one answer.');
  });

  it('needs answers keyed by number when there are several questions, and every one answered', () => {
    expect(() => parseHelperAnswers([BRANCH, AREAS], { answer: 'main' })).toThrow('There are 2 questions');
    expect(() => parseHelperAnswers([BRANCH, AREAS], { answers: { 1: 'main' } })).toThrow('Missing an answer for question 2.');
    expect(() => parseHelperAnswers([BRANCH], { answers: { 3: 'main' } })).toThrow('Unknown question "3"');
    expect(() => parseHelperAnswers([BRANCH], {})).toThrow('Give answer');
  });

  it('accepts a question\'s header or id as the key', () => {
    expect(parseHelperAnswers([BRANCH, AREAS], { answers: { branch: 'main', areas: 'UI' } })).toEqual({ 'Which branch?': 'main', areas: ['ui'] });
  });
});

describe('formatHelperQuestion', () => {
  it('lists every question with its options and how to answer', () => {
    expect(formatHelperQuestion({ id: 'h', name: 'H' }, 'hq_1', [BRANCH, AREAS])).toBe([
      '[QUESTION FROM HELPER:H (h)] H is waiting for your answer. Answer with answer_helper_question, requestId "hq_1". ' +
        'If the user should decide, call it with escalate: true instead.',
      '1. Branch. Which branch?',
      '   Options: "main" (The default); "dev"',
      '   Pick one. Your own text is fine too.',
      '2. Which areas?',
      '   Options: "UI"; "API"',
      '   Pick one or more.',
    ].join('\n'));
  });
});

describe('routeHelperQuestion with batched helper updates (#2414)', () => {
  it.each(['ordinary', 'stopping'] as const)('preserves question custody when the owner has a %s failure during the update flush', async (kind) => {
    addAgent({ id: 'lead', name: 'Lead' });
    const lead = run('lead', true);
    addAgent({ id: 'orch', name: 'Orch', parentAgentId: 'lead' });
    const error = kind === 'stopping' ? new AgentStoppingError('orch') : new Error('session disappeared during flush');
    // The update is accepted, then the pinned owner's session changes before
    // flushHelperUpdates returns. The question's own send must decide custody.
    orch.afterSend = () => { orch.running = false; orch.sendError = error; };
    const updateText = '[FROM HELPER:Fixer (helper)] halfway';
    const update = deliverHelperUpdate('orch', updateText);
    expect(orch.sent).toEqual([]);
    helper.pending.add('q-flush-race');
    const route = await routeHelperQuestion('helper', question('q-flush-race', [BRANCH]));
    await expect(update).resolves.toBe('delivered');
    expect(orch.sent).toEqual([updateText]);
    expect(orch.attempts).toHaveLength(2);
    expect(orch.attempts[1].text).toMatch(/^\[QUESTION FROM HELPER:Fixer \(helper\)\]/);
    const originalId = orch.attempts[1].options.taskId!.slice('helper_question_'.length);
    expect(orch.exitListeners.size).toBe(0);
    expect(listPending()).toEqual([]);
    expect(helper.escalated).toEqual([]);
    if (kind === 'stopping') {
      expect(route).toEqual({ agentId: 'lead', name: 'Lead' });
      expect(lead.sent).toHaveLength(1);
      expect(lead.attempts).toHaveLength(1);
      expect(lead.exitListeners.size).toBe(1);
      expect(listRoutedQuestions()).toEqual([expect.objectContaining({ ownerId: 'lead', requestId: 'q-flush-race' })]);
      expect(listRoutedQuestions().some((record) => record.id === originalId)).toBe(false);
      expect(appLog).not.toHaveBeenCalledWith('core:mcp', 'warn', 'Could not send a helper question to its owner', expect.anything());
    } else {
      expect(route).toBeNull();
      expect(lead.attempts).toEqual([]);
      expect(lead.exitListeners.size).toBe(0);
      expect(listRoutedQuestions()).toEqual([expect.objectContaining({ id: originalId, ownerId: 'orch', requestId: 'q-flush-race' })]);
      expect(appLog).toHaveBeenCalledWith('core:mcp', 'warn', 'Could not send a helper question to its owner', {
        meta: { helperId: 'helper', error: error.message },
      });
    }
  });

  it('sends the question at once, after the updates still in the delivery window', async () => {
    // The fake runtime isn't a chat runtime, so updates wait out the window, as for a terminal.
    const update = deliverHelperUpdate('orch', '[FROM HELPER:Fixer (helper)] halfway');
    expect(orch.sent).toEqual([]);
    await ask(helper, 'q-batch', [BRANCH], orch);
    await expect(update).resolves.toBe('delivered');
    expect(orch.sent).toHaveLength(2);
    expect(orch.sent[0]).toBe('[FROM HELPER:Fixer (helper)] halfway');
    expect(orch.sent[1]).toMatch(/^\[QUESTION FROM HELPER:Fixer \(helper\)\]/);
    expect(orch.attempts).toHaveLength(2);
    expect(orch.attempts[0].options.taskId).toMatch(/^helper_/);
    expect(orch.attempts[1].options.taskId).toBe(`helper_question_${listRoutedQuestions()[0].id}`);
    expect(orch.exitListeners.size).toBe(1);
  });
});
