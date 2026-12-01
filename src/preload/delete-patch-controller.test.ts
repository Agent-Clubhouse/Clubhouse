import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../shared/__test-utils__/delete-patch-fixture';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
beforeEach(() => { vi.mocked(ipcRenderer.invoke).mockResolvedValue('inert reply'); });
it('carries the selected host/exact choices for preparation and only original ID for submission/status', async () => {
  const bridge = annexClient.annexClient, preview = deletePatchPreviewFixture();
  await bridge.deletePatchSupport('original-host'); await bridge.deletePatchPrepare('original-host', preview.selection, preview.commandId);
  await bridge.deletePatchSubmit('original-host', preview.commandId); await bridge.deletePatchStatus('original-host', preview.commandId);
  expect(ipcRenderer.invoke).toHaveBeenCalledTimes(4); expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.ANNEX_CLIENT.DELETE_PATCH_SUPPORT, 'original-host'], [IPC.ANNEX_CLIENT.DELETE_PATCH_PREPARE, 'original-host', preview.selection, preview.commandId],
    [IPC.ANNEX_CLIENT.DELETE_PATCH_SUBMIT, 'original-host', preview.commandId], [IPC.ANNEX_CLIENT.DELETE_PATCH_STATUS, 'original-host', preview.commandId],
  ]);
});
it('carries an original artifact ref for read or explicit Save, never bytes, a destination or supplied owner', async () => {
  const bridge = annexClient.annexClient, artifact = deletePatchOutcomeFixture().artifacts[0].artifact;
  await bridge.deletePatchRead('host', 'original-intent', artifact, 32, 64); await bridge.deletePatchSave('host', 'original-intent', artifact);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([[IPC.ANNEX_CLIENT.DELETE_PATCH_READ, 'host', 'original-intent', artifact, 32, 64], [IPC.ANNEX_CLIENT.DELETE_PATCH_SAVE, 'host', 'original-intent', artifact]]);
});
