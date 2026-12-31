import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ToastContainer } from './ToastContainer';
import { useToastStore } from '../stores/toastStore';

describe('ToastContainer', () => {
  beforeEach(() => { useToastStore.setState({ toasts: [] }); });

  it('renders nothing without toasts', () => {
    const { container } = render(<ToastContainer />);
    expect(container.firstChild).toBeNull();
  });

  it('runs a toast action once and closes the toast', () => {
    const onClick = vi.fn();
    act(() => { useToastStore.getState().addToast('Tip', 'info', { label: 'Open settings', onClick }); });
    render(<ToastContainer />);
    fireEvent.click(screen.getByTestId('toast-action'));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('toast-message')).not.toBeInTheDocument();
  });

  it('draws no action button without one', () => {
    act(() => { useToastStore.getState().addToast('Saved', 'info'); });
    render(<ToastContainer />);
    expect(screen.queryByTestId('toast-action')).not.toBeInTheDocument();
  });

  it('draws a status dot in place of glyphs, red for errors', () => {
    act(() => {
      useToastStore.getState().addToast('Saved', 'info');
      useToastStore.getState().addToast('It broke', 'error');
    });
    render(<ToastContainer />);
    const [info, error] = screen.getAllByTestId('toast-message');
    expect(info.textContent).not.toMatch(/[●✕✓]/);
    expect(info.querySelector('span[aria-hidden="true"]')!.className).toContain('bg-ctp-info');
    expect(error.querySelector('span[aria-hidden="true"]')!.className).toContain('bg-ctp-error');
    expect(info.className).toContain('bg-ctp-mantle');
    expect(info.className).toContain('rounded-lg');
  });

  it('keeps a sticky toast until it is dismissed, and closes others by themselves', () => {
    vi.useFakeTimers();
    try {
      act(() => {
        useToastStore.getState().addToast('Saved', 'info');
        useToastStore.getState().addToast('Keep this commit', 'error', undefined, undefined, true);
      });
      render(<ToastContainer />);
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(screen.getAllByTestId('toast-message').map(toast => toast.textContent)).toEqual(['Keep this commit']);
    } finally {
      vi.useRealTimers();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('scrolls when notices outgrow the window, without blocking clicks beside them', () => {
    act(() => { for (let i = 0; i < 30; i++) useToastStore.getState().addToast(`Notice ${i}`, 'error', undefined, undefined, true); });
    render(<ToastContainer />);
    expect(screen.getByTestId('toast-container')).toHaveClass('max-h-screen', 'overflow-y-auto', 'pointer-events-none');
    for (const toast of screen.getAllByTestId('toast-message')) expect(toast).toHaveClass('pointer-events-auto', 'flex-shrink-0');
  });

  it('dismisses from the close button', () => {
    act(() => { useToastStore.getState().addToast('Saved', 'info'); });
    render(<ToastContainer />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
