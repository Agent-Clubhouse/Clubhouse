import { vi } from 'vitest';

/** Extend small settings-consumer fs mocks to support temp-file writes. */
export function atomicFsPromises(writeFile: (file: string, body: string, encoding: string) => Promise<unknown>) {
  return {
    open: vi.fn(async (file: string) => ({
      writeFile: (body: string, encoding: string) => writeFile(file, body, encoding),
      sync: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    })),
    stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
    chmod: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    rm: vi.fn(async () => {}),
  };
}

/** Missing settings file by default, with each atomic write visible to the suite. */
export function settingsFs() {
  const writeFile = vi.fn(async () => {});
  return {
    existsSync: vi.fn(() => false),
    readdirSync: vi.fn((): string[] => []),
    statSync: vi.fn(),
    readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
    promises: { ...atomicFsPromises(writeFile), writeFile },
  };
}

/** Keep consumer fault injection and in-memory bytes behind file-handle writes. */
export function withAtomicFsPromises<T extends {
  writeFile(file: string, body: string, encoding: string): unknown;
}>(io: T) {
  return {
    ...atomicFsPromises(async (file, body, encoding) => io.writeFile(file, body, encoding)),
    ...io,
  };
}

/** Observe handle writes so commit-fence tests can retire authority after staging. */
export function spyOnAtomicFileWrites(io: Pick<typeof import('fs/promises'), 'open'>) {
  const written = vi.fn(async (_file: string, _body: string): Promise<void> => {});
  // spyOn reuses an existing vi.fn. Capture its implementation, not the
  // mutable mock itself, before installing a wrapper that calls through.
  const open = vi.isMockFunction(io.open) ? vi.mocked(io.open).getMockImplementation() : io.open;
  if (!open) throw new Error('Atomic write observer requires an open implementation');
  vi.spyOn(io, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const delegate = vi.isMockFunction(handle.writeFile) ? vi.mocked(handle.writeFile).getMockImplementation() : handle.writeFile;
    if (!delegate) throw new Error('Atomic write observer requires a writeFile implementation');
    const writeFile = delegate.bind(handle);
    vi.spyOn(handle, 'writeFile').mockImplementation(async (...params) => {
      await writeFile(...params);
      await written(String(args[0]), String(params[0]));
    });
    return handle;
  });
  return written;
}
