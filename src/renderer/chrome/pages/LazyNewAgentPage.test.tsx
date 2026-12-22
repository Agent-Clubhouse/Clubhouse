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
    render(<NewAgentPage request={{ kind: 'durable' } as never} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load New agent.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(close).toHaveBeenCalledTimes(1);
    // The page takes focus, so Esc works at once.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(2);
    // Esc for something else, such as a dialog over the page, isn't the page's.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('has focus from the moment it is shown, so an early Esc is not lost', async () => {
    const { container } = render(<NewAgentPage request={{ kind: 'durable' } as never} />);
    const focused = await new Promise<Element | null>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!container.querySelector('[role="alert"]')) return;
        observer.disconnect();
        resolve(document.activeElement);
      });
      observer.observe(container, { childList: true, subtree: true });
    });
    expect(focused).toBe(container.firstElementChild);
  });
});
