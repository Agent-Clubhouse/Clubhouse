import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../base-dir', () => ({ getBaseDirPath: () => '/nonexistent-base-dir' }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false }));

import type { ChatEvent } from '../../../shared/chat';
import { emptyUsageTotals } from '../../../shared/dispatcher-usage';
import { captureEvents, type EventCapture } from '../../telemetry/__test-utils__/event-capture';
import { TurnModel } from '../../telemetry/turn-model';
import { publishChatEvent, removeAllChatEventListeners } from '../agent-runtime/chat-event-bus';
import { subscribeRunUsage, type RunUsageEvent } from '../agent-runtime/run-usage-meter';
import {
  BACKGROUND_MARK_MS,
  _flushDispatcherUsageForTesting,
  _resetDispatcherUsageForTesting,
  _setDispatcherUsageDepsForTesting,
  clearDispatcherBackgroundWork,
  getDispatcherUsageDays,
  getDispatcherUsageSplit,
  noteDispatcherBackgroundWork,
  startDispatcherUsage,
} from './dispatcher-usage';

const WORK = 'disp-work';
const CHAT = 'disp-chat';
const DAY = '2026-11-09';

let tmp: string;
let file: string;
let now: number;
let seq = 0;

function setDeps(): void {
  _setDispatcherUsageDepsForTesting({ isDispatcherAgent: (id) => id === WORK || id === CHAT, file: () => file, now: () => now });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-usage-'));
  file = path.join(tmp, 'dispatcher-usage.json');
  now = new Date(2026, 10, 9, 10, 0).getTime();
  _resetDispatcherUsageForTesting();
  setDeps();
  startDispatcherUsage();
  // The meter measures only sessions it saw start.
  for (const id of [WORK, CHAT, 'someone-else']) startSession(id);
});
afterEach(async () => {
  await _flushDispatcherUsageForTesting();
  _resetDispatcherUsageForTesting();
  removeAllChatEventListeners();
  removeTestTempDirSync(tmp);
});

function emit(agentId: string, type: string, data: unknown, turnId?: string): void {
  publishChatEvent({ v: 1, agentId, sessionId: `s-${agentId}`, seq: ++seq, ts: now, type, data, ...(turnId && { turnId }) } as unknown as ChatEvent);
}

const SESSION = { driver: 'codex_app_server', provider: 'codex-cli', model: 'gpt-6.1-sol' };
const startSession = (agentId: string, resumed = false): void => emit(agentId, 'session_started', { ...SESSION, resumed });

/** One whole turn: started, its usage, ended. */
function turn(agentId: string, turnId: string, tokens?: { input?: number; output?: number }, costUsd?: number): void {
  emit(agentId, 'turn_started', { trigger: 'immediate' }, turnId);
  if (tokens || costUsd !== undefined) emit(agentId, 'usage', { scope: 'turn', ...(tokens && { tokens }), ...(costUsd !== undefined && { costUsd }) }, turnId);
  emit(agentId, 'turn_ended', { stopReason: 'end_turn' }, turnId);
}

