import { afterEach, expect, it, vi } from 'vitest';
import type { FileHandle } from 'fs/promises';
import { spyOnAtomicFileWrites, withAtomicFsPromises } from './atomic-fs-mock';

afterEach(() => { vi.restoreAllMocks(); });

it.each([false, true])('observes an already-mocked handle exactly once with mocked open: %s', async mockedOpen => {
  const events: string[] = [];
  const handle = {
    writeFile: vi.fn(async (body: string) => { events.push(`write:${body}`); }),
  };
  const open = vi.fn(async (..._args: Parameters<typeof import('fs/promises').open>) => handle as unknown as FileHandle);
  const io = { open: mockedOpen ? open : open.getMockImplementation()! };
  const written = spyOnAtomicFileWrites(io).mockImplementation(async (file, body) => { events.push(`observed:${file}:${body}`); });
  const candidate = await io.open('candidate', 'wx', 0o600);
  await candidate.writeFile('body', 'utf-8');
  expect(events).toEqual(['write:body', 'observed:candidate:body']);
  expect(written).toHaveBeenCalledExactlyOnceWith('candidate', 'body');
  expect(handle.writeFile).toHaveBeenCalledTimes(1);
  if (mockedOpen) expect(open).toHaveBeenCalledTimes(1);
});

it('observes in-memory staging without recursively invoking the open or write mock', async () => {
  const writeFile = vi.fn(async (_file: string, _body: string, _encoding: string) => {});
  const io = withAtomicFsPromises({ writeFile });
  const written = spyOnAtomicFileWrites(io as unknown as Pick<typeof import('fs/promises'), 'open'>);
  const handle = await io.open('candidate');
  await handle.writeFile('body', 'utf-8');
  expect(io.open).toHaveBeenCalledTimes(1);
  expect(writeFile).toHaveBeenCalledExactlyOnceWith('candidate', 'body', 'utf-8');
  expect(written).toHaveBeenCalledExactlyOnceWith('candidate', 'body');
});
