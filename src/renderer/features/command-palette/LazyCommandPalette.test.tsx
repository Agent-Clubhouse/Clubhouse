import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useCommandPaletteStore } from '../../stores/commandPaletteStore';

const { paletteRender } = vi.hoisted(() => ({ paletteRender: vi.fn() }));
vi.mock('./CommandPalette', () => ({
  CommandPalette: () => {
    paletteRender();
    return <div data-testid="real-command-palette" />;
  },
}));

import { CommandPalette } from './LazyCommandPalette';

describe('LazyCommandPalette', () => {
  beforeEach(() => {
    useCommandPaletteStore.setState({ isOpen: false, query: '', mode: 'all' });
    paletteRender.mockClear();
  });

  afterEach(() => cleanup());

  it('stays unmounted while closed and loads on first open', async () => {
    render(<CommandPalette />);
    expect(screen.queryByTestId('real-command-palette')).toBeNull();
    expect(paletteRender).not.toHaveBeenCalled();

    await act(async () => {
      useCommandPaletteStore.getState().open();
    });
    expect(await screen.findByTestId('real-command-palette')).toBeTruthy();
    expect(paletteRender).toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useCommandPaletteStore.getState().isOpen).toBe(false);
    expect(screen.queryByTestId('real-command-palette')).toBeNull();
  });
});
