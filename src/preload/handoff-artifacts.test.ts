import { expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn(async () => 'bounded-response'), on: vi.fn(), removeListener: vi.fn() } }));
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { project } from './project';
it('uses only the human artifact IPCs with metadata/references only, no native paths or actor grant', async () => {
  const ref = 'a'.repeat(64), machine = Array(32).fill('bb').join(':'), id = '11111111-1111-4111-8111-111111111111';
  await project.project.pickHandoffArtifact({ action: 'pick' }); await project.project.pickHandoffArtifact({ action: 'offer', reference: ref, machine }); await project.project.pickHandoffArtifact({ action: 'cancel', reference: ref });
  await project.project.listHandoffArtifactOffers(); await project.project.listHandoffArtifactOffers(id); await project.project.saveHandoffArtifact({ action: 'save', id }); await project.project.saveHandoffArtifact({ action: 'cancel', id }); await project.project.previewHandoffArtifact({ id });
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.PROJECT.PICK_HANDOFF_ARTIFACT, { action: 'pick' }], [IPC.PROJECT.PICK_HANDOFF_ARTIFACT, { action: 'offer', reference: ref, machine }], [IPC.PROJECT.PICK_HANDOFF_ARTIFACT, { action: 'cancel', reference: ref }],
    [IPC.PROJECT.LIST_HANDOFF_ARTIFACT_OFFERS, undefined], [IPC.PROJECT.LIST_HANDOFF_ARTIFACT_OFFERS, id], [IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, { action: 'save', id }], [IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, { action: 'cancel', id }], [IPC.PROJECT.PREVIEW_HANDOFF_ARTIFACT, { id }],
  ]);
});
