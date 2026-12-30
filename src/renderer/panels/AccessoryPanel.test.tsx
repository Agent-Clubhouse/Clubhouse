import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useUIStore } from '../stores/uiStore';
import { useUpdateStore } from '../stores/updateStore';
import { useSettingsCategories } from './AccessoryPanel';

function resetStores(opts: { previewChannel?: boolean } = {}) {
  useUIStore.setState({
    explorerTab: 'settings',
  });
  useUpdateStore.setState({
    settings: {
      autoUpdate: true,
      previewChannel: opts.previewChannel ?? false,
      lastCheck: null,
      dismissedVersion: null,
      lastSeenVersion: null,
    },
  });
}

describe('useSettingsCategories', () => {
  beforeEach(() => {
    resetStores();
    window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(false);
    window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
  });

  const open = () => renderHook(() => useSettingsCategories());
  const labels = (pages: Array<{ label: string }>) => pages.map((page) => page.label);

  it('adds Experimental when isPreviewEligible returns true', async () => {
    window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(true);
    const { result } = open();
    await waitFor(() => expect(labels(result.current.app)).toContain('Experimental'));
  });

  it('leaves Experimental out when isPreviewEligible returns false', async () => {
    const { result } = open();
    await waitFor(() => expect(window.clubhouse.app.isPreviewEligible).toHaveBeenCalled());
    expect(labels(result.current.app)).not.toContain('Experimental');
  });

  it('lists the Annex page with Preview off, since Annex is stable (#2811)', async () => {
    const { result } = open();
    await waitFor(() => expect(window.clubhouse.app.isPreviewEligible).toHaveBeenCalled());
    expect(labels(result.current.app)).toEqual(expect.arrayContaining(['Annex Network', 'Move to managed', 'External editor']));
    expect(labels(result.current.app)).not.toContain('Switch agents');
    expect(labels(result.current.app)).not.toContain('Annex control');
  });

  it('re-evaluates preview eligibility when previewChannel changes', async () => {
    const { result, rerender } = open();
    await waitFor(() => expect(window.clubhouse.app.isPreviewEligible).toHaveBeenCalledTimes(1));
    expect(labels(result.current.app)).not.toContain('Experimental');

    // Simulate preview channel being enabled
    window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(true);
    resetStores({ previewChannel: true });
    rerender();
    await waitFor(() => expect(labels(result.current.app)).toContain('Experimental'));
  });

  it('refreshes eligibility when a pending Preview opt-in finishes saving', async () => {
    const eligibility = vi.spyOn(window.clubhouse.app, 'isPreviewEligible');
    let finishSave!: () => void;
    vi.spyOn(window.clubhouse.app, 'saveUpdateSettings').mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishSave = resolve; }),
    );
    const { result } = open();
    await waitFor(() => expect(eligibility).toHaveBeenCalledTimes(1));

    let saving!: Promise<void>;
    act(() => {
      const { settings, saveSettings } = useUpdateStore.getState();
      saving = saveSettings({ ...settings, previewChannel: true });
    });
    await waitFor(() => expect(eligibility).toHaveBeenCalledTimes(2));
    expect(labels(result.current.app)).not.toContain('Experimental');

    eligibility.mockResolvedValue(true);
    await act(async () => { finishSave(); await saving; });
    expect(labels(result.current.app)).toContain('Experimental');
  });

  it('refreshes the Experimental entry when the host publishes a committed theme refresh', async () => {
    const read = vi.mocked(window.clubhouse.app.isPreviewEligible).mockResolvedValue(true);
    let refresh!: () => void;
    const subscription = vi.spyOn(window.clubhouse.app, 'onThemeChanged').mockImplementation((listener) => {
      refresh = listener;
      return () => {};
    });
    const { result, unmount } = open();
    try {
      await waitFor(() => expect(labels(result.current.app)).toContain('Experimental'));
      read.mockResolvedValue(false);
      act(refresh);
      await waitFor(() => expect(labels(result.current.app)).not.toContain('Experimental'));
      read.mockResolvedValue(true);
      act(refresh);
      await waitFor(() => expect(labels(result.current.app)).toContain('Experimental'));
    } finally {
      unmount();
      subscription.mockRestore();
    }
  });

  it('groups the managed pages after Agents & CLIs, in app settings only (#2750)', () => {
    const { result } = open();
    const app = labels(result.current.app);
    const at = app.indexOf('Instruction blocks');
    expect(at).toBe(app.indexOf('Agents & CLIs') + 1);
    expect(app.slice(at + 1, at + 3)).toEqual(['Skills', 'MCP servers']);
    expect(result.current.project.some((page) => page.group === 'managed')).toBe(false);
  });

  it('lists the Group Projects directory in app settings, not project settings', () => {
    const { result } = open();
    expect(labels(result.current.app)).toContain('Group Projects');
    expect(labels(result.current.project)).not.toContain('Group Projects');
  });

  it('has no Clubhouse MCP page: the Clubhouse MCP always runs, so there is nothing to set', () => {
    const { result } = open();
    expect(labels(result.current.app)).not.toContain('Clubhouse MCP');
  });

  it('always lists Dispatcher, whatever its state: the page says why it is off', () => {
    window.clubhouse.dispatcher.get = vi.fn().mockRejectedValue(new Error('IPC down'));
    const { result } = open();
    expect(result.current.app).toContainEqual({ label: 'Dispatcher', page: 'dispatcher' });
  });
});
