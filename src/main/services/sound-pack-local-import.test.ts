import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as syncFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
const state = vi.hoisted(() => ({ home: '', open: vi.fn(), message: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => state.home }, dialog: { showOpenDialog: state.open, showMessageBoxSync: state.message } }));
import { getSoundPacksDir, importSoundPack } from './sound-service';
import { resetAllSettingsStoresForTests } from './settings-store';
import { withSoundPackWriter } from './sound-pack-import-storage';
let source: string, target: string;
beforeEach(async () => {
  state.home = await fs.mkdtemp(path.join(os.tmpdir(), 'sound-local-fixture-'));
  source = path.join(state.home, 'picked', 'Human pack'); target = path.join(getSoundPacksDir(), 'Human pack');
  await fs.mkdir(source, { recursive: true }); await fs.writeFile(path.join(source, 'notification.wav'), 'new inert sound');
  await fs.mkdir(target, { recursive: true }); await fs.writeFile(path.join(target, 'notification.wav'), 'reviewed original');
  state.open.mockResolvedValue({ canceled: false, filePaths: [source] }); state.message.mockReturnValue(0);
  resetAllSettingsStoresForTests();
});
afterEach(async () => { resetAllSettingsStoresForTests(); await removeTestTempDir(state.home); });
it('keeps the ordinary native picker cancel and Replace cancel without any library write', async () => {
  state.open.mockResolvedValueOnce({ canceled: true, filePaths: [] });
  expect(await importSoundPack()).toBeNull(); expect(state.message).not.toHaveBeenCalled();
  state.message.mockReturnValueOnce(1);
  expect(await importSoundPack()).toBeNull();
  expect(await fs.readFile(path.join(target, 'notification.wav'), 'utf8')).toBe('reviewed original');
});
it('rechecks the exact pack reviewed before the local Replace dialog, preserving a newer writer', async () => {
  state.message.mockImplementationOnce(() => { syncFs.writeFileSync(path.join(target, 'notification.wav'), 'newer writer'); return 0; });
  await expect(importSoundPack()).rejects.toThrow('sound_pack_target_changed');
  expect(await fs.readFile(path.join(target, 'notification.wav'), 'utf8')).toBe('newer writer');
});
it('does not hold the shared writer lock during the local Replace dialog', async () => {
  let other: Promise<unknown> | undefined;
  state.message.mockImplementationOnce(() => {
    other = withSoundPackWriter(getSoundPacksDir(), async () => {
      expect(await fs.readFile(path.join(target, 'notification.wav'), 'utf8')).toBe('reviewed original');
    });
    return 0;
  });
  expect(await importSoundPack()).toMatchObject({ id: 'Human pack', source: 'user', sounds: { notification: 'notification.wav' } });
  await other;
  expect(await fs.readFile(path.join(target, 'notification.wav'), 'utf8')).toBe('new inert sound');
});
