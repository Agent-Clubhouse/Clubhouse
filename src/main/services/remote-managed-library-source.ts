/** Fixed primary metadata + bundled labels only. Never instantiate the managed service or load revision files. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import manifest from './managed-agents/builtin-text/manifest.json';
import { getBaseDirPath } from './base-dir';
import { isListed } from '../../shared/managed-agents-types';
import { ASSET_CATALOG_VERSION } from '../../shared/asset-catalog-types';
import { isAssetId } from './asset-catalog/validation';
import { MANAGED_LIBRARY_LIMITS as LIMIT, isManagedLibraryQuery, isManagedLibraryRow, isManagedLibraryPage, type ManagedLibraryKind, type ManagedLibraryRow, type ManagedLibraryPage } from '../../shared/remote-managed-library';
type Reason = Extract<ManagedLibraryPage, { state: 'unavailable' }>['reason'];
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fail = (reason: Reason): never => { throw new MetadataUnavailable(reason); };
class MetadataUnavailable extends Error { constructor(readonly reason: Reason) { super(reason); } }
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join(':');
/** Bounded no-follow descriptor read. Root/parent/primary identities participate even when absent. */
function primary(root: string, folder: string, name: string, maximum: number) {
  const file = path.join(root, folder, name), paths = [root, path.dirname(file), file];
  const states = () => paths.map((p, i) => {
    try {
      const s = fs.lstatSync(p, { bigint: true });
      if (s.isSymbolicLink() || (i < 2 ? !s.isDirectory() : !s.isFile())) return fail('unreadable');
      return stamp(s);
    } catch (error) {
      // telemetry-exempt: absence is recorded explicitly; every other error remains closed.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error;
    }
  });
  const beforePaths = states();
  if (beforePaths[2] === 'missing') return { raw: null, missing: true, key: hash(beforePaths) };
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || stamp(before) !== beforePaths[2]) return fail('changed');
    if (before.size > BigInt(maximum)) return fail('limit');
    const bytes = Buffer.alloc(Number(before.size)); let offset = 0;
    while (offset < bytes.length) { const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset); if (!read) return fail('changed'); offset += read; }
    if (stamp(before) !== stamp(fs.fstatSync(fd, { bigint: true })) || hash(beforePaths) !== hash(states())) return fail('changed');
    let raw: unknown;
    try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
    catch {
      // telemetry-exempt: no private bytes or parse errors leave this source.
      return fail('invalid');
    }
    if (!object(raw)) return fail('invalid');
    return { raw, missing: false, key: hash([beforePaths, createHash('sha256').update(bytes).digest('hex')]) };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
