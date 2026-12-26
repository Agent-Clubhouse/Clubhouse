// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentContext } from './content-context-target';

function context(target: Node | null, x = 12, y = 20, verifyPoint?: boolean, doc = document) {
  const event = new MouseEvent('contextmenu', { clientX: x, clientY: y });
  target?.dispatchEvent(event);
  return contentContext(event, doc, verifyPoint);
}

function select(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  document.getSelection()!.addRange(range);
  return range;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  Reflect.deleteProperty(document, 'elementFromPoint');
});

describe('context menu editing', () => {
  it('ignores an undispatched event and a text node inside a link', () => {
    const link = document.createElement('a');
    link.href = '#section';
    link.textContent = 'label';
    expect(context(null)).toBeNull();
    expect(context(link.firstChild)).toBeNull();
  });

  it('leaves unselected plain content alone', () => {
    const p = document.createElement('p');
    p.textContent = 'ordinary text';
    expect(context(p)).toBeNull();
  });

  it('suppresses a selected password even inside an editable region', () => {
    const input = document.createElement('input');
    input.type = 'password';
    input.value = 'example';
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.append(input);
    input.select();
    expect(context(input)).toBeNull();
  });

  it('finds the enclosing textarea for a programmatically added descendant', () => {
    const field = document.createElement('textarea');
    const child = document.createElement('span');
    field.append(child);
    expect(context(child)).toStrictEqual({ editable: true });
  });

  it.each(['text', 'search', 'url', 'tel', 'email', 'number', 'textarea'])(
    'offers editing for a writable %s and respects both restrictions',
    (type) => {
      const field = document.createElement(type === 'textarea' ? 'textarea' : 'input');
      if (field instanceof HTMLInputElement) field.type = type;
      field.value = '123';
      expect(context(field)).toStrictEqual({ editable: true });
      field.disabled = true;
      expect(context(field)).toBeNull();
      field.disabled = false;
      field.readOnly = true;
      expect(context(field)).toBeNull();
    },
  );

  it.each(['checkbox', 'button', 'range', 'radio', 'submit', 'file', 'color', 'date'])(
    'leaves the native %s input menu alone',
    (type) => {
      const field = document.createElement('input');
      field.type = type;
      expect(context(field)).toBeNull();
    },
  );

  it.each(['input', 'textarea'] as const)('copies selected %s text independently of editability', (tag) => {
    const field = document.createElement(tag);
    field.value = 'abc';
    field.setSelectionRange(0, 1);
    expect(context(field)).toStrictEqual({ editable: true, selection: true });
    field.readOnly = true;
    expect(context(field)).toStrictEqual({ editable: false, selection: true });
    field.setSelectionRange(1, 1);
    expect(context(field)).toBeNull();
  });

  it.each(['', 'true', 'plaintext-only'])('inherits contenteditable="%s" from the nearest editor', (value) => {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', value);
    const child = document.createElement('span');
    editor.append(child);
    expect(context(child)).toStrictEqual({ editable: true });
  });

  it.each(['false', 'inherit', 'TRUE'])('honors a nested contenteditable="%s" boundary', (value) => {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    const region = document.createElement('p');
    region.setAttribute('contenteditable', value);
    const link = document.createElement('a');
    link.href = '#docs';
    region.append(link);
    editor.append(region);
    expect(context(link)).toStrictEqual({ editable: false, link: '#docs' });
  });
});

describe('document selections', () => {
  it('offers copying only where a range touches the click', () => {
    document.body.innerHTML = '<p>before <strong>word</strong></p><p>after</p>';
    const word = document.querySelector('strong')!;
    select(word);
    expect(context(word.parentElement)).toStrictEqual({ editable: false, selection: true });
    expect(context(document.body.lastElementChild)).toBeNull();
  });

  it('skips reading selection text for a collapsed caret', () => {
    document.body.textContent = 'caret';
    const selection = document.getSelection()!;
    selection.collapse(document.body.firstChild, 2);
    const stringify = vi.spyOn(selection, 'toString');
    expect(context(document.body)).toBeNull();
    expect(stringify).not.toHaveBeenCalled();
  });

  it('allows copying selected whitespace', () => {
    document.body.innerHTML = '<pre>   </pre>';
    const pre = document.querySelector('pre')!;
    select(pre);
    expect(context(pre)).toStrictEqual({ selection: true, editable: false });
  });

  it('ignores a non-collapsed range with no text', () => {
    document.body.innerHTML = '<p><br></p>';
    const p = document.querySelector('p')!;
    const range = select(p);
    expect(range.collapsed).toBe(false);
    expect(context(p)).toBeNull();
  });

  it('checks later ranges in the supplied document’s selection', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<p>one</p><p>two</p>';
    const first = doc.createRange();
    first.selectNodeContents(doc.body.firstElementChild!);
    const last = doc.body.lastElementChild!;
    const second = doc.createRange();
    second.selectNodeContents(last);
    // jsdom only retains one range per Selection. Keep intersection tests on real ranges.
    vi.spyOn(doc, 'getSelection').mockReturnValue({
      rangeCount: 2,
      isCollapsed: false,
      toString: () => 'onetwo',
      getRangeAt: (i: number) => [first, second][i],
    } as Selection);
    expect(context(last, 12, 20, true, doc)).toStrictEqual({ selection: true, editable: false });
  });

  it('handles a document without a selection', () => {
    const doc = document.implementation.createHTMLDocument();
    expect(context(doc.body, 1, 2, true, doc)).toBeNull();
  });
});

