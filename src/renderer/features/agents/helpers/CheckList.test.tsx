import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { CheckList } from './CheckList';

it('wraps a long path that has no place to break, instead of running past the dialog', () => {
  const text = `The Git worktree inside it, .clubhouse/${'x'.repeat(70)}, has 1 uncommitted file`;
  render(<CheckList lines={[{ kind: 'risk', text }]} />);
  expect(screen.getByText(text)).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
});
