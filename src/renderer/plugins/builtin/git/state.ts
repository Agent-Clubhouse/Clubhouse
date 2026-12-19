/**
 * Shared module-level state for the git plugin.
 *
 * SidebarPanel and MainPanel are rendered in separate React trees,
 * so we use a lightweight pub/sub to coordinate shared state.
 */

import type { GitInfo, GitLogEntry, GitCommitFileEntry } from '../../../../shared/types';

export interface GitPluginState {
  // Data
  gitInfo: GitInfo | null;
  commitLog: GitLogEntry[];
  selectedCommitFiles: GitCommitFileEntry[];
  /** The selected commit's file list couldn't be read. */
  selectedCommitUnreadable: boolean;

  // UI
  selectedFile: string | null;
  selectedCommit: string | null;
  commitMessage: string;
  expandedSections: Record<string, boolean>;
}

const defaultState: GitPluginState = {
  gitInfo: null,
  commitLog: [],
  selectedCommitFiles: [],
  selectedCommitUnreadable: false,
  selectedFile: null,
  selectedCommit: null,
  commitMessage: '',
  expandedSections: { staged: true, unstaged: true, untracked: true, branches: false, log: true, stash: false },
};

export function createGitState() { return {
  ...defaultState,
  listeners: new Set<() => void>(),

  setGitInfo(info: GitInfo | null): void {
    this.gitInfo = info;
    this.notify();
  },

  setCommitLog(log: GitLogEntry[]): void {
    this.commitLog = log;
    this.notify();
  },

  setSelectedCommitFiles(files: GitCommitFileEntry[], unreadable = false): void {
    this.selectedCommitFiles = files;
    this.selectedCommitUnreadable = unreadable;
    this.notify();
  },

  setSelectedFile(file: string | null): void {
    this.selectedFile = file;
    this.notify();
  },

  setSelectedCommit(hash: string | null): void {
    this.selectedCommit = hash;
    this.notify();
  },

  setCommitMessage(message: string): void {
    this.commitMessage = message;
    this.notify();
  },

  toggleSection(section: string): void {
    this.expandedSections = {
      ...this.expandedSections,
      [section]: !this.expandedSections[section],
    };
    this.notify();
  },

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  },

  notify(): void {
    for (const fn of this.listeners) {
      fn();
    }
  },

  reset(): void {
    // Reset data/UI state but keep listeners: components subscribe via
    // useSyncExternalStore on mount and don't re-subscribe afterwards, so
    // clearing listeners here would leave any still-mounted panel frozen
    // (no re-render on subsequent updates).
    Object.assign(this, defaultState);
    this.notify();
  },
}; }

export const gitState = createGitState();
let selected: { key: string; state: typeof gitState } | undefined;
export function gitStateFor(key: string): typeof gitState {
  if (selected?.key !== key) selected = { key, state: createGitState() };
  return selected.state;
}

export const gitWorktreeSelection = {
  byProject: new Map<string, string | null>(),
  listeners: new Set<() => void>(),

  get(projectId: string | undefined): string | null {
    if (!projectId) return null;
    return this.byProject.get(projectId) ?? null;
  },

  set(projectId: string, worktreeId: string | null): void {
    const next = worktreeId || null;
    if ((this.byProject.get(projectId) ?? null) === next) return;
    if (next === null) this.byProject.delete(projectId);
    else this.byProject.set(projectId, next);
    for (const fn of this.listeners) fn();
  },

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  },

  reset(): void {
    this.byProject.clear();
    for (const fn of this.listeners) fn();
  },
};

export function resetScopedGitState(): void {
  selected?.state.reset();
  selected = undefined;
  gitWorktreeSelection.reset();
}
