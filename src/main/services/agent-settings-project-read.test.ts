import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
vi.mock('fs/promises', { spy: true });
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { readProjectSourceControlForSettings } from './agent-settings-service';

let root: string;
const file = () => path.join(root, '.clubhouse', 'settings.json');
const write = (raw: unknown) => fs.writeFileSync(file(), JSON.stringify(raw));
const disk = () => Object.fromEntries(fs.readdirSync(path.dirname(file())).map(name => { const full = path.join(path.dirname(file()), name); return [name, `${fs.statSync(full).mtimeMs}:${fs.readFileSync(full, 'utf8')}`]; }));
beforeEach(() => { vi.clearAllMocks(); root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-sc-read-')); fs.mkdirSync(path.join(root, '.clubhouse')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('bounded passive project source-control projection', () => {
  it.each([undefined, {}, { agentDefaults: {} }, { agentDefaults: { sourceControlProvider: 'github' } }, { agentDefaults: { sourceControlProvider: 'azure-devops' } }])('distinguishes absent project choice from each valid configured choice: %j', async raw => {
    if (raw !== undefined) write(raw);
    const before = disk(); const result = await readProjectSourceControlForSettings(root);
    const value = raw?.agentDefaults && 'sourceControlProvider' in raw.agentDefaults ? raw.agentDefaults.sourceControlProvider : null;
    expect(result).toEqual({ stored: value, effective: value, source: value === null ? 'default' : 'project', state: 'ok' });
    expect(disk()).toEqual(before);
  });
  it.each([null, [], { agentDefaults: null }, { agentDefaults: [] }, { agentDefaults: { sourceControlProvider: 'invalid' } }, { agentDefaults: { sourceControlProvider: { token: 'CANARY' } } }])('does not promote invalid selected values to defaults or echo them: %j', async raw => {
    write(raw); const before = disk(), result = await readProjectSourceControlForSettings(root);
    expect(result.effective).toBeNull(); expect(result.stored).toBeNull(); expect(result.state).not.toBe('ok');
    expect(JSON.stringify(result)).not.toContain('CANARY'); expect(disk()).toEqual(before);
  });
  it.each(['corrupt-primary', 'backup-only', 'oversized'])('does not recover/read backups or create files: %s', async kind => {
    fs.writeFileSync(file() + '.bak', JSON.stringify({ agentDefaults: { sourceControlProvider: 'azure-devops' }, secret: 'BACKUP-CANARY' }));
    if (kind === 'corrupt-primary') fs.writeFileSync(file(), '{broken');
    if (kind === 'oversized') write({ agentDefaults: { sourceControlProvider: 'github' }, other: 'x'.repeat(256 * 1024) });
    const before = disk(), readFile = vi.spyOn(fsp, 'readFile');
    expect(await readProjectSourceControlForSettings(root)).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' });
    expect(readFile).not.toHaveBeenCalled(); expect(disk()).toEqual(before);
  });
  it('validates only the selected field and never exports private sibling settings', async () => {
    write({ arbitrary: { token: 'CANARY' }, agentDefaults: { sourceControlProvider: 'github', instructions: { invalidPrivateShape: 'CANARY' }, commandPrefix: 'CANARY' } });
    const result = await readProjectSourceControlForSettings(root);
    expect(result).toEqual({ stored: 'github', effective: 'github', source: 'project', state: 'ok' });
    expect(JSON.stringify(result)).not.toContain('CANARY');
  });
  it('marks replaced primary evidence uncertain', async () => {
    write({ agentDefaults: { sourceControlProvider: 'github' } });
    const stat = fsp.stat;
    vi.spyOn(fsp, 'stat').mockImplementationOnce(new Proxy(stat, { async apply(target, receiver, args) {
      fs.renameSync(file(), file() + '.old'); write({ agentDefaults: { sourceControlProvider: 'azure-devops' } });
      return Reflect.apply(target, receiver, args);
    } }));
    expect((await readProjectSourceControlForSettings(root)).state).toBe('uncertain');
  });
});

it.skipIf(process.platform === 'win32' || !fs.constants.O_NOFOLLOW)('refuses a symlink primary where O_NOFOLLOW is supported, without reading the target', async () => {
  const target = file() + '.target';
  fs.writeFileSync(target, JSON.stringify({ agentDefaults: { sourceControlProvider: 'github' } }));
  fs.symlinkSync(target, file());
  const before = fs.readFileSync(target, 'utf8');
  expect(await readProjectSourceControlForSettings(root)).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' });
  expect(fs.lstatSync(file()).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(target, 'utf8')).toBe(before);
});

it('keeps source-control classification independent of malformed MCP siblings after sharing the bounded reader', async () => {
  write({ defaultMcps: { secret: 'CANARY' }, agentDefaults: { sourceControlProvider: 'azure-devops' } });
  expect(await readProjectSourceControlForSettings(root)).toEqual({ stored: 'azure-devops', effective: 'azure-devops', source: 'project', state: 'ok' });
});
