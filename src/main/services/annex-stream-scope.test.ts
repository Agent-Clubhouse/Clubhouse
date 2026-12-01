import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { AnnexStreamScopes } from './annex-stream-scope';
it('binds a capability to the exact original socket and owner', () => {
  const scopes = new AnnexStreamScopes<EventEmitter>(), a = new EventEmitter(), b = new EventEmitter();
  const tokenA = scopes.issue(a, 'owner', () => {}), tokenB = scopes.issue(b, 'owner', () => {});
  expect(scopes.capture(tokenA, 'owner').socket).toBe(a); expect(scopes.capture(tokenB, 'owner').socket).toBe(b);
  expect(() => scopes.capture(tokenA, 'other-owner')).toThrow('retired'); scopes.clear();
});
it('retires callbacks immediately on close, never accepts a token on a replacement socket', () => {
  const scopes = new AnnexStreamScopes<EventEmitter>(), a = new EventEmitter(), retired = vi.fn();
  const token = scopes.issue(a, 'owner', () => {}), capture = scopes.capture(token, 'owner'); capture.onRetired(retired);
  a.emit('close'); expect(retired).toHaveBeenCalledTimes(1); expect(() => capture.current()).toThrow('retired');
  scopes.issue(new EventEmitter(), 'owner', () => {}); expect(() => scopes.capture(token, 'owner')).toThrow('retired'); scopes.clear();
});
it('revalidates pairing/server witnesses and cleans all retired scopes without another request', () => {
  const scopes = new AnnexStreamScopes<EventEmitter>(), clean = vi.fn(); let current = true;
  for (let i = 0; i < 3; i++) { const token = scopes.issue(new EventEmitter(), 'owner', () => { if (!current) throw new Error('retired'); }); scopes.capture(token, 'owner').onRetired(clean); }
  current = false; scopes.revalidate(); expect(clean).toHaveBeenCalledTimes(3); scopes.clear();
});
it('detaches a disposed listener and retires old capabilities on a same-socket reissue', () => {
  const scopes = new AnnexStreamScopes<EventEmitter>(), a = new EventEmitter(), listener = vi.fn();
  const old = scopes.issue(a, 'owner', () => {}); scopes.capture(old, 'owner').onRetired(listener)();
  scopes.issue(a, 'owner', () => {}); expect(listener).not.toHaveBeenCalled(); expect(() => scopes.capture(old, 'owner')).toThrow('retired'); scopes.clear();
});
