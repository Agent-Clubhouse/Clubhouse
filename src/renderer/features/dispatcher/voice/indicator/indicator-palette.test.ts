import { describe, it, expect } from 'vitest';
import {
  LruCache, PALETTE_CACHE_MAX, identitySeed, isLocalPicture, pictureCacheKey,
} from './indicator-palette';

describe('local pictures only', () => {
  it.each([
    ['data:image/png;base64,iVBORw0KGgo=', true], ['blob:file:///1234', true],
    ['https://example.com/a.png', false], ['http://localhost/a.png', false], ['file:///Users/x/a.png', false],
    ['data:image/svg+xml;base64,PHN2Zz4=', false], ['data:text/html;base64,PGh0bWw+', false], ['', false],
  ])('%s → %s', (url, ok) => expect(isLocalPicture(url)).toBe(ok));
});

describe('§4.1 cache key and bounded LRU (clarification 4)', () => {
  it('never holds the picture itself in its key', () => {
    const pic = `data:image/png;base64,${'A'.repeat(5000)}`;
    expect(pictureCacheKey(pic)!.length).toBeLessThan(20);
  });

  it('holds at most its capacity, evicting the least recently used and disposing it', () => {
    const disposed: string[] = [];
    const cache = new LruCache<number>(PALETTE_CACHE_MAX, (_v, k) => disposed.push(k));
    for (let i = 0; i < PALETTE_CACHE_MAX; i++) cache.set(`k${i}`, i);
    cache.get('k0');
    cache.set('new', 99);
    expect(cache.size).toBe(PALETTE_CACHE_MAX);
    expect(disposed).toEqual(['k1']);
    for (let i = 0; i < 100; i++) cache.set(`x${i}`, i);
    expect(cache.size).toBe(PALETTE_CACHE_MAX);
    expect(disposed).toHaveLength(101);
  });

  it('disposes a replaced entry and everything on clear', () => {
    const disposed: number[] = [];
    const cache = new LruCache<number>(4, (v) => disposed.push(v));
    cache.set('a', 1); cache.set('a', 2);
    expect(disposed).toEqual([1]);
    cache.set('b', 3);
    cache.clear();
    expect(disposed.sort()).toEqual([1, 2, 3]);
    expect(cache.size).toBe(0);
  });
});

describe('identity seed', () => {
  it('is stable and distinct', () => {
    expect(identitySeed('a')).toBe(identitySeed('a'));
    expect(identitySeed('a')).not.toBe(identitySeed('b'));
  });
});