describe('context menu destinations', () => {
  it.each([
    '#section', '../notes.md?q=x#top', 'https://Example.com/path',
    '#clubhouse-local-file', 'docs#clubhouse-local-file-1',
  ])(
    'keeps the written destination %s when the label is clicked',
    (href) => {
      const link = document.createElement('a');
      link.setAttribute('href', href);
      const label = document.createElement('strong');
      link.append(label);
      expect(context(label)).toStrictEqual({ link: href, editable: false });
    },
  );

  it('follows an SVG target to its enclosing link', () => {
    document.body.innerHTML = '<a href="docs"><svg><path /></svg></a>';
    expect(context(document.querySelector('path'))).toStrictEqual({ link: 'docs', editable: false });
  });

  it('prefers the local file over a real link and suppresses inert file markers', () => {
    document.body.innerHTML = '<a href="docs/guide"><em>guide</em></a>';
    const anchor = document.querySelector('a')!;
    const label = document.querySelector('em')!;
    anchor.setAttribute('data-clubhouse-local-file', 'C:\\docs\\guide.md');
    expect(context(label)).toStrictEqual({ link: 'C:\\docs\\guide.md', editable: false });
    anchor.setAttribute('data-clubhouse-local-file', '');
    expect(context(label)).toStrictEqual({ link: 'docs/guide', editable: false });
    anchor.href = '#clubhouse-local-file-123';
    expect(context(label)).toBeNull();
  });

  it('copies a nonempty path only from a file chip outside an anchor', () => {
    document.body.innerHTML = '<button data-chat-file data-chat-path="/tmp/file.md"><span>name</span></button>';
    const chip = document.querySelector('button')!;
    const label = document.querySelector('span')!;
    expect(context(label)).toStrictEqual({ path: '/tmp/file.md', editable: false });
    const anchor = document.createElement('a');
    anchor.append(chip);
    expect(context(label)).toBeNull();
    anchor.href = 'docs';
    expect(context(label)).toStrictEqual({ link: 'docs', editable: false });
    chip.remove();
    chip.removeAttribute('data-chat-file');
    expect(context(label)).toBeNull();
    chip.setAttribute('data-chat-file', '');
    chip.setAttribute('data-chat-path', '');
    expect(context(label)).toBeNull();
  });

  it('does not turn an empty destination into a link', () => {
    const anchor = document.createElement('a');
    anchor.setAttribute('href', '');
    expect(context(anchor)).toBeNull();
  });
});

const remote = 'https://images.example/photo.png';
const inline = 'data:image/png;base64,AA==';

function image({ src = inline, currentSrc = '', complete = true, naturalWidth = 1 } = {}) {
  const img = document.createElement('img');
  img.src = src;
  Object.defineProperties(img, {
    currentSrc: { value: currentSrc },
    complete: { value: complete },
    naturalWidth: { value: naturalWidth },
  });
  return img;
}

function layout(img: HTMLImageElement, rect: DOMRect, topmost: Element | null = img) {
  vi.spyOn(img, 'getBoundingClientRect').mockReturnValue(rect);
  const hit = vi.fn(() => topmost);
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
  return hit;
}

describe('image destinations and load state', () => {
  it('finds the image source for a programmatically added descendant', () => {
    const img = image({ src: remote, complete: false });
    const child = document.createElement('span');
    img.append(child);
    expect(context(child)).toStrictEqual({ image: { address: remote }, editable: false });
  });

  it.each(['HTTP://example.test/a', 'hTtPs://example.test/b'])('prefers the selected source %s verbatim', (currentSrc) => {
    const img = image({ src: remote, currentSrc, complete: false });
    expect(context(img)).toStrictEqual({ image: { address: currentSrc }, editable: false });
  });

  it.each([
    inline, 'file:///tmp/pic.png', 'javascript:void(0)', 'ftp://example.test/pic',
    'blob:https://example.test/id', 'https:missing-slashes',
  ])(
    'excludes the address of %s even with an HTTP fallback',
    (currentSrc) => {
      const img = image({ src: remote, currentSrc });
      layout(img, new DOMRect(5, 10, 40, 50));
      expect(context(img)).toStrictEqual({ image: { point: { x: 12, y: 20 } }, editable: false });
    },
  );

  it.each([
    { complete: false, naturalWidth: 12 },
    { complete: true, naturalWidth: 0 },
  ])('offers only the address at complete=$complete, naturalWidth=$naturalWidth', (state) => {
    const img = image({ ...state, src: remote });
    const hit = layout(img, new DOMRect(5, 10, 40, 50));
    expect(context(img)).toStrictEqual({ image: { address: remote }, editable: false });
    expect(context(image(state))).toBeNull();
    expect(hit).not.toHaveBeenCalled();
    expect(context(image(state), 12, 20, false)).toBeNull();
  });

  it('uses a canvas probe without exposing unverified pixel coordinates', () => {
    const img = image();
    const hit = layout(img, new DOMRect(5, 10, 40, 50));
    expect(context(img, 12, 20, false)).toStrictEqual({ image: {}, editable: false });
    expect(context(image({ src: remote }), 12, 20, false)).toStrictEqual({ image: { address: remote }, editable: false });
    expect(hit).not.toHaveBeenCalled();
  });

  it('retains the address without a window to verify pixels', () => {
    const doc = document.implementation.createHTMLDocument();
    const img = image({ src: remote });
    doc.body.append(img);
    expect(context(img, 12, 20, true, doc)).toStrictEqual({ image: { address: remote }, editable: false });
  });
});

