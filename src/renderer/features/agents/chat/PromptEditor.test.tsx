import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { undo } from 'prosemirror-history';
import { ECHO_WINDOW_MS, PromptEditor, promptView } from './PromptEditor';
import { insertPlainText, softReturn } from './prompt-editor';
import { serializePrompt } from './prompt-codec';
import { pastedDrafts } from './prompt-editor.testing';

/** #3564: the owner hands text back through props after the editor reported it,
 * and React can run those effects after the next keystroke. */
function mount(text = '', overrides: Partial<{ disabled: boolean; onPasteFiles: (event: ClipboardEvent) => boolean }> = {}) {
  const onChange = vi.fn();
  const onPasteFiles = overrides.onPasteFiles ?? vi.fn(() => false);
  const props = (value: string) => ({
    text: value, onChange, onSelection: vi.fn(), onKeyDown: () => false, onPasteFiles,
    disabled: overrides.disabled,
    placeholder: '', description: '', line: false,
  });
  const view = render(<PromptEditor {...props(text)} />);
  const editor = view.container.querySelector<HTMLElement>('[role="textbox"]')!;
  return {
    editor, onChange, onPasteFiles, rerenderWith: (value: string) => view.rerender(<PromptEditor {...props(value)} />),
    source: () => serializePrompt(promptView(editor).state.doc).text,
  };
}

describe('PromptEditor draft sync', () => {
  it('exit, then undo, still finds the list when the owner hands each draft back late', () => {
    const { editor, rerenderWith, onChange, source } = mount('');
    const view = promptView(editor);
    // Convert, exit, and undo all happen before React hands any prop back.
    act(() => { view.dispatch(view.state.tr.insertText('-')); });
    const at = view.state.selection.from;
    act(() => { view.someProp('handleTextInput', (fn) => fn(view, at, at, ' ', () => view.state.tr.insertText(' '))); });
    expect(view.dom.querySelectorAll('ul > li')).toHaveLength(1);
    act(() => { softReturn(view); });
    expect(view.dom.querySelectorAll('ul')).toHaveLength(0);
    act(() => { undo(view.state, view.dispatch); });
    expect(view.dom.querySelectorAll('ul > li')).toHaveLength(1);
    const echoes = onChange.mock.calls.map(([text]) => text as string);
    expect(echoes.length).toBeGreaterThan(2);
    for (const text of echoes) act(() => rerenderWith(text));
    expect(source()).toBe('- ');
    expect(view.dom.querySelectorAll('ul > li')).toHaveLength(1);
    // The history survived: the exit can be undone and redone from here.
    expect(undo(view.state, view.dispatch)).toBe(true);
  });

  it('still replaces the draft when the owner sets text the editor never reported', () => {
    const { editor, rerenderWith, source } = mount('draft');
    const view = promptView(editor);
    act(() => { view.dispatch(view.state.tr.insertText('!')); });
    act(() => rerenderWith('restored'));
    expect(source()).toBe('restored');
    expect(undo(view.state, view.dispatch)).toBe(false);
  });

  describe('echoes that never came back', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 }); });
    afterEach(() => { vi.useRealTimers(); });
    const type = (view: ReturnType<typeof promptView>, text: string) => act(() => { view.dispatch(view.state.tr.insertText(text)); });

    it('a text that came and went in one batch cannot swallow a later external clear', () => {
      const { editor, rerenderWith, source } = mount('');
      const view = promptView(editor);
      type(view, 'h');
      act(() => { view.dispatch(view.state.tr.delete(1, 2)); });
      // Both renders coalesced away: the owner still has '' and never saw 'h'.
      vi.advanceTimersByTime(ECHO_WINDOW_MS + 500);
      type(view, 'h');
      act(() => rerenderWith('h'));
      // Sending clears the draft from outside.
      act(() => rerenderWith(''));
      expect(source()).toBe('');
    });

    it('a text typed and deleted in one batch cannot swallow a later external edit', () => {
      const { editor, rerenderWith, source } = mount('a');
      const view = promptView(editor);
      view.focus();
      act(() => { view.dispatch(view.state.tr.insertText('b', view.state.doc.content.size - 1)); });
      act(() => { view.dispatch(view.state.tr.delete(view.state.doc.content.size - 2, view.state.doc.content.size - 1)); });
      expect(source()).toBe('a');
      vi.advanceTimersByTime(ECHO_WINDOW_MS + 500);
      act(() => rerenderWith('ab'));
      expect(source()).toBe('ab');
    });

    it('an echo inside the window is still recognised as late', () => {
      const { editor, rerenderWith, source } = mount('');
      const view = promptView(editor);
      type(view, 'a');
      vi.advanceTimersByTime(ECHO_WINDOW_MS - 500);
      type(view, 'b');
      act(() => rerenderWith('a'));
      expect(source()).toBe('ab');
      act(() => rerenderWith('ab'));
      expect(source()).toBe('ab');
    });
  });
});

