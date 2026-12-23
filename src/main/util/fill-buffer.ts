import * as fs from 'fs';

/** Read from the start of the file until the buffer is full or the file ends. Returns how many bytes were read. */
export async function fillBuffer(file: Pick<fs.promises.FileHandle, 'read'>, bytes: Buffer): Promise<number> {
  let size = 0;
  while (size < bytes.length) {
    const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
    if (!bytesRead) break;
    size += bytesRead;
  }
  return size;
}

export function fillBufferSync(fd: number, bytes: Buffer): number {
  let size = 0;
  while (size < bytes.length) {
    const read = fs.readSync(fd, bytes, size, bytes.length - size, size);
    if (!read) break;
    size += read;
  }
  return size;
}
