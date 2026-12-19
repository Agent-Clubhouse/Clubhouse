import { useEffect, useMemo, useState } from 'react';
import type { ManagedAgentSetup } from '../../../../shared/managed-agents-types';
import type { Agent } from '../../../../shared/types';
import { isRemoteProjectId } from '../../../stores/remoteProjectStore';
import type { useAgentConfigRead } from './useAgentConfigRead';

/** A Clubhouse-managed agent's setup (#2893), as on its config and kept fresh as parts change. */
export function useManagedSetup({ agent, projectPath, readConfig }: {
  agent: Agent;
  projectPath: string | undefined;
  readConfig: ReturnType<typeof useAgentConfigRead>;
}) {
  const [setup, setSetup] = useState<ManagedAgentSetup | null>(null);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [clubhouseFeatures, setClubhouseFeatures] = useState(true);
  useEffect(() => {
    if (!projectPath || isRemoteProjectId(agent.projectId)) { setSetup(null); return; }
    let cancelled = false;
    const load = () => {
      readConfig(projectPath, agent.id)
        .then((c) => { if (!cancelled) { setSetup(c?.managed ?? null); setClubhouseFeatures(c?.clubhouseFeatures !== false); setLoadedFor(agent.id); } })
        .catch(() => { /* telemetry-exempt: A failed first read leaves the default unmanaged view. A failed refresh keeps the last successful read. */ });
    };
    load();
    const off = window.clubhouse.managed.onChanged(load);
    return () => { cancelled = true; off(); };
  }, [projectPath, agent.id, agent.projectId]);
  // One object per agent, so the builder doesn't see a new target on every render.
  const builderAgent = useMemo(
    () => (projectPath ? { projectPath, agentId: agent.id, agentName: agent.name } : null),
    [projectPath, agent.id, agent.name],
  );
  const builderTarget = useMemo(() => (builderAgent ? { kind: 'agent' as const, agent: builderAgent } : null), [builderAgent]);

  return {
    setup,
    isManaged: !!setup,
    /** The agent whose setup was last read. */
    loadedFor,
    clubhouseFeatures,
    setClubhouseFeatures,
    builderAgent,
    builderTarget,
  };
}

export type ManagedSetupSettings = ReturnType<typeof useManagedSetup>;
