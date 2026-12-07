/**
 * Typed IPC handlers for Scribe management UI (#4756, part of #4748).
 *
 * Bridges Settings > Dispatcher Scribe card, Dispatcher Details Scribe summary
 * card, and individual Scribe cards to existing Scribe services (`scribe-store`,
 * `scribe-runtime`, `scribe-settings`, `scribe-briefs`, `inactivity-alerts`)
 * without altering runtime behavior or agent grants.
 */

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type {
  CreateScribeBriefInput,
  ExtendScribeUiInput,
  ScribeCardItem,
  ScribeClearStorageInput,
  ScribeClearStorageResult,
  ScribeEpisodeHeadline,
  ScribeExampleBriefView,
  ScribeFindingStatus,
  ScribeFindingView,
  ScribeInactivityAlert,
  ScribeInactivityAlertKind,
  ScribeInactivityWaitView,
  ScribeOfflineMachineView,
  ScribeOverview,
  ScribePruneStorageInput,
  ScribePruneStorageResult,
  ScribeSettingsPatch,
  ScribeSettingsView,
  ScribeTarget,
  ScribeTargetOptions,
  ScribeUiStatus,
  ScribeWakePolicy,
  StartScribeUiInput,
  UpdateFindingUiInput,
  UpdateScribeBriefPatch,
  UpdateScribeUiPatch,
} from '../../shared/scribe-ui';
import { getSatellites } from '../services/annex-client';
import { listConnectableAgents } from '../services/dispatcher/dispatcher-connected-agents';
import * as projectStore from '../services/project-store';
import {
  listPersistedScribeInactivityWaits,
  listScribeOfflineMachines,
  type OfflineMachineRecord,
  type PersistedInactivityWait,
} from '../services/scribe/inactivity-alerts';
import { getScribeExampleBriefStore } from '../services/scribe/scribe-briefs';
import { getScribeRuntime, ScribeDisabledError } from '../services/scribe/scribe-runtime';
import {
  getEffectivePerScribeSoftRawBytes,
  getScribeSettings,
  isScribeEnabled,
  updateScribeSettings,
  type ScribeSettings,
} from '../services/scribe/scribe-settings';
import { getScribeStore, MAX_PAGE_LIMIT } from '../services/scribe/scribe-store';
import type { ScribeRecord } from '../services/scribe/scribe-types';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { objectArg, stringArg, withHostSender, withHostValidatedArgs } from './validation';

const VALID_TARGET_KINDS = new Set(['all_readable', 'agent', 'project', 'machine']);
const VALID_FINDING_STATUSES = new Set<ScribeFindingStatus>(['open', 'closed', 'dismissed']);
const VALID_INACTIVITY_KINDS = new Set<ScribeInactivityAlertKind>(['no_progress', 'waiting_input', 'queue_unpicked']);

function notifyChanged(): void {
  broadcastToAllWindows(IPC.SCRIBE.CHANGED);
}

function toSettingsView(settings: ScribeSettings): ScribeSettingsView {
  const effectiveSoft = getEffectivePerScribeSoftRawBytes(settings);
  return {
    enabled: settings.enabled !== false,
    rawMaxBytes: settings.rawMaxBytes,
    episodesMaxBytes: settings.episodesMaxBytes,
    ...(effectiveSoft !== undefined ? { perScribeSoftRawBytes: effectiveSoft } : {}),
    defaultInactivityAlert: { ...settings.defaultInactivityAlert },
  };
}

function deriveUiStatus(record: ScribeRecord, isRunningPass: boolean): ScribeUiStatus {
  if (record.status === 'stopped') return 'stopped';
  if (record.status === 'expired') return 'expired';
  if (record.status === 'active' && isRunningPass) return 'running';
  return 'idle';
}