describe('pasted text after a restore', () => {
  const paste = (editor: HTMLElement, text: string) => act(() => { insertPlainText(promptView(editor), text); });
  const type = (editor: HTMLElement, text: string) => act(() => {
    const view = promptView(editor);
    view.dispatch(view.state.tr.insertText(text, view.state.doc.content.size - 1));
  });
  const last = (onChange: ReturnType<typeof vi.fn>) => onChange.mock.calls.at(-1)?.[0] as string;

  it.each(pastedDrafts)('survives a remount and the next keystroke: %j', (text) => {
    const first = mount('');
    paste(first.editor, text);
    expect(last(first.onChange)).toBe(text);
    // Switching agents or showing an approval card mounts a new editor on the stored draft.
    const second = mount(last(first.onChange));
    expect(second.source()).toBe(text);
    type(second.editor, '!');
    expect(last(second.onChange)).toBe(`${text}!`);
  });

  it.each(pastedDrafts)('survives a failed-send restore and the next keystroke: %j', (text) => {
    const { editor, onChange, rerenderWith, source } = mount('');
    paste(editor, text);
    act(() => rerenderWith(text));
    // Sending clears the draft, and a failed send puts it back.
    act(() => rerenderWith(''));
    act(() => rerenderWith(text));
    expect(source()).toBe(text);
    type(editor, '!');
    expect(last(onChange)).toBe(`${text}!`);
  });
});

// Disabled composers still need native mouse selection so users can copy drafts.
describe('disabled composer selection', () => {
  it('leaves a primary mouse press available to native drag selection', () => {
    const { editor } = mount('copy this draft');
    const view = promptView(editor);
    act(() => view.setProps({ editable: () => false }));
    vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: -1 });
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    act(() => editor.dispatchEvent(press));
    expect(view.editable).toBe(false);
    expect(press.defaultPrevented).toBe(false);
  });
});

