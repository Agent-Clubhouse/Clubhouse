import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

vi.mock('./WelcomeTour', () => { throw new Error('chunk missing'); });

import { useUIStore } from '../../stores/uiStore';
import { WelcomeTour } from './LazyWelcomeTour';
import { useWelcomeTourStore } from './welcomeTourStore';

it('still closes when the person opens something else, even if the scenes never load', async () => {
  useUIStore.setState({ explorerTab: 'agents' });
  useWelcomeTourStore.setState({ open: true });
  render(<WelcomeTour />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the welcome tour.');
  fireEvent.pointerDown(document.body);
  act(() => useUIStore.setState({ explorerTab: 'settings' }));
  expect(useWelcomeTourStore.getState().open).toBe(false);
});
