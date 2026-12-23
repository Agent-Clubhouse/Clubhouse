import { describe, expect, it, vi } from 'vitest';
import { agentParityCalls } from './annex-agent-parity-client';
import { appParityCalls } from './annex-app-parity-client';
import { connectionCalls } from './annex-connections-client';
import {
  absent, answer, bool, checked, count, either, hostCalls, listOf, nullable, num, oneOf, onlyTrue, optional, record, text,
  type HostSend, type Read,
} from './annex-host-call';
import { telemetryParityCalls } from './annex-telemetry-parity-client';

const HOST = 'studio';
const REVISION = 'a'.repeat(64);

describe('reading an answer', () => {
  const takes = (read: Read<unknown>, value: unknown) => { try { read(value); return true; } catch { return false; } };

  it.each<[string, Read<unknown>, unknown[], unknown[]]>([
    ['text', text, ['', 'a'], [1, null, undefined, ['a']]],
    ['bool', bool, [true, false], [1, 'true', null, undefined]],
    ['num', num, [0, -1.5], [Infinity, NaN, '1', null, undefined]],
    ['count', count, [0, 7], [-1, 1.5, Infinity, '1', undefined]],
    ['oneOf', oneOf('a', 'b'), ['a', 'b'], ['c', '', undefined, ['a']]],
    ['oneOf(true)', oneOf(true), [true], [false, 'true', 1, undefined]],
    ['optional', optional(text), ['a', undefined], [null, 1]],
    ['nullable', nullable(text), ['a', null], [undefined, 1]],
    ['onlyTrue', onlyTrue, [true, false, undefined], ['true', null, 1]],
    ['absent', absent, [undefined], [null, '', false, {}]],
    ['listOf', listOf(text), [[], ['a']], [['a', 1], 'a', { 0: 'a' }, undefined]],
    ['either', either(text, num), ['a', 1], [true, null]],
    ['record', record({ a: text, b: optional(num) }), [{ a: 'x' }, { a: 'x', b: 1, c: 2 }], [{}, { a: 'x', b: 'y' }, ['x'], 'x', null, undefined]],
    ['checked', checked<{ a: string }>({ a: text }), [{ a: 'x', c: 2 }], [{}, { a: 1 }, [], 'x', null]],
  ])('%s takes what it describes and refuses the rest', (_name, read, good, bad) => {
    expect(good.filter(value => !takes(read, value))).toEqual([]);
    expect(bad.filter(value => takes(read, value))).toEqual([]);
  });

  it('keeps only the fields a record names, at every depth, and leaves out what is missing', () => {
    const read = record({ a: text, inner: record({ b: num }), list: listOf(record({ c: bool })), gone: optional(text), truncated: onlyTrue });
    const kept = read({ a: 'x', secret: 1, inner: { b: 2, secret: 1 }, list: [{ c: true, secret: 1 }], truncated: false });
    expect(kept).toStrictEqual({ a: 'x', inner: { b: 2 }, list: [{ c: true }] });
  });

  it('passes a checked value on as sent', () => {
    const value = { a: 'x', other: { deep: 1 } };
    expect(checked<{ a: string }>({ a: text })(value)).toBe(value);
  });
});

describe('a plain request to another computer', () => {
  const sending = (reply: unknown) => { const send = vi.fn<HostSend>(async () => reply); return { send, host: hostCalls(send) }; };

  it('says which answer was wrong, without repeating it', async () => {
    const { host } = sending({ secret: '/private/path' });
    await expect(host.get(HOST, '/thing', answer('thing', record({ a: text })))).rejects.toThrow(/^Invalid thing response$/);
  });
  it('passes a failed request on unchanged', async () => {
    const down = new Error('HTTP 403: no');
    const host = hostCalls(async () => { throw down; });
    await expect(host.get(HOST, '/thing', answer('thing', text))).rejects.toBe(down);
  });
  it('passes the answer on unread when no shape is given', async () => {
    expect(await sending(null).host.post(HOST, '/thing', {})).toBeNull();
  });
});

const calls = (send: HostSend) => ({ ...agentParityCalls(send), ...appParityCalls(send) });
type Calls = ReturnType<typeof calls>;
const run = (send: HostSend, name: keyof Calls, args: unknown[]) => (calls(send)[name] as (machine: string, ...rest: unknown[]) => Promise<unknown>)(HOST, ...args);

