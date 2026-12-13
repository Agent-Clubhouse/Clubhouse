import { BrowserWindow, ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { McpInstallReviewCard } from '../../shared/ipc-types';
import { humanRoleWindow, type HumanRoleWindow } from '../services/human-role-window';
import { installationReviews } from '../services/mcp-installations/review';
import { captureRemoteManagementAuthority } from '../services/remote-management-authority';
import { withHostSender } from './host-sender';

type Event = Electron.IpcMainEvent | Electron.IpcMainInvokeEvent;

export function registerMcpInstallEntryHandlers(reviews = installationReviews): void {
  const viewers = new Map<HumanRoleWindow, {
    sender: Electron.WebContents;
    cards: readonly McpInstallReviewCard[];
  }>();

  reviews.subscribe(() => {
    for (const [viewer, { sender }] of viewers) {
      try {
        viewer.current();
        sender.send(IPC.MCP_INSTALL.CHANGED);
      } catch {
        // telemetry-exempt: a navigated or closed view loses its subscription.
        viewers.delete(viewer);
      }
    }
  });

  ipcMain.handle(IPC.MCP_INSTALL.LIST, withHostSender((event, ...args: unknown[]) => {
    if (args.length || captureRemoteManagementAuthority()) return [];
    try {
      const viewer = humanRoleWindow(event as Electron.IpcMainInvokeEvent);
      if (!viewers.has(viewer)) viewer.signal.addEventListener('abort', () => viewers.delete(viewer), { once: true });
      const cards = reviews.list();
      viewers.set(viewer, { sender: event.sender, cards });
      return cards;
    } catch {
      // telemetry-exempt: only a live host view can enumerate reviews.
      return [];
    }
  }, IPC.MCP_INSTALL.LIST));

  function shown(event: Event, args: unknown[]) {
    try {
      if (captureRemoteManagementAuthority() || !BrowserWindow.fromWebContents(event.sender)?.isFocused()) return;
      const viewer = humanRoleWindow(event as Electron.IpcMainInvokeEvent);
      const view = viewers.get(viewer);
      if (view?.sender !== event.sender) return;
      const card = view.cards.find(item => item.id === args[0] && item.action === args[1] && item.expiresAt === args[2]);
      if (card) return { viewer, card };
    } catch {
      // telemetry-exempt: no details from invalidated frames.
      return;
    }
  }

  ipcMain.handle(IPC.MCP_INSTALL.ANSWER, withHostSender((event, ...args: unknown[]) => {
    const seen = shown(event, args);
    if (!seen || args.length !== 4 || typeof args[3] !== 'boolean') return 'stale';
    const { id, action, expiresAt } = seen.card;
    return reviews.answer(id, action, expiresAt, args[3]);
  }, IPC.MCP_INSTALL.ANSWER));

  ipcMain.handle(IPC.MCP_INSTALL.ENTER, withHostSender((event, ...args: unknown[]) => {
    const seen = shown(event, args);
    if (!seen || args.length !== 3) return 'unavailable';
    const { id, action, expiresAt } = seen.card;
    return reviews.enter(id, action, expiresAt, () => {
      seen.viewer.current();
      return viewers.has(seen.viewer) && !captureRemoteManagementAuthority();
    });
  }, IPC.MCP_INSTALL.ENTER));
}
