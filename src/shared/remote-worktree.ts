import type { GitWorktreeEntry } from './types';

/** Stable opaque host-derived worktree selector key (#4669). */
export const REMOTE_WORKTREE_ID_RE = /^wt_[0-9a-f]{24}$/;

export function isValidRemoteWorktreeId(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_WORKTREE_ID_RE.test(value);
}

/** A host's worktree as a paired controller lists it (#4669). */
export interface RemoteWorktreeEntry extends GitWorktreeEntry {
  /** Stable host-derived selector id for targeting this worktree (owned or unowned). */
  worktreeId?: string;
  /** Host-redacted display path (home directory replaced with `~`). */
  displayPath?: string;
  /** True when this entry is the registered project's main repository worktree. */
  isMain?: boolean;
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