function sanitizeTargets(raw: unknown): ScribeTarget[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Choose at least one target to watch.');
  }
  const out: ScribeTarget[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each target must be an object.');
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.kind !== 'string' || !VALID_TARGET_KINDS.has(obj.kind)) {
      throw new Error('Unknown target kind.');
    }
    const machineId = typeof obj.machineId === 'string' && obj.machineId.trim() ? obj.machineId.trim() : undefined;
    if (obj.kind === 'all_readable') {
      out.push(machineId ? { kind: 'all_readable', machineId } : { kind: 'all_readable' });
    } else if (obj.kind === 'agent') {
      if (typeof obj.agentId !== 'string' || !obj.agentId.trim()) {
        throw new Error('Agent target requires an agentId.');
      }
      out.push(machineId ? { kind: 'agent', agentId: obj.agentId.trim(), machineId } : { kind: 'agent', agentId: obj.agentId.trim() });
    } else if (obj.kind === 'project') {
      if (typeof obj.projectId !== 'string' || !obj.projectId.trim()) {
        throw new Error('Project target requires a projectId.');
      }
      out.push(machineId ? { kind: 'project', projectId: obj.projectId.trim(), machineId } : { kind: 'project', projectId: obj.projectId.trim() });
    } else if (obj.kind === 'machine') {
      if (!machineId) {
        throw new Error('Machine target requires a machineId.');
      }
      out.push({ kind: 'machine', machineId });
    }
  }
  return out;
}

function sanitizeOptionalGoals(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('Goals must be a list of strings.');
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

function sanitizeOptionalInactivityAlerts(raw: unknown): ScribeInactivityAlert[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('Inactivity alerts must be an array.');
  const out: ScribeInactivityAlert[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const kind = typeof obj.kind === 'string' && VALID_INACTIVITY_KINDS.has(obj.kind as ScribeInactivityAlertKind)
      ? (obj.kind as ScribeInactivityAlertKind)
      : 'no_progress';
    const thresholdMinutes = typeof obj.thresholdMinutes === 'number' && Number.isFinite(obj.thresholdMinutes) && obj.thresholdMinutes > 0
      ? Math.round(obj.thresholdMinutes)
      : 30;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `alert-${i + 1}`;
    const notifyOnHostOffline = typeof obj.notifyOnHostOffline === 'boolean' ? obj.notifyOnHostOffline : true;
    out.push({ id, kind, thresholdMinutes, notifyOnHostOffline });
  }
  return out;
}

function sanitizeOptionalWakePolicy(raw: unknown): ScribeWakePolicy | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Wake policy must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode === 'interval' ? 'interval' : 'coalesce';
  const out: ScribeWakePolicy = { mode };
  if (typeof obj.coalesceSeconds === 'number' && Number.isFinite(obj.coalesceSeconds)) {
    out.coalesceSeconds = Math.round(obj.coalesceSeconds);
  }
  if (typeof obj.maxQuietMinutes === 'number' && Number.isFinite(obj.maxQuietMinutes) && obj.maxQuietMinutes > 0) {
    out.maxQuietMinutes = Math.round(obj.maxQuietMinutes);
  }
  if (obj.throttle && typeof obj.throttle === 'object' && !Array.isArray(obj.throttle)) {
    const th = obj.throttle as Record<string, unknown>;
    if (
      typeof th.maxRuns === 'number'
      && Number.isFinite(th.maxRuns)
      && typeof th.perMinutes === 'number'
      && Number.isFinite(th.perMinutes)
    ) {
      out.throttle = { maxRuns: Math.floor(th.maxRuns), perMinutes: Math.floor(th.perMinutes) };
    }
  }
  return out;
}

async function loadTargetOptions(): Promise<ScribeTargetOptions> {
  const [agentsRaw, projectsRaw] = await Promise.all([
    Promise.resolve().then(() => listConnectableAgents()).catch((): Awaited<ReturnType<typeof listConnectableAgents>> => []),
    Promise.resolve().then(() => projectStore.list()).catch((): Awaited<ReturnType<typeof projectStore.list>> => []),
  ]);

  const agents = agentsRaw.map((a) => ({
    id: a.agentId,
    name: a.name,
    projectId: a.projectId,
    projectName: a.projectName,
  }));

  const projects = projectsRaw.map((p) => ({
    id: p.id,
    name: p.name,
  }));

  const machines: ScribeTargetOptions['machines'] = [];
  try {
    for (const sat of getSatellites()) {
      const machineId = sat.fingerprint.toLowerCase();
      machines.push({
        machineId,
        name: sat.alias || sat.snapshot?.machine?.name || sat.fingerprint,
        online: sat.state === 'connected',
      });
    }
  } catch {
    // telemetry-exempt: annex satellites may be uninitialized
  }

  return { agents, projects, machines };
}

