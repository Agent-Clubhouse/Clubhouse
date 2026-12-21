import { builtinParts, ARTIFACTS_BLOCK_ID } from '../managed-agents/builtins';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { traceTestPhase } from '../../../../test/test-phase-diagnostic';

const W = vi.hoisted(() => ({ home: '', auditFails: false }));

vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, rename: vi.fn(actual.rename) }; });

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => W.home } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../settings-audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../settings-audit')>();
  return {
    ...actual,
    auditChanged: (...args: Parameters<typeof actual.auditChanged>) => traceTestPhase('catalog.audit', () => (W.auditFails ? Promise.reject(new Error('audit down')) : actual.auditChanged(...args))),
  };
});

import { appLog } from '../log-service';
import { _resetSettingsAuditForTesting, withSettingsSurface } from '../settings-audit';
import { captureAuditEvents, type AuditCapture } from '../../telemetry/__test-utils__/audit-capture';

let capture: AuditCapture | undefined;
/** The recorded settings rows, newest first, from the audit events (#2920). */
const readSettingsAudit = async (_limit: number) => (capture?.settings() ?? []).slice().reverse();
import { AssetCatalogError, assetCatalogDir, createAssetCatalogStore, installBuiltinAsset, type AssetCatalogStore } from './store';
import type { CatalogIndex, McpAssetPayload } from '../../../shared/asset-catalog-types';

// These suites use the real disk store, including synced payload/index writes and atomic renames.
const REAL_IO_TIMEOUT_MS = 30_000;

