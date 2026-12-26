import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HandoffArtifactHostBindings, HandoffHostBindings } from './handoff-route-registry';

function hostBindings(): HandoffHostBindings {
  return {
    receiveNetworkHandoff: vi.fn(),
    receiveHandoffTransfer: vi.fn(),
    readHandoffState: vi.fn(),
    localHandoffAgent: vi.fn(),
    readHandoffTargets: vi.fn(),
  };
}

function artifactBindings(): HandoffArtifactHostBindings {
  return { artifactHost: vi.fn() };
}

// Comparing the references directly keeps failure formatting from probing unrelated exports on a mock.
function expectSameBindings<T extends HandoffHostBindings | HandoffArtifactHostBindings>(actual: T, expected: T) {
  expect(Object.is(actual, expected)).toBe(true);
}

async function freshRegistry() {
  vi.resetModules();
  // Both real hosts register themselves on import. Track module loads separately from handler calls.
  const loadHost = vi.fn(hostBindings);
  const loadArtifacts = vi.fn(artifactBindings);
  vi.doMock('./handoff-host', loadHost);
  vi.doMock('./handoff-artifact-host', loadArtifacts);
  const registry = await import('./handoff-route-registry');
  return { registry, loadHost, loadArtifacts };
}

afterEach(() => {
  vi.doUnmock('./handoff-host');
  vi.doUnmock('./handoff-artifact-host');
});

describe('handoff route registry', () => {
  it('lazily loads only the requested host and returns its module', async () => {
    const { registry, loadHost, loadArtifacts } = await freshRegistry();
    expect(loadHost).not.toHaveBeenCalled();
    expect(loadArtifacts).not.toHaveBeenCalled();

    const host = await registry.loadHandoffHost();
    expect(loadHost).toHaveBeenCalledOnce();
    expect(loadArtifacts).not.toHaveBeenCalled();
    expectSameBindings(host, await import('./handoff-host'));

    const artifacts = await registry.loadHandoffArtifactHost();
    expect(loadArtifacts).toHaveBeenCalledOnce();
    expectSameBindings(artifacts, await import('./handoff-artifact-host'));
  });

  it('uses registered handoff bindings while artifacts still fall back', async () => {
    const { registry, loadHost, loadArtifacts } = await freshRegistry();
    const host = hostBindings();
    registry.registerHandoffHostBindings(host);
    expectSameBindings(await registry.loadHandoffHost(), host);
    expect(loadArtifacts).not.toHaveBeenCalled();

    const artifacts = await registry.loadHandoffArtifactHost();
    expect(loadArtifacts).toHaveBeenCalledOnce();
    expectSameBindings(artifacts, await import('./handoff-artifact-host'));
    expect(loadHost).not.toHaveBeenCalled();
  });

  it('uses registered artifact bindings while handoffs still fall back', async () => {
    const { registry, loadHost, loadArtifacts } = await freshRegistry();
    const artifacts = artifactBindings();
    registry.registerHandoffArtifactHostBindings(artifacts);
    expectSameBindings(await registry.loadHandoffArtifactHost(), artifacts);
    expect(loadHost).not.toHaveBeenCalled();

    const host = await registry.loadHandoffHost();
    expect(loadHost).toHaveBeenCalledOnce();
    expectSameBindings(host, await import('./handoff-host'));
    expect(loadArtifacts).not.toHaveBeenCalled();
  });

  it('replaces each registration independently without importing either host', async () => {
    const { registry, loadHost, loadArtifacts } = await freshRegistry();
    const host = hostBindings();
    const artifacts = artifactBindings();
    registry.registerHandoffHostBindings(host);
    registry.registerHandoffArtifactHostBindings(artifacts);
    expectSameBindings(await registry.loadHandoffHost(), host);
    expectSameBindings(await registry.loadHandoffArtifactHost(), artifacts);

    const nextHost = hostBindings();
    registry.registerHandoffHostBindings(nextHost);
    expectSameBindings(await registry.loadHandoffHost(), nextHost);
    expectSameBindings(await registry.loadHandoffArtifactHost(), artifacts);

    const nextArtifacts = artifactBindings();
    registry.registerHandoffArtifactHostBindings(nextArtifacts);
    expectSameBindings(await registry.loadHandoffHost(), nextHost);
    expectSameBindings(await registry.loadHandoffArtifactHost(), nextArtifacts);
    expect(loadHost).not.toHaveBeenCalled();
    expect(loadArtifacts).not.toHaveBeenCalled();
  });

  it('keeps registrations local to a desktop module graph', async () => {
    const { registry: first } = await freshRegistry();
    const host = hostBindings();
    const artifacts = artifactBindings();
    first.registerHandoffHostBindings(host);
    first.registerHandoffArtifactHostBindings(artifacts);

    const { registry: second } = await freshRegistry();
    second.registerHandoffHostBindings(hostBindings());
    second.registerHandoffArtifactHostBindings(artifactBindings());
    expectSameBindings(await first.loadHandoffHost(), host);
    expectSameBindings(await first.loadHandoffArtifactHost(), artifacts);
  });
});
