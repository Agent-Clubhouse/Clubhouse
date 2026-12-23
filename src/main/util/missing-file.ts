/** What a read gives, or `missing` when the file or folder isn't there. Any other failure is thrown. */
export async function orIfMissing<T>(read: Promise<T>, missing: T): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return missing;
    throw err;
  }
}
