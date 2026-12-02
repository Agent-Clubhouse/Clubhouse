import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openNewAgentFromShortcut, openNewAgentPage, openQuickPrompt } from './startPage';
import { useChromeFlagStore } from './chromeFlag';
import { useChromeStore } from './chromeStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';

beforeEach(() => {
  useUIStore.setState({ explorerTab: 'plugin:files', activeHostId: null, quickAgentDialogOpen: false, projectExplorerTab: {} });
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'a', path: '/a' }, { id: 'p2', name: 'b', path: '/b' }] as never, activeProjectId: 'p2' });
  useChromeStore.setState({ projectScopeId: null, lastProjectId: null, newAgent: null });
  useQuickAgentStore.setState({ selectedCompletedId: 'q1' });
});

afterEach(() => useChromeFlagStore.setState({ enabled: true }));

describe('openNewAgentFromShortcut (⌘⇧N)', () => {
  it('opens the Quick Agent dialog in the legacy shell', () => {
    useChromeFlagStore.setState({ enabled: false });
    openNewAgentFromShortcut();
    expect(useUIStore.getState().quickAgentDialogOpen).toBe(true);
    expect(useChromeStore.getState().newAgent).toBeNull();
  });

  it('opens the New agent page with Durable chosen in the new shell', () => {
    useChromeFlagStore.setState({ enabled: true });
    openNewAgentFromShortcut();
    expect(useUIStore.getState().quickAgentDialogOpen).toBe(false);
    expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable', projectId: undefined });
  });

  it('keeps the selected computer and project when opening remote creation', () => {
    useChromeFlagStore.setState({ enabled: true });
    useUIStore.setState({ activeHostId: 'sat-1' });
    useProjectStore.setState({ activeProjectId: 'remote||sat-1||x' });
    openNewAgentFromShortcut();
    expect(useUIStore.getState().activeHostId).toBe('sat-1');
    expect(useProjectStore.getState().activeProjectId).toBe('remote||sat-1||x');
    expect(useChromeStore.getState().newAgent).toMatchObject({ projectId: 'remote||sat-1||x' });
    expect(useUIStore.getState().quickAgentDialogOpen).toBe(false);
    useChromeStore.getState().closeNewAgent();
  });

  it('keeps the dialog with no projects', () => {
    useChromeFlagStore.setState({ enabled: true });
    useUIStore.setState({ activeHostId: null, quickAgentDialogOpen: false });
    useProjectStore.setState({ projects: [], activeProjectId: null });
    openNewAgentFromShortcut();
    expect(useUIStore.getState().quickAgentDialogOpen).toBe(true);
    expect(useChromeStore.getState().newAgent).toBeNull();
  });
});

describe('openNewAgentPage', () => {
  it("opens remote projects without a local fallback and refuses a removed local project", () => {
    useChromeFlagStore.setState({ enabled: true });
    expect(openNewAgentPage('durable', 'remote||sat1||p9', { onCreated: () => {} })).toBe(true);
    expect(useUIStore.getState().activeHostId).toBe('sat1');
    useChromeStore.getState().closeNewAgent();
    expect(openNewAgentPage('durable', 'gone')).toBe(false);
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(openNewAgentPage('durable', 'p2')).toBe(true);
  });

  it('opens with the kind and project asked for, fresh on every open', () => {
    useChromeFlagStore.setState({ enabled: true });
    openNewAgentPage('quick', 'p1');
    const first = useChromeStore.getState().newAgent;
    expect(first).toMatchObject({ kind: 'quick', projectId: 'p1' });
    openNewAgentPage('durable');
    expect(useChromeStore.getState().newAgent!.seq).toBeGreaterThan(first!.seq);
  });

  it("keeps the opener's options and says it opened", () => {
    useChromeFlagStore.setState({ enabled: true });
    const onCreated = () => {};
    expect(openNewAgentPage('durable', 'p1', { onCreated, stayInView: true })).toBe(true);
    expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable', projectId: 'p1', onCreated, stayInView: true });
  });

  it('returns false and does nothing where the page cannot open', () => {
    // Legacy shell.
    useChromeFlagStore.setState({ enabled: false });
    expect(openNewAgentPage('quick', 'p1', { onCreated: () => {} })).toBe(false);
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(useUIStore.getState().quickAgentDialogOpen).toBe(false);
    useChromeFlagStore.setState({ enabled: true });
    useUIStore.setState({ activeHostId: 'sat-1' });
    expect(openNewAgentPage('durable')).toBe(true);
    expect(useUIStore.getState().activeHostId).toBe('sat-1');
    expect(useUIStore.getState().quickAgentDialogOpen).toBe(false);
  });

  it('returns false with no projects, even in the new shell', () => {
    useChromeFlagStore.setState({ enabled: true });
    useProjectStore.setState({ projects: [], activeProjectId: null });
    expect(openNewAgentPage('durable', undefined, { onClosed: () => {} })).toBe(false);
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(useUIStore.getState().quickAgentDialogOpen).toBe(false);
  });

  it('tells the previous opener nothing was made when a new open replaces it', () => {
    useChromeFlagStore.setState({ enabled: true });
    const onClosed = vi.fn();
    openNewAgentPage('durable', 'p1', { onClosed });
    openNewAgentPage('quick');
    expect(onClosed).toHaveBeenCalledWith(null);
    useChromeStore.getState().closeNewAgent();
    expect(onClosed).toHaveBeenCalledTimes(1);
  });
});

it('routes the remote quick shortcut to the selected host creation form', () => {
  useChromeFlagStore.setState({ enabled: true });
  useUIStore.setState({ activeHostId: 'sat-1' });
  useProjectStore.setState({ activeProjectId: 'remote||sat-1||p' });
  openQuickPrompt();
  expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'quick', projectId: 'remote||sat-1||p' });
  expect(useUIStore.getState().activeHostId).toBe('sat-1');
  expect(useUIStore.getState().quickAgentDialogOpen).toBe(false);
});