describe('calls whose answer is passed on as sent', () => {
  it.each<[keyof Calls, unknown[], string, unknown?]>([
    ['requestSessionTranscript', ['a 1', 's/1', 'p&1', 0, 50, 'codex'], 'GET /api/v1/agents/a%201/sessions/s%2F1/transcript?projectId=p%261&offset=0&limit=50&orchestrator=codex'],
    ['requestSessionTranscript', ['a1', 's1', 'p1', 5, 10], 'GET /api/v1/agents/a1/sessions/s1/transcript?projectId=p1&offset=5&limit=10'],
    ['requestSessionSummary', ['a1', 's1', 'p1', 'codex'], 'GET /api/v1/agents/a1/sessions/s1/summary?projectId=p1&orchestrator=codex'],
    ['requestCreateDurable', ['p 1', { name: 'Ada', color: 'indigo' }], 'POST /api/v1/projects/p%201/agents/durable', { name: 'Ada', color: 'indigo' }],
    ['requestWorktreeStatus', ['p1', 'a/1'], 'GET /api/v1/projects/p1/agents/a%2F1/worktree-status'],
    ['requestUndoAgentGrantChange', ['p1', 'a1', 'change-1'], 'POST /api/v1/projects/p1/agents/a1/grants/undo', { historyEntryId: 'change-1' }],
  ])('%s %j', async (name, args, sent, body) => {
    const reply = { as: 'sent' }, send = vi.fn<HostSend>(async () => reply);
    expect(await run(send, name, args)).toBe(reply);
    const [machine, method, path, posted] = send.mock.calls[0];
    expect([machine, `${method} ${path}`, posted]).toEqual([HOST, sent, body]);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each<[keyof Calls, unknown[], string]>([
    ['requestUndoAgentGrantChange', ['p1', 'a1', '../bad'], 'permission change id'],
    ['requestUndoAgentGrantChange', ['p1', '../bad', 'change-1'], 'agentId'],
  ])('%s refuses a bad %3$s before sending', async (name, args, what) => {
    const send = vi.fn<HostSend>(async () => ({}));
    await expect(run(send, name, args)).rejects.toThrow(new Error(`Invalid ${what}`));
    expect(send).not.toHaveBeenCalled();
  });
});

describe('app settings', () => {
  const orchestrators = { settings: { enabled: ['codex'] }, registeredProviders: [], revision: 'r' };
  const theme = { settings: { themeId: 'mocha' }, availableThemes: [], revision: 'r' };
  const headless = { defaultMode: 'headless', projectOverridesById: {}, revision: 'r' };

  /** The answer, and the same one with one field wrong. */
  it.each<[string, string, keyof Calls | null, keyof Calls | null, 'PATCH' | 'POST', object, object]>([
    ['logging settings', '/api/v1/app/logging/settings', 'requestAppLoggingSettings', 'requestSaveAppLoggingSettings', 'PATCH', { settings: {}, revision: 'r' }, { settings: [] }],
    ['theme', '/api/v1/app/theme', 'requestAppTheme', 'requestSaveAppTheme', 'POST', theme, { availableThemes: {} }],
    ['orchestrator settings', '/api/v1/app/orchestrators', 'requestAppOrchestratorSettings', 'requestSaveAppOrchestratorSettings', 'PATCH', orchestrators, { registeredProviders: null }],
    ['orchestrator settings', '/api/v1/app/orchestrators/hook-server', null, 'requestSetAppOrchestratorHookServer', 'POST', orchestrators, { settings: {} }],
    ['headless settings', '/api/v1/app/headless-settings', 'requestAppHeadlessSettings', 'requestSaveAppHeadlessSettings', 'PATCH', headless, { defaultMode: 'other' }],
    ['default access', '/api/v1/app/default-access', 'requestAppDefaultAccess', 'requestSetAppDefaultAccess', 'POST', { level: 'ask', revision: 'r' }, { level: 1 }],
  ])('reads and saves %s at %s', async (what, path, read, save, method, good, wrong) => {
    const change = { expectedRevision: REVISION, some: 'change' };
    let reply: object = good; const send = vi.fn<HostSend>(async () => reply);
    const asks = [read && [read, []] as const, save && [save, [change]] as const].filter(ask => !!ask);
    for (const [name, args] of asks) expect(await run(send, name, [...args])).toEqual(good);
    expect(send.mock.calls).toEqual([...(read ? [[HOST, 'GET', path, undefined]] : []), ...(save ? [[HOST, method, path, change]] : [])]);

    for (const bad of [{ ...good, ...wrong }, { ...good, revision: 1 }]) {
      reply = bad;
      for (const [name, args] of asks) await expect(run(send, name, [...args])).rejects.toThrow(new Error(`Invalid ${what} response`));
    }
    if (save) {
      send.mockClear();
      await expect(run(send, save, [{ ...change, expectedRevision: 'stale' }])).rejects.toThrow(new Error('Invalid expectedRevision'));
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('reads usage, and only for the days usage is kept', async () => {
    let reply: unknown = { usage: [] }; const send = vi.fn<HostSend>(async () => reply), app = appParityCalls(send);
    await expect(app.requestAppUsageSummary(HOST, 7)).rejects.toThrow('Invalid usage summary response');
    reply = { providers: [] };
    expect(await app.requestAppUsageSummary(HOST, 7)).toEqual(reply);
    send.mockClear();
    await expect(app.requestAppUsageSummary(HOST, 30 as never)).rejects.toThrow('days must be 1 or 7');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('what the other computer says about connections', () => {
  const answering = (status: number, body: object) => connectionCalls(async () => ({ status, body: Buffer.from(JSON.stringify(body)) }));
  const save = { instructions: {}, revision: 'rev-1' };

  it.each([
    ['its words for a conflict', 409, 'x'.repeat(500), 'x'.repeat(500)],
    ['only the status for words too long to show', 409, 'x'.repeat(501), '(HTTP 409)'],
    ['only the status for no words', 409, '', '(HTTP 409)'],
    ['only the status for any other refusal', 500, 'Failed at /Users/someone', '(HTTP 500)'],
    ['only the status when it says no', 403, 'Failed at /Users/someone', '(HTTP 403)'],
  ])('shows %s', async (_what, status, message, shown) => {
    const calls = answering(status, { error: 'refused', message });
    const doing = { read: 'reading connection guidance', write: 'saving connection guidance' };
    const expected = (what: string) => new Error(shown.startsWith('(') ? `The other computer refused ${what} ${shown}` : shown);
    await expect(calls.getConnectionGuidance(HOST, 'a1', 'a2')).rejects.toThrow(expected(doing.read));
    await expect(calls.saveConnectionGuidance(HOST, 'a1', 'a2', save)).rejects.toThrow(expected(doing.write));
  });

  it('calls switches unknown, not unchanged, when the request was lost on the way', async () => {
    const request = vi.fn(async () => { throw new Error('socket hang up'); });
    await expect(connectionCalls(request).setDisabledTools(HOST, 'a1', 'gp-1', ['post_bulletin'])).rejects.toMatchObject({
      outcome: 'unknown', message: expect.stringContaining('Check them on the other computer'),
    });
    expect(request).toHaveBeenCalledOnce();
  });
});

it('drops anything a telemetry status adds, at every depth', async () => {
  const destination = {
    id: 'azure', kind: 'azure', label: 'Azure', enabled: true, level: 'standard', preset: 'all', configured: true, active: true, health: { state: 'ok', lastSuccessAt: 5 }, offlineQueue: false,
  };
  const status = {
    exportPaused: false, enabled: true, running: true, destinations: [destination], sampleRate: 1, azure: { configured: true }, otlp: { configured: false, temporality: 'delta' },
    consentAccepted: true, secureStorage: 'available', weakStorageAccepted: false, offlineItems: 0,
  };
  const secret = { connectionString: 'InstrumentationKey=1' };
  const noisy = {
    ...status, ...secret, azure: { ...status.azure, ...secret }, otlp: { ...status.otlp, ...secret },
    destinations: [{ ...destination, ...secret, health: { ...destination.health, ...secret } }],
  };
  expect(await telemetryParityCalls(async () => ({ status: noisy })).requestAppTelemetryStatus(HOST)).toEqual(status);
});
