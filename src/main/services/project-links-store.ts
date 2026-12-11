import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import {
  applyProjectLinksOp, legacyProjectLinkRecords, mergeProjectLinkRecords, parseProjectLinkRecords,
  parseProjectLinksOp, parseIncomingProjectLinkRecords, PROJECT_LINKS_MAX_RECORDS, projectLinkGroups, projectLinkPairKey, projectLinksView, PROJECT_LINKS_PAGE_SIZE,
  collectProjectLinkTombstones, mergeIncomingProjectLinkRecords, isNetworkMachine, PROJECT_LINKS_REMOVED_RETENTION_MS,
  type ForgottenComputers, type ProjectLinkRecord, type ProjectLinksView,
} from '../../shared/project-links';
import { createSettingsStore, peekStoredSettingsSync } from './settings-store';
import { getIdentity } from './annex-identity';
import { appLog } from './log-service';
import { auditChanged, currentSettingsOrigin } from './settings-audit';
import { bindCreatedRecords, capturePairing, onPairingRetired, PairingNotCurrentError, rebindRecord, recordActive, remotePeers } from './pairing-bindings';

interface Saved { version: 1; records: ProjectLinkRecord[]; migrated: string[]; forgotten?: ForgottenComputers }
export interface ProjectLinksChange { source?: string; recordsChanged: boolean }
interface StoreOptions {
  read(): Saved;
  save(value: Saved, current?: () => boolean): Promise<void>;
  self(): string | null;
  legacyMirror(): unknown;
  now?(): number;
  /** The record cap, PROJECT_LINKS_MAX_RECORDS unless a test lowers it. */
  maxRecords?: number;
  /**
   * Whether a link may act: false when it was made under a pairing with another
   * computer that has since ended. Kept, and Keep separate always applies.
   */
  active?(record: ProjectLinkRecord): boolean;
  /**
   * Bind links a write creates to the pairing with each other computer now, and
   * the ones a person linked again here to the pairing as it is now. Runs before
   * the save; if it throws, nothing is written.
   */
  bind?(created: readonly ProjectLinkRecord[], relinked: readonly ProjectLinkRecord[]): void;
}

