import * as fs from 'fs';
import * as path from 'path';
import { expect, vi } from 'vitest';

/** Hold the first native rename after its final check while the other write finishes staging. */
export async function holdSettingsPublication<First, Second>(
  directory: string,
  firstFile: string,
  secondFile: string,
  startFirst: () => Promise<First>,
  startSecond: () => Promise<Second>,
) {
  // A private staging file needs no chmod between close and the publication attempt.
  for (const file of [firstFile, secondFile]) fs.chmodSync(path.join(directory, file), 0o600);
  let release!: () => void;
  let entered!: () => void;
  let staged!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const firstSubmitted = new Promise<void>((resolve) => { entered = resolve; });
  const secondStaged = new Promise<void>((resolve) => { staged = resolve; });
  const rename = fs.promises.rename.bind(fs.promises);
  const open = fs.promises.open.bind(fs.promises);
  const submitted: string[] = [];
  const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    const file = path.basename(String(to));
    submitted.push(file);
    if (file === firstFile) {
      entered();
      await hold;
    }
    return rename(from, to);
  });
  const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (path.basename(String(args[0])).startsWith(`.${secondFile}.tmp-`)) {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementationOnce(async () => { await close(); staged(); });
    }
    return handle;
  });
  try {
    const first = startFirst();
    await Promise.race([firstSubmitted, first]);
    const second = startSecond();
    const results = Promise.allSettled([first, second] as const);
    const reachedStaging = await Promise.race([secondStaged.then(() => true), second.then(() => false, () => false)]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const submittedWhileHeld = [...submitted];
    release();
    const settled = await results;
    expect(reachedStaging).toBe(true);
    expect(submittedWhileHeld).toEqual([firstFile]);
    return settled;
  } finally {
    release();
    renameSpy.mockRestore();
    openSpy.mockRestore();
  }
}
