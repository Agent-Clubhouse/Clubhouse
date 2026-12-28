import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fixture from '../../../specs/fixtures/general-actions.json';
import type { Action, ActionRun, ActionStep, ActionTrigger } from '../../shared/actions';
import type { Grant } from '../../shared/agent-grants';
import type { AppEvent, AppEventInput } from '../services/app-event-bus';
import { resetAppEventBus } from '../services/app-event-bus';
import { ActionsEngine, type EngineState } from '../services/actions/engine';
import { createGrantRights } from '../services/actions/rights';
import { createStepRunner } from '../services/actions/steps';
import { remoteMessageRefusal, sendRemoteActionMessage } from '../services/actions/remote-targets';

const ports = vi.hoisted(() => ({
  runtime: vi.fn(),
  satellite: vi.fn(),
  direction: vi.fn(),
  enqueue: vi.fn(),
  receipt: vi.fn(),
}));
vi.mock('../services/agent-runtime', () => ({ getAgentRuntime: ports.runtime, isAgentStoppingError: () => false }));
vi.mock('../services/agent-runtime/registry', () => ({ getAgentRuntime: ports.runtime }));
vi.mock('../services/dispatcher-federation', () => ({ remoteFederationController: () => undefined }));
vi.mock('../services/annex-client', () => ({ getSatellite: ports.satellite }));
vi.mock('../services/annex-agent-calls', () => ({ isNetworkComputer: () => true, forwardPreparedAgentCall: ports.enqueue, getDelivery: ports.receipt }));
vi.mock('../services/annex-identity', () => ({ getIdentity: () => undefined }));
vi.mock('../services/annex-peers', () => ({}));
vi.mock('../services/connection-grants-store', () => ({ connectionAuthority: ports.direction }));

const user = { kind: 'user' } as const;
const owner = { kind: 'agent', agentId: 'lead' } as const;
const recipient = 'reviewer';
const remote = `reviewer@${'aa:'.repeat(15)}aa`;
const notify: ActionStep = { kind: 'notify', text: 'Review the release' };
const message = (text: string): ActionStep => ({ kind: 'message', agentId: recipient, text });
const localTime = (day: number, hour = 8) => new Date(2026, 10, day, hour).getTime();
const weekdays = (hour: number, missed: 'skip' | 'once' | 'each' = 'skip'): ActionTrigger =>
  ({ kind: 'schedule', preset: 'weekdays', cron: `0 ${hour} * * 1-5`, missed });
const seconds = (count: number) => count * 1000;
const settle = () => vi.advanceTimersByTimeAsync(0);
const engines: ActionsEngine[] = [];

beforeEach(() => {
  vi.resetAllMocks();
  resetAppEventBus();
  vi.useFakeTimers();
  vi.setSystemTime(localTime(13));
});

afterEach(() => {
  engines.splice(0).forEach(engine => engine.stop());
  vi.useRealTimers();
});

