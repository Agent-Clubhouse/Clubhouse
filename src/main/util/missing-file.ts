/** What a read gives, or `missing` when the file or folder isn't there. Any other failure is thrown. */
export async function orIfMissing<T>(read: Promise<T>, missing: T): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return missing;
    throw err;
  }
}

/**
 * Only these mean "there is no file here". Anything else (EACCES, EIO, EBUSY,
 * EMFILE, a transiently unmounted/locked directory…) means the file may well
 * exist but could not be read right now — reporting that as "missing" lets a
 * caller hydrate an empty state and autosave it over the real data.
 */
export function isMissingFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
