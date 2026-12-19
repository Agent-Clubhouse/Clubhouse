import { EventEmitter } from 'events';
import * as https from 'https';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { startupStatusGet } from './annex-request';

vi.mock('./annex-control', () => ({}));
vi.mock('https', () => ({ request: vi.fn() }));

const view = { version: 1, generation: '12345678-1234-1234-1234-123456789012', phase: 'awaiting-safe-mode-choice', decisionRequired: true, safeMode: null };
let request: EventEmitter & { end: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
let response: EventEmitter & { statusCode: number };
let answer: (res: typeof response) => void;

beforeEach(() => {
  request = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  response = Object.assign(new EventEmitter(), { statusCode: 200 });
  vi.mocked(https.request).mockImplementation((_url, _options, callback) => {
    answer = callback as unknown as typeof answer;
    return request as unknown as ReturnType<typeof https.request>;
  });
});

const get = (signal = new AbortController().signal, authorized: () => void = vi.fn()) =>
  startupStatusGet('::1', 4567, { rejectUnauthorized: true }, signal, authorized);
const reply = (body = JSON.stringify(view)) => { answer(response); response.emit('data', Buffer.from(body)); response.emit('end'); };

describe('startup status GET transport', () => {
  it('passes the pinned TLS options and original signal unchanged and ends once', async () => {
    const signal = new AbortController().signal;
    const tlsOptions = { rejectUnauthorized: true, ca: 'pin', cert: 'client', key: 'key', checkServerIdentity: vi.fn() };
    const authorized = vi.fn();
    const pending = startupStatusGet('::1', 4567, tlsOptions, signal, authorized);
    expect(https.request).toHaveBeenCalledWith('https://[::1]:4567/api/v1/app/startup', {
      ...tlsOptions, method: 'GET', signal, timeout: 5000, agent: false,
    }, expect.any(Function));
    expect(request.end).toHaveBeenCalledOnce();
    reply(); response.emit('close');
    expect(await pending).toEqual(view); expect(authorized).toHaveBeenCalledOnce();
  });

  it.each(['request error', 'response error', 'response close', 'timeout', 'oversize'])('normalizes %s and destroys on timeout or oversize', async failure => {
    const pending = get(), rejected = expect(pending).rejects.toThrow('startup_status_unavailable');
    if (failure === 'request error') request.emit('error', new Error('private error'));
    else if (failure === 'timeout') request.emit('timeout');
    else {
      answer(response);
      if (failure === 'response error') response.emit('error', new Error('private error'));
      else if (failure === 'response close') response.emit('close');
      else response.emit('data', Buffer.alloc(8193));
    }
    await rejected;
    expect(request.destroy).toHaveBeenCalledTimes(['timeout', 'oversize'].includes(failure) ? 1 : 0);
  });

  it.each(['{', '{}'])('rejects invalid status body %s', async body => {
    const pending = get(), rejected = expect(pending).rejects.toThrow('startup_status_unavailable');
    reply(body); await rejected;
  });

  it('rejects a non-200 status', async () => {
    const pending = get(), rejected = expect(pending).rejects.toThrow('startup_status_unavailable');
    response.statusCode = 403; reply(); await rejected;
  });

  it('accepts exactly 8192 bytes across chunks', async () => {
    const pending = get(); answer(response);
    const body = JSON.stringify(view).padEnd(8192, ' ');
    response.emit('data', Buffer.from(body.slice(0, 4000)));
    response.emit('data', Buffer.from(body.slice(4000))); response.emit('end');
    expect(await pending).toEqual(view); expect(request.destroy).not.toHaveBeenCalled();
  });

  it('rejects more than 8192 bytes across chunks', async () => {
    const oversized = get(), rejected = expect(oversized).rejects.toThrow('startup_status_unavailable');
    answer(response); response.emit('data', Buffer.alloc(4096)); response.emit('data', Buffer.alloc(4097)); await rejected;
    expect(request.destroy).toHaveBeenCalledOnce();
  });

  it('refuses a response after abort even when the transport delivers it late', async () => {
    const controller = new AbortController();
    const pending = get(controller.signal), rejected = expect(pending).rejects.toThrow('startup_status_unavailable');
    controller.abort(); reply(); await rejected;
  });

  it('normalizes response-time authorization errors', async () => {
    const pending = get(undefined, () => { throw new Error('retired'); });
    const rejected = expect(pending).rejects.toThrow('startup_status_unavailable');
    reply(); await rejected;
  });

  it('preserves synchronous request setup errors', async () => {
    const error = new Error('invalid request options');
    vi.mocked(https.request).mockImplementationOnce(() => { throw error; });
    await expect(get()).rejects.toBe(error);
  });
});