describe('rich-text paste and drop', () => {
  function pasteClipboard(editor: HTMLElement, data: { plain?: string; html?: string; files?: File[] }) {
    const types: string[] = [];
    if (data.plain !== undefined) types.push('text/plain');
    if (data.html !== undefined) types.push('text/html');
    fireEvent.paste(editor, {
      clipboardData: {
        files: data.files ?? [],
        types,
        getData: (kind: string) => (kind === 'text/plain' ? (data.plain ?? '') : kind === 'text/html' ? (data.html ?? '') : ''),
      },
    });
  }

  it('converts rich HTML paste to Markdown and inserts via plain-text transaction without HTML DOM nodes', () => {
    const { editor, source } = mount('');
    pasteClipboard(editor, {
      plain: 'Title\nBold and italic\nOne\nTwo',
      html: '<h2>Title</h2><p><strong>Bold</strong> and <em>italic</em></p><ul><li>One</li><li>Two</li></ul><script>alert(1)</script>',
    });
    expect(source()).toBe('## Title\n\n**Bold** and *italic*\n\n- One\n- Two');
    expect(editor.querySelector('h2, strong, em, ul, li, script')).toBeNull();
  });

  it('inserts plain-text-only paste verbatim without escaping Markdown syntax', () => {
    const { editor, source } = mount('');
    const plain = 'foo_bar_baz * a * b # heading\n[arr](0) **already**';
    pasteClipboard(editor, { plain });
    expect(source()).toBe(plain);
    expect(editor.querySelector('strong, em, a, h1')).toBeNull();
  });

  it.each([
    ['Cmd+Shift+V', { metaKey: true, shiftKey: true, key: 'v' }],
    ['Ctrl+Shift+V', { ctrlKey: true, shiftKey: true, key: 'v' }],
    ['Cmd+Option+Shift+V', { metaKey: true, altKey: true, shiftKey: true, key: 'v' }],
    ['macOS Cmd+Option+Shift+V dead-key glyph', { metaKey: true, altKey: true, shiftKey: true, key: '◊', code: 'KeyV' }],
  ])('%s pastes literal plain text even when rich HTML is present, and the next normal paste converts rich text again', (_label, shortcut) => {
    const { editor, source } = mount('');
    fireEvent.keyDown(editor, shortcut);
    pasteClipboard(editor, {
      plain: 'plain fallback text',
      html: '<p><strong>rich</strong> <a href="https://example.com">link</a></p>',
    });
    expect(source()).toBe('plain fallback text');

    // A normal paste immediately after converts rich text again.
    pasteClipboard(editor, {
      plain: ' and bold',
      html: '<p> and <strong>bold</strong></p>',
    });
    expect(source()).toBe('plain fallback textand **bold**');
  });

  it('clears an unconsumed plain-paste shortcut when a normal Cmd/Ctrl+V follows', () => {
    const { editor, source } = mount('');
    fireEvent.keyDown(editor, { metaKey: true, shiftKey: true, key: 'v' });
    fireEvent.keyDown(editor, { metaKey: true, key: 'v' });
    pasteClipboard(editor, {
      plain: 'bold text',
      html: '<strong>bold text</strong>',
    });
    expect(source()).toBe('**bold text**');
  });

  it('lets onPasteFiles intercept file/image pastes before handlePaste', () => {
    const onPasteFiles = vi.fn(() => true);
    const { editor, source } = mount('', { onPasteFiles });
    const file = new File(['png'], 'shot.png', { type: 'image/png' });
    pasteClipboard(editor, {
      plain: 'ignored',
      html: '<b>ignored</b>',
      files: [file],
    });
    expect(onPasteFiles).toHaveBeenCalledOnce();
    expect(source()).toBe('');
  });

  it('keeps handleDrop limited to literal plain text and ignores dropped HTML', () => {
    const { editor, source } = mount('');
    const view = promptView(editor);
    const dropEvent = {
      dataTransfer: {
        getData: (kind: string) => (kind === 'text/plain' ? 'dropped_plain *text*' : kind === 'text/html' ? '<h1>Dropped HTML</h1>' : ''),
      },
    } as unknown as DragEvent;
    let handled = false;
    act(() => {
      handled = Boolean(view.someProp('handleDrop', (fn) => fn(view, dropEvent, view.state.doc.slice(0, 0), false)));
    });
    expect(handled).toBe(true);
    expect(source()).toBe('dropped_plain *text*');
    expect(editor.querySelector('h1')).toBeNull();
  });

  it('ignores HTML-only drops without inserting raw HTML nodes', () => {
    const { editor, source } = mount('');
    const view = promptView(editor);
    const dropEvent = {
      dataTransfer: {
        getData: (kind: string) => (kind === 'text/html' ? '<h1>Dropped HTML</h1>' : ''),
      },
    } as unknown as DragEvent;
    let handled = false;
    act(() => {
      handled = Boolean(view.someProp('handleDrop', (fn) => fn(view, dropEvent, view.state.doc.slice(0, 0), false)));
    });
    expect(handled).toBe(true);
    expect(source()).toBe('');
    expect(editor.querySelector('h1')).toBeNull();
  });

  it('yields simultaneous Files + text/plain drops to the Composer file drop handler', () => {
    const { editor, source } = mount('');
    const view = promptView(editor);
    const dropEvent = {
      dataTransfer: {
        types: ['Files', 'text/plain'],
        getData: (kind: string) => (kind === 'text/plain' ? '/tmp/photo.png' : ''),
      },
    } as unknown as DragEvent;
    let handled = true;
    act(() => {
      handled = Boolean(view.someProp('handleDrop', (fn) => fn(view, dropEvent, view.state.doc.slice(0, 0), false)));
    });
    expect(handled).toBe(false);
    expect(source()).toBe('');
  });

  it('suppresses paste when the composer is disabled', () => {
    const { editor, source } = mount('locked', { disabled: true });
    pasteClipboard(editor, {
      plain: 'should not insert',
      html: '<strong>should not insert</strong>',
    });
    expect(source()).toBe('locked');
  });
});
