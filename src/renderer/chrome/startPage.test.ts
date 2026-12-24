import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openNewAgent, openNewAgentFromShortcut, openNewAgentPage, openQuickPrompt } from './startPage';
import { useChromeStore } from './chromeStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useToastStore } from '../stores/toastStore';
import * as telemetry from './telemetry';

beforeEach(() => {
  useUIStore.setState({ explorerTab: 'agents', activeHostId: null, projectExplorerTab: {} });
  useToastStore.setState({ toasts: [] });
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'a', path: '/a' }, { id: 'p2', name: 'b', path: '/b' }] as never, activeProjectId: 'p2' });
  useChromeStore.setState({ projectScopeId: null, lastProjectId: null, newAgent: null });
  useQuickAgentStore.setState({ selectedCompletedId: 'q1' });
});

describe('openNewAgentFromShortcut (⌘⇧N)', () => {
  it('opens the New agent page with Durable chosen in the new shell', () => {
    openNewAgentFromShortcut();
    expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable', projectId: undefined });
  });

  it('keeps the selected computer and project when opening remote creation', () => {
    useUIStore.setState({ activeHostId: 'sat-1' });
    useProjectStore.setState({ activeProjectId: 'remote||sat-1||x' });
    openNewAgentFromShortcut();
    expect(useUIStore.getState().activeHostId).toBe('sat-1');
    expect(useProjectStore.getState().activeProjectId).toBe('remote||sat-1||x');
    expect(useChromeStore.getState().newAgent).toMatchObject({ projectId: 'remote||sat-1||x' });
    useChromeStore.getState().closeNewAgent();
  });

  it('says to add a project first when there are none', () => {
    useProjectStore.setState({ projects: [], activeProjectId: null });
    openNewAgentFromShortcut();
    expect(useToastStore.getState().toasts).toMatchObject([{ message: 'Add a project first', type: 'info', action: { label: 'Add project' } }]);
    expect(useChromeStore.getState().newAgent).toBeNull();
  });
});

describe('openNewAgent', () => {
  it('opens the page without a project when the one asked for has just gone', () => {
    openNewAgent('durable', 'gone');
    expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable', projectId: undefined });
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('says to add a project first when the last one has just gone, and its button adds one', async () => {
    const failure = new Error('disk full');
    const pickAndAddProject = vi.fn().mockRejectedValue(failure);
    const reported = vi.spyOn(telemetry, 'reportChromeActionFailed').mockImplementation(() => {});
    useProjectStore.setState({ projects: [], activeProjectId: null, pickAndAddProject });
    openNewAgent('durable', 'gone');
    expect(useChromeStore.getState().newAgent).toBeNull();
    const [toast] = useToastStore.getState().toasts;
    expect(toast.message).toBe('Add a project first');
    toast.action!.onClick();
    expect(pickAndAddProject).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith('add_project', failure));
    reported.mockRestore();
  });
});

describe('openNewAgentPage', () => {
  it("opens remote projects without a local fallback and refuses a removed local project", () => {
    expect(openNewAgentPage('durable', 'remote||sat1||p9', { onCreated: () => {} })).toBe(true);
    expect(useUIStore.getState().activeHostId).toBe('sat1');
    useChromeStore.getState().closeNewAgent();
    expect(openNewAgentPage('durable', 'gone')).toBe(false);
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(openNewAgentPage('durable', 'p2')).toBe(true);
  });

  it('opens with the kind and project asked for, fresh on every open', () => {
    openNewAgentPage('quick', 'p1');
    const first = useChromeStore.getState().newAgent;
    expect(first).toMatchObject({ kind: 'quick', projectId: 'p1' });
    openNewAgentPage('durable');
    expect(useChromeStore.getState().newAgent!.seq).toBeGreaterThan(first!.seq);
  });

  it("keeps the opener's options and says it opened", () => {
    const onCreated = () => {};
    expect(openNewAgentPage('durable', 'p1', { onCreated, stayInView: true })).toBe(true);
    expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable', projectId: 'p1', onCreated, stayInView: true });
  });

  it('returns false with no projects, even in the new shell', () => {
    useProjectStore.setState({ projects: [], activeProjectId: null });
    expect(openNewAgentPage('durable', undefined, { onClosed: () => {} })).toBe(false);
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('tells the previous opener nothing was made when a new open replaces it', () => {
    const onClosed = vi.fn();
    openNewAgentPage('durable', 'p1', { onClosed });
    openNewAgentPage('quick');
    expect(onClosed).toHaveBeenCalledWith(null);
    useChromeStore.getState().closeNewAgent();
    expect(onClosed).toHaveBeenCalledTimes(1);
  });
});

it('routes the remote quick shortcut to the selected host creation form', () => {
  useUIStore.setState({ activeHostId: 'sat-1' });
  useProjectStore.setState({ activeProjectId: 'remote||sat-1||p' });
  openQuickPrompt();
  expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'quick', projectId: 'remote||sat-1||p' });
  expect(useUIStore.getState().activeHostId).toBe('sat-1');
});

it('says to add a project first instead of opening the prompt with no projects', () => {
  useProjectStore.setState({ projects: [], activeProjectId: null });
  openQuickPrompt();
  expect(useToastStore.getState().toasts).toMatchObject([{ message: 'Add a project first' }]);
  expect(useChromeStore.getState().newAgent).toBeNull();
});
