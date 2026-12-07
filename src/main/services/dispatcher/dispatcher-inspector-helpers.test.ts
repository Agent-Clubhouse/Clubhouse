import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { DurableAgentConfig } from '../../../shared/types';
import { DISPATCHER_DEBUG_FLAG } from '../../../shared/types';

const h = vi.hoisted(() => ({
  userData: '',
  isPackaged: true,
  version: '0.43.0-beta.8',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', async (importActual) => ({
  ...(await importActual<typeof import('electron')>()),
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  app: {
    getPath: () => h.userData,
    get isPackaged() { return h.isPackaged; },
    getVersion: () => h.version,
    getName: () => 'clubhouse-test',
    on: () => {},
  },
  ipcMain: {
    handle: vi.fn((ch: string, fn: (...args: unknown[]) => unknown) => {
      h.handlers.set(ch, fn);
    }),
  },
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-service', () => ({
  getDispatcherRoleAgent: () => null,
}));
vi.mock('../helper-index', () => ({
  listHelpersEverywhere: vi.fn(async () => []),
}));

import { IPC } from '../../../shared/ipc-channels';
import { resetAllSettingsStoresForTests } from '../settings-store';
import { ScribeStore } from '../scribe/scribe-store';
import {
  _clearTrackedScribePassHelpersForTesting,
  isTrackedScribePassHelper,
  markScribePassHelper,
} from '../scribe/scribe-helper-tracker';
import { registerDispatcherInspectorHandlers } from '../../ipc/dispatcher-inspector-handlers';
import {
  inspectHelpers,
  inspectScribeDetail,
  InspectorError,
  MAX_PASS_HELPERS_LISTED,
  RECENT_DISPOSED_HELPER_WINDOW_MS,
  type InspectorContext,
  type InspectorHelperSourceEntry,
} from './dispatcher-inspector';

function helperEntry(
  over: Partial<DurableAgentConfig> & { id: string; name: string },
  opts: { running?: boolean; runningProvider?: string | null; startedAt?: number | null } = {},
): InspectorHelperSourceEntry {
  return {
    controllerHelper: true,
    running: opts.running ?? false,
    runningProvider: opts.runningProvider ?? null,
    startedAt: opts.startedAt ?? null,
    config: {
      color: 'cyan',
      createdAt: '2026-12-05T10:00:00.000Z',
      parentAgentId: 'controller-1',
      controllerHelper: true,
      ...over,
    },
  };
}

function writeUserData(name: string, value: unknown): void {
  fs.writeFileSync(path.join(h.userData, name), typeof value === 'string' ? value : JSON.stringify(value));
  resetAllSettingsStoresForTests();
}

