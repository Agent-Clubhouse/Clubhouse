import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { isPlainSessionId, sessionFolderIn, verifySessionOutputDir } from './session-output-dir';

vi.mock('os', async original => ({ ...await original<typeof import('os')>() }));

describe('session folder names', () => {
  it('allows all token characters through 128 characters inclusive', () => {
    const longest = 'Az0_-'.padEnd(128, '9');
    expect(isPlainSessionId(longest)).toBe(true);
    expect(isPlainSessionId(longest + '9')).toBe(false);
  });

  it.each(['a', 'com0', 'lpt0', 'console', 'con1', 'LPT10', 'icon'])(
    'joins the plain token %s under the state directory', (id) => {
      expect(isPlainSessionId(id)).toBe(true);
      expect(sessionFolderIn('state', id)).toBe(path.join('state', id));
    },
  );

  it.each([null, undefined, '', '.', '..', 'a.b', 'a/b', 'a\\b', 'a b'])(
    'refuses an invalid token %j', (id) => {
      expect(isPlainSessionId(id)).toBe(false);
      expect(sessionFolderIn('state', id)).toBeUndefined();
    },
  );

  it('does not coerce numbers to valid-looking ids', () => {
    // @ts-expect-error A caller can supply a non-string at runtime.
    expect(isPlainSessionId(42)).toBe(false);
  });

  it('excludes Windows device names regardless of case', () => {
    const ports = Array.from({ length: 9 }, (_, i) => [`CoM${i + 1}`, `lpT${i + 1}`]).flat();
    for (const id of ['CON', 'prn', 'AUX', 'nul', ...ports]) {
      expect(isPlainSessionId(id), id).toBe(false);
      expect(sessionFolderIn('state', id), id).toBeUndefined();
    }
  });
});

describe('verifySessionOutputDir', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'session-dir-')));
  });

  afterEach(() => removeTestTempDirSync(root));

  it('requires an absolute path to an existing directory other than the filesystem root', async () => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, '');
    for (const dir of ['.', path.join(root, 'missing'), file, path.parse(root).root]) {
      expect(await verifySessionOutputDir(dir), dir).toBeUndefined();
    }
  });

  it('returns the canonical path when the temp volume is reached through an alias', async () => {
    const volume = path.join(root, 'volume');
    const alias = path.join(root, 'alias');
    const dir = path.join(volume, 'state', 'session');
    fs.mkdirSync(dir, { recursive: true });
    expect(await verifySessionOutputDir(dir)).toBe(fs.realpathSync.native(dir));
    fs.symlinkSync(volume, alias, 'junction');
    expect(await verifySessionOutputDir(path.join(alias, 'state', 'session'))).toBe(fs.realpathSync.native(dir));
  });

  it('rejects a junction in place of the session directory', async () => {
    const link = path.join(root, 'session');
    const target = path.join(root, 'other');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, 'junction');
    expect(await verifySessionOutputDir(link)).toBeUndefined();
  });

  it('excludes home and its ancestors while allowing sessions below home', async () => {
    const home = path.join(root, 'user');
    const session = path.join(home, 'state', 'id');
    fs.mkdirSync(session, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    expect(await verifySessionOutputDir(home)).toBeUndefined();
    expect(await verifySessionOutputDir(root)).toBeUndefined();
    expect(await verifySessionOutputDir(session)).toBe(fs.realpathSync.native(session));
  });

  it('protects the real home when homedir names a junction', async () => {
    const home = path.join(root, 'real-home');
    const alias = path.join(root, 'home-link');
    fs.mkdirSync(home);
    fs.symlinkSync(home, alias, 'junction');
    vi.spyOn(os, 'homedir').mockReturnValue(alias);
    expect(await verifySessionOutputDir(home)).toBeUndefined();
  });

  it('still protects ancestors of a home that does not exist yet', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'missing-home'));
    expect(await verifySessionOutputDir(root)).toBeUndefined();
  });

  it('rejects a renamed parent and a replacement junction that redirects the session to home', async () => {
    const parent = path.join(root, 'state');
    const dir = path.join(parent, 'id');
    const other = path.join(root, 'other');
    const home = path.join(other, 'id');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    fs.renameSync(parent, path.join(root, 'old'));
    expect(await verifySessionOutputDir(dir)).toBeUndefined();
    fs.symlinkSync(other, parent, 'junction');
    expect(await verifySessionOutputDir(dir)).toBeUndefined();
  });
});