function resolveTargetLabel(target: ScribeTarget, options: ScribeTargetOptions): string {
  const machineLabel = (machineId?: string): string | null => {
    if (!machineId) return null;
    const norm = machineId.toLowerCase();
    const found = options.machines.find((m) => m.machineId === norm);
    return found ? found.name : machineId;
  };
  const suffix = target.machineId ? ` on ${machineLabel(target.machineId)}` : '';

  switch (target.kind) {
    case 'all_readable':
      return target.machineId ? `All readable on ${machineLabel(target.machineId)}` : 'All readable';
    case 'agent': {
      const found = options.agents.find((a) => a.id === target.agentId);
      return `${found ? found.name : target.agentId}${suffix}`;
    }
    case 'project': {
      const found = options.projects.find((p) => p.id === target.projectId);
      return `Project ${found ? found.name : target.projectId}${suffix}`;
    }
    case 'machine':
      return `Computer ${machineLabel(target.machineId) ?? target.machineId}`;
  }
}

function mapWaitView(wait: PersistedInactivityWait): ScribeInactivityWaitView {
  return {
    ruleId: wait.ruleId,
    kind: wait.kind,
    agentId: wait.agentId,
    machineId: wait.machineId,
    remote: wait.remote,
    startedAt: wait.startedAt,
    dueAt: wait.dueAt,
    ...(wait.pausedAt !== undefined ? { pausedAt: wait.pausedAt } : {}),
    ...(wait.remainingMs !== undefined ? { remainingMs: wait.remainingMs } : {}),
    ...(wait.lastEvent ? { lastEventTs: wait.lastEvent.ts, lastEventType: wait.lastEvent.type } : {}),
  };
}

function collectHostOfflineForScribe(
  record: ScribeRecord,
  scribeWaits: readonly PersistedInactivityWait[],
  offlineMachines: Readonly<Record<string, OfflineMachineRecord>>,
  options: ScribeTargetOptions,
): ScribeOfflineMachineView[] {
  const result = new Map<string, ScribeOfflineMachineView>();
  const addOffline = (machineId: string, rec?: OfflineMachineRecord) => {
    const norm = machineId.toLowerCase();
    if (result.has(norm)) return;
    const knownMachine = options.machines.find((m) => m.machineId === norm);
    result.set(norm, {
      machineId: norm,
      deviceName: rec?.deviceName || knownMachine?.name || machineId,
      since: rec?.since ?? 0,
    });
  };

  for (const wait of scribeWaits) {
    if (!wait.remote) continue;
    const norm = wait.machineId.toLowerCase();
    if (offlineMachines[norm]) {
      addOffline(norm, offlineMachines[norm]);
    } else if (wait.pausedAt !== undefined) {
      addOffline(norm, { since: wait.pausedAt, deviceName: norm, notifiedRuleIds: [] });
    }
  }

  for (const target of record.targets ?? []) {
    if (target.machineId) {
      const norm = target.machineId.toLowerCase();
      if (offlineMachines[norm]) {
        addOffline(norm, offlineMachines[norm]);
      } else {
        const sat = options.machines.find((m) => m.machineId === norm);
        if (sat && !sat.online) {
          addOffline(norm);
        }
      }
    }
  }

  return [...result.values()];
}

