import { describe, expect, it } from 'vitest';
import { emptyPane, normalizePaneState, openPane, resolveBrowserTabUrl, sanitizeBrowserTabTitle, validatePaneOpen } from './agent-panel-mcp';
describe('own panel requests', () => {
 it('opens a closed panel and focuses the requested file and line range with Follow', () => {
  const state = openPane(emptyPane(), validatePaneOpen({ surface: 'files', path: 'src/app.ts', startLine: 2, endLine: 4 }));
  expect(state.open).toBe(true);
  expect(state.innerTabs.files).toEqual({ activeTab: 'src/app.ts', tabs: [{ id: 'src/app.ts', title: 'src/app.ts', changed: false, changedLines: [{ startLine: 2, endLine: 4 }] }] });
 });
 it('opens in background with Follow off, preserving surface and active tab and setting dots', () => {
  const state = openPane({ ...emptyPane(), follow: false, surface: 'terminal' }, { surface: 'files', path: 'a.ts' });
  expect(state).toMatchObject({ open: true, surface: 'terminal', changed: { files: true }, innerTabs: { files: { activeTab: null, tabs: [{ changed: true }] } } });
 });
 it.each(['changes', 'terminal', 'browser', 'artifacts'] as const)('opens %s', surface => {
  expect(openPane(emptyPane(), { surface }).surface).toBe(surface);
 });
 it('supports Changes scope and browser URL', () => {
  expect(openPane(emptyPane(), validatePaneOpen({ surface: 'changes', scope: 'branch' })).changesScope).toBe('branch');
  const browser = openPane(emptyPane(), validatePaneOpen({ surface: 'browser', url: 'https://example.com' })).innerTabs.browser;
  expect(browser?.tabs[0]).toMatchObject({ id: 'pane-browser-1', title: 'https://example.com', url: 'https://example.com' });
  expect(browser?.activeTab).toBe('pane-browser-1');
 });
 it.each(['../secret', '/absolute', 'a/../b', 'a:b', 'C:/secret', 'a' + String.fromCharCode(0), 'a' + String.fromCharCode(92) + 'b'])('refuses unsafe path %s', path => {
  expect(() => validatePaneOpen({ surface: 'files', path })).toThrow();
 });
 it.each([{ startLine: 0 }, { startLine: 4, endLine: 2 }, { endLine: 3 }, { startLine: 1.5 }])('refuses invalid lines', lines => {
  expect(() => validatePaneOpen({ surface: 'files', path: 'a', ...lines })).toThrow();
 });
 it.each(['javascript:alert(1)', 'file:///etc/passwd', 'https://user:pass@example.com', 'invalid'])('refuses unsafe URL %s', url => {
  expect(() => validatePaneOpen({ surface: 'browser', url })).toThrow();
 });
 it.each(['agentId', 'target', 'targetId'])('refuses target argument %s', key => {
  expect(() => validatePaneOpen({ surface: 'terminal', [key]: 'victim' })).toThrow(/own panel/);
 });
});

it('reuses an existing browser tab matched by url while preserving its real title (B1)', () => {
 const existing = {
  ...emptyPane(),
  open: true,
  surface: 'files',
  innerTabs: {
   browser: {
    activeTab: 'pane-browser-1',
    tabs: [{ id: 'pane-browser-1', title: 'Example Domain', url: 'https://example.com' }],
   },
  },
 };
 const reopened = openPane(existing, validatePaneOpen({ surface: 'browser', url: 'https://example.com' }));
 expect(reopened.innerTabs.browser?.tabs).toHaveLength(1);
 expect(reopened.innerTabs.browser?.activeTab).toBe('pane-browser-1');
 expect(reopened.innerTabs.browser?.tabs[0]).toMatchObject({
  id: 'pane-browser-1',
  title: 'Example Domain',
  url: 'https://example.com',
 });
});

it('never matches a tab whose url differs even when its title spoofs the requested url (B2)', () => {
 const existing = {
  ...emptyPane(),
  open: true,
  surface: 'files',
  innerTabs: {
   browser: {
    activeTab: 'evil',
    tabs: [{ id: 'evil', title: 'https://bank.example/', url: 'https://evil.example/' }],
   },
  },
 };
 const opened = openPane(existing, validatePaneOpen({ surface: 'browser', url: 'https://bank.example/' }));
 expect(opened.innerTabs.browser?.tabs).toHaveLength(2);
 expect(opened.innerTabs.browser?.tabs[0]).toMatchObject({
  id: 'evil',
  title: 'https://bank.example/',
  url: 'https://evil.example/',
 });
 expect(opened.innerTabs.browser?.activeTab).toBe('pane-browser-2');
 expect(opened.innerTabs.browser?.tabs[1]).toMatchObject({
  id: 'pane-browser-2',
  title: 'https://bank.example/',
  url: 'https://bank.example/',
 });
});

