import { describe, expect, it } from 'vitest';
import type { AssetKind, AssetProjection, CatalogEntry } from '../../../shared/asset-catalog-types';
import { isCatalogEntry } from './structure';

const id = 'asset-1';
const savedAt = '2026-01-01T00:00:00Z';
const hash = 'ab12'.repeat(16);
const child = { key: 'review', kind: 'skill', assetId: 'review-skill', revision: 1, sha256: hash } as const;
const projections = {
  block: { kind: 'block', bytes: 0 },
  rule: { kind: 'rule', bytes: 0, activation: 'manual' },
  skill: { kind: 'skill', skillName: 'review', filePaths: ['SKILL.md', 'assets/info.txt'] },
  hook: { kind: 'hook', event: 'tool.before', sourceContract: 'codex', filePaths: ['bin/check'], envVars: ['API_KEY'] },
  mcp: { kind: 'mcp', serverKey: 'tools', transport: 'stdio', envVars: ['API_KEY'] },
  plugin: { kind: 'plugin', scope: { kind: 'app' }, constituents: [child], bundleSha256: hash },
} satisfies Record<AssetKind, AssetProjection>;

function revision(n: number, projection: AssetProjection = projections.block) {
  return { revision: n, savedAt, contentHash: hash, projection };
}

function entry(projection: AssetProjection = projections.block): CatalogEntry {
  return {
    id, kind: projection.kind, name: 'Review', owner: { kind: 'library' }, source: { kind: 'user' },
    createdAt: savedAt, headRevision: 1, revisions: [revision(1, projection)],
  };
}

// Keep the surrounding record valid while changing just the projected metadata.
function accepts(kind: AssetKind, changes: Record<string, unknown>) {
  const projection = { ...projections[kind], ...changes };
  return isCatalogEntry(id, { ...entry(), kind, revisions: [{ ...revision(1), projection }] });
}

describe('catalog entry metadata', () => {
  it('requires a closed record under its own index key', () => {
    expect(isCatalogEntry(id, entry())).toBe(true);
    expect(isCatalogEntry('other', entry())).toBe(false);
    for (const raw of [null, [], {}, { ...entry(), payload: 'extra' }]) {
      expect(isCatalogEntry(id, raw)).toBe(false);
    }
  });

  it('checks the id itself even when the index key matches', () => {
    for (const key of ['Upper', '../part', 'con', 'constructor', 'x'.repeat(65)]) {
      expect(isCatalogEntry(key, { ...entry(), id: key }), key).toBe(false);
    }
    const key = 'a'.repeat(64);
    expect(isCatalogEntry(key, { ...entry(), id: key })).toBe(true);
  });

  it('requires a known kind on both the entry and projection', () => {
    const unknown = { ...revision(1), projection: { kind: 'other', bytes: 1 } };
    expect(isCatalogEntry(id, { ...entry(), kind: 'other', revisions: [unknown] })).toBe(false);
    expect(accepts('block', { kind: 'rule' })).toBe(false);
  });

  it('accepts a 120-character name and rejects blank, oversized, control and token-shaped names', () => {
    expect(isCatalogEntry(id, { ...entry(), name: 'x'.repeat(120) })).toBe(true);
    for (const name of ['  ', 'x'.repeat(121), 'two\nlines', 'sk-' + 'x'.repeat(20), 123]) {
      expect(isCatalogEntry(id, { ...entry(), name })).toBe(false);
    }
  });

  it('checks owner ids and keeps each owner shape closed', () => {
    for (const owner of [{ kind: 'agent', agentId: 'agent-1' }, { kind: 'project', projectId: 'p1' }]) {
      expect(isCatalogEntry(id, { ...entry(), owner })).toBe(true);
    }
    for (const owner of [
      { kind: 'library', secret: 'extra' }, { kind: 'agent' }, { kind: 'project', projectId: '../p' }, { kind: 'unknown' },
    ]) {
      expect(isCatalogEntry(id, { ...entry(), owner })).toBe(false);
    }
  });

  it('reads stored provenance including built-ins and copies', () => {
    for (const source of [
      { kind: 'builtin', builtinId: 'bridge' },
      { kind: 'copy', originAssetId: 'original', originRevision: 1 },
      { kind: 'import', from: 'project-skill', projectId: 'p' },
      { kind: 'project', projectId: 'p', key: 'block:review' },
      { kind: 'plugin', pluginId: 'my-plugin', projectId: 'p', key: 'instructions' },
      { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'bundle' },
    ]) {
      expect(isCatalogEntry(id, { ...entry(), source }), source.kind).toBe(true);
    }
  });

  it('rejects unknown or open sources and invalid copy origins', () => {
    const copy = { kind: 'copy', originAssetId: 'original', originRevision: 1 };
    for (const source of [
      { kind: 'user', content: 'extra' }, { kind: 'builtin' }, { kind: 'import', from: 'unknown' },
      { ...copy, kind: 'other' }, { ...copy, secret: 'extra' }, { ...copy, originAssetId: 'unsafe/id' },
      { ...copy, originRevision: 0 }, { ...copy, originRevision: 1.5 },
    ]) {
      expect(isCatalogEntry(id, { ...entry(), source }), JSON.stringify(source)).toBe(false);
    }
  });

  it('requires string timestamps and a closed revision with a lowercase SHA-256 and a record projection', () => {
    expect(isCatalogEntry(id, { ...entry(), createdAt: 0 })).toBe(false);
    expect(isCatalogEntry(id, { ...entry(), deletedAt: null })).toBe(false);
    const invalid: Record<string, unknown>[] = [
      { savedAt: 0 }, { contentHash: hash.toUpperCase() }, { contentHash: hash.slice(1) },
      { contentHash: 'z'.repeat(64) }, { projection: null }, { projection: [] }, { payload: 'extra' },
    ];
    for (const change of invalid) {
      const revisions = [{ ...revision(1), ...change }];
      expect(isCatalogEntry(id, { ...entry(), revisions }), JSON.stringify(change)).toBe(false);
    }
  });
});