describe('image hit testing', () => {
  it('keeps both link and image, rounding pointer coordinates before the hit test', () => {
    const link = document.createElement('a');
    link.href = 'story';
    const img = image({ src: remote });
    link.append(img);
    const hit = layout(img, new DOMRect(10, 15, 50, 60));
    expect(context(img, 12.6, 20.4)).toStrictEqual({
      link: 'story', image: { address: remote, point: { x: 13, y: 20 } }, editable: false,
    });
    expect(hit).toHaveBeenCalledWith(13, 20);
  });

  it('rejects pixels hidden by an overlay without losing the address', () => {
    const img = image({ src: remote });
    const hit = layout(img, new DOMRect(10, 15, 50, 60), document.body);
    expect(context(img)).toStrictEqual({ image: { address: remote }, editable: false });
    expect(hit).toHaveBeenCalledWith(12, 20);
  });

  it('can copy a one-pixel image when the pointer rounds to its origin', () => {
    const img = image();
    const hit = layout(img, new DOMRect(10, 15, 1, 1));
    expect(context(img, 10.4, 14.6)).toStrictEqual({ image: { point: { x: 10, y: 15 } }, editable: false });
    expect(hit).toHaveBeenCalledWith(10, 15);
  });

  it.each([[10, 15], [49, 74]])('includes the visible point (%i, %i)', (x, y) => {
    const img = image();
    layout(img, new DOMRect(10, 15, 40, 60));
    expect(context(img, x, y)).toStrictEqual({ image: { point: { x, y } }, editable: false });
  });

  it.each([[9, 20], [50, 20], [12, 14], [12, 75]])('excludes the point (%i, %i) outside the image', (x, y) => {
    const img = image();
    const hit = layout(img, new DOMRect(10, 15, 40, 60));
    expect(context(img, x, y)).toBeNull();
    expect(hit).not.toHaveBeenCalled();
  });

  it('centers a keyboard request in the visible part and rounds the midpoint', () => {
    const img = image();
    const hit = layout(img, new DOMRect(-15, -20, 60, 75));
    expect(context(img, 0, 0)).toStrictEqual({ image: { point: { x: 23, y: 28 } }, editable: false });
    expect(hit).toHaveBeenCalledWith(23, 28);
  });

  it('clips the keyboard midpoint to the right and bottom of the viewport', () => {
    const img = image();
    const { innerWidth: w, innerHeight: h } = window;
    layout(img, new DOMRect(w - 30, h - 40, 60, 80));
    expect(context(img, 0, 0)).toStrictEqual({ image: { point: { x: w - 15, y: h - 20 } }, editable: false });
  });

  it.each([[-1, 10], [10, -1], [window.innerWidth, 10], [10, window.innerHeight]])(
    'rejects a pointer at (%i, %i) inside the image but outside the viewport',
    (x, y) => {
      const img = image();
      const hit = layout(img, new DOMRect(-10, -10, window.innerWidth + 20, window.innerHeight + 20));
      expect(context(img, x, y)).toBeNull();
      expect(hit).not.toHaveBeenCalled();
    },
  );

  it.each([[0, 20], [12, 0]])('treats a single zero at (%i, %i) as a pointer request', (x, y) => {
    const img = image();
    layout(img, new DOMRect(-10, -10, 60, 60));
    expect(context(img, x, y)).toStrictEqual({ image: { point: { x, y } }, editable: false });
  });

  it.each([
    ['zero width', new DOMRect(10, 15, 0, 20)],
    ['zero height', new DOMRect(10, 15, 20, 0)],
    ['offscreen', new DOMRect(-100, 15, 20, 20)],
  ] as const)('skips the hit test for a keyboard request with %s', (_reason, rect) => {
    const img = image();
    const hit = layout(img, rect);
    expect(context(img, 0, 0)).toBeNull();
    expect(hit).not.toHaveBeenCalled();
  });
});
