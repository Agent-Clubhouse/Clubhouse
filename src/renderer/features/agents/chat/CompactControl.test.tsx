import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { CompactControlTrigger, ControlPopover } from './CompactControl';
import { BrainIcon } from './icons';
function Control() {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <><CompactControlTrigger ref={trigger} icon={<BrainIcon />} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>Effort</CompactControlTrigger>
    {open && <ControlPopover role="menu" label="Effort" summary="Change effort for this session." trigger={trigger} onClose={() => setOpen(false)}>
      <button role="menuitemradio" aria-checked={true}>Medium</button><button role="menuitemradio" aria-checked={false}>High</button>
    </ControlPopover>}</>;
}
it('focuses the selected choice, supports arrow navigation and restores focus on Escape', () => {
  render(<Control />);
  const trigger = screen.getByRole('button', { name: 'Effort' });
  fireEvent.click(trigger);
  expect(screen.getByRole('menuitemradio', { name: 'Medium' })).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(screen.getByRole('menuitemradio', { name: 'High' })).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: 'Home' });
  expect(screen.getByRole('menuitemradio', { name: 'Medium' })).toHaveFocus();
  expect(screen.getByRole('menu')).toHaveClass('max-w-[calc(100vw-24px)]', 'max-h-[calc(100vh-24px)]', 'overflow-y-auto');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(trigger).toHaveFocus();
  expect(screen.queryByRole('menu')).toBeNull();
});
