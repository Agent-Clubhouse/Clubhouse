import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { EditorView } from 'prosemirror-view';
import { TextSelection } from 'prosemirror-state';
import { serializePrompt, sourcePosition } from './prompt-codec';
import { createPromptState, insertPlainText, replaceDraft } from './prompt-editor';
import { clipboardHtmlToPlainText, clipboardPasteText } from './clipboard-html-to-markdown';

/** How long a text the editor reported can still arrive back as a late prop. */
export const ECHO_WINDOW_MS = 1500;
/** How long a Cmd/Ctrl+Shift+V keydown arms the next paste as literal plain text. */
const PLAIN_PASTE_WINDOW_MS = 1000;

function isPlainPasteShortcut(event: KeyboardEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return false;
  if (event.altKey && !event.metaKey) return false;
  return event.key.toLowerCase() === 'v' || (event.altKey && event.code === 'KeyV');
}

function isNormalPasteShortcut(event: KeyboardEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === 'v';
}

export interface PromptToken { start: number; end: number; query: string }

export interface PromptEditorHandle {
  view: EditorView | null;
  focus: () => void;
  replace: (from: number, to: number, text: string) => void;
}
interface Props {
  text: string;
  onChange: (text: string) => void;
  onSelection: (text: string, at: number, token: PromptToken | null) => void;
  onKeyDown: (view: EditorView, event: KeyboardEvent) => boolean;
  onPasteFiles: (event: ClipboardEvent) => boolean;
  disabled?: boolean;
  placeholder: string;
  description: string;
  listboxId?: string;
  activeOptionId?: string;
  line: boolean;
}

// Test helpers exercise real model transactions instead of imitating textarea
// change events (jsdom does not implement contenteditable's native editing).
const views = new WeakMap<HTMLElement, EditorView>();
export const promptView = (element: HTMLElement): EditorView => {
  const view = views.get(element);
  if (!view) throw new Error('Not a mounted prompt editor');
  return view;
};

/** Read an inert detached tree. Block elements and BR keep their line breaks;
 * scripts/styles never become editor nodes or executable document content. */
export function clipboardHtmlText(html: string): string {
  return clipboardHtmlToPlainText(html);
}