async function buildScribeCardItem(
  record: ScribeRecord,
  options: ScribeTargetOptions,
  allWaits: readonly PersistedInactivityWait[],
  offlineMachines: Readonly<Record<string, OfflineMachineRecord>>,
): Promise<ScribeCardItem> {
  const store = getScribeStore();
  const runtime = getScribeRuntime();

  const [episodesPage, findingsPage, openFindingsCount] = await Promise.all([
    store.readEpisodes({ scribeId: record.id, limit: 1, order: 'desc' }),
    store.listFindings({ scribeId: record.id, limit: MAX_PAGE_LIMIT }),
    store.countOpenFindings(record.id),
  ]);

  const latestRaw = episodesPage.items[0];
  const latestEpisode: ScribeEpisodeHeadline | null = latestRaw
    ? {
        id: latestRaw.id,
        pass: latestRaw.pass,
        ts: latestRaw.ts,
        summary: latestRaw.summary,
      }
    : null;

  const findings: ScribeFindingView[] = findingsPage.items.map((f) => ({
    id: f.id,
    scribeId: f.scribeId,
    ...(f.signatureKey !== undefined ? { signatureKey: f.signatureKey } : {}),
    status: f.status,
    severity: f.severity,
    category: f.category,
    confidence: f.confidence,
    sampleSize: f.sampleSize,
    recurrenceCount: f.recurrenceCount,
    title: f.title,
    summary: f.summary,
    evidenceRefs: f.evidenceRefs,
    ...(f.proposedChange !== undefined ? { proposedChange: f.proposedChange } : {}),
    relatedFindingIds: f.relatedFindingIds,
    corrections: f.corrections,
    suppressedCount: f.suppressedCount,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
    ...(f.closedAt !== undefined ? { closedAt: f.closedAt } : {}),
    ...(f.dismissedAt !== undefined ? { dismissedAt: f.dismissedAt } : {}),
  }));

  const scribeWaits = allWaits.filter((w) => w.scribeId === record.id);
  const lastActivityCandidates: number[] = [];
  if (record.lastPassAt !== undefined) lastActivityCandidates.push(record.lastPassAt);
  for (const w of scribeWaits) {
    if (w.lastEvent?.ts) lastActivityCandidates.push(w.lastEvent.ts);
    else lastActivityCandidates.push(w.startedAt);
  }
  const lastActivityAt = lastActivityCandidates.length > 0 ? Math.max(...lastActivityCandidates) : null;
  const hostOffline = collectHostOfflineForScribe(record, scribeWaits, offlineMachines, options);

  const targets = record.targets ?? [];
  const targetLabels = targets.map((t) => resolveTargetLabel(t, options));
  const uiStatus = deriveUiStatus(record, runtime.isPassRunning(record.id));

  return {
    id: record.id,
    title: record.title || record.brief?.slice(0, 80) || record.id,
    status: record.status,
    uiStatus,
    brief: record.brief ?? '',
    goals: record.goals ?? [],
    targets,
    targetLabels,
    ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
    ...(record.wakePolicy !== undefined ? { wakePolicy: record.wakePolicy } : {}),
    inactivityAlerts: record.inactivityAlerts ?? [],
    inactivityStatus: {
      rules: record.inactivityAlerts ?? [],
      activeWaits: scribeWaits.map(mapWaitView),
      lastActivityAt,
      hostOffline,
    },
    lastPass: record.lastPass,
    ...(record.lastPassAt !== undefined ? { lastPassAt: record.lastPassAt } : {}),
    latestEpisode,
    spend: { ...record.spend },
    findings,
    openFindingsCount,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.createdBy !== undefined ? { createdBy: record.createdBy } : {}),
    ...(record.provider !== undefined ? { provider: record.provider } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.effort !== undefined ? { effort: record.effort } : {}),
    ...(record.sandboxMode !== undefined ? { sandboxMode: record.sandboxMode } : {}),
  };
}

