import { describe, expect, it, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
import { listenForCallback } from './callback';

const expected = { state: 'right-state', issuer: 'https://id.example', issParameter: true };
const visit = (redirectUri: string, query: Record<string, string>) => fetch(`${redirectUri}?${new URLSearchParams(query)}`);
const good = { state: expected.state, code: 'the-code', iss: expected.issuer };

describe('listenForCallback', () => {
  it('takes the code once and closes', async () => {
    const callback = await listenForCallback(expected);
    expect(callback.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const page = await visit(callback.redirectUri, good);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await page.text()).not.toContain('the-code');
    expect(await callback.code).toBe('the-code');
    await expect(visit(callback.redirectUri, good)).rejects.toThrow();
  });

  it('ignores a request with another state and keeps waiting', async () => {
    const callback = await listenForCallback(expected);
    const page = await visit(callback.redirectUri, { ...good, state: '<script>' });
    expect(page.status).toBe(400);
    expect(await page.text()).not.toContain('<script>');
    expect((await visit(callback.redirectUri.replace('/callback', '/other'), good)).status).toBe(404);
    await visit(callback.redirectUri, good);
    expect(await callback.code).toBe('the-code');
  });

  it.each([{ iss: 'https://evil.example' }, { iss: undefined }, { error: 'access_denied' }, { code: undefined }])('fails the sign-in on %j', async (change) => {
    const callback = await listenForCallback(expected);
    const query = Object.fromEntries(Object.entries({ ...good, ...change }).filter(([, value]) => value !== undefined)) as Record<string, string>;
    expect((await visit(callback.redirectUri, query)).status).toBe(400);
    await expect(callback.code).rejects.toMatchObject({ code: 'sign_in_failed' });
  });

  it('gives up after its time', async () => {
    const callback = await listenForCallback(expected, 10);
    await expect(callback.code).rejects.toMatchObject({ code: 'timeout' });
  });
});
