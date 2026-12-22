import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import { UNSAVED_CHANGES_QUERY_EVENT } from '../../../shared/unsaved-changes';
import { fileState } from '../../plugins/builtin/files/state';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { installUnsavedFilesGuard, registerUnsavedDraftSource } from './unsavedFilesGuard';

describe('unsavedFilesGuard', () => {
  let remove: () => void;

  beforeEach(() => {
    fileState.reset();
    useProjectStore.setState({ activeProjectId: 'proj-a', projects: [], gitStatus: {} });
    useUIStore.setState({ explorerTab: 'plugin:files' });
    remove = installUnsavedFilesGuard();
  });

  afterEach(() => {
    remove();
    fileState.reset();
  });

  function openFile(dirty: boolean): void {
    const tab = fileState.openTab('src/draft.ts');
    fileState.setTabDirty(tab.id, dirty);
  }

  const active = () => useProjectStore.getState().activeProjectId;
  const switchTo = (id: string | null) => act(() => { useProjectStore.getState().setActiveProject(id); });
  const answer = (which: 'confirm' | 'cancel') => act(async () => {
    fireEvent.click(screen.getByTestId(`plugin-dialog-${which}`));
  });
  const unload = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it('asks before switching projects, naming the file, and Cancel keeps the draft', async () => {
    openFile(true);
    switchTo('proj-b');
    expect(screen.getByTestId('plugin-dialog-message').textContent).toContain('src/draft.ts');
    expect(active()).toBe('proj-a');
    await answer('cancel');
    expect(active()).toBe('proj-a');
    expect(fileState.getTabByPath('src/draft.ts')?.isDirty).toBe(true);
    expect(screen.queryByTestId('plugin-dialog')).toBeNull();
  });

  it('switches projects on Discard and leave', async () => {
    openFile(true);
    switchTo('proj-b');
    await answer('confirm');
    expect(active()).toBe('proj-b');
  });

  it('counts drafts in a scope that was set aside', async () => {
    openFile(true);
    fileState.setScope('worktree', 'proj-a');
    switchTo('proj-b');
    expect(active()).toBe('proj-a');
    await answer('cancel');
  });

  it('does not ask when changing tabs inside the project', () => {
    openFile(true);
    act(() => { useUIStore.getState().setExplorerTab('agents', 'proj-a'); });
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(screen.queryByTestId('plugin-dialog')).toBeNull();
  });

  it('does not ask for no project and back, but does on the way to another', async () => {
    openFile(true);
    switchTo(null);
    switchTo('proj-a');
    expect(active()).toBe('proj-a');
    expect(screen.queryByTestId('plugin-dialog')).toBeNull();
    switchTo(null);
    switchTo('proj-b');
    expect(active()).toBeNull();
    await answer('cancel');
  });

  it('does not ask when nothing is unsaved', () => {
    openFile(false);
    switchTo('proj-b');
    expect(active()).toBe('proj-b');
    expect(screen.queryByTestId('plugin-dialog')).toBeNull();
  });

  it('holds unload and answers the quit query only while a file is unsaved', () => {
    openFile(false);
    expect(unload()).toBe(false);
    expect(window.dispatchEvent(new Event(UNSAVED_CHANGES_QUERY_EVENT, { cancelable: true }))).toBe(true);
    openFile(true);
    expect(unload()).toBe(true);
    expect(window.dispatchEvent(new Event(UNSAVED_CHANGES_QUERY_EVENT, { cancelable: true }))).toBe(false);
  });

  it('guards another draft source, even after App releases its install, until it is removed', async () => {
    let names = ['card.ts'];
    const unregister = registerUnsavedDraftSource({ names: () => names, discard: () => { names = []; } });
    openFile(true);
    switchTo('proj-b');
    const message = screen.getByTestId('plugin-dialog-message').textContent;
    expect(message).toContain('src/draft.ts');
    expect(message).toContain('card.ts');
    await answer('cancel');
    expect(names).toEqual(['card.ts']);

    remove();
    fileState.reset();
    expect(unload()).toBe(true);
    switchTo('proj-b');
    await answer('confirm');
    expect(names).toEqual([]);
    expect(active()).toBe('proj-b');

    names = ['card.ts'];
    unregister();
    expect(unload()).toBe(false);
  });
});
