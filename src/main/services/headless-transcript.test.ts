import { app } from 'electron';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { closingTranscriptByAgent, closingTranscripts, type HeadlessSession, sessions } from './headless-session';
import type { StreamJsonEvent } from './jsonl-parser';
import { appLog } from './log-service';
import {
  appendTranscriptEvent,
  endTranscript,
  ensureLogsDir,
  evictOldEvents,
  getLogsDir,
  getTranscriptInfo,
  headlessLogsDir,
  maxTranscriptBytes,
  readTranscript,
  readTranscriptFrom,
  readTranscriptPage,
  setMaxTranscriptBytes,
  TRANSCRIPT_SETTLE_WAIT_MS,
} from './headless-transcript';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

let tempDir: string;

function makeSession(agentId: string, transcriptPath: string): HeadlessSession {
  return {
    agentId,
    transcriptPath,
    transcript: [],
    transcriptLines: [],
    transcriptEventSizes: [],
    transcriptBytes: 0,
    transcriptEvicted: false,
    totalTranscriptEvents: 0,
    totalTranscriptBytesWritten: 0,
  } as unknown as HeadlessSession;
}

function makeFakeStream() {
  const chunks: string[] = [];
  let endCb: (() => void) | undefined;
  const stream = {
    write: vi.fn((chunk: string) => {
      chunks.push(chunk);
      return true;
    }),
    end: vi.fn((cb?: () => void) => {
      endCb = cb;
      return stream;
    }),
    destroy: vi.fn(),
  };
  return {
    stream: stream as unknown as fs.WriteStream,
    mocks: stream,
    chunks,
    flush: () => endCb?.(),
  };
}

beforeEach(() => {
  tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'headless-transcript-')));
  vi.spyOn(app, 'getPath').mockReturnValue(tempDir);
});

afterEach(() => {
  vi.useRealTimers();
  sessions.clear();
  closingTranscripts.clear();
  closingTranscriptByAgent.clear();
  setMaxTranscriptBytes(DEFAULT_MAX_BYTES);
  vi.restoreAllMocks();
  removeTestTempDirSync(tempDir);
});

describe('logs directory helpers and configuration', () => {
  it('resolves getLogsDir lazily under userData/agent-logs and creates nested dirs idempotently', async () => {
    expect(headlessLogsDir).toBe(getLogsDir);
    expect(getLogsDir()).toBe(path.join(tempDir, 'agent-logs'));
    expect(maxTranscriptBytes).toBe(DEFAULT_MAX_BYTES);
    expect(TRANSCRIPT_SETTLE_WAIT_MS).toBe(3_000);

    // Redirect userData to a nested non-existent folder to verify lazy lookup + recursive mkdir
    const nestedProfile = path.join(tempDir, 'isolated', 'profile');
    vi.spyOn(app, 'getPath').mockReturnValue(nestedProfile);
    expect(getLogsDir()).toBe(path.join(nestedProfile, 'agent-logs'));

    await ensureLogsDir();
    expect(fs.statSync(getLogsDir()).isDirectory()).toBe(true);
    // Calling again on an existing directory succeeds (recursive: true)
    await expect(ensureLogsDir()).resolves.toBeUndefined();
  });
});

