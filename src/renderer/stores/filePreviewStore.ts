import { create } from 'zustand';

export interface FilePreviewTarget {
  path: string;
  /** Original local selection, retained alongside the path resolved by the file-link reader. */
  selectedPath?: string;
  line?: number;
  col?: number;
  /** A remote chat's agent (`remote||…`): the file is read on its host (#4668), never here. */
  agentId?: string;
}

interface FilePreviewState {
  target: FilePreviewTarget | null;
  open: (path: string, line?: number, col?: number, agentId?: string, selectedPath?: string) => void;
  close: () => void;
}

/** Explicit user file viewing, independent of the active project or agent. */
export const useFilePreviewStore = create<FilePreviewState>((set) => ({
  target: null,
  open: (path, line, col, agentId, selectedPath) => set({
    target: { path, line, col, ...(agentId && { agentId }), ...(selectedPath && { selectedPath }) },
  }),
  close: () => set({ target: null }),
}));
