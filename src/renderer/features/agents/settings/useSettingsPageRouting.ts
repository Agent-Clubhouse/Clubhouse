import { useEffect, useMemo } from 'react';
import type { Agent } from '../../../../shared/types';
import { useChromeFlagStore } from '../../../chrome/chromeFlag';
import { isRemoteProjectId } from '../../../stores/remoteProjectStore';
import { hiddenAgentSettingsPages, useAgentSettingsPages } from '../agentSettingsPages';

/** Which of an agent's settings pages there are, and which one shows. */
export function useSettingsPageRouting({ agent, isManaged, managedLoadedFor }: {
  agent: Agent;
  isManaged: boolean;
  /** The agent whose managed setup was last read. */
  managedLoadedFor: string | null;
}) {
  // The new chrome lists the pages in the sidebar and shows one at a time;
  // the classic shell stacks them on one page.
  const pageMode = useChromeFlagStore((s) => s.enabled);
  const page = useAgentSettingsPages((s) => s.page);
  const setPage = useAgentSettingsPages((s) => s.setPage);
  const resetPages = useAgentSettingsPages((s) => s.reset);

  // Every agent opens on General with its shell closed.
  useEffect(() => {
    resetPages();
  }, [agent.id, resetPages]);

  // Helpers (#2232): not for a helper or an agent on another machine, like the Orchestration card.
  const setHiddenPages = useAgentSettingsPages((s) => s.setHiddenPages);
  const hiddenPages = useMemo(
    () => hiddenAgentSettingsPages(agent, isRemoteProjectId(agent.projectId), isManaged),
    [agent.parentAgentId, agent.projectId, isManaged],
  );
  useEffect(() => {
    setHiddenPages(hiddenPages);
  }, [agent.id, hiddenPages, setHiddenPages]);

  // A page asked for by whoever opened settings ("What changed" asks for Preview),
  // selected once it shows for this agent: a managed agent's builder pages appear after its setup loads.
  const requestedPage = useAgentSettingsPages((s) => s.requestedPage);
  useEffect(() => {
    if (!requestedPage || requestedPage.agentId !== agent.id) return;
    if (requestedPage.page === 'runtime' && managedLoadedFor !== agent.id) return;
    const targetPage = requestedPage.page === 'runtime' ? (isManaged ? 'settings' : 'general') : requestedPage.page;
    if (hiddenPages.includes(targetPage)) return;
    setPage(targetPage);
    // The classic shell stacks the pages: bring the asked-for section into view instead.
    if (!pageMode) document.getElementById(`agent-settings-section-${targetPage}`)?.scrollIntoView?.({ block: 'start' });
  }, [requestedPage, agent.id, hiddenPages, setPage, pageMode, managedLoadedFor, isManaged]);

  return { pageMode, page, hiddenPages };
}