describe('endTranscript', () => {
  it('tracks closing transcript promises until flush and preserves a newer run for the same agentId', async () => {
    const first = makeFakeStream();
    const second = makeFakeStream();

    endTranscript(first.stream, 'agent-1');
    const trackedFirst = closingTranscriptByAgent.get('agent-1');
    expect(trackedFirst).toBeDefined();
    expect(closingTranscripts.has(trackedFirst!)).toBe(true);

    // A replacement run starts and ends before the first stream finishes flushing
    endTranscript(second.stream, 'agent-1');
    const trackedSecond = closingTranscriptByAgent.get('agent-1');
    expect(trackedSecond).toBeDefined();
    expect(trackedSecond).not.toBe(trackedFirst);
    expect(closingTranscripts.size).toBe(2);

    // Flushing the older stream clears itself from closingTranscripts but must NOT clear the newer entry
    first.flush();
    await trackedFirst;
    await Promise.resolve();

    expect(closingTranscripts.has(trackedFirst!)).toBe(false);
    expect(closingTranscriptByAgent.get('agent-1')).toBe(trackedSecond);

    // Flushing the newer stream removes the map entry cleanly
    second.flush();
    await trackedSecond;
    await Promise.resolve();

    expect(closingTranscripts.size).toBe(0);
    expect(closingTranscriptByAgent.has('agent-1')).toBe(false);
  });

  it('destroys stream, clears tracking, and rethrows when logStream.end throws synchronously', async () => {
    const { stream, mocks } = makeFakeStream();
    mocks.end.mockImplementation(() => {
      throw new Error('stream broken');
    });

    expect(() => endTranscript(stream, 'agent-err')).toThrow('stream broken');
    expect(mocks.destroy).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    expect(closingTranscripts.size).toBe(0);
    expect(closingTranscriptByAgent.has('agent-err')).toBe(false);
  });

  it('still rethrows original end error even if logStream.destroy also throws', () => {
    const { stream, mocks } = makeFakeStream();
    mocks.end.mockImplementation(() => {
      throw new Error('end failure');
    });
    mocks.destroy.mockImplementation(() => {
      throw new Error('destroy failure');
    });

    expect(() => endTranscript(stream, 'agent-double-err')).toThrow('end failure');
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
    expect(appLog).toHaveBeenCalledWith(
      'core:headless',
      'error',
      'Headless finalization step failed',
      expect.objectContaining({
        meta: expect.objectContaining({ agentId: 'agent-double-err', step: 'transcript destroy' }),
      }),
    );
  });
});

