import { typePrompt, promptSource, promptSelection } from './prompt-editor.testing';
import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MINIMAL_CHAT_CAPABILITIES, type AvailableCommand } from '../../../../shared/chat';
import { Composer, type ComposerProps } from './Composer';

const COMMANDS: AvailableCommand[] = [
  { name: 'effort', description: 'Set reasoning effort' },
  { name: 'compact', description: 'Compact the context' },
  { name: 'review' },
];

/** The CLI's own commands, which only run at the start of a message, beside a skill that works anywhere. */
const MIXED: AvailableCommand[] = [
  { name: 'compact', description: 'Compact the context', startOnly: true },
  { name: 'code-review', description: 'Review the diff (skill)' },
  { name: 'clear', startOnly: true },
];

let setDraftFromOutside: (text: string) => void = () => {};

function Harness(props: Partial<ComposerProps>) {
  const [text, setText] = useState('');
  setDraftFromOutside = setText;
  return (
    <Composer
      agentName="gallant-swift"
      capabilities={{ ...MINIMAL_CHAT_CAPABILITIES, slashCommands: true }}
      running={false}
      model={null}
      effort={null}
      commands={COMMANDS}
      text={text}
      onTextChange={setText}
      onSend={vi.fn()}
      onStop={vi.fn()}
      {...props}
    />
  );
}

const box = () => screen.getByLabelText('Message') as HTMLElement;
/** Types the whole value with the caret at `caret` (the end by default). */
function type(value: string, caret = value.length) {
  const el = box();
  typePrompt(el, value, caret);
}
const menu = () => screen.queryByTestId('chat-slash-menu');

