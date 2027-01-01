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
  /** Shown, or kept mounted but put away by the rail's Preview item. */
  visible: boolean;
  /** The panel is covering the page (narrow window) rather than docked beside it. */
  drawer: boolean;
  /** Hide or show the open preview without closing it. */
  toggle: () => void;
  open: (path: string, line?: number, col?: number, agentId?: string, selectedPath?: string) => void;
  close: () => void;
}

/** Explicit user file viewing, independent of the active project or agent. */
export const useFilePreviewStore = create<FilePreviewState>((set) => ({
  target: null,
  visible: false,
  drawer: false,
  toggle: () => set((s) => ({ visible: s.target !== null && !s.visible })),
  open: (path, line, col, agentId, selectedPath) => set({
    visible: true,
    target: { path, line, col, ...(agentId && { agentId }), ...(selectedPath && { selectedPath }) },
  }),
  close: () => set({ target: null, visible: false, drawer: false }),
}));
