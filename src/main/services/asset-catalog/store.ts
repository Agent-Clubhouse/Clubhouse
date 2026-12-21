/**
 * The installation-local asset catalog (#2737), under the Clubhouse base dir:
 *
 *   asset-catalog/catalog.json                   the index: entries
 *   asset-catalog/revisions/<asset>/<n>.json     one immutable payload per revision
 *
 * A write puts any payload file in place first, then replaces the index with a
 * temp file and rename, and only that rename commits. A crash before it leaves
 * files nothing refers to and the catalog as it was; the next save of that
 * revision number replaces them. Every write checks expected revisions against
 * what's on disk, one at a time, so nothing is last-write-wins.
 *
 * Reads never write, and a missing catalog reads as empty without creating it.
 * An index that won't parse fails explicitly and is left alone: continuing empty
 * would let the next save replace it.
 *
 * The index also has `compositions` and `runs`, from a composition model that was
 * never connected (#4361). Nothing reads what's in them. They're written back as
 * they were read, and stay required, so an older build can still parse the file.
 *
 * Not a settings-store store: that writes in place and has no expected revision.
 * Writes report to the settings audit by id alone, and refusals too. Instruction
 * text never reaches a log, an error or the index. Writes are refused from agent
 * surfaces: agents can't create, edit or delete assets.
 */

import { isCatalogEntry } from './structure';
import { openCatalogMetadataForDisplay } from './display-metadata';
import { randomUUID } from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  ASSET_CATALOG_VERSION,
  type AssetCatalogErrorCode,
  type AssetKind,
  type AssetOwner,
  type AssetPayload,
  type ManagedPluginPayload,
  type AssetPayloadByKind,
  type AssetProjection,
  type AssetRevisionRecord,
  type AssetSource,
  type CatalogEntry,
  type CatalogIndex,
  type ValidationIssue,
} from '../../../shared/asset-catalog-types';
import { persist } from '../../telemetry/persist';
import { getBaseDirPath } from '../base-dir';
import { appLog } from '../log-service';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendSettingsAudit, auditChanged, currentSettingsOrigin, withSettingsSurface } from '../settings-audit';
import { canonicalHash } from './canonical-hash';
import { hasOwn, isAssetId, nameIssues, ownerIssues, sourceIssues, validatePayload, safePluginMetadata } from './validation';

/** Main-only, optional authority at the native writer. Default/local callers retain their existing behavior. */
export interface AssetCatalogWritePrecondition {
  check(): void;
  /** A native write may begin after this notification, even if primary publication later fails. */
  effect?(phase: 'revision' | 'catalog'): void;
  /** Observation after the index rename succeeds; never an authorization decision. */
  committed?(entry: Readonly<CatalogEntry>): void;
}
interface NativeWritePrecondition { check(): void; effect(): void }
const writePrecondition = (guard: AssetCatalogWritePrecondition | undefined, phase: 'revision' | 'catalog'): NativeWritePrecondition | undefined => guard && {
  check: () => guard.check(), effect: () => guard.effect?.(phase),
};
function noteCatalogCommit(guard: AssetCatalogWritePrecondition | undefined, entry: CatalogEntry): void {
  try { guard?.committed?.(structuredClone(entry)); }
  catch { /* telemetry-exempt: an observer failure cannot reinterpret a completed native index rename or expose private metadata. */ }
}

export class AssetCatalogError extends Error {
  constructor(
    readonly code: AssetCatalogErrorCode,
    readonly details: {
      issues?: readonly ValidationIssue[];
      expected?: unknown;
      current?: unknown;
      assetId?: string;
    } = {},
  ) {
    // The code alone: messages get logged, and a value never belongs in one.
    super(code);
    this.name = 'AssetCatalogError';
  }
}

export function assetCatalogDir(): string {
  return path.join(getBaseDirPath(), 'asset-catalog');
}

const INDEX_FILE = 'catalog.json';
/**
 * One turn at a time per catalog, in this process. Other processes are kept out by
 * the app's single-instance lock, and a dev build's base dir differs from a packaged one's.
 */
