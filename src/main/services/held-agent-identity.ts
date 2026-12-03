/** Primary-only identity evidence. Never loads, recovers or writes settings. */
import { createHash } from 'crypto';
import { canonical } from '../../shared/canonical';
import type { DurableAgentConfig } from '../../shared/types';
import { readReadOnlyLaunchAgentPrimary } from './read-only-agent-target-witness';
export interface HeldAgentIdentity { projectPath: string; identity: string; namespace: string }
export const heldAgentIdentityKey = (config: Readonly<DurableAgentConfig>): string => createHash('sha256').update(canonical([config.id, config.createdAt, config.worktreePath, config.creation, config.disposedAt])).digest('hex');
export function readHeldAgentIdentity(projectPath: string, agentId: string): HeldAgentIdentity | null {
  const read = readReadOnlyLaunchAgentPrimary(projectPath);
  if (!read.rootNamespace || !Array.isArray(read.raw)) return null;
  const matches = read.raw.filter(row => row && typeof row === 'object' && !Array.isArray(row) && row.id === agentId);
  return matches.length === 1 && typeof matches[0].name === 'string' && !matches[0].disposedAt
    ? { projectPath, identity: heldAgentIdentityKey(matches[0]), namespace: read.rootNamespace } : null;
}
