import { describe, expect, it, vi } from 'vitest';
import { parseMobileCommand } from './mobile-control';
import { DeletePatchReceiptDispatcher, deletePatchExecutorEnabled } from './delete-patch-receipt';
import type { DeletePatchReceiptCommand } from '../../shared/delete-patch-command';
import { parseMobileCommand as parseFrozenLegacyCommand } from './provider-control-v1-host.fixture';

/** Prior actual old-parser proof is frozen at 2edf36e80. Current schema is registered; production execution remains held. */
describe('dedicated deleteWithPatch never falls through to legacy deletion', () => {
  it.each([{ viewerFeatures: [] }, { viewerFeatures: ['delete-review-mode'] }])('never executes while held, including viewer-only features $viewerFeatures', async ({ viewerFeatures }) => {
    const effects = { deleteAgent: vi.fn(), publishPatch: vi.fn() };
    const hello = { features: viewerFeatures };
    expect(hello.features).not.toContain('delete-save-patch');
    const wire = { version: 1, type: 'agent.deleteWithPatch', commandId: 'new-patch-intent', epoch: 'original-host-epoch',
      projectId: 'registered-project', agentId: 'reviewed-agent', helpers: 'keep', force: false, reviewId: 'host-issued-review', reviewedDigest: 'a'.repeat(64) };
    const parsed = parseMobileCommand(wire) as DeletePatchReceiptCommand;
    expect(() => parseFrozenLegacyCommand(wire)).toThrow('invalid_command'); // Actual frozen validator body, not a second model/parser.
    const dispatcher = new DeletePatchReceiptDispatcher({ epoch: () => wire.epoch, enabled: deletePatchExecutorEnabled,
      host: { submit: async () => { effects.deleteAgent(); return { state: 'completed', artifacts: [] }; }, status: async () => ({ state: 'unknown', artifacts: [] }) } });
    await expect(dispatcher.submit({ owner: { host: 'host', requester: 'person', pairing: 'original' }, current: () => {} }, parsed, viewerFeatures, () => {})).rejects.toThrow('executor_unavailable');
    expect(effects.deleteAgent).not.toHaveBeenCalled();
    expect(effects.publishPatch).not.toHaveBeenCalled();
    expect(wire.type).toBe('agent.deleteWithPatch');
  });
});
