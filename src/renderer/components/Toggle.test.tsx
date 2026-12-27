import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import { Toggle } from './Toggle';

const RENDERER_ROOT = join(__dirname, '..');
// JSX attribute, object property or conditional expression that sets the switch role.
const SWITCH_ROLE = /\brole\s*(?:=\s*\{?|:)[^;{}<>\n]*?['"`]switch['"`]/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [path] : [];
  });
}

describe('Toggle', () => {
  it('is a switch whose aria-checked follows checked', () => {
    const { rerender } = render(<Toggle checked={false} onChange={() => {}} aria-label="Sounds" />);
    const sw = screen.getByRole('switch', { name: 'Sounds' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(sw).toHaveAttribute('data-on', 'false');
    rerender(<Toggle checked onChange={() => {}} aria-label="Sounds" />);
    expect(sw).toHaveAttribute('aria-checked', 'true');
    expect(sw).toHaveAttribute('data-on', 'true');
  });

  it('takes keyboard focus and toggles without submitting its form', async () => {
    const user = userEvent.setup();
    const change = vi.fn();
    const submit = vi.fn();
    const form = (checked: boolean) => (
      <form onSubmit={submit}>
        <span id="label">Sounds</span>
        <Toggle aria-labelledby="label" checked={checked} onChange={change} />
      </form>
    );
    const { rerender } = render(form(false));
    const sw = screen.getByRole('switch', { name: 'Sounds' });
    await user.tab();
    expect(sw).toHaveFocus();
    expect(sw).toHaveClass('focus-ring');
    await user.keyboard(' ');
    expect(change).toHaveBeenCalledExactlyOnceWith(true);
    rerender(form(true));
    await user.keyboard('{Enter}');
    expect(change.mock.calls).toEqual([[true], [false]]);
    expect(submit).not.toHaveBeenCalled();
  });

  it('uses the accent track when on and surface-1 when off', () => {
    const { rerender } = render(<Toggle checked={false} onChange={() => {}} />);
    expect(screen.getByRole('switch').className).toContain('bg-surface-1');
    rerender(<Toggle checked onChange={() => {}} />);
    expect(screen.getByRole('switch').className).toContain('bg-ctp-accent');
  });

  it('is 28x16 with a 12px knob that slides when on', () => {
    const { rerender } = render(<Toggle checked={false} onChange={() => {}} />);
    const sw = screen.getByRole('switch');
    expect(sw.className).toContain('w-7');
    expect(sw.className).toContain('h-4');
    const knob = sw.querySelector('span')!;
    expect(knob.className).toContain('w-3');
    expect(knob.className).toContain('translate-x-0');
    rerender(<Toggle checked onChange={() => {}} />);
    expect(sw.querySelector('span')!.className).toContain('translate-x-3');
  });

  it('calls onChange with the toggled value', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Toggle checked={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenLastCalledWith(true);
    rerender(<Toggle checked onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('does not call onChange when disabled', () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} disabled />);
    const sw = screen.getByRole('switch');
    expect(sw).toBeDisabled();
    expect(sw.className).toContain('opacity-50');
    fireEvent.click(sw);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('passes through extra button props', () => {
    render(<Toggle checked={false} onChange={() => {}} data-testid="t" aria-labelledby="lbl" />);
    expect(screen.getByTestId('t')).toHaveAttribute('aria-labelledby', 'lbl');
  });
});

describe('one switch component', () => {
  it('recognizes the ways of hand-rolling a switch', () => {
    for (const source of ['role="switch"', "role={'switch'}", "{ role: 'switch' }", "role={on ? 'switch' : undefined}"]) {
      expect(source).toMatch(SWITCH_ROLE);
    }
    expect("screen.getByRole('switch')").not.toMatch(SWITCH_ROLE);
  });

  it('sets the switch role only in components/Toggle.tsx', () => {
    const owners = sourceFiles(RENDERER_ROOT)
      .filter((path) => SWITCH_ROLE.test(readFileSync(path, 'utf8')))
      .map((path) => relative(RENDERER_ROOT, path).split(sep).join('/'));
    expect(owners).toEqual(['components/Toggle.tsx']);
  });
});
