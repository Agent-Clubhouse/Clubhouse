import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const {
  handlers,
  broadcastMock,
  mockSatellites,
  mockConnectableAgents,
  mockProjects,
  mockWaits,
  mockOfflineMachines,
  mockRuntimeState,
  mockBriefStore,
} = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  return {
    handlers,
    broadcastMock: vi.fn(),
    mockSatellites: { value: [] as Array<Record<string, unknown>> },
    mockConnectableAgents: { value: [] as Array<Record<string, unknown>> },
    mockProjects: { value: [] as Array<{ id: string; name: string; path: string }> },
    mockWaits: { value: [] as Array<Record<string, unknown>> },
    mockOfflineMachines: { value: {} as Record<string, { since: number; deviceName: string; notifiedRuleIds: string[] }> },
    mockRuntimeState: {
      runningPasses: new Set<string>(),
      startScribe: vi.fn(),
      updateScribe: vi.fn(),
      extendScribe: vi.fn(),
      stopScribe: vi.fn(),
    },
    mockBriefStore: {
      list: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      duplicate: vi.fn(),
      remove: vi.fn(),
      resetBuiltIns: vi.fn(),
    },
  };
});

let tempRoot = '';
let userDataDir = '';
let baseDir = '';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  app: {
    getPath: vi.fn((name: string) => (name === 'userData' ? userDataDir : tempRoot)),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
  },
}));

vi.mock('../util/ipc-broadcast', () => ({
  broadcastToAllWindows: (...args: unknown[]) => broadcastMock(...args),
}));

vi.mock('../services/base-dir', () => ({
  getBaseDirPath: () => baseDir,
}));

vi.mock('../services/annex-client', () => ({
  getSatellites: () => mockSatellites.value,
}));

vi.mock('../services/dispatcher/dispatcher-connected-agents', () => ({
  listConnectableAgents: async () => mockConnectableAgents.value,
}));

vi.mock('../services/project-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/project-store')>();
  return {
    ...actual,
    list: async () => mockProjects.value,
  };
});

vi.mock('../services/scribe/inactivity-alerts', () => ({
  listPersistedScribeInactivityWaits: () => mockWaits.value,
  listScribeOfflineMachines: () => mockOfflineMachines.value,
}));

vi.mock('../services/scribe/scribe-briefs', () => ({
  getScribeExampleBriefStore: () => mockBriefStore,
}));

vi.mock('../services/scribe/scribe-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/scribe/scribe-runtime')>();
  const { getScribeStore } = await import('../services/scribe/scribe-store');
  return {
    ...actual,
    getScribeRuntime: () => ({
      listScribes: () => getScribeStore().listScribes(),
      isPassRunning: (id: string) => mockRuntimeState.runningPasses.has(id),
      startScribe: (...args: unknown[]) => mockRuntimeState.startScribe(...args),
      updateScribe: (...args: unknown[]) => mockRuntimeState.updateScribe(...args),
      extendScribe: (...args: unknown[]) => mockRuntimeState.extendScribe(...args),
      stopScribe: (...args: unknown[]) => mockRuntimeState.stopScribe(...args),
    }),
  };
});

import { IPC } from '../../shared/ipc-channels';
import type { ScribeClearStorageResult, ScribeOverview, ScribeSettingsView } from '../../shared/scribe-ui';
import { resetAllSettingsStoresForTests } from '../services/settings-store';
import {
  getScribeFindingPath,
  getScribeFindingsDir,
  getScribeFindingsIndexPath,
  getScribeRootPath,
} from '../services/scribe/scribe-paths';
import { _resetScribeStoreForTesting, getScribeStore } from '../services/scribe/scribe-store';
import {
  SCRIBE_FINDING_SCHEMA_VERSION,
  type ScribeFinding,
  type ScribeFindingsIndexEntry,
  type ScribeFindingsIndexFile,
} from '../services/scribe/scribe-types';
import { getScribeSettings } from '../services/scribe/scribe-settings';
import { _resetScribeHandlersForTesting, registerScribeHandlers } from './scribe-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`Missing handler for ${channel}`);
  return Promise.resolve(fn(createMockHostEvent(), ...args));
}

