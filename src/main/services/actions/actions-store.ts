/**
 * Where Actions keep their data (#2958), in the app's user data folder:
 *
 * - actions.json: the actions, plus the engine's next schedule times and
 *   pending waits, so a restart catches up and re-checks.
 * - action-history.json: run history. Each action keeps at most 10 runs within
 *   72 hours. This is Actions' own small store, independent of the telemetry
 *   record (#2920), which can read from it later (decision recorded on #2918).
 */

import {
  ACTION_STEP_KINDS,
  FAILOVER_PROVIDERS,
  trimHistory,
  type Action,
  type ActionRun,
  type ActionRunEvent,
} from '../../../shared/actions';
import { sanitizeRemoteDeletionWitness } from './remote-deletion-witness';
import { captureRemoteManagementAuthority } from '../remote-management-authority';
import { validateActionInput } from '../../../shared/actions/validate';
import { appLog } from '../log-service';
import { backupUnreadableSettings, createSettingsStore } from '../settings-store';
import type { EngineState, EngineStorage, PersistedWait, RunHistory } from './engine-ports';
import { isRecord } from '../../../shared/records';

/** A saved time or duration, in milliseconds. */
function isMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** The named fields that hold text. */
function textFields<K extends string>(raw: Record<string, unknown>, names: readonly K[]): Partial<Record<K, string>> {
  return Object.fromEntries(names.filter((name) => typeof raw[name] === 'string').map((name) => [name, raw[name]])) as Partial<Record<K, string>>;
}

function isGroupsOwn({ owner }: Pick<ActionRun, 'owner'>, groupProjectId: string): boolean {
  return owner?.kind === 'group_project' && owner.groupProjectId === groupProjectId;
}

/** An owner that says whose it is. */
function isOwner(raw: unknown): raw is Action['owner'] {
  return isRecord(raw) && (raw.kind === 'user' || raw.kind === 'dispatcher' || raw.kind === 'app'
    || (raw.kind === 'agent' && typeof raw.agentId === 'string')
    || (raw.kind === 'group_project' && typeof raw.groupProjectId === 'string' && !!raw.groupProjectId.trim()));
}

interface StoredActions {
  version: 1;
  actions: Action[];
  state: EngineState;
}

function sanitizeDevice(raw: unknown): NonNullable<ActionRun['trigger']['device']> | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string' || (raw.kind !== 'computer' && raw.kind !== 'phone')) return null;
  return { id: raw.id, name: raw.name, kind: raw.kind };
}

function sanitizeDeviceEvent(raw: unknown): ActionRunEvent | null {
  if (!isRecord(raw) || !isRecord(raw.source) || raw.source.kind !== 'device'
    || typeof raw.at !== 'number' || !Number.isFinite(raw.at) || typeof raw.detail !== 'string'
    || (raw.event !== 'device.online' && raw.event !== 'device.offline')) return null;
  return {
    at: raw.at, event: raw.event, detail: raw.detail,
    source: {
      kind: 'device',
      ...(typeof raw.source.deviceId === 'string' && { deviceId: raw.source.deviceId }),
      ...((raw.source.deviceKind === 'computer' || raw.source.deviceKind === 'phone') && { deviceKind: raw.source.deviceKind }),
    },
    device: sanitizeDevice(raw.device),
  };
}

/** Keep only actions that still validate; a bad record is dropped, not fatal. */
export function sanitizeActions(raw: unknown): Action[] {
  if (!Array.isArray(raw)) return [];
  const out: Action[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || !isOwner(item.owner)) continue;
    const valid = validateActionInput(item, { allowPastEndsAt: true });
    if (!valid.ok) continue;
    const owner = item.owner;
    out.push({
      id: item.id,
      name: valid.value.name ?? 'Action',
      trigger: valid.value.trigger,
      steps: valid.value.steps,
      overlap: valid.value.overlap,
      owner,
      ...(owner.kind === 'group_project' && (item.quickAccess === 'full_access' || item.quickAccess === 'none') && { quickAccess: item.quickAccess }),
      enabled: valid.value.enabled,
      ...(valid.value.endsAt !== undefined && { endsAt: valid.value.endsAt }),
      ...(valid.value.maxRuns !== undefined && { maxRuns: valid.value.maxRuns }),
      ...(typeof item.runsUsed === 'number' && Number.isSafeInteger(item.runsUsed) && item.runsUsed >= 0 && { runsUsed: item.runsUsed }),
      ...textFields(item, ['offReason', 'problem']),
      ...(item.subscription === true && { subscription: true as const }),
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
    });
  }
  return out;
}