/** A durable replica, serialized so disk writes and incoming merges cannot overtake each other. */
export class ProjectLinksStore {
  private state: Saved | undefined;
  private revision = 0;
  private pending: Promise<unknown> = Promise.resolve();
  private pendingLegacy: unknown;
  private listeners = new Set<(change: ProjectLinksChange) => void>();
  private reportedFull = false;
  constructor(private options: StoreOptions) {}
  private get max(): number { return this.options.maxRecords ?? PROJECT_LINKS_MAX_RECORDS; }
  /** At the record cap: another computer's records may be missing here. */
  full(): boolean { return this.get().records.length >= this.max; }
  /** Merge records from another computer or a legacy source, saying so once when some don't fit. */
  private take(records: ProjectLinkRecord[], incoming: readonly ProjectLinkRecord[], forgotten?: ForgottenComputers) {
    const result = mergeIncomingProjectLinkRecords(records, incoming, forgotten, this.max);
    if (result.skipped > 0 && !this.reportedFull) {
      this.reportedFull = true;
      appLog('core:annex', 'error', 'Project links are at their record limit, so some new ones were not saved. Changes to saved pairs still sync.', {
        meta: { limit: this.max, skipped: result.skipped },
      });
    } else if (result.records.length < this.max) this.reportedFull = false;
    return result;
  }
  private get(): Saved { return this.state ??= this.options.read(); }
  /** Every saved record, inactive ones included. */
  records(): ProjectLinkRecord[] { return structuredClone(this.get().records); }
  /** Which links act changed without any record changing, as when a pairing ends: views read again; records stay. */
  activityChanged(): void {
    for (const listener of this.listeners) {
      try { listener({ recordsChanged: false }); }
      catch (error) { // telemetry-exempt: committed settings survive a failed observer
        appLog('core:annex', 'warn', 'Project link observer failed', { meta: { error: error instanceof Error ? error.message : String(error) } });
      }
    }
  }
  /** A link that acts: Keep separate always does; a link only while its pairings are current. */
  private acts = (record: ProjectLinkRecord) => !record.linked || (this.options.active?.(record) ?? true);
  private acting(): ProjectLinkRecord[] { return this.get().records.filter(this.acts); }
  /** What this computer shares with others: nothing made under an ended pairing. */
  publishable(): ProjectLinkRecord[] { return structuredClone(this.acting()); }
  groups() { return projectLinkGroups(this.acting()); }
  page(after?: string): { records: ProjectLinkRecord[]; next?: string } {
    const rows = this.get().records;
    let low = 0, high = rows.length;
    if (after !== undefined) while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (projectLinkPairKey(...rows[middle].projects) <= after) low = middle + 1;
      else high = middle;
    }
    // Skip what isn't shared, and keep reading so a page is empty only at the end.
    const records: ProjectLinkRecord[] = [];
    let index = low;
    for (; index < rows.length && records.length < PROJECT_LINKS_PAGE_SIZE; index++) if (this.acts(rows[index])) records.push(structuredClone(rows[index]));
    const more = rows.slice(index).some(this.acts);
    return { records, ...(more && records.length > 0 && { next: projectLinkPairKey(...records[records.length - 1].projects) }) };
  }
  view(): ProjectLinksView {
    const self = this.options.self();
    if (!self) return { revision: this.revision, links: [], keptSeparate: [] };
    const view = projectLinksView(this.acting(), self, this.revision);
    const inactive = projectLinksView(this.get().records.filter((r) => !this.acts(r)), self, this.revision).links;
    return { ...view, ...(inactive.length > 0 && { inactive }) };
  }
  ready(): boolean {
    const self = this.options.self();
    return !!self && this.get().migrated.includes(`${self}/mirror`);
  }
  onChange(listener: (change: ProjectLinksChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private update(change: (state: Saved) => Saved, source?: string, current: () => boolean = () => true,
    binding: { bind: boolean; relinked?: (previous: Saved, next: Saved) => ProjectLinkRecord[]; onCommitted?: () => void } = { bind: true }): Promise<ProjectLinksView> {
    const work = async () => {
      if (!current()) throw new Error('Project link pairing changed.');
      const previous = this.get(), next = change(previous);
      if (next !== previous) {
        if (binding.bind && this.options.bind) {
          const before = new Set(previous.records.map((r) => projectLinkPairKey(...r.projects)));
          this.options.bind(next.records.filter((r) => !before.has(projectLinkPairKey(...r.projects))), binding.relinked?.(previous, next) ?? []);
        }
        await this.options.save(next, current);
        binding.onCommitted?.();
        this.state = next;
        this.revision++;
        for (const listener of this.listeners) {
          try { listener({ source, recordsChanged: next.records !== previous.records }); }
          catch (error) { // telemetry-exempt: committed settings survive a failed observer
            appLog('core:annex', 'warn', 'Project link observer failed', { meta: { error: error instanceof Error ? error.message : String(error) } });
          }
        }
      }
      return this.view();
    };
    const result = this.pending.then(work, work);
    this.pending = result;
    return result;
  }
  /** Each computer imports each legacy source once, at clock zero, without rewriting it. */
  migrate(legacy?: unknown): Promise<ProjectLinksView> {
    if (legacy !== undefined) this.pendingLegacy = legacy;
    return this.update((state) => {
      const self = this.options.self();
      if (!self) return state;
      let records = state.records;
      const migrated = [...state.migrated];
      for (const kind of ['mirror', 'renderer'] as const) {
        const key = `${self}/${kind}`;
        if (migrated.includes(key) || kind === 'renderer' && this.pendingLegacy === undefined) continue;
        const raw = kind === 'renderer' ? this.pendingLegacy : this.options.legacyMirror();
        const taken = this.take(records, legacyProjectLinkRecords(raw, self), state.forgotten);
        records = taken.records;
        // A source that didn't fit is imported again once there is room.
        if (taken.skipped === 0) migrated.push(key);
      }
      return records === state.records && migrated.length === state.migrated.length ? state : { ...state, records, migrated };
    }, undefined, undefined, { bind: false });
  }
  /**
   * A change made on this computer. `byPerson`: a person in this computer's
   * window made it, so a pair they link again that was made under an ended
   * pairing is bound to the pairing as it is now. An agent's link never is.
   */
  apply(raw: unknown, current?: () => boolean, byPerson = false, onCommitted?: () => void): Promise<ProjectLinksView> {
    const op = parseProjectLinksOp(raw);
    return this.update((state) => {
      const self = this.options.self();
      if (!self) throw new Error('Annex identity is not ready for project links.');
      // Groups come from the links that act, so linking an inactive pair again is a change.
      const records = applyProjectLinksOp(state.records, op, self, (this.options.now ?? Date.now)(), state.records.filter(this.acts));
      return records === state.records ? state : { ...state, records };
    }, undefined, current, { bind: true, onCommitted, relinked: (previous, next) => {
      if (!byPerson || op.type !== 'link') return [];
      const was = new Map(previous.records.map((r) => [projectLinkPairKey(...r.projects), r]));
      return next.records.filter((r) => { const old = was.get(projectLinkPairKey(...r.projects)); return r.linked && !!old && old !== r; });
    } });
  }
  merge(raw: unknown, source: string, current?: () => boolean): Promise<ProjectLinksView> {
    const incoming = parseIncomingProjectLinkRecords(raw, PROJECT_LINKS_MAX_RECORDS, (this.options.now ?? Date.now)());
    return this.update((state) => {
      const { records } = this.take(state.records, incoming, state.forgotten);
      return records === state.records ? state : { ...state, records };
    }, source, current);
  }
  /**
   * Collect the tombstones of computers removed from the network (`removed`:
   * machine to removal time) once the retention period has passed.
   */
  collect(removed: ReadonlyMap<string, number>): Promise<ProjectLinksView> {
    return this.update((state) => {
      const self = this.options.self();
      if (!self) return state;
      const cutoff = (this.options.now ?? Date.now)() - PROJECT_LINKS_REMOVED_RETENTION_MS;
      const due = new Map([...removed].filter(([machine, at]) => machine !== self && at <= cutoff));
      const { records, forgotten } = collectProjectLinkTombstones(state.records, due, state.forgotten);
      if (records === state.records) return state;
      appLog('core:annex', 'info', 'Cleared project link choices for removed computers', { meta: { count: state.records.length - records.length } });
      return { ...state, records, forgotten };
    }, undefined, undefined, { bind: false });
  }
}

/** The other computers a link names: the pairings it is bound to. */
const linkPeers = (record: ProjectLinkRecord) => remotePeers(record.projects.map((p) => p.machine));
const linkKey = (record: ProjectLinkRecord) => projectLinkPairKey(...record.projects);
/** A link acts only under the pairings it was made under; Keep separate always applies. */
export function projectLinkActive(record: ProjectLinkRecord): boolean {
  const peers = linkPeers(record);
  return !record.linked || peers.length === 0 || recordActive('project-link', linkKey(record), peers);
}
const NOT_PAIRED = 'A computer in this link isn’t paired now. Pair it again, then link these projects again.';
function bindProjectLinks(created: readonly ProjectLinkRecord[], relinked: readonly ProjectLinkRecord[]): void {
  // Refused, before anything is written, while a computer a relinked pair names isn't paired now.
  if (relinked.some((record) => linkPeers(record).some((peer) => !capturePairing(peer)()))) throw new Error(NOT_PAIRED);
  bindCreatedRecords('project-link', created.map((r) => ({ key: linkKey(r), peers: linkPeers(r) })));
  for (const record of relinked) {
    const peers = linkPeers(record);
    if (!peers.length) continue;
    try { rebindRecord('project-link', linkKey(record), peers); }
    catch (error) {
      if (error instanceof PairingNotCurrentError) throw new Error(NOT_PAIRED);
      throw error;
    }
  }
}

function parseSaved(raw: Record<string, unknown>): Saved {
  if (raw.version !== 1 || !Array.isArray(raw.migrated) || !raw.migrated.every((k) => typeof k === 'string' && k.length <= 160)) throw new Error('Invalid shared project links.');
  const forgotten = raw.forgotten as ForgottenComputers | undefined;
  if (forgotten !== undefined && (!forgotten || typeof forgotten !== 'object' || Array.isArray(forgotten)
    || !Object.entries(forgotten).every(([machine, at]) => isNetworkMachine(machine) && Number.isSafeInteger(at) && at >= 0))) throw new Error('Invalid shared project links.');
  return { version: 1, records: mergeProjectLinkRecords([], parseProjectLinkRecords(raw.records)), migrated: raw.migrated as string[], ...(forgotten && { forgotten }) };
}
let store: ProjectLinksStore | undefined;
export function projectLinksStore(): ProjectLinksStore {
  if (store) return store;
  let unreadable = false;
  const disk = createSettingsStore<Saved>('network-project-links.json', { version: 1, records: [], migrated: [] }, parseSaved, {
    atomic: true, mode: 0o600, rollBackFailedSaves: true,
    onLoad: (result) => {
      if ('error' in result) unreadable = (result.error as NodeJS.ErrnoException)?.code !== 'ENOENT';
      else { try { parseSaved(JSON.parse(result.raw)); } catch { unreadable = true; /* telemetry-exempt: never overwrite an unreadable shared record */ } }
    },
  });
  store = new ProjectLinksStore({
    read: () => { const value = disk.get(); if (unreadable) throw new Error('Shared project links could not be read.'); return value; },
    save: (value, current) => disk.save(value, { prepare: async () => {}, check: () => { if (current && !current()) throw new Error('Project link pairing changed.'); } }),
    self: () => getIdentity()?.fingerprint.toLowerCase() ?? null,
    active: projectLinkActive,
    bind: bindProjectLinks,
    legacyMirror: () => {
      try { const raw = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'handoff-project-links.json'), 'utf8')); return { links: raw.groups }; }
      catch (error) { // telemetry-exempt: no legacy file is normal; corrupt legacy values are left untouched
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') appLog('core:annex', 'warn', 'Legacy project links could not be imported');
        return undefined;
      }
    },
  });
  const created = store;
  // A pairing that ends switches its links off: windows showing them read the view again.
  onPairingRetired(() => created.activityChanged());
  return store;
}
export function hydrateProjectLinks(legacy?: unknown): Promise<ProjectLinksView> { return projectLinksStore().migrate(legacy); }
export async function changeProjectLinks(raw: unknown): Promise<ProjectLinksView> {
  const origin = currentSettingsOrigin();
  let current: (() => boolean) | undefined;
  if (origin.surface === 'mcp' && origin.actorId) {
    const { projectLinkMcpAuthorization } = await import('./clubhouse-mcp/tools/project-link-tools');
    current = await projectLinkMcpAuthorization(origin.actorId, raw);
  } else if (origin.surface !== 'ui' || origin.actorId) throw new Error('Only the person can link projects.');
  const view = await projectLinksStore().apply(raw, current, origin.surface === 'ui' && !origin.actorId);
  await auditChanged('app', 'annex.project_links');
  return view;
}
/**
 * Apply a project link operation on behalf of a verified paired human controller
 * (mTLS + controlsThisMachine + withSettingsSurface). Rechecks `current()` at commit.
 */