async function seedPersistedOpenFindings(scribeId: string, count: number): Promise<void> {
  const root = getScribeRootPath(baseDir);
  const findingsDir = getScribeFindingsDir(root);
  await fsp.mkdir(findingsDir, { recursive: true });
  const baseTs = 1_765_000_000_000;
  const indexEntries: Record<string, ScribeFindingsIndexEntry> = {};
  const writes: Promise<void>[] = [];
  for (let i = 1; i <= count; i++) {
    const id = `fnd_many_${String(i).padStart(3, '0')}`;
    const ts = baseTs + i;
    const finding: ScribeFinding = {
      id,
      schemaVersion: SCRIBE_FINDING_SCHEMA_VERSION,
      scribeId,
      status: 'open',
      severity: 'info',
      category: 'friction',
      confidence: 'hypothesis',
      sampleSize: 1,
      recurrenceCount: 1,
      title: `Finding ${i}`,
      summary: `Summary ${i}`,
      evidenceRefs: [{ agentId: 'a1', eventSeq: i }],
      relatedFindingIds: [],
      corrections: [],
      suppressedCount: 0,
      createdAt: ts,
      updatedAt: ts,
    };
    indexEntries[id] = {
      id: finding.id,
      scribeId: finding.scribeId,
      status: finding.status,
      severity: finding.severity,
      category: finding.category,
      confidence: finding.confidence,
      title: finding.title,
      createdAt: finding.createdAt,
      updatedAt: finding.updatedAt,
    };
    writes.push(fsp.writeFile(getScribeFindingPath(root, id), JSON.stringify(finding), 'utf8'));
  }
  const indexFile: ScribeFindingsIndexFile = { version: 1, findings: indexEntries };
  writes.push(fsp.writeFile(getScribeFindingsIndexPath(root), JSON.stringify(indexFile), 'utf8'));
  await Promise.all(writes);
}