/** Start times per action id. */
function sanitizeStarts(raw: Record<string, unknown>): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const [id, times] of Object.entries(raw)) {
    if (Array.isArray(times)) out[id] = times.filter(isMs);
  }
  return out;
}

function sanitizeState(raw: unknown): EngineState {
  const state: EngineState = { nextAt: {}, waits: [] };
  if (!isRecord(raw)) return state;
  if (isRecord(raw.offlineDevices)) {
    state.offlineDevices = {};
    for (const [id, stretch] of Object.entries(raw.offlineDevices)) {
      if (!isRecord(stretch) || !isMs(stretch.since) || !Array.isArray(stretch.notifiedActionIds)) continue;
      state.offlineDevices[id.toLowerCase()] = { since: stretch.since, notifiedActionIds: [...new Set(stretch.notifiedActionIds.filter((value): value is string => typeof value === 'string'))] };
    }
  }
  if (isRecord(raw.quotaState)) {
    state.quotaState = Object.fromEntries(Object.entries(raw.quotaState).flatMap(([id, entry]) =>
      isRecord(entry) && typeof entry.armed === 'boolean' ? [[id, {
        armed: entry.armed,
        ...(isMs(entry.lastFiredAt) && { lastFiredAt: entry.lastFiredAt }),
        ...(isMs(entry.firedResetsAt) && { firedResetsAt: entry.firedResetsAt }),
      }]] : []));
  }
  if (isRecord(raw.failoverLedger)) {
    state.failoverLedger = Object.fromEntries(Object.entries(raw.failoverLedger).flatMap(([id, entry]) => {
      if (!id.startsWith('agent:') || !isRecord(entry) || !isMs(entry.lastFailoverAt) || !Array.isArray(entry.recentProviders)) return [];
      const recentProviders = FAILOVER_PROVIDERS.flatMap((provider) => {
        const times = entry.recentProviders as unknown[];
        const latest = times.reduce<number | undefined>((at, value) =>
          isRecord(value) && value.provider === provider && isMs(value.at) && (at === undefined || value.at > at) ? value.at : at, undefined);
        return latest === undefined ? [] : [{ provider, at: latest }];
      });
      return [[id, { lastFailoverAt: entry.lastFailoverAt, recentProviders }]];
    }));
  }
  if (isMs(raw.lastUse)) state.lastUse = raw.lastUse;
  if (isRecord(raw.idleFiredAt)) state.idleFiredAt = Object.fromEntries(Object.entries(raw.idleFiredAt).filter(([, at]) => isMs(at))) as Record<string, number>;
  if (isRecord(raw.lastFiredDate)) {
    state.lastFiredDate = {};
    for (const [id, date] of Object.entries(raw.lastFiredDate)) {
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const time = Date.parse(`${date}T00:00:00Z`);
      if (Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date) {
        state.lastFiredDate[id] = date;
      }
    }
  }
  if (isRecord(raw.nextAt)) {
    for (const [id, at] of Object.entries(raw.nextAt)) if (typeof at === 'number' && Number.isFinite(at)) state.nextAt[id] = at;
  }
  if (isRecord(raw.throttleStarts)) state.throttleStarts = sanitizeStarts(raw.throttleStarts);
  if (isRecord(raw.hourlyStarts)) state.hourlyStarts = sanitizeStarts(raw.hourlyStarts);
  if (Array.isArray(raw.waits)) {
    for (const w of raw.waits) {
      if (!isRecord(w) || typeof w.actionId !== 'string' || typeof w.dueAt !== 'number' || typeof w.startedAt !== 'number') continue;
      const deletionWitness = sanitizeRemoteDeletionWitness(w.deletionWitness, w.agentId, w.startedAt);
      const wait: PersistedWait = {
        actionId: w.actionId,
        ...(deletionWitness && { deletionWitness }),
        startedAt: w.startedAt,
        dueAt: w.dueAt,
        ...(isMs(w.pausedAt) && {
          pausedAt: w.pausedAt,
          pausedRemainingMs: isMs(w.pausedRemainingMs) ? w.pausedRemainingMs : Math.max(0, w.dueAt - w.pausedAt),
        }),
        chain: Array.isArray(w.chain) ? w.chain.filter((c): c is string => typeof c === 'string') : [],
        detail: typeof w.detail === 'string' ? w.detail : '',
        ...(typeof w.messageId === 'string' && w.messageId.trim().length > 0 && w.messageId.length <= 512
          && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(w.messageId) && { messageId: w.messageId }),
        ...(sanitizeDevice(w.device) && { device: sanitizeDevice(w.device)! }),
        // From groupProjectId on: what a membership, project or branch wait re-checks (#5627). Older files have none.
        ...textFields(w, ['agentId', 'sourceAgentId', 'groupProjectId', 'memberAddress', 'projectId', 'projectPath', 'repoPath', 'branch']),
      };
      state.waits.push(wait);
    }
  }
  return state;
}

