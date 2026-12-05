import { create } from 'zustand';

export interface FilePreviewTarget {
  path: string;
  line?: number;
  col?: number;
  /** A remote chat's agent (`remote||…`): the file is read on its host (#4668), never here. */
  agentId?: string;
}

interface FilePreviewState {
  target: FilePreviewTarget | null;
  open: (path: string, line?: number, col?: number, agentId?: string) => void;
  close: () => void;
}

/** Explicit user file viewing, independent of the active project or agent. */
export const useFilePreviewStore = create<FilePreviewState>((set) => ({
  target: null,
  open: (path, line, col, agentId) => set({ target: { path, line, col, ...(agentId && { agentId }) } }),
  close: () => set({ target: null }),
}));