export async function getScribeOverview(): Promise<ScribeOverview> {
  const store = getScribeStore();
  const runtime = getScribeRuntime();
  const settings = toSettingsView(getScribeSettings());
  const [storage, records, targetOptions] = await Promise.all([
    store.getStorageStats(),
    runtime.listScribes(),
    loadTargetOptions(),
  ]);

  let exampleBriefs: ScribeExampleBriefView[] = [];
  let exampleBriefsError: string | null = null;
  try {
    exampleBriefs = await getScribeExampleBriefStore().list();
  } catch (err) {
    // telemetry-exempt: fail-closed brief store error surfaced cleanly to the UI without breaking overview
    exampleBriefsError = err instanceof Error ? err.message : 'Could not read example briefs.';
  }

  const allWaits = listPersistedScribeInactivityWaits();
  const offlineMachines = listScribeOfflineMachines();

  const scribes = await Promise.all(
    records.map((rec) => buildScribeCardItem(rec, targetOptions, allWaits, offlineMachines)),
  );

  // Active scribes first (running, then idle), then recent (expired, stopped), newest first.
  const rank = (s: ScribeUiStatus): number => (s === 'running' ? 0 : s === 'idle' ? 1 : s === 'expired' ? 2 : 3);
  scribes.sort((a, b) => (rank(a.uiStatus) - rank(b.uiStatus)) || (b.updatedAt - a.updatedAt));

  return {
    settings,
    storage: {
      rawBytes: storage.rawBytes,
      rawMaxBytes: storage.rawMaxBytes,
      rawSegmentCount: storage.rawSegmentCount,
      episodesBytes: storage.episodesBytes,
      episodesMaxBytes: storage.episodesMaxBytes,
      episodesSegmentCount: storage.episodesSegmentCount,
      findingsBytes: storage.findingsBytes,
      findingsCount: storage.findingsCount,
      openFindingsCount: storage.openFindingsCount,
      activeScribesCount: storage.activeScribesCount,
    },
    scribes,
    exampleBriefs,
    exampleBriefsError,
    targetOptions,
    activeScribesCount: storage.activeScribesCount,
    openFindingsCount: storage.openFindingsCount,
  };
}

let registered = false;

