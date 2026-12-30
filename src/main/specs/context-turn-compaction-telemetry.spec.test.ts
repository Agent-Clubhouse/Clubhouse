import { app } from 'electron';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES, type ChatEventDraft } from '../../shared/chat';
import { CONTEXT_SNAPSHOT_EVENT, type ContextTelemetryRecord } from '../../shared/context-telemetry';
import { getAttributeSpec } from '../../shared/telemetry/attributes';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import type { TelemetrySettings } from '../telemetry/settings';
import { publishChatEvent } from '../services/agent-runtime/chat-event-bus';
import { startContextTelemetryLog, stopContextTelemetryLog } from '../services/agent-runtime/context-telemetry-log';
import { disableTelemetry, enableTelemetry, initTelemetry, whenStarted } from '../telemetry/bootstrap';
import { forceFlushTelemetry, isExportActive } from '../telemetry/facade';
import { _resetLocalRecordingForTests, readLocalEvents } from '../telemetry/local-control';

const host = vi.hoisted(() => ({ settings: {} as TelemetrySettings }));

vi.mock('../telemetry/settings', async (importActual) => {
  const actual = await importActual<typeof import('../telemetry/settings')>();
  return {
    ...actual,
    getTelemetrySettings: () => host.settings,
    updateTelemetrySettings: async (change: (settings: TelemetrySettings) => TelemetrySettings) => {
      host.settings = change(host.settings);
      return host.settings;
    },
  };
});
vi.mock('../telemetry/secret-store', () => ({
  readSecrets: async () => ({}),
  getSecureStorageState: async () => 'available',
  getSecretPath: () => '/unused/telemetry-secret.bin',
}));
vi.mock('../services/app-event-sources', () => ({
  knownAgent: () => ({ projectPath: '/project-path-canary', orchestrates: true, name: 'agent-name-canary' }),
}));
vi.mock('../services/dispatcher/dispatcher-service', () => ({
  isDispatcherChatAgentId: () => false,
  isDispatcherAgentId: () => false,
}));
vi.mock('../services/project-store', () => ({
  peekListedProject: () => ({ id: 'project-id-canary', name: 'project-name-canary' }),
}));

const privateValues = [
  'agent-id-canary', 'project-id-canary', 'session-id-canary', 'native-id-canary', 'agent-name-canary',
  'project-name-canary', '/project-path-canary', '/workspace-path-canary', 'https://repo.example/canary',
  'sk-not-a-real-secret-but-test-shape', 'prompt-body-canary', 'tool-input-canary', 'tool-output-canary',
  'notice-body-canary', 'custom-model-canary',
];

interface OtlpAttribute {
  key: string;
  value: { intValue?: number | string; stringValue?: string };
}
interface OtlpLogPayload {
  resourceLogs?: Array<{ scopeLogs: Array<{ logRecords: Array<{ attributes: OtlpAttribute[] }> }> }>;
}

