import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitAgentArtifactChange, onAgentArtifactChange, type AgentArtifactChange } from './change-signal';

const unsubscribes: Array<() => void> = [];

function sampleChange(artifactId = 'art-1'): AgentArtifactChange {
  return {
    action: 'published',
    artifactId,
    agentId: 'agent-1',
    projectId: 'proj-1',
    title: 'Report',
    version: 1,
    latestVersion: 1,
    versions: [1],
    digest: 'sha256',
    bytes: 42,
    fileCount: 1,
    createdAt: 1000,
    dataRevision: 0,
    clearGeneration: 0,
  };
}

afterEach(() => {
  for (const off of unsubscribes.splice(0)) off();
});

describe('agent-artifact change-signal', () => {
  it('skips describe when no listeners are subscribed', () => {
    const describeFn = vi.fn(() => sampleChange());
    emitAgentArtifactChange(describeFn);
    expect(describeFn).not.toHaveBeenCalled();
  });

  it('delivers changes until unsubscribed and ignores undefined descriptions', () => {
    const seen: AgentArtifactChange[] = [];
    const off = onAgentArtifactChange((change) => seen.push(change));
    unsubscribes.push(off);

    emitAgentArtifactChange(() => undefined);
    expect(seen).toEqual([]);

    const change = sampleChange('art-1');
    emitAgentArtifactChange(() => change);
    expect(seen).toEqual([change]);

    off();
    emitAgentArtifactChange(() => sampleChange('art-2'));
    expect(seen).toEqual([change]);
  });

  it('swallows errors thrown by describe without failing the caller', () => {
    const listener = vi.fn();
    unsubscribes.push(onAgentArtifactChange(listener));

    expect(() => emitAgentArtifactChange(() => { throw new Error('describe boom'); })).not.toThrow();
    expect(listener).not.toHaveBeenCalled();
  });

  it('isolates a throwing listener so remaining listeners still receive the change', () => {
    const second = vi.fn();
    unsubscribes.push(onAgentArtifactChange(() => { throw new Error('listener boom'); }));
    unsubscribes.push(onAgentArtifactChange(second));

    const change = sampleChange('art-isolated');
    expect(() => emitAgentArtifactChange(() => change)).not.toThrow();
    expect(second).toHaveBeenCalledExactlyOnceWith(change);
  });
});