function setup() {
  let saved = { actions: [] as Action[], state: { waits: [], nextAt: {} } as EngineState };
  const runs = new Map<string, ActionRun>();
  const running = new Set<string>();
  const grants: Grant[] = [];
  const agentName = (id: string) => id === recipient ? 'Reviewer' : 'Release Lead';
  const isRunning = (id: string) => running.has(id);
  const rights = createGrantRights({
    agentName, parentOf: () => undefined, isConnected: () => true, wakeOn: () => true,
    agentProjectId: () => 'project', dispatcherAgentId: () => undefined,
    canStartAgents: () => false, agentAccess: () => 'ask', grantsOf: () => grants,
    agentProjectPath: () => '/project', projectPath: () => '/project', remoteMessageRefusal,
  });
  const wake = vi.fn(async () => ({ ok: true, status: 'running', text: '' }));
  const show = vi.fn<(title: string, body: string) => { shown: boolean; reason?: string }>(() => ({ shown: true }));
  const agentExists = (id: string) => id === recipient || id === owner.agentId;
  const steps = createStepRunner({
    agentExists, agentName, isRunning, agentWorktree: () => undefined, project: () => undefined,
    wake, sleep: vi.fn(), startQuick: vi.fn(), notify: show, remoteMessage: sendRemoteActionMessage,
    wakeRefusal: (actor, agentId) => rights.checkStep(actor, { kind: 'wake', agentId }),
  });
  let id = 0;
  function start() {
    const engine = new ActionsEngine({
      clock: { now: Date.now, setTimeout, clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
      storage: {
        load: () => structuredClone(saved),
        save: (actions, state) => { saved = structuredClone({ actions, state }); },
        saveState: state => { saved.state = structuredClone(state); },
      },
      history: {
        put: run => { runs.set(run.id, structuredClone(run)); },
        list: actionId => [...runs.values()].filter(run => !actionId || run.actionId === actionId),
      },
      facts: {
        agentExists, agentName, isRunning, agentProjectId: () => 'project',
        projectName: () => 'Release', projectIdForPath: () => 'project', repoOwner: () => ({}),
        remoteMessageTarget: target => target === remote,
      },
      steps, rights, newId: () => String(++id),
    });
    engines.push(engine);
    engine.start();
    return engine;
  }
  const event = (engine: ActionsEngine, input: AppEventInput) =>
    engine.handleEvent({ ...input, at: Date.now() } as AppEvent);
  function grant(action: 'agent.message' | 'agent.wake', mode: string) {
    const previous = grants.findIndex(entry => entry.action === action);
    if (previous >= 0) grants.splice(previous, 1);
    if (mode === 'ask' || mode === 'allow') grants.push({ action, target: { kind: 'connected' }, mode });
  }
  return { start, running, event, wake, show, grant };
}

it('binds every general Actions scenario to a named fixture', () => {
  const features = ['actions-schedules-and-events', 'actions-delivery-and-rights'];
  const titles = features.flatMap(name => Array.from(
    readFileSync(`specs/${name}.feature`, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title,
  ));
  expect(Object.values(fixture).map(entry => entry.scenario)).toEqual(titles);
});

it(fixture.weekday.scenario, async () => {
  const { inputs, expected } = fixture.weekday;
  vi.setSystemTime(localTime(inputs.startDay));
  const h = setup();
  const engine = h.start();
  const action = engine.create({ trigger: weekdays(inputs.hour), steps: [notify] }, user);
  expect(engine.nextRunAt(action.id)).toBe(localTime(inputs.startDay, inputs.hour));
  await vi.advanceTimersByTimeAsync(localTime(inputs.startDay, inputs.hour) - Date.now());
  expect(h.show).toHaveBeenCalledTimes(1);
  expect(engine.history(action.id)).toMatchObject([{ outcome: 'done', trigger: { kind: expected.trigger } }]);
  expect(engine.nextRunAt(action.id)).toBe(localTime(expected.nextDay, inputs.hour));
});

it(fixture.catchUp.scenario, async () => {
  const { inputs, expected } = fixture.catchUp;
  vi.setSystemTime(localTime(inputs.firstDay));
  const h = setup();
  const engine = h.start();
  const actions = (['skip', 'once', 'each'] as const).map(policy =>
    [policy, engine.create({ trigger: weekdays(inputs.hour, policy), steps: [notify] }, user)] as const);
  engine.stop();
  vi.setSystemTime(localTime(inputs.reopenDay));
  const reopened = h.start();
  await settle();
  for (const [policy, action] of actions) {
    const history = reopened.history(action.id);
    expect(history.filter(run => run.outcome === 'done').map(run => new Date(run.trigger.at).getDate())).toEqual(expected[policy]);
    expect(reopened.nextRunAt(action.id)).toBe(localTime(inputs.reopenDay, inputs.hour));
    if (policy === 'skip') expect(history).toMatchObject([{ outcome: 'skipped', reason: expect.stringContaining(expected.skipReason) }]);
  }
  expect(h.show).toHaveBeenCalledTimes(3);
});

it(fixture.once.scenario, async () => {
  const { inputs, expected } = fixture.once;
  const h = setup();
  const engine = h.start();
  const at = Date.now() + seconds(60);
  const action = engine.create({ trigger: { kind: 'once', at }, steps: [notify] }, user);
  engine.stop();
  vi.setSystemTime(at + seconds(inputs.overdueMinutes * 60));
  const reopened = h.start();
  await settle();
  expect(reopened.get(action.id)).toBeUndefined();
  expect(reopened.history(action.id)).toMatchObject([{ outcome: 'done', trigger: { kind: expected.trigger, detail: expect.stringContaining(expected.detail) } }]);
  expect(h.show).toHaveBeenCalledTimes(1);
});

it(fixture.debounce.scenario, async () => {
  const { inputs, expected } = fixture.debounce;
  const h = setup();
  const engine = h.start();
  const action = engine.create({
    trigger: { kind: 'event', event: 'agent.turn_ended', source: { kind: 'agent', agentId: recipient }, delaySeconds: inputs.waitSeconds },
    steps: [notify],
  }, user);
  const completed = { type: 'turn.ended', agentId: recipient, via: 'chat', outcome: 'completed' } as const;
  const start = Date.now();
  h.event(engine, completed);
  await vi.advanceTimersByTimeAsync(seconds(inputs.secondTurnSeconds));
  const second = Date.now();
  h.event(engine, completed);
  engine.stop();
  vi.setSystemTime(start + seconds(inputs.reopenSeconds));
  const reopened = h.start();
  const firstDeadline = start + seconds(inputs.waitSeconds);
  await vi.advanceTimersByTimeAsync(firstDeadline - Date.now());
  expect(h.show).not.toHaveBeenCalled();
  expect(reopened.history(action.id)).toEqual([]);
  const due = second + seconds(inputs.waitSeconds);
  await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
  expect(reopened.history(action.id)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.show).toHaveBeenCalledTimes(expected.count);
  expect(reopened.history(action.id)).toMatchObject([{ trigger: { kind: expected.trigger, at: second } }]);
});

it(fixture.cancel.scenario, async () => {
  const { inputs, expected } = fixture.cancel;
  const h = setup();
  h.running.add(recipient);
  const engine = h.start();
  const action = engine.create({
    trigger: { kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId: recipient }, delaySeconds: inputs.waitSeconds },
    steps: [notify],
  }, user);
  h.running.delete(recipient);
  h.event(engine, { type: 'agent.asleep', agentId: recipient });
  await vi.advanceTimersByTimeAsync(seconds(inputs.wakeSeconds));
  h.running.add(recipient);
  await vi.advanceTimersByTimeAsync(seconds(inputs.waitSeconds - inputs.wakeSeconds));
  expect(h.show).not.toHaveBeenCalled();
  expect(engine.history(action.id)).toMatchObject([{ outcome: expected.outcome }]);
});

it(fixture.manual.scenario, async () => {
  const { inputs, expected } = fixture.manual;
  const h = setup();
  const engine = h.start();
  const action = engine.create({ trigger: weekdays(inputs.hour), steps: [notify] }, user);
  const next = engine.nextRunAt(action.id);
  engine.runNow(action.id);
  await settle();
  expect(h.show).toHaveBeenCalledTimes(1);
  expect(engine.history(action.id)).toMatchObject([{ outcome: expected.outcome, trigger: { kind: expected.trigger } }]);
  expect(engine.nextRunAt(action.id)).toBe(next);
});

it(fixture.sleeping.scenario, async () => {
  const { inputs, expected } = fixture.sleeping;
  const h = setup();
  h.grant('agent.message', 'allow');
  h.grant('agent.wake', inputs.initialWake);
  const engine = h.start();
  const action = engine.create({ trigger: weekdays(9), steps: [message(inputs.message)] }, owner);
  engine.runNow(action.id);
  await settle();
  expect(engine.history(action.id)).toMatchObject([{ outcome: 'failed', steps: [{ detail: expect.stringContaining(expected.refusal) }] }]);
  expect(h.wake).not.toHaveBeenCalled();
  h.grant('agent.wake', inputs.nextWake);
  engine.runNow(action.id);
  await settle();
  expect(h.wake).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: recipient, mission: expect.stringContaining(inputs.message) }));
  expect(engine.history(action.id)).toContainEqual(expect.objectContaining({ outcome: 'done', steps: [expect.objectContaining({ detail: expected.success })] }));
});

