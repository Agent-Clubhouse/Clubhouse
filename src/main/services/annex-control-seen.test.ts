import { describe, expect, it } from 'vitest';
import type { ControlHttpRequest } from '../../shared/annex-control-protocol';
import { requestDigest, SeenCache, SEEN_MAX_PER_PEER, SEEN_RETAIN_MAX_BYTES, SEEN_TTL_MS, type Stored } from './annex-control-seen';

function start(cache: SeenCache, key: string, peer = 'alice') {
  const slot = cache.begin(key, peer, 'digest');
  if (slot.kind !== 'new') throw new Error('Expected a new request, got ' + slot.kind);
  return slot.finish;
}

describe('SeenCache', () => {
  it('shares an in-flight result and replays the first answer, refusing a different digest', async () => {
    const cache = new SeenCache();
    expect(cache.peek('id', 'digest')).toEqual({ kind: 'absent' });
    const finish = start(cache, 'id');
    const retry = cache.begin('id', 'alice', 'digest');
    if (retry.kind !== 'same') throw new Error('Duplicate request was not joined');
    let received: Stored | undefined;
    const joined = retry.settled.then(answer => { received = answer; });
    await Promise.resolve();
    expect(received).toBeUndefined();
    expect(cache.begin('id', 'alice', 'different')).toEqual({ kind: 'conflict' });

    const answer = { kind: 'response' as const, response: { status: 201, headers: {}, body: Buffer.from('created') } };
    finish(answer);
    await joined;
    expect(received).toEqual(answer);
    const replay = cache.peek('id', 'digest');
    if (replay.kind !== 'same') throw new Error('Finished request was not replayed');
    await expect(replay.settled).resolves.toEqual(answer);
    expect(cache.peek('id', 'different')).toEqual({ kind: 'conflict' });
  });

  it('keeps running work indefinitely and expires ten minutes after the first completion', async () => {
    let now = 0;
    const cache = new SeenCache(() => now);
    const finish = start(cache, 'slow');
    now = SEEN_TTL_MS + 1;
    expect(cache.peek('slow', 'digest').kind).toBe('same');
    finish({ kind: 'not_retained' });
    now += 600_000;
    expect(cache.peek('slow', 'other').kind).toBe('conflict');
    finish({ kind: 'error', code: 'timeout' });
    const retry = cache.begin('slow', 'alice', 'digest');
    if (retry.kind !== 'same') throw new Error('Original outcome was forgotten');
    await expect(retry.settled).resolves.toEqual({ kind: 'not_retained' });
    now++;
    expect(cache.begin('slow', 'alice', 'other').kind).toBe('new');
  });

  it('admits 512 running requests per peer and only evicts the oldest completion', () => {
    let now = 0;
    const cache = new SeenCache(() => now);
    start(cache, 'other', 'bob')({ kind: 'not_retained' });
    const finish = Array.from({ length: 512 }, (_, i) => start(cache, String(i)));
    expect(cache.begin('overflow', 'alice', 'digest')).toEqual({ kind: 'full' });
    expect(cache.begin('0', 'alice', 'digest').kind).toBe('same');
    now++;
    finish[2]({ kind: 'error', code: 'timeout' });
    now++;
    finish[1]({ kind: 'not_retained' });
    now++;
    // Reading the oldest completion does not refresh its position.
    expect(cache.peek('2', 'digest').kind).toBe('same');
    start(cache, 'overflow');
    expect(cache.peek('0', 'digest').kind).toBe('same');
    expect(cache.peek('1', 'digest').kind).toBe('same');
    expect(cache.peek('2', 'digest').kind).toBe('absent');
    expect(cache.peek('other', 'digest').kind).toBe('same');
    expect(cache.size).toBe(SEEN_MAX_PER_PEER + 1);
  });

  it('separates identity, pin and request id, forgetting all pins of just the revoked peer', () => {
    const cache = new SeenCache();
    const a = SeenCache.key({ fingerprint: 'alice', pin: 'first' }, 'id');
    const rotated = SeenCache.key({ fingerprint: 'alice', pin: 'second' }, 'id');
    const b = SeenCache.key({ fingerprint: 'bob', pin: 'first' }, 'id');
    const next = SeenCache.key({ fingerprint: 'bob', pin: 'first' }, 'id2');
    const finish = start(cache, a);
    start(cache, rotated)({ kind: 'not_retained' });
    start(cache, b, 'bob');
    start(cache, next, 'bob');
    cache.forgetPeer('alice');
    finish({ kind: 'error', code: 'timeout' });
    expect(cache.peek(a, 'digest').kind).toBe('absent');
    expect(cache.peek(rotated, 'digest').kind).toBe('absent');
    expect(cache.peek(b, 'digest').kind).toBe('same');
    expect(cache.size).toBe(2);
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('keeps a late completion from settling a reused id after reset', async () => {
    const cache = new SeenCache();
    const oldFinish = start(cache, 'id');
    cache.clear();
    const finish = start(cache, 'id');
    oldFinish({ kind: 'not_retained' });
    finish({ kind: 'error', code: 'timeout' });
    const replay = cache.peek('id', 'digest');
    if (replay.kind !== 'same') throw new Error('New request was lost');
    await expect(replay.settled).resolves.toEqual({ kind: 'error', code: 'timeout' });
  });

  it('keeps adjacent key components distinct even when their concatenation matches', () => {
    const key = SeenCache.key({ fingerprint: 'peer', pin: 'ab' }, 'c');
    expect(SeenCache.key({ fingerprint: 'peer', pin: 'a' }, 'bc')).not.toBe(key);
  });

  it('exports the one MiB replay limit used by the server', () => {
    expect(SEEN_RETAIN_MAX_BYTES).toBe(1_048_576);
  });
});

describe('requestDigest', () => {
  const request: ControlHttpRequest = {
    method: 'POST', path: '/jobs?q=1', headers: { 'content-type': 'text/plain' }, body: 'café',
  };

  it('hashes the method, path, content type and decoded bytes independent of transport encoding', () => {
    const digest = requestDigest(request);
    // SHA-256 of ["POST","/jobs?q=1","text/plain"] followed by LF and the UTF-8 body.
    expect(digest).toBe('a86166f91f13e9139bfeacbe84861bde9101f00adf3bb90506be9d5e84b71268');
    expect(requestDigest({
      ...request, headers: { ...request.headers, accept: '*/*' }, body: 'Y2Fmw6k=', encoding: 'base64',
    })).toBe(digest);
    const changes: Partial<ControlHttpRequest>[] = [
      { method: 'PATCH' }, { path: '/jobs?q=2' }, { headers: { 'content-type': 'text/html' } }, { body: 'cafe' },
    ];
    for (const change of changes) expect(requestDigest({ ...request, ...change })).not.toBe(digest);
  });

  it('treats missing content type and body as empty without converting binary data to text', () => {
    const empty = { method: 'POST', path: '/jobs' } as const;
    expect(requestDigest(empty)).toBe(requestDigest({ ...empty, headers: { 'content-type': '' }, body: '' }));
    // Both bytes decode to the same replacement character as UTF-8.
    const binary = (byte: number) => requestDigest({
      ...empty, encoding: 'base64', body: Buffer.from([byte]).toString('base64'),
    });
    expect(binary(0xff)).not.toBe(binary(0xfe));
  });
});
