import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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

  it('dismisses from the close button', () => {
    act(() => { useToastStore.getState().addToast('Saved', 'info'); });
    render(<ToastContainer />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});


describe('toast lifetime and announcements', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.setState({ toasts: [] });
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (document as unknown as { hidden?: boolean }).hidden;
  });
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  it('shows two, promotes FIFO, and gives queued entries their full eight seconds', () => {
    const add = useToastStore.getState().addToast;
    add('first', 'info'); add('second', 'error'); add('third', 'info');
    render(<ToastContainer />);
    expect(screen.getAllByTestId('toast-message')).toHaveLength(2);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByRole('alert')).toHaveAttribute('aria-live', 'assertive');
    advance(8000);
    expect(screen.getByRole('status')).toHaveTextContent('third');
    advance(7999);
    expect(screen.getByRole('status')).toBeInTheDocument();
    advance(1);
    expect(screen.queryByTestId('toast-message')).toBeNull();
  });
  it('pauses on hover and focus independently, retaining elapsed time', () => {
    useToastStore.getState().addToast('Undoable', 'info');
    render(<ToastContainer />);
    advance(3000);
    const toast = screen.getByTestId('toast-message');
    fireEvent.mouseEnter(toast);
    fireEvent.focus(screen.getByTestId('toast-dismiss'));
    advance(10000);
    fireEvent.mouseLeave(toast);
    advance(10000);
    expect(toast).toBeInTheDocument();
    fireEvent.blur(screen.getByTestId('toast-dismiss'), { relatedTarget: document.body });
    advance(4999);
    expect(toast).toBeInTheDocument();
    advance(1);
    expect(screen.queryByTestId('toast-message')).toBeNull();
  });
  it('pauses in a hidden document', () => {
    useToastStore.getState().addToast('Saved', 'info');
    render(<ToastContainer />);
    advance(2000);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    advance(20000);
    expect(screen.getByTestId('toast-message')).toBeInTheDocument();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    advance(6000);
    expect(screen.queryByTestId('toast-message')).toBeNull();
  });
});