export function registerScribeHandlers(): void {
  if (registered) return;
  registered = true;

  ipcMain.handle(IPC.SCRIBE.GET_OVERVIEW, withHostSender((): Promise<ScribeOverview> => getScribeOverview(), IPC.SCRIBE.GET_OVERVIEW));

  ipcMain.handle(IPC.SCRIBE.UPDATE_SETTINGS, withHostValidatedArgs(
    [objectArg<ScribeSettingsPatch>()],
    async (_event, patch): Promise<ScribeSettingsView> => {
      const updated = await updateScribeSettings((current) => ({
        ...current,
        ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
        ...(typeof patch.rawMaxBytes === 'number' && Number.isFinite(patch.rawMaxBytes) ? { rawMaxBytes: patch.rawMaxBytes } : {}),
        ...(typeof patch.episodesMaxBytes === 'number' && Number.isFinite(patch.episodesMaxBytes) ? { episodesMaxBytes: patch.episodesMaxBytes } : {}),
        ...(patch.defaultInactivityAlert && typeof patch.defaultInactivityAlert === 'object'
          ? {
              defaultInactivityAlert: {
                ...current.defaultInactivityAlert,
                ...patch.defaultInactivityAlert,
              },
            }
          : {}),
      }));
      notifyChanged();
      return toSettingsView(updated);
    }, IPC.SCRIBE.UPDATE_SETTINGS,
  ));

  ipcMain.handle(IPC.SCRIBE.PRUNE_STORAGE, withHostValidatedArgs(
    [objectArg<ScribePruneStorageInput>()],
    async (_event, input): Promise<ScribePruneStorageResult> => {
      const tier = input.tier;
      if (tier !== 'raw' && tier !== 'episodes' && tier !== 'both') {
        throw new Error('Storage prune tier must be raw, episodes, or both.');
      }
      const store = getScribeStore();
      let deletedRawCount = 0;
      let deletedEpisodesCount = 0;
      if (tier === 'raw' || tier === 'both') {
        const res = await store.pruneRaw();
        deletedRawCount = res.deleted.length;
      }
      if (tier === 'episodes' || tier === 'both') {
        const res = await store.pruneEpisodes();
        deletedEpisodesCount = res.deleted.length;
      }
      const stats = await store.getStorageStats();
      notifyChanged();
      return {
        deletedRawCount,
        deletedEpisodesCount,
        remainingRawBytes: stats.rawBytes,
        remainingEpisodesBytes: stats.episodesBytes,
      };
    }, IPC.SCRIBE.PRUNE_STORAGE,
  ));

  ipcMain.handle(IPC.SCRIBE.CLEAR_STORAGE, withHostValidatedArgs(
    [objectArg<ScribeClearStorageInput>()],
    async (_event, input): Promise<ScribeClearStorageResult> => {
      const raw = input.raw === true;
      const episodes = input.episodes === true;
      // Note: `confirmDeleteOpenFindings` deletes open findings across ALL scribes.
      // Main refuses it unless `raw` or `episodes` is also being cleared.
      const confirmDeleteOpenFindings = input.confirmDeleteOpenFindings === true;
      if (confirmDeleteOpenFindings && !raw && !episodes) {
        throw new Error('Cannot delete open findings without also clearing raw or episodes storage.');
      }
      if (!raw && !episodes) {
        return { deletedRawSegments: 0, deletedEpisodeSegments: 0, deletedOpenFindings: 0 };
      }
      const result = await getScribeStore().clearStorage({
        raw,
        episodes,
        confirmDeleteOpenFindings,
      });
      notifyChanged();
      return result;
    }, IPC.SCRIBE.CLEAR_STORAGE,
  ));

  ipcMain.handle(IPC.SCRIBE.START, withHostValidatedArgs(
    [objectArg<StartScribeUiInput>()],
    async (_event, input): Promise<ScribeOverview> => {
      if (!isScribeEnabled()) {
        throw new ScribeDisabledError();
      }
      if (typeof input.brief !== 'string' || !input.brief.trim()) {
        throw new Error('Enter a brief describing what to watch.');
      }
      if (typeof input.expiresAt !== 'string' || !input.expiresAt.trim()) {
        throw new Error('Choose an expiry time for the scribe.');
      }
      const targets = sanitizeTargets(input.targets);
      const goals = sanitizeOptionalGoals(input.goals);
      const wakePolicy = sanitizeOptionalWakePolicy(input.wakePolicy);
      const inactivityAlerts = sanitizeOptionalInactivityAlerts(input.inactivityAlerts);

      await getScribeRuntime().startScribe({
        ...(typeof input.title === 'string' && input.title.trim() ? { title: input.title.trim() } : {}),
        brief: input.brief.trim(),
        ...(goals && goals.length > 0 ? { goals } : {}),
        targets,
        expiresAt: input.expiresAt,
        ...(wakePolicy ? { wakePolicy } : {}),
        ...(inactivityAlerts && inactivityAlerts.length > 0 ? { inactivityAlerts } : {}),
        createdBy: 'user',
      });
      notifyChanged();
      return getScribeOverview();
    }, IPC.SCRIBE.START,
  ));

  ipcMain.handle(IPC.SCRIBE.UPDATE, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 }), objectArg<UpdateScribeUiPatch>()],
    async (_event, scribeId, patch): Promise<ScribeOverview> => {
      const goals = sanitizeOptionalGoals(patch.goals);
      const wakePolicy = sanitizeOptionalWakePolicy(patch.wakePolicy);
      const inactivityAlerts = sanitizeOptionalInactivityAlerts(patch.inactivityAlerts);
      await getScribeRuntime().updateScribe(scribeId, {
        ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
        ...(typeof patch.brief === 'string' ? { brief: patch.brief } : {}),
        ...(goals !== undefined ? { goals } : {}),
        ...(typeof patch.expiresAt === 'string' ? { expiresAt: patch.expiresAt } : {}),
        ...(wakePolicy !== undefined ? { wakePolicy } : {}),
        ...(inactivityAlerts !== undefined ? { inactivityAlerts } : {}),
      });
      notifyChanged();
      return getScribeOverview();
    }, IPC.SCRIBE.UPDATE,
  ));

  ipcMain.handle(IPC.SCRIBE.EXTEND, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 }), objectArg<ExtendScribeUiInput>()],
    async (_event, scribeId, input): Promise<ScribeOverview> => {
      await getScribeRuntime().extendScribe(scribeId, {
        ...(typeof input.expiresAt === 'string' ? { expiresAt: input.expiresAt } : {}),
        ...(typeof input.addMinutes === 'number' && Number.isFinite(input.addMinutes) ? { addMinutes: input.addMinutes } : {}),
      });
      notifyChanged();
      return getScribeOverview();
    }, IPC.SCRIBE.EXTEND,
  ));

  ipcMain.handle(IPC.SCRIBE.STOP, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 })],
    async (_event, scribeId): Promise<ScribeOverview> => {
      await getScribeRuntime().stopScribe(scribeId, { reason: 'stopped', runWrapUp: false });
      notifyChanged();
      return getScribeOverview();
    }, IPC.SCRIBE.STOP,
  ));

  ipcMain.handle(IPC.SCRIBE.UPDATE_FINDING, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 }), objectArg<UpdateFindingUiInput>()],
    async (_event, findingId, input): Promise<ScribeOverview> => {
      if (input.status !== undefined && !VALID_FINDING_STATUSES.has(input.status)) {
        throw new Error('Finding status must be open, closed, or dismissed.');
      }
      await getScribeStore().updateFinding({
        findingId,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(typeof input.correction === 'string' && input.correction.trim() ? { correction: input.correction.trim() } : {}),
      });
      notifyChanged();
      return getScribeOverview();
    }, IPC.SCRIBE.UPDATE_FINDING,
  ));

  ipcMain.handle(IPC.SCRIBE.CREATE_BRIEF, withHostValidatedArgs(
    [objectArg<CreateScribeBriefInput>()],
    async (_event, input): Promise<ScribeExampleBriefView> => {
      const created = await getScribeExampleBriefStore().create({
        title: typeof input.title === 'string' ? input.title : '',
        brief: typeof input.brief === 'string' ? input.brief : '',
        goals: sanitizeOptionalGoals(input.goals),
        defaultDurationMinutes: typeof input.defaultDurationMinutes === 'number' ? input.defaultDurationMinutes : undefined,
        wakePolicy: sanitizeOptionalWakePolicy(input.wakePolicy),
        inactivityAlerts: sanitizeOptionalInactivityAlerts(input.inactivityAlerts),
      });
      notifyChanged();
      return created;
    }, IPC.SCRIBE.CREATE_BRIEF,
  ));

  ipcMain.handle(IPC.SCRIBE.UPDATE_BRIEF, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 }), objectArg<UpdateScribeBriefPatch>()],
    async (_event, id, patch): Promise<ScribeExampleBriefView> => {
      const updated = await getScribeExampleBriefStore().update(id, {
        ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
        ...(typeof patch.brief === 'string' ? { brief: patch.brief } : {}),
        ...(patch.goals !== undefined ? { goals: sanitizeOptionalGoals(patch.goals) ?? [] } : {}),
        ...(typeof patch.defaultDurationMinutes === 'number' ? { defaultDurationMinutes: patch.defaultDurationMinutes } : {}),
        ...(patch.wakePolicy !== undefined ? { wakePolicy: sanitizeOptionalWakePolicy(patch.wakePolicy) } : {}),
        ...(patch.inactivityAlerts !== undefined ? { inactivityAlerts: sanitizeOptionalInactivityAlerts(patch.inactivityAlerts) ?? [] } : {}),
      });
      notifyChanged();
      return updated;
    }, IPC.SCRIBE.UPDATE_BRIEF,
  ));

  ipcMain.handle(IPC.SCRIBE.DUPLICATE_BRIEF, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 }), stringArg({ minLength: 1, maxLength: 200, optional: true })],
    async (_event, sourceId, newTitle): Promise<ScribeExampleBriefView> => {
      const copy = await getScribeExampleBriefStore().duplicate(sourceId, newTitle);
      notifyChanged();
      return copy;
    }, IPC.SCRIBE.DUPLICATE_BRIEF,
  ));

  ipcMain.handle(IPC.SCRIBE.DELETE_BRIEF, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 })],
    async (_event, id): Promise<boolean> => {
      const removed = await getScribeExampleBriefStore().remove(id);
      notifyChanged();
      return removed;
    }, IPC.SCRIBE.DELETE_BRIEF,
  ));

  ipcMain.handle(IPC.SCRIBE.RESET_BRIEFS, withHostSender(async (): Promise<ScribeExampleBriefView[]> => {
    const briefs = await getScribeExampleBriefStore().resetBuiltIns();
    notifyChanged();
    return briefs;
  }, IPC.SCRIBE.RESET_BRIEFS));
}

/** For tests. */
export function _resetScribeHandlersForTesting(): void {
  registered = false;
}