describe('Dispatcher inspector controller helpers & scribes (#4757)', () => {
  let baseDir: string;
  let store: ScribeStore;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-scribe-debug-store-'));
    store = new ScribeStore({ baseDir, now: () => 1_700_000_000_000 });
    h.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-scribe-debug-gate-'));
    h.isPackaged = true;
    h.version = '0.43.0-beta.8';
    h.handlers.clear();
    resetAllSettingsStoresForTests();
  });

  afterEach(() => {
    _clearTrackedScribePassHelpersForTesting();
    resetAllSettingsStoresForTests();
    removeTestTempDirSync(baseDir);
    removeTestTempDirSync(h.userData);
  });

  function makeContext(
    entries: InspectorHelperSourceEntry[],
    runningIds: ReadonlySet<string> = new Set(),
    opts: { now?: () => number; onGetCounts?: () => void } = {},
  ): InspectorContext {
    return {
      folders: { work: path.join(baseDir, 'dispatcher'), chat: path.join(baseDir, 'dispatcher-chat') },
      memoryRoot: path.join(baseDir, 'dispatcher', 'memory'),
      providers: [],
      session: () => ({ saved: null, running: null, startedAt: null }),
      now: opts.now ?? (() => Date.parse('2026-12-05T08:45:00.000Z')),
      listControllerHelpers: async () => entries,
      scribeData: {
        listScribes: () => store.listScribes(),
        getScribe: (id) => store.getScribe(id),
        getOpenFindingsCount: (id) => store.getOpenFindingsCount(id),
        getCounts: (id) => {
          opts.onGetCounts?.();
          return store.getScribeRecordCounts(id);
        },
        readRecentEpisodes: async (id, limit) => (await store.readEpisodes({ scribeId: id, limit, order: 'desc' })).items,
        isAgentRunning: (id) => runningIds.has(id),
        isTrackedScribePassHelper,
      },
    };
  }

  it('lists generic controller helpers and scribes separately, matches pass helpers, and reads real counts and spend', async () => {
    await store.registerScribe({
      id: 'wave-watch',
      title: 'Release wave watch',
      status: 'active',
      helperAgentId: 'pass_2',
      cursor: 12,
      brief: 'Watch agents during release wave for stalls.',
      goals: ['Catch unanswered questions', 'Track retry loops'],
      expiresAt: '2026-12-06T18:00:00.000Z',
      provider: 'codex-cli',
      model: 'gpt-5-mini',
      effort: 'low',
    });
    const baseMetadata = {
      provider: 'claude-code',
      model: 'sonnet',
      canonicalModelId: null,
      effort: 'medium',
      contextWindow: { choice: null, usableTokens: null, compactAtTokens: null, usedTokens: null },
      routingMode: 'explicit' as const,
      routingReason: null,
    };
    const emptyUsage = {
      input: null,
      cachedInput: null,
      cacheWrite: null,
      output: null,
      reasoning: null,
      source: null,
      dedup: null,
      scope: null,
      completeness: null,
      durationMs: null,
    };
    await store.appendRawEvent('wave-watch', {
      seq: 1,
      ts: 1_700_000_000_001,
      type: 'turn.ended',
      agentId: 'a1',
      parentAgentId: null,
      projectId: 'p1',
      machineId: 'local',
      metadata: baseMetadata,
      matchedRegistrationIds: ['wave-watch'],
      via: 'chat',
      outcome: 'completed',
      usage: emptyUsage,
    });
    await store.appendRawEvent('wave-watch', {
      seq: 2,
      ts: 1_700_000_000_002,
      type: 'turn.ended',
      agentId: 'a1',
      parentAgentId: null,
      projectId: 'p1',
      machineId: 'local',
      metadata: baseMetadata,
      matchedRegistrationIds: ['wave-watch'],
      via: 'chat',
      outcome: 'failed',
      usage: emptyUsage,
    });
    await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'wave-watch',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: 'First pass saw one completed turn.',
      observedCounts: { turns: 1 },
      openThreads: ['Monitor waiting agent'],
      evidenceRefs: [{ eventSeq: 1 }],
      findingIds: [],
      workingNotes: 'Pass 1 saw zero blockers.',
    });
    await store.emitFinding({
      scribeId: 'wave-watch',
      severity: 'warning',
      category: 'stall',
      confidence: 'hypothesis',
      sampleSize: 1,
      title: 'Agent waiting on question',
      summary: 'Agent a1 has been waiting for input.',
      evidenceRefs: [{ eventSeq: 2 }],
    });
    // Record spend with absent reasoningTokens (must remain null, never 0)
    await store.recordScribeSpend('wave-watch', { inputTokens: 800, outputTokens: 200, turns: 2 });

    let getCountsCalls = 0;
    const ctx = makeContext([
      helperEntry(
        { id: 'generic_disposed', name: 'old-check', orchestrator: 'claude-code', model: 'sonnet', createdAt: '2026-12-05T08:00:00.000Z', disposedAt: '2026-12-05T08:30:00.000Z' },
        { running: false },
      ),
      helperEntry(
        { id: 'generic_live', name: 'ci-triage', orchestrator: 'claude-code', model: 'opus', effort: 'high', targetProjectPath: '/repos/app', createdAt: '2026-12-05T09:00:00.000Z' },
        { running: true, runningProvider: 'claude-code', startedAt: 10_000 },
      ),
      helperEntry(
        { id: 'pass_1', name: 'scribe-wave-watch-p1', scribe: true, orchestrator: 'codex-cli', model: 'gpt-5-mini', createdAt: '2026-12-05T09:10:00.000Z', disposedAt: '2026-12-05T09:12:00.000Z' },
        { running: false },
      ),
      helperEntry(
        { id: 'pass_2', name: 'scribe-wave-watch-p2', scribe: true, orchestrator: 'codex-cli', model: 'gpt-5-mini', effort: 'low', createdAt: '2026-12-05T09:30:00.000Z' },
        { running: true, runningProvider: 'codex-cli', startedAt: 20_000 },
      ),
    ], new Set(['generic_live', 'pass_2']), {
      now: () => Date.parse('2026-12-05T08:45:00.000Z'),
      onGetCounts: () => { getCountsCalls++; },
    });

    const listing = await inspectHelpers(ctx);
    // Polled inspectHelpers never scans raw/episode JSONL tiers (zero getCounts calls).
    expect(getCountsCalls).toBe(0);
    // Running helper sorted before recent disposed helper; scribe pass helpers excluded from generic helpers.
    expect(listing.helpers.map((x) => [x.agentId, x.status])).toEqual([
      ['generic_live', 'running'],
      ['generic_disposed', 'disposed'],
    ]);
    expect(listing.helpers[0]).toMatchObject({
      name: 'ci-triage',
      provider: 'claude-code',
      model: 'opus',
      effort: 'high',
      targetProjectPath: '/repos/app',
      startedAt: 10_000,
    });

    expect(listing.scribes).toHaveLength(1);
    expect(listing.scribes[0]).toMatchObject({
      scribeId: 'wave-watch',
      title: 'Release wave watch',
      status: 'active',
      running: true,
      activeHelperAgentId: 'pass_2',
      latestHelperAgentId: 'pass_2',
      openFindingsCount: 1,
      cursor: 12,
      brief: 'Watch agents during release wave for stalls.',
      goals: ['Catch unanswered questions', 'Track retry loops'],
      workingNotes: 'Pass 1 saw zero blockers.',
      spend: {
        inputTokens: 800,
        outputTokens: 200,
        cachedInputTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        turns: 2,
      },
    });
    expect(listing.scribes[0].rawEventCount).toBeUndefined();
    expect(listing.scribes[0].episodeCount).toBeUndefined();

    // Full raw/episode counts are computed on demand in inspectScribeDetail only.
    const detail = await inspectScribeDetail(ctx, 'wave-watch');
    expect(getCountsCalls).toBe(1);
    expect(detail.scribe.rawEventCount).toBe(2);
    expect(detail.scribe.episodeCount).toBe(1);
    expect(detail.recentEpisodes).toHaveLength(1);
    expect(detail.recentEpisodes[0]).toMatchObject({
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: 'First pass saw one completed turn.',
    });
    expect(detail.passHelpers.map((p) => [p.agentId, p.pass, p.status])).toEqual([
      ['pass_2', 2, 'running'],
      ['pass_1', 1, 'disposed'],
    ]);
  });

  it('filters disposed generic helpers outside the 30-minute recency window while keeping live and recent rows', async () => {
    const nowMs = Date.parse('2026-12-05T12:00:00.000Z');
    const ctx = makeContext([
      helperEntry({ id: 'h_running', name: 'live-helper', createdAt: '2026-12-05T09:00:00.000Z' }, { running: true }),
      helperEntry({ id: 'h_sleeping', name: 'idle-helper', createdAt: '2026-12-05T09:00:00.000Z' }, { running: false }),
      helperEntry({
        id: 'h_recent',
        name: 'recent-disposed',
        createdAt: '2026-12-05T11:20:00.000Z',
        disposedAt: new Date(nowMs - (RECENT_DISPOSED_HELPER_WINDOW_MS - 60_000)).toISOString(),
      }),
      helperEntry({
        id: 'h_boundary',
        name: 'boundary-disposed',
        createdAt: '2026-12-05T11:15:00.000Z',
        disposedAt: new Date(nowMs - RECENT_DISPOSED_HELPER_WINDOW_MS).toISOString(),
      }),
      helperEntry({
        id: 'h_stale',
        name: 'stale-disposed',
        createdAt: '2026-12-05T10:00:00.000Z',
        disposedAt: new Date(nowMs - RECENT_DISPOSED_HELPER_WINDOW_MS - 1_000).toISOString(),
      }),
    ], new Set(['h_running']), { now: () => nowMs });

    const listing = await inspectHelpers(ctx);
    expect(listing.helpers.map((h) => h.agentId)).toEqual([
      'h_running',
      'h_sleeping',
      'h_recent',
      'h_boundary',
    ]);
  });

  it('caps passHelpers in inspectScribeDetail at MAX_PASS_HELPERS_LISTED newest first and marks passHelpersTruncated', async () => {
    await store.registerScribe({
      id: 'many-passes',
      title: 'Long watch',
      status: 'active',
      brief: 'Watch long run.',
    });
    const total = MAX_PASS_HELPERS_LISTED + 12;
    const entries: InspectorHelperSourceEntry[] = [];
    const baseMs = Date.parse('2026-12-05T00:00:00.000Z');
    for (let i = 1; i <= total; i++) {
      const isRunning = i === total;
      entries.push(helperEntry(
        {
          id: `p_${i}`,
          name: `scribe-many-passes-p${i}`,
          scribe: true,
          createdAt: new Date(baseMs + i * 60_000).toISOString(),
          ...(isRunning ? {} : { disposedAt: new Date(baseMs + i * 60_000 + 30_000).toISOString() }),
        },
        { running: isRunning },
      ));
    }
    const ctx = makeContext(entries, new Set([`p_${total}`]));
    const detail = await inspectScribeDetail(ctx, 'many-passes');
    expect(detail.passHelpers).toHaveLength(MAX_PASS_HELPERS_LISTED);
    expect(detail.passHelpersTruncated).toBe(true);
    expect(detail.passHelpers[0]).toMatchObject({ agentId: `p_${total}`, pass: total, status: 'running' });
    expect(detail.passHelpers[1]).toMatchObject({ agentId: `p_${total - 1}`, pass: total - 1, status: 'disposed' });
    expect(detail.passHelpers[MAX_PASS_HELPERS_LISTED - 1]).toMatchObject({
      agentId: `p_${total - MAX_PASS_HELPERS_LISTED + 1}`,
      pass: total - MAX_PASS_HELPERS_LISTED + 1,
    });
  });

  it('surfaces orphaned scribe helpers without a ScribeRecord and rejects invalid/missing scribeIds', async () => {
    const ctx = makeContext([
      helperEntry({ id: 'orphan_scribe', name: 'manual-scribe', scribe: true, orchestrator: 'codex-cli', model: 'gpt-5-mini' }, { running: true }),
    ]);

    const listing = await inspectHelpers(ctx);
    expect(listing.helpers).toEqual([]);
    expect(listing.scribes).toHaveLength(1);
    expect(listing.scribes[0]).toMatchObject({
      scribeId: 'orphan_scribe',
      title: 'manual-scribe',
      running: true,
      latestHelperAgentId: 'orphan_scribe',
    });

    const detail = await inspectScribeDetail(ctx, 'orphan_scribe');
    expect(detail.scribe.scribeId).toBe('orphan_scribe');
    expect(detail.recentEpisodes).toEqual([]);

    await expect(inspectScribeDetail(ctx, '../escape')).rejects.toThrow(InspectorError);
    await expect(inspectScribeDetail(ctx, 'does-not-exist')).rejects.toThrow('dispatcher_inspector:missing');
  });

  it('classifies active helpers tracked by scribe-helper-tracker as scribe pass helpers even before config flags settle', async () => {
    await store.registerScribe({
      id: 'tracker-watch',
      title: 'Tracker watch',
      status: 'active',
      brief: 'Watch agents.',
    });
    markScribePassHelper('tracked_pass_1');
    const ctx = makeContext([
      helperEntry({ id: 'tracked_pass_1', name: 'scribe-tracker-watch-p1', orchestrator: 'codex-cli', model: 'gpt-5-mini' }, { running: false }),
      helperEntry({ id: 'plain_generic', name: 'research-helper', orchestrator: 'claude-code', model: 'sonnet' }, { running: true }),
    ]);

    const listing = await inspectHelpers(ctx);
    expect(listing.helpers.map((x) => x.agentId)).toEqual(['plain_generic']);
    expect(listing.scribes).toHaveLength(1);
    expect(listing.scribes[0]).toMatchObject({
      scribeId: 'tracker-watch',
      running: true,
      activeHelperAgentId: 'tracked_pass_1',
      latestHelperAgentId: 'tracked_pass_1',
    });
  });

  it('fails closed in stable packaged builds for INSPECT_HELPERS and INSPECT_SCRIBE_DETAIL even when dispatcherDebug is saved true', async () => {
    h.isPackaged = true;
    h.version = '0.43.0';
    writeUserData('update-settings.json', { autoUpdate: false, previewChannel: false, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    writeUserData('experimental-settings.json', { [DISPATCHER_DEBUG_FLAG]: true });

    const { createMockHostEvent, installTestHostEntryUrl } = await import('../../ipc/__test-utils__/mock-host-event');
    installTestHostEntryUrl();
    registerDispatcherInspectorHandlers();
    const helpersHandler = h.handlers.get(IPC.DISPATCHER.INSPECT_HELPERS)!;
    const scribeDetailHandler = h.handlers.get(IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL)!;

    await expect(Promise.resolve(helpersHandler(createMockHostEvent()))).rejects.toThrow('dispatcher_inspector:debug_off');
    await expect(Promise.resolve(scribeDetailHandler(createMockHostEvent(), 'wave-watch'))).rejects.toThrow('dispatcher_inspector:debug_off');
  });
});
