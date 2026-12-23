/** The shell's own pieces, from plain props (#4352). */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { joinNames } from '../../../../shared/join-names';
import { SaveBar } from './SaveBar';

const bar = (names: string[], saving = false) => ({ names, saving, saveAll: vi.fn(), discard: vi.fn() });

describe('SaveBar', () => {
  it('is gone with nothing unsaved', () => {
    expect(render(<SaveBar bar={bar([])} isRunning={false} />).container).toBeEmptyDOMElement();
  });

  it('names what is unsaved and passes Save and Discard on', () => {
    const state = bar(['instructions', 'permissions']);
    render(<SaveBar bar={state} isRunning={false} />);
    expect(screen.getByText('Unsaved changes to instructions and permissions')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(state.saveAll).toHaveBeenCalledOnce();
    expect(state.discard).toHaveBeenCalledOnce();
  });

  it('holds Save while the agent runs, and both while saving', () => {
    const { rerender } = render(<SaveBar bar={bar(['permissions'])} isRunning />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled();
    rerender(<SaveBar bar={bar(['permissions'], true)} isRunning={false} />);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled();
  });
});

describe('joinNames', () => {
  it('reads as a list', () => {
    expect([[], ['a'], ['a', 'b'], ['a', 'b', 'c']].map(joinNames)).toEqual(['', 'a', 'a and b', 'a, b and c']);
  });
});
