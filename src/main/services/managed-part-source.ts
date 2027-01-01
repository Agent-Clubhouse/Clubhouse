/** Fixed host library files and registered managed-agent target. No controller paths or provider effects. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { CatalogEntry } from '../../shared/asset-catalog-types';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { MANAGED_PARTS_PREFIX as PREFIX, MANAGED_PARTS_LIMITS, cleanedManagedBlock, type ManagedBlock, type ManagedPartTarget, type ManagedPartChange, type ManagedPartResult } from '../../shared/remote-managed-parts';
import { normalizedManagedSetup } from '../../shared/remote-managed-setup';
import { createManagedSetupTarget, setupSelection } from './managed-setup-target';
import { managedAgents } from './managed-agents';
import { builtinPart, type ManagedPartWritePrecondition } from './managed-agents/service';
import { managedStateDir } from './managed-agents/state-store';
import { assetCatalogDir } from './asset-catalog/store';
import { validatePayload } from './asset-catalog/validation';
import { canonicalHash } from './asset-catalog/canonical-hash';
import * as config from './agent-config';
import { HostOperationError } from './annex-host-operations';
import { actionMismatch, checkedHead, checkedLibrary, checkPartName, jsonHash as hash, notApplied, partUse, setupRefusal } from './managed-library-source';
import { isRecord } from '../../shared/records';
import { fillBufferSync } from '../util/fill-buffer';
const fail = (code: string): never => { throw new HostOperationError(`${PREFIX}_${code}`); };
const same = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
/** Original aliases are allowed as locally. Observe their actual objects rather than introducing a link refusal. */
function parents(file: string) {
  const saved: Array<[string, string]> = [];
  const stamp = (p: string) => {
    const link = fs.lstatSync(p, { bigint: true });
    let target = 'absent';
    try { const s = fs.statSync(p, { bigint: true }); if (!s.isDirectory()) return fail('unavailable'); target = `${s.dev}:${s.ino}:${s.birthtimeNs}`; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return `${link.dev}:${link.ino}:${link.birthtimeNs}:${link.isSymbolicLink() ? fs.readlinkSync(p) : ''}:${target}`;
  };
  for (let p = path.dirname(file); ; p = path.dirname(p)) {
    try { saved.push([p, stamp(p)]); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (path.dirname(p) === p) break;
  }
  return () => { for (const [p, original] of saved) if (stamp(p) !== original) return fail('stale'); };
}
const assertReadCurrent = (raw: () => { stamp: string }, stamp: string) => () => { if (raw().stamp !== stamp) return fail('stale'); };

function read(file: string, max: number, missing = false) {
  const ancestors = parents(file);
  const raw = () => {
    ancestors(); let fd: number | undefined, leaf = 'absent';
    try {
      const link = fs.lstatSync(file, { bigint: true });
      leaf = `${link.dev}:${link.ino}:${link.birthtimeNs}:${link.mtimeNs}:${link.ctimeNs}:${link.isSymbolicLink() ? fs.readlinkSync(file) : ''}`;
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const before = fs.fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.size > BigInt(max)) return fail('unavailable');
      const bytes = Buffer.alloc(Number(before.size) + 1);
      const size = fillBufferSync(fd, bytes);
      if (!same(link, fs.lstatSync(file, { bigint: true })) || size > max || !same(before, fs.fstatSync(fd, { bigint: true })) || !same(before, fs.statSync(file, { bigint: true }))) return fail('stale');
      ancestors(); const body = bytes.subarray(0, size);
      return { stamp: `${leaf}:${before.dev}:${before.ino}:${before.birthtimeNs}:${before.size}:${before.mtimeNs}:${before.ctimeNs}:${createHash('sha256').update(body).digest('hex')}`, body };
    } catch (error) { if (missing && (error as NodeJS.ErrnoException).code === 'ENOENT') return { stamp: `missing:${leaf}`, body: null }; throw error; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  };
  const original = raw();
  return { stamp: original.stamp, value: original.body ? JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original.body)) as unknown : null,
    current: assertReadCurrent(raw, original.stamp) };
}
const defaults = {
  target: createManagedSetupTarget(),
  catalogDir: assetCatalogDir,
  stateDir: managedStateDir,
  consumers: (id: string) => managedAgents().consumers(id),
  service: managedAgents,
  subscribe: (...args: Parameters<typeof config.onAgentConfigChanged>) => config.onAgentConfigChanged(...args),
  cached: (...args: Parameters<typeof config.peekCachedDurableConfig>) => config.peekCachedDurableConfig(...args),
  primary: (root: string) => config.peekDurableConfigsChecked(root, { strict: true }),
  flush: (...args: Parameters<typeof config.flushAgentConfig>) => config.flushAgentConfig(...args),
};
export type ManagedPartSourceDeps = typeof defaults;
export function createManagedPartSource(overrides: Partial<ManagedPartSourceDeps> = {}) {
  const deps = { ...defaults, ...overrides };
  return async (target: ManagedPartTarget, current: () => void) => {
    const selected = await deps.target({ projectId: target.projectId, agentId: target.agentId }, current).catch(error => setupRefusal(fail, error));
    try {
      const catalogFile = path.join(deps.catalogDir(), 'catalog.json'), stateFile = path.join(deps.stateDir(), 'state.json');
      let catalog = read(catalogFile, 4 * 1024 * 1024), metadata = read(stateFile, 4 * 1024 * 1024, true);
      const library = checkedLibrary(fail, catalog.value, metadata.value);
      let part: ManagedBlock | null = null, contentReceipt: ReturnType<typeof read> | undefined;
      if (target.partId) {
        const head = checkedHead(fail, library.assets, target.partId, 'block');
        contentReceipt = read(path.join(deps.catalogDir(), 'revisions', target.partId, `${head.revision}.json`), 6 * MANAGED_PARTS_LIMITS.blockBytes + 4096);
        const payload = contentReceipt.value;
        if (!isRecord(payload) || payload.assetId !== target.partId || payload.revision !== head.revision || !isRecord(payload.payload)
          || typeof payload.payload.content !== 'string' || Buffer.byteLength(payload.payload.content) > MANAGED_PARTS_LIMITS.blockBytes
          || canonicalHash(payload.payload) !== head.contentHash) return fail('unavailable');
        const meta = library.parts[target.partId] ?? {};
        if (!isRecord(meta)) return fail('unavailable');
        const origin = typeof meta.forkedFrom === 'string' ? library.assets[meta.forkedFrom] : undefined;
        part = { id: target.partId, name: head.name, revision: head.revision, builtin: head.builtin,
          description: head.builtin ? builtinPart(target.partId)?.description ?? '' : (meta.description ?? '') as string,
          content: payload.payload.content,
          ...(typeof meta.forkedFrom === 'string' && isRecord(origin) && !origin.deletedAt && ['block', 'skill', 'mcp'].includes(String(origin.kind)) && { forkedFrom: meta.forkedFrom }) };
      }
      const { consumers, templates } = await partUse(target.partId, 'blocks', library.templates, deps.consumers);
      const targetCurrent = (commit: boolean) => {
        try { if (commit) selected.targetCommitCurrent(); else selected.targetPublicationCurrent(); }
        catch (error) { /* telemetry-exempt: setupRefusal maps a managed-setup refusal to a bounded fail code and rethrows anything else */ return setupRefusal(fail, error); }
      };
      const publicationCurrent = () => { targetCurrent(false); catalog.current(); metadata.current(); contentReceipt?.current(); };
      const commitCurrent = () => { current(); targetCurrent(true); catalog.current(); metadata.current(); contentReceipt?.current(); };
      publicationCurrent(); current();
      const revision = hash([selected.revision, catalog.stamp, metadata.stamp, contentReceipt?.stamp]);
      return { revision, part, consumers, templates, selected: !!target.partId && selected.setup.blocks.includes(target.partId), publicationCurrent, close: selected.close,
        validate(change: ManagedPartChange) {
          if (actionMismatch(change.action, part)) return fail('invalid');
          if (change.draft) {
            const next = cleanedManagedBlock(change.draft);
            if (!validatePayload('block', { content: next.content }).ok) return fail('invalid');
            if (change.action === 'create' || next.name !== part?.name) checkPartName(fail, library.assets, 'block', next.name, target.partId);
            return next;
          }
          return { name: part!.name, description: part!.description, content: part!.content };
        },
        async apply(change: ManagedPartChange, fence: () => void) {
          const service = deps.service(), draft = change.draft && cleanedManagedBlock(change.draft);
          let touched = false, accepted = false, metadataSaved = false, setupChecked = false, setupAccepted = false, partId = target.partId;
          let expectedSetup = selected.setup;
          const check = () => { fence(); commitCurrent(); };
          const result = (complete: boolean): ManagedPartResult => ({ ...(partId && { partId }), complete,
            catalog: accepted ? 'committed' : touched ? 'unknown' : 'not_changed', metadata: metadataSaved ? 'saved' : change.action === 'back_to_shared' ? 'not_changed' : 'unknown',
            selection: change.action === 'update' ? 'not_requested' : setupAccepted ? 'observed' : 'unknown' });
          const refreshMetadata = () => {
            const next = read(stateFile, 4 * 1024 * 1024, true);
            if (!isRecord(next.value) || !isRecord(next.value.parts) || !partId || !isRecord(next.value.parts[partId])) return fail('stale');
            const row = next.value.parts[partId] as Record<string, unknown>;
            const description = change.action === 'fork' ? part!.description : draft?.description;
            if ((row.description ?? '') !== description || change.action === 'fork' && row.forkedFrom !== target.partId) return fail('stale');
            metadata = next; metadataSaved = true;
          };
          const precondition: ManagedPartWritePrecondition = {
            catalog: { check, effect: () => { touched = true; }, committed(entry: Readonly<CatalogEntry>) {
              accepted = true; partId = entry.id;
              const next = read(catalogFile, 4 * 1024 * 1024);
              if (!isRecord(next.value) || !isRecord(next.value.assets) || hash(next.value.assets[entry.id]) !== hash(entry)) return fail('stale');
              catalog = next;
              // Original revision files stay immutable; update/fork writes a new one rather than replacing it.
              if (change.action === 'create') expectedSetup = normalizedManagedSetup({ ...selected.setup, blocks: [...selected.setup.blocks, entry.id] });
              if (change.action === 'fork') expectedSetup = { ...selected.setup, blocks: selected.setup.blocks.map(id => id === target.partId ? entry.id : id) };
            } },
            metadata: { prepare: async () => check(), check },
            setup: { prepare: async () => { if (change.action !== 'back_to_shared') refreshMetadata(); check(); }, check: agent => {
              check(); if (hash(agent) !== hash(selected.agent)) return fail('stale'); setupChecked = true;
            } },
          };
          if (change.action === 'back_to_shared') expectedSetup = { ...selected.setup, blocks: selected.setup.blocks.map(id => id === target.partId ? part!.forkedFrom! : id) };
          const off = deps.subscribe(root => {
            if (!setupChecked || setupAccepted || root !== selected.projectPath) return;
            const latest = deps.cached(root, target.agentId);
            if (latest && !isDisposedAgent(latest) && latest.createdAt === selected.agent.createdAt && latest.managed && hash(setupSelection(latest.managed)) === hash(expectedSetup)) setupAccepted = true;
          });
          try {
            try {
              check();
              if (change.action === 'create') {
                const created = await service.createPart({ name: draft!.name, description: draft!.description, content: { kind: 'block', content: draft!.content } }, undefined, precondition);
                partId = created.id; refreshMetadata(); check();
                await service.saveSetup(selected.projectPath, target.agentId, expectedSetup, { precondition: precondition.setup });
              } else if (change.action === 'update') {
                await service.updatePart({ id: part!.id, expectedRevision: part!.revision, expectedName: part!.name, expectedDescription: part!.description,
                  name: draft!.name, description: draft!.description, content: { kind: 'block', content: draft!.content } }, precondition);
                refreshMetadata();
              } else if (change.action === 'fork') await service.forkPart({ id: part!.id, agent: { projectPath: selected.projectPath, agentId: target.agentId } }, precondition);
              else await service.backToShared({ projectPath: selected.projectPath, agentId: target.agentId, id: part!.id }, precondition);
            } catch (error) { /* telemetry-exempt: notApplied rethrows host errors and maps the rest to bounded codes; a partial write is returned as _partial_or_unknown */
              if (!touched && !accepted && !setupChecked) {
                return notApplied(fail, error);
              }
              return { applied: accepted || setupAccepted ? true : null, result: result(false), error: `${PREFIX}_partial_or_unknown` };
            }
          } finally { off(); }
          if (change.action === 'update') return { applied: true, result: result(true) };
          if (!setupAccepted) return { applied: accepted ? true : null, result: result(false), error: `${PREFIX}_selection_unconfirmed` };
          try {
            selected.projectCurrent(); await deps.flush(selected.projectPath); selected.projectCurrent();
            const primary = await deps.primary(selected.projectPath), rows = primary.agents.filter(a => a.id === target.agentId && a.createdAt === selected.agent.createdAt);
            selected.projectCurrent();
            if (!primary.readable || rows.length !== 1 || isDisposedAgent(rows[0]) || !rows[0].managed) throw new Error('unavailable');
            if (hash(setupSelection(rows[0].managed)) !== hash(expectedSetup)) return { applied: true, result: { ...result(false), selection: 'conflict' as const }, error: `${PREFIX}_selection_conflict` };
            return { applied: true, result: result(true) };
          } catch { /* telemetry-exempt: accepted native state is retained and reported with persistence uncertainty; no private details leave the host. */
            return { applied: true, result: { ...result(false), selection: 'unknown' as const }, error: `${PREFIX}_selection_unconfirmed` };
          }
        },
      };
    } catch (error) { await selected.close(); throw error; }
  };
}
