import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));
vi.mock('./NewAgentPage', () => { throw new Error('chunk missing'); });

import { NewAgentPage } from './LazyNewAgentPage';
import { useChromeStore } from '../chromeStore';

describe('the New agent page when its code cannot load', () => {
  const close = vi.fn();
  beforeEach(() => {
    close.mockReset();
    useChromeStore.setState({ closeNewAgent: close });
  });

  it('can be retried, or left with Cancel or Esc', async () => {
    const view = render(<NewAgentPage request={{ kind: 'durable' } as never} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load New agent.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(close).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(2);

    view.unmount();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(2);
  });
});