describe('catalog revision history', () => {
  it('requires a nonempty ascending history ending at the live head', () => {
    const live = { ...entry(), headRevision: 3 };
    expect(isCatalogEntry(id, { ...live, revisions: [revision(1), revision(3)] })).toBe(true);
    for (const numbers of [[], [1, 2], [1, 1, 3], [2, 1, 3], [0, 3], [1.5, 3]]) {
      const revisions = numbers.map(n => revision(n));
      expect(isCatalogEntry(id, { ...live, revisions }), JSON.stringify(numbers)).toBe(false);
    }
  });

  it('allows a deleted entry to retain only older revisions, bounded by the head', () => {
    const deleted = { ...entry(), deletedAt: savedAt, headRevision: 3 };
    expect(isCatalogEntry(id, deleted)).toBe(true);
    expect(isCatalogEntry(id, { ...deleted, revisions: [] })).toBe(false);
    expect(isCatalogEntry(id, { ...deleted, revisions: [revision(4)] })).toBe(false);
    for (const headRevision of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isCatalogEntry(id, { ...deleted, headRevision })).toBe(false);
    }
  });

  it('requires a deletion marker on the entry itself to excuse a missing head', () => {
    const live = { ...entry(), headRevision: 2 };
    Object.setPrototypeOf(live, { deletedAt: savedAt });
    expect(isCatalogEntry(id, live)).toBe(false);
    expect(isCatalogEntry(id, { ...live, deletedAt: savedAt })).toBe(true);
  });

  it('validates earlier projections even when the head is valid', () => {
    const live = { ...entry(), headRevision: 2 };
    expect(isCatalogEntry(id, { ...live, revisions: [revision(1, projections.skill), revision(2)] })).toBe(false);
    expect(isCatalogEntry(id, { ...live, revisions: [revision(1, { kind: 'block', bytes: -1 }), revision(2)] })).toBe(false);
  });
});

