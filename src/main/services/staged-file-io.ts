import type { Stats } from 'fs';
export type StagedStat = Stats & { nativeIdentity?: string; nativeWitness?: string };
export interface StagedHandle {
  stat(): Promise<StagedStat>; close(): Promise<void>; chmod(mode: number): Promise<void>; sync(): Promise<void>;
  writeFile(value: string): Promise<void>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  write(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>;
}
/** Only the operations used by the existing staged-save journal and upload state machine. */
export interface StagedAsyncFiles {
  open(name: string, flags: number | 'r', mode?: number): Promise<StagedHandle>;
  lstat(name: string): Promise<StagedStat>; stat(name: string): Promise<StagedStat>;
  mkdir(name: string, options: { recursive?: boolean; mode: number }): Promise<unknown>;
  access(name: string, mode: number): Promise<void>; readdir(name: string): Promise<string[]>;
  readFile(name: string, encoding: 'utf8'): Promise<string>;
  rename(from: string, to: string): Promise<void>; unlink(name: string): Promise<void>; rmdir(name: string): Promise<void>;
}
export interface StagedSyncFiles {
  openSync(name: string, flags: number): number; closeSync(fd: number): void; fstatSync(fd: number): StagedStat;
  lstatSync(name: string): StagedStat; renameSync(from: string, to: string): void;
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
}

/** Closes every owned descriptor, last opened first, then rethrows the first failure. */
export function closeOpened<T>(opened: T[], close: (entry: T) => void): void {
  let failure: unknown;
  for (const entry of opened.splice(0).reverse()) {
    try { close(entry); } catch (error) {
      // telemetry-exempt: rethrow the first failure after attempting every owned descriptor.
      failure ??= error;
    }
  }
  if (failure) throw failure;
}
