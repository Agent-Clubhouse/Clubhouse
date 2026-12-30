import { app } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES, type ChatEventDraft } from '../../../shared/chat';
import type { ContextTelemetryRecord } from '../../../shared/context-telemetry';
import { hashId } from '../../telemetry/ids';
import { deleteLocalSalt, peekLocalSalt } from '../../telemetry/local-salt';
import { recordManualCompactionTrigger } from '../../telemetry/context-telemetry';
import { publishChatEvent } from './chat-event-bus';
import { startContextTelemetryLog, stopContextTelemetryLog } from './context-telemetry-log';

const salt = Buffer.alloc(32, 5);
const settings = vi.hoisted(() => ({ enabled: true, localRecorder: true, unreadableTelemetry: false }));

vi.mock('../log-settings', () => ({ getSettings: () => settings }));
vi.mock('../../telemetry/local-control', () => ({ localRecordSalt: () => settings.localRecorder ? salt : undefined }));
vi.mock('../../telemetry/settings', () => ({
  getTelemetrySettings: () => {
    if (settings.unreadableTelemetry) throw new Error('Could not read telemetry settings');
    return {};
  },
}));
vi.mock('../dispatcher/dispatcher-service', () => ({
  isDispatcherChatAgentId: (id: string) => id === 'dispatcher',
  isDispatcherAgentId: (id: string) => id === 'controller',
}));
vi.mock('../project-store', () => ({
  peekListedProject: (dir: string) => dir === '/registered/project' ? { id: 'project-opaque-id' } : undefined,
}));
vi.mock('../app-event-sources', () => ({
  knownAgent: (id: string) => {
    if (id === 'unclassified') return undefined;
    return {
      projectPath: '/registered/project',
      parentAgentId: id === 'helper' || id === 'quick' ? 'parent-agent' : undefined,
      controllerHelper: id === 'controller-helper',
      orchestrates: id === 'orchestrator',
      quick: id === 'quick',
    };
  },
}));

let root: string;
let userData: string;
let dir: string;
let active: string;
let seq: number;
const epoch = Date.UTC(2026, 11, 30);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'context-test-'));
  userData = path.join(root, 'userData');
  const getPath = app.getPath;
  vi.spyOn(app, 'getPath').mockImplementation(name => name === 'userData' ? userData : getPath(name));
  dir = path.join(root, 'logs');
  active = path.join(dir, 'context-telemetry.jsonl');
  seq = 0;
  settings.enabled = true;
  settings.localRecorder = true;
  settings.unreadableTelemetry = false;
  vi.useFakeTimers({ now: epoch });
});

