import type { GitWorktreeEntry } from './types';

/** A host's worktree as a paired controller lists it (#4669). */
export interface RemoteWorktreeEntry extends GitWorktreeEntry {
  /** The host agent that owns this worktree; its terminal and files requests name it. */
  agentId?: string;
  /** The folder as the host has it registered for that agent. */
  agentRoot?: string;
}

/** Bounded remote git list reply carrying whether the host capped items or bytes (#4669). */
export interface RemoteGitListResult<T> {
  entries: T[];
  truncated: boolean;
}
