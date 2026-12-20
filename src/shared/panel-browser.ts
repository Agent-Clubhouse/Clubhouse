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
export function panelBrowserTargetId(agentId: string, tabId: string): string {
  for (const id of [agentId, tabId]) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid panel Browser identity');
  }
  return `panel-browser:${agentId}:${tabId}`;
}
export function panelBrowserOwner(targetId: string): string | undefined {
  return /^panel-browser:([a-zA-Z0-9_-]{1,128}):[a-zA-Z0-9_-]{1,128}$/.exec(targetId)?.[1];
}