const writeQueues = new Map<string, Promise<unknown>>();
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 50;

/** Windows refuses a rename while something, often a virus scanner, holds the target open for a moment. */
async function renameWithRetry(rename: (from: string, to: string) => Promise<void>, from: string, to: string, beforeCommit?: () => Promise<void>, check?: () => void): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    if (beforeCommit) await beforeCommit();
    check?.();
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (attempt >= RENAME_ATTEMPTS || !RENAME_RETRY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      await new Promise((resolve) => setTimeout(resolve, RENAME_BACKOFF_MS * attempt));
    }
  }
}

function emptyIndex(): CatalogIndex {
  return { version: ASSET_CATALOG_VERSION, assets: {}, compositions: {}, runs: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Agent-facing ways in. A user's include `ui`, `mobile` and `annex_desktop`; `persona` and `system` are Clubhouse acting for one. */
const AGENT_SURFACES = new Set(['mcp', 'cli', 'dispatcher']);

/**
 * The one agent write path (#2900): the Dispatcher's builder tools, which the
 * maintainer gave full control of agent parts. Granted per call, for one
 * agent id, and only on the Dispatcher surface; every other agent write is
 * still refused. Writes stay attributed to the Dispatcher in the audit.
 */
const dispatcherGrant = new AsyncLocalStorage<string>();

export function withDispatcherCatalogWrites<T>(dispatcherId: string, fn: () => T): T {
  return dispatcherGrant.run(dispatcherId, () => withSettingsSurface('dispatcher', dispatcherId, fn));
}

function isUserWritePermitted(): boolean {
  const { surface, actorId } = currentSettingsOrigin();
  if (surface === 'dispatcher' && actorId && dispatcherGrant.getStore() === actorId) return true;
  // The paired desktop's actor is its host-authenticated peer fingerprint, not an agent id.
  if (surface === 'annex_desktop') return true;
  return !actorId && !AGENT_SURFACES.has(surface);
}

export interface AssetCatalogStoreOptions {
  dir: string;
  now?: () => string;
  newId?: () => string;
  /** For tests: fail or stall the rename that commits a write. */
  rename?: (from: string, to: string) => Promise<void>;
}

/** A built-in's definition, as Clubhouse ships it. */
export interface BuiltinInstall {
  assetId: string;
  kind: AssetKind;
  name: string;
  builtinId: string;
  expectedRevision: number;
  payload: unknown;
}

const builtinInstallers = new WeakMap<object, (input: BuiltinInstall) => Promise<CatalogEntry>>();

/**
 * The only way to write a built-in, and the only way into Clubhouse's reserved
 * namespaces. Not on the store, so nothing that hands out the store's API can reach
 * it. Clubhouse itself only: refused from any surface a person or agent comes in on.
 */
export function installBuiltinAsset(store: object, input: BuiltinInstall): Promise<CatalogEntry> {
  const install = builtinInstallers.get(store);
  if (!install) throw new TypeError('not an asset catalog store');
  return install(input);
}

const builtinRemovers = new WeakMap<object, (input: { assetId: string; expectedRevision: number }) => Promise<void>>();

/**
 * The only way to remove a built-in: one an app update retired (D99). Like
 * installBuiltinAsset, not on the store, and Clubhouse itself only.
 */
export function removeBuiltinAsset(store: object, input: { assetId: string; expectedRevision: number }): Promise<void> {
  const remove = builtinRemovers.get(store);
  if (!remove) throw new TypeError('not an asset catalog store');
  return remove(input);
}

export type AssetCatalogStore = ReturnType<typeof createAssetCatalogStore>;

export function createAssetCatalogStore(options: AssetCatalogStoreOptions) {
  const { dir } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const newId = options.newId ?? (() => `asset-${randomUUID()}`);
  const rename = options.rename ?? fsp.rename;

  const indexPath = path.join(dir, INDEX_FILE);
  const revisionsDir = path.join(dir, 'revisions');
  const revisionPath = (assetId: string, revision: number): string => path.join(revisionsDir, assetId, `${revision}.json`);

  // By directory, not by instance: two stores on one catalog take turns, so neither commits over the other.
  const queueKey = path.resolve(dir);
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = (writeQueues.get(queueKey) ?? Promise.resolve()).catch((): void => undefined).then(fn);
    writeQueues.set(queueKey, run.catch((): void => undefined));
    return run;
  };

  async function writeAtomically(file: string, body: string, beforeCommit?: () => Promise<void>, precondition?: NativeWritePrecondition): Promise<void> {
    precondition?.check(); precondition?.effect();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${randomUUID().slice(0, 8)}`;
    try {
      precondition?.check();
      const handle = await fsp.open(tmp, 'w');
      try {
        precondition?.check();
        await handle.writeFile(body, 'utf-8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameWithRetry(rename, tmp, file, beforeCommit, precondition && (() => precondition.check()));
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch((): void => undefined);
      throw err;
    }
  }

  async function loadIndex(): Promise<CatalogIndex> {
    let raw: string;
    try {
      raw = await fsp.readFile(indexPath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyIndex();
      throw err;
    }
    const corrupt = (): AssetCatalogError => {
      persist.recovery('asset_catalog', 'primary_corrupt');
      return new AssetCatalogError('catalog_corrupt');
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corrupt();
    }
    if (!isRecord(parsed) || typeof parsed.version !== 'number') throw corrupt();
    // A catalog from a newer build isn't ours to read, or to overwrite.
    if (parsed.version !== 2 && parsed.version !== ASSET_CATALOG_VERSION) {
      throw new AssetCatalogError('catalog_version_unsupported', { current: parsed.version });
    }
    if (!isRecord(parsed.assets) || !isRecord(parsed.compositions) || !isRecord(parsed.runs)) throw corrupt();
    if (!Object.entries(parsed.assets).every(([key, entry]) => isCatalogEntry(key, entry))) throw corrupt();
    return { ...parsed, version: ASSET_CATALOG_VERSION } as unknown as CatalogIndex;
  }

  async function commitIndex(index: CatalogIndex, beforeCommit?: () => Promise<void>, precondition?: AssetCatalogWritePrecondition): Promise<void> {
    await persist.timed('asset_catalog', () => writeAtomically(indexPath, JSON.stringify(index, null, 2), beforeCommit, writePrecondition(precondition, 'catalog')));
  }

  async function writeRevisionFile(entry: Pick<CatalogEntry, 'id' | 'kind'>, record: AssetRevisionRecord, payload: AssetPayload, precondition?: AssetCatalogWritePrecondition): Promise<void> {
    await writeAtomically(revisionPath(entry.id, record.revision), JSON.stringify({
      assetId: entry.id,
      kind: entry.kind,
      revision: record.revision,
      contentHash: record.contentHash,
      payload,
    }), undefined, writePrecondition(precondition, 'revision'));
  }

  async function readRevisionFile(entry: CatalogEntry, revision: number): Promise<AssetPayload> {
    const record = entry.revisions.find((candidate) => candidate.revision === revision);
    if (!record) throw new AssetCatalogError('revision_unavailable', { assetId: entry.id });
    let file: { assetId?: unknown; revision?: unknown; payload?: AssetPayload };
    try {
      file = JSON.parse(await fsp.readFile(revisionPath(entry.id, revision), 'utf-8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new AssetCatalogError('revision_unavailable', { assetId: entry.id });
      throw new AssetCatalogError('payload_corrupt', { assetId: entry.id });
    }
    if (file.assetId !== entry.id || file.revision !== revision || canonicalHash(file.payload) !== record.contentHash) {
      throw new AssetCatalogError('payload_corrupt', { assetId: entry.id });
    }
    const checked = validatePayload(entry.kind, file.payload, entry.source.kind === 'builtin');
    if (!checked.ok || canonicalHash(checked.projection) !== canonicalHash(record.projection)) throw new AssetCatalogError('payload_corrupt', { assetId: entry.id });
    return file.payload as AssetPayload;
  }

  function getEntry(index: CatalogIndex, assetId: unknown): CatalogEntry {
    if (!isAssetId(assetId) || !hasOwn(index.assets, assetId)) throw new AssetCatalogError('asset_missing');
    return index.assets[assetId];
  }

  function getLiveEntry(index: CatalogIndex, assetId: unknown): CatalogEntry {
    const entry = getEntry(index, assetId);
    if (entry.deletedAt) throw new AssetCatalogError('asset_deleted', { assetId: entry.id });
    return entry;
  }

  function validated(kind: AssetKind, raw: unknown, source: AssetSource): { payload: AssetPayload; projection: AssetProjection } {
    const result = validatePayload(kind, raw, source.kind === 'builtin');
    if (result.ok === false) throw new AssetCatalogError('invalid_payload', { issues: result.issues });
    return { payload: result.payload, projection: result.projection };
  }

  async function checkPinnedChildren(index: CatalogIndex, kind: AssetKind, payload: AssetPayload): Promise<void> {
    if (kind !== 'plugin') return;
    const plugin = payload as ManagedPluginPayload;
    for (const pin of plugin.constituents) {
      const child = getEntry(index, pin.assetId);
      const revision = child.revisions.find(r => r.revision === pin.revision);
      if (child.kind !== pin.kind || !revision || revision.contentHash !== pin.sha256) throw new AssetCatalogError('invalid_payload');
      if (child.owner.kind === 'project' && (plugin.scope.kind !== 'project' || child.owner.projectId !== plugin.scope.projectId)) throw new AssetCatalogError('invalid_payload');
      await readRevisionFile(child, pin.revision);
    }
  }

  function requireValidName(name: unknown): asserts name is string {
    const issues = nameIssues(name);
    if (issues.length > 0) throw new AssetCatalogError('invalid_payload', { issues });
  }

  /** The write has committed by now, so a failed record of it can't report the write as failed. */
  async function auditCommitted(scope: 'app' | 'agent', key: string, targetId: string): Promise<void> {
    try {
      await auditChanged(scope, key, targetId);
    } catch (err) {
      // telemetry-exempt: the change it describes has happened, and the log says the record is missing
      appLog('core:asset-catalog', 'warn', 'Could not record a committed catalog write', {
        meta: { key, targetId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  /** Runs a write, recording the refusal if it's refused. Agents are stopped first. */
  async function guarded<T>(
    audit: { scope: 'app' | 'agent'; key: string; targetId?: string },
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      if (!isUserWritePermitted()) throw new AssetCatalogError('agent_not_permitted');
      return await fn();
    } catch (err) {
      if (err instanceof AssetCatalogError) {
        await appendSettingsAudit({
          ...currentSettingsOrigin(),
          scope: audit.scope,
          key: audit.key,
          ...(audit.targetId && { targetId: audit.targetId }),
          outcome: 'refused',
          code: err.code,
        });
      }
      throw err;
    }
  }

  /** The revisions of an asset that something still needs once the asset itself is gone. */
  function retainedRevisions(index: CatalogIndex, assetId: string): Set<number> {
    // Saved compositions and run records may name revisions, and nothing here reads them: all stay.
    if (Object.keys(index.compositions).length > 0 || Object.keys(index.runs).length > 0) {
      return new Set(index.assets[assetId].revisions.map((record) => record.revision));
    }
    const retained = new Set<number>();
    for (const entry of Object.values(index.assets)) {
      for (const revision of entry.revisions) {
        if (revision.projection.kind === 'plugin') for (const pin of revision.projection.constituents) {
          if (pin.assetId === assetId) retained.add(pin.revision);
        }
      }
      if (entry.deletedAt) continue;
      if (entry.source.kind === 'copy' && entry.source.originAssetId === assetId) retained.add(entry.source.originRevision);
    }
    return retained;
  }

  /** Marks an asset deleted, keeping only what's still referred to. With nothing left, its entry goes too. */
  function tombstoned(index: CatalogIndex, entry: CatalogEntry, deletedAt: string): CatalogIndex {
    const retained = retainedRevisions(index, entry.id);
    const assets = { ...index.assets };
    if (retained.size === 0) delete assets[entry.id];
    else assets[entry.id] = { ...entry, deletedAt, revisions: entry.revisions.filter((record) => retained.has(record.revision)) };
    return { ...index, assets };
  }

  /** Re-applies deletion rules after a reference went away, so kept revisions don't outlive what needed them. */
  function pruneTombstones(index: CatalogIndex): CatalogIndex {
    let next = index;
    for (const entry of Object.values(index.assets)) {
      if (entry.deletedAt) next = tombstoned(next, entry, entry.deletedAt);
    }
    return next;
  }

  /**
   * Remove what no index entry refers to: temp files and payloads from interrupted
   * or deleted work. Only inside a write's turn, so never racing one, and a failure
   * leaves files that nothing reads.
   */
  async function sweepUnlocked(index: CatalogIndex): Promise<void> {
    const list = async (at: string): Promise<string[]> => {
      try {
        return await fsp.readdir(at);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
      }
    };
    for (const name of await list(dir)) {
      if (name.startsWith(`${INDEX_FILE}.tmp.`)) await fsp.rm(path.join(dir, name), { force: true });
    }
    for (const assetId of await list(revisionsDir)) {
      const assetDir = path.join(revisionsDir, assetId);
      const entry = hasOwn(index.assets, assetId) ? index.assets[assetId] : null;
      if (!entry) {
        await fsp.rm(assetDir, { recursive: true, force: true });
        continue;
      }
      const wanted = new Set(entry.revisions.map((record) => `${record.revision}.json`));
      for (const name of await list(assetDir)) {
        if (!wanted.has(name)) await fsp.rm(path.join(assetDir, name), { force: true });
      }
    }
  }

  async function sweepAfterCommit(index: CatalogIndex): Promise<void> {
    try {
      await sweepUnlocked(index);
    } catch (err) {
      // telemetry-exempt: the write has committed; leftovers are unread and the next sweep gets them
      appLog('core:asset-catalog', 'warn', 'Could not remove unreferenced catalog files', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  function installBuiltin(input: BuiltinInstall): Promise<CatalogEntry> {
    return guarded({ scope: 'app', key: 'assetCatalog.builtin', targetId: isAssetId(input.assetId) ? input.assetId : undefined }, () => serial(async () => {
      if (currentSettingsOrigin().surface !== 'system') throw new AssetCatalogError('agent_not_permitted');
      const source: AssetSource = { kind: 'builtin', builtinId: input.builtinId };
      const issues = [...nameIssues(input.name), ...sourceIssues(source, true)];
      if (!isAssetId(input.assetId)) issues.push({ code: 'invalid_identifier', path: 'assetId' });
      if (issues.length > 0) throw new AssetCatalogError('invalid_payload', { issues });
      const { payload, projection } = validated(input.kind, input.payload, source);
      const index = await loadIndex();
      const existing = hasOwn(index.assets, input.assetId) ? index.assets[input.assetId] : null;
      if ((existing?.headRevision ?? 0) !== input.expectedRevision) {
        throw new AssetCatalogError('stale_revision', { assetId: input.assetId, expected: input.expectedRevision, current: existing?.headRevision ?? 0 });
      }
      if (existing && (existing.source.kind !== 'builtin' || existing.kind !== input.kind)) throw new AssetCatalogError('asset_exists', { assetId: input.assetId });
      const savedAt = now();
      const owner = { kind: 'library' as const };
      const record: AssetRevisionRecord = { revision: input.expectedRevision + 1, savedAt, contentHash: canonicalHash(payload), projection };
      // The running build's name, and live again if a newer build removed it (D100).
      const revived = existing ? (({ deletedAt: _gone, ...rest }) => rest)(existing) : null;
      const entry: CatalogEntry = revived
        ? { ...revived, name: input.name, headRevision: record.revision, revisions: [...revived.revisions, record] }
        : { id: input.assetId, kind: input.kind, name: input.name, owner, source, createdAt: savedAt, headRevision: record.revision, revisions: [record] };
      await writeRevisionFile(entry, record, payload);
      await commitIndex({ ...index, assets: { ...index.assets, [entry.id]: entry } });
      await auditCommitted('app', 'assetCatalog.builtin', entry.id);
      return entry;
    }));
  }

  function removeBuiltin(input: { assetId: string; expectedRevision: number }): Promise<void> {
    return guarded({ scope: 'app', key: 'assetCatalog.builtin', targetId: isAssetId(input.assetId) ? input.assetId : undefined }, () => serial(async () => {
      if (currentSettingsOrigin().surface !== 'system') throw new AssetCatalogError('agent_not_permitted');
      const index = await loadIndex();
      const entry = getLiveEntry(index, input.assetId);
      if (entry.source.kind !== 'builtin') throw new AssetCatalogError('asset_exists', { assetId: entry.id });
      if (input.expectedRevision !== entry.headRevision) {
        throw new AssetCatalogError('stale_revision', { assetId: entry.id, expected: input.expectedRevision, current: entry.headRevision });
      }
      const next = pruneTombstones(tombstoned(index, entry, now()));
      await commitIndex(next);
      await auditCommitted('app', `assetCatalog.${entry.kind}.deleted`, entry.id);
      await sweepAfterCommit(next);
    }));
  }

  const api = {
    /** Bounded selected metadata source only; never a launch/payload reader. */
    openMetadataForDisplay: () => openCatalogMetadataForDisplay(dir),
    /** The whole index, as stored. Holds no payload content. */
    read(): Promise<CatalogIndex> {
      return loadIndex();
    },

    /** A revision's exact payload. Checked against its recorded hash. */
    async readRevision(assetId: string, revision: number): Promise<AssetPayload> {
      const index = await loadIndex();
      const entry = getEntry(index, assetId);
      const payload = await readRevisionFile(entry, revision);
      await checkPinnedChildren(index, entry.kind, payload);
      return payload;
    },

    /** Save a new asset, unassigned. A main-only guard runs after queued/payload work, before every index rename attempt. */
    createAsset(input: { kind: AssetKind; name: string; payload: unknown; source?: AssetSource; owner?: AssetOwner }, beforeCommit?: () => Promise<void>, precondition?: AssetCatalogWritePrecondition): Promise<CatalogEntry> {
      return guarded({ scope: 'app', key: `assetCatalog.${input.kind}` }, () => serial(async () => {
        const source = input.source ?? { kind: 'user' as const };
        const owner = input.owner ?? { kind: 'library' as const };
        const issues = [...nameIssues(input.name), ...sourceIssues(source), ...ownerIssues(owner)];
        if (issues.length > 0) throw new AssetCatalogError('invalid_payload', { issues });
        if (['rule', 'hook', 'plugin'].includes(input.kind) && !safePluginMetadata(input.name)) throw new AssetCatalogError('invalid_payload');
        const { payload, projection } = validated(input.kind, input.payload, source);
        const index = await loadIndex();
        await checkPinnedChildren(index, input.kind, payload);

        const savedAt = now();
        const record: AssetRevisionRecord = { revision: 1, savedAt, contentHash: canonicalHash(payload), projection };
        const entry: CatalogEntry = {
          id: newId(),
          kind: input.kind,
          name: input.name,
          owner,
          source,
          createdAt: savedAt,
          headRevision: 1,
          revisions: [record],
        };
        await writeRevisionFile(entry, record, payload, precondition);
        await commitIndex({ ...index, assets: { ...index.assets, [entry.id]: entry } }, beforeCommit, precondition);
        noteCatalogCommit(precondition, entry);
        await auditCommitted('app', `assetCatalog.${entry.kind}.created`, entry.id);
        return entry;
      }));
    },

    /** Publish children first and the composite last, in one index commit. Failed staging leaves no visible partial bundle. */
    createPluginBundle(input: {
      name: string; plugin: Omit<ManagedPluginPayload, 'constituents'>;
      replace?: { assetId: string; expectedRevision: number };
      source: Extract<AssetSource, { kind: 'managed-plugin-import' }>;
      existingConstituents?: ManagedPluginPayload['constituents'];
      constituentOrder?: string[];
      children: Array<{ assetId?: string; key: string; kind: 'skill' | 'rule' | 'mcp' | 'hook'; name: string; payload: AssetPayloadByKind['skill' | 'rule' | 'mcp' | 'hook'] }>;
    }, beforeCommit?: () => Promise<void>, precondition?: AssetCatalogWritePrecondition): Promise<CatalogEntry> {
      return guarded({ scope: 'app', key: 'assetCatalog.plugin' }, () => serial(async () => {
        requireValidName(input.name);
        if (!safePluginMetadata(input.name)) throw new AssetCatalogError('invalid_payload');
        if (sourceIssues(input.source).length) throw new AssetCatalogError('invalid_payload');
        const index = await loadIndex();
        const previous = input.replace ? getLiveEntry(index, input.replace.assetId) : undefined;
        if (previous && (previous.kind !== 'plugin' || previous.headRevision !== input.replace!.expectedRevision)) throw new AssetCatalogError('stale_revision');
        if (previous && (!beforeCommit || !precondition)) throw new AssetCatalogError('invalid_payload');
        if (previous && previous.source.kind === 'builtin') throw new AssetCatalogError('builtin_read_only');
        const savedAt = now();
        const owner: AssetOwner = input.plugin.scope.kind === 'project' ? { kind: 'project', projectId: input.plugin.scope.projectId } : { kind: 'library' };
        const staged: Array<{ entry: CatalogEntry; payload: AssetPayload }> = [];
        const pins: ManagedPluginPayload['constituents'] = [...(input.existingConstituents ?? [])];
        const stage = (kind: AssetKind, name: string, raw: unknown, issuedId?: string): CatalogEntry => {
          requireValidName(name);
          const { payload, projection } = validated(kind, raw, input.source);
          const replacing = kind === 'plugin' ? previous : undefined;
          const record: AssetRevisionRecord = { revision: replacing ? replacing.headRevision + 1 : 1, savedAt, contentHash: canonicalHash(payload), projection };
          if (replacing) {
            const entry: CatalogEntry = { ...replacing, headRevision: record.revision, revisions: [...replacing.revisions, record] };
            staged.push({ entry, payload }); return entry;
          }
          const id = issuedId ?? newId();
          if (!isAssetId(id) || hasOwn(index.assets, id) || staged.some(s => s.entry.id === id)) throw new AssetCatalogError('asset_exists');
          const entry: CatalogEntry = { id, kind, name, owner, source: input.source, createdAt: savedAt, headRevision: 1, revisions: [record] };
          staged.push({ entry, payload }); return entry;
        };
        for (const child of input.children) {
          const entry = stage(child.kind, child.name, child.payload, child.assetId);
          pins.push({ key: child.key, kind: child.kind, assetId: entry.id, revision: 1, sha256: entry.revisions[0].contentHash });
        }
        const ordered = input.constituentOrder ? input.constituentOrder.map(key => pins.find(p => p.key === key)) : pins;
        if (ordered.length !== pins.length || ordered.some(p => !p)) throw new AssetCatalogError('invalid_payload');
        const plugin = stage('plugin', input.name, { ...input.plugin, constituents: ordered });
        const assets = { ...index.assets, ...Object.fromEntries(staged.map(s => [s.entry.id, s.entry])) };
        for (const { entry, payload } of staged) await writeRevisionFile(entry, entry.revisions[entry.revisions.length - 1], payload);
        await checkPinnedChildren({ ...index, assets }, 'plugin', staged[staged.length - 1].payload);
        await commitIndex({ ...index, assets }, beforeCommit, precondition);
        await auditCommitted('app', 'assetCatalog.plugin.created', plugin.id);
        return plugin;
      }));
    },

    /** Save a new immutable revision, which becomes the latest. There's no separate publish step. */
    saveRevision(input: { assetId: string; expectedRevision: number; payload: unknown }, precondition?: AssetCatalogWritePrecondition, beforeCommit?: () => Promise<void>): Promise<CatalogEntry> {
      return guarded({ scope: 'app', key: 'assetCatalog.revision', targetId: isAssetId(input.assetId) ? input.assetId : undefined }, () => serial(async () => {
        const index = await loadIndex();
        const entry = getLiveEntry(index, input.assetId);
        if (entry.kind === 'plugin' && (!beforeCommit || !precondition)) throw new AssetCatalogError('invalid_payload');
        if (entry.source.kind === 'builtin') throw new AssetCatalogError('builtin_read_only', { assetId: entry.id });
        if (input.expectedRevision !== entry.headRevision) {
          throw new AssetCatalogError('stale_revision', { assetId: entry.id, expected: input.expectedRevision, current: entry.headRevision });
        }
        const { payload, projection } = validated(entry.kind, input.payload, entry.source);
        await checkPinnedChildren(index, entry.kind, payload);
        const record: AssetRevisionRecord = { revision: entry.headRevision + 1, savedAt: now(), contentHash: canonicalHash(payload), projection };

        const updated: CatalogEntry = { ...entry, headRevision: record.revision, revisions: [...entry.revisions, record] };
        await writeRevisionFile(entry, record, payload, precondition);
        await commitIndex({ ...index, assets: { ...index.assets, [entry.id]: updated } }, beforeCommit, precondition);
        noteCatalogCommit(precondition, updated);
        await auditCommitted('app', `assetCatalog.${entry.kind}.revision`, entry.id);
        return updated;
      }));
    },

    /** Change the display name. References are by id and destinations come from the payload, so neither moves. */
    renameAsset(input: { assetId: string; expectedName: string; name: string }, precondition?: AssetCatalogWritePrecondition): Promise<CatalogEntry> {
      return guarded({ scope: 'app', key: 'assetCatalog.name', targetId: isAssetId(input.assetId) ? input.assetId : undefined }, () => serial(async () => {
        requireValidName(input.name);
        const index = await loadIndex();
        const entry = getLiveEntry(index, input.assetId);
        if (entry.source.kind === 'builtin') throw new AssetCatalogError('builtin_read_only', { assetId: entry.id });
        if (entry.name !== input.expectedName) throw new AssetCatalogError('stale_name', { assetId: entry.id });
        const updated: CatalogEntry = { ...entry, name: input.name };
        await commitIndex({ ...index, assets: { ...index.assets, [entry.id]: updated } }, undefined, precondition);
        noteCatalogCommit(precondition, updated);
        await auditCommitted('app', `assetCatalog.${entry.kind}.name`, entry.id);
        return updated;
      }));
    },

    /** Delete an asset. A revision a copy's origin names stays readable; the rest of its payloads go. */
    deleteAsset(input: { assetId: string; expectedRevision: number }, precondition?: AssetCatalogWritePrecondition, beforeCommit?: () => Promise<void>): Promise<void> {
      return guarded({ scope: 'app', key: 'assetCatalog.delete', targetId: isAssetId(input.assetId) ? input.assetId : undefined }, () => serial(async () => {
        const index = await loadIndex();
        const entry = getLiveEntry(index, input.assetId);
        if (entry.kind === 'plugin' && (!beforeCommit || !precondition)) throw new AssetCatalogError('invalid_payload');
        if (entry.source.kind === 'builtin') throw new AssetCatalogError('builtin_read_only', { assetId: entry.id });
        if (input.expectedRevision !== entry.headRevision) {
          throw new AssetCatalogError('stale_revision', { assetId: entry.id, expected: input.expectedRevision, current: entry.headRevision });
        }
        // A copy going can free what its origin kept for it, so tombstones are looked at again.
        const next = pruneTombstones(tombstoned(index, entry, now()));
        await commitIndex(next, beforeCommit, precondition);
        noteCatalogCommit(precondition, entry);
        await auditCommitted('app', `assetCatalog.${entry.kind}.deleted`, entry.id);
        await sweepAfterCommit(next);
      }));
    },
  };
  builtinInstallers.set(api, installBuiltin);
  builtinRemovers.set(api, removeBuiltin);
  return api;
}