describe('appendTranscriptEvent and evictOldEvents', () => {
  it('stamps _ts when absent or non-numeric, preserves numeric _ts (including 0), counts UTF-8 bytes, and writes JSONL', () => {
    const session = makeSession('agent-a', path.join(tempDir, 'agent-a.jsonl'));
    const { stream, chunks } = makeFakeStream();
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

    const e1: StreamJsonEvent = { type: 'assistant', text: 'hello 🚀 日本語' };
    const e2: StreamJsonEvent = { type: 'result', _ts: 0 };
    const e3 = { type: 'custom', _ts: 'not-a-number' } as unknown as StreamJsonEvent;

    appendTranscriptEvent(session, e1, stream);
    appendTranscriptEvent(session, e2, stream);
    appendTranscriptEvent(session, e3, stream);

    expect(e1._ts).toBe(1_700_000_000_000);
    expect(e2._ts).toBe(0);
    expect(e3._ts).toBe(1_700_000_000_000);

    const serialized1 = JSON.stringify(e1);
    const bytes1 = Buffer.byteLength(serialized1, 'utf-8');
    expect(bytes1).toBeGreaterThan(serialized1.length);
    expect(session.transcriptEventSizes[0]).toBe(bytes1);
    expect(session.transcriptBytes).toBe(session.transcriptEventSizes.reduce((sum, n) => sum + n, 0));
    expect(session.transcript).toEqual([e1, e2, e3]);
    expect(session.totalTranscriptEvents).toBe(3);
    expect(chunks).toEqual([
      `${serialized1}\n`,
      `${JSON.stringify(e2)}\n`,
      `${JSON.stringify(e3)}\n`,
    ]);
    expect(session.totalTranscriptBytesWritten).toBe(
      chunks.reduce((sum, c) => sum + Buffer.byteLength(c, 'utf-8'), 0),
    );
  });

  it('does not throw or stamp _ts on non-plain-object events', () => {
    const session = makeSession('agent-arr', path.join(tempDir, 'agent-arr.jsonl'));
    const { stream } = makeFakeStream();
    const arrEvent = ['raw'] as unknown as StreamJsonEvent;
    const nullEvent = null as unknown as StreamJsonEvent;

    appendTranscriptEvent(session, arrEvent, stream);
    appendTranscriptEvent(session, nullEvent, stream);

    expect(session.totalTranscriptEvents).toBe(2);
    expect('_ts' in (arrEvent as unknown as Record<string, unknown>)).toBe(false);
  });

  it('does not evict at or below the exact Math.floor(maxTranscriptBytes * 0.75) boundary, and evicts at target + 1', () => {
    // 101 * 0.75 = 75.75 -> Math.floor = 75, Math.ceil = 76
    setMaxTranscriptBytes(101);
    const session = makeSession('agent-boundary', path.join(tempDir, 'b.jsonl'));
    const e1: StreamJsonEvent = { type: 'a', _ts: 1 };
    const e2: StreamJsonEvent = { type: 'b', _ts: 2 };
    session.transcript.push(e1, e2);
    session.transcriptLines.push('line1', 'line2');
    session.transcriptEventSizes.push(25, 50);
    session.transcriptBytes = 75;

    evictOldEvents(session);
    expect(session.transcript).toEqual([e1, e2]);
    expect(session.transcriptLines).toEqual(['line1', 'line2']);
    expect(session.transcriptEventSizes).toEqual([25, 50]);
    expect(session.transcriptBytes).toBe(75);
    expect(session.transcriptEvicted).toBe(false);
    expect(appLog).not.toHaveBeenCalled();

    // At 76 bytes (target + 1, which equals Math.ceil(101 * 0.75)), exactly one oldest event is evicted
    session.transcriptEventSizes[0] = 26;
    session.transcriptBytes = 76;
    evictOldEvents(session);

    expect(session.transcript).toEqual([e2]);
    expect(session.transcriptLines).toEqual(['line2']);
    expect(session.transcriptEventSizes).toEqual([50]);
    expect(session.transcriptBytes).toBe(50);
    expect(session.transcriptEvicted).toBe(true);
    expect(appLog).toHaveBeenCalledTimes(1);
  });

  it('evicts oldest events in place only until remaining bytes <= 75% target and logs once', () => {
    setMaxTranscriptBytes(100); // target = 75 (whereas 50% would be 50)
    const session = makeSession('agent-evict', path.join(tempDir, 'agent-evict.jsonl'));
    const transcriptRef = session.transcript;
    const linesRef = session.transcriptLines;
    const sizesRef = session.transcriptEventSizes;

    const e0: StreamJsonEvent = { type: 'm', i: 0, _ts: 0 };
    const e1: StreamJsonEvent = { type: 'm', i: 1, _ts: 1 };
    const e2: StreamJsonEvent = { type: 'm', i: 2, _ts: 2 };
    session.transcript.push(e0, e1, e2);
    session.transcriptLines.push('L0', 'L1', 'L2');
    session.transcriptEventSizes.push(35, 35, 35);
    session.transcriptBytes = 105;

    // Removing e0 (35 bytes) brings remaining to 70 <= 75 (and > 50), so e1 and e2 must remain!
    evictOldEvents(session);

    expect(session.transcript).toBe(transcriptRef);
    expect(session.transcriptLines).toBe(linesRef);
    expect(session.transcriptEventSizes).toBe(sizesRef);
    expect(session.transcript).toEqual([e1, e2]);
    expect(session.transcriptLines).toEqual(['L1', 'L2']);
    expect(session.transcriptEventSizes).toEqual([35, 35]);
    expect(session.transcriptBytes).toBe(70);
    expect(session.transcriptEvicted).toBe(true);
    expect(appLog).toHaveBeenCalledTimes(1);

    // Second eviction does not emit a duplicate warning log
    const e3: StreamJsonEvent = { type: 'm', i: 3, _ts: 3 };
    session.transcript.push(e3);
    session.transcriptLines.push('L3');
    session.transcriptEventSizes.push(40);
    session.transcriptBytes = 110;
    evictOldEvents(session);
    expect(session.transcript).toEqual([e2, e3]);
    expect(session.transcriptLines).toEqual(['L2', 'L3']);
    expect(session.transcriptEventSizes).toEqual([35, 40]);
    expect(session.transcriptBytes).toBe(75);
    expect(appLog).toHaveBeenCalledTimes(1);
  });

  it('evicts multiple unequal-sized oldest events in one call down to <= 75% target and reports exact log metadata', () => {
    setMaxTranscriptBytes(100); // target = 75
    const session = makeSession('agent-multi-evict', path.join(tempDir, 'multi.jsonl'));
    const transcriptRef = session.transcript;
    const linesRef = session.transcriptLines;
    const sizesRef = session.transcriptEventSizes;

    const events: StreamJsonEvent[] = [
      { type: 'm', i: 0, _ts: 0 },
      { type: 'm', i: 1, _ts: 1 },
      { type: 'm', i: 2, _ts: 2 },
      { type: 'm', i: 3, _ts: 3 },
      { type: 'm', i: 4, _ts: 4 },
    ];
    // Total = 145 bytes. After 1 removal -> 125 (>75); after 2 -> 100 (>75); after 3 -> 70 (<=75).
    session.transcript.push(...events);
    session.transcriptLines.push('L0', 'L1', 'L2', 'L3', 'L4');
    session.transcriptEventSizes.push(20, 25, 30, 40, 30);
    session.transcriptBytes = 145;

    evictOldEvents(session);

    expect(session.transcript).toBe(transcriptRef);
    expect(session.transcriptLines).toBe(linesRef);
    expect(session.transcriptEventSizes).toBe(sizesRef);
    expect(session.transcript).toEqual([events[3], events[4]]);
    expect(session.transcriptLines).toEqual(['L3', 'L4']);
    expect(session.transcriptEventSizes).toEqual([40, 30]);
    expect(session.transcriptBytes).toBe(70);
    expect(session.transcriptEvicted).toBe(true);
    expect(appLog).toHaveBeenCalledTimes(1);
    expect(appLog).toHaveBeenCalledWith(
      'core:headless',
      'warn',
      'Transcript memory cap reached, evicting old events',
      {
        meta: {
          agentId: 'agent-multi-evict',
          evictedCount: 3,
          remaining: 2,
          bytesFreed: 75,
        },
      },
    );
  });
});

