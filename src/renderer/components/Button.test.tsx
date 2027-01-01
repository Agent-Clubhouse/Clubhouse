import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Button } from './Button';

describe('Button', () => {
  it('defaults to a 28px ghost button of type button', () => {
    render(<Button>Cancel</Button>);
    const b = screen.getByRole('button', { name: 'Cancel' });
    expect(b).toHaveAttribute('type', 'button');
    expect(b).toHaveAttribute('data-kind', 'ghost');
    expect(b.className).toContain('h-7');
    expect(b.className).toContain('rounded-md');
    expect(b.className).toContain('text-xs');
    expect(b.className).toContain('border-ctp-overlay1');
  });

  it.each([
    ['primary', 'bg-ctp-accent', 'text-ctp-on-accent'],
    ['ghost', 'border-ctp-overlay1', 'text-ctp-text'],
    ['quiet', 'bg-surface-0/40', 'border-ctp-overlay1'],
    ['danger', 'border-ctp-error', 'text-ctp-red'],
    ['danger-solid', 'bg-ctp-error', 'text-ctp-base'],
  ] as const)('styles the %s kind', (kind, a, b) => {
    render(<Button kind={kind}>Go</Button>);
    const el = screen.getByRole('button');
    expect(el.className).toContain(a);
    expect(el.className).toContain(b);
  });

  it('fills the danger kind with surface0 on hover, the fill themes.test.ts checks its text against (#5826)', () => {
    render(<Button kind="danger">Delete</Button>);
    expect(screen.getByRole('button').className).toContain('enabled:hover:bg-surface-0');
  });

  it.each(['ghost', 'quiet', 'danger'] as const)('gives a labelled %s button a visible shape at rest and a keyboard focus outline', (kind) => {
    render(<Button kind={kind}>Go</Button>);
    const el = screen.getByRole('button');
    expect(el).not.toHaveClass('border-transparent');
    expect(el).toHaveClass('focus-visible:outline-2');
  });

  it('keeps an icon-only quiet button borderless', () => {
    render(<Button kind="quiet" icon={<svg />} aria-label="Close" />);
    expect(screen.getByRole('button')).toHaveClass('border-transparent', 'bg-transparent');
  });

  it('is square when it has only an icon', () => {
    render(<Button kind="quiet" icon={<svg />} aria-label="Pop out" />);
    const b = screen.getByRole('button', { name: 'Pop out' });
    expect(b.className).toContain('w-7');
    expect(b.className).toContain('px-0');
    expect(b.querySelector('svg')?.parentElement).toHaveClass('[&>svg]:w-3.5', '[&>svg]:h-3.5');
  });

  it('keeps the same square target when opting into a 16px icon', () => {
    render(<Button kind="quiet" icon={<svg />} iconSize={16} aria-label="Settings" />);
    const b = screen.getByRole('button', { name: 'Settings' });
    expect(b).toHaveClass('w-7', 'h-7', 'px-0');
    expect(b).not.toHaveClass('px-2.5');
    const icon = b.querySelector('svg')?.parentElement;
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    expect(icon).toHaveClass('flex-shrink-0', '[&>svg]:w-4', '[&>svg]:h-4');
  });

  it('pads a labelled button with an icon', () => {
    render(<Button icon={<svg />}>Pop out</Button>);
    const b = screen.getByRole('button');
    expect(b).toHaveClass('px-2.5');
    expect(b.querySelector('svg')?.parentElement).toHaveClass('[&>svg]:w-3.5', '[&>svg]:h-3.5');
  });

  it('forwards clicks, refs and props, and respects disabled', () => {
    const onClick = vi.fn();
    const ref = { current: null as HTMLButtonElement | null };
    const { rerender } = render(<Button ref={ref} onClick={onClick} data-testid="b" type="submit">Save</Button>);
    fireEvent.click(screen.getByTestId('b'));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(ref.current).toBe(screen.getByTestId('b'));
    expect(screen.getByTestId('b')).toHaveAttribute('type', 'submit');
    rerender(<Button onClick={onClick} data-testid="b" disabled>Save</Button>);
    fireEvent.click(screen.getByTestId('b'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
