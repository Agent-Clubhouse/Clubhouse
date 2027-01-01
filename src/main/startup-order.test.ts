import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { PairedAppearance } from '../shared/theme-pairs';
import { installSystemThemeListener } from './services/theme-system-listener';

// index.ts runs Electron side effects at import time, so the ordering is
// checked against the source rather than by importing it.
const source = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf-8');

describe('main startup ordering', () => {
  it('decides safe mode before registerAllHandlers() initializes trusted manifests (#1575)', () => {
    const readyStart = source.indexOf("app.on('ready'");
    expect(readyStart).toBeGreaterThan(-1);
    const ready = source.slice(readyStart);

    // Match the call statements, not mentions in comments.
    const safeModeCall = ready.indexOf('chosen = await coordinateStartupDecision(');
    const normalChoice = ready.indexOf('else chosen = safeMode.handleSafeModeStartup();');
    const decisionRecorded = ready.indexOf('recordStartupChoice(chosen);');
    const registerCall = ready.search(/^\s*const manifestsReady = registerAllHandlers\(\);/m);

    expect(safeModeCall).toBeGreaterThan(-1);
    expect(normalChoice).toBeGreaterThan(safeModeCall);
    expect(decisionRecorded).toBeGreaterThan(normalChoice);
    expect(registerCall).toBeGreaterThan(-1);
    expect(safeModeCall).toBeLessThan(registerCall);
    // Exactly one call, so a stale late call can't sneak back in.
    expect(source.match(/chosen = safeMode\.handleSafeModeStartup\(\);/g)).toHaveLength(1);
    expect(decisionRecorded).toBeLessThan(registerCall);
    expect(ready).toContain('prompt: safeMode.handleSafeModeStartupAsync, openStatus: openStartupStatus');
  });
  it('keeps activation from creating the renderer during an asynchronous choice or partial initialization', () => {
    expect(source).toContain('let startupCanCreateWindow = false;');
    const createWindow = source.slice(source.indexOf('const createWindow ='), source.indexOf('installClientCertificatePolicy(app);'));
    expect(createWindow.indexOf('if (!startupCanCreateWindow) return;')).toBeLessThan(createWindow.indexOf('new BrowserWindow('));
    const activation = source.slice(source.indexOf("app.on('activate'"), source.indexOf('// Quit, the update restart'));
    expect(activation).toContain('if (!startupCanCreateWindow) return;');
    expect(source.match(/startupCanCreateWindow = true;/g)).toHaveLength(1);
    const ready = source.slice(source.indexOf("app.on('ready'"), source.indexOf("app.on('window-all-closed'"));
    const registration = ready.indexOf('const manifestsReady = registerAllHandlers();');
    const themeReady = ready.indexOf('await waitForBootThemePack(manifestsReady);');
    expect(registration).toBeGreaterThan(-1);
    expect(themeReady).toBeGreaterThan(registration);
    const listener = ready.indexOf('installSystemThemeListener(');
    expect(listener).toBeGreaterThan(registration);
    expect(listener).toBeLessThan(themeReady);
    expect(source.match(/installSystemThemeListener\(/g)).toHaveLength(1);
    expect(ready.indexOf('startupCanCreateWindow = true;')).toBeGreaterThan(themeReady);
    // Every project is registered before the window can ask for it, and the window doesn't wait for the pass (#4460).
    const pass = ready.indexOf('void initializeDurableProjects(projects);');
    expect(pass).toBeGreaterThan(-1);
    expect(ready.indexOf('startupCanCreateWindow = true;')).toBeGreaterThan(pass);
    // An agent deleted as soon as the window is there still loses its connections (#4598).
    const cleanup = ready.search(/^\s*setDeletionCleanup\(.*endConnectionsOf\(agentId\)\);/m);
    expect(cleanup).toBeGreaterThan(-1);
    expect(ready.indexOf('startupCanCreateWindow = true;')).toBeGreaterThan(cleanup);
  });
  // Moved here from browser-session-guard.test.ts and annex-terminal-file-drops.test.ts so the
  // composition root is read once; each service's behavior stays tested in its own file.
  it.each([
    ['the Browser session guard, before any Browser webview can attach', 'installBrowserSessionGuard();'],
    ['terminal drop storage reclaim, not only when Annex starts', 'annexServer.reclaimTerminalDropStorage();'],
  ])('runs %s from the app-ready handler before the first window', (_label, call) => {
    const ready = source.indexOf("app.on('ready'");
    const runs = source.indexOf(call, ready);
    const firstWindow = source.indexOf('createWindow();', ready);
    expect(ready).toBeGreaterThan(-1);
    expect(runs).toBeGreaterThan(ready);
    expect(firstWindow).toBeGreaterThan(runs);
  });
});

it('notifies windows then Annex once per native update only for the current live system selection', () => {
  const nativeTheme = new EventEmitter();
  const notifyWindows = vi.fn();
  const notifyAnnex = vi.fn();
  let selection: { paired?: PairedAppearance } = {};
  installSystemThemeListener(nativeTheme, () => selection, notifyWindows, notifyAnnex);
  expect(nativeTheme.listenerCount('updated')).toBe(1);

  nativeTheme.emit('updated');
  expect(notifyWindows).not.toHaveBeenCalled();
  expect(notifyAnnex).not.toHaveBeenCalled();

  selection = { paired: { pairId: 'horizon', appearance: 'system', side: 'light' } };
  nativeTheme.emit('updated');
  expect(notifyWindows).toHaveBeenCalledTimes(1);
  expect(notifyAnnex).toHaveBeenCalledTimes(1);
  expect(notifyWindows.mock.invocationCallOrder[0]).toBeLessThan(notifyAnnex.mock.invocationCallOrder[0]);

  selection.paired = { pairId: 'horizon', appearance: 'system', side: 'dark' };
  nativeTheme.emit('updated');
  expect(notifyWindows).toHaveBeenCalledTimes(2);
  expect(notifyAnnex).toHaveBeenCalledTimes(2);

  for (const appearance of ['dark', 'light'] as const) {
    selection.paired = { pairId: 'horizon', appearance, side: appearance };
    nativeTheme.emit('updated');
  }
  // Outside Preview the effective selection only exposes the single theme.
  selection = {};
  nativeTheme.emit('updated');
  expect(notifyWindows).toHaveBeenCalledTimes(2);
  expect(notifyAnnex).toHaveBeenCalledTimes(2);
});
