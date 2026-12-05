/**
 * GroupProjectRegistry — in-memory CRUD registry with deferred JSON flush.
 * Pattern follows agent-config.ts: Map + dirty tracking + debounced write.
 */

import * as fsp from 'fs/promises';
import { randomBytes } from 'crypto';
import type { GroupProject, GroupProjectCreateOptions, GroupProjectHost, GroupProjectScope } from '../../shared/group-project-types';
import { resolveGroupProjectScope } from '../../shared/group-project-scope';
import { appLog } from './log-service';
import { persist } from '../telemetry/persist';
import { replaceFile, type SettingsCommitPrecondition } from './settings-store';
import * as projectStore from './project-store';
import { groupProjectsDir, registryPath, tombstonesPath } from './group-project-paths';
import { StaleAnswerError } from './group-project-json-file';
import { bindGroupCreation, ownsGroupCreation, groupWritePrecondition, beforeGroupWriteEffect, withoutGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';

/** Main-owned scope transition only; never accepted from IPC or HTTP. */
export interface ScopeRecordTransition {
  record: GroupProject;
  check(): void;
  changed(): void;
}

/**
 * Ids with a delete tombstone (#3356, #3364). Read at load so every reader hides
 * a group project whose delete was interrupted, before the host reconciles it.
 * An unreadable or corrupt file fails closed: every record is hidden until it
 * is repaired, rather than showing one that may be mid-delete.
 */
async function readTombstonedIds(): Promise<Set<string> | 'all'> {
  try {
    const list: unknown = JSON.parse(await fsp.readFile(tombstonesPath(), 'utf-8'));
    if (!Array.isArray(list) || list.some((t) => !t || typeof t.groupProjectId !== 'string')) throw new Error('not a list of tombstones');
    return new Set(list.map((t: { groupProjectId: string }) => t.groupProjectId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    // telemetry-exempt: logged; the host's own read of this file refuses and surfaces it
    appLog('core:group-project', 'error', 'Group project tombstones could not be read; hiding every group project until repaired', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    return 'all';
  }
}

async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

const FLUSH_DELAY_MS = 500;

type ChangeListener = () => void;

type StoredGroupProject = GroupProject & { _scopeInference?: 'legacy-v1' };

function serializeProjects(
  projects: Map<string, GroupProject>, inferredIds: ReadonlySet<string>, priorCandidates: ReadonlyMap<string, GroupProjectScope>,
): string {
  return JSON.stringify([...projects.values()].map((project): StoredGroupProject => ({
    ...project,
    ...(inferredIds.has(project.id) ? { scope: project.scope ?? priorCandidates.get(project.id), _scopeInference: 'legacy-v1' as const } : {}),
  })), null, 2);
}

function sameScope(left: GroupProjectScope | undefined, right: GroupProjectScope): boolean {
  return left?.level === right.level && left.reach === right.reach
    && (left.level !== 'project' || (right.level === 'project' && left.projectId === right.projectId));
}

class GroupProjectRegistry {
  private projects = new Map<string, GroupProject>();
  private creating = new Map<string, { project: GroupProject; scope: GroupWriteScope }>();
  /** Tombstoned ids: kept for the host's cleanup, invisible to every reader. */
  private hidden = new Set<string>();
  /** Tombstones unreadable: hide every record (fail closed). */
  private hideAll = false;
  private inferredScopeIds = new Set<string>();
  private inferredScopeCandidates = new Map<string, GroupProjectScope>();
  private migrationHost: { isReplica(project: GroupProject): boolean; reserveRegistryMigration(id: string): Promise<void> } | null = null;

  /** The host owning this registry also owns migration sequences. */
  setMigrationHost(host: NonNullable<GroupProjectRegistry['migrationHost']>): void {
    this.migrationHost = host;
  }

  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private dirty = false;
  private revision = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFlush: Promise<void> | null = null;
  private pendingPublication: Promise<void> | null = null;
  private listeners = new Set<ChangeListener>();

  /** Load from disk if not already loaded. */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.load().finally(() => { this.loadPromise = null; });
    return this.loadPromise;
  }

  private async load(): Promise<void> {
    let projects = new Map<string, GroupProject>();
    let inferredIds = new Set<string>();
    const priorCandidates = new Map<string, GroupProjectScope>();
    let original = '';
    const rp = registryPath();
    if (await pathExists(rp)) {
      try {
        original = await fsp.readFile(rp, 'utf-8');
        const data: StoredGroupProject[] = JSON.parse(original);
        if (!Array.isArray(data)) throw new Error('Invalid group-projects registry');
        for (const record of data) {
          const { _scopeInference, ...p } = record;
          if (typeof p.id !== 'string' || !p.id || projects.has(p.id)) throw new Error('Invalid or duplicate group-project identity');
          if (_scopeInference !== undefined) {
            if (_scopeInference !== 'legacy-v1') throw new Error('Unrecognized group-project scope inference provenance');
            inferredIds.add(p.id);
            if (p.scope !== undefined) priorCandidates.set(p.id, p.scope);
            delete p.scope;
          }
          // Normalize old entries missing new fields
          if (p.description === undefined) p.description = '';
          if (p.instructions === undefined) p.instructions = '';
          projects.set(p.id, p);
        }
      } catch (err) {
        appLog('core:group-project', 'error', 'Failed to parse group-projects registry', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
        throw err;
      }
    }
    if ([...projects.values()].some((project) => project.scope === undefined)) {
      const { collectLegacyGroupProjectScopes, GroupProjectScopeMigrationError } = await import('./group-project-scope-migration');
      try {
        const inventory = await collectLegacyGroupProjectScopes([...projects.values()]);
        for (const [id, prior] of priorCandidates) {
          if (!sameScope(inventory.scopes.get(id), prior)) {
            throw new GroupProjectScopeMigrationError(`Scope inference for ${id} no longer matches the recorded candidate; explicit scope confirmation is required.`);
          }
        }
        if (inventory.scopes.size > 0) {
          const candidates = new Map([...projects].map(([id, project]) => [
            id, { ...project, ...(inventory.scopes.has(id) ? { scope: inventory.scopes.get(id) } : {}) },
          ]));
          const candidateIds = new Set([...inferredIds, ...inventory.scopes.keys()]);
          await inventory.assertUnchanged();
          await this.writeSnapshot(serializeProjects(candidates, candidateIds, priorCandidates));
          try {
            await inventory.assertUnchanged();
          } catch (error) {
            try {
              await this.writeSnapshot(original);
            } catch (rollbackError) {
              throw Object.assign(new Error(`Scope migration inventory changed and rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`), {
                errors: [error, rollbackError],
              });
            }
            throw error;
          }
          projects = candidates;
          inferredIds = candidateIds;
          for (const [id, scope] of inventory.scopes) priorCandidates.set(id, { ...scope });
        }
      } catch (error) {
        if (!(error instanceof GroupProjectScopeMigrationError)) throw error;
        appLog('core:group-project', 'warn', 'Group project scope migration deferred until a complete inventory is available', {
          meta: { error: error.message, retryable: true, retry: 'next startup' },
        });
      }
    }
    const tombstoned = await readTombstonedIds();
    // Only the authoritative host migrates legacy polling groups. Persist before
    // exposing the loaded records so the next launch cannot restore polling.
    if (tombstoned !== 'all' && [...projects.values()].some((project) => project.metadata?.pollingEnabled === true && !tombstoned.has(project.id))) {
      const host = this.migrationHost ?? (await import('./group-project-host')).groupProjectHost;
      let migrated = false;
      for (const project of projects.values()) {
        if (project.metadata?.pollingEnabled !== true || tombstoned.has(project.id) || host.isReplica(project)) continue;
        await host.reserveRegistryMigration(project.id);
        const { pollingEnabled: _retired, ...metadata } = project.metadata;
        project.metadata = metadata;
        migrated = true;
      }
      if (migrated) await this.writeSnapshot(serializeProjects(projects, inferredIds, priorCandidates));
    }
    this.hideAll = tombstoned === 'all';
    this.hidden = tombstoned === 'all' ? new Set() : tombstoned;
    this.projects = projects;
    this.inferredScopeIds = inferredIds;
    this.inferredScopeCandidates = priorCandidates;
    this.loaded = true;
  }

  private async writeSnapshot(data: string, precondition?: SettingsCommitPrecondition): Promise<void> {
    if (precondition) { await precondition.prepare(); precondition.check(); }
    await ensureDir(groupProjectsDir());
    await persist.timed('group_registry', () => replaceFile(registryPath(), data, undefined, precondition));
  }

  private scheduleFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      void this.flush().catch((err) => {
        appLog('core:group-project', 'error', 'Failed to write group-projects registry', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      });
    }, FLUSH_DELAY_MS);
  }

  /** Flush pending changes to disk. */
  async flush(precondition?: SettingsCommitPrecondition): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingFlush) {
      await this.pendingFlush;
      return this.flush(precondition);
    }
    if (!this.dirty) return;

    const revision = this.revision;
    const data = serializeProjects(this.projects, this.inferredScopeIds, this.inferredScopeCandidates);
    const flushPromise = (async () => {
      await this.writeSnapshot(data, precondition);
      if (this.revision === revision) this.dirty = false;
    })().finally(() => {
      if (this.pendingFlush === flushPromise) this.pendingFlush = null;
    });

    this.pendingFlush = flushPromise;
    await flushPromise;
    if (this.dirty) await this.flush(precondition);
  }

  private markDirty(): void {
    this.dirty = true;
    this.revision++;
    this.scheduleFlush();
    this.notifyListeners();
  }

  private notifyListeners(): void {
    for (const fn of this.listeners) {
      try { withoutGroupWriteScope(fn); } catch { /* ignore */ }
    }
  }

  /**
   * Only the host service calls this (#3356). `isUnusedId` lets it refuse ids
   * a deleted group project left behind.
   */
  async create(
    name: string, options?: GroupProjectCreateOptions, host: GroupProjectHost = { machine: null },
    resolveScope: (options: unknown, registered: ReadonlySet<string>) => GroupProjectScope = resolveGroupProjectScope,
    isUnusedId: (id: string) => boolean = () => true,
    metadata: Record<string, unknown> = {},
  ): Promise<GroupProject> {
    await this.ensureLoaded();
    const registered = new Set(options === undefined ? [] : (await projectStore.list()).map((project) => project.id));
    const scope = resolveScope(options, registered);
    let id: string;
    // Ids stay unique across machines (#3356): 48 random bits beside the time.
    do id = `gp_${Date.now()}_${randomBytes(6).toString('hex')}`;
    while (this.projects.has(id) || this.creating.has(id) || !isUnusedId(id));
    const project: GroupProject = {
      id,
      name,
      description: '',
      instructions: '',
      createdAt: new Date().toISOString(),
      scope,
      host: { machine: host.machine },
      metadata: { ...metadata },
    };
    const creation = bindGroupCreation(id);
    if (creation) this.creating.set(id, { project, scope: creation });
    else { this.projects.set(id, project); this.markDirty(); }
    return project;
  }

  /** Publish only the fully initialized private record, with original native commit authority. */
  async publishCreation(id: string): Promise<void> {
    const entry = this.creating.get(id);
    if (!entry || !ownsGroupCreation(id)) throw new Error('The original group creation is unavailable.');
    // Reserve the publication queue before yielding, including the initial flush.
    // Each snapshot must include every earlier admitted private publication.
    const publication = Promise.resolve(this.pendingPublication).catch(() => {}).then(() => this.commitCreation(id, entry));
    this.pendingPublication = publication;
    try { await publication; }
    finally { if (this.pendingPublication === publication) this.pendingPublication = null; }
  }

  private async commitCreation(id: string, entry: { project: GroupProject; scope: GroupWriteScope }): Promise<void> {
    entry.scope.check();
    await this.flush();
    entry.scope.check();
    const revision = this.revision;
    const precondition = groupWritePrecondition(id, 'create-record')!;
    const check = () => {
      precondition.check();
      if (this.revision !== revision || this.creating.get(id) !== entry || this.projects.has(id)) throw new Error('The group registry changed during creation.');
    };
    const candidates = new Map(this.projects); candidates.set(id, entry.project);
    const work = (async () => {
      await this.writeSnapshot(serializeProjects(candidates, this.inferredScopeIds, this.inferredScopeCandidates), {
        prepare: async () => { await precondition.prepare(); check(); }, check,
      });
      // Complete the admitted native publication even if authority retired during the syscall.
      // Subsequent work still checks the original authority and retains an unknown outcome.
      this.projects.set(id, entry.project); this.creating.delete(id);
      entry.scope.creation!.published = true;
      this.revision++;
      this.notifyListeners();
    })().finally(() => {
      if (this.pendingFlush === work) {
        this.pendingFlush = null;
        if (this.dirty) withoutGroupWriteScope(() => this.scheduleFlush());
      }
    });
    this.pendingFlush = work;
    await work;
    entry.scope.check();
  }

  discardCreation(id: string): void {
    if (ownsGroupCreation(id)) this.creating.delete(id); // Private cache only, never delete native data.
  }

  /**
   * Store or replace the cached copy of a group project hosted on another
   * computer (#3363). Never replaces a record of a different host. Only the
   * host service calls this.
   */
  async putReplica(record: GroupProject, current: () => boolean = () => true): Promise<GroupProject | undefined> {
    await this.ensureLoaded();
    // The answer it came from no longer holds: nothing is stored or bound.
    if (!current()) return undefined;
    const existing = this.projects.get(record.id);
    if (existing && (existing.host?.machine ?? null) !== (record.host?.machine ?? null)) {
      throw new Error(`Group project ${record.id} is held here for another host; its copy was not replaced.`);
    }
    const copy: GroupProject = { ...record, metadata: { ...record.metadata } };
    delete copy.seq;
    // Not bound here: the host service binds the copy to the pairing with its host only once the
    // membership it arrived with is saved too, so the two are accepted together.
    this.projects.set(record.id, copy);
    this.markDirty();
    return copy;
  }

  /** Tell listeners something about the records' views changed (network state, #3363), without a write. */
  touch(): void {
    this.notifyListeners();
  }

  /** Record this machine's fingerprint as the host of a record that had none (sharing it with the network). */
  async pinHost(id: string, machine: string, transition?: ScopeRecordTransition): Promise<GroupProject | null> {
    await this.ensureLoaded();
    const project = this.projects.get(id);
    if (!project) return null;
    if (project.host?.machine && project.host.machine !== machine) throw new Error('A group project keeps its host.');
    transition?.check();
    if (transition && project !== transition.record) throw new Error('The original scope record was replaced.');
    beforeGroupWriteEffect(id, 'record');
    project.host = { machine };
    transition?.changed();
    this.markDirty();
    return project;
  }

  /** Change a record's scope (#3355). Only the host service calls this. */
  async setScope(id: string, scope: GroupProjectScope, transition?: ScopeRecordTransition): Promise<GroupProject | null> {
    await this.ensureLoaded();
    const project = this.projects.get(id);
    if (!project) return null;
    transition?.check();
    if (transition && project !== transition.record) throw new Error('The original scope record was replaced.');
    beforeGroupWriteEffect(id, 'record');
    project.scope = scope;
    this.inferredScopeIds.delete(id);
    this.inferredScopeCandidates.delete(id);
    transition?.changed();
    this.markDirty();
    return project;
  }

  async get(id: string): Promise<GroupProject | null> {
    await this.ensureLoaded();
    return this.isHidden(id) ? null : this.projects.get(id) ?? (ownsGroupCreation(id) ? this.creating.get(id)?.project : undefined) ?? null;
  }

  private isHidden(id: string): boolean {
    return this.hideAll || this.hidden.has(id);
  }

  /** Synchronous lookup from in-memory cache (returns null if not yet loaded). */
  getSync(id: string): GroupProject | null {
    return this.isHidden(id) ? null : this.projects.get(id) ?? (ownsGroupCreation(id) ? this.creating.get(id)?.project : undefined) ?? null;
  }

  /**
   * Rejects while the tombstones can't be read, rather than answering empty:
   * callers that reconcile bindings treat a failed read as "keep what you have",
   * where an empty list would prune every live membership.
   */
  async list(): Promise<GroupProject[]> {
    await this.ensureLoaded();
    this.assertReadable();
    return this.visible();
  }

  private assertReadable(): void {
    if (this.hideAll) throw new Error('Group project tombstones could not be read. Repair group-projects/tombstones.json and restart.');
  }

  private visible(): GroupProject[] {
    return [...this.projects.values(), ...[...this.creating.values()].filter(entry => ownsGroupCreation(entry.project.id)).map(entry => entry.project)].filter((project) => !this.isHidden(project.id));
  }

  /** Whether a record exists, hidden or not. Only the host uses this. */
  async hasRecord(id: string): Promise<boolean> {
    await this.ensureLoaded();
    return this.projects.has(id);
  }

  /** Hide a group project from every reader once its delete begins. Only the host calls this. */
  async hide(id: string): Promise<void> {
    await this.ensureLoaded();
    this.hidden.add(id);
    this.notifyListeners();
  }

  /** Navigation and inspection must not load/migrate the registry or schedule a write. */
  async peek(options: { strict?: boolean } = {}): Promise<GroupProject[]> {
    if (this.loaded && !options.strict) {
      this.assertReadable();
      return this.visible();
    }
    const hidden = await readTombstonedIds();
    if (hidden === 'all') throw new Error('Group project tombstones could not be read. Repair group-projects/tombstones.json and restart.');
    let raw: string;
    try {
      raw = await fsp.readFile(registryPath(), 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    let records: unknown;
    try {
      records = JSON.parse(raw);
    } catch (error) {
      if (options.strict) throw new Error('Group-project registry could not be read. Its file was left unchanged.');
      throw error;
    }
    if (!Array.isArray(records)) throw new Error('Group-project registry is not a list. Repair it and retry Open.');
    const ids = new Set<string>();
    return records.map((record: unknown): GroupProject => {
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error('Group-project registry contains an invalid entry. Repair it and retry Open.');
      }
      const value = record as Record<string, unknown>;
      if (typeof value.id !== 'string' || !value.id || ids.has(value.id)
        || typeof value.name !== 'string' || typeof value.createdAt !== 'string'
        || !value.metadata || typeof value.metadata !== 'object' || Array.isArray(value.metadata)
        || (value.description !== undefined && typeof value.description !== 'string')
        || (value.instructions !== undefined && typeof value.instructions !== 'string')) {
        throw new Error('Group-project registry contains invalid or ambiguous identities. Repair it and retry Open.');
      }
      ids.add(value.id);
      return {
        id: value.id, name: value.name, createdAt: value.createdAt,
        description: typeof value.description === 'string' ? value.description : '',
        instructions: typeof value.instructions === 'string' ? value.instructions : '',
        metadata: value.metadata as Record<string, unknown>,
      };
    }).filter((project) => !hidden.has(project.id));
  }

  async update(id: string, fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown> }): Promise<GroupProject | null> {
    await this.ensureLoaded();
    const project = this.projects.get(id);
    if (!project) return null;
    beforeGroupWriteEffect(id, 'record');
    if (fields.name !== undefined) project.name = fields.name;
    if (fields.description !== undefined) project.description = fields.description;
    if (fields.instructions !== undefined) project.instructions = fields.instructions;
    if (fields.metadata !== undefined) project.metadata = { ...project.metadata, ...fields.metadata };
    this.markDirty();
    return project;
  }

  /** `current`: checked after loading, right before the record goes; false removes nothing. */
  async delete(id: string, current: () => boolean = () => true): Promise<boolean> {
    await this.ensureLoaded();
    if (!current()) throw new StaleAnswerError();
    const existed = this.projects.delete(id);
    this.inferredScopeIds.delete(id);
    this.inferredScopeCandidates.delete(id);
    if (existed) this.markDirty();
    return existed;
  }

  /** Register a change listener. Returns unsubscribe function. */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** For testing: seed a project directly into the in-memory cache. */
  _setForTesting(project: GroupProject): void {
    this.loaded = true;
    this.projects.set(project.id, project);
  }

  /** For testing: reset all state. */
  _resetForTesting(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pendingFlush = null;
    this.pendingPublication = null;
    this.projects.clear();
    this.creating.clear();
    this.hidden.clear();
    this.hideAll = false;
    this.inferredScopeIds.clear();
    this.inferredScopeCandidates.clear();
    this.listeners.clear();
    this.loaded = false;
    this.loadPromise = null;
    this.dirty = false;
    this.revision = 0;
  }
}

export const groupProjectRegistry = new GroupProjectRegistry();

/** Flush the registry if a pending write is queued. */
export async function flushAllGroupProjects(): Promise<void> {
  await groupProjectRegistry.flush();
}
