/** The canvas store: loading canvases and their connections, and saving them without ever losing what is on disk. */
import { create, StoreApi, UseBoundStore } from 'zustand';
import type { ScopedStorage } from '../../../../shared/plugin-types';
import { rendererLog } from '../../renderer-logger';
import type { CanvasInstance, CanvasInstanceData } from './canvas-types';
import type { McpBindingEntry } from '../../../stores/mcpBindingStore';
import { wireRecord } from './canvas-bindings';
import { zoneWireRecord, type ZoneWireDefinition } from './zone-wire-store';
import { withCanvasPersistenceTimeout } from './canvas-persistence-timeout';
import { persist } from '../../../telemetry/persist';
import { ATTR, tel } from '../../../telemetry';
import { countBucket } from '../../../../shared/telemetry/attributes';
import { bindWireDefinition } from './wire-binding';
import { reconcilePersistedWires } from '../../../../shared/canvas-persistence';
import { errorText } from '../../../../shared/error-text';
import { type CanvasState, createCanvasInstance, normalizeCanvasInstance, syncDerivedState } from './canvas-store-state';
import {
  canvasLoadOutcome, type CanvasLoadResult, DISK_CONTENT_KEYS, diskFingerprint, type InstancesCopy, readInstancesCopy, readWithRetry,
  STORAGE_KEY_ACTIVE, STORAGE_KEY_INSTANCES, STORAGE_KEY_INSTANCES_BACKUP, STORAGE_KEY_INSTANCES_RECOVERY_PREFIX, STORAGE_KEY_UNSAVED_COPY_PREFIX,
  STORAGE_KEY_WIRES, STORAGE_KEY_ZONE_WIRES,
} from './canvas-store-storage';
import { canvasEditingActions } from './canvas-store-editing';

export type { CanvasSaveToken, CanvasState, DeletedCanvas } from './canvas-store-state';
export { canvasLoadOutcome } from './canvas-store-storage';

/** Resolve each group name once. All wires can use their cached names if the registry is unavailable. */
async function refreshGroupNames(wires: McpBindingEntry[]): Promise<void> {
  const groups = new Map<string, McpBindingEntry[]>();
  for (const wire of wires) {
    if (wire.targetKind !== 'group-project') continue;
    const group = groups.get(wire.targetId);
    if (group) group.push(wire);
    else groups.set(wire.targetId, [wire]);
  }
  await Promise.all(Array.from(groups, async ([id, group]) => {
    try {
      const project = await withCanvasPersistenceTimeout(window.clubhouse.groupProject.get(id)) as { name?: string } | null;
      if (project?.name) for (const wire of group) wire.projectName = project.name;
    } catch { // telemetry-exempt: best-effort name refresh; the cached names stay.
      // Keep the cached names.
    }
  }));
}