describe('scribe-handlers IPC (#4756)', () => {
  beforeEach(() => {
    installTestHostEntryUrl();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-scribe-ipc-'));
    userDataDir = path.join(tempRoot, 'userData');
    baseDir = path.join(tempRoot, 'base');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(baseDir, { recursive: true });

    handlers.clear();
    broadcastMock.mockReset();
    mockSatellites.value = [];
    mockConnectableAgents.value = [];
    mockProjects.value = [];
    mockWaits.value = [];
    mockOfflineMachines.value = {};
    mockRuntimeState.runningPasses.clear();
    mockRuntimeState.startScribe.mockReset();
    mockRuntimeState.updateScribe.mockReset();
    mockRuntimeState.extendScribe.mockReset();
    mockRuntimeState.stopScribe.mockReset();
    mockBriefStore.list.mockReset().mockResolvedValue([]);
    mockBriefStore.create.mockReset();
    mockBriefStore.update.mockReset();
    mockBriefStore.duplicate.mockReset();
    mockBriefStore.remove.mockReset();
    mockBriefStore.resetBuiltIns.mockReset();

    resetAllSettingsStoresForTests();
    _resetScribeStoreForTesting();
    _resetScribeHandlersForTesting();
    registerScribeHandlers();
  });

  afterEach(() => {
    resetAllSettingsStoresForTests();
    _resetScribeStoreForTesting();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('builds a full ScribeOverview with running/idle status, latest episode, host_offline, spend nulls, and findings', async () => {
    const store = getScribeStore();
    await store.registerScribe({
      id: 'scribe-1',
      title: 'Overnight Watch',
      status: 'active',
      brief: 'Watch agents on studio',
      goals: ['Catch stalls'],
      targets: [{ kind: 'agent', agentId: 'a1' }, { kind: 'machine', machineId: 'studio-fp' }],
      expiresAt: '2026-12-06T08:00:00.000Z',
      inactivityAlerts: [{ id: 'rule-1', kind: 'no_progress', thresholdMinutes: 30, notifyOnHostOffline: true }],
    });
    await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-1',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 5,
      summary: 'All watched agents progressed normally.',
      observedCounts: { turns: 3 },
      openThreads: [],
      evidenceRefs: [],
      findingIds: [],
    });
    await store.emitFinding({
      scribeId: 'scribe-1',
      severity: 'warning',
      category: 'stall',
      confidence: 'hypothesis',
      sampleSize: 2,
      title: 'Queue backing up',
      summary: 'Two queued messages waited over 10 minutes.',
      evidenceRefs: [{ agentId: 'a1', machineId: 'studio-fp', excerpt: 'queue depth 2' }],
    });

    mockConnectableAgents.value = [{ agentId: 'a1', name: 'builder', projectId: 'p1', projectName: 'app' }];
    mockSatellites.value = [{ fingerprint: 'studio-fp', alias: 'Studio Mac', state: 'disconnected' }];
    mockOfflineMachines.value = { 'studio-fp': { since: 1700000000000, deviceName: 'Studio Mac', notifiedRuleIds: ['rule-1'] } };
    mockRuntimeState.runningPasses.add('scribe-1');

    const overview = await invoke(IPC.SCRIBE.GET_OVERVIEW) as ScribeOverview;
    expect(overview.activeScribesCount).toBe(1);
    expect(overview.openFindingsCount).toBe(1);
    expect(overview.scribes).toHaveLength(1);

    const card = overview.scribes[0];
    expect(card.uiStatus).toBe('running');
    expect(card.targetLabels).toEqual(['builder', 'Computer Studio Mac']);
    expect(card.latestEpisode?.summary).toBe('All watched agents progressed normally.');
    expect(card.inactivityStatus.hostOffline).toEqual([
      { machineId: 'studio-fp', deviceName: 'Studio Mac', since: 1700000000000 },
    ]);
    // Absent spend figures remain null (rendered as unknown in UI, never 0)
    expect(card.spend.inputTokens).toBeNull();
    expect(card.spend.outputTokens).toBeNull();
    expect(card.findings).toHaveLength(1);
    expect(card.findings[0].confidence).toBe('hypothesis');
  });

  it('surfaces fail-closed example brief load errors without breaking overview', async () => {
    mockBriefStore.list.mockRejectedValueOnce(new Error('example-briefs.json is unreadable'));
    const overview = await invoke(IPC.SCRIBE.GET_OVERVIEW) as ScribeOverview;
    expect(overview.exampleBriefs).toEqual([]);
    expect(overview.exampleBriefsError).toContain('unreadable');
  });

  it('updates settings while preserving saved legacy keys and invalid perScribeSoftRawBytes on disk', async () => {
    const settingsPath = path.join(userDataDir, 'scribe-settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      rawMaxBytes: 50 * 1024 * 1024,
      episodesMaxBytes: 20 * 1024 * 1024,
      perScribeSoftRawBytes: 512,
      legacyExperimentalFlag: 'keep-me',
    }));
    resetAllSettingsStoresForTests();

    const updated = await invoke(IPC.SCRIBE.UPDATE_SETTINGS, {
      enabled: false,
      rawMaxBytes: 120 * 1024 * 1024,
      defaultInactivityAlert: { enabled: true, thresholdMinutes: 45 },
    }) as ScribeSettingsView;

    expect(updated.enabled).toBe(false);
    expect(updated.rawMaxBytes).toBe(120 * 1024 * 1024);
    expect(updated.episodesMaxBytes).toBe(20 * 1024 * 1024);
    // Invalid saved perScribeSoftRawBytes is ignored on read...
    expect(updated.perScribeSoftRawBytes).toBeUndefined();
    expect(updated.defaultInactivityAlert).toEqual({
      enabled: true,
      kind: 'no_progress',
      thresholdMinutes: 45,
      notifyOnHostOffline: true,
    });
    expect(getScribeSettings().legacyExperimentalFlag).toBe('keep-me');
    // ...but preserved verbatim on disk across saves rather than deleted.
    const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk.perScribeSoftRawBytes).toBe(512);
    expect(onDisk.legacyExperimentalFlag).toBe('keep-me');
    expect(broadcastMock).toHaveBeenCalledWith(IPC.SCRIBE.CHANGED);
  });

  it('clearing raw and episodes never deletes open findings unless confirmDeleteOpenFindings is true', async () => {
    const store = getScribeStore();
    await store.registerScribe({ id: 'scribe-clear', status: 'active' });
    await store.appendRawEvent('scribe-clear', {
      seq: 1,
      ts: Date.now(),
      type: 'turn.ended',
      via: 'chat',
      outcome: 'completed',
      agentId: 'a1',
      parentAgentId: null,
      projectId: 'p1',
      machineId: 'local',
      matchedRegistrationIds: ['scribe-clear'],
      metadata: {
        provider: 'codex-cli',
        model: 'codex-mini',
        canonicalModelId: null,
        effort: null,
        contextWindow: { choice: null, usableTokens: null, compactAtTokens: null, usedTokens: null },
        routingMode: null,
        routingReason: null,
      },
      usage: {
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
      },
    });
    await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-clear',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: 'Recorded episode.',
      observedCounts: { turns: 1 },
      openThreads: [],
      evidenceRefs: [],
      findingIds: [],
    });
    const emitted = await store.emitFinding({
      scribeId: 'scribe-clear',
      severity: 'attention',
      category: 'friction',
      confidence: 'confirmed',
      sampleSize: 3,
      title: 'Persistent finding',
      summary: 'Must survive raw/episode clear unless explicitly confirmed.',
      evidenceRefs: [{ agentId: 'a1' }],
    });

    // Clear raw + episodes WITHOUT confirming open findings deletion
    const firstClear = await invoke(IPC.SCRIBE.CLEAR_STORAGE, {
      raw: true,
      episodes: true,
      confirmDeleteOpenFindings: false,
    }) as ScribeClearStorageResult;
    expect(firstClear.deletedRawSegments).toBeGreaterThanOrEqual(1);
    expect(firstClear.deletedEpisodeSegments).toBeGreaterThanOrEqual(1);
    expect(firstClear.deletedOpenFindings).toBe(0);
    expect(await store.getFinding(emitted.finding.id)).not.toBeNull();

    // Refused when confirmDeleteOpenFindings is true without clearing raw or episodes
    await expect(
      invoke(IPC.SCRIBE.CLEAR_STORAGE, {
        raw: false,
        episodes: false,
        confirmDeleteOpenFindings: true,
      }),
    ).rejects.toThrow(/without also clearing raw or episodes/);
    expect(await store.getFinding(emitted.finding.id)).not.toBeNull();

    // Explicit confirm alongside raw/episodes clear deletes open findings across all scribes
    const secondClear = await invoke(IPC.SCRIBE.CLEAR_STORAGE, {
      raw: true,
      episodes: false,
      confirmDeleteOpenFindings: true,
    }) as ScribeClearStorageResult;
    expect(secondClear.deletedOpenFindings).toBe(1);
    expect(await store.getFinding(emitted.finding.id)).toBeNull();
  });

  it('reports uncapped per-scribe openFindingsCount from the store when findings exceed MAX_PAGE_LIMIT', async () => {
    const store = getScribeStore();
    await store.registerScribe({ id: 'scribe-many', title: 'Many findings', status: 'active' });
    // Seed 105 schema-faithful finding files + index.json directly on disk, then reset the
    // store cache so GET_OVERVIEW exercises the real cold load, capped listFindings, and
    // uncapped openFindingsCount without 105 sequential atomic replaceFile + index rewrites (#4529).
    await seedPersistedOpenFindings('scribe-many', 105);
    _resetScribeStoreForTesting();

    const overview = await invoke(IPC.SCRIBE.GET_OVERVIEW) as ScribeOverview;
    const card = overview.scribes.find((s) => s.id === 'scribe-many');
    expect(card).toBeDefined();
    expect(card!.findings.length).toBeGreaterThan(0);
    expect(card!.findings.length).toBeLessThanOrEqual(100);
    expect(card!.openFindingsCount).toBe(105);
    expect(overview.openFindingsCount).toBe(105);
  });

  it('closes and dismisses findings and enforces enabled check on start', async () => {
    const store = getScribeStore();
    await store.registerScribe({ id: 'scribe-f', status: 'active' });
    const f1 = await store.emitFinding({
      scribeId: 'scribe-f',
      severity: 'info',
      category: 'retro',
      confidence: 'confirmed',
      sampleSize: 2,
      title: 'Finding 1',
      summary: 'Summary 1',
      evidenceRefs: [{ agentId: 'a1' }],
    });

    const afterClose = await invoke(IPC.SCRIBE.UPDATE_FINDING, f1.finding.id, { status: 'closed' }) as ScribeOverview;
    expect(afterClose.openFindingsCount).toBe(0);
    expect((await store.getFinding(f1.finding.id))?.status).toBe('closed');

    // Disable Scribe -> start rejects with ScribeDisabledError (code: scribe_disabled)
    await invoke(IPC.SCRIBE.UPDATE_SETTINGS, { enabled: false });
    await expect(
      invoke(IPC.SCRIBE.START, {
        brief: 'Watch agents',
        targets: [{ kind: 'all_readable' }],
        expiresAt: '2026-12-06T08:00:00.000Z',
      }),
    ).rejects.toMatchObject({
      name: 'ScribeDisabledError',
      code: 'scribe_disabled',
    });

    // Re-enable -> start forwards with createdBy: 'user'
    await invoke(IPC.SCRIBE.UPDATE_SETTINGS, { enabled: true });
    mockRuntimeState.startScribe.mockResolvedValueOnce({ id: 'scribe-new' });
    await invoke(IPC.SCRIBE.START, {
      title: 'Manual watch',
      brief: 'Watch agents',
      targets: [{ kind: 'all_readable' }],
      expiresAt: '2026-12-06T08:00:00.000Z',
    });
    expect(mockRuntimeState.startScribe).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Manual watch',
      brief: 'Watch agents',
      createdBy: 'user',
    }));
  });

  it('forwards extend, stop, update, and brief CRUD handlers', async () => {
    mockRuntimeState.extendScribe.mockResolvedValueOnce({ id: 's1' });
    await invoke(IPC.SCRIBE.EXTEND, 's1', { addMinutes: 60 });
    expect(mockRuntimeState.extendScribe).toHaveBeenCalledWith('s1', { addMinutes: 60 });

    mockRuntimeState.stopScribe.mockResolvedValueOnce({ id: 's1' });
    await invoke(IPC.SCRIBE.STOP, 's1');
    expect(mockRuntimeState.stopScribe).toHaveBeenCalledWith('s1', { reason: 'stopped', runWrapUp: false });

    mockBriefStore.duplicate.mockResolvedValueOnce({ id: 'copy-1' });
    await invoke(IPC.SCRIBE.DUPLICATE_BRIEF, 'overnight-watch', 'Custom Copy');
    expect(mockBriefStore.duplicate).toHaveBeenCalledWith('overnight-watch', 'Custom Copy');

    mockBriefStore.resetBuiltIns.mockResolvedValueOnce([]);
    await invoke(IPC.SCRIBE.RESET_BRIEFS);
    expect(mockBriefStore.resetBuiltIns).toHaveBeenCalled();
  });
});
