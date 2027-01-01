/** People-readable names for the IDs in the usage ledger. */
import { useEffect, useState } from 'react';
import type { UsageInsightRow, UsageInsights } from '../../../shared/usage-ledger';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';

export const providerName = (id: string): string => providerDescriptor(id)?.displayName ?? id;

export interface UsageNames {
  agent: (id: string) => string | undefined;
  project: (id: string) => string | undefined;
  /** "Agent · Project", saying which of the two can't be named. */
  session: (row: UsageInsightRow) => string;
  /** Provider and the session's latest turn, in this computer's time. */
  sessionWhen: (row: UsageInsightRow) => string;
}

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
});

export function useUsageNames(insights: UsageInsights | undefined): UsageNames {
  const projects = useProjectStore((store) => store.projects);
  const agents = useAgentStore((store) => store.agents);
  const [saved, setSaved] = useState<Record<string, string>>({});
  // The store holds only opened projects' agents, and no disposed helpers, so ask for the rest.
  const wanted = [...new Set([...(insights?.breakdowns.sessionId ?? []), ...(insights?.breakdowns.agentId ?? []), ...(insights?.outliers ?? [])]
    .flatMap((row) => row.projectId ? [row.projectId] : []))].sort().join('\n');

  useEffect(() => {
    const list = window.clubhouse.agent?.listDurable;
    if (!list) return;
    let alive = true;
    for (const project of projects.filter((p) => wanted.split('\n').includes(p.id))) {
      void list(project.path, { briefDisposed: true }).then(
        (configs: Array<{ id: string; name: string }>) => {
          if (alive) setSaved((before) => ({ ...before, ...Object.fromEntries(configs.map((c) => [c.id, c.name])) }));
        },
        // telemetry-exempt: main reports the failure; the row says the agent isn't listed
        () => {},
      );
    }
    return () => { alive = false; };
  }, [wanted, projects]);

  const agent = (id: string): string | undefined => agents[id]?.name ?? saved[id];
  const project = (id: string): string | undefined => {
    const found = projects.find((p) => p.id === id);
    return found?.displayName ?? found?.name;
  };
  return {
    agent,
    project,
    session: (row) => [
      row.agentId ? agent(row.agentId) ?? 'Unlisted agent' : 'No agent recorded',
      row.projectId ? project(row.projectId) ?? 'Unlisted project' : 'No project recorded',
    ].join(' · '),
    sessionWhen: (row) => [
      row.provider ? providerName(row.provider) : undefined,
      row.lastTimestamp ? `last turn ${when(row.lastTimestamp)}` : undefined,
    ].filter(Boolean).join(' · '),
  };
}
