import { describe, expect, it, vi } from 'vitest';
import {
  readRemoteRunTranscript, readRemoteRunTranscriptFrom, readRemoteRunTranscriptInfo, readRemoteRunTranscriptPage, type RunTranscriptTransport,
} from './annex-run-transcript-client';
import { RUN_TRANSCRIPT_LIMITS } from '../../shared/remote-run-transcript';

const reply = (status: number, body: unknown): RunTranscriptTransport => vi.fn(async () => ({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }));

describe('a remote run\'s transcript, read from its host (#4668)', () => {
  it('reads each op from the fixed run-transcript route and returns the host\'s answer', async () => {
    const full = reply(200, { version: 1, op: 'full', result: 'line\n' });
    expect(await readRemoteRunTranscript(full, 'sat', 'quick_1')).toBe('line\n');
    expect(full).toHaveBeenCalledWith('sat', expect.objectContaining({ method: 'GET', path: '/api/v1/mobile/agents/quick_1/run-transcript?op=full' }));
    const page = reply(200, { version: 1, op: 'page', result: { events: [{ a: 1 }], totalEvents: 9 } });
    expect(await readRemoteRunTranscriptPage(page, 'sat', 'quick_1', 4, 100)).toEqual({ events: [{ a: 1 }], totalEvents: 9 });
    expect(vi.mocked(page).mock.calls[0][1].path).toBe('/api/v1/mobile/agents/quick_1/run-transcript?op=page&offset=4&limit=100');
    expect(await readRemoteRunTranscriptInfo(reply(200, { version: 1, op: 'info', result: { totalEvents: 2, fileSizeBytes: 40 } }), 'sat', 'quick_1')).toEqual({ totalEvents: 2, fileSizeBytes: 40 });
    const from = reply(200, { version: 1, op: 'from', result: { events: [], cursor: 40, skipped: 1, more: false, reset: false } });
    expect(await readRemoteRunTranscriptFrom(from, 'sat', 'quick_1', 12)).toMatchObject({ cursor: 40, skipped: 1 });
    expect(vi.mocked(from).mock.calls[0][1].path).toBe('/api/v1/mobile/agents/quick_1/run-transcript?op=from&cursor=12');
  });

  it('asks for no more than the host\'s page cap', async () => {
    const page = reply(200, { version: 1, op: 'page', result: { events: [], totalEvents: 0 } });
    await readRemoteRunTranscriptPage(page, 'sat', 'quick_1', 0, 50_000);
    expect(vi.mocked(page).mock.calls[0][1].path).toContain(`limit=${RUN_TRANSCRIPT_LIMITS.maxPageEvents}`);
  });

  it('answers null for no record, or a host without the route', async () => {
    expect(await readRemoteRunTranscript(reply(200, { version: 1, op: 'full', result: null }), 'sat', 'quick_1')).toBeNull();
    expect(await readRemoteRunTranscriptInfo(reply(404, { error: 'agent_not_found' }), 'sat', 'quick_1')).toBeNull();
  });

  it('refuses a refusal, a too-large transcript, or a malformed answer without echoing the host\'s body', async () => {
    await expect(readRemoteRunTranscript(reply(403, { error: 'secret detail' }), 'sat', 'quick_1')).rejects.toThrow('HTTP 403');
    await expect(readRemoteRunTranscript(reply(403, { error: 'secret detail' }), 'sat', 'quick_1')).rejects.not.toThrow('secret');
    await expect(readRemoteRunTranscript(reply(413, {}), 'sat', 'quick_1')).rejects.toThrow('too large');
    await expect(readRemoteRunTranscript(reply(200, 'not json'), 'sat', 'quick_1')).rejects.toThrow('Invalid transcript');
    await expect(readRemoteRunTranscript(reply(200, { version: 1, op: 'info', result: 'x' }), 'sat', 'quick_1')).rejects.toThrow('Invalid transcript');
    await expect(readRemoteRunTranscriptInfo(reply(200, { version: 1, op: 'info', result: { totalEvents: -1, fileSizeBytes: 0 } }), 'sat', 'quick_1')).rejects.toThrow('Invalid transcript');
    await expect(readRemoteRunTranscriptFrom(reply(200, { version: 1, op: 'from', result: { events: [] } }), 'sat', 'quick_1', 0)).rejects.toThrow('Invalid transcript');
  });

  it('never sends a run id that could name a path, or a bad position', async () => {
    const transport = reply(200, {});
    await expect(readRemoteRunTranscript(transport, 'sat', '../x')).rejects.toThrow('Invalid remote run');
    await expect(readRemoteRunTranscript(transport, '', 'quick_1')).rejects.toThrow('Invalid remote run');
    await expect(readRemoteRunTranscriptPage(transport, 'sat', 'quick_1', -1, 10)).rejects.toThrow('Invalid transcript page');
    await expect(readRemoteRunTranscriptFrom(transport, 'sat', 'quick_1', 1.5)).rejects.toThrow('Invalid transcript cursor');
    expect(transport).not.toHaveBeenCalled();
  });
});