const FAKE_GH_TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4)}`;

const doc = (content = 'You are @@AgentName.') => ({ content });
const skillOf = (skillName: string, body = '# Skill') => ({ skillName, files: [{ path: 'SKILL.md', content: body }, { path: 'scripts/run.sh', content: 'echo hi', executable: true }] });
const mcpOf = (serverKey: string): McpAssetPayload => ({ serverKey, transport: 'stdio', command: 'npx', args: ['-y', '@microsoft/workiq', 'mcp'], auth: 'external' });

let dir: string;
let store: AssetCatalogStore;
let nextId: number;
let renameFault: ((from: string, to: string) => Error | null) | null;

function makeStore(): AssetCatalogStore {
  return createAssetCatalogStore({
    dir,
    newId: () => `asset-${++nextId}`,
    now: () => '2026-11-04T00:00:00.000Z',
  });
}

beforeEach(() => {
  W.home = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-catalog-'));
  dir = path.join(W.home, 'catalog');
  nextId = 0;
  renameFault = null;
  W.auditFails = false;
  vi.mocked(fsp.rename).mockImplementation(async (from, to) => traceTestPhase('catalog.rename', async () => {
    const fault = renameFault?.(String(from), String(to));
    if (fault) throw fault;
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    await actual.rename(from, to);
  }));
  store = makeStore();
  vi.mocked(appLog).mockClear();
  _resetSettingsAuditForTesting(true);
  capture = captureAuditEvents();
});

afterEach(() => {
  capture?.stop();
  capture = undefined;
  _resetSettingsAuditForTesting(false);
  removeTestTempDirSync(W.home);
});

async function rejection(promise: Promise<unknown>): Promise<AssetCatalogError> {
  const result = await promise.then(() => null, (err: unknown) => err);
  expect(result).toBeInstanceOf(AssetCatalogError);
  return result as AssetCatalogError;
}

const code = async (promise: Promise<unknown>): Promise<string> => (await rejection(promise)).code;

function filesUnder(root: string, prefix = ''): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((item) => (
    item.isDirectory() ? filesUnder(path.join(root, item.name), `${prefix}${item.name}/`) : [`${prefix}${item.name}`]
  ));
}

describe('reading', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('reads as empty and creates nothing', async () => {
    expect(await store.read()).toEqual({ version: 3, assets: {}, compositions: {}, runs: {} });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('a read of existing data writes nothing', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc() });
    const stamp = fs.statSync(path.join(dir, 'catalog.json')).mtimeMs;
    const listing = filesUnder(dir);
    await store.read();
    await store.readRevision(asset.id, 1);
    expect(fs.statSync(path.join(dir, 'catalog.json')).mtimeMs).toBe(stamp);
    expect(filesUnder(dir)).toEqual(listing);
  });

  it('lives under the base dir, in a path safe on every platform', async () => {
    expect(assetCatalogDir()).toBe(path.join(W.home, '.clubhouse-dev', 'asset-catalog'));
    await store.createAsset({ kind: 'block', name: 'Name: with / odd * chars?', payload: doc() });
    for (const file of filesUnder(dir)) expect(file).toMatch(/^[A-Za-z0-9._/-]+$/);
  });
});

describe('saving unassigned assets', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('saves each kind with stable ids', async () => {
    const block = await store.createAsset({ kind: 'block', name: 'Identity', payload: doc() });
    const review = await store.createAsset({ kind: 'skill', name: 'Code review', payload: skillOf('code-review') });
    const git = await store.createAsset({ kind: 'mcp', name: 'Git', payload: mcpOf('git') });
    expect([block, review, git].map((asset) => asset.id)).toEqual(['asset-1', 'asset-2', 'asset-3']);
    expect(block.revisions[0].projection).toEqual({ kind: 'block', bytes: Buffer.byteLength(doc().content) });
    expect((await store.read()).compositions).toEqual({});
    expect(await store.readRevision(review.id, 1)).toEqual({
      skillName: 'code-review',
      files: [{ path: 'SKILL.md', content: '# Skill' }, { path: 'scripts/run.sh', content: 'echo hi', executable: true }],
    });
  });

  it('keeps no payload content in the index', async () => {
    await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('distinctive-instruction-text') });
    await store.createAsset({ kind: 'skill', name: 'Skill', payload: skillOf('s', 'distinctive-skill-text') });
    await store.createAsset({ kind: 'mcp', name: 'Server', payload: { ...mcpOf('m'), env: { LOG_LEVEL: 'distinctive-env-value' } } });
    const raw = fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8');
    for (const text of ['distinctive-instruction-text', 'distinctive-skill-text', 'distinctive-env-value']) {
      expect(raw).not.toContain(text);
    }
  });

  it('records provenance', async () => {
    const imported = await store.createAsset({ kind: 'skill', name: 'Imported', payload: skillOf('imported'), source: { kind: 'import', from: 'project-skill', projectId: 'p1', nativeName: 'imported' } });
    expect(imported.source).toMatchObject({ from: 'project-skill', projectId: 'p1' });
  });

  describe('built-ins', () => {
    const bridge = { assetId: 'builtin-bridge', kind: 'mcp' as const, name: 'Bridge', builtinId: 'clubhouse-bridge', expectedRevision: 0, payload: mcpOf('clubhouse') };

    it('the general API can\'t make one or reach the reserved namespace', async () => {
      expect(await code(store.createAsset({ kind: 'mcp', name: 'Bridge', payload: mcpOf('clubhouse') }))).toBe('invalid_payload');
      expect(await code(store.createAsset({ kind: 'mcp', name: 'Bridge', payload: mcpOf('clubhouse'), source: { kind: 'builtin', builtinId: 'clubhouse-bridge' } }))).toBe('invalid_payload');
      expect(await code(store.createAsset({ kind: 'block', name: 'x', payload: doc(), source: { kind: 'builtin', builtinId: 'x' } }))).toBe('invalid_payload');
      expect('installBuiltin' in store).toBe(false);
    });

    it('the installer can, for Clubhouse itself, and appends revisions under an expected revision', async () => {
      const made = await installBuiltinAsset(store, bridge);
      expect(made).toMatchObject({ source: { kind: 'builtin', builtinId: 'clubhouse-bridge' }, owner: { kind: 'library' }, headRevision: 1 });
      expect(await code(installBuiltinAsset(store, bridge))).toBe('stale_revision');
      expect((await installBuiltinAsset(store, { ...bridge, expectedRevision: 1 })).headRevision).toBe(2);
    });

    it('takes the running build\'s name, and makes one a newer build removed live again (D100)', async () => {
      await installBuiltinAsset(store, bridge);
      expect((await installBuiltinAsset(store, { ...bridge, name: 'Bridge renamed', expectedRevision: 1 })).name).toBe('Bridge renamed');
      // A removal that kept its revisions (something still refers to them) leaves a tombstone.
      const file = path.join(dir, 'catalog.json');
      const index = JSON.parse(fs.readFileSync(file, 'utf-8'));
      index.assets[bridge.assetId].deletedAt = '2026-11-07T00:00:00.000Z';
      fs.writeFileSync(file, JSON.stringify(index));
      expect((await store.read()).assets[bridge.assetId].deletedAt).toBeDefined();
      const again = await installBuiltinAsset(store, { ...bridge, expectedRevision: 2 });
      expect(again).toMatchObject({ name: 'Bridge', headRevision: 3 });
      expect(again.deletedAt).toBeUndefined();
      expect((await store.read()).assets[bridge.assetId].deletedAt).toBeUndefined();
    });

    it('no surface a person or agent comes in on reaches it', async () => {
      for (const surface of ['ui', 'mobile', 'persona', 'mcp', 'cli', 'dispatcher'] as const) {
        await withSettingsSurface(surface, undefined, async () => {
          expect(await code(installBuiltinAsset(store, bridge))).toBe('agent_not_permitted');
        });
      }
      expect(() => installBuiltinAsset({}, bridge)).toThrow('not an asset catalog store');
    });

    it('installs the app-owned Artifacts block read-only', async () => {
      const part = builtinParts().find(item => item.id === ARTIFACTS_BLOCK_ID)!;
      const made = await installBuiltinAsset(store, { assetId: part.id, builtinId: part.id, kind: part.kind, name: part.name, expectedRevision: 0, payload: part.payload });
      expect(made).toMatchObject({ source: { kind: 'builtin', builtinId: ARTIFACTS_BLOCK_ID }, owner: { kind: 'library' }, name: 'Artifacts' });
      expect(await code(store.saveRevision({ assetId: made.id, expectedRevision: 1, payload: doc('replace') }))).toBe('builtin_read_only');
      expect(await code(store.deleteAsset({ assetId: made.id, expectedRevision: 1 }))).toBe('builtin_read_only');
    });

    it('takes no edits, renames or deletion through the general API: a person forks one', async () => {
      const made = await installBuiltinAsset(store, bridge);
      expect(await code(store.saveRevision({ assetId: made.id, expectedRevision: 1, payload: mcpOf('clubhouse') }))).toBe('builtin_read_only');
      expect(await code(store.renameAsset({ assetId: made.id, expectedName: 'Bridge', name: 'Mine now' }))).toBe('builtin_read_only');
      expect(await code(store.deleteAsset({ assetId: made.id, expectedRevision: 1 }))).toBe('builtin_read_only');
      expect((await store.read()).assets[made.id]).toMatchObject({ name: 'Bridge', headRevision: 1 });
    });
  });

  it('an owner holds nothing extra', async () => {
    expect(await code(store.createAsset({ kind: 'block', name: 'x', payload: doc(), owner: { kind: 'library', extra: 'kept' } as never }))).toBe('invalid_payload');
    expect((await store.read()).assets).toEqual({});
  });

  it('two store instances on one catalog lose nothing', async () => {
    const other = makeStore();
    await Promise.all(Array.from({ length: 6 }, (_, position) => (position % 2 === 0 ? store : other).createAsset({ kind: 'block', name: `Block ${position}`, payload: doc() })));
    expect(Object.keys((await store.read()).assets)).toHaveLength(6);
    const asset = await store.createAsset({ kind: 'block', name: 'Raced', payload: doc() });
    const results = await Promise.allSettled([store, other].map((each) => each.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('mine') })));
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('a failed audit doesn\'t report a committed write as failed', async () => {
    W.auditFails = true;
    const asset = await store.createAsset({ kind: 'block', name: 'Kept', payload: doc() });
    expect((await store.read()).assets[asset.id].name).toBe('Kept');
    expect((await store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('two') })).headRevision).toBe(2);
    expect(vi.mocked(appLog)).toHaveBeenCalledWith('core:asset-catalog', 'warn', expect.any(String), expect.anything());
  });

  it('an owner is representable: library by default, or one agent, or one project', async () => {
    expect((await store.createAsset({ kind: 'block', name: 'Shared', payload: doc() })).owner).toEqual({ kind: 'library' });
    expect((await store.createAsset({ kind: 'block', name: 'Mine', payload: doc(), owner: { kind: 'agent', agentId: 'a' } })).owner).toEqual({ kind: 'agent', agentId: 'a' });
    expect((await store.createAsset({ kind: 'block', name: 'Theirs', payload: doc(), owner: { kind: 'project', projectId: 'p' } })).owner).toEqual({ kind: 'project', projectId: 'p' });
  });

  it('rejects invalid input and unknown kinds, and writes nothing', async () => {
    expect((await rejection(store.createAsset({ kind: 'mcp', name: 'x', payload: { serverKey: '' } }))).details.issues?.length).toBeGreaterThan(0);
    expect(await code(store.createAsset({ kind: 'block', name: '', payload: doc() }))).toBe('invalid_payload');
    expect(await code(store.createAsset({ kind: 'block', name: 'x', payload: doc(), source: { kind: 'copy', originAssetId: 'a', originRevision: 1 } }))).toBe('invalid_payload');
    for (const kind of ['template', 'subagent']) {
      expect(await code(store.createAsset({ kind: kind as never, name: 'x', payload: doc() }))).toBe('invalid_payload');
    }
    expect(filesUnder(dir)).toEqual([]);
  });
});

describe('revisions', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('appends immutable revisions under an expected revision', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    const first = fs.readFileSync(path.join(dir, 'revisions', asset.id, '1.json'), 'utf8');
    const saved = await store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('two') });
    expect(saved).toMatchObject({ headRevision: 2 });
    expect(await store.readRevision(asset.id, 1)).toEqual(doc('one'));
    expect(await store.readRevision(asset.id, 2)).toEqual(doc('two'));
    expect(fs.readFileSync(path.join(dir, 'revisions', asset.id, '1.json'), 'utf8')).toBe(first);
  });

  it('a stale expected revision fails explicitly and changes nothing', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    await store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('two') });
    const error = await rejection(store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('three') }));
    expect(error.code).toBe('stale_revision');
    expect(error.details).toMatchObject({ expected: 1, current: 2 });
    expect((await store.read()).assets[asset.id].headRevision).toBe(2);
    expect(await code(store.readRevision(asset.id, 3))).toBe('revision_unavailable');
  });

  it('two racing saves: exactly one wins, whatever the order', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    const results = await Promise.allSettled([
      store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('a') }),
      store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('b') }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await store.read()).assets[asset.id].headRevision).toBe(2);
  });

  it('a revision that fails validation adds nothing', async () => {
    const asset = await store.createAsset({ kind: 'mcp', name: 'Server', payload: mcpOf('a') });
    expect(await code(store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: { ...mcpOf('a'), env: { API_KEY: 'x' } } }))).toBe('invalid_payload');
    expect((await store.read()).assets[asset.id].headRevision).toBe(1);
    expect(filesUnder(path.join(dir, 'revisions', asset.id))).toEqual(['1.json']);
  });

  it('a damaged payload file fails rather than handing back altered content', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    const file = path.join(dir, 'revisions', asset.id, '1.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('one', 'two'));
    expect(await code(store.readRevision(asset.id, 1))).toBe('payload_corrupt');
    fs.writeFileSync(file, '{ not json');
    expect(await code(store.readRevision(asset.id, 1))).toBe('payload_corrupt');
    fs.rmSync(file);
    expect(await code(store.readRevision(asset.id, 1))).toBe('revision_unavailable');
  });
});

describe('renames', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('a stale or invalid rename fails', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc() });
    await store.renameAsset({ assetId: asset.id, expectedName: 'Doc', name: 'One' });
    expect(await code(store.renameAsset({ assetId: asset.id, expectedName: 'Doc', name: 'Two' }))).toBe('stale_name');
    expect(await code(store.renameAsset({ assetId: asset.id, expectedName: 'One', name: '  ' }))).toBe('invalid_payload');
    expect((await store.read()).assets[asset.id].name).toBe('One');
  });
});

describe('deletion', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('removes an unreferenced asset and its payloads', async () => {
    const asset = await store.createAsset({ kind: 'skill', name: 'Skill', payload: skillOf('s') });
    await store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: skillOf('s', 'two') });
    expect(await code(store.deleteAsset({ assetId: asset.id, expectedRevision: 1 }))).toBe('stale_revision');
    await store.deleteAsset({ assetId: asset.id, expectedRevision: 2 });
    expect((await store.read()).assets[asset.id]).toBeUndefined();
    expect(filesUnder(path.join(dir, 'revisions'))).toEqual([]);
    expect(await code(store.readRevision(asset.id, 1))).toBe('asset_missing');
  });

  /** Rewrites the saved index, to hold what only another build, or a hand, could have put there. */
  function amend(change: (index: CatalogIndex) => void): void {
    const file = path.join(dir, 'catalog.json');
    const index = JSON.parse(fs.readFileSync(file, 'utf8'));
    change(index);
    fs.writeFileSync(file, JSON.stringify(index));
  }

  it.each([
    { kind: 'copy', originAssetId: '../escape', originRevision: 1 },
    { kind: 'copy', originAssetId: 'origin', originRevision: 0 },
    { kind: 'copy', originAssetId: 'origin', originRevision: 1.5 },
    { kind: 'copy', originAssetId: 'origin', originRevision: 1, extra: 'unknown' },
  ])('refuses malformed stored copy provenance without permitting caller-claimed copies: %j', async source => {
    const entry = await store.createAsset({ kind: 'block', name: 'Stored copy', payload: doc() });
    amend(index => { index.assets[entry.id].source = source as never; });
    await expect(store.read()).rejects.toMatchObject({ code: 'catalog_corrupt' });
  });

  it('keeps the revision a saved copy started from, until the copy goes, and the deleted asset takes no more edits', async () => {
    const origin = await store.createAsset({ kind: 'skill', name: 'Skill', payload: skillOf('s', 'one') });
    await store.saveRevision({ assetId: origin.id, expectedRevision: 1, payload: skillOf('s', 'two') });
    const copy = await store.createAsset({ kind: 'skill', name: 'Copy', payload: skillOf('s', 'one') });
    amend((index) => { index.assets[copy.id].source = { kind: 'copy', originAssetId: origin.id, originRevision: 1 }; });

    await store.deleteAsset({ assetId: origin.id, expectedRevision: 2 });
    const retained = (await store.read()).assets[origin.id];
    expect(retained.headRevision).toBe(2);
    expect(retained.deletedAt).toBeDefined();
    expect(retained.revisions.map((record) => record.revision)).toEqual([1]);
    expect(await store.readRevision(origin.id, 1)).toEqual(skillOf('s', 'one'));
    expect(await code(store.readRevision(origin.id, 2))).toBe('revision_unavailable');
    expect(await code(store.saveRevision({ assetId: origin.id, expectedRevision: 2, payload: skillOf('s') }))).toBe('asset_deleted');
    expect(await code(store.renameAsset({ assetId: origin.id, expectedName: 'Skill', name: 'x' }))).toBe('asset_deleted');

    await store.deleteAsset({ assetId: copy.id, expectedRevision: 1 });
    expect((await store.read()).assets).toEqual({});
    expect(filesUnder(path.join(dir, 'revisions'))).toEqual([]);
  });

  it.each(['compositions', 'runs'] as const)('loads a catalog with saved %s, writes them back as found and drops no revision while they are there', async (key) => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    await store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('two') });
    const saved = { 'agent-1': { agentId: 'agent-1', revisions: [{ assetId: asset.id, kind: 'block', revision: 1 }], aFieldNothingReads: ['kept'] } };
    amend((index) => { index[key] = saved; });

    expect((await store.read())[key]).toEqual(saved);
    await store.renameAsset({ assetId: asset.id, expectedName: 'Doc', name: 'Renamed' });
    await store.deleteAsset({ assetId: asset.id, expectedRevision: 2 });

    expect((await store.read())[key]).toEqual(saved);
    expect(await store.readRevision(asset.id, 1)).toEqual(doc('one'));
    expect(await store.readRevision(asset.id, 2)).toEqual(doc('two'));
    // A later deletion sweeps again, and still leaves them.
    const other = await store.createAsset({ kind: 'block', name: 'Other', payload: doc() });
    await store.deleteAsset({ assetId: other.id, expectedRevision: 1 });
    expect(filesUnder(path.join(dir, 'revisions', asset.id)).sort()).toEqual(['1.json', '2.json']);
  });
});

describe('the Dispatcher builder grant (#2900)', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('lets the granted Dispatcher write, and nobody else on any surface', async () => {
    const { withDispatcherCatalogWrites } = await import('./store');
    const made = await withDispatcherCatalogWrites('dispatcher-1', () => store.createAsset({ kind: 'block', name: 'From the Dispatcher', payload: doc() }));
    expect(made.name).toBe('From the Dispatcher');
    // Same surface and actor without the grant: refused.
    await withSettingsSurface('dispatcher', 'dispatcher-1', async () => {
      expect(await code(store.createAsset({ kind: 'block', name: 'x', payload: doc() }))).toBe('agent_not_permitted');
    });
    // The grant names one agent: another actor inside it is refused.
    await withDispatcherCatalogWrites('dispatcher-1', () => withSettingsSurface('mcp', 'agent-9', async () => {
      expect(await code(store.createAsset({ kind: 'block', name: 'y', payload: doc() }))).toBe('agent_not_permitted');
    }));
  });
});

describe('paired desktop catalog actor (#4280)', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('accepts the authenticated desktop peer actor and retains its audit attribution without a Dispatcher grant', async () => {
    const peer = 'a'.repeat(64);
    await withSettingsSurface('annex_desktop', peer, async () => {
      const made = await store.createAsset({ kind: 'block', name: 'From paired desktop', payload: doc() });
      await store.saveRevision({ assetId: made.id, expectedRevision: 1, payload: doc('Paired human edit') });
      expect((await store.read()).assets[made.id].headRevision).toBe(2);
      expect((await readSettingsAudit(50)).some(row => row.surface === 'annex_desktop' && row.actorId === peer && row.outcome === 'ok')).toBe(true);
      expect(await code(installBuiltinAsset(store, { assetId: 'builtin-peer', builtinId: 'builtin-peer', kind: 'block', name: 'Peer cannot install builtins', expectedRevision: 0, payload: doc() }))).toBe('agent_not_permitted');
    });
  });
});

describe('agents can only read', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it.each([
    ['the MCP surface', 'mcp', 'agent-9'],
    ['the agent CLI', 'cli', undefined],
    ['the Dispatcher', 'dispatcher', undefined],
    ['any surface with an acting agent', 'ui', 'agent-9'],
  ] as const)('refuses every write through %s, and records the refusal', async (_label, surface, actor) => {
    const asset = await store.createAsset({ kind: 'block', name: 'Identity', payload: doc() });
    const before = JSON.stringify(await store.read());
    await withSettingsSurface(surface, actor, async () => {
      expect(await code(store.createAsset({ kind: 'block', name: 'x', payload: doc() }))).toBe('agent_not_permitted');
      expect(await code(store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('x') }))).toBe('agent_not_permitted');
      expect(await code(store.renameAsset({ assetId: asset.id, expectedName: 'Identity', name: 'x' }))).toBe('agent_not_permitted');
      expect(await code(store.deleteAsset({ assetId: asset.id, expectedRevision: 1 }))).toBe('agent_not_permitted');
      // Reading stays open.
      expect(await store.readRevision(asset.id, 1)).toEqual(doc());
    });
    expect(JSON.stringify(await store.read())).toBe(before);
    const refused = (await readSettingsAudit(50)).filter((row) => row.outcome === 'refused');
    expect(refused.map((row) => row.code)).toContain('agent_not_permitted');
    expect(refused.find((row) => row.key === 'assetCatalog.revision')).toMatchObject({ surface, targetId: asset.id });
  });

  it('a user and Clubhouse itself may write', async () => {
    await withSettingsSurface('ui', undefined, () => store.createAsset({ kind: 'block', name: 'Via UI', payload: doc() }));
    await store.createAsset({ kind: 'block', name: 'Via Clubhouse', payload: doc() });
    expect(Object.keys((await store.read()).assets)).toHaveLength(2);
  });
});

describe('interrupted writes', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  const crash = () => Object.assign(new Error('crash'), { code: 'EIO' });
  const onIndexCommit = (_from: string, to: string) => (path.basename(to) === 'catalog.json' ? crash() : null);
  const onPayloadWrite = (_from: string, to: string) => (path.basename(to) !== 'catalog.json' ? crash() : null);

  it('dying before the index commits leaves the old state, and no temp behind', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    const before = fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8');

    renameFault = onIndexCommit;
    await expect(store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('two') })).rejects.toThrow('crash');
    renameFault = null;

    expect(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8')).toBe(before);
    expect((await store.read()).assets[asset.id].headRevision).toBe(1);
    expect(filesUnder(dir).filter((file) => /\.tmp[.-]/.test(file))).toEqual([]);
    expect(await store.readRevision(asset.id, 1)).toEqual(doc('one'));
    expect(await code(store.readRevision(asset.id, 2))).toBe('revision_unavailable');
  });

  it('a retry replaces the orphan payload the interrupted save left', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    renameFault = onIndexCommit;
    await expect(store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('lost') })).rejects.toThrow();
    renameFault = null;
    expect(filesUnder(path.join(dir, 'revisions', asset.id))).toEqual(['1.json', '2.json']);

    await store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('kept') });
    expect(await store.readRevision(asset.id, 2)).toEqual(doc('kept'));
  });

  it('dying while writing the payload leaves the index untouched', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    const before = fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8');
    renameFault = onPayloadWrite;
    await expect(store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('two') })).rejects.toThrow();
    renameFault = null;
    expect(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8')).toBe(before);
    expect(filesUnder(path.join(dir, 'revisions', asset.id))).toEqual(['1.json']);
  });

  it('a failed new asset is invisible, and a later deletion clears what a crash left', async () => {
    renameFault = onIndexCommit;
    await expect(store.createAsset({ kind: 'block', name: 'Doc', payload: doc() })).rejects.toThrow();
    renameFault = null;
    expect((await store.read()).assets).toEqual({});
    expect(filesUnder(path.join(dir, 'revisions'))).toEqual(['asset-1/1.json']);

    const kept = await store.createAsset({ kind: 'block', name: 'Kept', payload: doc() });
    const gone = await store.createAsset({ kind: 'block', name: 'Gone', payload: doc() });
    // What a process killed mid-write leaves: temp files beside both kinds of file.
    fs.writeFileSync(path.join(dir, 'catalog.json.tmp.deadbeef'), '{ torn');
    fs.writeFileSync(path.join(dir, 'revisions', kept.id, '1.json.tmp.deadbeef'), '{ torn');
    fs.writeFileSync(path.join(dir, 'revisions', kept.id, '2.json'), '{}');
    expect((await store.read()).assets[kept.id].headRevision).toBe(1);

    await store.deleteAsset({ assetId: gone.id, expectedRevision: 1 });
    expect(filesUnder(dir).sort()).toEqual(['catalog.json', `revisions/${kept.id}/1.json`]);
  });

  it('a failed commit does not stop the next write', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    renameFault = onIndexCommit;
    await expect(store.renameAsset({ assetId: asset.id, expectedName: 'Doc', name: 'Next' })).rejects.toThrow();
    renameFault = null;
    expect((await store.renameAsset({ assetId: asset.id, expectedName: 'Doc', name: 'Next' })).name).toBe('Next');
  });

  it.runIf(process.platform === 'win32')('retries the rename Windows refuses while something holds the target', async () => {
    let failures = 2;
    renameFault = () => (failures-- > 0 ? Object.assign(new Error('busy'), { code: 'EPERM' }) : null);
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc() });
    expect((await store.read()).assets[asset.id]).toBeDefined();
    expect(failures).toBeLessThan(0);
  });

  it.runIf(process.platform === 'win32')('rechecks a new asset commit guard after a retryable index rename failure', async () => {
    let permitted = true;
    renameFault = (_from, to) => {
      if (path.basename(to) !== 'catalog.json') return null;
      permitted = false;
      return Object.assign(new Error('busy'), { code: 'EPERM' });
    };
    await expect(store.createAsset({ kind: 'block', name: 'Revoked before retry', payload: doc() }, async () => {
      if (!permitted) throw new Error('Authorization revoked');
    })).rejects.toThrow('Authorization revoked');
    expect((await store.read()).assets).toEqual({});
    expect(filesUnder(dir).filter((file) => /\.tmp[.-]/.test(file))).toEqual([]);
    renameFault = null;
    expect((await store.createAsset({ kind: 'block', name: 'Allowed later', payload: doc() })).name).toBe('Allowed later');
  });

  it('gives up on a rename that stays refused, and reports it', async () => {
    renameFault = () => Object.assign(new Error('busy'), { code: 'EBUSY' });
    await expect(store.createAsset({ kind: 'block', name: 'Doc', payload: doc() })).rejects.toThrow('busy');
  });

  it('an unreadable catalog fails explicitly and is never replaced', async () => {
    await store.createAsset({ kind: 'block', name: 'Doc', payload: doc() });
    const file = path.join(dir, 'catalog.json');
    for (const content of [
      '{ torn',
      '[]',
      '{"version":2}',
      '{"version":2,"assets":{"../evil":{"id":"../evil","headRevision":1,"revisions":[]}},"compositions":{},"runs":{}}',
      '{"version":2,"assets":{"a":{"id":"b","headRevision":1,"revisions":[]}},"compositions":{},"runs":{}}',
      '{"version":2,"assets":{"a":{"id":"a"}},"compositions":{},"runs":{}}',
      '{"version":2,"assets":{},"compositions":[],"runs":{}}',
      '{"version":2,"assets":{},"compositions":{}}',
    ]) {
      fs.writeFileSync(file, content);
      expect(await code(store.read())).toBe('catalog_corrupt');
      expect(await code(store.createAsset({ kind: 'block', name: 'Doc', payload: doc() }))).toBe('catalog_corrupt');
      expect(fs.readFileSync(file, 'utf8')).toBe(content);
    }
  });

  it('a catalog from another build is not read or overwritten', async () => {
    fs.mkdirSync(dir, { recursive: true });
    for (const version of [1, 4]) {
      const content = JSON.stringify({ version, assets: {}, compositions: {}, runs: {} });
      fs.writeFileSync(path.join(dir, 'catalog.json'), content);
      expect(await code(store.read())).toBe('catalog_version_unsupported');
      expect(await code(store.createAsset({ kind: 'block', name: 'Doc', payload: doc() }))).toBe('catalog_version_unsupported');
      expect(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8')).toBe(content);
    }
  });

  it('a second store instance reads what the first committed', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc('one') });
    expect((await makeStore().read()).assets[asset.id].name).toBe('Doc');
    expect(await makeStore().readRevision(asset.id, 1)).toEqual(doc('one'));
  });
});

describe('redaction end to end', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('a refused secret reaches no file, error or audit row', async () => {
    const payload = { ...mcpOf('leaky'), env: { API_TOKEN: FAKE_GH_TOKEN } };
    const error = await rejection(store.createAsset({ kind: 'mcp', name: 'Leaky', payload }));
    expect(error.code).toBe('invalid_payload');
    expect(JSON.stringify(error.details)).not.toContain(FAKE_GH_TOKEN);
    expect(error.message).not.toContain(FAKE_GH_TOKEN);

    const asset = await store.createAsset({ kind: 'mcp', name: 'Clean', payload: mcpOf('clean') });
    await expect(store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload })).rejects.toThrow();
    for (const file of filesUnder(dir)) expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toContain(FAKE_GH_TOKEN);
    expect(JSON.stringify(await readSettingsAudit(50))).not.toContain(FAKE_GH_TOKEN);
  });

  it('instruction text stays out of the index, the audit, errors and logs', async () => {
    const secretWords = 'distinctive-instruction-words';
    const block = await store.createAsset({ kind: 'block', name: 'Block', payload: doc(secretWords) });
    const edited = doc(`${secretWords} edited`);
    await store.saveRevision({ assetId: block.id, expectedRevision: 1, payload: edited });
    const stale = await rejection(store.saveRevision({ assetId: block.id, expectedRevision: 1, payload: edited }));

    expect(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8')).not.toContain(secretWords);
    await store.deleteAsset({ assetId: block.id, expectedRevision: 2 });
    for (const value of [stale.details, stale.message, await readSettingsAudit(50), vi.mocked(appLog).mock.calls]) {
      expect(JSON.stringify(value)).not.toContain(secretWords);
    }
  });
});

describe('the audit', { timeout: REAL_IO_TIMEOUT_MS }, () => {
  it('records writes by id, kind and surface, and never content', async () => {
    await withSettingsSurface('ui', undefined, async () => {
      const asset = await store.createAsset({ kind: 'block', name: 'Very private name', payload: doc('private words') });
      await store.saveRevision({ assetId: asset.id, expectedRevision: 1, payload: doc('more private words') });
      await store.renameAsset({ assetId: asset.id, expectedName: 'Very private name', name: 'Another private name' });
      await store.deleteAsset({ assetId: asset.id, expectedRevision: 2 });
    });
    const rows = await readSettingsAudit(50);
    expect(rows.map((row) => row.key).sort()).toEqual([
      'assetCatalog.block.created',
      'assetCatalog.block.deleted',
      'assetCatalog.block.name',
      'assetCatalog.block.revision',
    ]);
    expect(rows.every((row) => row.surface === 'ui' && row.outcome === 'ok' && row.changed === true)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('private');
  });

  it('records a refused save with its code', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc() });
    await expect(store.saveRevision({ assetId: asset.id, expectedRevision: 9, payload: doc('x') })).rejects.toThrow();
    const refused = (await readSettingsAudit(50)).filter((row) => row.outcome === 'refused');
    expect(refused).toEqual([expect.objectContaining({ key: 'assetCatalog.revision', targetId: asset.id, code: 'stale_revision' })]);
  });

  it('a read records nothing', async () => {
    const asset = await store.createAsset({ kind: 'block', name: 'Doc', payload: doc() });
    const before = (await readSettingsAudit(50)).length;
    await store.read();
    await store.readRevision(asset.id, 1);
    expect((await readSettingsAudit(50)).length).toBe(before);
  });
});

describe('managed composite storage (#6004)', () => {
  const hash = 'a'.repeat(64);
  const plugin = { schemaVersion: 1 as const, scope: { kind: 'app' as const }, description: 'Review', inventoryFiles: [], bundleSha256: hash,
    provenance: { format: 'clubhouse' as const, importerVersion: 1, sourceKey: 'selected-source', manifestSha256: hash, sourceSnapshotSha256: hash } };
  it('migrates v2 in memory without rewriting any legacy payload or delivery projection', async () => {
    const entry = await store.createAsset({ kind: 'block', name: 'Legacy block', payload: doc() });
    const file = path.join(dir, 'catalog.json');
    const old = JSON.parse(fs.readFileSync(file, 'utf8')); old.version = 2;
    fs.writeFileSync(file, JSON.stringify(old)); const before = fs.readFileSync(file, 'utf8');
    const migrated = await store.read();
    expect(migrated.version).toBe(3);
    expect(migrated.assets[entry.id]).toEqual(entry);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(await store.readRevision(entry.id, 1)).toEqual(doc());
  });
  it('publishes immutable child pins, retains pinned revisions through edits/deletion, and verifies digests', async () => {
    const bundle = await store.createPluginBundle({ name: 'Review', plugin,
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'selected-source' },
      children: [{ key: 'review', kind: 'skill', name: 'Review skill', payload: skillOf('review') }] });
    const payload = await store.readRevision(bundle.id, 1) as import('../../../shared/asset-catalog-types').ManagedPluginPayload;
    const pin = payload.constituents[0];
    expect(pin).toMatchObject({ key: 'review', kind: 'skill', revision: 1 });
    await store.saveRevision({ assetId: pin.assetId, expectedRevision: 1, payload: skillOf('new-review') });
    await store.deleteAsset({ assetId: pin.assetId, expectedRevision: 2 });
    expect(await store.readRevision(pin.assetId, 1)).toEqual(skillOf('review'));
    expect((await store.readRevision(bundle.id, 1) as import('../../../shared/asset-catalog-types').ManagedPluginPayload).constituents).toEqual(payload.constituents);
    await expect(store.createAsset({ kind: 'plugin', name: 'Bad pin', payload: { ...plugin, constituents: [{ ...pin, sha256: 'b'.repeat(64) }] } })).rejects.toMatchObject({ code: 'invalid_payload' });
  });
  it('refuses forged projections that try to place script bodies in metadata', async () => {
    const entry = await store.createAsset({ kind: 'hook', name: 'Hook', payload: { event: 'turn.stop', sourceEvent: 'Stop', sourceContract: 'claude-code', files: [], command: 'echo done' } });
    const file = path.join(dir, 'catalog.json'), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.assets[entry.id].revisions[0].projection.command = 'hidden-script';
    fs.writeFileSync(file, JSON.stringify(raw));
    await expect(store.read()).rejects.toMatchObject({ code: 'catalog_corrupt' });
  });
  it('never publishes partial child entries when final source authorization fails', async () => {
    await expect(store.createPluginBundle({ name: 'Review', plugin,
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'selected-source' },
      children: [{ key: 'review', kind: 'skill', name: 'Review skill', payload: skillOf('review') }],
    }, async () => { throw new Error('source changed'); })).rejects.toThrow('source changed');
    expect((await store.read()).assets).toEqual({});
  });
});
