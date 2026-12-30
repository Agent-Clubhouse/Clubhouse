import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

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
});
