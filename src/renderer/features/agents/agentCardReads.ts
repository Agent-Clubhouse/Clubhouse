import type { DurableAgentConfig } from '../../../shared/types';

/**
 * Cards mounted or refreshed together can ask for the same data dozens of
 * times. Share only requests made before the read starts. A later refresh
 * always gets a new read, even if the first one is still in flight.
 */
function shareRead<T, Key = void>(read: (key: Key) => Promise<T>) {
  const pending = new Map<Key, Promise<T>>();
  return (key: Key): Promise<T> => {
    const existing = pending.get(key);
    if (existing) return existing;
    const result = Promise.resolve().then(() => {
      pending.delete(key);
      return read(key);
    });
    pending.set(key, result);
    return result;
  };
}

// Keep listDurable's filtering and first-match order. The index lives only for this read.
const projectConfigs = shareRead(async (path: string) => {
  const rows = await window.clubhouse.agent.listDurable(path);
  const byId = new Map<string, DurableAgentConfig>();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row && !byId.has(row.id)) byId.set(row.id, row);
    }
  }
  return byId;
});

export async function readCardConfig(projectPath: string, agentId: string) {
  const row = (await projectConfigs(projectPath)).get(agentId);
  return row && { lastSessionId: row.lastSessionId, parentAgentId: row.parentAgentId };
}

export const readCardGit = shareRead((checkout: string) => window.clubhouse.git.info(checkout));
export const readHelperSettings = shareRead(() => window.clubhouse.app.getOrchestrationSettings());
