import React from 'react';
import { render, act, waitFor, fireEvent, screen } from '@testing-library/react';
import { useProjectStore } from '../../../stores/projectStore';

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
    const model = {
      isAttachedToEditor: () => fake.editors.some((editor) => !editor.disposed && editor.getModel() === model),
      getValue: () => held.text,
      getEOL: () => held.eol,
      setValue: (next: string) => { held = asHeld(next); },
      dispose: vi.fn(),
    };
    return model;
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
          disposed: false,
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
          revealLineInCenter: () => {},
          setSelection: () => {},
          focus: () => {},
          dispose: () => { ed.disposed = true; },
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

import { MonacoEditor, disposeAllModels, disposeIdleModels, isModelDirty, getModelContent } from './MonacoEditor';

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
    rerender(
      <MonacoEditor
        value="new"
        language="typescript"
        filePath="a.ts"
        onSave={onSave}
        onDirtyChange={onDirtyChange}
      />,
    );

    await act(async () => { fake.release!(); });
    await waitFor(() => expect(fake.editors.length).toBe(1));

    expect(fake.createdModels).toEqual([{ value: 'new', language: 'typescript' }]);
    const ed = fake.editors[0];
    expect(ed.options.theme).toBe('clubhouse-theme-b');
  });
});

describe('MonacoEditor unsaved edits', () => {
  const unload = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const type = (text: string) => act(async () => lastEditor().type(text));

  it('holds the window for an edit, also after another file is shown, until it is undone', async () => {
    const { rerender, onSave, onDirtyChange } = await renderEditor({ filePath: 'agent/root/src/a.ts' });
    expect(unload()).toBe(false);
    await type('draft');
    expect(unload()).toBe(true);
    rerender(<MonacoEditor value="other" language="typescript" filePath="agent/root/src/b.ts" onSave={onSave} onDirtyChange={onDirtyChange} />);
    expect(unload()).toBe(true);
    rerender(<MonacoEditor value="original" language="typescript" filePath="agent/root/src/a.ts" onSave={onSave} onDirtyChange={onDirtyChange} />);
    await type('original');
    expect(unload()).toBe(false);
  });

  it('names the file before another project opens, and puts its saved text back on Discard', async () => {
    useProjectStore.setState({ activeProjectId: 'proj-a', projects: [], gitStatus: {} });
    await renderEditor({ filePath: 'agent/root/src/a.ts' });
    await type('draft');
    act(() => { useProjectStore.getState().setActiveProject('proj-b'); });
    expect(screen.getByTestId('plugin-dialog-message')).toHaveTextContent('Your unsaved changes to a.ts will be lost.');
    expect(useProjectStore.getState().activeProjectId).toBe('proj-a');
    await act(async () => { fireEvent.click(screen.getByTestId('plugin-dialog-confirm')); });
    expect(useProjectStore.getState().activeProjectId).toBe('proj-b');
    expect(getModelContent('agent/root/src/a.ts')).toBe('original');
    expect(unload()).toBe(false);
  });

  it('keeps edited and shown files when the Files plugin stops, and frees the rest', async () => {
    const { rerender, onSave, onDirtyChange } = await renderEditor({ filePath: 'edited.ts' });
    await type('draft');
    const show = (filePath: string) => rerender(
      <MonacoEditor value="original" language="typescript" filePath={filePath} onSave={onSave} onDirtyChange={onDirtyChange} />,
    );
    show('closed.ts');
    show('shown.ts');
    disposeIdleModels();
    expect(getModelContent('edited.ts')).toBe('draft');
    expect(getModelContent('shown.ts')).toBe('original');
    expect(getModelContent('closed.ts')).toBeNull();
  });
});
