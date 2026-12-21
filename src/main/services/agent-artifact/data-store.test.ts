import { describe, expect, it, vi } from 'vitest';
import { AgentArtifactDataStore, AgentArtifactRateBudget, type ArtifactDataCheckpoint } from './data-store';
import { AGENT_ARTIFACT_CAPS as CAPS, type ArtifactJson, type AgentArtifactDelta } from '../../../shared/agent-artifact-types';

describe('host-authoritative artifact data', () => {
  it('advances only the key read by the agent, including deletion tombstones', () => {
    const store = new AgentArtifactDataStore();
    store.set('a', 1); store.set('b', 2);
    expect(store.get('a', true).revision).toBe(1);
    expect(store.diff().changes.map(row => row.key)).toEqual(['b']);
    store.list(); store.get('b');
    expect(store.diff().changes.map(row => row.key)).toEqual(['b']);
    store.get('b', true); expect(store.dirty).toBe(false);
    store.delete('a'); expect(store.diff().changes).toEqual([{ key: 'a', revision: 3, deleted: true }]);
    store.get('a', true); expect(store.dirty).toBe(false);
    store.set('b', 3); expect(store.diff().changes.map(row => row.key)).toEqual(['b']);
  });
  it('checkpoints atomically and refuses a failed durable write without publishing', () => {
    let checkpoint: ArtifactDataCheckpoint | undefined;
    const persist = vi.fn((next: ArtifactDataCheckpoint) => { checkpoint = next; });
    const store = new AgentArtifactDataStore(persist); store.set('a', { safe: 1 });
    persist.mockImplementationOnce(() => { throw new Error('disk'); });
    expect(() => store.set('a', 2)).toThrow('disk'); expect(store.get('a').value).toEqual({ safe: 1 });
    expect(store.dataRevision).toBe(1);
    expect(new AgentArtifactDataStore(undefined, checkpoint).get('a').value).toEqual({ safe: 1 });
  });
  it('enforces the 5 MiB aggregate cap and serializes competing writes', async () => {
    const store = new AgentArtifactDataStore();
    const value = 'x'.repeat(250000);
    const results = await Promise.allSettled(Array.from({ length: 24 }, (_, i) => Promise.resolve().then(() => store.set(`key-${i}`, value))));
    expect(results.some(result => result.status === 'rejected')).toBe(true);
    expect(store.bytes).toBeLessThanOrEqual(CAPS.storeBytes);
    const successes = results.filter(result => result.status === 'fulfilled').length;
    expect(store.dataRevision).toBe(successes);
    expect(store.list('', '', 128).keys).toHaveLength(successes);
  });
  it('bounds keys, tombstones, nesting, values and rejects prototype pollution', () => {
    const store = new AgentArtifactDataStore();
    for (const key of ['__proto__', 'constructor', 'prototype', 'é'.repeat(129)]) expect(() => store.set(key, 1)).toThrow();
    expect(() => store.set('a', JSON.parse('{"nested":{"__proto__":1}}') as ArtifactJson)).toThrow();
    expect(() => store.set('a', 'x'.repeat(CAPS.valueBytes))).toThrow();
    let deep: ArtifactJson = 1;
    for (let i = 0; i < 32; i++) deep = [deep];
    store.set('deep', deep); expect(() => store.set('deep', [deep])).toThrow();
    for (let i = 0; i < 1023; i++) store.delete(`key-${i}`);
    expect(() => store.set('extra', 1)).toThrow('quota');
    expect(store.dataRevision).toBe(1024);
  });
  it('lists metadata in bounded pages without acknowledging values', () => {
    const store = new AgentArtifactDataStore();
    for (let i = 0; i < 200; i++) store.set(`k${String(i).padStart(3, '0')}`, i);
    const first = store.list('k'); expect(first.keys).toHaveLength(128); expect(first.cursor).toBe('k127');
    expect(store.list('k', first.cursor!).keys).toHaveLength(72);
    expect(store.diff().changes).toHaveLength(200);
    expect(() => store.list('', '', 129)).toThrow();
  });
  it('Clear invalidates queued subscribers, resets quota and records a dirty generation', async () => {
    const store = new AgentArtifactDataStore(), events: AgentArtifactDelta[] = [];
    store.subscribe(delta => events.push(delta)); store.set('a', 1); store.clear(); await Promise.resolve();
    expect(events).toEqual([]); expect(store.get('a').exists).toBe(false);
    expect(store.clearGeneration).toBe(1); expect(store.dataRevision).toBe(2); expect(store.dirty).toBe(true);
    expect(store.diff()).toEqual({ dataRevision: 2, clearGeneration: 1, cleared: true, changes: [] });
    store.get('missing', true); expect(store.dirty).toBe(false);
    store.set('b', 2); await Promise.resolve(); expect(events).toEqual([]);
  });
  it('coalesces deltas and resets on gaps/overflow without full values', async () => {
    const store = new AgentArtifactDataStore(), events: AgentArtifactDelta[] = [];
    store.subscribe(delta => events.push(delta));
    store.set('a', 'secret'); store.set('a', 'new'); await Promise.resolve();
    expect(events).toEqual([{ fromRevision: 0, dataRevision: 2, clearGeneration: 0, reset: false, keys: [{ key: 'a', revision: 2, deleted: false }] }]);
    for (let i = 0; i < 65; i++) store.set(`k${i}`, i);
    await Promise.resolve(); expect(events[1].reset).toBe(true); expect(events[1].keys).toEqual([]);
    const stops = Array.from({ length: 15 }, () => store.subscribe(() => {}));
    expect(() => store.subscribe(() => {})).toThrow('subscriber'); stops.forEach(stop => stop());
  });
  it('limits principal/artifact/host rates, concurrency and limiter cardinality', () => {
    let now = 0; const budget = new AgentArtifactRateBudget(() => now);
    const leases = Array.from({ length: 8 }, () => budget.enter('a', 'g'));
    expect(() => budget.enter('a', 'g')).toThrow('rate'); leases.forEach(release => release());
    now = 1000;
    for (let i = 0; i < 64; i++) budget.enter('a', 'g')();
    expect(() => budget.enter('a', 'g')).toThrow('rate');
    now = 2000;
    for (let i = 0; i < 256; i++) budget.enter('a', `g${i}`)();
    expect(() => budget.enter('a', 'new')).toThrow('rate');
    now = 3000;
    for (let i = 0; i < 1024; i++) budget.enter(`a${i}`, `h${i}`)();
    expect(() => budget.enter('another', 'another')).toThrow('rate');
  });
});
