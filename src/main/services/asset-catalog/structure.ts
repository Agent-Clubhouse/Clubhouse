/** Closed metadata validation. Projections cannot become a second payload/secret channel. */
import type { AssetKind, AssetProjection, CatalogEntry } from '../../../shared/asset-catalog-types';
import { hasOwn, isAssetId, nameIssues, ownerIssues, sourceIssues, validatePayload, confinedPluginPath, HOOK_EVENTS } from './validation';
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const closed = (v: Record<string, unknown>, fields: string[]) => Object.keys(v).every(k => fields.includes(k));
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string');
const hash = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const ASSET_KINDS: readonly AssetKind[] = ['mcp', 'skill', 'block', 'rule', 'hook', 'plugin'];
export function isProjection(kind: AssetKind, raw: unknown): raw is AssetProjection {
  if (!record(raw) || raw.kind !== kind) return false;
  switch (kind) {
    case 'block': return closed(raw, ['kind', 'bytes']) && Number.isSafeInteger(raw.bytes) && (raw.bytes as number) >= 0;
    case 'rule': return closed(raw, ['kind', 'bytes', 'activation']) && Number.isSafeInteger(raw.bytes) && (raw.bytes as number) >= 0
      && ['always', 'directory', 'glob', 'manual', 'model-decision'].includes(String(raw.activation));
    case 'skill': return closed(raw, ['kind', 'skillName', 'filePaths']) && confinedPluginPath(raw.skillName) && strings(raw.filePaths) && raw.filePaths.every(confinedPluginPath);
    case 'mcp': {
      if (!closed(raw, ['kind', 'serverKey', 'transport', 'envVars', 'auth', 'upstream'])) return false;
      const payload = { serverKey: raw.serverKey, transport: raw.transport, envVars: raw.envVars, ...(raw.auth && { auth: raw.auth }),
        ...(raw.upstream && record(raw.upstream) && { upstream: { package: raw.upstream.package, ...(raw.upstream.version !== undefined && { version: raw.upstream.version }) } }),
        ...(raw.transport === 'stdio' ? { command: 'metadata-only' } : { url: 'https://example.com' }) };
      return strings(raw.envVars) && validatePayload('mcp', payload, true).ok && (raw.upstream === undefined || record(raw.upstream)
        && closed(raw.upstream, ['package', 'version', 'floating']) && typeof raw.upstream.floating === 'boolean');
    }
    case 'hook': return closed(raw, ['kind', 'event', 'sourceContract', 'filePaths', 'envVars']) && (HOOK_EVENTS as readonly unknown[]).includes(raw.event)
      && ['claude-code', 'antigravity', 'copilot', 'codex', 'clubhouse'].includes(String(raw.sourceContract))
      && strings(raw.filePaths) && raw.filePaths.every(confinedPluginPath) && strings(raw.envVars) && raw.envVars.every(v => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(v));
    case 'plugin': return closed(raw, ['kind', 'scope', 'constituents', 'bundleSha256']) && validatePayload('plugin', {
      schemaVersion: 1, scope: raw.scope, description: '', constituents: raw.constituents, inventoryFiles: [], bundleSha256: raw.bundleSha256,
      provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'metadata', manifestSha256: '0'.repeat(64), sourceSnapshotSha256: '0'.repeat(64) },
    }).ok;
  }
}
/** Saved copies are readable provenance; sourceIssues still refuses callers claiming a copy on writes. */
function storedSource(raw: unknown): boolean {
  if (record(raw) && raw.kind === 'copy') return closed(raw, ['kind', 'originAssetId', 'originRevision']) && isAssetId(raw.originAssetId)
    && Number.isSafeInteger(raw.originRevision) && (raw.originRevision as number) >= 1;
  return sourceIssues(raw, true).length === 0;
}
export function isCatalogEntry(key: string, raw: unknown): raw is CatalogEntry {
  if (!isAssetId(key) || !record(raw) || raw.id !== key || !closed(raw, ['id', 'kind', 'name', 'owner', 'source', 'createdAt', 'headRevision', 'revisions', 'deletedAt'])
    || !(ASSET_KINDS as readonly unknown[]).includes(raw.kind) || nameIssues(raw.name).length || ownerIssues(raw.owner).length || !storedSource(raw.source)
    || typeof raw.createdAt !== 'string' || !Number.isSafeInteger(raw.headRevision) || (raw.headRevision as number) < 1
    || raw.deletedAt !== undefined && typeof raw.deletedAt !== 'string' || !Array.isArray(raw.revisions) || raw.revisions.length === 0) return false;
  let previous = 0;
  for (const r of raw.revisions) {
    if (!record(r) || !closed(r, ['revision', 'savedAt', 'contentHash', 'projection']) || !Number.isSafeInteger(r.revision)
      || (r.revision as number) <= previous || (r.revision as number) > (raw.headRevision as number) || typeof r.savedAt !== 'string'
      || !hash(r.contentHash) || !isProjection(raw.kind as AssetKind, r.projection)) return false;
    previous = r.revision as number;
  }
  return hasOwn(raw, 'deletedAt') || previous === raw.headRevision;
}
