import { describe, expect, it } from 'vitest';
import { defaultRemoteMcpInput, parseRemoteMcpArgs, remoteMcpInput, type RemoteMcpCheck } from './remote-mcp';

const base = { ...defaultRemoteMcpInput(), name: 'Tracker', url: 'https://example.com/api/mcp/3f0b' };
const checking = (check: RemoteMcpCheck, change = {}) => ({ ...base, wake: { ...base.wake, enabled: true, check, ...change } });

describe('remoteMcpInput', () => {
  it('starts with checking off and every tool', () => {
    expect(remoteMcpInput(base)).toMatchObject({ toolAccess: 'all', wake: { enabled: false, idleMinutes: 10, burstSeconds: 30 } });
  });

  it.each([
    [{ ...base, url: 'http://example.com' }, 'https://'],
    [{ ...base, url: 'http://127.0.0.1:3000' }, 'https://'],
    [{ ...base, url: 'https://me:pw@example.com' }, 'user name'],
    [{ ...base, url: 'https://example.com/#x' }, '#'],
    [{ ...base, name: ' ' }, 'Enter a name'],
    [{ ...base, scopes: 'a "b"' }, 'Scopes'],
    [{ ...base, toolAccess: 'some' }, 'which tools'],
    [checking({ mode: 'tool', tool: 'x', args: {}, field: '' }, { idleMinutes: 0 }), 'from 1 to 60 minutes'],
    [checking({ mode: 'tool', tool: 'x', args: {}, field: '' }, { burstSeconds: 14 }), 'from 15 to 60 seconds'],
    [checking({ mode: 'tool', tool: 'x', args: [] as never, field: '' }), 'JSON object'],
    [checking({ mode: 'tool', tool: 'x', args: {}, field: 'a..b' }), 'joined by dots'],
    [checking({ mode: 'endpoint', url: 'https://example.com/x', method: 'DELETE' as never, field: '' }), 'GET, POST or HEAD'],
  ])('refuses %j', (value, message) => { expect(() => remoteMcpInput(value)).toThrow(message); });

  it.each(['https://api.example.com/x', 'https://example.com:8443/x', 'https://example.com.evil.test/x'])('refuses to check %s with another site’s sign-in', (url) => {
    expect(() => remoteMcpInput(checking({ mode: 'endpoint', url, method: 'GET', field: '' }))).toThrow('same site');
  });

  it('accepts an address on the same site and drops unknown fields', () => {
    const check: RemoteMcpCheck = { mode: 'endpoint', url: 'https://example.com/api/unread?x=1', method: 'GET', field: 'unreadCount' };
    const saved = remoteMcpInput({ ...checking(check), token: 'x' });
    expect(saved.wake.check).toEqual(check);
    expect(saved).not.toHaveProperty('token');
  });
});

describe('parseRemoteMcpArgs', () => {
  it('takes an object or nothing', () => {
    expect(parseRemoteMcpArgs(' ')).toEqual({});
    expect(parseRemoteMcpArgs('{"limit":5}')).toEqual({ limit: 5 });
    for (const json of ['[1]', '5', 'null', '{']) expect(() => parseRemoteMcpArgs(json)).toThrow('JSON');
  });
});
