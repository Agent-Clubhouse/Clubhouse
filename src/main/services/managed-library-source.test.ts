import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { ASSET_CATALOG_VERSION } from '../../shared/asset-catalog-types';
import { HostOperationError } from './annex-host-operations';
import { BUILTIN_BLOCK_IDS, BUILTIN_SKILL_IDS } from './managed-agents/builtins';
import { builtinPart, ManagedError } from './managed-agents/service';
import { readTemplatePrimary } from './managed-template-files';
import {
  actionMismatch, agentsCurrent, agentsFile, checkedHead, checkedLibrary, checkPartName,
  jsonHash, notApplied, partUse, setupRefusal, type AgentsReceipt,
} from './managed-library-source';

// Use the service's actual error class and catalog, with a controllable retirement flag.
vi.mock('./managed-agents/service', async () => {
  const { builtinPart } = await import('./managed-agents/builtin-index');
  const { ManagedError } = await import('./managed-agents/managed-errors');
  return { builtinPart: vi.fn(builtinPart), ManagedError };
});

function refuse(reason: string): never {
  throw new HostOperationError('parts_' + reason);
}

describe('library refusals', () => {
  it('translates only typed refusals with the complete setup prefix', () => {
    expect(() => setupRefusal(refuse, new HostOperationError('managed_setup_not_found'))).toThrow('parts_not_found');
    const unrelated = new HostOperationError('managed_setups_unavailable');
    const lookalike = Object.assign(new Error('unrelated'), { code: 'managed_setup_stale' });
    for (const error of [unrelated, lookalike]) expect(() => setupRefusal(refuse, error)).toThrow(error);
  });

  it('distinguishes stale, invalid and unknown failures without replacing host refusals', () => {
    expect(() => notApplied(refuse, new ManagedError('stale'))).toThrow('parts_stale');
    expect(() => notApplied(refuse, new ManagedError('not_found'))).toThrow('parts_invalid');
    expect(() => notApplied(refuse, new Error('write failed'))).toThrow('parts_not_applied');
    const host = new HostOperationError('host_unavailable');
    expect(() => notApplied(refuse, host)).toThrow(host);
  });
});

describe('catalog reads', () => {
  const assets = { foo: { id: 'foo' } };
  const index = { version: ASSET_CATALOG_VERSION, assets };
  const state = { version: 1, parts: { foo: {} }, templates: { bar: {} } };

  it('uses the SHA-256 hex digest of serialized JSON', () => {
    expect(jsonHash({ id: 'r', revision: 2 })).toBe('35ae8449f41728de105a9eea314608291a92cf693034cdb2f00a54c2e98c2488');
  });

  it('reads current and legacy catalogs with optional state collections', () => {
    expect(checkedLibrary(refuse, index, state)).toEqual({ assets, parts: state.parts, templates: state.templates });
    expect(checkedLibrary(refuse, { version: 2, assets }, null)).toEqual({ assets, parts: {}, templates: {} });
    expect(checkedLibrary(refuse, index, { version: 1 })).toEqual({ assets, parts: {}, templates: {} });
  });

  it.each([
    ['missing catalog', null, state],
    ['unsupported catalog', { version: 1, assets }, null],
    ['asset array', { ...index, assets: [] }, null],
    ['undefined state', index, undefined],
    ['unsupported state', index, { version: 2 }],
    ['parts array', index, { version: 1, parts: [] }],
    ['null templates', index, { version: 1, templates: null }],
  ])('reports %s as unavailable', (_problem, catalog, saved) => {
    expect(() => checkedLibrary(refuse, catalog, saved)).toThrow('parts_unavailable');
  });
});

describe('part revisions', () => {
  const entry = {
    id: 'foo', name: 'First', kind: 'skill', source: { kind: 'builtin' }, headRevision: 2,
    revisions: [{ revision: 1, contentHash: 'old' }, { revision: 2, contentHash: 'current' }],
  };
  const head = (row: unknown) => checkedHead(refuse, { foo: row }, 'foo', 'skill');

  it('selects the exact head even among malformed and older revisions', () => {
    const revisions = [null, { revision: '2' }, ...entry.revisions];
    expect(head({ ...entry, revisions })).toEqual({ name: 'First', revision: 2, builtin: true, contentHash: 'current' });
    expect(head({ ...entry, headRevision: 1, source: { kind: 'local' } }))
      .toEqual({ name: 'First', revision: 1, builtin: false, contentHash: 'old' });
  });

  it.each([
    ['missing', undefined],
    ['wrong id', { ...entry, id: 'bar' }],
    ['wrong kind', { ...entry, kind: 'block' }],
    ['deleted', { ...entry, deletedAt: 'yesterday' }],
    ['zero head', { ...entry, headRevision: 0 }],
    ['unsafe head', { ...entry, headRevision: Number.MAX_SAFE_INTEGER + 1 }],
    ['missing source', { ...entry, source: null }],
    ['non-array revisions', { ...entry, revisions: {} }],
  ])('reports an unavailable target for %s', (_problem, row) => {
    expect(() => head(row)).toThrow('parts_target_unavailable');
  });

  it('refuses both missing and ambiguous head data', () => {
    expect(() => head({ ...entry, revisions: [] })).toThrow('parts_unavailable');
    expect(() => head({ ...entry, revisions: [...entry.revisions, { revision: 2 }] })).toThrow('parts_unavailable');
  });
});