describe('readTranscript, getTranscriptInfo, readTranscriptFrom, readTranscriptPage', () => {
  it('reads active non-evicted session from memory without hitting disk even when disk file differs', async () => {
    await ensureLogsDir();
    const diskPath = path.join(getLogsDir(), 'agent-mem.jsonl');
    fs.writeFileSync(diskPath, '{"type":"stale-disk"}\n', 'utf-8');

    const session = makeSession('agent-mem', diskPath);
    const { stream } = makeFakeStream();
    appendTranscriptEvent(session, { type: 'a', _ts: 1 }, stream);
    appendTranscriptEvent(session, { type: 'b', _ts: 2 }, stream);
    sessions.set('agent-mem', session);

    const openSpy = vi.fn();
    expect(await readTranscript('agent-mem', openSpy)).toBe(session.transcriptLines.join('\n'));
    expect(openSpy).not.toHaveBeenCalled();

    expect(await getTranscriptInfo('agent-mem', openSpy)).toEqual({
      totalEvents: 2,
      fileSizeBytes: session.totalTranscriptBytesWritten,
    });
    expect(openSpy).not.toHaveBeenCalled();

    expect(await readTranscriptPage('agent-mem', 1, 1, openSpy)).toEqual({
      events: [{ type: 'b', _ts: 2 }],
      totalEvents: 2,
    });
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('reads active evicted session from its custom transcriptPath and falls back to memory on disk error', async () => {
    const customPath = path.join(tempDir, 'custom-evicted.jsonl');
    fs.writeFileSync(customPath, '{"type":"disk1"}\n{"type":"disk2"}\n', 'utf-8');

    const session = makeSession('agent-ev', customPath);
    session.transcriptLines.push('{"type":"mem"}');
    session.transcriptEvicted = true;
    sessions.set('agent-ev', session);

    expect(await readTranscript('agent-ev')).toBe('{"type":"disk1"}\n{"type":"disk2"}\n');

    // readTranscriptPage and readTranscriptFrom also honor session.transcriptPath over default logsDir
    expect(await readTranscriptPage('agent-ev', 0, 10)).toEqual({
      events: [{ type: 'disk1' }, { type: 'disk2' }],
      totalEvents: 2,
    });
    const chunk = await readTranscriptFrom('agent-ev', 0);
    expect(chunk?.events).toEqual([{ type: 'disk1' }, { type: 'disk2' }]);

    // Fallback to partial in-memory transcript when disk read fails (via rejecting opener and missing path — no rmSync after stream)
    const failingOpen = vi.fn(async () => {
      throw new Error('disk unreadable');
    });
    expect(await readTranscript('agent-ev', failingOpen)).toBe('{"type":"mem"}');
    expect(failingOpen).toHaveBeenCalledWith(customPath);

    session.transcriptPath = path.join(tempDir, 'missing-evicted.jsonl');
    expect(await readTranscript('agent-ev')).toBe('{"type":"mem"}');
  });

  it('waits for an in-flight closing transcript to flush and reads immediately upon flush without extra timer ticks', async () => {
    vi.useFakeTimers();
    const expectedPath = path.join(getLogsDir(), 'agent-flushing.jsonl');
    let diskContent = '{"type":"partial"}\n';

    const close = vi.fn(async () => {});
    const open = vi.fn(async (target: string) => {
      expect(target).toBe(expectedPath);
      const snapshot = diskContent;
      return {
        readFile: async () => snapshot,
        close,
      } as unknown as fsPromises.FileHandle;
    });

    const { stream, flush } = makeFakeStream();
    endTranscript(stream, 'agent-flushing');

    const readPromise = readTranscript('agent-flushing', open);

    // Must not open immediately or before flush even as time advances below TRANSCRIPT_SETTLE_WAIT_MS
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(open).not.toHaveBeenCalled();

    // Flushing resolves the wait immediately without needing any further timer advancement
    diskContent = '{"type":"partial"}\n{"type":"final"}\n';
    flush();

    expect(await readPromise).toBe('{"type":"partial"}\n{"type":"final"}\n');
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('falls back to reading what is on disk at exactly TRANSCRIPT_SETTLE_WAIT_MS if closing stream does not flush', async () => {
    vi.useFakeTimers();
    const expectedPath = path.join(getLogsDir(), 'agent-hang.jsonl');

    const close = vi.fn(async () => {});
    const open = vi.fn(async (target: string) => {
      expect(target).toBe(expectedPath);
      return {
        readFile: async () => '{"type":"partial-only"}\n',
        close,
      } as unknown as fsPromises.FileHandle;
    });

    const { stream } = makeFakeStream();
    endTranscript(stream, 'agent-hang');

    let resolved: string | null | undefined;
    const pending = readTranscript('agent-hang', open).then((res) => {
      resolved = res;
      return res;
    });

    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(TRANSCRIPT_SETTLE_WAIT_MS - 1);
    expect(open).not.toHaveBeenCalled();
    expect(resolved).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe('{"type":"partial-only"}\n');
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('does not arm a settle timer when reading a completed session with no closing stream', async () => {
    await ensureLogsDir();
    const filePath = path.join(getLogsDir(), 'agent-no-timer.jsonl');
    fs.writeFileSync(filePath, '{"type":"ok"}\n', 'utf-8');

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    expect(await readTranscript('agent-no-timer')).toBe('{"type":"ok"}\n');
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('reads completed session from disk, ignoring empty and whitespace-only lines and skipping malformed JSON', async () => {
    await ensureLogsDir();
    const filePath = path.join(getLogsDir(), 'agent-done.jsonl');
    const raw = '{"type":"e0"}\n\n   \t  \n{"type":"e1"}\nnot-json\n{"type":"e2"}\r\n';
    fs.writeFileSync(filePath, raw, 'utf-8');

    expect(await readTranscript('agent-done')).toBe(raw);
    expect(await getTranscriptInfo('agent-done')).toEqual({
      totalEvents: 4,
      fileSizeBytes: Buffer.byteLength(raw, 'utf-8'),
    });

    const chunk = await readTranscriptFrom('agent-done', 0);
    expect(chunk).not.toBeNull();
    expect(chunk!.events).toEqual([{ type: 'e0' }, { type: 'e1' }, { type: 'e2' }]);
    expect(chunk!.skipped).toBe(1);

    const page = await readTranscriptPage('agent-done', 1, 2);
    expect(page).toEqual({
      events: [{ type: 'e1' }, { type: 'e2' }],
      totalEvents: 4,
    });
  });

  it('returns null when completed session file is missing', async () => {
    expect(await readTranscript('missing-agent')).toBeNull();
    expect(await getTranscriptInfo('missing-agent')).toBeNull();
    expect(await readTranscriptFrom('missing-agent', 0)).toBeNull();
    expect(await readTranscriptPage('missing-agent', 0, 10)).toBeNull();
  });

  it('supports custom TranscriptOpener with autoClose: false across all readers including readTranscriptFrom and always closes handles', async () => {
    await ensureLogsDir();
    const filePath = path.join(getLogsDir(), 'agent-open.jsonl');
    const raw = '{"type":"x"}\n{"type":"y"}\n';
    const rawBuf = Buffer.from(raw, 'utf-8');
    fs.writeFileSync(filePath, raw, 'utf-8');

    const close = vi.fn(async () => {});
    const read = vi.fn(async (buf: Buffer, offset: number, length: number, position: number) => {
      const bytesRead = Math.max(0, Math.min(length, rawBuf.length - position));
      rawBuf.copy(buf, offset, position, position + bytesRead);
      return { bytesRead, buffer: buf };
    });
    const createReadStream = vi.fn(() => {
      const s = new PassThrough();
      s.end(raw);
      return s;
    });
    const open = vi.fn(async (target: string) => {
      expect(target).toBe(filePath);
      return {
        readFile: async () => raw,
        stat: async () => ({ size: rawBuf.length }),
        read,
        createReadStream,
        close,
      } as unknown as fsPromises.FileHandle;
    });

    expect(await readTranscript('agent-open', open)).toBe(raw);
    expect(await getTranscriptInfo('agent-open', open)).toEqual({
      totalEvents: 2,
      fileSizeBytes: rawBuf.length,
    });
    expect(await readTranscriptPage('agent-open', 0, 1, open)).toEqual({
      events: [{ type: 'x' }],
      totalEvents: 2,
    });
    expect(await readTranscriptFrom('agent-open', 0, open)).toEqual({
      events: [{ type: 'x' }, { type: 'y' }],
      cursor: rawBuf.length,
      skipped: 0,
      more: false,
      reset: false,
    });
    expect(open).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(4);
    expect(createReadStream).toHaveBeenCalledWith({ encoding: 'utf-8', autoClose: false });

    // Guarded opener refusal blocks readTranscriptFrom even when the disk fixture is readable
    const rejectingOpen = vi.fn(async () => {
      throw new Error('guard denied');
    });
    expect(await readTranscriptFrom('agent-open', 0, rejectingOpen)).toBeNull();
    expect(rejectingOpen).toHaveBeenCalledWith(filePath);

    // Error path still closes handle and swallows close error
    const failingClose = vi.fn(async () => {
      throw new Error('close failed');
    });
    const failingOpen = vi.fn(async () => ({
      readFile: async () => {
        throw new Error('read failed');
      },
      stat: async () => {
        throw new Error('stat failed');
      },
      createReadStream: () => {
        throw new Error('stream failed');
      },
      close: failingClose,
    }) as unknown as fsPromises.FileHandle);

    expect(await readTranscript('agent-open', failingOpen)).toBeNull();
    expect(await getTranscriptInfo('agent-open', failingOpen)).toBeNull();
    expect(await readTranscriptPage('agent-open', 0, 5, failingOpen)).toBeNull();
    expect(failingClose).toHaveBeenCalledTimes(3);
  });
});
