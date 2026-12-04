import { useCallback, useRef } from 'react';

type ConfigRead = ReturnType<typeof window.clubhouse.agent.getDurableConfig>;

/**
 * One read of an agent's durable config per revision, for a view whose groups
 * each keep part of it (#4352). Everything that asks in the same pass (the
 * mount, a Reload, a managed change) is one revision and shares one
 * `agent.getDurableConfig` call. A later ask reads again, so no group is
 * answered from before what prompted it. Each caller handles the answer itself.
 */
export function useAgentConfigRead(): (projectPath: string, agentId: string) => ConfigRead {
  const open = useRef<{ key: string; read: ConfigRead } | null>(null);
  return useCallback((projectPath: string, agentId: string) => {
    const key = `${projectPath}\n${agentId}`;
    if (open.current?.key === key) return open.current.read;
    const entry = { key, read: window.clubhouse.agent.getDurableConfig(projectPath, agentId) };
    open.current = entry;
    // Effects and change listeners of one pass run before any microtask.
    queueMicrotask(() => { if (open.current === entry) open.current = null; });
    return entry.read;
  }, []);
}
