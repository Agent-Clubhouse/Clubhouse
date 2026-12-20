/** Host-owned Browser tab identity and renderer state. */
export interface PanelBrowserState {
  agentId: string;
  tabId: string;
  targetId: string;
  label: string;
  driving: boolean;
  takenOver: boolean;
  lastActionAt: number;
}
export interface RegisterPanelBrowserTab {
  agentId: string;
  tabId: string;
  webContentsId: number;
  label?: string;
}
export const PANEL_BROWSER_TARGET_PREFIX = 'panel-browser:';
/** Reserve even malformed panel identities against legacy canvas callers. */
export function isReservedPanelBrowserTargetId(id: string): boolean {
  return id.startsWith(PANEL_BROWSER_TARGET_PREFIX);
}
export function parsePanelBrowserTargetId(targetId: string): { agentId: string; tabId: string } | null {
  const match = /^panel-browser:([a-zA-Z0-9_-]{1,128}):([a-zA-Z0-9_-]{1,128})$/.exec(targetId);
  return match ? { agentId: match[1], tabId: match[2] } : null;
}
export function panelBrowserTargetId(agentId: string, tabId: string): string {
  for (const id of [agentId, tabId]) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid panel Browser identity');
  }
  return `${PANEL_BROWSER_TARGET_PREFIX}${agentId}:${tabId}`;
}
export function panelBrowserOwner(targetId: string): string | undefined {
  return parsePanelBrowserTargetId(targetId)?.agentId;
}