it('sanitizes control/bidi chars and truncates titles without splitting surrogate pairs (N2)', () => {
 expect(sanitizeBrowserTabTitle('Safe\u202Egpj.exe\u200B\n\tTitle\u0007')).toBe('Safegpj.exe Title');
 const emojiTitle = `${'a'.repeat(199)}🚀tail`;
 const sanitized = sanitizeBrowserTabTitle(emojiTitle);
 expect(Array.from(sanitized)).toHaveLength(200);
 expect(sanitized.endsWith('🚀')).toBe(true);
});

it('normalizes published browser tab urls without letting invalid urls fall back to title', () => {
 const normalized = normalizePaneState({
  ...emptyPane(),
  innerTabs: {
   browser: {
    activeTab: 'valid',
    tabs: [
     { id: 'valid', title: 'Example', url: 'https://example.com' },
     { id: 'bad', title: 'https://bank.example/', url: 'javascript:alert(1)' },
     { id: 'legacy', title: 'https://legacy.example/page' },
     { id: 'named', title: 'Saved page' },
    ],
   },
  },
 });
 const tabs = normalized.innerTabs.browser!.tabs;
 expect(tabs[0].url).toBe('https://example.com');
 expect(tabs[1].url).toBe('');
 expect(resolveBrowserTabUrl(tabs[1])).toBe('');
 expect(tabs[2].url).toBeUndefined();
 expect(resolveBrowserTabUrl(tabs[2])).toBe('https://legacy.example/page');
 expect(resolveBrowserTabUrl(tabs[3])).toBe('');
});

it('uses a new short browser identity when a previous tab has navigated, and reuses matching URLs', () => {
 const initial = openPane(emptyPane(), { surface: 'browser', url: 'https://example.com/first' });
 const navigated = { ...initial, innerTabs: { browser: { activeTab: 'pane-browser-1', tabs: [{ id: 'pane-browser-1', title: 'https://example.com/other' }] } } };
 const reopened = openPane(navigated, { surface: 'browser', url: 'https://example.com/first' });
 expect(reopened.innerTabs.browser?.tabs).toHaveLength(2);
 expect(reopened.innerTabs.browser?.activeTab).toBe('pane-browser-2');
 expect(openPane(reopened, { surface: 'browser', url: 'https://example.com/first' }).innerTabs.browser?.tabs).toHaveLength(2);
});

it.each([0, 10, 13, 9, 27, 127, 133, 155])('refuses path control character code %i', code => {
 const path = 'src/a' + String.fromCharCode(code) + '.ts';
 expect(() => validatePaneOpen({ surface: 'files', path })).toThrow();
});


it('carries validated artifact selection and defers an active version change with Follow off', () => {
 const first = openPane(emptyPane(), validatePaneOpen({ surface: 'artifacts', artifactId: 'report', version: 1 }));
 expect(first.innerTabs.artifacts?.tabs[0]).toMatchObject({ artifactId: 'report', version: 1 });
 const next = openPane({ ...first, follow: false }, { surface: 'artifacts', artifactId: 'report', version: 2 });
 expect(next.innerTabs.artifacts?.activeTab).toBe('report');
 expect(next.innerTabs.artifacts?.tabs[0]).toMatchObject({ artifactId: 'report', version: 1, pendingVersion: 2, changed: true });
 expect(next.changed.artifacts).toBe(true);
 const following = openPane(first, { surface: 'artifacts', artifactId: 'report', version: 2, title: 'Weekly progress' });
 expect(following.innerTabs.artifacts?.tabs[0]).toMatchObject({ version: 2, changed: false, title: 'Weekly progress' });
});
it.each([
 { surface: 'files', path: 'index.html', artifactId: 'report' }, { surface: 'terminal', version: 1 },
 { surface: 'artifacts', version: 1 }, { surface: 'artifacts', artifactId: '../foreign' },
 { surface: 'artifacts', artifactId: 'report', version: 0 }, { surface: 'artifacts', artifactId: 'report', version: 1.5 },
 { surface: 'artifacts', artifactId: 'report', version: Number.MAX_SAFE_INTEGER + 1 },
])('refuses invalid artifact selection %#', args => { expect(() => validatePaneOpen(args)).toThrow(); });
