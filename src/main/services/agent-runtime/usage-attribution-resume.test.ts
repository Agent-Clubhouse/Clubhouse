import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES, type ChatEventDraft } from '../../../shared/chat';
import { rollupUsage } from '../../../shared/usage-rollup.mjs';
import { readStoredUsage, startUsageStore, usageStoreFiles, _resetUsageStoreForTesting } from '../usage-attribution-store';
import { publishChatEvent, removeAllChatEventListeners } from './chat-event-bus';
import {
  logHeadlessRunUsage, logTerminalRunUsage, startUsageAttributionLog, USAGE_LOG_NS, _resetUsageAttributionForTesting,
} from './usage-attribution-log';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../project-store', () => ({
  list: vi.fn(async (): Promise<[]> => []),
  onProjectsChanged: () => () => {},
}));

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
let dir: string;
let sequence: number;
let diagnostic: Array<{ ns: string; msg: string; ts: string; meta: Record<string, unknown> }>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), 'usage-resume-'));
  sequence = 0;
  diagnostic = [];
  startUsageStore({ dir, recording: () => true, now: () => NOW });
  startUsageAttributionLog({
    agentInfo: () => ({ role: 'agent' }),
    now: () => NOW,
    log: (msg, meta) => diagnostic.push({ ns: USAGE_LOG_NS, msg, ts: new Date(NOW).toISOString(), meta }),
  });
});

afterEach(() => {
  _resetUsageAttributionForTesting();
  removeAllChatEventListeners();
  _resetUsageStoreForTesting();
  removeTestTempDirSync(dir);
});

function emit(draft: ChatEventDraft): void {
  publishChatEvent({
    v: CHAT_CONTRACT_VERSION, agentId: 'agent-one', sessionId: 'same-clubhouse-session', seq: ++sequence,
    ts: NOW, ...draft,
  });
}

async function assertUsage(turns: number, input: number): Promise<void> {
  const ledger: unknown[] = [];
  await readStoredUsage(usageStoreFiles(dir, undefined, NOW)!, (record) => ledger.push(record));
  const diagnosticTurns = diagnostic.filter((event) => event.msg === 'Usage turn');
  expect(ledger).toHaveLength(turns);
  expect(new Set(diagnosticTurns.map((event) => event.meta.recordId)).size).toBe(turns);
  expect(ledger).toEqual(diagnosticTurns.map((event) => expect.objectContaining({
    meta: expect.objectContaining({ recordId: event.meta.recordId }),
  })));
  expect(rollupUsage(ledger).totals).toMatchObject({ turns, input });
  const combined = rollupUsage([...ledger, ...diagnostic]);
  expect(combined.totals).toMatchObject({ turns, input });
  expect(combined.repeats).toBe(turns);
}

it.each([
  ['claude_agent_sdk', 'claude-code'],
  ['copilot_sdk', 'copilot-cli'],
] as const)('keeps all five %s turns when a resumed driver restarts its turn counter', async (driver, provider) => {
  for (const [resumed, turns] of [[false, 2], [true, 3]] as const) {
    emit({
      type: 'session_started',
      data: { driver, provider, cwd: '/fixture', resumed, nativeSessionId: 'same-native-session', capabilities: MINIMAL_CHAT_CAPABILITIES },
    });
    for (let number = 1; number <= turns; number++) {
      const turnId = `turn-${number}`;
      emit({ type: 'turn_started', turnId, data: { trigger: 'system' } });
      emit({ type: 'turn_ended', turnId, data: { stopReason: 'end_turn', usage: { input: 1_000, output: 5 } } });
    }
    emit({ type: 'session_ended', data: { reason: 'stopped' } });
  }
  expect(diagnostic.filter((event) => event.msg === 'Usage turn').map((event) => event.meta.turnId))
    .toEqual(['turn-1', 'turn-2', 'turn-1', 'turn-2', 'turn-3']);
  await assertUsage(5, 5_000);
});

it.each([['terminal', logTerminalRunUsage], ['headless', logHeadlessRunUsage]] as const)(
  'keeps two %s runs for different agents that start and finish in the same millisecond',
  async (driver, logRun) => {
    for (const agentId of ['agent-one', 'agent-two']) {
      logRun({
        agentId, startedAt: NOW, provider: 'codex-cli', outcome: 'completed',
        usage: { tokens: { input: 1_000, output: 5 }, source: 'provider_turn', dedup: 'none' },
      });
    }
    expect(diagnostic.map((event) => event.meta)).toMatchObject([
      { agentId: 'agent-one', sessionId: `${driver}:${NOW}`, turnId: 'run' },
      { agentId: 'agent-two', sessionId: `${driver}:${NOW}`, turnId: 'run' },
    ]);
    await assertUsage(2, 2_000);
  },
);