let dir: string;
let server: http.Server;
let endpoint: string;
let seq: number;
let exportRequests: string[];
let receivedLogs: OtlpAttribute[][];

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-spec-'));
  const getPath = app.getPath;
  vi.spyOn(app, 'getPath').mockImplementation(name => name === 'home' || name === 'userData' ? path.join(dir, name) : getPath(name));
  seq = 0;
  exportRequests = [];
  receivedLogs = [];
  server = http.createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { text += chunk; });
    req.on('end', () => {
      exportRequests.push(text);
      if (req.url === '/v1/logs') {
        const body = JSON.parse(text) as OtlpLogPayload;
        for (const resource of body.resourceLogs ?? []) {
          for (const scope of resource.scopeLogs) {
            for (const log of scope.logRecords) receivedLogs.push(log.attributes);
          }
        }
      }
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  stopContextTelemetryLog();
  await disableTelemetry();
  await _resetLocalRecordingForTests();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function configureExport(enabled: boolean, consented: boolean): void {
  host.settings = {
    destinations: [{
      id: 'otlp', kind: 'otlp', enabled, level: 'standard', preset: 'all',
      otlp: { endpoint, headerNames: [], temporality: 'cumulative' },
    }],
    consentVersion: consented ? TELEMETRY_CONSENT_VERSION : 0,
    sampleRate: 1,
  } as TelemetrySettings;
  initTelemetry();
  startContextTelemetryLog({ dir });
}

function emit(draft: ChatEventDraft): void {
  publishChatEvent({
    ...draft, v: CHAT_CONTRACT_VERSION, agentId: 'agent-id-canary', sessionId: 'session-id-canary',
    ts: Date.now(), seq: ++seq,
  });
}

function session(provider = 'claude-code', model = 'custom-model-canary'): void {
  emit({
    type: 'session_started', data: {
      driver: 'claude_agent_sdk', resumed: false, provider, model, capabilities: MINIMAL_CHAT_CAPABILITIES,
      cwd: '/workspace-path-canary', nativeSessionId: 'native-id-canary',
    },
  });
}

function local(): { text: string; rows: ContextTelemetryRecord[] } {
  const text = fs.readFileSync(path.join(dir, 'context-telemetry.jsonl'), 'utf8');
  return { text, rows: text.trim().split('\n').map((line) => JSON.parse(line) as ContextTelemetryRecord) };
}

describe('Context, turn and compaction telemetry', () => {
  it.each([
    { name: 'no enabled destination', enabled: false, consented: true },
    { name: 'no consent', enabled: true, consented: false },
  ])('keeps a local record and makes no exporter request with $name', async ({ enabled, consented }) => {
    configureExport(enabled, consented);
    expect(await whenStarted()).toBe(false);
    expect(isExportActive()).toBe(false);
    session('/unknown-provider-path', 'sk-not-a-real-secret-but-test-shape');
    emit({ type: 'turn_started', turnId: 'turn', data: { trigger: 'prompt' } });
    emit({ type: 'turn_ended', turnId: 'turn', data: { stopReason: 'end_turn' } });
    await forceFlushTelemetry();

    expect(local().rows).toMatchObject([
      { eventKind: 'fresh_start', provider: null, model: null },
      {
        eventKind: 'turn', contextWindowTokens: null, usedTokens: null, fillRatio: null,
        inputTokens: null, cachedInputTokens: null, outputTokens: null, cacheWriteTokens: null, compactAtTokens: null,
      },
    ]);
    expect(local().text).not.toContain('sk-not-a-real-secret-but-test-shape');
    const signals = await readLocalEvents(CONTEXT_SNAPSHOT_EVENT, 10);
    expect(signals.map(signal => signal.attrs['clubhouse.context.event_kind'])).toEqual(['turn', 'fresh_start']);
    expect(exportRequests).toEqual([]);
  });

  it('keeps local signal production identical as export is turned on and off', async () => {
    configureExport(false, true);
    expect(await whenStarted()).toBe(false);
    session();
    const clear = () => emit({ type: 'notice', data: { level: 'info', code: 'conversation_reset', message: 'Context cleared' } });
    clear();
    await forceFlushTelemetry();
    const off = await readLocalEvents(CONTEXT_SNAPSHOT_EVENT, 10);
    expect(off).toHaveLength(2);
    expect(off[0].attrs['clubhouse.context.event_kind']).toBe('clear');
    expect(exportRequests).toEqual([]);

    host.settings.destinations[0].enabled = true;
    expect(await enableTelemetry()).toBe(true);
    clear();
    await forceFlushTelemetry(10_000);
    const on = await readLocalEvents(CONTEXT_SNAPSHOT_EVENT, 10);
    expect(on).toHaveLength(off.length + 1);
    expect(on[0].attrs).toEqual(off[0].attrs);
    const outbound = receivedLogs.filter(attrs => attrs.some(({ value }) => value.stringValue === CONTEXT_SNAPSHOT_EVENT));
    expect(outbound).toHaveLength(1);
    expect(outbound[0]).toContainEqual({
      key: 'clubhouse.agent.id_hash',
      value: { stringValue: off[0].attrs['clubhouse.agent.id_hash'] },
    });

    await disableTelemetry();
    const requestsAfterDisable = exportRequests.length;
    clear();
    await forceFlushTelemetry();
    const offAgain = await readLocalEvents(CONTEXT_SNAPSHOT_EVENT, 10);
    expect(offAgain).toHaveLength(on.length + 1);
    expect(offAgain[0].attrs).toEqual(off[0].attrs);
    expect(exportRequests).toHaveLength(requestsAfterDisable);
    expect(local().rows.map(row => row.eventKind)).toEqual(['fresh_start', 'clear', 'clear', 'clear']);
  });

  it('exports only registered attributes for the same record when the user has opted in', async () => {
    configureExport(true, true);
    expect(await whenStarted()).toBe(true);
    session();
    emit({ type: 'session_info', data: {
      title: 'https://repo.example/canary', contextLimits: { effectiveTokens: 200_000, compactAtTokens: 160_000, reservedTokens: null },
    } });
    emit({ type: 'user_message', data: {
      delivery: 'prompt', source: 'user', messageId: 'prompt', content: [{ type: 'text', text: 'prompt-body-canary' }],
    } });
    emit({ type: 'tool_call', data: {
      toolCallId: 'tool', toolName: 'tool', kind: 'other', title: 'tool', status: 'in_progress', rawInput: 'tool-input-canary',
    } });
    emit({ type: 'tool_call_update', data: { toolCallId: 'tool', status: 'completed', rawOutput: 'tool-output-canary' } });
    emit({ type: 'turn_started', turnId: 'turn', data: { trigger: 'prompt' } });
    emit({ type: 'usage', data: { scope: 'session', context: { size: 200_000, used: 50_000 } } });
    emit({ type: 'turn_ended', turnId: 'turn', data: { stopReason: 'end_turn', usage: { input: 9, output: 1 } } });
    emit({ type: 'notice', data: { level: 'info', code: 'compacted', message: 'notice-body-canary' } });
    emit({ type: 'notice', data: { level: 'info', code: 'conversation_reset', message: 'notice-body-canary' } });
    emit({ type: 'session_ended', data: { reason: 'idle_timeout' } });
    await forceFlushTelemetry(10_000);

    const { text, rows } = local();
    expect(rows.map(r => r.eventKind)).toEqual(['fresh_start', 'turn', 'compaction', 'clear', 'snapshot']);
    // The bounded model token may be retained locally. OTLP applies the closed model catalog.
    for (const value of privateValues.slice(0, -1)) expect(text).not.toContain(value);
    for (const value of privateValues) expect(exportRequests.join('')).not.toContain(value);
    const events = receivedLogs
      .filter(attrs => attrs.some(({ value }) => value.stringValue === CONTEXT_SNAPSHOT_EVENT))
      .map(attrs => Object.fromEntries(attrs.map(({ key, value }) => [key, value.stringValue ?? Number(value.intValue)])));
    expect(events).toHaveLength(rows.length);
    expect(events[1]).toMatchObject({
      'clubhouse.agent.id_hash': rows[1].agentIdHash,
      'clubhouse.context.project.id_hash': rows[1].projectIdHash,
      'clubhouse.context.session.id_hash': rows[1].sessionIdHash,
      'clubhouse.context.event_kind': 'turn',
      'clubhouse.context.agent_role': 'orchestrator',
      'clubhouse.context.fill_ratio_bp': 2500,
      'clubhouse.context.compact_at_tokens': 160_000,
      'clubhouse.context.input_tokens': 9,
      'clubhouse.model.exact': 'other',
    });
    expect(events[1]).not.toHaveProperty(['clubhouse.context.cached_input_tokens']);
    expect(events[2]).toHaveProperty(['clubhouse.context.compaction_before_tokens'], 50_000);
    expect(events[2]).not.toHaveProperty(['clubhouse.context.compaction_trigger']);
    expect(events[2]).not.toHaveProperty(['clubhouse.context.compaction_after_tokens']);
    for (const event of events) {
      const featureKeys = Object.keys(event).filter(key => key.startsWith('clubhouse.context.'));
      expect(featureKeys.length).toBeGreaterThan(0);
      for (const key of featureKeys) expect(['enum', 'int', 'hash']).toContain(getAttributeSpec(key)?.kind);
    }
  });
});
