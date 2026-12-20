import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: (key: string) => { if (key !== 'home') throw new Error('unexpected root'); return fixture.home; } } }));
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync) }; });
vi.mock('./managed-agents', () => { throw new Error('A metadata read must never initialize the managed service'); });
vi.mock('./managed-agents/builtins', () => { throw new Error('A metadata read must never import builtin payloads'); });
vi.mock('./asset-catalog/store', () => { throw new Error('A metadata read must never initialize the catalog store'); });
import { PREPARE_HANDOFF_SKILL_ID } from '../../shared/managed-agents-types';
import { captureManagedLibraryMetadata } from './remote-managed-library-source';
import { MANAGED_LIBRARY_LIMITS as LIMIT, isManagedLibraryPage } from '../../shared/remote-managed-library';
const base = () => path.join(fixture.home, '.clubhouse-dev');
const catalogFile = () => path.join(base(), 'asset-catalog', 'catalog.json');
const stateFile = () => path.join(base(), 'managed-agents', 'state.json');
const entry = (id: string, kind = 'block') => ({ id, kind, name: id, source: { kind: 'user', privatePath: '/PRIVATE_SOURCE' }, headRevision: 2,
  revisions: [{ revision: 2, contentHash: '1'.repeat(64), projection: { kind, env: { TOKEN: 'PRIVATE_ENV' } }, file: '/PRIVATE_PAYLOAD' }] });