it(fixture.busy.scenario, async () => {
  const { inputs, expected } = fixture.busy;
  const h = setup();
  h.grant('agent.message', 'allow');
  h.grant('agent.wake', inputs.wake);
  h.running.add(recipient);
  const sendMessage = vi.fn(async () => ({ delivery: 'queued' }));
  ports.runtime.mockReturnValue({ kind: 'chat', isRunning: () => true, getState: () => 'running', sendMessage });
  const engine = h.start();
  const action = engine.create({ trigger: weekdays(9), steps: [message(inputs.message)] }, owner);
  engine.runNow(action.id);
  await settle();
  expect(engine.history(action.id)).toMatchObject([{ outcome: 'done', steps: [expected] }]);
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(inputs.message), expect.objectContaining({ source: 'action', delivery: 'queued' }));
  expect(h.wake).not.toHaveBeenCalled();
});

it(fixture.revoked.scenario, async () => {
  const { inputs, expected } = fixture.revoked;
  const h = setup();
  h.running.add(recipient);
  h.grant('agent.message', inputs.initialMessage);
  const engine = h.start();
  const action = engine.create({ trigger: weekdays(9), steps: [message(inputs.message)] }, owner);
  h.grant('agent.message', inputs.nextMessage);
  engine.runNow(action.id);
  await settle();
  expect(engine.history(action.id)).toMatchObject([{ outcome: expected.outcome, reason: expect.stringContaining(expected.reason) }]);
  expect(ports.runtime).not.toHaveBeenCalled();
  expect(h.wake).not.toHaveBeenCalled();
});