const actionsStore = createSettingsStore<StoredActions>(
  'actions.json',
  { version: 1, actions: [], state: { nextAt: {}, waits: [] } },
  (raw) => ({ version: 1, actions: sanitizeActions(raw.actions), state: sanitizeState(raw.state) }),
  {
    atomic: true,
    // A file that exists but can't be read loads as no actions, and the next
    // save would replace it. Keep a copy beside it first (#3025).
    onLoad: (result) => {
      if (!('error' in result) || (result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      try {
        backupUnreadableSettings('actions.json');
      } catch (err) {
        // telemetry-exempt: the settings store already records the reset to defaults
        appLog('core:actions', 'error', 'Could not keep a copy of the unreadable actions file', { meta: { error: err instanceof Error ? err.message : String(err) } });
      }
    },
  },
);

function logSaveError(what: string) {
  return (err: unknown) => {
    // telemetry-exempt: logged; the in-memory copy stays and the next change saves again
    appLog('core:actions', 'error', `Failed to save ${what}`, { meta: { error: err instanceof Error ? err.message : String(err) } });
  };
}

/** The latest coalesced write, so a purge can't be undone by a snapshot still waiting to go out. */
let writesSettled: Promise<void> = Promise.resolve();

/**
 * The real storage. One write is in flight at a time: changes made meanwhile go
 * out together afterwards, as the latest snapshot.
 */
export function createActionsStorage(): EngineStorage {
  let current = actionsStore.get();
  let writing: Promise<void> | null = null;
  let dirty = false;
  const drain = async (first: Promise<void>, what: string) => {
    try {
      await first.catch(logSaveError(what));
      while (dirty) {
        dirty = false;
        await actionsStore.save(current).catch(logSaveError('actions and state'));
      }
    } finally {
      writing = null;
    }
  };
  const write = (what: string) => {
    // A remote management call's write is fenced by its own authority, which a
    // coalesced write would drop, or lend to later local changes.
    if (captureRemoteManagementAuthority()) actionsStore.save(current).catch(logSaveError(what));
    else if (writing) dirty = true;
    else writesSettled = writing = drain(actionsStore.save(current), what).catch(logSaveError(what));
  };
  return {
    load: () => {
      // While a write is going, this copy is newer than the settings store's.
      if (!writing) current = actionsStore.get();
      return { actions: current.actions, state: current.state };
    },
    save: (actions, state) => {
      current = { ...current, actions, state };
      write('actions and state');
    },
    saveState: (state) => {
      current = { ...current, state };
      write('action state');
    },
    // Writes once more even when idle, so a caller learns if it can't be saved.
    flush: async () => {
      while (writing) await writing;
      await actionsStore.save(current);
      while (writing) await writing;
    },
  };
}

/** Recovery before the engine starts: delete the Actions and all pending schedule state atomically. */
export async function purgeStoredGroupProjectActions(groupProjectId: string): Promise<void> {
  await writesSettled;
  await actionsStore.update((file) => {
    const removed = new Set(file.actions.filter((action) => isGroupsOwn(action, groupProjectId)).map((action) => action.id));
    if (!removed.size) return file;
    const state = { ...file.state, nextAt: { ...file.state.nextAt }, waits: file.state.waits.filter((wait) => !removed.has(wait.actionId)), lastFiredDate: { ...file.state.lastFiredDate }, throttleStarts: { ...file.state.throttleStarts }, hourlyStarts: { ...file.state.hourlyStarts }, idleFiredAt: { ...file.state.idleFiredAt }, quotaState: { ...file.state.quotaState } };
    for (const id of removed) { delete state.nextAt[id]; delete state.lastFiredDate[id]; delete state.throttleStarts[id]; delete state.hourlyStarts[id]; delete state.idleFiredAt[id]; delete state.quotaState[id]; }
    return { ...file, actions: file.actions.filter((action) => !removed.has(action.id)), state };
  });
  await historyStore.update((file) => ({ ...file, runs: Object.fromEntries(Object.entries(file.runs).flatMap(([id, runs]) => {
    const kept = runs.filter((run) => !isGroupsOwn(run, groupProjectId));
    return kept.length ? [[id, kept]] : [];
  })) }));
}

export function storedGroupProjectActions(groupProjectId: string): Array<{ id: string; name: string }> {
  return actionsStore.get().actions.filter((action) => isGroupsOwn(action, groupProjectId)).map(({ id, name }) => ({ id, name }));
}

// ── History ─────────────────────────────────────────────────────────────────

interface StoredHistory {
  version: 1;
  runs: Record<string, ActionRun[]>;
}

function sanitizeRun(raw: unknown): ActionRun | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.actionId !== 'string' || typeof raw.startedAt !== 'number') return null;
  if (!isRecord(raw.trigger) || typeof raw.trigger.kind !== 'string' || typeof raw.trigger.at !== 'number') return null;
  const outcomes = ['running', 'done', 'failed', 'cancelled', 'skipped', 'throttled', 'expired', 'uncertain'];
  if (typeof raw.outcome !== 'string' || !outcomes.includes(raw.outcome)) return null;
  const steps = Array.isArray(raw.steps)
    ? raw.steps.filter((s): s is ActionRun['steps'][number] => isRecord(s) && ACTION_STEP_KINDS.includes(s.kind as never) && (s.outcome === 'done' || s.outcome === 'failed') && typeof s.detail === 'string')
    : [];
  const trigger = raw.trigger as unknown as ActionRun['trigger'];
  return {
    id: raw.id,
    actionId: raw.actionId,
    ...((raw.externalSource === 'annex_delivery' || raw.externalSource === 'handoff_secret') && { externalSource: raw.externalSource }),
    ...(isOwner(raw.owner) && { owner: raw.owner }),
    trigger: {
      ...trigger,
      ...(raw.trigger.device !== undefined && { device: sanitizeDevice(raw.trigger.device) }),
      ...(Array.isArray(trigger.events) && {
        events: trigger.events.map((event) => event?.source?.kind === 'device' ? sanitizeDeviceEvent(event) : event)
          .filter((event): event is ActionRunEvent => event !== null),
      }),
    },
    chain: Array.isArray(raw.chain) ? raw.chain.filter((c): c is string => typeof c === 'string') : [],
    startedAt: raw.startedAt,
    ...(typeof raw.endedAt === 'number' && { endedAt: raw.endedAt }),
    ...(typeof raw.deliveryUpdatedAt === 'number' && Number.isFinite(raw.deliveryUpdatedAt) && { deliveryUpdatedAt: raw.deliveryUpdatedAt }),
    outcome: raw.outcome as ActionRun['outcome'],
    ...(raw.refusal === 'rights_refused' && { refusal: 'rights_refused' as const }),
    ...(typeof raw.reason === 'string' && { reason: raw.reason }),
    steps,
  };
}

