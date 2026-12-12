import React from 'react';
import { render, act, waitFor } from '@testing-library/react';

// A small stateful Monaco fake: models hold real values, editors fire content
// listeners, and loadMonaco can be held open to exercise the async init window.

const KeyMod = { CtrlCmd: 0x0800, Alt: 0x0100, Shift: 0x0400 };
const KeyCode = { KeyS: 49, KeyF: 36, KeyH: 38, KeyG: 37, KeyD: 34, KeyL: 42, KeyZ: 56 };

interface FakeEditor {
  commands: Map<number, () => void>;
  options: any;
  type: (text: string) => void;
  getValue: () => string;
}

const fake = vi.hoisted(() => ({
  editors: [] as any[],
  createdModels: [] as Array<{ value: string; language: string }>,
  release: null as null | (() => void),
  hold: false,
  themeId: 'theme-a',
}));

// Like Monaco, a model drops the BOM and holds one line ending, the text's most common.
function asHeld(text: string) {
  const endings = text.match(/\r\n?|\n/g) ?? [];
  const eol = endings.filter((ending) => ending !== '\n').length > endings.length / 2 ? '\r\n' : '\n';
  return { text: text.replace(/^\uFEFF/, '').replace(/\r\n?|\n/g, eol), eol };
}

function createFakeMonaco() {
  const createModel = (value: string, language: string) => {
    let held = asHeld(value);
    fake.createdModels.push({ value, language });
    return {
      getValue: () => held.text,
      getEOL: () => held.eol,
      setValue: (next: string) => { held = asHeld(next); },
      dispose: vi.fn(),
    };
  };
  return {
    KeyMod,
    KeyCode,
    Uri: { parse: (s: string) => s },
    editor: {
      getModel: () => null,
      createModel,
      setModelLanguage: () => {},
      create: (_el: HTMLElement, options: any) => {
        let model = options.model;
        const listeners = new Set<() => void>();
        const commands = new Map<number, () => void>();
        const ed = {
          commands,
          options,
          getValue: () => model.getValue(),
          getModel: () => model,
          setModel: (m: any) => { model = m; },
          type: (text: string) => { model.setValue(text); listeners.forEach((l) => l()); },
          addCommand: (key: number, fn: () => void) => { commands.set(key, fn); },
          trigger: () => {},
          updateOptions: () => {},
          onDidChangeModelContent: (fn: () => void) => {
            listeners.add(fn);
            return { dispose: () => listeners.delete(fn) };
          },
          onDidChangeCursorPosition: () => ({ dispose: () => {} }),
          getSelections: vi.fn(() => null),
          setSelections: vi.fn(),
          getPosition: () => ({ lineNumber: 1, column: 1 }),
          setPosition: vi.fn(),
          getScrollTop: () => 0,
          getScrollLeft: () => 0,
          setScrollTop: vi.fn(),
          setScrollLeft: vi.fn(),
          revealLineInCenter: () => {},
          setSelection: () => {},
          focus: () => {},
          dispose: () => {},
        };
        fake.editors.push(ed);
        return ed;
      },
    },
  };
}

vi.mock('./monaco-theme', () => ({
  loadMonaco: () => {
    const m = createFakeMonaco();
    if (!fake.hold) return Promise.resolve(m);
    return new Promise((resolve) => { fake.release = () => resolve(m); });
  },
  ensureThemes: async () => {},
  applyMonacoTheme: () => {},
  monacoThemeName: (id: string) => `clubhouse-${id}`,
}));

vi.mock('../../../stores/themeStore', () => ({
  useThemeStore: (sel: (s: { themeId: string; theme: { id: string } }) => string) => sel({ themeId: fake.themeId, theme: { id: fake.themeId } }),
}));

import { MonacoEditor, disposeAllModels, isModelDirty, getModelContent, updateSavedContent } from './MonacoEditor';

const SAVE = KeyMod.CtrlCmd | KeyCode.KeyS;

function lastEditor(): FakeEditor {
  return fake.editors[fake.editors.length - 1];
}

async function renderEditor(props: Partial<React.ComponentProps<typeof MonacoEditor>> = {}) {
  const onDirtyChange = vi.fn<(dirty: boolean) => void>();
  const onSave = vi.fn();
  const all = { value: 'original', language: 'typescript', filePath: 'a.ts', onSave, onDirtyChange, ...props };
  const utils = render(<MonacoEditor {...all} />);
  await waitFor(() => expect(fake.editors.length).toBeGreaterThan(0));
  return { ...utils, onDirtyChange: all.onDirtyChange, onSave: all.onSave };
}

beforeEach(() => {
  disposeAllModels();
  fake.editors = [];
  fake.createdModels = [];
  fake.hold = false;
  fake.release = null;
  fake.themeId = 'theme-a';
});

