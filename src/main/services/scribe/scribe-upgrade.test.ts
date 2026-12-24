import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ base: '', ready: true, appActions: new Set<string>(), log: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => `${h.base}/userData` } }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../log-service', () => ({ appLog: h.log }));
vi.mock('../actions', () => ({
  OLD_SCRIBE_WAKE: 'scribe-wake:',
  actionsReady: () => h.ready,
  appActionNames: (prefix: string) => [...h.appActions].filter((name) => name.startsWith(prefix)),
  removeAppAction: (name: string) => { h.appActions.delete(name); },
}));

import { endOldScribes } from './scribe-upgrade';

const registry = () => path.join(h.base, 'scribe', 'scribes.json');
const rules = () => path.join(h.base, 'userData', 'scribe-inactivity-waits.json');
const done = () => path.join(h.base, 'scribe', 'first-version-ended.json');

beforeEach(() => {
  h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-upgrade-'));
  h.ready = true;
  h.appActions = new Set(['scribe-wake:s1', 'scribe-wake:s2', 'usage-rollup']);
  h.log.mockClear();
  fs.mkdirSync(path.join(h.base, 'scribe', 'raw'), { recursive: true });
  fs.mkdirSync(path.join(h.base, 'userData'));
});
afterEach(() => { fs.rmSync(h.base, { recursive: true, force: true }); });

describe('ending the Scribes of the first version', () => {
  it('ends them once with one log line, and leaves every old file as it was', async () => {
    fs.writeFileSync(registry(), JSON.stringify({ version: 1, scribes: { s1: { status: 'active' }, s2: { status: 'paused' }, s3: { status: 'expired' }, s4: null } }));
    fs.writeFileSync(rules(), JSON.stringify({ version: 1, rules: [{ id: 'r1' }, { id: 'r2' }], waits: [] }));
    fs.writeFileSync(path.join(h.base, 'scribe', 'raw', 'log.ndjson'), '{}\n');
    const before = [registry(), rules()].map((file) => fs.readFileSync(file, 'utf8'));

    await endOldScribes();
    // Clubhouse's other actions stay.
    expect([...h.appActions]).toEqual(['usage-rollup']);
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledWith('core:scribe', 'info', expect.stringContaining('Their files were kept'), { meta: { scribes: 2, alerts: 2, folder: path.join(h.base, 'scribe') } });
    expect([registry(), rules()].map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before);
    expect(fs.existsSync(path.join(h.base, 'scribe', 'raw', 'log.ndjson'))).toBe(true);

    await endOldScribes();
    expect(h.log).toHaveBeenCalledTimes(1);
  });

  it('writes nothing for someone who never had one', async () => {
    h.appActions.clear();
    fs.rmSync(path.join(h.base, 'scribe'), { recursive: true });
    await endOldScribes();
    expect(fs.existsSync(path.join(h.base, 'scribe'))).toBe(false);
    expect(h.log).not.toHaveBeenCalled();
  });

  it('says nothing when all of them had ended already', async () => {
    fs.writeFileSync(registry(), JSON.stringify({ scribes: { s1: { status: 'stopped' } } }));
    await endOldScribes();
    expect(h.log).not.toHaveBeenCalled();
    expect(fs.existsSync(done())).toBe(true);
  });

  it.each(['not json', '[]', 'null', '{"scribes":7}', '{"rules":"no"}'])('gets past a file it can\'t use: %s', async (text) => {
    fs.writeFileSync(registry(), text);
    fs.writeFileSync(rules(), text);
    await expect(endOldScribes()).resolves.toBeUndefined();
    expect(h.log).not.toHaveBeenCalled();
    expect(h.appActions.has('scribe-wake:s1')).toBe(false);
  });

  it('tries again at the next start when it could not finish', async () => {
    fs.writeFileSync(registry(), JSON.stringify({ scribes: { s1: { status: 'active' } } }));
    fs.mkdirSync(done());
    await endOldScribes();
    expect(h.log).toHaveBeenLastCalledWith('core:scribe', 'warn', expect.stringContaining('Could not finish'), expect.anything());
    fs.rmdirSync(done());
    await endOldScribes();
    expect(fs.existsSync(done())).toBe(true);
  });
});
