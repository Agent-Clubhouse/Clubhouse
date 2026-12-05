import fs from 'node:fs';

// Node's recursive remover retries EBUSY, EPERM and ENOTEMPTY with bounded
// linear backoff. Each ten-retry sequence adds at most 5.5 seconds of delay.
const options = (): fs.RmOptions => ({ recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/** Remove an owned test temp directory after its writers/handles have stopped. */
export function removeTestTempDir(directory: fs.PathLike): Promise<void> {
  return fs.promises.rm(directory, options());
}

/** Preserve synchronous teardown hooks while applying the same retry budget. */
export function removeTestTempDirSync(directory: fs.PathLike): void {
  fs.rmSync(directory, options());
}
