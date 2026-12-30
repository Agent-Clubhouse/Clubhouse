import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, within } from '@testing-library/react';
import { CLASSIC_LIGHT_SIDES } from '../../../../shared/theme-palettes/classic-light-sides';
import { PAIRED_LIGHT_SIDES } from '../../../../shared/theme-palettes/paired-light-sides';
import { useThemeStore } from '../../../stores/themeStore';
import { BUILTIN_THEMES, registerTheme, unregisterTheme } from '../../../themes';
import { ZoneCard } from './ZoneCard';
import type { ZoneCanvasView } from './canvas-types';

vi.mock('./InlineRename', () => ({
  InlineRename: ({ value }: { value: string }) => <span data-testid="inline-rename">{value}</span>,
}));

function makeZone(overrides?: Partial<ZoneCanvasView>): ZoneCanvasView {
  return {
    id: 'zone-1',
    type: 'zone',
    position: { x: 100, y: 200 },
    size: { width: 600, height: 400 },
    title: 'Test Zone',
    displayName: 'Test Zone',
    zIndex: 5,
    themeId: 'catppuccin-mocha',
    containedViewIds: [],
    metadata: {},
    ...overrides,
  };
}

function renderZoneCard(overrides?: Partial<ZoneCanvasView>) {
  const handlers = {
    onRename: vi.fn(),
    onThemeChange: vi.fn(),
    onDelete: vi.fn(),
    onDragStart: vi.fn(),
    onStartWireDrag: vi.fn(),
  };
  const result = render(
    <ZoneCard zone={makeZone(overrides)} mcpEnabled={false} {...handlers} />,
  );
  return { ...result, ...handlers };
}