describe('part impact and editing', () => {
  it('does not look up consumers before creation', async () => {
    const consumers = vi.fn();
    expect(await partUse(undefined, 'blocks', {}, consumers)).toEqual({ consumers: [], templates: [] });
    expect(consumers).not.toHaveBeenCalled();
  });

  it('lists built-in templates alongside local consumers of a shared block', async () => {
    const id = BUILTIN_BLOCK_IDS.orchestrator;
    const local = { name: 'Local', setup: { blocks: [id] } };
    const usage = await partUse(id, 'blocks', { local }, async () => []);
    expect(usage.templates).toEqual(expect.arrayContaining(['Orchestrator', 'Local']));
  });

  it('returns public consumer fields and only templates listing the requested skill', async () => {
    const consumers = vi.fn(async () => [{
      agentId: 'a', agentName: 'Robin', projectName: 'Birds', projectPath: '/birds', color: 'red', running: true,
    }]);
    const templates = {
      one: { name: 'First', setup: { skills: ['foo'] } },
      two: { name: 'Second', setup: { skills: ['bar'], blocks: ['foo'] } },
      malformed: { name: 'Third', setup: { skills: 'foo' } },
      empty: {}, missing: null,
    };
    expect(await partUse('foo', 'skills', templates, consumers)).toEqual({
      consumers: [{ name: 'Robin', project: 'Birds', running: true }], templates: ['First'],
    });
    expect(consumers).toHaveBeenCalledWith('foo');
  });

  it('distinguishes creation, editing, forking and returning to a shared part', () => {
    expect(actionMismatch('create', null)).toBe(false);
    expect(actionMismatch('update', null)).toBe(true);
    expect(actionMismatch('create', { builtin: false })).toBe(true);
    expect(actionMismatch('update', { builtin: true })).toBe(true);
    expect(actionMismatch('update', { builtin: false })).toBe(false);
    expect(actionMismatch('fork', { builtin: true })).toBe(false);
    expect(actionMismatch('back_to_shared', { builtin: false, forkedFrom: 'origin' })).toBe(false);
    expect(actionMismatch('back_to_shared', { builtin: false })).toBe(true);
  });

  it('checks valid names against other live parts of the same kind, ignoring case', () => {
    const skill = { id: 'foo', kind: 'skill', name: 'Tools' };
    const check = (assets: Record<string, unknown>, name = 'TOOLS') => checkPartName(refuse, assets, 'skill', name, 'self');
    expect(() => check({}, ' ')).toThrow('parts_invalid');
    expect(() => check({ skill })).toThrow('parts_name_taken');
    expect(() => check({
      self: { ...skill, id: 'self' },
      other: { ...skill, kind: 'block' },
      removed: { ...skill, deletedAt: 'yesterday' },
      badName: { ...skill, name: null },
      missing: null,
    })).not.toThrow();
  });

  it('releases a retired name only for the built-in source', () => {
    const part = builtinPart(BUILTIN_SKILL_IDS.build)!;
    const check = (kind: string) => checkPartName(refuse, {
      [part.id]: { ...part, source: { kind } },
    }, 'skill', part.name, undefined);
    expect(() => check('builtin')).toThrow('parts_name_taken');
    vi.mocked(builtinPart).mockReturnValue({ ...part, retired: true });
    expect(() => check('builtin')).not.toThrow();
    expect(() => check('local')).toThrow('parts_name_taken');
  });
});

describe('agent receipts', () => {
  let project: string;
  let file: string;
  let receipt: AgentsReceipt;
  const expected = [{ id: 'a', name: 'Robin', color: 'red', createdAt: '2026-01-01' }];
  const cached = vi.fn<Parameters<typeof agentsCurrent>[3]>();
  const loaded = { state: 'loaded' as const, current: () => true, sameEntry: () => true, agents: expected };
  const check = () => agentsCurrent(refuse, receipt, project, cached);

  beforeEach(() => {
    project = fs.mkdtempSync(join(tmpdir(), 'managed-library-'));
    fs.mkdirSync(join(project, '.clubhouse'));
    file = join(project, '.clubhouse', 'agents.json');
    fs.writeFileSync(file, JSON.stringify(expected));
    receipt = { expected, file: readTemplatePrimary(file), accepted: false };
    cached.mockReturnValue({ state: 'unloaded', current: () => true });
  });
  afterEach(() => removeTestTempDirSync(project));

  it('adopts a matching replacement at the project agents file only after a save', () => {
    expect(agentsFile(project)).toBe(file);
    fs.writeFileSync(file, JSON.stringify(expected, null, 2));
    expect(check).toThrow('template_source_changed');
    expect(cached).not.toHaveBeenCalled();
    receipt.accepted = true;
    check();
    expect(cached).toHaveBeenCalledWith(project);
    expect(() => receipt.file.current()).not.toThrow();
  });

  it('rejects a changed file even after a save', () => {
    receipt.accepted = true;
    fs.writeFileSync(file, '[]');
    expect(check).toThrow('template_source_changed');
  });

  it('never adopts an identical file in a replaced directory', () => {
    receipt.accepted = true;
    fs.renameSync(join(project, '.clubhouse'), join(project, 'previous'));
    fs.mkdirSync(join(project, '.clubhouse'));
    fs.writeFileSync(file, JSON.stringify(expected));
    expect(check).toThrow('template_source_changed');
    expect(cached).not.toHaveBeenCalled();
  });

  it('refuses oversized and divergent caches', () => {
    cached.mockReturnValueOnce({ state: 'too_large' }).mockReturnValueOnce({ ...loaded, agents: [] });
    expect(check).toThrow('parts_stale');
    expect(check).toThrow('parts_stale');
  });

  it('keeps the original cache identity across matching reads', () => {
    let current = true;
    cached.mockReturnValueOnce({ ...loaded, sameEntry: () => current }).mockReturnValue(loaded);
    check();
    check();
    current = false;
    expect(check).toThrow('parts_stale');
  });

  it('rejects eviction after observing a loaded cache', () => {
    cached.mockReturnValueOnce(loaded);
    check();
    expect(check).toThrow('parts_stale');
  });
});
