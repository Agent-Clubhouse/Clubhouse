import { describe, expect, it, vi } from 'vitest';
import { parityCall, readParityRefusal, withTransport, type ParityCall, type ParityTransport } from './annex-parity-call';

const answer = (status: number, body: unknown) => ({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });
const isThing = (value: unknown): value is { thing: number } => !!value && typeof value === 'object' && typeof (value as { thing?: unknown }).thing === 'number';
const call = (over: Partial<ParityCall<{ thing: number }>> = {}): ParityCall<{ thing: number }> => ({ method: 'GET', path: '/api/v1/thing', maxResponseBytes: 100, refused: 'reading the thing', result: 'thing', accepts: isThing, ...over });
const to = (reply: ReturnType<typeof answer>) => vi.fn<ParityTransport>(async () => reply);

describe('a call to another computer', () => {
  it('sends a read with no body, and gives back the checked answer', async () => {
    const request = to(answer(200, { thing: 1 })); expect(await parityCall(request, 'machine', call())).toEqual({ thing: 1 });
    expect(request).toHaveBeenCalledWith('machine', { method: 'GET', path: '/api/v1/thing', timeoutMs: 15_000, maxResponseBytes: 100 });
  });
  it('sends a body as JSON, even an empty one, and keeps the caller\'s time limit', async () => {
    const request = to(answer(200, { thing: 1 })); await parityCall(request, 'machine', call({ method: 'POST', body: '', timeoutMs: 30_000 }));
    expect(request).toHaveBeenCalledWith('machine', { method: 'POST', path: '/api/v1/thing', body: '', headers: { 'content-type': 'application/json' }, timeoutMs: 30_000, maxResponseBytes: 100 });
  });
  it.each(['', 'x'.repeat(257), 'a\nb', 'a\rb', 'a\0b'])('sends nothing to the machine name %j', async machine => {
    const request = to(answer(200, { thing: 1 })); await expect(parityCall(request, machine, call())).rejects.toThrow('Invalid remote host'); expect(request).not.toHaveBeenCalled();
  });
  it.each([['not JSON', '{'], ['empty', ''], ['another shape', { other: 1 }], ['null', null]])('refuses an answer that is %s', async (_what, body) => {
    await expect(parityCall(to(answer(200, body)), 'machine', call())).rejects.toThrow('Invalid thing from the other computer');
  });
  it('takes an answer of exactly the limit and refuses one byte more', async () => {
    const at = JSON.stringify({ thing: 1 }).padEnd(100);
    expect(await parityCall(to(answer(200, at)), 'machine', call())).toEqual({ thing: 1 });
    await expect(parityCall(to(answer(200, `${at} `)), 'machine', call())).rejects.toThrow('The other computer refused reading the thing (HTTP 200)');
  });
  it('reports a refusal by its status and never repeats what was said', async () => {
    await expect(parityCall(to(answer(403, { error: '/private/path', message: 'secret' })), 'machine', call())).rejects.toThrow(/^The other computer refused reading the thing \(HTTP 403\)$/);
  });
  it('uses our own sentence for a refusal the caller knows', async () => {
    const explain = vi.fn(({ status, error }: { status: number; error?: unknown }) => status === 409 && error === 'busy' ? 'It is busy.' : undefined);
    await expect(parityCall(to(answer(409, { error: 'busy' })), 'machine', call({ explain }))).rejects.toThrow('It is busy.');
    await expect(parityCall(to(answer(409, { error: 'other' })), 'machine', call({ explain }))).rejects.toThrow('refused reading the thing (HTTP 409)');
    explain.mockClear(); await expect(parityCall(to(answer(409, { error: 'busy', padding: 'x'.repeat(100) })), 'machine', call({ explain }))).rejects.toThrow('refused reading the thing (HTTP 409)'); expect(explain).not.toHaveBeenCalled();
    await parityCall(to(answer(200, { thing: 1 })), 'machine', call({ explain })); expect(explain).not.toHaveBeenCalled();
  });
});

it.each(['{', '[]', 'null', '"busy"', ''])('reads only the status from the refusal %j', body => { expect(readParityRefusal(answer(409, body))).toEqual({ status: 409 }); });
it('fills in the transport and passes the rest through as given', () => {
  const run = vi.fn((transport: string, a: number, b?: string) => `${transport}${a}${b ?? ''}`), bound = withTransport('via')(run);
  expect(bound(1)).toBe('via1'); expect(run).toHaveBeenLastCalledWith('via', 1); expect(bound(2, 'x')).toBe('via2x');
});
