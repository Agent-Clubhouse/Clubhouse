import { describe, expect, it } from 'vitest';
import { createRedactor } from './redact';

const redactor = (...values: string[]) => { const made = createRedactor(); made.add(...values); return made; };

describe('createRedactor', () => {
  const token = 'aB3/x+y="q\\z';
  it.each([
    ['as it is', token], ['in JSON', JSON.stringify({ token })], ['in JSON inside JSON text', JSON.stringify(token)],
    ['in JSON that escapes slashes', JSON.stringify(token).replaceAll('/', '\\/')],
    ['in an address', `https://example.com/?t=${encodeURIComponent(token)}&x=1`],
    ['in an address with small escapes', encodeURIComponent(token).replace(/%../g, (escape) => escape.toLowerCase())],
  ])('hides a value written %s', (_how, text) => {
    const out = redactor(token).text(text);
    expect(out).toContain('[hidden]');
    expect(out).not.toMatch(/aB3|q.*z/);
  });

  it.each(["abcd~efgh+ij/kl==", "it's(a)secret!~x", 'two words + a/b=='])('hides %s in an address however it was written there', (value) => {
    const component = encodeURIComponent(value);
    for (const form of [component, component.toLowerCase(), new URLSearchParams({ v: value }).toString().slice(2)]) {
      expect(redactor(value).text(`https://example.com/?t=${form}&x=1`)).toBe('https://example.com/?t=[hidden]&x=1');
    }
  });

  it('takes a value with half a character in it, which an address can’t hold', () => {
    expect(redactor('secret-\ud800-value').text('a secret-\ud800-value, secret-%EF%BF%BD-value')).toBe('a [hidden], [hidden]');
  });

  it('leaves nothing of a value that starts with another one', () => {
    expect(redactor('token-123', 'token-123-and-more').text('token-123-and-more token-123')).toBe('[hidden] [hidden]');
  });

  it('reads no pattern in a value, and ignores ones too short to tell from words', () => {
    expect(redactor('a.c*(d)[e]').text('abcdde a.c*(d)[e]')).toBe('abcdde [hidden]');
    expect(redactor('short', '').text('short')).toBe('short');
    expect(createRedactor().text('anything')).toBe('anything');
  });

  it('hides values in names, lists and numbers, and keeps the rest as it was', () => {
    const data = { 'secret-value': 1, list: [{ note: 'is secret-value' }, 1234567890, 5, true, null], ['__proto__x']: 'y' };
    expect(redactor('secret-value', '1234567890').data(data)).toEqual({ '[hidden]': 1, list: [{ note: 'is [hidden]' }, '[hidden]', 5, true, null], ['__proto__x']: 'y' });
  });

  it('keeps the values in use however many came after them', () => {
    const made = redactor('client-secret');
    for (let turn = 0; turn < 500; turn++) made.add('client-secret', `access-token-${turn}-end`);
    expect(made.text('client-secret access-token-499-end access-token-480-end')).toBe('[hidden] [hidden] [hidden]');
  });
});