describe('MonacoEditor save baseline', () => {
  it.each([
    ['a BOM', '\uFEFFone\ntwo\n'],
    ['mixed line endings', 'one\r\ntwo\nthree\r\n'],
    ['a BOM and lone CRs', '\uFEFFone\rtwo\r'],
  ])('round-trips %s on save before and after an edit', async (_label, value) => {
    const { onSave } = await renderEditor({ value });
    await act(async () => { lastEditor().commands.get(SAVE)!(); });
    expect(onSave).toHaveBeenLastCalledWith(value);

    act(() => lastEditor().type(lastEditor().getValue().replace('one', 'edited')));
    await act(async () => { lastEditor().commands.get(SAVE)!(); });
    expect(onSave).toHaveBeenLastCalledWith(value.replace('one', 'edited'));
    expect(isModelDirty('a.ts')).toBe(false);
  });

  it('keeps the draft dirty when the save resolves false', async () => {
    const onSave = vi.fn(async () => false);
    const { onDirtyChange } = await renderEditor({ onSave });

    act(() => lastEditor().type('draft'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    await act(async () => { lastEditor().commands.get(SAVE)!(); });

    expect(onSave).toHaveBeenCalledWith('draft');
    expect(isModelDirty('a.ts')).toBe(true);
    expect(onDirtyChange).not.toHaveBeenLastCalledWith(false);
  });

  it('keeps the draft dirty when the save rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onSave = vi.fn(async () => { throw new Error('EACCES'); });
    const { onDirtyChange } = await renderEditor({ onSave });

    act(() => lastEditor().type('draft'));
    await act(async () => { lastEditor().commands.get(SAVE)!(); });

    expect(isModelDirty('a.ts')).toBe(true);
    expect(onDirtyChange).not.toHaveBeenLastCalledWith(false);
    consoleError.mockRestore();
  });

  it('commits the baseline after a successful save', async () => {
    const onSave = vi.fn(async () => true);
    const { onDirtyChange } = await renderEditor({ onSave });

    act(() => lastEditor().type('draft'));
    await act(async () => { lastEditor().commands.get(SAVE)!(); });

    expect(isModelDirty('a.ts')).toBe(false);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('does not mark the baseline clean before the write settles', async () => {
    let finish!: (ok: boolean) => void;
    const onSave = vi.fn(() => new Promise<boolean>((r) => { finish = r; }));
    await renderEditor({ onSave });

    act(() => lastEditor().type('draft'));
    await act(async () => { lastEditor().commands.get(SAVE)!(); });
    expect(isModelDirty('a.ts')).toBe(true);

    await act(async () => { finish(true); });
    expect(isModelDirty('a.ts')).toBe(false);
  });
});

describe('MonacoEditor remount', () => {
  it('keeps unsaved edits when remounted with the same value (tab switch back)', async () => {
    const { unmount } = await renderEditor();
    act(() => lastEditor().type('draft'));
    unmount();

    const { onDirtyChange } = await renderEditor();
    expect(getModelContent('a.ts')).toBe('draft');
    expect(isModelDirty('a.ts')).toBe(true);
    expect(onDirtyChange).not.toHaveBeenLastCalledWith(false);
  });

  /** Switch away and back: the tab remounts with whatever is on disk by then. */
  async function remount(unmount: () => void, value: string) {
    unmount();
    const created = fake.editors.length;
    const utils = await renderEditor({ value });
    await waitFor(() => expect(fake.editors.length).toBe(created + 1));
    return utils;
  }

  it('keeps unsaved edits when the file changed on disk while the tab was away', async () => {
    const first = await renderEditor();
    act(() => lastEditor().type('draft'));

    const { onDirtyChange } = await remount(first.unmount, 'from disk');
    expect(getModelContent('a.ts')).toBe('draft');
    expect(isModelDirty('a.ts')).toBe(true);
    expect(onDirtyChange).not.toHaveBeenCalledWith(false);
  });

  it('measures kept edits against the new disk content', async () => {
    const first = await renderEditor();
    act(() => lastEditor().type('draft'));
    await remount(first.unmount, 'from disk');

    act(() => lastEditor().type('from disk'));
    expect(isModelDirty('a.ts')).toBe(false);
  });

  it.each([
    ['a BOM', '\uFEFFone\ntwo\n', '\uFEFFchanged\ntwo\n', 'changed\ntwo\n'],
    ['mixed line endings', 'one\r\ntwo\nthree\r\n', 'changed\r\ntwo\nthree\r\n', 'changed\r\ntwo\r\nthree\r\n'],
  ])('treats an untouched file with %s as unedited, and takes its disk changes', async (_name, opened, changed, held) => {
    const first = await renderEditor({ value: opened });
    expect(isModelDirty('a.ts')).toBe(false);
    expect(first.onDirtyChange).not.toHaveBeenCalledWith(true);

    await remount(first.unmount, changed);
    expect(getModelContent('a.ts')).toBe(held);
    expect(isModelDirty('a.ts')).toBe(false);
  });

  it('takes the disk content on a later switch once the edits are undone', async () => {
    const first = await renderEditor();
    act(() => lastEditor().type('draft'));
    const second = await remount(first.unmount, 'from disk');

    act(() => lastEditor().type('original'));
    await remount(second.unmount, 'from disk');
    expect(getModelContent('a.ts')).toBe('from disk');
    expect(isModelDirty('a.ts')).toBe(false);
  });

  it('takes the disk content for an untouched tab whose baseline a disk change moved', async () => {
    const first = await renderEditor();
    // The file watcher moves the baseline of a background tab as the file changes.
    updateSavedContent('a.ts', 'from disk');

    await remount(first.unmount, 'from disk');
    expect(getModelContent('a.ts')).toBe('from disk');
    expect(isModelDirty('a.ts')).toBe(false);
  });

  it('still applies an external value change', async () => {
    const { rerender, onSave, onDirtyChange } = await renderEditor();
    rerender(
      <MonacoEditor value="from disk" language="typescript" filePath="a.ts" onSave={onSave} onDirtyChange={onDirtyChange} />,
    );
    expect(getModelContent('a.ts')).toBe('from disk');
    expect(isModelDirty('a.ts')).toBe(false);
  });
});

describe('MonacoEditor new content on a showing editor', () => {
  it('restores the live caret and backward selection after replacing the model text', async () => {
    const { rerender, onSave, onDirtyChange } = await renderEditor({ value: 'one\ntwo\nthree\nfour' });
    const editor = fake.editors[0];
    const selections = [
      { selectionStartLineNumber: 2, selectionStartColumn: 3, positionLineNumber: 2, positionColumn: 3 },
      { selectionStartLineNumber: 4, selectionStartColumn: 4, positionLineNumber: 3, positionColumn: 2 },
    ];
    const model = editor.getModel();
    const replace = model.setValue;
    let current = selections;
    editor.getSelections.mockImplementation(() => current);
    editor.setSelections.mockImplementation((next: typeof selections) => { current = next; });
    model.setValue = (text: string) => {
      replace(text);
      // A flush resets the editor to a single caret at the start.
      current = [{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 }];
    };

    rerender(
      <MonacoEditor value={'changed\ntwo\nthree\nfour'} language="typescript" filePath="a.ts" onSave={onSave} onDirtyChange={onDirtyChange} />,
    );

    expect(model.getValue()).toBe('changed\ntwo\nthree\nfour');
    expect(current).toEqual(selections);
  });

  it('applies it without saving or restoring scroll state', async () => {
    const onDirtyChange = vi.fn();
    const onScrollStateChange = vi.fn();
    const scroll = { scrollTop: 40, scrollLeft: 2, cursorLine: 5, cursorColumn: 3 };
    const props = { language: 'typescript', filePath: 'a.ts', onSave: vi.fn(), onDirtyChange, onScrollStateChange };
    const { rerender } = render(<MonacoEditor value="original" initialScrollState={scroll} {...props} />);
    await waitFor(() => expect(fake.editors.length).toBe(1));
    fake.editors[0].setScrollTop.mockClear();

    // A new scroll state object arrives with it, as it does after any tab update.
    rerender(<MonacoEditor value="from disk" initialScrollState={{ ...scroll }} {...props} />);
    await act(() => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); }));

    expect(getModelContent('a.ts')).toBe('from disk');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(onScrollStateChange).not.toHaveBeenCalled();
    expect(fake.editors[0].setScrollTop).not.toHaveBeenCalled();
  });
});

