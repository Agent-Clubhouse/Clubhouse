import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
vi.mock('fs/promises', { spy: true });
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { readProjectMcpIdsForSettings, readAgentMcpIdsForSettings } from './agent-settings-service';

let root: string;
const file = () => path.join(root, '.clubhouse', 'settings.json');
const write = (value: unknown) => fs.writeFileSync(file(), JSON.stringify(value));
const disk = () => Object.fromEntries(fs.readdirSync(path.dirname(file())).map(name => { const full = path.join(path.dirname(file()), name); return [name, `${fs.statSync(full).mtimeMs}:${fs.readFileSync(full, 'utf8')}`]; }));
beforeEach(() => { vi.clearAllMocks(); root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ids-read-')); fs.mkdirSync(path.dirname(file())); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('passive configured MCP IDs', () => {
  it.each([undefined, {}, { defaultMcps: [] }, { defaultMcps: ['one', 'two'] }])('distinguishes absent defaults from saved empty/nonempty IDs: %j', async raw => {
    if (raw !== undefined) write(raw);
    const before = disk(), result = await readProjectMcpIdsForSettings(root);
    const saved = raw && 'defaultMcps' in raw ? raw.defaultMcps : undefined;
    expect(result).toEqual({ stored: saved ?? null, effective: saved ?? [], source: saved === undefined ? 'default' : 'project', state: 'ok' });
    expect(disk()).toEqual(before);
  });
  it.each([null, 'one', {}, ['ok', { secret: 'CANARY' }], [''], Array(1001).fill('id'), ['x'.repeat(1025)]])('does not echo, clamp or inherit malformed IDs: %j', async value => {
    write({ defaultMcps: value }); const before = disk();
    expect(await readProjectMcpIdsForSettings(root)).toEqual({ stored: null, effective: null, source: 'project', state: 'unavailable' });
    expect(disk()).toEqual(before);
    expect(readAgentMcpIdsForSettings(value, { stored: ['fallback'], effective: ['fallback'], source: 'project', state: 'ok' })).toEqual({ stored: null, effective: null, source: 'agent', state: 'unavailable' });
  });
  it('accepts the canonical list bounds and detaches inherited and own IDs', async () => {
    const ids = Array(1000).fill('x'.repeat(1024)); // Pure validation; no oversized file fixture needed.
    const unknown = { stored: null, effective: null, source: 'uncertain', state: 'uncertain' } as const;
    const own = readAgentMcpIdsForSettings(ids, unknown);
    expect(own.state).toBe('ok'); own.effective![0] = 'changed'; expect(ids[0]).not.toBe('changed');
    const project = { stored: ['p'], effective: ['p'], source: 'project', state: 'ok' } as const;
    const inherited = readAgentMcpIdsForSettings(undefined, { ...project, stored: [...project.stored], effective: [...project.effective] });
    expect(inherited).toEqual({ stored: null, effective: ['p'], source: 'project', state: 'ok' });
    expect(readAgentMcpIdsForSettings([], unknown)).toEqual({ stored: [], effective: [], source: 'agent', state: 'ok' });
  });
  it.each(['corrupt', 'backup-only', 'oversized'])('never recovers or reads backup contents: %s', async kind => {
    fs.writeFileSync(file() + '.bak', JSON.stringify({ defaultMcps: ['BACKUP-CANARY'] }));
    if (kind === 'corrupt') fs.writeFileSync(file(), '{broken');
    if (kind === 'oversized') write({ defaultMcps: ['ok'], secret: 'x'.repeat(256 * 1024) });
    const before = disk(), readFile = vi.spyOn(fsp, 'readFile');
    expect(await readProjectMcpIdsForSettings(root)).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' });
    expect(readFile).not.toHaveBeenCalled(); expect(disk()).toEqual(before);
  });
  it('ignores private siblings and does not enumerate configuration or installed catalogs', async () => {
    write({ defaultMcps: ['configured-but-not-verified'], mcpCatalog: { invalid: 'CANARY' }, mcpConfigs: { token: 'CANARY' }, agentDefaults: { commandPrefix: 'CANARY' } });
    const result = await readProjectMcpIdsForSettings(root);
    expect(result.effective).toEqual(['configured-but-not-verified']); expect(JSON.stringify(result)).not.toContain('CANARY');
  });
  it('detects a replaced primary using the shared stat witness', async () => {
    write({ defaultMcps: ['old'] }); const stat = fsp.stat;
    vi.spyOn(fsp, 'stat').mockImplementationOnce(new Proxy(stat, { async apply(target, receiver, args) {
      fs.renameSync(file(), file() + '.old'); write({ defaultMcps: ['new'] }); return Reflect.apply(target, receiver, args);
    } }));
    expect((await readProjectMcpIdsForSettings(root)).state).toBe('uncertain');
  });
});

it.skipIf(process.platform === 'win32' || !fs.constants.O_NOFOLLOW)('shares the no-follow primary boundary with the source-control projection', async () => {
  const target = file() + '.target'; fs.writeFileSync(target, JSON.stringify({ defaultMcps: ['id'] })); fs.symlinkSync(target, file());
  expect((await readProjectMcpIdsForSettings(root)).state).toBe('uncertain'); expect(fs.lstatSync(file()).isSymbolicLink()).toBe(true);
});
