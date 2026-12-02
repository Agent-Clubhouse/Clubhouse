/** Private post-stop metadata comparison. Never changes a review, owner or original target. */
import type { DurableAgentConfig } from '../../shared/types';
import { canonical } from '../../shared/canonical';
export interface StoppedPatchTarget { projectPath: string; agentId: string }
export interface PatchExitInventory { projectPath: string; agents: readonly DurableAgentConfig[] }
const fail = (): never => { throw new Error('patch_stopped_rows_changed'); };
/** Only a main-owned positive original stop may explain exit bookkeeping and its evidenced resume pointer. */
export function compareStoppedPatchRows(originals: readonly PatchExitInventory[], actual: readonly PatchExitInventory[], stopped: readonly StoppedPatchTarget[]): PatchExitInventory[] {
  if (originals.length > 31 || actual.length !== originals.length || stopped.length > 8
    || originals.reduce((count, row) => count + row.agents.length, 0) > 5_000
    || Buffer.byteLength(JSON.stringify(actual)) > 8 * 1024 ** 2) fail();
  if (actual.some(project => !project || !Array.isArray(project.agents))) fail();
  const known = new Set(stopped.map(row => canonical([row.projectPath, row.agentId])));
  if (known.size !== stopped.length || stopped.some(target => !originals.some(project => project.projectPath === target.projectPath && project.agents.some(row => row.id === target.agentId)))) fail();
  const strip = (row: DurableAgentConfig) => { const copy = { ...row }; delete copy.lastSleep; delete copy.sessionHistory; delete copy.lastSessionId; return copy; };
  for (const [index, before] of originals.entries()) {
    const next = actual[index];
    if (!next || next.projectPath !== before.projectPath || next.agents.length !== before.agents.length) fail();
    for (const [position, row] of before.agents.entries()) {
      const value = next.agents[position];
      if (value && known.has(canonical([before.projectPath, row.id])) && value.lastSessionId !== row.lastSessionId && value.lastSessionId != null) {
        const pointer = value.lastSessionId, entries = value.sessionHistory?.filter(entry => entry.sessionId === pointer) ?? [];
        const previous = row.sessionHistory?.find(entry => entry.sessionId === pointer);
        if (!pointer || entries.length !== 1 || value.quarantinedSessionIds?.includes(pointer)
          || previous && !(Date.parse(entries[0].lastActiveAt) > Date.parse(previous.lastActiveAt))) fail();
      }
      if (!value || value.id !== row.id || canonical(known.has(canonical([before.projectPath, row.id])) ? strip(value) : value)
        !== canonical(known.has(canonical([before.projectPath, row.id])) ? strip(row) : row)) fail();
    }
  }
  return structuredClone(actual) as PatchExitInventory[];
}