export const PromptEditor = forwardRef<PromptEditorHandle, Props>(function PromptEditor(props, ref) {
  const mount = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const plainPasteUntil = useRef<number>(0);
  // Source text the editor reported through onChange that the owner has not
  // handed back as props yet. React can run a render's effect after the next
  // keystroke, so a stale prop that matches an echo is not an external edit.
  // Renders can also coalesce (a text that came and went never reaches props),
  // leaving an echo nobody will hand back, so an echo only counts for
  // ECHO_WINDOW_MS: later than that, an equal prop is a real external edit.
  const echoes = useRef<{ text: string; at: number }[]>([]);

  useImperativeHandle(ref, () => ({
    get view() { return viewRef.current; },
    focus: () => viewRef.current?.focus(),
    replace(from, to, text) {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,
        sourcePosition(view.state.doc, from), sourcePosition(view.state.doc, to))));
      insertPlainText(view, text);
      view.focus();
    },
  }), []);

  useLayoutEffect(() => {
    const view = new EditorView(mount.current!, {
      state: createPromptState(latest.current.text),
      editable: () => !latest.current.disabled,
      attributes: () => ({
        role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Message',
        ...(latest.current.listboxId && { 'aria-controls': latest.current.listboxId, 'aria-autocomplete': 'list' }),
        ...(latest.current.activeOptionId && { 'aria-activedescendant': latest.current.activeOptionId }),
        'aria-description': latest.current.description, 'aria-placeholder': latest.current.placeholder,
        'aria-disabled': String(!!latest.current.disabled), 'aria-readonly': String(!!latest.current.disabled),
        'data-placeholder': latest.current.placeholder,
        'data-empty': String(viewRef.current?.state.doc.childCount === 1 && viewRef.current.state.doc.firstChild?.type.name === 'paragraph' && viewRef.current.state.doc.firstChild.content.size === 0),
        class: `chat-prompt relative outline-none min-w-0 text-[13px] text-ctp-text whitespace-pre-wrap break-words overflow-y-auto [&_p]:m-0 [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_li]:pl-0 [&_li>p]:inline [&_strong]:font-bold [&_em]:italic ${latest.current.line ? 'px-1.5 py-1.5 max-h-[72px]' : 'px-3.5 pt-3 pb-1.5 min-h-[44px] max-h-[200px]'} data-[empty=true]:before:content-[attr(data-placeholder)] data-[empty=true]:before:absolute data-[empty=true]:before:pointer-events-none data-[empty=true]:before:text-ctp-placeholder`,
      }),
      dispatchTransaction(tr) {
        view.updateState(view.state.apply(tr));
        const source = serializePrompt(view.state.doc);
        if (tr.docChanged) {
          echoes.current = [...echoes.current, { text: source.text, at: Date.now() }].slice(-32);
          latest.current.onChange(source.text);
        }
        if (tr.docChanged || tr.selectionSet) {
          const { $head } = view.state.selection;
          const before = $head.parent.textBetween(0, $head.parentOffset, '', '\n');
          const match = /(^|\s)\/([^\s/]*)$/.exec(before);
          let token: PromptToken | null = null;
          if (match) {
            const after = $head.parent.textBetween($head.parentOffset, $head.parent.content.size, '', '\n');
            const rest = /^[^\s]*/.exec(after)![0];
            if (!rest.includes('/')) token = {
              start: source.positions[$head.start() + match.index + match[1].length],
              end: source.positions[$head.pos + rest.length], query: match[2],
            };
          }
          latest.current.onSelection(source.text, source.positions[$head.pos], token);
        }
      },
      handleDOMEvents: {
        // Read-only drafts use browser selection. Returning true skips
        // ProseMirror's mouse selection without cancelling the native event.
        mousedown: (editor) => !editor.editable,
        // Returning true here leaves the native IME event alone and stops all
        // editor keymaps, including the last 229 event after composition ends.
        keydown: (editor, event) => {
          if (editor.composing || event.isComposing || event.keyCode === 229) return true;
          if (isPlainPasteShortcut(event)) plainPasteUntil.current = Date.now() + PLAIN_PASTE_WINDOW_MS;
          else if (isNormalPasteShortcut(event)) plainPasteUntil.current = 0;
          return false;
        },
        paste: (editor, event) => {
          if (latest.current.onPasteFiles(event)) return true;
          const asPlainText = plainPasteUntil.current > 0 && Date.now() <= plainPasteUntil.current;
          plainPasteUntil.current = 0;
          if (latest.current.disabled) {
            event.preventDefault();
            return true;
          }
          const plainText = event.clipboardData?.getData('text/plain');
          if (plainText === undefined) return false;
          const html = event.clipboardData?.getData('text/html') ?? '';
          const text = clipboardPasteText({ html, plainText, asPlainText });
          event.preventDefault();
          insertPlainText(editor, text);
          return true;
        },
      },
      handleKeyDown: (editor, event) => latest.current.onKeyDown(editor, event),
      // Dropped external text/HTML is also limited to literal plain text.
      handleDrop(editor, event, _slice, moved) {
        if (moved) return false;
        if (latest.current.disabled) return true;
        if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) return false;
        const text = event.dataTransfer?.getData('text/plain');
        if (text) {
          insertPlainText(editor, text);
          return true;
        }
        if (event.dataTransfer?.getData('text/html')) return true;
        return false;
      },
    });
    viewRef.current = view;
    views.set(view.dom, view);
    view.updateState(view.state); // attributes can now inspect the initialized view
    return () => { views.delete(view.dom); view.destroy(); viewRef.current = null; };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const fresh = Date.now() - ECHO_WINDOW_MS;
    echoes.current = echoes.current.filter((e) => e.at >= fresh);
    const echo = echoes.current.findIndex((e) => e.text === props.text);
    if (echo >= 0) echoes.current = echoes.current.slice(echo + 1);
    else if (props.text !== serializePrompt(view.state.doc).text) {
      echoes.current = [];
      replaceDraft(view, props.text);
    }
    view.setProps({ editable: () => !latest.current.disabled });
  }, [props.text, props.disabled, props.description, props.placeholder, props.line, props.listboxId, props.activeOptionId]);

  return <div ref={mount} className={props.line ? 'relative flex-1 min-w-0' : 'relative min-w-0'} />;
});