describe('ZoneCard', () => {
  beforeEach(() => {
    // Clean up any portaled elements from previous tests
    document.body.querySelectorAll('[data-testid="zone-theme-picker"]').forEach((el) => el.remove());
  });

  it('renders at zone position with correct z-index', () => {
    const { getByTestId } = renderZoneCard();
    const el = getByTestId('zone-card-zone-1');
    expect(el.style.left).toBe('100px');
    expect(el.style.top).toBe('200px');
    expect(el.style.zIndex).toBe('6'); // zone.zIndex + 1
  });

  describe('theme picker z-index', () => {
    it('renders theme picker into document.body via portal', () => {
      const { getByRole } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));

      // Picker should be in document.body, not inside the zone card
      const picker = document.querySelector('[data-testid="zone-theme-picker"]');
      expect(picker).toBeTruthy();
      expect(picker!.parentElement).toBe(document.body);
    });

    it('theme picker has z-index above canvas cards', () => {
      const { getByRole } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));

      const picker = document.querySelector('[data-testid="zone-theme-picker"]') as HTMLElement;
      expect(picker.style.zIndex).toBe('10000');
    });

    it('theme picker uses fixed positioning', () => {
      const { getByRole } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));

      const picker = document.querySelector('[data-testid="zone-theme-picker"]') as HTMLElement;
      expect(picker.classList.contains('fixed')).toBe(true);
    });
  });

  describe('theme picker scroll isolation', () => {
    it('stops wheel events from propagating to canvas', () => {
      const { getByRole } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));

      const picker = document.querySelector('[data-testid="zone-theme-picker"]') as HTMLElement;
      expect(picker).toBeTruthy();
      // Wheel on the picker should not bubble to parent (canvas zoom prevention)
      fireEvent.wheel(picker);
      // Picker remains open after wheel — event was handled
      expect(document.querySelector('[data-testid="zone-theme-picker"]')).toBeTruthy();
    });

    it('stops mousedown from propagating through the portal', () => {
      const { getByRole } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));

      const picker = document.querySelector('[data-testid="zone-theme-picker"]') as HTMLElement;
      expect(picker).toBeTruthy();

      // Mousedown on picker should not close it (canvas drag prevention)
      fireEvent.mouseDown(picker);
      expect(document.querySelector('[data-testid="zone-theme-picker"]')).toBeTruthy();
    });
  });

  describe('theme picker outside-click dismissal', () => {
    it('closes picker on mousedown outside both button and picker', () => {
      const { getByRole } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));
      expect(document.querySelector('[data-testid="zone-theme-picker"]')).toBeTruthy();

      // Click outside — dispatched on window
      fireEvent.mouseDown(document.body);
      expect(document.querySelector('[data-testid="zone-theme-picker"]')).toBeNull();
    });

    it('keeps picker open when clicking inside it', () => {
      const { getByRole } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));

      const picker = document.querySelector('[data-testid="zone-theme-picker"]') as HTMLElement;
      fireEvent.mouseDown(picker);
      expect(document.querySelector('[data-testid="zone-theme-picker"]')).toBeTruthy();
    });
  });

  describe('theme selection', () => {
    it('selects a pair by its original, explains a borrowed side and keeps plugin choices', () => {
      const previous = useThemeStore.getState().paired;
      const pluginId = 'plugin:zone:paper';
      registerTheme({ ...BUILTIN_THEMES.frost, id: pluginId, name: 'Studio Paper' });
      useThemeStore.setState({ paired: { appearance: 'light', side: 'light' } });
      const view = renderZoneCard({ themeId: 'polar-night' });
      try {
        const open = () => {
          fireEvent.click(view.getByRole('button', { name: 'Zone theme' }));
          return within(view.getByTestId('zone-theme-picker'));
        };
        const picker = open();
        expect(picker.getAllByRole('button')).toHaveLength(40);
        const frost = picker.getByRole('button', { name: 'Frost' });
        expect(picker.getByRole('button', { pressed: true })).toBe(frost);
        expect(frost).toHaveClass('border-ctp-accent');
        expect(picker.queryByRole('button', { name: 'Polar Night' })).toBeNull();

        const gruvbox = picker.getByRole('button', { name: 'Gruvbox' });
        expect(gruvbox).toHaveAttribute('aria-pressed', 'false');
        expect(within(gruvbox).queryByText(/stand-in/i)).toBeNull();
        expect(gruvbox).toHaveStyle({ backgroundColor: CLASSIC_LIGHT_SIDES.gruvbox.palette.colors.base });
        fireEvent.click(gruvbox);
        expect(view.onThemeChange).toHaveBeenLastCalledWith('gruvbox-dark');

        const seattle = open().getByRole('button', { name: 'Seattle' });
        expect(seattle).toHaveAttribute('aria-pressed', 'false');
        expect(within(seattle).queryByText(/stand-in/i)).toBeNull();
        expect(seattle).toHaveStyle({ backgroundColor: PAIRED_LIGHT_SIDES.seattle.palette.colors.base });
        fireEvent.click(seattle);
        // Storing Golden Hour here would switch to a different pair when the system changes.
        expect(view.onThemeChange).toHaveBeenLastCalledWith('seattle');
        fireEvent.click(open().getByRole('button', { name: 'Studio Paper' }));
        expect(view.onThemeChange).toHaveBeenLastCalledWith(pluginId);
        fireEvent.click(open().getByRole('button', { name: 'Frost' }));
        expect(view.onThemeChange).toHaveBeenLastCalledWith('frost');
      } finally {
        view.unmount();
        unregisterTheme(pluginId);
        useThemeStore.setState({ paired: previous });
      }
    });

    it('calls onThemeChange when a theme is selected', () => {
      const { getByRole, onThemeChange } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));

      const picker = document.querySelector('[data-testid="zone-theme-picker"]') as HTMLElement;
      fireEvent.click(within(picker).getByRole('button', { name: 'Catppuccin Latte' }));

      expect(onThemeChange).toHaveBeenCalledWith('catppuccin-latte');
    });

    it('closes picker after selection', () => {
      const { getByRole } = renderZoneCard();
      fireEvent.click(getByRole('button', { name: 'Zone theme' }));
      expect(document.querySelector('[data-testid="zone-theme-picker"]')).toBeTruthy();

      const picker = document.querySelector('[data-testid="zone-theme-picker"]') as HTMLElement;
      fireEvent.click(within(picker).getByRole('button', { name: 'Catppuccin Mocha' }));

      expect(document.querySelector('[data-testid="zone-theme-picker"]')).toBeNull();
    });
  });
});
