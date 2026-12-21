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

/** Keep consumer fault injection and in-memory bytes behind file-handle writes. */
export function withAtomicFsPromises<T extends {
  writeFile(file: string, body: string, encoding: string): unknown;
}>(io: T) {
  return {
    ...atomicFsPromises(async (file, body, encoding) => io.writeFile(file, body, encoding)),
    ...io,
  };
}

/** Observe real handle writes so native commit-fence tests can retire authority after staging. */
export function spyOnAtomicFileWrites(io: Pick<typeof import('fs/promises'), 'open'>) {
  const written = vi.fn(async (_file: string, _body: string): Promise<void> => {});
  const open = io.open;
  vi.spyOn(io, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const writeFile = handle.writeFile.bind(handle);
    vi.spyOn(handle, 'writeFile').mockImplementation(async (...params) => {
      await writeFile(...params);
      await written(String(args[0]), String(params[0]));
    });
    return handle;
  });
  return written;
}