describe('Composer slash menu (#2090)', () => {
  it('keeps focus in Message and exposes the highlighted suggestion only while the menu is open', () => {
    render(<Harness />);
    const editor = box();
    editor.focus();
    type('/');
    const list = screen.getByRole('listbox', { name: 'Slash commands' });
    expect(list.id).not.toBe('');
    expect(editor).toHaveAttribute('aria-controls', list.id);
    expect(editor).toHaveAttribute('aria-autocomplete', 'list');
    for (const option of screen.getAllByRole('option')) expect(option.tabIndex).toBe(-1);
    const active = () => document.getElementById(editor.getAttribute('aria-activedescendant')!);
    expect(active()).toHaveTextContent('/effort');
    fireEvent.keyDown(editor, { key: 'ArrowUp' });
    expect(editor).toHaveFocus();
    expect(active()).toHaveTextContent('/review');
    expect(active()).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(editor).not.toHaveAttribute('aria-activedescendant');
    expect(editor).not.toHaveAttribute('aria-controls');
    expect(editor).not.toHaveAttribute('aria-autocomplete');
  });

  it('bounds the list to the composer and allows long command names to shrink', () => {
    const name = 'long-command-'.repeat(8);
    render(<Harness commands={[{ name }]} />);
    type('/');
    expect(menu()).toHaveClass('max-w-full');
    expect(screen.getByText('/' + name)).toHaveClass('truncate');
  });

  it('opens for a slash after other text and completes in place', () => {
    render(<Harness />);
    type('this is a test message for the screenshot /effor');
    expect(menu()).toHaveTextContent('/effort');
    fireEvent.keyDown(box(), { key: 'Tab' });
    expect(promptSource(box())).toBe('this is a test message for the screenshot /effort ');
    expect(menu()).toBeNull();
  });

  it('completes a slash in the middle and keeps the text after it', () => {
    render(<Harness />);
    type('please /co then stop', 10);
    expect(menu()).toHaveTextContent('/compact');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(promptSource(box())).toBe('please /compact then stop');
  });

  it('still works at the start of the message', () => {
    render(<Harness />);
    type('/re');
    expect(menu()).toHaveTextContent('/review');
    fireEvent.mouseDown(screen.getByRole('option', { name: /review/ }));
    expect(promptSource(box())).toBe('/review ');
  });

  it('accepts assistive technology activation without a preceding mousedown', () => {
    render(<Harness />);
    type('/co');
    fireEvent.click(screen.getByRole('option', { name: /compact/ }));
    expect(promptSource(box())).toBe('/compact ');
    expect(menu()).toBeNull();
  });

  it('Esc closes the menu, keeps the text and does not stop the turn', () => {
    const onStop = vi.fn();
    render(<Harness running onStop={onStop} capabilities={{ ...MINIMAL_CHAT_CAPABILITIES, slashCommands: true, interrupt: true }} />);
    type('hello /eff');
    expect(menu()).not.toBeNull();
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(menu()).toBeNull();
    expect(promptSource(box())).toBe('hello /eff');
    expect(onStop).not.toHaveBeenCalled();
    // Typing on in the same word keeps it closed; a new slash word opens it again.
    type('hello /effo');
    expect(menu()).toBeNull();
    type('hello /effo /co');
    expect(menu()).toHaveTextContent('/compact');
  });

  it('sends plain text containing a slash as typed', () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    type('compare src/a.ts and/or /tmp/b');
    expect(menu()).toBeNull();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('compare src/a.ts and/or /tmp/b', 'send');
  });

  it('sends after Esc dismisses a menu', () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    type('ship it /co');
    fireEvent.keyDown(box(), { key: 'Escape' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('ship it /co', 'send');
  });

  it('sends a complete command typed mid-message on Enter', () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    type('then /compact');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('then /compact', 'send');
  });

  it('a pick that changes nothing leaves no caret jump for the next edit', () => {
    render(<Harness />);
    type('/effort foo', 7);
    fireEvent.keyDown(box(), { key: 'Tab' });
    expect(promptSource(box())).toBe('/effort foo');
    expect(promptSelection(box())[0]).toBe(8);
    type('a/effort foo', 1);
    expect(promptSelection(box())[0]).toBe(1);
  });

  it('a draft changed from outside opens no menu until the user types', () => {
    render(<Harness />);
    type('hello!', 6);
    act(() => setDraftFromOutside('see /co'));
    expect(promptSource(box())).toBe('see /co');
    expect(menu()).toBeNull();
    type('see /com');
    expect(menu()).toHaveTextContent('/compact');
  });

  it('Enter after a bare slash sends; Tab still picks', () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    type('yes and /');
    expect(menu()).not.toBeNull();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('yes and /', 'send');
    type('yes and /');
    fireEvent.keyDown(box(), { key: 'Tab' });
    expect(promptSource(box())).toBe('yes and /effort ');
  });

  it('an Enter that commits an IME composition does not pick', () => {
    render(<Harness />);
    type('hi /co');
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
    expect(promptSource(box())).toBe('hi /co');
  });

  it('a failed send restoring the same draft opens no menu on its own', () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    type('see /compact');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('see /compact', 'send');
    act(() => setDraftFromOutside('see /compact'));
    expect(menu()).toBeNull();
  });

  it('an IME-composing Esc with the menu open does not stop the turn', () => {
    const onStop = vi.fn();
    render(<Harness running onStop={onStop} capabilities={{ ...MINIMAL_CHAT_CAPABILITIES, slashCommands: true, interrupt: true }} />);
    type('hi /co');
    fireEvent.keyDown(box(), { key: 'Escape', isComposing: true });
    expect(onStop).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  describe('start-only commands (#2135)', () => {
    it('offers built-ins at the start of the message, after leading whitespace too', () => {
      render(<Harness commands={MIXED} />);
      type('/c');
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
        expect.stringContaining('/compact'), expect.stringContaining('/code-review'), expect.stringContaining('/clear'),
      ]);
      type('  \n/c');
      expect(screen.getAllByRole('option')).toHaveLength(3);
    });

    it('offers only commands that work mid-message after other text', () => {
      render(<Harness commands={MIXED} />);
      type('please run /c');
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('/code-review')]);
    });

    it('opens no menu mid-message when only built-ins match', () => {
      render(<Harness commands={MIXED} />);
      type('then /cl');
      expect(menu()).toBeNull();
    });
  });
});

it('completes a slash inside a formatted list item without losing the list', () => {
  render(<Harness />);
  type('- **hello** /co');
  expect(menu()).toHaveTextContent('/compact');
  fireEvent.keyDown(box(), { key: 'Tab' });
  expect(promptSource(box())).toBe('- **hello** /compact ');
  expect(box().querySelector('li strong')).toHaveTextContent('hello');
});
