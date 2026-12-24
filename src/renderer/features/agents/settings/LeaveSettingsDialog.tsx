import { ConfirmDestructiveAction } from '../../../components/ConfirmDestructiveAction';
import { useEffect } from 'react';
import { runUnguarded } from '../../../stores/navigationGuard';
import { useAgentStore } from '../../../stores/agentStore';
import { AGENT_SETTINGS_PAGES, useAgentSettingsPages, type AgentSettingsPage } from '../agentSettingsPages';
import { joinNames } from '../../../../shared/join-names';

/** Asks before leaving settings with unsaved edits, then goes where the person was going. */
export function LeaveSettingsDialog({ dirtyPages }: { dirtyPages: AgentSettingsPage[] }) {
  const closeAgentSettings = useAgentStore((s) => s.closeAgentSettings);
  const pendingLeave = useAgentSettingsPages((s) => s.pendingLeave);
  const setPendingLeave = useAgentSettingsPages((s) => s.setPendingLeave);
  // The dialog owns the question: when it goes (the agent was removed, say), the queued navigation goes with it.
  useEffect(() => () => setPendingLeave(null), [setPendingLeave]);
  const names = dirtyPages.map((p) => AGENT_SETTINGS_PAGES.find((x) => x.page === p)?.label ?? p);
  return (
    <ConfirmDestructiveAction
      open={pendingLeave !== null}
      title="Leave with unsaved changes?"
      description={`Your changes to ${joinNames(names.map((n) => (n.startsWith('MCP') ? n : n.toLowerCase())))} will be lost.`}
      confirmLabel="Leave"
      onCancel={() => setPendingLeave(null)}
      onConfirm={() => {
        const next = pendingLeave;
        setPendingLeave(null);
        // "Leave" is the answer, so what follows must not ask again.
        runUnguarded(() => {
          closeAgentSettings();
          next?.();
        });
      }}
    />
  );
}
