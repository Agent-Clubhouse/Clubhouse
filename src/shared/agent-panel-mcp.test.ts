import { describe, expect, it } from 'vitest';
import { emptyPane, openPane, validatePaneOpen } from './agent-panel-mcp';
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
  expect(openPane(emptyPane(), validatePaneOpen({ surface: 'browser', url: 'https://example.com' })).innerTabs.browser?.activeTab).toBe('https://example.com');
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