describe('Dispatcher usage is split into conversations and background work', () => {
  it('counts a turn as background only after background work was noted for that agent', () => {
    turn(CHAT, 't1', { input: 100, output: 10 }, 0.01);
    noteDispatcherBackgroundWork(WORK);
    turn(WORK, 't2', { input: 500, output: 50 }, 0.05);
    turn(WORK, 't3', { input: 7, output: 1 });

    const split = getDispatcherUsageSplit();
    expect(split.day).toBe(DAY);
    expect(split.background).toMatchObject({ turns: 1, input: 500, output: 50, costUsd: 0.05 });
    expect(split.conversations).toMatchObject({ turns: 2, input: 107, output: 11, costUsd: 0.01 });
  });

  it('a mark that waited too long, or whose delivery failed, claims no turn', () => {
    noteDispatcherBackgroundWork(WORK);
    now += BACKGROUND_MARK_MS + 1;
    turn(WORK, 't1', { input: 1 });
    noteDispatcherBackgroundWork(WORK);
    clearDispatcherBackgroundWork(WORK);
    turn(WORK, 't2', { input: 1 });
    expect(getDispatcherUsageSplit().background.turns).toBe(0);
    expect(getDispatcherUsageSplit().conversations.turns).toBe(2);
  });

  it('ignores other agents, subagents’ figures and running totals', () => {
    turn('someone-else', 'x', { input: 999 });
    emit(WORK, 'turn_started', { trigger: 'immediate' }, 't1');
    emit(WORK, 'usage', { scope: 'session', tokens: { input: 10_000 } }, 't1');
    emit(WORK, 'usage', { scope: 'turn', subagentId: 'sub', tokens: { input: 5_000 } }, 't1');
    emit(WORK, 'usage', { scope: 'turn', tokens: { input: 40 } }, 't1');
    emit(WORK, 'turn_ended', { stopReason: 'end_turn' }, 't1');
    expect(getDispatcherUsageSplit().conversations).toMatchObject({ turns: 1, input: 40 });
  });

  it('takes turn_ended’s own figures, and counts a turn with none apart', () => {
    emit(WORK, 'turn_started', { trigger: 'immediate' }, 't1');
    emit(WORK, 'turn_ended', { stopReason: 'end_turn', usage: { input: 3, output: 4 }, costUsd: 0.002 }, 't1');
    turn(WORK, 't2');
    expect(getDispatcherUsageSplit().conversations).toMatchObject({ turns: 2, turnsWithoutUsage: 1, input: 3, output: 4, costUsd: 0.002 });
  });

  it('keeps each day apart and saves the totals across a restart', async () => {
    noteDispatcherBackgroundWork(WORK);
    turn(WORK, 't1', { input: 10 });
    now += 24 * 60 * 60 * 1000;
    turn(CHAT, 't2', { input: 20 });
    await _flushDispatcherUsageForTesting();

    _resetDispatcherUsageForTesting();
    setDeps();
    expect(getDispatcherUsageSplit(DAY).background.input).toBe(10);
    expect(getDispatcherUsageSplit().conversations.input).toBe(20);
    expect(getDispatcherUsageDays().map((d) => d.day)).toEqual([DAY, '2026-11-10']);
  });

  it('a save under way writes to the file it started with', async () => {
    const first = file;
    turn(CHAT, 't1', { input: 5 });
    await Promise.resolve(); // the queued save starts, and waits on its folder
    file = path.join(tmp, 'next.json');
    await _flushDispatcherUsageForTesting();

    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(first, 'utf-8')).toContain('"input": 5');
  });

  it('a save still queued at a reset writes nothing to the next file', async () => {
    turn(CHAT, 't1', { input: 5 });
    const earlier = _flushDispatcherUsageForTesting(); // taken before the reset drops the chain
    _resetDispatcherUsageForTesting();
    file = path.join(tmp, 'next.json');
    setDeps();
    await earlier;

    expect(fs.existsSync(file)).toBe(false);
  });

  it('a day with nothing counted is all zeros, and callers get a copy', () => {
    const split = getDispatcherUsageSplit('2026-01-01');
    expect(split.conversations.turns).toBe(0);
    expect(split.background.turns).toBe(0);
    turn(CHAT, 't1', { input: 5 });
    getDispatcherUsageSplit().conversations.input = 1_000;
    expect(getDispatcherUsageSplit().conversations.input).toBe(5);
  });
});

