import { useUIStore } from '../stores/uiStore';
import { useAgentSettingsTarget } from '../features/agents/agentSettingsPages';

/**
 * Chrome keeps the tree beside panel tools and full views. Settings, Help and
 * agent settings supply their own navigators. The legacy list mode remains a
 * telemetry-compatible type, but no retired title tab can select it.
 */
export type SidebarMode = 'tree' | 'list' | 'settings' | 'help' | 'agent-settings';

export function useSidebarMode(): SidebarMode {
  const explorerTab = useUIStore((s) => s.explorerTab);
  const agentSettings = useAgentSettingsTarget(explorerTab);
  if (explorerTab === 'settings') return 'settings';
  if (explorerTab === 'help') return 'help';
  if (agentSettings) return 'agent-settings';
  // Agent tools live in the panel; full-layout plugin views keep the project tree.
  return 'tree';
}
