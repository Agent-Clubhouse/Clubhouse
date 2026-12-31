import { beforeEach, expect, it, vi } from 'vitest';
type TestHandler = (...args: unknown[]) => unknown;
const f = vi.hoisted(() => ({ handlers: new Map<string, TestHandler>(), window: true }));
vi.mock('electron', () => ({
  ipcMain: { handle: (key: string, fn: TestHandler) => f.handlers.set(key, fn) },
  BrowserWindow: { fromWebContents: () => (f.window ? {} : null) },
}));
vi.mock('../services/settings-audit', () => ({
  withSettingsSurface: (_scope: string, _actor: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../services/html-preview-host', () => ({
  openHtmlPreview: vi.fn(),
  htmlPreviewState: vi.fn(),
  allowHtmlPreviewRemote: vi.fn(),
  closeHtmlPreview: vi.fn(),
}));
vi.mock('../services/html-preview-full-view', () => ({
  openHtmlFullView: vi.fn(),
  sweepHtmlFullViews: vi.fn(async () => {}),
}));
vi.mock('../services/html-preview-permissions', () => ({
  listHtmlPreviewPermissions: vi.fn(),
  revokeHtmlPreviewPermission: vi.fn(),
}));
import { registerHtmlPreviewHandlers } from './html-preview-handlers';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { openHtmlPreview, allowHtmlPreviewRemote } from '../services/html-preview-host';
import { openHtmlFullView } from '../services/html-preview-full-view';
import { IPC } from '../../shared/ipc-channels';
const sender = { mainFrame: { url: TEST_HOST_ENTRY_URL }, isDestroyed: () => false, getType: () => 'window' };
const event = () => ({ sender, senderFrame: sender.mainFrame });
beforeEach(() => {
  installTestHostEntryUrl();
  f.handlers.clear();
  f.window = true;
  registerHtmlPreviewHandlers();
});
it.each(Object.values(IPC.HTML_PREVIEW))('%s refuses any non-app or subframe caller', async (channel) => {
  const args =
    channel.endsWith('open') || channel.endsWith('full-view')
      ? [{ source: '', target: { path: 'a.html' } }]
      : channel.endsWith('permissions')
        ? []
        : ['id', undefined];
  f.window = false;
  await expect(async () => f.handlers.get(channel)!(event(), ...args)).rejects.toThrow();
  f.window = true;
  await expect(async () => f.handlers.get(channel)!({ ...event(), senderFrame: {} }, ...args)).rejects.toThrow();
  expect(openHtmlPreview).not.toHaveBeenCalled();
  expect(openHtmlFullView).not.toHaveBeenCalled();
  expect(allowHtmlPreviewRemote).not.toHaveBeenCalled();
});
it.each([
  { source: 'x', target: { path: 'a.html', grant: true } },
  { source: 'x', target: { path: 'a.html', selectedPath: [] } },
  { source: 'x', target: { path: 'a.html', selectedPath: 'x'.repeat(4097) } },
  { source: 'x', target: { path: 'a.html' }, preload: 'bad' },
  { source: {}, target: { path: 'a.html' } },
  { source: 'x', target: [] },
])('rejects malformed or expanded requests', async (input) => {
  await expect(async () => f.handlers.get(IPC.HTML_PREVIEW.OPEN)!(event(), input)).rejects.toThrow();
  expect(openHtmlPreview).not.toHaveBeenCalled();
});
it('opens and enables content only after the explicit app-window calls, with a closed permission scope', async () => {
  const input = { source: '<script>inline()</script>', target: { path: 'a.html', selectedPath: '.clubhouse/a.html' } };
  await f.handlers.get(IPC.HTML_PREVIEW.OPEN)!(event(), input);
  expect(openHtmlPreview).toHaveBeenCalledWith(sender, input);
  await expect(async () => f.handlers.get(IPC.HTML_PREVIEW.ALLOW_REMOTE)!(event(), 'id', 'all')).rejects.toThrow();
  await f.handlers.get(IPC.HTML_PREVIEW.ALLOW_REMOTE)!(event(), 'id', 'file');
  expect(allowHtmlPreviewRemote).toHaveBeenCalledWith(sender, 'id', 'file');
  expect(openHtmlFullView).not.toHaveBeenCalled();
  await f.handlers.get(IPC.HTML_PREVIEW.FULL_VIEW)!(event(), input);
  expect(openHtmlFullView).toHaveBeenCalledWith(input.source);
});
