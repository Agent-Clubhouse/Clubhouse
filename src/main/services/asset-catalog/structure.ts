/** Closed metadata validation. Projections cannot become a second payload/secret channel. */
import type { AssetKind, CatalogEntry } from '../../../shared/asset-catalog-types';
import { confinedPluginPath, hasOwn, HOOK_EVENTS, isActivation, isAssetId, isAssetOwner, isSha256, isSourceContract, nameIssues, sourceIssues, validatePayload } from './validation';
import { isRecord, onlyKeys } from '../../../shared/records';
import { closedRecord, isBoolean, isString, listOf, matching, oneOf, optional, whole } from '../../../shared/shapes';
const isStrings = listOf(isString);
const isPaths = listOf(confinedPluginPath);
const isUpstream = closedRecord({ package: isString, version: optional(isString), floating: isBoolean });
/** What each kind's projection may hold. An MCP's and a plugin's values follow the payload's own rules. */
const PROJECTIONS: Record<AssetKind, (raw: Record<string, unknown>) => boolean> = {
  block: closedRecord({ kind: isString, bytes: whole(0) }),
  rule: closedRecord({ kind: isString, bytes: whole(0), activation: isActivation }),
  skill: closedRecord({ kind: isString, skillName: confinedPluginPath, filePaths: isPaths }),
  hook: closedRecord({ kind: isString, event: oneOf(...HOOK_EVENTS), sourceContract: isSourceContract, filePaths: isPaths, envVars: listOf(matching(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)) }),
  mcp: (raw) => {
    const { serverKey, transport, envVars, auth, upstream } = raw;
    return onlyKeys(raw, ['kind', 'serverKey', 'transport', 'envVars', 'auth', 'upstream']) && isStrings(envVars) && optional(isUpstream)(upstream) && validatePayload('mcp', {
      serverKey, transport, envVars, auth: auth || undefined, upstream: upstream && { package: upstream.package, version: upstream.version },
      ...(transport === 'stdio' ? { command: 'metadata-only' } : { url: 'https://example.com' }),
    }, true).ok;
  },
  plugin: (raw) => onlyKeys(raw, ['kind', 'scope', 'constituents', 'bundleSha256']) && validatePayload('plugin', {
    schemaVersion: 1, scope: raw.scope, description: '', constituents: raw.constituents, inventoryFiles: [], bundleSha256: raw.bundleSha256,
    provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'metadata', manifestSha256: '0'.repeat(64), sourceSnapshotSha256: '0'.repeat(64) },
  }).ok,
};
const isCopy = closedRecord({ kind: oneOf('copy'), originAssetId: isAssetId, originRevision: whole(1) });
const isEntry = closedRecord({
  id: isAssetId, kind: oneOf(...Object.keys(PROJECTIONS) as AssetKind[]), name: (name: unknown): name is string => !nameIssues(name).length, owner: isAssetOwner,
  /** Saved copies are readable provenance; sourceIssues still refuses callers claiming a copy on writes. */
  source: (raw: unknown): raw is CatalogEntry['source'] => isCopy(raw) || !sourceIssues(raw, true).length,
  createdAt: isString, headRevision: whole(1), deletedAt: optional(isString),
  revisions: listOf(closedRecord({ revision: whole(1), savedAt: isString, contentHash: isSha256, projection: isRecord })),
});
export function isCatalogEntry(key: string, raw: unknown): raw is CatalogEntry {
  if (!isEntry(raw) || raw.id !== key) return false;
  const { kind, headRevision, revisions } = raw;
  let previous = 0;
  for (const { revision, projection } of revisions) {
    if (revision <= previous || revision > headRevision || projection.kind !== kind || !PROJECTIONS[kind](projection)) return false;
    previous = revision;
  }
  return previous > 0 && (hasOwn(raw, 'deletedAt') || previous === headRevision);
}
