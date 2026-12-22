import { describe, expect, it } from 'vitest';
import { brotliDecompressSync, gunzipSync } from 'zlib';
import {
  COMPRESS_MIN_BYTES, WS_DEFLATE_OPTIONS, compressBody, encodeBody, etagMatches, negotiateEncoding, weakEtag, withVary,
} from './annex-wire';

/** Exactly `bytes` long as JSON. */
const jsonOf = (bytes: number) => JSON.stringify('x'.repeat(bytes - 2));

describe('negotiateEncoding', () => {
  it.each([
    ['gzip, br', 'br'],
    ['gzip, deflate, br', 'br'],
    ['gzip', 'gzip'],
    ['GZIP;Q=0.5', 'gzip'],
    ['br;q=0.5, gzip;q=1', 'gzip'],
    ['br;q=0, gzip', 'gzip'],
    ['br;q=0, gzip;q=0', undefined],
    ['*', 'br'],
    ['*, br;q=0', 'gzip'],
    ['*;q=0', undefined],
    ['deflate, zstd', undefined],
    ['identity', undefined],
    ['br;q=nonsense', undefined],
    ['', undefined],
    [undefined, undefined],
  ])('%s -> %s', (header, expected) => {
    expect(negotiateEncoding(header)).toBe(expected);
  });

  it('reads a repeated header as one list', () => {
    expect(negotiateEncoding(['gzip', 'br;q=0'])).toBe('gzip');
  });
});

describe('encodeBody', () => {
  it.each(['br', 'gzip'])('leaves a body one byte under the limit as it is for %s, with no Vary', (accept) => {
    const json = jsonOf(COMPRESS_MIN_BYTES - 1);
    expect(encodeBody(json, accept)).toEqual({ body: json, headers: { 'Content-Length': COMPRESS_MIN_BYTES - 1 } });
  });

  it.each([['br', brotliDecompressSync], ['gzip', gunzipSync]] as const)('compresses from the limit with %s, and says how long it is', (accept, inflate) => {
    const json = jsonOf(COMPRESS_MIN_BYTES);
    const { body, headers } = encodeBody(json, accept);
    expect(headers).toEqual({ 'Content-Length': body.length, 'Content-Encoding': accept, Vary: 'Accept-Encoding' });
    expect(body.length).toBeLessThan(COMPRESS_MIN_BYTES);
    expect(inflate(body as Buffer).toString()).toBe(json);
  });

  it('counts bytes, not characters, and round-trips them', () => {
    const json = JSON.stringify('é'.repeat(COMPRESS_MIN_BYTES / 2));
    expect(json.length).toBeLessThan(COMPRESS_MIN_BYTES);
    const { body, headers } = encodeBody(json, 'br');
    expect(headers['Content-Encoding']).toBe('br');
    expect(brotliDecompressSync(body as Buffer).toString()).toBe(json);
    expect(encodeBody(json, undefined).headers['Content-Length']).toBe(Buffer.byteLength(json));
  });

  it('sends a large body plain to a client that takes neither, still varying', () => {
    const json = jsonOf(4096);
    expect(encodeBody(json, 'identity')).toEqual({ body: json, headers: { 'Content-Length': 4096, Vary: 'Accept-Encoding' } });
  });

  it('makes a project list at least five times smaller', () => {
    const json = JSON.stringify(Array.from({ length: 60 }, (_, i) => ({
      id: `durable_${1780000000000 + i * 7919}`, name: `agent-${i}`, kind: 'durable', color: 'indigo', status: i % 3 ? 'sleeping' : 'running',
      projectId: `proj_${i % 6}`, orchestrator: 'claude-code', model: 'default', permissions: { mode: 'auto', access: 'auto_edit' }, branch: `agent-${i}/standby`,
    })));
    for (const encoding of ['br', 'gzip'] as const) {
      expect(json.length / compressBody(Buffer.from(json), encoding).length).toBeGreaterThan(5);
    }
  });
});

describe('withVary', () => {
  it.each([
    [undefined, 'Accept-Encoding'],
    ['Origin', 'Origin, Accept-Encoding'],
    [['Origin', 'Cookie'], 'Origin, Cookie, Accept-Encoding'],
    ['accept-encoding', 'accept-encoding'],
    ['*', '*'],
  ])('%s -> %s', (current, expected) => {
    expect(withVary(current, 'Accept-Encoding')).toBe(expected);
  });
});

describe('ETags', () => {
  it('is weak, short and follows the content', () => {
    expect(weakEtag('{"a":1}')).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect(weakEtag('{"a":1}')).toBe(weakEtag('{"a":1}'));
    expect(weakEtag('{"a":1}')).not.toBe(weakEtag('{"a":2}'));
  });

  it('matches one of a list, weak or strong, and nothing else', () => {
    const etag = weakEtag('{}'), strong = etag.slice(2);
    expect(etagMatches(etag, etag)).toBe(true);
    expect(etagMatches(strong, etag)).toBe(true);
    expect(etagMatches(`"other", ${etag}`, etag)).toBe(true);
    expect(etagMatches(['"other"', etag], etag)).toBe(true);
    expect(etagMatches('W/"other"', etag)).toBe(false);
    expect(etagMatches(strong.replaceAll('"', ''), etag)).toBe(false);
    expect(etagMatches(undefined, etag)).toBe(false);
    // It says the client has something, not which version.
    expect(etagMatches('*', etag)).toBe(false);
  });
});

it('offers WebSocket compression that keeps nothing between messages', () => {
  expect(WS_DEFLATE_OPTIONS).toEqual({
    threshold: 1024, concurrencyLimit: 10, zlibDeflateOptions: { level: 4 }, serverNoContextTakeover: true, clientNoContextTakeover: true,
  });
});