export function createCanvasStore(projectId?: string): UseBoundStore<StoreApi<CanvasState>> {
  const initialCanvas = createCanvasInstance();
  // This store owns one local storage scope across panel remounts. An issued
  // IPC write cannot be revoked. Keep one in flight and only the newest pending
  // request per key, so wedged storage cannot retain an unbounded save history.
  interface PendingWrite {
    storage: ScopedStorage;
    value: unknown;
    assertCurrent: () => void;
    resolve: () => void;
    reject: (error: unknown) => void;
  }
  interface WriteQueue { pending?: PendingWrite }
  const writeQueues = new Map<string, WriteQueue>();
  const runWrite = async (key: string, queue: WriteQueue, request: PendingWrite): Promise<void> => {
    try {
      request.assertCurrent();
      await request.storage.write(key, request.value);
      request.resolve();
    } catch (error) { // telemetry-exempt: passed to the caller through request.reject.
      request.reject(error);
    } finally {
      const next = queue.pending;
      queue.pending = undefined;
      if (next) void runWrite(key, queue, next);
      else writeQueues.delete(key);
    }
  };
  const writeInOrder = (storage: ScopedStorage, key: string, value: unknown, assertCurrent: () => void = () => {}): Promise<void> => new Promise((resolve, reject) => {
    const request = { storage, value, assertCurrent, resolve, reject };
    const queue = writeQueues.get(key);
    if (queue) {
      queue.pending?.reject(new Error('Canvas save superseded by newer local changes'));
      queue.pending = request;
    } else {
      const created: WriteQueue = {};
      writeQueues.set(key, created);
      void runWrite(key, created, request);
    }
  });
  let _loadGeneration = 0;
  type WireLoad = { generation: number; local?: McpBindingEntry[] };
  let _wiresLoading: WireLoad | undefined;

  // Persistence gates (`canvasPersist`), set by loadCanvas/loadWires. Autosave fires shortly
  // after hydration regardless of user edits, and each save rewrites the
  // primary AND the backup — so if hydration produced the wrong state, every
  // recovery copy is lost. Saves are only allowed once hydration has shown
  // the in-memory state is safe to persist:
  //  - 'blocked':        not hydrated from local storage, or hydration failed.
  //  - 'verify-empty':   nothing was found; re-check storage before the first
  //                      write in case the "missing" data was only transiently
  //                      unavailable.
  //  - 'snapshot-first': malformed records were dropped; copy the raw data to
  //                      a recovery key before the first write replaces it.
  //  - 'ok':             clean hydration.
  type CanvasPersist = 'blocked' | 'verify-empty' | 'snapshot-first' | 'ok';
  type WireOrigin = 'local' | 'remote' | null;
  type WirePersistBlock = 'remote' | 'local-unreadable' | null;
  let _guards = {
    canvasPersist: 'blocked' as CanvasPersist,
    recoverySnapshot: undefined as unknown,
    wiresOrigin: null as WireOrigin,
    zoneWiresOrigin: null as WireOrigin,
    wiresPersistBlocked: null as WirePersistBlock,
    zoneWiresPersistBlocked: null as WirePersistBlock,
    // Compare wire content so no-op edits do not turn hydration's empty list
    // into a failed save. Never persist over data we could not read.
    unreadableWiresBaseline: undefined as string | undefined,
    unreadableZoneWiresBaseline: undefined as string | undefined,
    // Last observed local disk contents, updated after each successful write.
    diskBaseline: new Map<string, string>(),
  };
  let _restoredBaseline: Map<string, string> | undefined;
  let _checkingRestore: { generation: number; promise: Promise<boolean> } | undefined;
  const verifyRestoredDisk = async (storage: ScopedStorage): Promise<boolean> => {
    if (!_restoredBaseline) return false;
    if (_checkingRestore?.generation === _loadGeneration) return _checkingRestore.promise;
    const baseline = _restoredBaseline;
    const generation = _loadGeneration;
    store.setState({ loaded: false });
    const checking = (async () => {
      const values = await withCanvasPersistenceTimeout(Promise.all(DISK_CONTENT_KEYS.map((key) => storage.read(key))));
      if (generation !== _loadGeneration) throw new Error('Canvas source changed while checking unsaved changes');
      const changed = DISK_CONTENT_KEYS.some((key, index) => baseline.get(key) !== diskFingerprint(values[index]));
      if (changed) {
        const state = store.getState();
        const localWires = _guards.wiresOrigin === 'local' ? state.wireDefinitions : [];
        const localZoneWires = _guards.zoneWiresOrigin === 'local' ? state.zoneWireDefinitions : [];
        // Use an independent versioned bundle, never an active or automatic
        // recovery key. A fresh UUID avoids replacing any previous copy.
        const key = `${STORAGE_KEY_UNSAVED_COPY_PREFIX}${Date.now()}-${crypto.randomUUID()}`;
        if ((await withCanvasPersistenceTimeout(storage.list())).includes(key)) throw new Error('Canvas recovery copy already exists');
        await withCanvasPersistenceTimeout(writeInOrder(storage, key, {
          version: 1, canvases: state.canvases, activeCanvasId: state.activeCanvasId,
          wireDefinitions: localWires, zoneWireDefinitions: localZoneWires,
          // A divergent backup may be the newer half of an interrupted save.
          // Keep BOTH disk versions before any normal autosave can rotate them.
          ...(diskFingerprint(values[0]) !== diskFingerprint(values[1])
            ? { diskCopies: { primary: values[0] ?? null, backup: values[1] ?? null } } : {}),
        }));
        if (generation !== _loadGeneration) throw new Error('Canvas source changed while keeping unsaved changes');
        rendererLog('canvas', 'info', 'Kept unsaved canvas recovery copy', { meta: { key } });
        _restoredBaseline = undefined;
        // Keep all retained wires closed while the newer disk version loads.
        _guards.wiresPersistBlocked = 'remote';
        _guards.zoneWiresPersistBlocked = 'remote';
        const backupChanged = baseline.get(STORAGE_KEY_INSTANCES_BACKUP) !== diskFingerprint(values[1]);
        const loading = state.loadCanvas(storage, backupChanged ? 'backup' : undefined);
        const localGeneration = _loadGeneration;
        await loading;
        if (localGeneration !== _loadGeneration) return true;
        await state.loadWires(storage);
        if (localGeneration !== _loadGeneration) return true;
        store.setState({ unsavedRecoveryCopy: true, autosaveFailed: !store.getState().loaded });
        // This save was requested for the retained version, not the newer
        // disk data. Leave the latter alone until its own next edit/save.
        return true;
      }
      _restoredBaseline = undefined;
      return false;
    })().finally(() => {
      if (generation === _loadGeneration) store.setState({ loaded: true });
      if (_checkingRestore?.promise === checking) _checkingRestore = undefined;
    });
    _checkingRestore = { generation, promise: checking };
    return checking;
  };
  // Each project has its own store; Home has a singleton store. Keep the
  // failed local state AND its persistence guards here while viewing remote.
  let _failedLocalState: { state: CanvasState; guards: typeof _guards } | undefined;

  const store = create<CanvasState>((set, get) => ({
    canvases: [initialCanvas],
    activeCanvasId: initialCanvas.id,
    ...syncDerivedState([initialCanvas], initialCanvas.id),
    selectedViewIds: [],
    wireDefinitions: [],
    zoneWireDefinitions: [],
    loaded: false,
    dataOrigin: null,
    remoteSource: null,
    wiresLoaded: false,
    loadError: null,
    autosaveFailed: false,
    unsavedRecoveryCopy: false,
    hydrationSeq: 0,

    activeCanvas: () => {
      const state = get();
      return state.canvases.find((c) => c.id === state.activeCanvasId) ?? state.canvases[0];
    },

    // ── Lifecycle ──────────────────────────────────────────────────

    hydrateForNavigation: (snapshot, canvasId) => {
      if (!snapshot.canvases.length || snapshot.canvases.some((raw) => {
        if (!raw || typeof raw !== 'object') return true;
        const canvas = raw as Partial<CanvasInstanceData>;
        return typeof canvas.id !== 'string' || !canvas.id || typeof canvas.name !== 'string' || !Array.isArray(canvas.views);
      })) throw new Error('The saved Canvas is incomplete. Repair it and retry Open.');
      const issues: string[] = [];
      const canvases = snapshot.canvases.map((raw) => normalizeCanvasInstance(raw, { source: 'disk', issues }));
      if (issues.length || !canvases.some((canvas) => canvas.id === canvasId)) {
        throw new Error('This Canvas is no longer available. Retry Open to refresh its representations.');
      }
      const wireDefinitions: McpBindingEntry[] = snapshot.wires.map((wire) => {
        const kind = wire.targetKind;
        if (kind !== 'agent' && kind !== 'browser' && kind !== 'terminal' && kind !== 'group-project') {
          throw new Error('Canvas connections contain an unsupported target kind. Repair the saved Canvas and retry Open.');
        }
        return { ...wire, targetKind: kind };
      });
      const zoneWireDefinitions: ZoneWireDefinition[] = snapshot.zoneWires.map((raw) => {
        if (!raw || typeof raw !== 'object') throw new Error('Canvas zone connections are incomplete. Repair them and retry Open.');
        const wire = raw as Partial<ZoneWireDefinition>;
        if (typeof wire.id !== 'string' || typeof wire.sourceZoneId !== 'string'
          || typeof wire.targetId !== 'string' || (wire.targetType !== 'agent' && wire.targetType !== 'zone'
            && wire.targetType !== 'group-project' && wire.targetType !== 'browser')) {
          throw new Error('Canvas zone connections are incomplete. Repair them and retry Open.');
        }
        return { id: wire.id, sourceZoneId: wire.sourceZoneId, targetId: wire.targetId, targetType: wire.targetType };
      });
      ++_loadGeneration;
      _failedLocalState = undefined;
      _restoredBaseline = undefined;
      _guards.wiresOrigin = 'local';
      _guards.zoneWiresOrigin = 'local';
      _guards.canvasPersist = 'ok';
      _guards.wiresPersistBlocked = null;
      _guards.zoneWiresPersistBlocked = null;
      set({
        canvases, activeCanvasId: canvasId, wireDefinitions, zoneWireDefinitions, loaded: true, dataOrigin: 'local', wiresLoaded: true, loadError: null,
        ...syncDerivedState(canvases, canvasId),
      });
    },

    // Measured as `clubhouse.canvas.load` (spec §4.10); `loadResult` records
    // which branch hydration took. Recovery details are persist telemetry.
    loadCanvas: (storage, preferredCopy) => tel.flow<Promise<CanvasLoadResult>>('clubhouse.canvas.load', {}, async (span) => {
      const generation = ++_loadGeneration;
      let loadResult: CanvasLoadResult = 'failed';
      const nextBaseline = new Map<string, string>();
      _guards.canvasPersist = 'blocked';
      _guards.recoverySnapshot = undefined;
      try {
        // Restore zone wire definitions alongside the canvas. They expand into
        // bindings at runtime (no MCP state of their own), so they belong with
        // the canvas data rather than the MCP wire restore.
        let loadedZoneWires: ZoneWireDefinition[] = [];
        // The guards re-open only with the set() that swaps in this data: until
        // then the store may still hold a satellite's canvas (hydrateFromRemote),
        // and an autosave during a slow load must not write it here.
        let nextZoneWiresBlocked = false;
        let nextPersist: 'blocked' | 'verify-empty' | 'snapshot-first' | 'ok' = 'blocked';
        try {
          const savedZoneWires = await readWithRetry(storage, STORAGE_KEY_ZONE_WIRES) as ZoneWireDefinition[] | null;
          nextBaseline.set(STORAGE_KEY_ZONE_WIRES, diskFingerprint(savedZoneWires));
          if (savedZoneWires && Array.isArray(savedZoneWires)) {
            loadedZoneWires = savedZoneWires.filter(
              (w) => w && w.id && w.sourceZoneId && w.targetId && w.targetType,
            );
          }
        } catch (err) {
          tel.exception(err, { handled: true });
          // Unreadable — don't let saveCanvas persist the empty list over it.
          nextZoneWiresBlocked = true;
          rendererLog('canvas', 'error', 'Zone wires unreadable — zone wire saves disabled for this session', {
            meta: { error: errorText(err) },
          });
        }

        // Prefer a clean copy. The backup is written before the primary, so it
        // is always a complete old-or-new copy and is safe to fall back to when
        // the primary is torn, missing, unreadable or has malformed records.
        const primary = await readInstancesCopy(storage, STORAGE_KEY_INSTANCES);
        const backup = await readInstancesCopy(storage, STORAGE_KEY_INSTANCES_BACKUP);
        if (generation !== _loadGeneration) return 'ok';
        for (const [key, copy] of [[STORAGE_KEY_INSTANCES, primary], [STORAGE_KEY_INSTANCES_BACKUP, backup]] as const) {
          if (copy.status !== 'unreadable') nextBaseline.set(key, diskFingerprint(copy.status === 'missing' ? undefined : copy.raw));
        }
        let chosen: InstancesCopy = preferredCopy === 'backup' && backup.status === 'ok' ? backup : primary;
        if (primary.status !== 'ok') {
          if (backup.status === 'ok') {
            loadResult = 'recovered_from_backup';
            persist.recovery('canvas', 'restored_from_backup');
            rendererLog('canvas', 'warn', 'Primary canvas data missing/corrupt — recovered from backup', {
              meta: { primary: primary.status, backupCanvases: backup.canvases.length },
            });
            chosen = backup;
          } else if (primary.status === 'unreadable' || backup.status === 'unreadable') {
            // Data may exist but can't be read. Hydrating anything here would
            // let autosave overwrite it, so stay unloaded with saves blocked.
            const error = primary.status === 'unreadable'
              ? primary.error
              : (backup as Extract<InstancesCopy, { status: 'unreadable' }>).error;
            persist.recovery('canvas', 'unreadable');
            rendererLog('canvas', 'error', 'Canvas data unreadable — not loading, saves blocked', {
              meta: { primary: primary.status, backup: backup.status, error: errorText(error) },
            });
            set({ loaded: false, dataOrigin: null, loadError: `Canvas data could not be read: ${errorText(error)}` });
            loadResult = 'unreadable';
            span.set(ATTR.canvasLoadResult(loadResult));
            return loadResult;
          } else if (primary.status !== 'degraded' && (backup.status === 'degraded' || primary.status === 'missing')) {
            // Salvage whichever copy still has valid records.
            chosen = backup;
          }
        }

        let canvases: CanvasInstance[];
        if (chosen.status === 'ok') {
          canvases = chosen.canvases;
          nextPersist = 'ok';
          if (loadResult !== 'recovered_from_backup') loadResult = 'ok';
        } else if (chosen.status === 'missing') {
          canvases = [createCanvasInstance()];
          nextPersist = 'verify-empty';
          loadResult = 'new';
        } else if (chosen.status === 'unreadable') {
          throw chosen.error; // unreachable — handled above
        } else {
          // Degraded or invalid: keep every record that survived, and preserve
          // the raw data before the first save rewrites primary and backup.
          canvases = chosen.status === 'degraded' ? chosen.canvases : [createCanvasInstance()];
          _guards.recoverySnapshot = chosen.raw;
          nextPersist = 'snapshot-first';
          loadResult = 'degraded';
          persist.recovery('canvas', 'records_dropped');
          rendererLog('canvas', 'warn', 'Canvas data had malformed records — loaded what was valid', {
            meta: { issues: chosen.status === 'degraded' ? chosen.issues : ['instances is not a non-empty array'] },
          });
        }

        // The active-canvas id is cosmetic; failing to read it must not fail
        // (or empty) the whole load.
        let savedActive: string | null = null;
        try {
          savedActive = await readWithRetry(storage, STORAGE_KEY_ACTIVE) as string | null;
        } catch (err) { // telemetry-exempt: the active canvas id is cosmetic; defaults to the first canvas and is logged.
          rendererLog('canvas', 'warn', 'Active canvas id unreadable — defaulting to first canvas', {
            meta: { error: errorText(err) },
          });
        }
        const activeCanvasId = (savedActive && canvases.find((c) => c.id === savedActive))
          ? savedActive
          : canvases[0].id;

        if (generation !== _loadGeneration) return 'ok';
        if (_guards.diskBaseline.has(STORAGE_KEY_WIRES)) nextBaseline.set(STORAGE_KEY_WIRES, _guards.diskBaseline.get(STORAGE_KEY_WIRES)!);
        _guards.diskBaseline = nextBaseline;
        _restoredBaseline = undefined;
        _guards.canvasPersist = nextPersist;
        _guards.zoneWiresOrigin = 'local';
        const resetRemoteWires = _guards.wiresOrigin !== 'local';
        if (resetRemoteWires) _guards.wiresOrigin = null;
        _guards.zoneWiresPersistBlocked = nextZoneWiresBlocked ? 'local-unreadable' : null;
        _guards.unreadableZoneWiresBaseline = JSON.stringify(loadedZoneWires);
        set((state) => ({ canvases, activeCanvasId, ...(resetRemoteWires ? { wireDefinitions: [], wiresLoaded: false } : {}), zoneWireDefinitions: loadedZoneWires, loaded: true, dataOrigin: 'local', loadError: null, hydrationSeq: state.hydrationSeq + 1, ...syncDerivedState(canvases, activeCanvasId) }));
        span.set(
          ATTR.canvasCount(canvases.length),
          ATTR.canvasViewCount(countBucket(canvases.reduce((n, c) => n + c.views.length, 0))),
        );
      } catch (err) { // telemetry-exempt: clubhouse.canvas.load reports it as canvas_load_failed, and loadError shows it.
        if (generation !== _loadGeneration) return 'ok';
        // Unexpected failure — never substitute an empty canvas, which the
        // next autosave would persist over the user's data.
        _guards.canvasPersist = 'blocked';
        loadResult = 'failed';
        rendererLog('canvas', 'error', 'loadCanvas failed — not loading, saves blocked', {
          meta: { error: errorText(err) },
        });
        set({ loaded: false, dataOrigin: null, loadError: `Canvas failed to load: ${errorText(err)}` });
      }
      span.set(ATTR.canvasLoadResult(loadResult));
      return loadResult;
    }, { classify: canvasLoadOutcome }).then((): void => undefined),

    saveCanvas: async (storage, token) => {
      const generation = _loadGeneration;
      const assertCurrent = () => {
        if (token?.cancelled || generation !== _loadGeneration) throw new Error('Canvas source changed before the local save completed');
      };
      const diskBaseline = _guards.diskBaseline;
      if (_restoredBaseline && await verifyRestoredDisk(storage)) return;
      if (_guards.canvasPersist === 'blocked') {
        persist.guardBlocked('canvas', 'not_hydrated');
        rendererLog('canvas', 'warn', 'saveCanvas skipped — canvas was not hydrated from storage');
        return;
      }
      if (_guards.canvasPersist === 'verify-empty') {
        // Hydration found nothing. Confirm that's still true before the first
        // write — a transiently unavailable directory reads back as missing.
        let primary: unknown;
        let backup: unknown;
        try {
          primary = await storage.read(STORAGE_KEY_INSTANCES);
          assertCurrent();
          backup = await storage.read(STORAGE_KEY_INSTANCES_BACKUP);
          assertCurrent();
        } catch (err) {
          rendererLog('canvas', 'warn', 'saveCanvas failed — could not confirm storage is empty', {
            meta: { error: errorText(err) },
          });
          // Keep the guard closed and let autosave retain the edits and offer Retry.
          throw err;
        }
        const hasData = (v: unknown) => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0);
        if (hasData(primary) || hasData(backup)) {
          persist.guardBlocked('canvas', 'verify_empty');
          rendererLog('canvas', 'error', 'Canvas data appeared after an empty load — reloading instead of overwriting it');
          await get().loadCanvas(storage);
          return;
        }
        // The guard may have closed while we read (hydrateFromRemote); keep it closed.
        if (_guards.canvasPersist !== 'verify-empty') return;
        _guards.canvasPersist = 'ok';
      }
      if (_guards.canvasPersist === 'snapshot-first') {
        // If this write fails we stay in 'snapshot-first' and retry next save.
        await writeInOrder(storage, `${STORAGE_KEY_INSTANCES_RECOVERY_PREFIX}${Date.now()}`, _guards.recoverySnapshot, assertCurrent);
        assertCurrent();
        if (_guards.canvasPersist !== 'snapshot-first') return;
        _guards.recoverySnapshot = undefined;
        _guards.canvasPersist = 'ok';
      }
      if (_guards.canvasPersist !== 'ok') return;
      if (_guards.zoneWiresPersistBlocked === 'local-unreadable' && JSON.stringify(get().zoneWireDefinitions) !== _guards.unreadableZoneWiresBaseline) {
        throw new Error('Canvas zone connection changes not saved: persisted zone connections could not be read');
      }

      assertCurrent();
      // Capture everything before the first await: the store can switch to a
      // satellite's canvas while these writes are in flight.
      const { canvases, activeCanvasId, zoneWireDefinitions } = get();
      const zoneWiresBlocked = _guards.zoneWiresPersistBlocked;
      const zoneData = zoneWireDefinitions.map(zoneWireRecord);
      const data: CanvasInstanceData[] = canvases.map((c) => ({
        id: c.id,
        name: c.name,
        views: c.views,
        viewport: c.viewport,
        nextZIndex: c.nextZIndex,
        minimapAutoHide: c.minimapAutoHide,
        elkAlgorithm: c.elkAlgorithm,
        elkDirection: c.elkDirection,
        layoutCenterId: c.layoutCenterId,
      }));
      // Ordered double-write for crash recovery. Write the backup FIRST, then
      // the primary. A crash can tear at most one of the two files, so the
      // other is always a complete (old-or-new) copy that loadCanvas can fall
      // back to. We intentionally avoid an atomic temp-file+rename here: the
      // extra filesystem events it generates regress unrelated plugins on
      // Linux CI, whereas an ordered pair of plain writes does not.
      await writeInOrder(storage, STORAGE_KEY_INSTANCES_BACKUP, data, assertCurrent);
      diskBaseline.set(STORAGE_KEY_INSTANCES_BACKUP, diskFingerprint(data));
      assertCurrent();
      await writeInOrder(storage, STORAGE_KEY_INSTANCES, data, assertCurrent);
      diskBaseline.set(STORAGE_KEY_INSTANCES, diskFingerprint(data));
      assertCurrent();
      await writeInOrder(storage, STORAGE_KEY_ACTIVE, activeCanvasId, assertCurrent);
      assertCurrent();

      // Persist zone wire definitions — the canvas-owned source of truth for
      // zone-level wires. They survive reload and feed the annex snapshot.
      if (!zoneWiresBlocked) {
        await writeInOrder(storage, STORAGE_KEY_ZONE_WIRES, zoneData, assertCurrent);
        diskBaseline.set(STORAGE_KEY_ZONE_WIRES, diskFingerprint(zoneData));
      }
      assertCurrent();
      if (get().dataOrigin === 'local') _failedLocalState = undefined;
    },

    loadWires: async (storage, onDefinitionsReady) => {
      const generation = _loadGeneration;
      if (_wiresLoading?.generation === generation) return;
      const loading: WireLoad = { generation };
      _wiresLoading = loading;
      if (_guards.wiresPersistBlocked !== 'local-unreadable') _guards.unreadableWiresBaseline = JSON.stringify(_guards.wiresOrigin === 'remote' ? [] : get().wireDefinitions);
      const wiresNotLoaded = () => {
        _guards.wiresPersistBlocked = 'local-unreadable';
        const clearRemote = _guards.wiresOrigin === 'remote';
        _guards.wiresOrigin = 'local';
        set({ ...(clearRemote ? { wireDefinitions: [] } : {}), wiresLoaded: true });
      };
      try {
        let saved: McpBindingEntry[] | null;
        try {
          saved = await withCanvasPersistenceTimeout(readWithRetry(storage, STORAGE_KEY_WIRES)) as McpBindingEntry[] | null;
        } catch (err) {
          // Unreadable — mark loaded so canvas autosave isn't held up, but
          // block saveWires so the empty list never overwrites the real wires.
          if (generation !== _loadGeneration) return;
          tel.exception(err, { handled: true });
          rendererLog('canvas', 'error', 'Canvas wires unreadable — wire saves disabled for this session', {
            meta: { error: errorText(err) },
          });
          wiresNotLoaded();
          return;
        }
        if (generation !== _loadGeneration) return;
        _guards.diskBaseline.set(STORAGE_KEY_WIRES, diskFingerprint(saved));
        // Re-open the guard only with the set() that swaps in local wires: the
        // store may still hold a satellite's (hydrateFromRemote), and they must
        // never be saved here. No local wires means none, not the satellite's.
        if (!saved || !Array.isArray(saved) || saved.length === 0) {
          _guards.wiresPersistBlocked = null;
          _guards.wiresOrigin = 'local';
          set({ wireDefinitions: [], wiresLoaded: true });
          return;
        }

        // Restore each binding, skipping stale ones whose source/target no
        // longer exist. Bindings reference agentIds (durable_*/quick_*),
        // groupProjectIds, or browser widget view IDs. The same rules run in
        // the main process when it rebuilds bindings at startup (#1544).
        // Wire definitions are stored in the canvas store so they survive agent
        // sleep/wake cycles independently of the MCP binding runtime.
        const allViews = get().canvases.flatMap((c) => c.views);
        const restoredDefinitions = reconcilePersistedWires(saved, allViews);
        await refreshGroupNames(restoredDefinitions);
        if (generation !== _loadGeneration) return;
        const publish = () => {
          _guards.wiresPersistBlocked = null;
          _guards.wiresOrigin = 'local';
          set({ wireDefinitions: restoredDefinitions, wiresLoaded: true });
        };
        // A local panel can work with the complete list before the first bind
        // finishes. Never publish a second time over edits made during a bind.
        const showNow = onDefinitionsReady && get().dataOrigin === 'local';
        const restoring = new Set(restoredDefinitions);
        const delayed: Promise<void>[] = [];
        if (showNow) {
          loading.local = restoredDefinitions;
          publish();
          onDefinitionsReady(restoring);
        }
        for (const entry of restoredDefinitions) {
          // A switch stops new binds. An already issued bind must still apply
          // the last local instructions and disabled tools, even after a switch.
          const current = () => {
            const wires = loading.local;
            if (!wires || wires === restoredDefinitions) return entry;
            return wires.find((w) => w.agentId === entry.agentId && w.targetId === entry.targetId);
          };
          const def = generation === _loadGeneration ? current() : undefined;
          if (!def) {
            restoring.delete(entry);
            continue;
          }
          // Keep each pending pair out of the periodic reconciliation pass.
          // A stalled bind can finish late, including applying its settings,
          // without holding up all later connections.
          // Failed attempts keep the definition for the next reconciliation.
          const finish = () => { restoring.delete(entry); };
          const binding = bindWireDefinition(def, current).then(finish, finish);
          try {
            if (showNow) await withCanvasPersistenceTimeout(binding);
            else await binding;
          } catch { // telemetry-exempt: a slow bind is awaited later with the delayed binds.
            delayed.push(binding);
          }
        }
        if (!showNow && generation === _loadGeneration) publish();
        if (delayed.length) await Promise.all(delayed);
      } catch (err) {
        // Restore failed part-way — keep whatever was persisted rather than
        // overwriting it with a partial list, but don't hold up canvas autosave.
        if (generation !== _loadGeneration) return;
        tel.exception(err, { handled: true });
        rendererLog('canvas', 'error', 'Canvas wire restore failed — wire saves disabled for this session', {
          meta: { error: errorText(err) },
        });
        wiresNotLoaded();
      } finally {
        if (_wiresLoading === loading) _wiresLoading = undefined;
      }
    },

    saveWires: async (storage, token) => {
      const generation = _loadGeneration;
      const diskBaseline = _guards.diskBaseline;
      if (_restoredBaseline && await verifyRestoredDisk(storage)) return;
      if (_guards.wiresPersistBlocked === 'remote') return;
      if (_guards.wiresPersistBlocked === 'local-unreadable') {
        if (JSON.stringify(get().wireDefinitions) !== _guards.unreadableWiresBaseline) {
          throw new Error('Canvas connection changes not saved: persisted connections could not be read');
        }
        rendererLog('canvas', 'warn', 'saveWires skipped — persisted wires could not be read');
        return;
      }
      const assertCurrent = () => {
        if (token?.cancelled || generation !== _loadGeneration) throw new Error('Canvas source changed before the local connection save');
      };
      assertCurrent();
      // Persist wire definitions — the canvas-owned source of truth.
      // Unlike MCP bindings, wire definitions are not cleared when agents sleep.
      const data = get().wireDefinitions.map((wire) => ({
        ...wireRecord(wire),
        ...(wire.routedPath ? { routedPath: wire.routedPath } : {}),
      }));
      await writeInOrder(storage, STORAGE_KEY_WIRES, data, assertCurrent);
      diskBaseline.set(STORAGE_KEY_WIRES, diskFingerprint(data));
      if (token?.cancelled || generation !== _loadGeneration) throw new Error('Canvas source changed before the local connection save completed');
      if (get().dataOrigin === 'local') _failedLocalState = undefined;
    },

    markSaveTimedOut: (token) => {
      // Stop this writer even when no satellite snapshot has arrived. A newer
      // save may already be running, so a timeout must not invalidate it.
      if (token) token.cancelled = true;
      else ++_loadGeneration;
      if (get().dataOrigin === 'local') _restoredBaseline = _guards.diskBaseline;
      set({ autosaveFailed: true });
    },

    restoreFailedLocalState: async (storage) => {
      if (!_failedLocalState) return false;
      const local = _failedLocalState;
      _failedLocalState = undefined;
      ++_loadGeneration;
      _guards = local.guards;
      _restoredBaseline = _guards.diskBaseline;
      set({ ...local.state, autosaveFailed: true, hydrationSeq: get().hydrationSeq + 1 });
      try {
        const recovered = await verifyRestoredDisk(storage);
        if (!recovered && !get().wiresLoaded && get().dataOrigin === 'local') {
          const pending = get().wireDefinitions;
          const generation = _loadGeneration;
          // These wires were edited before the previous local read finished;
          // a failed re-read must not classify them as already persisted.
          _guards.wiresPersistBlocked = 'local-unreadable';
          _guards.unreadableWiresBaseline = '[]';
          await withCanvasPersistenceTimeout(get().loadWires(storage));
          if (generation === _loadGeneration && pending.length) {
            for (const wire of pending) {
              get().addWireDefinition(wire);
              get().updateWireDefinition(wire.agentId, wire.targetId, wire);
            }
          }
        }
      } catch (error) {
        tel.exception(error, { handled: true });
        rendererLog('canvas', 'warn', 'Could not resume retained canvas save', { meta: { error: errorText(error) } });
      }
      return true;
    },

    hydrateFromRemote: (canvasData, activeId, remoteWireDefinitions?, remoteZoneWireDefinitions?, source?) => {
      if (!canvasData || !Array.isArray(canvasData) || canvasData.length === 0) return;
      const local = get();
      if (local.dataOrigin === 'local' && local.autosaveFailed) {
        _failedLocalState = {
          state: {
            ...local,
            wireDefinitions: _guards.wiresOrigin === 'local' ? local.wireDefinitions : [],
            zoneWireDefinitions: _guards.zoneWiresOrigin === 'local' ? local.zoneWireDefinitions : [],
          },
          guards: { ..._guards },
        };
      }
      ++_loadGeneration;
      _restoredBaseline = undefined;
      // From here the store holds a satellite's canvas, which must never be
      // written to this machine's storage (the app canvas store is shared by
      // the local and remote views). The next loadCanvas/loadWires from local
      // storage re-opens the guards.
      _guards.canvasPersist = 'blocked';
      _guards.wiresPersistBlocked = 'remote';
      _guards.zoneWiresPersistBlocked = 'remote';
      _guards.wiresOrigin = 'remote';
      _guards.zoneWiresOrigin = 'remote';
      const existingCanvasMap = new Map(local.canvases.map((c) => [c.id, c]));

      const canvases: CanvasInstance[] = (canvasData as CanvasInstanceData[]).map((s) =>
        normalizeCanvasInstance(s, { source: 'remote', existing: existingCanvasMap.get(s?.id) }),
      );

      // Preserve the controller's active canvas tab if the user hasn't switched
      // on the satellite. Only follow satellite active tab on first hydration.
      const wanted = [...(local.loaded ? [local.activeCanvasId] : []), activeId];
      const resolvedActive = wanted.find((id) => canvases.some((c) => c.id === id)) ?? canvases[0].id;

      set((state) => ({
        canvases, activeCanvasId: resolvedActive, loaded: true, dataOrigin: 'remote', remoteSource: source ?? null, wiresLoaded: true, hydrationSeq: state.hydrationSeq + 1,
        // Wire definitions are already namespaced by the annex client handler.
        // An empty list means all wires were removed; only an absent one leaves them as they are.
        ...(Array.isArray(remoteWireDefinitions) && { wireDefinitions: remoteWireDefinitions as McpBindingEntry[] }),
        ...(Array.isArray(remoteZoneWireDefinitions) && { zoneWireDefinitions: remoteZoneWireDefinitions as ZoneWireDefinition[] }),
        ...syncDerivedState(canvases, resolvedActive),
      }));
    },

    ...canvasEditingActions(set, get, projectId),
  }));
  // Wire definitions can also change while removing views, or applying navigation. Track every local mutation centrally.
  store.subscribe((state, previous) => {
    if (state.dataOrigin !== 'local' || previous.dataOrigin !== 'local') return;
    if (state.wireDefinitions !== previous.wireDefinitions) {
      _guards.wiresOrigin = 'local';
      // Track edits and deletions only for the local list this load published.
      if (_wiresLoading?.local && _wiresLoading.generation === _loadGeneration) {
        _wiresLoading.local = state.wireDefinitions;
      }
    }
    if (state.zoneWireDefinitions !== previous.zoneWireDefinitions) _guards.zoneWiresOrigin = 'local';
  });
  return store;
}
