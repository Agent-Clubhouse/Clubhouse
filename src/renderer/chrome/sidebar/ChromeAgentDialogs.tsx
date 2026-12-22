import { useAgentStore } from '../../stores/agentStore';
import { DeleteAgentDialog } from '../../features/agents/DeleteAgentDialog';
import { HelperDisposeRequestDialog } from '../../features/agents/helpers/HelperDisposeRequestDialog';
import { GrantRequestDialog } from '../../features/agents/GrantRequestDialog';
import { ManagedRestartHost } from '../../features/managed/restart';
import { ClearChatHost, StartFreshHost } from '../../features/dispatcher/ClearChat';

/** Dialog host for actions launched from the sidebar and agent pane. */
export function ChromeAgentDialogs() {
  const deleteDialogAgent = useAgentStore((s) => s.deleteDialogAgent);

  return (
    <>
      {deleteDialogAgent && <DeleteAgentDialog />}
      <ManagedRestartHost />
      <ClearChatHost />
      <StartFreshHost />
      <HelperDisposeRequestDialog />
      <GrantRequestDialog />
    </>
  );
}