function write(catalog: unknown = { version: 2, assets: { first: entry('first'), tool: entry('tool', 'mcp') } }, state: unknown = { version: 1, parts: { first: { description: 'Recorded description' } }, templates: { custom: { id: 'custom', name: 'Custom', description: 'Custom description', builtin: false, settings: { token: 'PRIVATE_SETTINGS' }, setup: { blocks: ['PRIVATE_SETUP'] } } } }) {
  fs.mkdirSync(path.dirname(catalogFile()), { recursive: true }); fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
  fs.writeFileSync(catalogFile(), JSON.stringify(catalog)); fs.writeFileSync(stateFile(), JSON.stringify(state));
}
let home: string, originalRead: typeof fs.readSync;
beforeEach(async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs'); originalRead = actual.readSync;
  vi.mocked(fs.openSync).mockReset().mockImplementation(actual.openSync); vi.mocked(fs.readSync).mockReset().mockImplementation(actual.readSync);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-library-meta-')); fixture.home = home;
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });
describe('passive fixed-source managed-library metadata', () => {
  it('reads only the two metadata primaries, returning no payloads, paths, settings or usage counts', () => {
    write(); const before = [fs.readFileSync(catalogFile()), fs.readFileSync(stateFile())], source = captureManagedLibraryMetadata();
    const blocks = source.page({ kind: 'block' }), mcps = source.page({ kind: 'mcp' }), templates = source.page({ kind: 'template' });
    expect(blocks).toMatchObject({ state: 'recorded', total: 1, payloadsVerified: false, rows: [{ id: 'first', revision: 2, description: 'Recorded description' }] });
    expect(mcps).toMatchObject({ state: 'recorded', rows: [{ id: 'tool', description: null }] });
    expect(templates.state).toBe('recorded');
    if (templates.state !== 'recorded') throw new Error('template fixture unavailable');
    expect(templates.rows).toContainEqual(expect.objectContaining({ id: 'custom', revision: null, source: 'primary' }));
    expect(templates.rows.some(r => r.builtin && r.revision === null)).toBe(true);
    expect([blocks, mcps, templates].every(isManagedLibraryPage)).toBe(true); expect(source.current()).toBe(true);
    expect(JSON.stringify([blocks, mcps, templates])).not.toMatch(/PRIVATE_|usedBy|projectPath|payloadPath|settings|setup/);
    expect(vi.mocked(fs.openSync).mock.calls.every(([p]) => [catalogFile(), stateFile()].includes(String(p)))).toBe(true);
    expect([fs.readFileSync(catalogFile()), fs.readFileSync(stateFile())]).toEqual(before);
    expect(fs.readdirSync(base()).sort()).toEqual(['asset-catalog', 'managed-agents']);
  });
  it('distinguishes absent installed parts from a recorded empty catalog without initializing anything', () => {
    const absent = captureManagedLibraryMetadata(); expect(absent.page({ kind: 'block' })).toEqual({ version: 1, state: 'unavailable', reason: 'missing' });
    expect(absent.page({ kind: 'template' })).toMatchObject({ state: 'recorded' }); expect(fs.readdirSync(home)).toEqual([]);
    write({ version: 2, assets: {} }, { version: 1, parts: {}, templates: {} });
    expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toMatchObject({ state: 'recorded', total: 0, rows: [] });
  });
  it('pages the exact metadata selection and retires all kinds on either primary drift', () => {
    const assets = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`part-${String(i).padStart(2, '0')}`, entry(`part-${String(i).padStart(2, '0')}`)]));
    write({ version: 2, assets }); const source = captureManagedLibraryMetadata(), first = source.page({ kind: 'block' });
    if (first.state !== 'recorded') throw new Error('page fixture unavailable');
    expect(first.rows).toHaveLength(25); expect(first.next).toBe(25);
    expect(source.page({ kind: 'block', offset: 25, selection: first.selection })).toMatchObject({ state: 'recorded', total: 30, next: null, rows: expect.any(Array) });
    expect(source.page({ kind: 'block', offset: 25, selection: 'a'.repeat(64) })).toMatchObject({ state: 'unavailable', reason: 'changed' });
    expect(source.page({ kind: 'mcp', path: '/PRIVATE' })).toMatchObject({ state: 'unavailable', reason: 'invalid' });
    fs.writeFileSync(stateFile(), JSON.stringify({ version: 1, parts: {}, templates: {} }));
    expect(source.current()).toBe(false); expect(source.page({ kind: 'block' })).toMatchObject({ state: 'unavailable', reason: 'changed' });
    expect(source.page({ kind: 'template' })).toMatchObject({ state: 'unavailable', reason: 'changed' });
  });
  it.each(['catalog', 'state', 'replacement', 'root'])('retires permanently after %s drift, including changes away and back', kind => {
    write(); const source = captureManagedLibraryMetadata(); expect(source.current()).toBe(true);
    const file = kind === 'state' ? stateFile() : catalogFile(), bytes = fs.readFileSync(file);
    if (kind === 'root') fixture.home = `${home}-other`;
    else if (kind === 'replacement') { fs.writeFileSync(`${file}.new`, bytes); fs.renameSync(`${file}.new`, file); }
    else fs.writeFileSync(file, '{}');
    expect(source.current()).toBe(false); fixture.home = home; fs.writeFileSync(file, bytes); expect(source.current()).toBe(false);
  });
  it.each([
    [{ version: 4, assets: {} }, { version: 1 }, 'unsupported'],
    [{ version: 2 }, { version: 1 }, 'invalid'],
    [{ version: 2, assets: { broken: { kind: 'block' } } }, { version: 1 }, 'invalid'],
    [{ version: 2, assets: {} }, { version: 2 }, 'unsupported'], // Plugin-bearing state v2 is intentionally outside this legacy remote DTO.
    [{ version: 3, assets: {} }, { version: 3 }, 'unsupported'],
    [{ version: 2, assets: {} }, { version: 1, templates: [] }, 'invalid'],
  ])('never normalizes malformed or newer metadata to an empty library (%#)', (catalog, state, reason) => {
    write(catalog, state); expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toEqual({ version: 1, state: 'unavailable', reason });
  });
  it('filters deleted parts and never reads their revision files', () => {
    write({ version: 2, assets: { first: { ...entry('first'), deletedAt: 'deleted' }, second: entry('second') } });
    expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toMatchObject({ state: 'recorded', total: 1, rows: [{ id: 'second' }] });
  });
  it('matches the local hidden permission-derived skill filter without inferring applicability', () => {
    write({ version: 2, assets: { [PREPARE_HANDOFF_SKILL_ID]: { ...entry(PREPARE_HANDOFF_SKILL_ID, 'skill'), source: { kind: 'builtin' } } } });
    expect(captureManagedLibraryMetadata().page({ kind: 'skill' })).toMatchObject({ state: 'recorded', total: 0, rows: [], payloadsVerified: false });
  });
  it('refuses a library beyond its item bound without inventing a partial total', () => {
    write({ version: 2, assets: Object.fromEntries(Array.from({ length: LIMIT.items + 1 }, (_, i) => [`part-${i}`, {}])) });
    expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toEqual({ version: 1, state: 'unavailable', reason: 'limit' });
  });
  it('refuses an oversized complete UTF-8 page rather than truncating recorded descriptions', () => {
    const assets = Object.fromEntries(Array.from({ length: LIMIT.pageSize }, (_, i) => [`part-${i}`, { ...entry(`part-${i}`), name: '界'.repeat(LIMIT.nameChars) }]));
    const parts = Object.fromEntries(Object.keys(assets).map(id => [id, { description: '界'.repeat(LIMIT.descriptionChars) }]));
    write({ version: 2, assets }, { version: 1, parts, templates: {} });
    expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toEqual({ version: 1, state: 'unavailable', reason: 'limit' });
  });
  it('bounds primary bytes before reading and reports oversized metadata without repair', () => {
    write(); fs.writeFileSync(catalogFile(), 'x'.repeat(LIMIT.catalogBytes + 1)); vi.mocked(fs.readSync).mockClear();
    expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toMatchObject({ state: 'unavailable', reason: 'limit' });
    expect(fs.readSync).not.toHaveBeenCalled(); expect(fs.statSync(catalogFile()).size).toBe(LIMIT.catalogBytes + 1);
  });
  it('refuses denied access and mid-descriptor edits with bounded errors', () => {
    write(); vi.mocked(fs.openSync).mockImplementationOnce(() => { throw new Error('PRIVATE_EACCES'); });
    expect(captureManagedLibraryMetadata().page({ kind: 'template' })).toEqual({ version: 1, state: 'unavailable', reason: 'unreadable' });
    let changed = false;
    vi.mocked(fs.readSync).mockImplementation((...args: Parameters<typeof fs.readSync>) => {
      const count = originalRead(...args); if (!changed) { changed = true; fs.writeFileSync(catalogFile(), '{}'); } return count;
    });
    expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toMatchObject({ state: 'unavailable', reason: 'changed' });
  });
  it.skipIf(process.platform === 'win32')('rejects symlinked primaries instead of following an unrelated file', () => {
    write(); const elsewhere = path.join(home, 'elsewhere'); fs.writeFileSync(elsewhere, fs.readFileSync(catalogFile())); fs.unlinkSync(catalogFile()); fs.symlinkSync(elsewhere, catalogFile());
    expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toMatchObject({ state: 'unavailable', reason: 'unreadable' });
  });
});

it('accepts catalog v3 legacy-only metadata while retaining state v1 as the remote release boundary', () => {
  write({ version: 3, assets: {} }, { version: 1, parts: {}, templates: {} });
  expect(captureManagedLibraryMetadata().page({ kind: 'block' })).toMatchObject({ state: 'recorded', total: 0, rows: [] });
});