const checked = (row: ManagedLibraryRow) => { if (!isManagedLibraryRow(row)) return fail('invalid'); return row; };
function bundled() {
  const parts = new Map<string, { description: string; retired?: boolean }>();
  for (const row of [...manifest.blocks, ...manifest.skills]) parts.set(row.id, { description: row.description, ...('retired' in row && row.retired ? { retired: true } : {}) });
  const templates = manifest.templates.filter(t => !('retired' in t && t.retired)).map(t => checked({ id: t.id, kind: 'template', name: t.name, description: t.description, revision: null, builtin: true, source: 'builtin' }));
  return { parts, templates };
}
function capture(root: string) {
  const catalog = primary(root, 'asset-catalog', 'catalog.json', LIMIT.catalogBytes), state = primary(root, 'managed-agents', 'state.json', LIMIT.stateBytes);
  // State v2 may contain plugin selections; this legacy remote DTO intentionally remains unavailable for that state.
  if (!state.missing && state.raw!.version !== 1 || !catalog.missing && (catalog.raw!.version !== 2 && catalog.raw!.version !== ASSET_CATALOG_VERSION)) return fail('unsupported');
  const saved = state.raw ?? {}, metadata = saved.parts ?? {}, templates = saved.templates ?? {};
  if (!object(metadata) || !object(templates)) return fail('invalid');
  const assets = catalog.missing ? {} : catalog.raw!.assets;
  if (!object(assets)) return fail('invalid');
  if (Object.keys(assets).length + Object.keys(templates).length > LIMIT.items) return fail('limit');
  const builtins = bundled(), rows: ManagedLibraryRow[] = [...builtins.templates];
  for (const [id, raw] of Object.entries(assets)) {
    if (!object(raw)) return fail('invalid');
    if (raw.kind === 'subagent' || raw.kind === 'template') continue;
    if (['plugin', 'rule', 'hook'].includes(String(raw.kind)) || object(raw.source) && raw.source.kind === 'managed-plugin-import') return fail('unsupported');
    if (!['block', 'skill', 'mcp'].includes(raw.kind as string) || !isAssetId(id) || raw.id !== id || !object(raw.source) || !['builtin', 'user', 'import', 'plugin', 'project', 'copy'].includes(raw.source.kind as string)) return fail('invalid');
    if (raw.deletedAt !== undefined) { if (typeof raw.deletedAt !== 'string' || !raw.deletedAt) return fail('invalid'); continue; }
    if (!Array.isArray(raw.revisions)) return fail('invalid');
    const heads = raw.revisions.filter(r => object(r) && r.revision === raw.headRevision);
    if (heads.length !== 1 || !object(heads[0]) || typeof heads[0].contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(heads[0].contentHash)
      || !object(heads[0].projection) || heads[0].projection.kind !== raw.kind) return fail('invalid');
    const builtin = raw.source.kind === 'builtin';
    if (!isListed({ id, retired: builtin && builtins.parts.get(id)?.retired === true })) continue;
    const meta = Object.prototype.hasOwnProperty.call(metadata, id) ? metadata[id] : undefined;
    if (meta !== undefined && !object(meta)) return fail('invalid');
    const description = builtin ? builtins.parts.get(id)?.description ?? null : object(meta) && meta.description !== undefined ? meta.description : null;
    rows.push(checked({ id, kind: raw.kind as ManagedLibraryKind, name: raw.name as string, description: description as string | null,
      revision: raw.headRevision as number, builtin, source: raw.source.kind as ManagedLibraryRow['source'] }));
  }
  for (const [id, raw] of Object.entries(templates)) {
    if (!object(raw) || !isAssetId(id) || raw.id !== id || (raw.builtin !== undefined && raw.builtin !== false) || rows.some(r => r.kind === 'template' && r.id === id)) return fail('invalid');
    rows.push(checked({ id, kind: 'template', name: raw.name as string, description: raw.description === undefined ? null : raw.description as string, revision: null, builtin: false,
      source: object(raw.source) && raw.source.kind === 'project' ? 'project' : 'primary' }));
  }
  if (rows.length > LIMIT.items) return fail('limit');
  rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { key: hash([catalog.key, state.key, [...builtins.parts], builtins.templates]), catalogMissing: catalog.missing, rows };
}
export interface ManagedLibraryMetadataSource { current(): boolean; page(query: unknown): ManagedLibraryPage }
/** No requested paths or agent IDs. The future adapter must add the original human/window/pair witness. */
export function captureManagedLibraryMetadata(): ManagedLibraryMetadataSource {
  let root = '', original: ReturnType<typeof capture> | undefined, error: Reason = 'unreadable';
  try { root = getBaseDirPath(); original = capture(root); }
  catch (caught) {
    // telemetry-exempt: only a bounded state is exposed.
    if (caught instanceof MetadataUnavailable) error = caught.reason;
  }
  let retired = false;
  const current = () => {
    if (retired || !original) return false;
    try { if (root !== getBaseDirPath() || capture(root).key !== original.key) retired = true; }
    catch {
      // telemetry-exempt: lost metadata retires every page of the original snapshot.
      retired = true;
    }
    return !retired;
  };
  const unavailable = (reason: Reason): ManagedLibraryPage => ({ version: 1, state: 'unavailable', reason });
  return { current, page(query) {
    if (!isManagedLibraryQuery(query)) return unavailable('invalid');
    if (!original) return unavailable(error);
    if (!current() || query.selection !== undefined && query.selection !== original.key) return unavailable('changed');
    if (original.catalogMissing && query.kind !== 'template') return unavailable('missing');
    const rows = original.rows.filter(row => row.kind === query.kind), offset = query.offset ?? 0;
    if (offset && offset >= rows.length) return unavailable('invalid');
    const selected = rows.slice(offset, offset + LIMIT.pageSize).map(row => ({ ...row }));
    const page: ManagedLibraryPage = { version: 1, state: 'recorded', kind: query.kind, offset, selection: original.key, total: rows.length,
      next: offset + selected.length < rows.length ? offset + LIMIT.pageSize : null, rows: selected, payloadsVerified: false };
    return isManagedLibraryPage(page) ? page : unavailable('limit');
  } };
}