/** True when a step recorded a provider handoff/attempt before shutdown, making its outcome unknown. */
function hasStartedHandoff(step: ActionRun['steps'][number]): boolean {
  return step.handoffEntered === true || (typeof step.attemptId === 'string' && step.attemptId.trim().length > 0);
}

/**
 * The client message queue is not restored on relaunch. Settle its orphaned
 * receipts as well as runs interrupted by shutdown.
 *
 * A step only queued in memory (no handoff mark or attemptId) was definitely
 * never sent, so it settles to 'dropped'. Only a step whose provider handoff
 * or attempt had started settles to 'uncertain'.
 */
export function settleInterruptedRuns(runs: ActionRun[], now = Date.now()): ActionRun[] {
  return runs.map((run) => {
    const hadUncertainQueued = run.steps.some((step) => step.delivery === 'queued' && hasStartedHandoff(step));
    const hadDroppedQueued = run.steps.some((step) => step.delivery === 'queued' && !hasStartedHandoff(step));
    const queued = hadUncertainQueued || hadDroppedQueued;
    const interrupted = run.outcome === 'running';
    if (!queued && !interrupted) return run;
    const droppedReason = 'Clubhouse closed before queued delivery was confirmed';
    const uncertainReason = 'Clubhouse closed after delivery started; outcome is unknown';
    const hasExistingUncertain = run.steps.some((step) => step.delivery === 'uncertain');
    const uncertain = hadUncertainQueued || hasExistingUncertain;
    return {
      ...run,
      ...(queued && {
        deliveryUpdatedAt: now,
        steps: run.steps.map((step) => {
          if (step.delivery !== 'queued') return step;
          return hasStartedHandoff(step)
            ? { ...step, delivery: 'uncertain' as const, detail: uncertainReason }
            : { ...step, delivery: 'dropped' as const, detail: droppedReason };
        }),
      }),
      ...(interrupted
        ? uncertain
          ? { outcome: 'uncertain' as const, endedAt: run.endedAt ?? run.startedAt, reason: uncertainReason }
          : { outcome: 'cancelled' as const, endedAt: run.endedAt ?? run.startedAt, reason: 'Clubhouse closed before it finished' }
        : run.outcome === 'failed'
          ? {}
          : hadUncertainQueued && run.outcome !== 'uncertain'
            ? { outcome: 'uncertain' as const, reason: uncertainReason }
            : hadDroppedQueued && run.outcome === 'done'
              ? { outcome: 'cancelled' as const, reason: droppedReason }
              : {}),
    };
  });
}

