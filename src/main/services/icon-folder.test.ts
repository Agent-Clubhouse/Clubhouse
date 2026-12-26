import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { getBaseDirPath } from './base-dir';
import { iconFolder } from './icon-folder';
import { assertRemoteManagementAuthority } from './remote-management-authority';

vi.mock('./base-dir', () => ({ getBaseDirPath: vi.fn() }));
vi.mock('./remote-management-authority', () => ({ assertRemoteManagementAuthority: vi.fn() }));

let root: string;
const bytes = new Uint8Array([0, 255, 128, 65]);

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icons-')));
  vi.mocked(getBaseDirPath).mockReturnValue(root);
});

afterEach(() => removeTestTempDirSync(root));

describe('iconFolder.dir', () => {
  it.each(['agent-icons', 'project-icons'] as const)('creates and reuses %s under the base directory', async (name) => {
    const icons = iconFolder(name);
    const folder = path.join(root, name);
    expect(await icons.dir()).toBe(folder);
    expect(fs.statSync(folder).isDirectory()).toBe(true);
    expect(await icons.dir()).toBe(folder);
  });

  it('checks authority before creating the directory', async () => {
    const revoked = new Error('revoked');
    vi.mocked(assertRemoteManagementAuthority).mockImplementationOnce(() => { throw revoked; });
    await expect(iconFolder('agent-icons').dir()).rejects.toBe(revoked);
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

describe('iconFolder.filePath', () => {
  it('resolves names and normalized descendants of the selected folder', async () => {
    const icons = iconFolder('agent-icons');
    const folder = path.join(root, 'agent-icons');
    expect(await icons.filePath('pic.png')).toBe(path.join(folder, 'pic.png'));
    expect(await icons.filePath('sub/../other/pic.png')).toBe(path.join(folder, 'other', 'pic.png'));
  });

  it.each(['', '.', '..', '../escape.png', '../agent-icons-other/x.png'])('rejects %j as a file name', async (name) => {
    expect(await iconFolder('agent-icons').filePath(name)).toBeNull();
  });

  it('rejects absolute paths outside the folder', async () => {
    expect(await iconFolder('project-icons').filePath(path.join(root, 'outside.png'))).toBeNull();
  });
});

describe('iconFolder.read', () => {
  it('returns null for missing files and existing files outside the folder', async () => {
    const icons = iconFolder('agent-icons');
    const outside = path.join(root, 'escape.png');
    fs.writeFileSync(outside, bytes);
    expect(await icons.read('../escape.png')).toBeNull();
    expect(await icons.read(outside)).toBeNull();
    expect(await icons.read('missing.png')).toBeNull();
  });

  it.each([
    ['pic.jpg', 'image/jpeg'],
    ['pic.JPEG', 'image/jpeg'],
    ['pic.gif', 'image/gif'],
    ['pic.webp', 'image/webp'],
    ['pic.svg', 'image/svg+xml'],
    ['pic.ico', 'image/x-icon'],
    ['pic.png', 'image/png'],
    ['pic.unknown', 'image/png'],
    ['pic', 'image/png'],
  ])('reads %s as an exact %s data URL', async (name, mime) => {
    const icons = iconFolder('project-icons');
    fs.writeFileSync(path.join(await icons.dir(), name), bytes);
    expect(await icons.read(name)).toBe('data:' + mime + ';base64,AP+AQQ==');
  });
});

describe('iconFolder.write', () => {
  it('stages distinct uploads with the owner, SHA-256 prefix, UUID and extension', async () => {
    const icons = iconFolder('agent-icons');
    const first = await icons.write('a1', bytes, 'webp');
    const second = await icons.write('a1', bytes, 'webp');
    expect(first).not.toBe(second);
    for (const name of [first, second]) {
      expect(name).toMatch(/^a1\.3507b01e6442\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.webp$/);
      expect(fs.readFileSync(path.join(root, 'agent-icons', name))).toEqual(Buffer.from(bytes));
    }
  });

  it('rechecks authority after creating the folder and before writing bytes', async () => {
    const revoked = new Error('revoked');
    vi.mocked(assertRemoteManagementAuthority)
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => { throw revoked; });
    await expect(iconFolder('project-icons').write('p1', bytes, 'png')).rejects.toBe(revoked);
    expect(fs.readdirSync(path.join(root, 'project-icons'))).toEqual([]);
  });

  it('refuses a collision without overwriting the original bytes', async () => {
    const icons = iconFolder('agent-icons');
    const existing = path.join(await icons.dir(), 'occupied.png');
    fs.writeFileSync(existing, 'original');
    // Let path.join normalize away the random component inside this same temp folder.
    const extension = ['png', '..', 'occupied.png'].join(path.sep);
    await expect(icons.write('a1', bytes, extension)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(existing, 'utf8')).toBe('original');
  });
});
