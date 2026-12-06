import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type {
  CreateScribeBriefInput,
  ExtendScribeUiInput,
  ScribeClearStorageInput,
  ScribeClearStorageResult,
  ScribeExampleBriefView,
  ScribeOverview,
  ScribePruneStorageInput,
  ScribePruneStorageResult,
  ScribeSettingsPatch,
  ScribeSettingsView,
  StartScribeUiInput,
  UpdateFindingUiInput,
  UpdateScribeBriefPatch,
  UpdateScribeUiPatch,
} from '../shared/scribe-ui';

export const scribe = {
  scribe: {
    getOverview: (): Promise<ScribeOverview> => ipcRenderer.invoke(IPC.SCRIBE.GET_OVERVIEW),
    updateSettings: (patch: ScribeSettingsPatch): Promise<ScribeSettingsView> =>
      ipcRenderer.invoke(IPC.SCRIBE.UPDATE_SETTINGS, patch),
    pruneStorage: (input: ScribePruneStorageInput): Promise<ScribePruneStorageResult> =>
      ipcRenderer.invoke(IPC.SCRIBE.PRUNE_STORAGE, input),
    clearStorage: (input: ScribeClearStorageInput): Promise<ScribeClearStorageResult> =>
      ipcRenderer.invoke(IPC.SCRIBE.CLEAR_STORAGE, input),
    start: (input: StartScribeUiInput): Promise<ScribeOverview> =>
      ipcRenderer.invoke(IPC.SCRIBE.START, input),
    update: (scribeId: string, patch: UpdateScribeUiPatch): Promise<ScribeOverview> =>
      ipcRenderer.invoke(IPC.SCRIBE.UPDATE, scribeId, patch),
    extend: (scribeId: string, input: ExtendScribeUiInput): Promise<ScribeOverview> =>
      ipcRenderer.invoke(IPC.SCRIBE.EXTEND, scribeId, input),
    stop: (scribeId: string): Promise<ScribeOverview> =>
      ipcRenderer.invoke(IPC.SCRIBE.STOP, scribeId),
    updateFinding: (findingId: string, input: UpdateFindingUiInput): Promise<ScribeOverview> =>
      ipcRenderer.invoke(IPC.SCRIBE.UPDATE_FINDING, findingId, input),
    createBrief: (input: CreateScribeBriefInput): Promise<ScribeExampleBriefView> =>
      ipcRenderer.invoke(IPC.SCRIBE.CREATE_BRIEF, input),
    updateBrief: (id: string, patch: UpdateScribeBriefPatch): Promise<ScribeExampleBriefView> =>
      ipcRenderer.invoke(IPC.SCRIBE.UPDATE_BRIEF, id, patch),
    duplicateBrief: (sourceId: string, newTitle?: string): Promise<ScribeExampleBriefView> =>
      ipcRenderer.invoke(IPC.SCRIBE.DUPLICATE_BRIEF, sourceId, newTitle),
    deleteBrief: (id: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.SCRIBE.DELETE_BRIEF, id),
    resetBriefs: (): Promise<ScribeExampleBriefView[]> =>
      ipcRenderer.invoke(IPC.SCRIBE.RESET_BRIEFS),
    onChanged: (callback: () => void): (() => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.SCRIBE.CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.SCRIBE.CHANGED, listener); };
    },
  },
};
