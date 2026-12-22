import { describe, expect, it, vi } from 'vitest';
import { agentParityCalls } from './annex-agent-parity-client';
import { appParityCalls } from './annex-app-parity-client';
import { connectionCalls } from './annex-connections-client';
import { groupParityCalls } from './annex-group-parity-client';
import {
  absent, answer, bool, checked, count, dictionaryOf, either, hostCalls, listOf, needPage, nullable, num, oneOf, onlyTrue, optional, record, text,
  type HostSend, type Read,
} from './annex-host-call';
import { managedReadCalls } from './annex-managed-reads-client';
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
    ['dictionaryOf', dictionaryOf(text), [{}, { a: 'b' }], [{ a: 'b', c: 1 }, ['a'], 'a', null]],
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
  it.each([[{ offset: -1 }, 'offset'], [{ offset: 1.5 }, 'offset'], [{ limit: 0 }, 'limit'], [{ limit: 51 }, 'limit'], [{ limit: 1.5 }, 'limit']])('refuses the page %o', (page, what) => {
    expect(() => needPage(page, 50)).toThrow(`Invalid ${what}`);
  });
  it('takes a page at its limits, or none', () => {
    for (const page of [undefined, {}, { offset: 0, limit: 1 }, { limit: 50 }]) expect(() => needPage(page, 50)).not.toThrow();
  });
});

const calls = (send: HostSend) => ({ ...agentParityCalls(send), ...managedReadCalls(send), ...groupParityCalls(send), ...appParityCalls(send) });
type Calls = ReturnType<typeof calls>;
const run = (send: HostSend, name: keyof Calls, args: unknown[]) => (calls(send)[name] as (machine: string, ...rest: unknown[]) => Promise<unknown>)(HOST, ...args);