it(fixture.remote.scenario, async () => {
  const { inputs, expected } = fixture.remote;
  const h = setup();
  h.grant('agent.message', 'allow');
  ports.satellite.mockReturnValue({ state: 'connected', alias: 'Laptop', snapshot: { agents: { project: [{ id: recipient, name: 'Reviewer', kind: 'durable' }] } } });
  ports.direction.mockReturnValue({ link: true, disabledTools: [] });
  ports.enqueue.mockImplementation(async (...args: unknown[]) => {
    (args[7] as (id: string) => void)(inputs.receiptId);
    return { content: [{ type: 'text', text: 'Accepted' }] };
  });
  ports.receipt.mockReturnValue({ callId: inputs.receiptId, state: expected.state });
  const engine = h.start();
  const action = engine.create({ trigger: weekdays(9), steps: [{ kind: 'message', agentId: remote, text: inputs.message }] }, owner);
  engine.runNow(action.id);
  await settle();
  expect(ports.enqueue).toHaveBeenCalledExactlyOnceWith(owner.agentId, remote, 'Reviewer on Laptop', 'send_message',
    expect.objectContaining({ message: expect.stringContaining(inputs.message) }), expect.any(Number), expect.any(Object), expect.any(Function));
  expect(engine.history(action.id)).toMatchObject([{ outcome: 'done', steps: [{
    detail: expect.stringContaining(expected.detail), remoteDelivery: { callId: inputs.receiptId, state: expected.state },
  }] }]);
  expect(h.wake).not.toHaveBeenCalled();
  expect(ports.runtime).not.toHaveBeenCalled();
});

it(fixture.failure.scenario, async () => {
  const { inputs, expected } = fixture.failure;
  const h = setup();
  h.running.add(recipient);
  const sendMessage = vi.fn().mockRejectedValue(new Error(inputs.error));
  ports.runtime.mockReturnValue({ kind: 'chat', isRunning: () => true, getState: () => 'idle', sendMessage });
  const engine = h.start();
  const action = engine.create({ trigger: weekdays(9), steps: [message(inputs.message), { kind: 'notify', text: inputs.notification }] }, user);
  engine.runNow(action.id);
  await settle();
  const [run] = engine.history(action.id);
  expect(run).toMatchObject({ outcome: expected.outcome, steps: [{ outcome: 'failed', detail: expect.stringContaining(inputs.error) }] });
  expect(run.steps).toHaveLength(expected.steps);
  expect(h.show).not.toHaveBeenCalled();
});

it(fixture.notificationsOff.scenario, async () => {
  const { inputs, expected } = fixture.notificationsOff;
  const h = setup();
  h.show.mockReturnValue({ shown: false, reason: inputs.reason });
  const engine = h.start();
  const action = engine.create({ trigger: weekdays(9), steps: [{ kind: 'notify', text: inputs.notification }] }, user);
  engine.runNow(action.id);
  await settle();
  expect(engine.history(action.id)).toMatchObject([{ outcome: expected.outcome, steps: [{ detail: expect.stringContaining(inputs.reason) }] }]);
  expect(h.show).toHaveBeenCalledExactlyOnceWith(expect.any(String), inputs.notification);
});