export async function changeProjectLinksFromController(
  raw: unknown,
  current: () => boolean,
): Promise<{ view: ProjectLinksView; committed: boolean }> {
  const origin = currentSettingsOrigin();
  if ((origin.surface !== 'annex_desktop' && origin.surface !== 'mobile') || !origin.actorId) {
    throw new Error('Only a paired controller can apply remote project links.');
  }
  if (!current()) throw new Error('Project link pairing changed.');
  let committed = false;
  const view = await projectLinksStore().apply(raw, current, true, () => { committed = true; });
  await auditChanged('app', 'annex.project_links');
  return { view, committed };
}
/** Undefined while the legacy mirror has not been imported, so old handoff checks can still use it. */
export function sharedHandoffProjectsLinked(local: string, sourceMachine: string, sourceProject: string, localSource: boolean): boolean | undefined {
  const self = getIdentity()?.fingerprint.toLowerCase();
  const shared = projectLinksStore();
  if (!self || !shared.ready()) return undefined;
  return shared.groups().some((group) => group.some((p) => p.machine === self && p.projectId === local)
    && group.some((p) => p.machine === (localSource ? self : sourceMachine.toLowerCase()) && p.projectId === sourceProject));
}
/** Passive native-primary equivalent for phone target inspection; no replica migration or recovery. */
export function inspectSharedHandoffProjectsLinked(local: string, sourceMachine: string, sourceProject: string, localSource: boolean): boolean | undefined {
  const self = getIdentity()?.fingerprint.toLowerCase();
  const raw = peekStoredSettingsSync('network-project-links.json', { maxBytes: 1024 * 1024 });
  if (!self || raw === 'missing') return undefined;
  if (raw === 'unreadable') throw new Error('Project links unreadable.');
  const saved = parseSaved(raw);
  if (!saved.migrated.includes(`${self}/mirror`)) return undefined;
  return projectLinkGroups(saved.records.filter(projectLinkActive)).some(group => group.some(p => p.machine === self && p.projectId === local)
    && group.some(p => p.machine === (localSource ? self : sourceMachine.toLowerCase()) && p.projectId === sourceProject));
}
export function _resetProjectLinksStoreForTesting(): void { store = undefined; }