describe('MonacoEditor async initialization', () => {
  it('creates the editor from the latest props when they change while Monaco loads', async () => {
    fake.hold = true;
    const onSave = vi.fn();
    const onDirtyChange = vi.fn();
    const { rerender } = render(
      <MonacoEditor value="old" language="plaintext" filePath="a.ts" onSave={onSave} onDirtyChange={onDirtyChange} />,
    );
    await waitFor(() => expect(fake.release).not.toBeNull());

    fake.themeId = 'theme-b';
    const scroll = { scrollTop: 40, scrollLeft: 2, cursorLine: 5, cursorColumn: 3 };
    rerender(
      <MonacoEditor
        value="new"
        language="typescript"
        filePath="a.ts"
        onSave={onSave}
        onDirtyChange={onDirtyChange}
        initialScrollState={scroll}
      />,
    );

    await act(async () => { fake.release!(); });
    await waitFor(() => expect(fake.editors.length).toBe(1));

    expect(fake.createdModels).toEqual([{ value: 'new', language: 'typescript' }]);
    const ed = fake.editors[0];
    expect(ed.options.theme).toBe('clubhouse-theme-b');
    expect(ed.setScrollTop).toHaveBeenCalledWith(40);
    expect(ed.setPosition).toHaveBeenCalledWith({ lineNumber: 5, column: 3 });
  });
});
