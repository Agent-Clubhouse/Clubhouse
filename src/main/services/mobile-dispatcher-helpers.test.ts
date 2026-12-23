import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: vi.fn() }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ getDispatcherPath: vi.fn(() => '/base/dispatcher'), getDispatcherHelpersPath: vi.fn(() => '/base/dispatcher-helpers') }));
vi.mock('./agent-config', () => ({ peekDurableConfigsComplete: vi.fn(async () => ({ agents: [], complete: true })) }));
vi.mock('./disposed-helper-archive', () => ({ archivedHelperIds: vi.fn(async () => ({ ids: new Set(), sessionIds: new Set() })) }));
vi.mock('fs/promises', () => ({ stat: vi.fn(async () => ({})) }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn() }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { getDispatcherAgentId } from './dispatcher/dispatcher-service';
import { listHelpersEverywhere } from './helper-index';
import { agentRegistry } from './agent-registry';
import { peekDurableConfigsComplete } from './agent-config';
import { archivedHelperIds } from './disposed-helper-archive';
import { stat } from 'fs/promises';
import { LABEL_DESCRIPTION_MAX, LABEL_NAME_MAX, TITLE_MAX, dispatcherHelperTitle, isKnownHelperId, _resetDispatcherHelperIdentityForTest, dispatcherHelperIdentity, dispatcherHelperLabel, oldestPermissionEvent, runningDispatcherHelpers } from './mobile-dispatcher-helpers';

const entry = (id: string, over: Record<string, unknown> = {}, controllerHelper = true) =>
  ({ projectPath: '/base/dispatcher', config: { id, name: `named-${id}`, ...over }, ...(controllerHelper && { controllerHelper }) });

describe('Dispatcher helper rows (#5685)', () => {
  beforeEach(() => {
    vi.mocked(getDispatcherAgentId).mockReturnValue('controller');
    vi.mocked(agentRegistry.get).mockImplementation(((id: string) => (id.startsWith('live') ? { orchestrator: 'claude-code' } : undefined)) as never);
  });

  it('lists only running, undisposed helpers of the Dispatcher controller', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValue([
      entry('live_a'),
      entry('live_flagged_on_config', { controllerHelper: true }, false),
      entry('stopped_b'),
      entry('live_disposed', { disposedAt: '2026-12-11T00:00:00.000Z' }),
      entry('live_project_helper', {}, false),
    ] as never);
    expect(await runningDispatcherHelpers()).toEqual([{ id: 'live_a', name: 'named-live_a' }, { id: 'live_flagged_on_config', name: 'named-live_flagged_on_config' }]);
    expect(listHelpersEverywhere).toHaveBeenCalledWith('/base/dispatcher', 'controller');
  });

  it('lists none when the helper index cannot be read', async () => {
    vi.mocked(listHelpersEverywhere).mockRejectedValue(Object.assign(new Error('unreadable'), { code: 'EACCES' }));
    expect(await runningDispatcherHelpers()).toEqual([]);
  });

  it('lists nothing without a Dispatcher controller', async () => {
    vi.mocked(getDispatcherAgentId).mockReturnValue(null);
    vi.mocked(listHelpersEverywhere).mockClear();
    expect(await runningDispatcherHelpers()).toEqual([]);
    expect(listHelpersEverywhere).not.toHaveBeenCalled();
  });

  it('labels the row as the Dispatcher asking, bounded, never naming the helper, with a fallback name', () => {
    const request = { requestId: 'r', agentId: 'h_7', toolName: 'Bash', createdAt: 1, timeoutMs: 1 };
    const helper = { id: 'h_7', name: 'Scout Riley' };
    expect(dispatcherHelperLabel('Navi', { ...request, message: 'Model research' }, helper)).toBe('Navi needs approval: Model research');
    expect(dispatcherHelperLabel('Navi', request, helper)).toBe('Navi needs approval: Bash');
    expect(dispatcherHelperLabel('Navi', undefined, helper)).toBe('Navi is working');
    const scrubbed = dispatcherHelperLabel('Navi', { ...request, message: 'SCOUT RILEY asks: run h_7 tests' }, helper);
    expect(scrubbed).toBe('Navi needs approval: asks: run tests');
    expect(scrubbed.toLowerCase()).not.toContain('scout riley');
    expect(scrubbed).not.toContain('h_7');
    for (const missing of [null, undefined, '', ' \n ']) expect(dispatcherHelperLabel(missing, undefined, helper)).toBe('Dispatcher is working');
    const long = dispatcherHelperLabel('N'.repeat(200), { ...request, message: `a\u2028b ${'y'.repeat(300)}` }, helper);
    const [who, what] = long.split(' needs approval: ');
    expect(who).toHaveLength(LABEL_NAME_MAX);
    expect(what.length).toBeLessThanOrEqual(LABEL_DESCRIPTION_MAX);
    expect(what.startsWith('a b y')).toBe(true);
    expect(what.endsWith('…')).toBe(true);
  });

  it.each([
    ['a control character inside the name', 'Riley\u0007Scout wants the logs'],
    ['a line break inside the name', 'Riley\nScout wants the logs'],
    ['zero-width and format characters', 'Ri​ley⁠ Sc﻿out‍ wants the logs'],
    ['doubled spacing', 'Riley  Scout wants the logs'],
    ['a hyphen join', 'Riley-Scout wants the logs'],
    ['no separator', 'RileyScout wants the logs'],
    ['the slug in a path', 'riley-scout wants the logs'],
    ['a partial first token', 'Riley wants the logs'],
    ['full-width letters', 'Ｒｉｌｅｙ Scout wants the logs'],
  ])('never shows the helper name through %s', (_label, message) => {
    const helper = { id: 'h_9', name: 'Riley Scout' };
    const request = { requestId: 'r', agentId: 'h_9', toolName: 'Bash', createdAt: 1, timeoutMs: 1, message };
    for (const text of [dispatcherHelperLabel('Navi', request, helper), dispatcherHelperTitle(request, helper)]) {
      expect(text.toLowerCase().replace(/[^a-z]/g, '')).not.toMatch(/riley|scout/);
      expect(text).toMatch(/wants the logs$/);
    }
  });

  it('removes a short name only as a word, and a long name even inside a slug', () => {
    const base = { requestId: 'r', agentId: 'h_1', toolName: 'Bash', createdAt: 1, timeoutMs: 1 };
    expect(dispatcherHelperTitle({ ...base, message: 'Al wants to install deps' }, { id: 'h_1', name: 'Al' })).toBe('wants to install deps');
    expect(dispatcherHelperTitle({ ...base, message: 'run pytest' }, { id: 'h_1', name: 'Tests' })).toBe('run pytest');
    const slug = dispatcherHelperTitle({ ...base, message: 'push wt-rileyscout2 and riley_scout-v2' }, { id: 'h_1', name: 'Riley Scout' });
    expect(slug.toLowerCase()).not.toMatch(/riley|scout/);
    expect(slug.startsWith('push wt-')).toBe(true);
  });

  it('clips by code points, never splitting a surrogate pair', () => {
    const helper = { id: 'h_1', name: 'Riley Scout' };
    const label = dispatcherHelperLabel(`${'N'.repeat(LABEL_NAME_MAX - 2)}\u{1F600}xx`, undefined, helper);
    expect(label).toBe(`${'N'.repeat(LABEL_NAME_MAX - 2)}\u{1F600}… is working`);
    expect(label).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    const title = dispatcherHelperTitle({ requestId: 'r', agentId: 'h_1', toolName: 'Bash', createdAt: 1, timeoutMs: 1, message: `${'t'.repeat(TITLE_MAX - 2)}\u{1F600}more` }, helper);
    expect(Array.from(title)).toHaveLength(TITLE_MAX);
    expect(title.endsWith('\u{1F600}…')).toBe(true);
  });

  it('normalizes and bounds the event title, and trims what a removal leaves', () => {
    const helper = { id: 'h_9', name: 'Riley Scout' };
    const base = { requestId: 'r', agentId: 'h_9', toolName: 'Bash', createdAt: 1, timeoutMs: 1 };
    expect(dispatcherHelperTitle({ ...base, message: `Run\u0000 ${'z'.repeat(500)}` }, helper)).toHaveLength(TITLE_MAX);
    expect(dispatcherHelperTitle({ ...base, message: 'Riley Scout (h_9): read .env' }, helper)).toBe('read .env');
    expect(dispatcherHelperTitle({ ...base, message: '[Riley Scout]' }, helper)).toBe('Bash');
  });

  it('builds the event from the oldest request only, its title never naming the helper', () => {
    expect(oldestPermissionEvent('h', null, [{ requestId: 'n', agentId: 'h', toolName: 'Bash', createdAt: 1, timeoutMs: 1, message: 'Riley Scout: run it' }], 'riley scout')?.data.title).toBe('run it');
    const base = { toolName: 'Bash', timeoutMs: 1 };
    const event = oldestPermissionEvent('h', 's1', [
      { ...base, requestId: 'newer', agentId: 'h', createdAt: 20, toolInput: { command: 'b' } },
      { ...base, requestId: 'other-agent', agentId: 'x', createdAt: 1 },
      { ...base, requestId: 'oldest', agentId: 'h', createdAt: 10, toolInput: { command: 'a' }, message: 'Run the tests', reason: { summary: 'Matches a rule' } },
    ]);
    expect(event).toMatchObject({ type: 'permission_request', agentId: 'h', sessionId: 's1', ts: 10,
      data: { requestId: 'oldest', title: 'Run the tests', toolName: 'Bash', rawInput: { command: 'a' }, reason: { summary: 'Matches a rule' } } });
    expect(oldestPermissionEvent('h', null, [])).toBeUndefined();
  });

  describe('helper identity', () => {
    beforeEach(() => { _resetDispatcherHelperIdentityForTest(); });

    it('reads ids and session ids from the controller-helper store only', async () => {
      vi.mocked(peekDurableConfigsComplete).mockResolvedValue({ complete: true, agents: [
        { id: 'h1', lastSessionId: 'cli-1', sessionHistory: [{ sessionId: 'cli-0', startedAt: '' }] },
        { id: 'h2', disposedAt: '2026-12-11T00:00:00.000Z' },
      ] } as never);
      const live = vi.fn((id: string) => (id === 'h1' ? 'chat-1' : null));
      const identity = await dispatcherHelperIdentity(live);
      expect(peekDurableConfigsComplete).toHaveBeenCalledWith('/base/dispatcher-helpers');
      expect([...identity.ids].sort()).toEqual(['h1', 'h2']);
      expect([...identity.sessionIds].sort()).toEqual(['chat-1', 'cli-0', 'cli-1']);
    });

    it('says synchronously whether an id is a remembered helper', async () => {
      expect(isKnownHelperId('h_known')).toBe(false);
      vi.mocked(peekDurableConfigsComplete).mockResolvedValueOnce({ complete: true, agents: [{ id: 'h_known' }] } as never);
      await dispatcherHelperIdentity();
      expect(isKnownHelperId('h_known')).toBe(true);
    });

    it('keeps a helper known after its record is removed', async () => {
      vi.mocked(peekDurableConfigsComplete).mockResolvedValueOnce({ complete: true, agents: [{ id: 'gone', lastSessionId: 'cli-gone' }] } as never);
      await dispatcherHelperIdentity();
      vi.mocked(peekDurableConfigsComplete).mockResolvedValueOnce({ complete: true, agents: [] });
      const identity = await dispatcherHelperIdentity();
      expect(identity.ids.has('gone')).toBe(true);
      expect(identity.sessionIds.has('cli-gone')).toBe(true);
    });

    it('knows an archived helper it has never seen, and throws when the archive can\'t be read', async () => {
      vi.mocked(archivedHelperIds).mockResolvedValueOnce({ ids: new Set(['archived']), sessionIds: new Set(['cli-archived']) });
      const identity = await dispatcherHelperIdentity();
      expect(archivedHelperIds).toHaveBeenCalledWith('/base/dispatcher-helpers');
      expect([identity.ids.has('archived'), identity.sessionIds.has('cli-archived')]).toEqual([true, true]);
      vi.mocked(archivedHelperIds).mockRejectedValueOnce(new Error('archive unreadable'));
      await expect(dispatcherHelperIdentity()).rejects.toThrow('archive unreadable');
    });

    it('remembers helpers listed for agent state, and throws when the store is unreadable', async () => {
      vi.mocked(listHelpersEverywhere).mockResolvedValue([entry('live_listed')] as never);
      await runningDispatcherHelpers();
      vi.mocked(peekDurableConfigsComplete).mockResolvedValueOnce({ complete: true, agents: [] });
      expect((await dispatcherHelperIdentity()).ids.has('live_listed')).toBe(true);
      vi.mocked(peekDurableConfigsComplete).mockRejectedValueOnce(new Error('unreadable'));
      await expect(dispatcherHelperIdentity()).rejects.toThrow('unreadable');
    });

    it('throws for a store that is there but unreadable, and reads a missing store as empty', async () => {
      vi.mocked(peekDurableConfigsComplete).mockResolvedValue({ complete: false, agents: [] });
      vi.mocked(stat).mockResolvedValueOnce({} as never);
      await expect(dispatcherHelperIdentity()).rejects.toThrow('unreadable');
      vi.mocked(stat).mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'EACCES' }));
      await expect(dispatcherHelperIdentity()).rejects.toThrow('unreadable');
      vi.mocked(stat).mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
      expect((await dispatcherHelperIdentity()).ids.size).toBe(0);
      vi.mocked(peekDurableConfigsComplete).mockResolvedValue({ complete: true, agents: [] });
    });
  });
});
