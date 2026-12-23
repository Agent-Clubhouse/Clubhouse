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
import { registerDispatcherInspectorHandlers } from '../../ipc/dispatcher-inspector-handlers';
import {
  inspectHelpers,
  MAX_HELPERS_LISTED,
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

describe('Dispatcher inspector helpers (#4757)', () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-scribe-debug-store-'));
    h.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-scribe-debug-gate-'));
    h.isPackaged = true;
    h.version = '0.43.0-beta.8';
    h.handlers.clear();
    resetAllSettingsStoresForTests();
  });

  afterEach(() => {
    resetAllSettingsStoresForTests();
    removeTestTempDirSync(baseDir);
    removeTestTempDirSync(h.userData);
  });

  function makeContext(
    entries: InspectorHelperSourceEntry[],
    now = () => Date.parse('2026-12-05T08:45:00.000Z'),
  ): InspectorContext {
    return {
      folders: { work: path.join(baseDir, 'dispatcher'), chat: path.join(baseDir, 'dispatcher-chat') },
      memoryRoot: path.join(baseDir, 'dispatcher', 'memory'),
      providers: [],
      session: () => ({ saved: null, running: null, startedAt: null }),
      now,
      listControllerHelpers: async () => entries,
    };
  }

  it('lists helpers and Scribes together, the running ones first, with what each runs on', async () => {
    const listing = await inspectHelpers(makeContext([
      helperEntry({ id: 'disposed', name: 'old-check', createdAt: '2026-12-05T08:00:00.000Z', disposedAt: '2026-12-05T08:30:00.000Z' }),
      helperEntry(
        { id: 'live', name: 'ci-triage', orchestrator: 'claude-code', model: 'opus', effort: 'high', targetProjectPath: '/repos/app', createdAt: '2026-12-05T09:00:00.000Z' },
        { running: true, runningProvider: 'claude-code', startedAt: 10_000 },
      ),
      helperEntry({ id: 'scribe', name: 'scribe-release-watch', scribe: true, createdAt: '2026-12-05T09:30:00.000Z' }, { running: true }),
    ]));
    expect(listing.helpers.map((x) => [x.agentId, x.status])).toEqual([['scribe', 'running'], ['live', 'running'], ['disposed', 'disposed']]);
    expect(listing.helpers[1]).toMatchObject({
      name: 'ci-triage', provider: 'claude-code', model: 'opus', effort: 'high', targetProjectPath: '/repos/app', startedAt: 10_000,
    });
    expect(listing.helpersTruncated).toBeUndefined();
  });

  it('says when there are more than it lists', async () => {
    const many = Array.from({ length: MAX_HELPERS_LISTED + 1 }, (_, i) => helperEntry({ id: `h${i}`, name: `h${i}` }));
    const listing = await inspectHelpers(makeContext(many));
    expect(listing.helpers).toHaveLength(MAX_HELPERS_LISTED);
    expect(listing.helpersTruncated).toBe(true);
  });

  it('filters disposed helpers outside the 30-minute recency window while keeping live and recent rows', async () => {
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
    ], () => nowMs);

    const listing = await inspectHelpers(ctx);
    expect(listing.helpers.map((h) => h.agentId)).toEqual([
      'h_running',
      'h_sleeping',
      'h_recent',
      'h_boundary',
    ]);
  });

  it('fails closed in stable packaged builds for INSPECT_HELPERS even when dispatcherDebug is saved true', async () => {
    h.isPackaged = true;
    h.version = '0.43.0';
    writeUserData('update-settings.json', { autoUpdate: false, previewChannel: false, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    writeUserData('experimental-settings.json', { [DISPATCHER_DEBUG_FLAG]: true });

    const { createMockHostEvent, installTestHostEntryUrl } = await import('../../ipc/__test-utils__/mock-host-event');
    installTestHostEntryUrl();
    registerDispatcherInspectorHandlers();
    const helpersHandler = h.handlers.get(IPC.DISPATCHER.INSPECT_HELPERS)!;

    await expect(Promise.resolve(helpersHandler(createMockHostEvent()))).rejects.toThrow('dispatcher_inspector:debug_off');
  });
});
