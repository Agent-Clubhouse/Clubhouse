import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { expect, vi } from 'vitest';
import { resetAllSettingsStoresForTests } from '../settings-store';

/** Inspect one atomic settings save and replay its exact bytes through the cold store. */
export function settingsFile<T>(filename: string, getSettings: () => T) {
  const target = path.join(app.getPath('userData'), filename);
  const expectRead = () => expect(fs.readFileSync).toHaveBeenCalledWith(target, 'utf-8');

  function savedBytes(): string {
    const { writeFile, rename } = fs.promises;
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(filename), expect.any(String), 'utf-8');
    const [temporary, body] = vi.mocked(writeFile).mock.calls[0];
    expect(temporary).not.toBe(target);
    expect(path.dirname(String(temporary))).toBe(path.dirname(target));
    expect(rename).toHaveBeenCalledExactlyOnceWith(temporary, target);
    expect(writeFile).toHaveBeenCalledBefore(vi.mocked(rename));
    return String(body);
  }

  return {
    expectRead,
    // Even if the store cannot copy the corrupt file, defaults must remain readable.
    readCorrupt(text: string): T {
      vi.mocked(fs.readFileSync).mockReturnValue(text);
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockImplementation(() => { throw new Error('Cannot read file permissions'); });
      const value = getSettings();
      expect(fs.statSync).toHaveBeenCalledWith(target);
      expect(fs.promises.writeFile).not.toHaveBeenCalled();
      return value;
    },
    written: (): T => JSON.parse(savedBytes()),
    reload(): T {
      const bytes = savedBytes();
      resetAllSettingsStoresForTests();
      vi.mocked(fs.readFileSync).mockClear().mockReturnValue(bytes);
      const value = getSettings();
      expectRead();
      return value;
    },
  };
}