const historyStore = createSettingsStore<StoredHistory>(
  'action-history.json',
  { version: 1, runs: {} },
  (raw) => {
    const runs: Record<string, ActionRun[]> = {};
    if (isRecord(raw.runs)) {
      for (const [id, list] of Object.entries(raw.runs)) {
        if (!Array.isArray(list)) continue;
        const clean = list.map(sanitizeRun).filter((r): r is ActionRun => !!r);
        if (clean.length) runs[id] = settleInterruptedRuns(clean);
      }
    }
    return { version: 1, runs };
  },
  { atomic: true },
);

/** How long to gather history writes into one save. */
const HISTORY_SAVE_DELAY_MS = 500;

export function createRunHistory(now: () => number = Date.now): RunHistory & { flush(): Promise<void> } {
  const runs = new Map<string, ActionRun[]>(Object.entries(historyStore.get().runs));
  const deletedGroups = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSave: Promise<void> = Promise.resolve();

  const save = (): Promise<void> => {
    timer = null;
    const t = now();
    const out: Record<string, ActionRun[]> = {};
    for (const [id, list] of runs) {
      const kept = trimHistory(list, t);
      if (kept.length) out[id] = kept;
      else runs.delete(id);
    }
    lastSave = historyStore.save({ version: 1, runs: out });
    void lastSave.catch(logSaveError('action history'));
    return lastSave;
  };

  // Persist load-time settlements even if no action runs during this session.
  if (runs.size) timer = setTimeout(() => { void save(); }, HISTORY_SAVE_DELAY_MS);

  return {
    put(run) {
      if (run.owner?.kind === 'group_project' && deletedGroups.has(run.owner.groupProjectId)) return;
      const copy: ActionRun = { ...run, steps: run.steps.map((s) => ({ ...s })), chain: [...run.chain] };
      const list = (runs.get(run.actionId) ?? []).filter((r) => r.id !== run.id);
      list.push(copy);
      runs.set(run.actionId, trimHistory(list, now()));
      if (!timer) timer = setTimeout(() => { void save(); }, HISTORY_SAVE_DELAY_MS);
    },
    list(actionId) {
      const ids = actionId === undefined ? [...runs.keys()] : [actionId];
      return ids.flatMap((id) => trimHistory(runs.get(id) ?? [], now())).map((r) => ({ ...r, steps: [...r.steps], chain: [...r.chain] }));
    },
    flush() {
      if (timer) { clearTimeout(timer); return save(); }
      return lastSave;
    },
    async purgeGroupProject(id) {
      deletedGroups.add(id);
      for (const [actionId, list] of runs) {
        const kept = list.filter((run) => !isGroupsOwn(run, id));
        if (kept.length) runs.set(actionId, kept); else runs.delete(actionId);
      }
      if (timer) clearTimeout(timer);
      await save();
    },
  };
}
