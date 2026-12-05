/**
 * Host side of `GET /api/v1/mobile/agents/:id/run-transcript` (#4668): a
 * headless run's transcript, read with the same headless-manager readers the
 * host's own run views use. The route (annex-server) admits a pinned client
 * for a run the host knows; this module validates the query, reads, and
 * applies the response cap.
 *
 *   ?op=full                      the whole transcript text, as readTranscript
 *   ?op=info                      {totalEvents, fileSizeBytes}
 *   ?op=page&offset=N&limit=M     {events, totalEvents}
 *   ?op=from&cursor=N             {events, cursor, skipped, more, reset}
 *
 * A run with no record answers `{version:1, op, result:null}`, as the local
 * readers answer null.
 */
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import * as headless from './headless-manager';
import type { TranscriptOpener } from './transcript-cursor';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { RUN_TRANSCRIPT_LIMITS, isRunTranscriptAgentId, type RunTranscriptOp } from '../../shared/remote-run-transcript';

export class RunTranscriptQueryError extends Error {}
export class RunTranscriptTooLargeError extends Error {}
/** The run's record isn't a plain file in the run records folder (a link, a folder, a device...): never read. */
export class RunTranscriptRefusedError extends Error {}

export interface RunTranscriptReaders {
  readTranscript(agentId: string): Promise<string | null>;
  getTranscriptInfo(agentId: string): Promise<unknown>;
  readTranscriptPage(agentId: string, offset: number, limit: number): Promise<unknown>;
  readTranscriptFrom(agentId: string, cursor: number): Promise<unknown>;
}

const RECORD_NAME = /^[A-Za-z0-9_-]{1,128}\.jsonl$/;
const NOT_FOUND = new Set(['ENOENT', 'ENOTDIR']);

/**
 * Opens a run record only as `<canonical run records folder>/<run id>.jsonl`,
 * a regular file with one link, reached without following a link: the name is checked, the
 * path is not a link (lstat), the open refuses one (O_NOFOLLOW where the OS
 * has it), and the open descriptor must be a regular file with the same
 * identity as the checked path. The reads then use that descriptor only.
 * A missing record throws as an ordinary open does (no record); anything
 * else calls `refused` and throws.
 */
export function guardedRunRecordOpener(logsDir: string, refused: () => void): TranscriptOpener {
  return async (filePath) => {
    const refuse = (): never => { refused(); throw new RunTranscriptRefusedError('Run record refused'); };
    const name = path.basename(filePath);
    if (!RECORD_NAME.test(name) || path.resolve(path.dirname(filePath)) !== path.resolve(logsDir)) refuse();
    const root = await fsPromises.realpath(logsDir);
    const target = path.join(root, name);
    let checked: fs.BigIntStats;
    try { checked = await fsPromises.lstat(target, { bigint: true }); } catch (error) {
      if (NOT_FOUND.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      return refuse();
    }
    if (!checked.isFile()) refuse();
    let fh: fsPromises.FileHandle;
    try {
      fh = await fsPromises.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) {
      if (NOT_FOUND.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      return refuse();
    }
    try {
      const opened = await fh.stat({ bigint: true });
      // One link only: a hard link would bring a file from elsewhere into the folder.
      if (!opened.isFile() || opened.nlink !== 1n || !sameExactFileIdentity(checked, opened) || await fsPromises.realpath(logsDir) !== root) refuse();
      return fh;
    } catch (error) {
      await fh.close().catch(() => {}); // telemetry-exempt: closing a refused read-only descriptor
      throw error;
    }
  };
}

/** The host's run readers, each disk read through the guarded opener. */
function guardedReaders(refused: () => void): RunTranscriptReaders {
  const open = guardedRunRecordOpener(headless.headlessLogsDir(), refused);
  return {
    readTranscript: (id) => headless.readTranscript(id, open),
    getTranscriptInfo: (id) => headless.getTranscriptInfo(id, open),
    readTranscriptPage: (id, offset, limit) => headless.readTranscriptPage(id, offset, limit, open),
    readTranscriptFrom: (id, cursor) => headless.readTranscriptFrom(id, cursor, open),
  };
}

function position(query: URLSearchParams, name: string, min: number, max: number): number {
  const values = query.getAll(name);
  if (values.length !== 1 || !/^\d{1,16}$/.test(values[0])) throw new RunTranscriptQueryError(`Invalid ${name}`);
  const value = Number(values[0]);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RunTranscriptQueryError(`Invalid ${name}`);
  return value;
}

/** The serialized answer, or RunTranscriptQueryError / RunTranscriptTooLargeError / RunTranscriptRefusedError. */
export async function readRunTranscriptBody(query: URLSearchParams, agentId: string, injected?: RunTranscriptReaders): Promise<string> {
  let refused = false;
  const readers = injected ?? guardedReaders(() => { refused = true; });
  if (!isRunTranscriptAgentId(agentId)) throw new RunTranscriptQueryError('Invalid run');
  const op = query.get('op') as RunTranscriptOp | null;
  const allowed: Record<RunTranscriptOp, string[]> = { full: ['op'], info: ['op'], page: ['op', 'offset', 'limit'], from: ['op', 'cursor'] };
  if (query.getAll('op').length !== 1 || !op || !Object.prototype.hasOwnProperty.call(allowed, op)
    || [...query.keys()].some((key) => !allowed[op].includes(key))) throw new RunTranscriptQueryError('Invalid op');
  let result: unknown;
  if (op === 'full') result = await readers.readTranscript(agentId);
  else if (op === 'info') result = await readers.getTranscriptInfo(agentId);
  else if (op === 'page') {
    const offset = position(query, 'offset', 0, RUN_TRANSCRIPT_LIMITS.maxPosition);
    const limit = position(query, 'limit', 1, RUN_TRANSCRIPT_LIMITS.maxPageEvents);
    result = await readers.readTranscriptPage(agentId, offset, limit);
  } else {
    result = await readers.readTranscriptFrom(agentId, position(query, 'cursor', 0, RUN_TRANSCRIPT_LIMITS.maxPosition));
  }
  // The readers answer a refused open as no record; say it was refused, and send none of it.
  if (refused) throw new RunTranscriptRefusedError('Run record refused');
  const body = JSON.stringify({ version: 1, op, result: result ?? null });
  if (Buffer.byteLength(body) > RUN_TRANSCRIPT_LIMITS.maxResponseBytes) throw new RunTranscriptTooLargeError('Transcript too large');
  return body;
}
