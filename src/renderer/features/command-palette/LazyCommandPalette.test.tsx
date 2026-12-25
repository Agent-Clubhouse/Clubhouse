import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { isTopModal, pushModal, removeModal } from '../../components/layers';
import { useCommandPaletteStore } from '../../stores/commandPaletteStore';

const { paletteRender } = vi.hoisted(() => ({ paletteRender: vi.fn() }));
vi.mock('./CommandPalette', () => ({
  CommandPalette: () => {
    paletteRender();
    return <div data-testid="real-command-palette" />;
  },
}));

import { CommandPalette, CommandPaletteLoadingGuard } from './LazyCommandPalette';

describe('LazyCommandPalette', () => {
  beforeEach(() => {
    useCommandPaletteStore.setState({ isOpen: false, query: '', mode: 'all' });
    paletteRender.mockClear();
  });

  afterEach(() => cleanup());

  it('stays unmounted while closed, loads on first open, and leaves Escape to the loaded palette', async () => {
    render(<CommandPalette />);
    expect(screen.queryByTestId('real-command-palette')).toBeNull();
    expect(paletteRender).not.toHaveBeenCalled();

    await act(async () => {
      useCommandPaletteStore.getState().open();
    });
    expect(await screen.findByTestId('real-command-palette')).toBeTruthy();
    expect(paletteRender).toHaveBeenCalled();

    // Once loaded, LazyCommandPalette attaches no Escape listener of its own
    // (a popup or CommandPalette itself owns Escape under layers.ts).
    const underlying = Symbol('underlying');
    pushModal(underlying);
    try {
      expect(isTopModal(underlying)).toBe(true);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(useCommandPaletteStore.getState().isOpen).toBe(true);
    } finally {
      removeModal(underlying);
    }
  });

  it('CommandPaletteLoadingGuard claims top modal slot and respects defaultPrevented Escape', () => {
    const underlying = Symbol('underlying');
    pushModal(underlying);
    useCommandPaletteStore.setState({ isOpen: true });
    try {
      const { unmount } = render(<CommandPaletteLoadingGuard />);
      // Loading guard sits above an underlying modal.
      expect(isTopModal(underlying)).toBe(false);

      // A popup that already handled Escape (defaultPrevented) must not close the palette.
      const prevented = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
      prevented.preventDefault();
      document.dispatchEvent(prevented);
      expect(useCommandPaletteStore.getState().isOpen).toBe(true);

      // Unhandled Escape closes the pending palette and prevents default so underlying modals stay open.
      const esc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
      document.dispatchEvent(esc);
      expect(esc.defaultPrevented).toBe(true);
      expect(useCommandPaletteStore.getState().isOpen).toBe(false);

      unmount();
      expect(isTopModal(underlying)).toBe(true);
    } finally {
      removeModal(underlying);
    }
  });
});