describe('closed asset projections', () => {
  it.each(Object.values(projections))('accepts $kind metadata but refuses extra payload fields', projection => {
    expect(isCatalogEntry(id, entry(projection))).toBe(true);
    expect(accepts(projection.kind, { secret: 'extra' })).toBe(false);
  });

  it.each(['block', 'rule'] as const)('requires nonnegative safe byte counts for %s', kind => {
    expect(accepts(kind, { bytes: Number.MAX_SAFE_INTEGER })).toBe(true);
    for (const bytes of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
      expect(accepts(kind, { bytes })).toBe(false);
    }
    expect(accepts(kind, { content: 'hidden text' })).toBe(false);
  });

  it('requires a recognized activation for rules', () => {
    for (const activation of ['always', 'glob', 'model-decision', 'directory']) {
      expect(accepts('rule', { activation })).toBe(true);
    }
    expect(accepts('rule', { activation: 'sometimes' })).toBe(false);
  });

  it('confines skill names and every skill and hook path to the bundle', () => {
    for (const path of ['..', '/host', 'a/../b', 'C:\\file', 'aux.txt', 'x'.repeat(201)]) {
      expect(accepts('skill', { skillName: path }), path).toBe(false);
      for (const kind of ['skill', 'hook'] as const) {
        expect(accepts(kind, { filePaths: ['valid', path] }), path).toBe(false);
      }
    }
  });

  it.each(['skill', 'hook'] as const)('requires a list of strings for %s file paths', kind => {
    expect(accepts(kind, { filePaths: 'file' })).toBe(false);
    expect(accepts(kind, { filePaths: ['valid', 42] })).toBe(false);
    expect(accepts(kind, { files: [{ path: 'file', content: 'hidden' }] })).toBe(false);
  });

  it('checks hook events and source contracts independently', () => {
    expect(accepts('hook', { event: 'unknown', sourceContract: 'copilot' })).toBe(true);
    expect(accepts('hook', { event: 'unlisted' })).toBe(false);
    expect(accepts('hook', { sourceContract: 'unlisted' })).toBe(false);
    expect(accepts('hook', { command: 'extra' })).toBe(false);
  });

  it('checks each hook environment name from the first character through character 128', () => {
    expect(accepts('hook', { envVars: ['_', 'a', 'A_9', 'Z'.repeat(128)] })).toBe(true);
    expect(accepts('hook', { envVars: 'NAME' })).toBe(false);
    for (const bad of ['', '1NAME', '-NAME', 'NAME-', 'A=B', 'Z'.repeat(129), 42]) {
      expect(accepts('hook', { envVars: ['OK', bad] }), String(bad)).toBe(false);
    }
  });
});

describe('MCP projections', () => {
  it.each(['stdio', 'http', 'sse'])('reads %s metadata without accepting launch fields', transport => {
    expect(accepts('mcp', { transport, auth: 'external', envVars: [] })).toBe(true);
    for (const field of [{ command: 'node' }, { url: 'https://example.test' }, { env: { KEY: 'value' } }]) {
      expect(accepts('mcp', { transport, ...field })).toBe(false);
    }
  });

  it('permits a stored built-in key while validating the key, transport and auth', () => {
    expect(isCatalogEntry(id, {
      ...entry({ ...projections.mcp, serverKey: 'clubhouse-bridge' }), source: { kind: 'builtin', builtinId: 'bridge' },
    })).toBe(true);
    expect(accepts('mcp', { serverKey: 'bad key' })).toBe(false);
    expect(accepts('mcp', { transport: 'socket' })).toBe(false);
    expect(accepts('mcp', { auth: 'password' })).toBe(false);
  });

  it('requires a list of distinct, valid, non-reserved environment names', () => {
    for (const envVars of [undefined, 'KEY', [1], ['A', 'A'], ['OK', '1KEY'], ['CLUBHOUSE_NONCE'], ['constructor']]) {
      expect(accepts('mcp', { envVars }), JSON.stringify(envVars)).toBe(false);
    }
  });

  it('requires closed upstream metadata with a floating flag and safe package and version strings', () => {
    const pinned = { package: 'tools', version: '1.2.3', floating: false };
    expect(accepts('mcp', { upstream: pinned })).toBe(true);
    expect(accepts('mcp', { upstream: { package: 'tools', floating: true } })).toBe(true);
    for (const upstream of [
      null, { package: 'tools' }, { floating: true }, { ...pinned, floating: 'false' }, { ...pinned, version: 1 },
      { ...pinned, secret: 'extra' }, { ...pinned, package: '' }, { ...pinned, version: 'token=example' },
    ]) {
      expect(accepts('mcp', { upstream }), JSON.stringify(upstream)).toBe(false);
    }
  });
});

describe('plugin projections', () => {
  it('checks app and project scopes, the bundle hash and the absence of inventory data', () => {
    expect(accepts('plugin', { scope: { kind: 'project', projectId: 'p1' } })).toBe(true);
    expect(accepts('plugin', { scope: { kind: 'project' } })).toBe(false);
    expect(accepts('plugin', { scope: { kind: 'app', projectId: 'p1' } })).toBe(false);
    expect(accepts('plugin', { bundleSha256: hash.slice(1) })).toBe(false);
    expect(accepts('plugin', { inventoryFiles: [] })).toBe(false);
  });

  it('rejects invalid, open and case-colliding constituents', () => {
    expect(accepts('plugin', { constituents: [child, { ...child, key: 'other', kind: 'rule' }] })).toBe(true);
    for (const change of [
      { kind: 'plugin' }, { assetId: '../other' }, { sha256: 'bad' }, { revision: 0 }, { content: 'extra' },
    ]) {
      expect(accepts('plugin', { constituents: [{ ...child, ...change }] })).toBe(false);
    }
    expect(accepts('plugin', { constituents: [child, { ...child, key: 'REVIEW' }] })).toBe(false);
  });
});
