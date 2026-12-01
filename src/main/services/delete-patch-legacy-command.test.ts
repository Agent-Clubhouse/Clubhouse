import { describe, expect, it, vi } from 'vitest';
import { parseMobileCommand } from './mobile-control';

/** Exact new wire is refused while mutation dispatch/capability release is still held. Viewer support does not admit it. */
describe('legacy host rejects the distinct deleteWithPatch operation', () => {
  it.each([{ viewerFeatures: [] }, { viewerFeatures: ['delete-review-mode'] }])('never falls through to delete, including viewer-only features $viewerFeatures', ({ viewerFeatures }) => {
    const effects = { deleteAgent: vi.fn(), publishPatch: vi.fn() };
    const hello = { features: viewerFeatures };
    expect(hello.features).not.toContain('delete-save-patch');
    const wire = { version: 1, type: 'agent.deleteWithPatch', commandId: 'new-patch-intent', epoch: 'original-host-epoch',
      projectId: 'registered-project', agentId: 'reviewed-agent', helpers: 'keep', force: false, reviewId: 'host-issued-review', reviewedDigest: 'a'.repeat(64) };
    expect(() => {
      const parsed = parseMobileCommand(wire);
      // Dispatch is downstream of the actual strict host parser, never a fallback.
      effects.deleteAgent(parsed);
    }).toThrow('invalid_command');
    expect(effects.deleteAgent).not.toHaveBeenCalled();
    expect(effects.publishPatch).not.toHaveBeenCalled();
    expect(wire.type).toBe('agent.deleteWithPatch');
  });
});