afterEach(() => {
  stopContextTelemetryLog();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

function emit(draft: ChatEventDraft, agentId = 'durable', sessionId = 'clubhouse-session'): void {
  publishChatEvent({ ...draft, v: CHAT_CONTRACT_VERSION, agentId, sessionId, ts: Date.now(), seq: ++seq });
}

function start(agent?: string, session?: string, resumed = false, provider = 'codex-cli', model = 'openai/gpt-5') {
  emit({
    type: 'session_started',
    data: { provider, driver: 'codex_app_server', cwd: '/workspace/canary', capabilities: MINIMAL_CHAT_CAPABILITIES, resumed, model, nativeSessionId: '/native/transcript/canary' },
  }, agent, session);
}

function notice(code: string, session?: string) {
  emit({ type: 'notice', data: { level: 'info', code, message: 'private notice canary' } }, undefined, session);
}

function records(file = active): ContextTelemetryRecord[] {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as ContextTelemetryRecord);
}

describe('context telemetry lifecycle', () => {
  it('records roles and uses only salted Clubhouse identities', () => {
    startContextTelemetryLog({ dir, intervalMs: 100 });
    const roles = [
      ['dispatcher', 'dispatcher'], ['controller', 'controller'], ['orchestrator', 'orchestrator'],
      ['durable', 'durable'], ['helper', 'helper'], ['controller-helper', 'helper'],
      ['quick', 'quick'], ['unclassified', 'unknown'],
    ];
    for (const [agent] of roles) start(agent);
    vi.advanceTimersByTime(100);

    const rows = records();
    expect(rows.map(({ role }) => role)).toEqual([...roles, ...roles].map(([, role]) => role));
    expect(rows[4]).toMatchObject({
      schemaVersion: 1, eventKind: 'fresh_start', role: 'helper',
      agentIdHash: hashId(salt, 'helper'), sessionIdHash: hashId(salt, 'clubhouse-session'),
      projectIdHash: hashId(salt, 'project-opaque-id'),
    });
    expect(rows[0].projectIdHash).toBeNull();
    expect(rows[7].projectIdHash).toBeNull();
    expect(rows[8]).toMatchObject({ eventKind: 'snapshot', sessionAgeMs: 100 });
    expect(fs.readFileSync(active, 'utf8')).not.toMatch(/project-opaque-id|clubhouse-session|canary/);
  });

  it('uses measured turn figures and main context, and deduplicates idle after a turn', () => {
    startContextTelemetryLog({ dir, intervalMs: 100 });
    start();
    emit({ type: 'session_info', data: { contextLimits: { effectiveTokens: 30_000, compactAtTokens: 28_000, reservedTokens: null } } });
    emit({ type: 'model_changed', data: { modelId: 'gpt-5.5' } });
    emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    emit({ type: 'session_state', data: { state: 'waiting_permission' } });
    emit({ type: 'usage', data: { scope: 'session', context: { size: 30_000, used: 10_000 } } });
    emit({ type: 'usage', data: { scope: 'session', subagentId: 'subagent', context: { size: 999, used: 999 } } });
    vi.advanceTimersByTime(100);
    emit({ type: 'usage', turnId: 'turn-1', data: { scope: 'turn', tokens: { input: 17, cachedInput: 0, output: 2 } } });
    emit({ type: 'turn_ended', turnId: 'turn-1', data: { stopReason: 'end_turn' } });
    emit({ type: 'session_state', data: { state: 'idle' } });
    emit({ type: 'turn_ended', turnId: 'turn-1', data: { stopReason: 'end_turn', usage: { input: 999 } } });
    emit({ type: 'session_state', data: { state: 'waiting_input' } });
    emit({ type: 'session_state', data: { state: 'idle' } });
    emit({ type: 'session_state', data: { state: 'idle' } });

    const rows = records();
    expect(rows.map(({ eventKind, state }) => [eventKind, state])).toEqual([
      ['fresh_start', 'idle'], ['snapshot', 'running'], ['turn', 'idle'], ['snapshot', 'idle'],
    ]);
    expect(rows[2]).toMatchObject({
      model: 'gpt-5.5', inputTokens: 17, cachedInputTokens: 0, outputTokens: 2, cacheWriteTokens: null,
      contextWindowTokens: 30_000, usedTokens: 10_000, fillRatio: 0.3333, compactAtTokens: 28_000, sessionAgeMs: 100,
    });
  });

  it('attributes a literal command and direct invocation, and clears fill after observed compaction', () => {
    startContextTelemetryLog({ dir, intervalMs: 100 });
    start();
    emit({ type: 'usage', data: { scope: 'session', context: { size: 100, used: 120 } } });
    emit({ type: 'user_message', data: {
      messageId: 'prompt', delivery: 'prompt', source: 'user', content: [{ type: 'text', text: '/compact please' }],
    } });
    notice('compacted');
    emit({ type: 'usage', data: { scope: 'session', context: { size: 100, used: 60 } } });
    emit({ type: 'user_message', data: {
      messageId: 'command', delivery: 'prompt', source: 'user', content: [{ type: 'text', text: '/compact' }],
    } });
    emit({ type: 'turn_started', turnId: 'manual', data: { trigger: 'prompt' } });
    notice('compaction_in_progress');
    emit({ type: 'usage', data: { scope: 'session', context: { size: 100, used: 87 } } });
    notice('context_compacted');
    expect(recordManualCompactionTrigger('durable', 'stale-session')).toBeUndefined();
    recordManualCompactionTrigger('durable', 'clubhouse-session')?.();
    notice('compacted');
    recordManualCompactionTrigger('durable', 'clubhouse-session');
    notice('compacted');
    vi.advanceTimersByTime(100);

    const rows = records();
    expect(rows.slice(1, 5).map(r => [r.compactionTrigger, r.compactionBeforeTokens, r.compactionAfterTokens])).toEqual([
      [null, 120, null], ['manual', 60, null], [null, null, null], ['manual', null, null],
    ]);
    expect(rows[1].fillRatio).toBe(1);
    expect(rows[5]).toMatchObject({ eventKind: 'snapshot', usedTokens: null, fillRatio: null });
    expect(fs.readFileSync(active, 'utf8')).not.toMatch(/\/compact|private notice canary/);
  });

  it('does not carry an unused direct compaction request into a later prompt', () => {
    startContextTelemetryLog({ dir });
    start();
    recordManualCompactionTrigger('durable', 'clubhouse-session');
    emit({ type: 'user_message', data: {
      messageId: 'ordinary-message', delivery: 'prompt', source: 'user', content: [{ type: 'text', text: 'Another task' }],
    } });
    emit({ type: 'turn_started', turnId: 'ordinary-prompt', data: { trigger: 'prompt' } });
    notice('compaction_in_progress');
    notice('compacted');

    recordManualCompactionTrigger('durable', 'clubhouse-session');
    notice('compaction_in_progress');
    emit({ type: 'user_message', data: {
      messageId: 'new-message', delivery: 'prompt', source: 'user', content: [{ type: 'text', text: 'New task' }],
    } });
    emit({ type: 'turn_started', turnId: 'started-compaction', data: { trigger: 'prompt' } });
    notice('compacted');

    expect(records().slice(1).map(row => row.compactionTrigger)).toEqual([null, 'manual']);
  });

  it('classifies a direct Codex compact as manual when the provider labels its turn a prompt', () => {
    startContextTelemetryLog({ dir });
    start();
    recordManualCompactionTrigger('durable', 'clubhouse-session');
    emit({ type: 'turn_started', turnId: 'compact-turn', data: { trigger: 'prompt', nativeTurnId: 'native-compact-turn' } });
    notice('compaction_in_progress');
    notice('context_compacted');

    expect(records().at(-1)).toMatchObject({ eventKind: 'compaction', compactionTrigger: 'manual' });
  });

  it('resets age on clear, replaces the tracked session, closes on sleep, and forgets fallback', () => {
    startContextTelemetryLog({ dir, intervalMs: 100 });
    start(undefined, undefined, true);
    vi.advanceTimersByTime(20);
    emit({ type: 'usage', data: { scope: 'session', context: { size: 100, used: 75 } } });
    notice('conversation_reset');
    vi.advanceTimersByTime(80);
    notice('context_cleared', 'replacement');
    start(undefined, 'replacement');
    emit({ type: 'session_ended', data: { reason: 'idle_timeout' } }, undefined, 'replacement');
    start('fallback');
    emit({ type: 'session_ended', data: { reason: 'fallback' } }, 'fallback');
    vi.advanceTimersByTime(100);

    const rows = records();
    expect(rows.map(({ eventKind, sessionAgeMs, usedTokens, state }) => [eventKind, sessionAgeMs, usedTokens, state])).toEqual([
      ['snapshot', 0, null, 'idle'], ['clear', 0, null, 'idle'], ['snapshot', 80, null, 'idle'],
      ['clear', 0, null, 'idle'], ['fresh_start', 0, null, 'idle'], ['snapshot', 0, null, 'sleeping'],
      ['fresh_start', 0, null, 'idle'],
    ]);
    expect(rows[3].sessionIdHash).toBe(rows[4].sessionIdHash);
    expect(rows[3].sessionIdHash).not.toBe(rows[2].sessionIdHash);
  });

  it('stops writing while logging is off, and clears tracking and the timer on shutdown', () => {
    settings.enabled = false;
    startContextTelemetryLog({ dir, intervalMs: 100 });
    start();
    vi.advanceTimersByTime(100);
    expect(fs.existsSync(dir)).toBe(false);
    settings.enabled = true;
    settings.localRecorder = true;
    settings.unreadableTelemetry = false;
    vi.advanceTimersByTime(100);
    expect(records()).toHaveLength(1);
    stopContextTelemetryLog();
    startContextTelemetryLog({ dir, intervalMs: 100 });
    vi.advanceTimersByTime(100);
    expect(records()).toHaveLength(1);
  });
});

describe('context telemetry identity', () => {
  beforeEach(() => { settings.localRecorder = false; });

  it('uses a new salt immediately after the persisted local salt is deleted', () => {
    startContextTelemetryLog({ dir });
    start();
    notice('conversation_reset');
    const [initial, beforeDelete] = records();
    const originalSalt = peekLocalSalt();
    expect(originalSalt).toBeDefined();
    expect(beforeDelete.agentIdHash).toBe(initial.agentIdHash);

    deleteLocalSalt();
    expect(peekLocalSalt()).toBeUndefined();
    notice('conversation_reset');
    const afterDelete = records()[2];
    const replacementSalt = peekLocalSalt();
    expect(replacementSalt).toBeDefined();
    expect(replacementSalt).not.toBe(originalSalt);
    expect(afterDelete.agentIdHash).not.toBe(initial.agentIdHash);
    expect(afterDelete.projectIdHash).not.toBe(initial.projectIdHash);
    expect(afterDelete.sessionIdHash).not.toBe(initial.sessionIdHash);
    expect(afterDelete.agentIdHash).toBe(hashId(Buffer.from(replacementSalt!, 'base64'), 'durable'));
  });

  it('keeps a stable in-memory salt only while it cannot persist one', () => {
    fs.writeFileSync(userData, 'blocks directory creation');
    startContextTelemetryLog({ dir });
    start();
    notice('conversation_reset');
    const [first, second] = records();
    expect(peekLocalSalt()).toBeUndefined();
    expect(second.agentIdHash).toBe(first.agentIdHash);

    fs.unlinkSync(userData);
    notice('conversation_reset');
    expect(peekLocalSalt()).toBeDefined();
    const third = records()[2];
    expect(third.agentIdHash).not.toBe(first.agentIdHash);
    notice('conversation_reset');
    expect(records()[3].agentIdHash).toBe(third.agentIdHash);
  });

  it('keeps recording if telemetry settings cannot be read', () => {
    settings.unreadableTelemetry = true;
    startContextTelemetryLog({ dir });
    start();
    expect(records()).toHaveLength(1);
    expect(peekLocalSalt()).toBeDefined();
  });
});

describe('context telemetry files', () => {
  it('bounds bytes and count, and prunes old archives on start and rotation', () => {
    fs.mkdirSync(dir);
    const first = path.join(dir, 'context-telemetry-1.jsonl');
    const second = path.join(dir, 'context-telemetry-2.jsonl');
    const unrelated = path.join(dir, 'unrelated.jsonl');
    fs.writeFileSync(first, 'expired\n');
    fs.writeFileSync(unrelated, 'keep\n');
    fs.utimesSync(first, new Date(epoch - 86_400_001), new Date(epoch - 86_400_001));
    startContextTelemetryLog({ dir, maxFileBytes: 800, maxRotatedFiles: 2, maxAgeDays: 1 });
    expect(fs.existsSync(first)).toBe(false);
    for (let id = 0; id < 5; id++) start(`agent-${id}`);
    expect(fs.readdirSync(dir).sort()).toEqual([
      'context-telemetry-1.jsonl', 'context-telemetry-2.jsonl', 'context-telemetry.jsonl', 'unrelated.jsonl',
    ]);
    expect([active, first, second].map(file => records(file)[0].agentIdHash)).toEqual(
      ['agent-4', 'agent-3', 'agent-2'].map(id => hashId(salt, id)),
    );
    for (const file of [active, first, second]) expect(fs.statSync(file).size).toBeLessThanOrEqual(800);
    fs.utimesSync(first, new Date(epoch - 86_400_001), new Date(epoch - 86_400_001));
    start('new-agent');
    expect(fs.existsSync(second)).toBe(false);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('keep\n');
  });

  it.skipIf(process.platform === 'win32')('separates a torn tail and keeps files and directory private', () => {
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.writeFileSync(active, '{"torn":', { mode: 0o644 });
    startContextTelemetryLog({ dir });
    start();
    const [tail, record] = fs.readFileSync(active, 'utf8').split('\n');
    expect(tail).toBe('{"torn":');
    expect(JSON.parse(record)).toMatchObject({ eventKind: 'fresh_start' });
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(active).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('refuses symlinked directories and active or rotated links', () => {
    const target = path.join(root, 'target');
    const sentinel = path.join(root, 'sentinel');
    fs.mkdirSync(target);
    fs.writeFileSync(sentinel, 'untouched');
    fs.symlinkSync(target, dir);
    startContextTelemetryLog({ dir, maxFileBytes: 800 });
    start();
    expect(fs.readdirSync(target)).toEqual([]);
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);

    fs.symlinkSync(sentinel, active);
    start();
    expect(fs.lstatSync(active).isSymbolicLink()).toBe(true);
    fs.unlinkSync(active);
    fs.linkSync(sentinel, active);
    start();
    expect(fs.lstatSync(active).nlink).toBe(2);
    fs.unlinkSync(active);
    start();

    const archive = path.join(dir, 'context-telemetry-1.jsonl');
    fs.linkSync(sentinel, archive);
    start();
    expect(records()).toHaveLength(1);
    expect(fs.lstatSync(archive).nlink).toBe(2);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('untouched');
  });
});
