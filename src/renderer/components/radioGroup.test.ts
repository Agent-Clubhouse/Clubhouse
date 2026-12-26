import { createElement } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { moveRadio, moveTab } from './radioGroup';

it.each(['radio', 'tab'] as const)('skips disabled %s choices, including at the ends', (role) => {
  const select = vi.fn();
  const group = role === 'radio' ? 'radiogroup' : 'tablist';
  render(createElement('div', { role: group, onKeyDown: role === 'radio' ? moveRadio : moveTab },
    ['a', 'b', 'c', 'd', 'e'].map((name) => createElement('button', {
      role, key: name, disabled: name === 'a' || name === 'c', 'aria-disabled': name === 'e',
      onClick: () => select(name),
    }, name)),
  ));
  const [, b, , d] = screen.getAllByRole(role);
  b.focus();
  fireEvent.keyDown(b, { key: 'ArrowRight', ctrlKey: true });
  fireEvent.keyDown(b, { key: 'End', isComposing: true });
  expect(select).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(b, { key: 'ArrowRight' })).toBe(false);
  expect(d).toHaveFocus();
  fireEvent.keyDown(d, { key: 'ArrowRight' });
  expect(b).toHaveFocus();
  fireEvent.keyDown(b, { key: 'End' });
  fireEvent.keyDown(d, { key: 'Home' });
  expect(b).toHaveFocus();
  expect(select.mock.calls).toEqual([['d'], ['b'], ['d'], ['b']]);
});