describe('calls whose answer is passed on as sent', () => {
  const scope = { level: 'app', reach: 'local' };

  it.each<[keyof Calls, unknown[], string, unknown?]>([
    ['requestSessionTranscript', ['a 1', 's/1', 'p&1', 0, 50, 'codex'], 'GET /api/v1/agents/a%201/sessions/s%2F1/transcript?projectId=p%261&offset=0&limit=50&orchestrator=codex'],
    ['requestSessionTranscript', ['a1', 's1', 'p1', 5, 10], 'GET /api/v1/agents/a1/sessions/s1/transcript?projectId=p1&offset=5&limit=10'],
    ['requestSessionSummary', ['a1', 's1', 'p1', 'codex'], 'GET /api/v1/agents/a1/sessions/s1/summary?projectId=p1&orchestrator=codex'],
    ['requestCreateDurable', ['p 1', { name: 'Ada', color: 'indigo' }], 'POST /api/v1/projects/p%201/agents/durable', { name: 'Ada', color: 'indigo' }],
    ['requestWorktreeStatus', ['p1', 'a/1'], 'GET /api/v1/projects/p1/agents/a%2F1/worktree-status'],
    ['requestUndoAgentGrantChange', ['p1', 'a1', 'change-1'], 'POST /api/v1/projects/p1/agents/a1/grants/undo', { historyEntryId: 'change-1' }],
    ['requestManagedLibraryParts', ['skill', { offset: 0, limit: 5 }], 'GET /api/v1/app/managed-library/parts?kind=skill&offset=0&limit=5'],
    ['requestManagedLibraryPart', ['part-1'], 'GET /api/v1/app/managed-library/parts/part-1'],
    ['requestManagedLibraryPartConsumers', ['part-1'], 'GET /api/v1/app/managed-library/parts/part-1/consumers'],
    ['requestManagedModelEfforts', ['codex'], 'GET /api/v1/app/managed-library/model-efforts?cli=codex'],
    ['requestManagedProjectTemplates', [], 'GET /api/v1/app/managed-library/project-templates'],
    ['requestManagedProjectGitExcludes', ['p1'], 'GET /api/v1/projects/p1/managed/git-excludes'],
    ['requestManagedProjectParts', ['p1'], 'GET /api/v1/projects/p1/managed/parts'],
    ['requestManagedPreviewDraft', ['p1', { draft: 1 }], 'POST /api/v1/projects/p1/managed/preview-draft', { draft: 1 }],
    ['requestManagedPreview', ['p1', 'a1', { setup: 1 }], 'POST /api/v1/projects/p1/agents/a1/managed/preview', { setup: { setup: 1 } }],
    ['requestManagedPreview', ['p1', 'a1'], 'POST /api/v1/projects/p1/agents/a1/managed/preview', {}],
    ['requestManagedPreviewUnmanage', ['p1', 'a1'], 'GET /api/v1/projects/p1/agents/a1/managed/preview-unmanage'],
    ['requestManagedPreviewConvert', ['p1', 'a1'], 'GET /api/v1/projects/p1/agents/a1/managed/preview-convert'],
    ['requestManagedPersonaCopies', ['p1', 'a1'], 'GET /api/v1/projects/p1/agents/a1/managed/persona-copies'],
    ['requestGroupParityList', [], 'GET /api/v1/group-projects/host-views'],
    ['requestGroupParityList', [{ offset: 1, limit: 2 }], 'GET /api/v1/group-projects/host-views?offset=1&limit=2'],
    ['requestGroupParityScopeOptions', [], 'GET /api/v1/group-projects/scope-options'],
    ['requestGroupParityCoverage', [{ groupProjectId: 'gp_1', limit: 2 }], 'GET /api/v1/group-projects/coverage?groupProjectId=gp_1&limit=2'],
    ['requestGroupParityHostView', ['gp_1'], 'GET /api/v1/group-projects/gp_1/host-view'],
    ['requestGroupParityOperations', ['gp_1'], 'GET /api/v1/group-projects/gp_1/operations'],
    ['requestGroupParityRetentionConfig', ['gp_1'], 'GET /api/v1/group-projects/gp_1/retention'],
    ['requestGroupParityMembers', ['gp_1'], 'GET /api/v1/group-projects/gp_1/membership'],
    ['requestGroupParityRoster', ['gp_1'], 'GET /api/v1/group-projects/gp_1/roster'],
    ['requestGroupParityEstimateTrim', ['gp_1', 5, 10], 'GET /api/v1/group-projects/gp_1/estimate-trim?maxPerTopic=5&maxTotal=10'],
    ['requestGroupParityPreviewAutoJoin', [scope], 'POST /api/v1/group-projects/preview-auto-join', { scope }],
    ['requestGroupParityPreviewAutoJoin', [scope, { autoJoin: true, includeLinkedComputers: false }], 'POST /api/v1/group-projects/preview-auto-join', { scope, options: { autoJoin: true, includeLinkedComputers: false } }],
    ['requestGroupParityDismissRefusals', ['gp_1'], 'POST /api/v1/group-projects/gp_1/dismiss-refusals', {}],
    ['requestGroupParitySaveRetentionConfig', ['gp_1', 5, 10], 'POST /api/v1/group-projects/gp_1/retention', { maxPerTopic: 5, maxTotal: 10 }],
    ['requestGroupParityInjectMessage', ['a1', 'hi'], 'POST /api/v1/group-projects/inject-message', { agentId: 'a1', message: 'hi' }],
    ['requestGroupParityAnswerAutoJoinOffer', ['gp_1', false], 'POST /api/v1/group-projects/gp_1/auto-join-offer', { accept: false }],
    ['requestGroupParitySetOwnGrant', ['gp_1', 'wake', 'off'], 'POST /api/v1/group-projects/gp_1/own-grants', { grant: 'wake', mode: 'off' }],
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
    ['requestManagedLibraryParts', ['nonsense'], 'managed part kind'],
    ['requestManagedLibraryParts', ['skill', { limit: 100_000 }], 'limit'],
    ['requestManagedLibraryPart', ['../bad'], 'managed partId'],
    ['requestManagedLibraryPartConsumers', ['../bad'], 'managed partId'],
    ['requestManagedModelEfforts', ['../bad'], 'cli'],
    ['requestManagedProjectGitExcludes', ['../bad'], 'projectId'],
    ['requestManagedProjectParts', ['../bad'], 'projectId'],
    ['requestManagedPreviewDraft', ['../bad', {}], 'projectId'],
    ['requestManagedPreview', ['p1', '../bad'], 'agentId'],
    ['requestManagedPreviewUnmanage', ['p1', '../bad'], 'agentId'],
    ['requestManagedPreviewConvert', ['../bad', 'a1'], 'projectId'],
    ['requestManagedPersonaCopies', ['p1', '../bad'], 'agentId'],
    ['requestGroupParityList', [{ offset: -1 }], 'offset'],
    ['requestGroupParityCoverage', [{ groupProjectId: '../bad' }], 'groupProjectId'],
    ['requestGroupParityCoverage', [{ limit: 0 }], 'limit'],
    ['requestGroupParityHostView', ['../bad'], 'groupProjectId'],
    ['requestGroupParityEstimateTrim', ['gp_1', 0, 10], 'retention limits'],
    ['requestGroupParitySaveRetentionConfig', ['gp_1', 5, 1.5], 'retention limits'],
    ['requestGroupParitySaveRetentionConfig', ['../bad', 5, 5], 'groupProjectId'],
    ['requestGroupParityPreviewAutoJoin', [{ level: 'nonsense' }], 'scope'],
    ['requestGroupParityPreviewAutoJoin', [scope, { extra: 1 }], 'options'],
    ['requestGroupParityDismissRefusals', ['../bad'], 'groupProjectId'],
    ['requestGroupParityInjectMessage', ['../bad', 'hi'], 'agentId'],
    ['requestGroupParityInjectMessage', ['a1', ''], 'message'],
    ['requestGroupParityInjectMessage', ['a1', 'x'.repeat(10_000_000)], 'message'],
    ['requestGroupParityAnswerAutoJoinOffer', ['gp_1', 'yes'], 'accept'],
    ['requestGroupParitySetOwnGrant', ['gp_1', 'everything', 'off'], 'grant'],
    ['requestGroupParitySetOwnGrant', ['gp_1', 'wake', 'always'], 'mode'],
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
  const sessions = { promptForName: true, projectOverridesById: {}, revision: 'r' };

  /** The answer, and the same one with one field wrong. */
  it.each<[string, string, keyof Calls | null, keyof Calls | null, 'PATCH' | 'POST', object, object]>([
    ['logging settings', '/api/v1/app/logging/settings', 'requestAppLoggingSettings', 'requestSaveAppLoggingSettings', 'PATCH', { settings: {}, revision: 'r' }, { settings: [] }],
    ['theme', '/api/v1/app/theme', 'requestAppTheme', 'requestSaveAppTheme', 'POST', theme, { availableThemes: {} }],
    ['orchestrator settings', '/api/v1/app/orchestrators', 'requestAppOrchestratorSettings', 'requestSaveAppOrchestratorSettings', 'PATCH', orchestrators, { registeredProviders: null }],
    ['orchestrator settings', '/api/v1/app/orchestrators/hook-server', null, 'requestSetAppOrchestratorHookServer', 'POST', orchestrators, { settings: {} }],
    ['headless settings', '/api/v1/app/headless-settings', 'requestAppHeadlessSettings', 'requestSaveAppHeadlessSettings', 'PATCH', headless, { defaultMode: 'other' }],
    ['orchestration settings', '/api/v1/app/orchestration-settings', 'requestAppOrchestrationSettings', 'requestSaveAppOrchestrationSettings', 'PATCH', { settings: { globalHelperCap: 4 }, revision: 'r' }, { settings: { globalHelperCap: '4' } }],
    ['session settings', '/api/v1/app/session-settings', 'requestAppSessionSettings', 'requestSaveAppSessionSettings', 'PATCH', sessions, { promptForName: 'yes' }],
    ['default access', '/api/v1/app/default-access', 'requestAppDefaultAccess', 'requestSetAppDefaultAccess', 'POST', { level: 'ask', revision: 'r' }, { level: 1 }],
    ['experimental settings', '/api/v1/app/experimental-settings', 'requestAppExperimentalSettings', null, 'POST', { settings: {}, unreadable: false, previewEligible: true, revision: 'r' }, { unreadable: 'no' }],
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

  it('reads the update status and usage, and only for the days usage is kept', async () => {
    let reply: unknown = { state: 'idle', currentVersion: '1.0.0' }; const send = vi.fn<HostSend>(async () => reply), app = appParityCalls(send);
    expect(await app.requestAppUpdateStatus(HOST)).toEqual(reply);
    await expect(app.requestAppUsageSummary(HOST, 7)).rejects.toThrow('Invalid usage summary response');
    reply = { providers: [] };
    expect(await app.requestAppUsageSummary(HOST, 7)).toEqual(reply);
    await expect(app.requestAppUpdateStatus(HOST)).rejects.toThrow('Invalid update status response');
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