describe('figures from the shared meter (#5471)', () => {
  it('counts a turn whose end is repeated once, cost included', () => {
    const end = { stopReason: 'end_turn', usage: { input: 100, output: 10 }, costUsd: 0.25 };
    noteDispatcherBackgroundWork(WORK);
    emit(WORK, 'turn_started', { trigger: 'immediate' }, 't1');
    emit(WORK, 'turn_ended', end, 't1');
    emit(WORK, 'turn_ended', end, 't1');
    // The same turn id started over is still the same turn.
    emit(WORK, 'turn_started', { trigger: 'immediate' }, 't1');
    emit(WORK, 'turn_ended', end, 't1');
    const split = getDispatcherUsageSplit();
    expect(split.background).toMatchObject({ turns: 1, turnsWithoutUsage: 0, input: 100, output: 10, costUsd: 0.25 });
    expect(split.conversations.turns).toBe(0);
  });

  it('counts a turn it did not see start, and one that reported nothing, once each', () => {
    emit(CHAT, 'turn_ended', { stopReason: 'end_turn', usage: { input: 6, output: 1 } }, 'joined-late');
    turn(CHAT, 'silent');
    emit(CHAT, 'turn_ended', { stopReason: 'end_turn' }, 'silent');
    expect(getDispatcherUsageSplit().conversations).toMatchObject({ turns: 2, turnsWithoutUsage: 1, input: 6, output: 1 });
  });

  it('adds up what another listener is given, and saves it in the same shape', async () => {
    const seen: RunUsageEvent[] = [];
    const stop = subscribeRunUsage((usage) => seen.push(usage));
    startSession(CHAT, true);
    emit(CHAT, 'turn_started', { trigger: 'immediate' }, 't1');
    emit(CHAT, 'usage', { scope: 'turn', tokens: { input: 1, output: 1 }, costUsd: 0.5, costIsEstimate: true }, 't1');
    emit(CHAT, 'usage', { scope: 'turn', subagentId: 'sub', tokens: { input: 5_000, output: 500 }, costUsd: 7 }, 't1');
    emit(CHAT, 'usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 9_100, output: 910 }, costUsd: 9 }, 't1');
    emit(CHAT, 'subagent', { subagentId: 'sub', name: 'sub', status: 'running' }, 't1');
    emit(CHAT, 'usage', { scope: 'session', threadId: 'sub', subagentId: 'sub', coverage: 'main', tokens: { input: 40, output: 4 } }, 't1');
    const end = { stopReason: 'end_turn', usage: { input: 100, cachedInput: 80, cacheWrite: 5, output: 10, reasoning: 3 } };
    emit(CHAT, 'turn_ended', end, 't1');
    emit(CHAT, 'turn_ended', end, 't1');
    emit(CHAT, 'turn_started', { trigger: 'immediate' }, 't2');
    emit(CHAT, 'usage', { scope: 'turn', tokens: { input: 200, output: 20 } }, 't2');
    emit(CHAT, 'usage', { scope: 'turn', subagentId: 'sub', tokens: { input: 5_000, output: 500 } }, 't2');
    emit(CHAT, 'turn_ended', { stopReason: 'end_turn' }, 't2');
    turn(CHAT, 't3');
    emit(CHAT, 'session_ended', { reason: 'idle_timeout' });
    stop();

    const turns = seen.flatMap((u) => u.samples).filter((s) => s.kind === 'turn');
    expect(turns.map((s) => s.figures)).toEqual([end.usage, { input: 200, output: 20 }, {}]);
    const total = (key: 'input' | 'cachedInput' | 'cacheWrite' | 'output' | 'reasoning') => turns.reduce((sum, s) => sum + (s.figures[key] ?? 0), 0);
    const conversations = {
      turns: turns.length, turnsWithoutUsage: 1,
      input: total('input'), cachedInput: total('cachedInput'), cacheWrite: total('cacheWrite'), output: total('output'), reasoning: total('reasoning'),
      costUsd: 0.5, costIsEstimate: true,
    };
    expect(getDispatcherUsageSplit()).toEqual({ day: DAY, conversations, background: emptyUsageTotals() });

    await _flushDispatcherUsageForTesting();
    const saved = { days: { [DAY]: { day: DAY, conversations, background: emptyUsageTotals() } } };
    expect(fs.readFileSync(file, 'utf-8')).toBe(`${JSON.stringify(saved, null, 2)}\n`);
  });
});

describe('Dispatcher usage telemetry (#3052)', () => {
  let capture: EventCapture | null = null;
  afterEach(() => { capture?.stop(); capture = null; });

  it('records each turn with its side of the split while telemetry is on', () => {
    capture = captureEvents();
    const started = new TurnModel();
    started.fold({ type: 'session_started', data: SESSION } as unknown as ChatEvent);
    const model = Object.fromEntries(started.attributes().map((a) => [a.key, a.value]));
    turn(CHAT, 't1', { input: 100, output: 10 }, 0.01);
    noteDispatcherBackgroundWork(WORK);
    turn(WORK, 't2', { input: 500, output: 50 });
    turn(WORK, 't3');
    turn('someone-else', 'x', { input: 999 });
    expect(capture.named('clubhouse.dispatcher.turn').map((e) => e.attrs)).toEqual([
      {
        'clubhouse.dispatcher.work': 'conversations',
        'clubhouse.dispatcher.turn.usage_reported': true,
        'clubhouse.dispatcher.turn.input_tokens': 100,
        'clubhouse.dispatcher.turn.output_tokens': 10,
        'clubhouse.dispatcher.turn.cost_micro_usd': 10_000,
        'clubhouse.cost.estimate': false,
        ...model,
      },
      {
        'clubhouse.dispatcher.work': 'background',
        'clubhouse.dispatcher.turn.usage_reported': true,
        'clubhouse.dispatcher.turn.input_tokens': 500,
        'clubhouse.dispatcher.turn.output_tokens': 50,
        ...model,
      },
      { 'clubhouse.dispatcher.work': 'conversations', 'clubhouse.dispatcher.turn.usage_reported': false, ...model },
    ]);
    // No agent ids: the split never says which of the Dispatcher's agents did the work.
    expect(JSON.stringify(capture.events)).not.toMatch(/disp-(work|chat)/);
  });

  it('records nothing while telemetry is off, and still counts', () => {
    turn(CHAT, 't1', { input: 100 });
    capture = captureEvents();
    expect(capture.events).toEqual([]);
    expect(getDispatcherUsageSplit().conversations.turns).toBe(1);
  });
});

it('clears model context through the Dispatcher bus and telemetry recorder', async () => {
  const capture = captureEvents();
  try {
    emit(WORK, 'session_started', { provider: 'codex-cli', model: 'gpt-6-luna' });
    emit(WORK, 'turn_started', {}, 't-model');
    emit(WORK, 'usage', { scope: 'turn', context: { used: 1200, size: 200000 } }, 't-model');
    emit(WORK, 'session_info', { model: 'gpt-6.1-sol', effort: 'high', contextLimits: { effectiveTokens: 100000 } });
    emit(WORK, 'turn_ended', { stopReason: 'end_turn' }, 't-model');
    const [record] = capture.named('clubhouse.dispatcher.turn');
    expect(record.attrs['clubhouse.model.exact']).toBe('gpt-6.1-sol');
    expect(record.attrs['clubhouse.turn.effort']).toBe('high');
    expect(record.attrs['clubhouse.turn.context_tokens']).toBeUndefined();
    expect(record.attrs['clubhouse.turn.context_limit']).toBe(100000);
    await _flushDispatcherUsageForTesting();
  } finally {
    capture.stop();
  }
});
