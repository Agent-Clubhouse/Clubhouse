import { describe, expect, it } from 'vitest';
import { HookCallbackChannelGeneration } from './plugin-hook-channel';

describe('host-only callback channel generations', () => {
  it('changes generation on credential rotation without putting the credential in returned material', () => {
    let nonce = 'private-callback-canary';
    const channel = new HookCallbackChannelGeneration(() => nonce), before = channel.current('agent');
    expect(channel.current('agent')).toBe(before); expect(before).not.toContain(nonce);
    nonce = 'rotated-private-callback';
    const after = channel.current('agent'); expect(after).not.toBe(before); expect(after).not.toContain(nonce);
  });
  it('invalidates start/stop/toggle channel changes and remains independent of other target lookups', () => {
    const channel = new HookCallbackChannelGeneration(id => `${id}-nonce`), first = channel.current('agent');
    channel.current('other'); expect(channel.current('agent')).toBe(first);
    channel.advance(); expect(channel.current('agent')).not.toBe(first);
  });
  it('bounds host-only credential witnesses and never resurrects an evicted generation', () => {
    const channel = new HookCallbackChannelGeneration(() => undefined), first = channel.current('agent');
    for (let i = 0; i < 256; i++) channel.current(`other-${i}`);
    expect(channel.current('agent')).not.toBe(first);
  });
});
