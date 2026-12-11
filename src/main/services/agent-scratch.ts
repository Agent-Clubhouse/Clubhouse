import * as path from 'path';
import { getBaseDirPath } from './base-dir';

/**
 * Where an agent puts temporary git worktrees (#5269): `<base>/scratch/<agentId>`.
 * Disposing a helper checks and removes the ones in here, and no others. Null
 * for an id that can't safely name a folder. Not created here: `git worktree
 * add` makes it.
 */
export function agentScratchDir(agentId: string): string | null {
  return /^[A-Za-z0-9_-]+$/.test(agentId) ? path.join(getBaseDirPath(), 'scratch', agentId) : null;
}
