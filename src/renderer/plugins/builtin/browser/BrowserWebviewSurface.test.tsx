import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MainPanel } from './main';
import { BrowserCanvasWidget } from './BrowserCanvasWidget';
import { browserState } from './state';
import { createMockAPI } from '../../testing';
import type { ProtocolSettings } from './url-validation';

// Both Browser hosts go through one surface: the same input must give the same
// outcome in the project tab and on the canvas card.

vi.mock('../../../stores/mcpBindingStore', () => ({
  useMcpBindingStore: vi.fn((selector: (s: unknown) => unknown) =>
    selector({ registerWebview: vi.fn(), unregisterWebview: vi.fn() }),
  ),
}));

function createBrowserAPI(values: ProtocolSettings, listeners: Array<(key: string, value: unknown) => void> = []) {
  return createMockAPI({
    context: { mode: 'project', projectId: 'proj-1', projectPath: '/project' },
    settings: {
      get: <T = unknown>(key: string): T | undefined => ({ ...values } as Record<string, unknown>)[key] as T | undefined,
      getAll: () => ({ ...values }),
      set: vi.fn(),
      onChange: (callback: (key: string, value: unknown) => void) => {
        listeners.push(callback);
        return { dispose: () => {} };
      },
    },
    window: { ...createMockAPI().window, setTitle: vi.fn(), resetTitle: vi.fn() },
  });
}

const off: ProtocolSettings = { allowLocalhost: false, allowFileProtocol: false };
const on: ProtocolSettings = { allowLocalhost: true, allowFileProtocol: true };

const cases: Array<{ input: string; settings: ProtocolSettings; url?: string; error?: string }> = [
  { input: 'example.com', settings: off, url: 'https://example.com' },
  { input: '  https://example.com/a  ', settings: off, url: 'https://example.com/a' },
  { input: 'localhost:3000', settings: on, url: 'http://localhost:3000' },
  { input: 'file:///tmp/a.html', settings: on, url: 'file:///tmp/a.html' },
  { input: 'localhost:3000', settings: off, error: 'Allow localhost' },
  { input: 'file:///tmp/a.html', settings: off, error: 'Allow file://' },
  { input: 'http://example.com', settings: on, error: 'HTTPS' },
  { input: 'ftp://example.com', settings: on, error: 'Unsupported protocol' },
];

function enter(testId: string, value: string) {
  const input = screen.getByTestId(testId);
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

function guestOf(container: HTMLElement) {
  const guest = container.querySelector('webview');
  if (!guest) throw new Error('webview element not found');
  return guest;
}

describe('Browser shared webview surface', () => {
  beforeEach(() => {
    browserState.reset();
  });

  describe.each(cases)('$input ($settings)', ({ input, settings, url, error }) => {
    it('in the project tab', () => {
      const { container } = render(<MainPanel api={createBrowserAPI(settings)} />);
      enter('browser-address-bar', input);

      if (error) {
        expect(screen.getByRole('alert').textContent).toContain(error);
        expect(container.querySelector('webview')).toBeNull();
      } else {
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(guestOf(container).getAttribute('src')).toBe(url);
      }
    });

    it('on the canvas card', () => {
      const onUpdateMetadata = vi.fn();
      render(
        <BrowserCanvasWidget
          widgetId="widget-1"
          api={createBrowserAPI(settings)}
          metadata={{}}
          onUpdateMetadata={onUpdateMetadata}
          size={{ width: 800, height: 600 }}
        />,
      );
      enter('canvas-browser-address', input);

      if (error) {
        expect(screen.getByRole('alert').textContent).toContain(error);
        expect(onUpdateMetadata).not.toHaveBeenCalled();
      } else {
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(onUpdateMetadata).toHaveBeenCalledWith({ url, projectId: 'proj-1' });
      }
    });
  });

  it('gives the guest the same attributes in both hosts', () => {
    const attributes = (container: HTMLElement) => {
      const guest = guestOf(container);
      return ['src', 'partition', 'class', 'nodeintegration', 'sandbox', 'contextisolation']
        .map((name) => guest.getAttribute(name));
    };
    const tab = render(<MainPanel api={createBrowserAPI(off)} />);
    enter('browser-address-bar', 'https://example.com');
    const card = render(
      <BrowserCanvasWidget
        widgetId="widget-1"
        api={createBrowserAPI(off)}
        metadata={{ url: 'https://example.com' }}
        onUpdateMetadata={vi.fn()}
        size={{ width: 800, height: 600 }}
      />,
    );

    const expected = ['https://example.com', 'persist:plugin-browser', 'w-full h-full', 'false', 'true', 'true'];
    expect(attributes(tab.container)).toEqual(expected);
    expect(attributes(card.container)).toEqual(expected);
  });

  it('does not make the project tab wait for dom-ready', () => {
    const { container } = render(<MainPanel api={createBrowserAPI(off)} />);
    enter('browser-address-bar', 'https://example.com');
    const goBack = vi.fn();
    Object.assign(guestOf(container), { goBack });

    fireEvent.click(screen.getByTestId('browser-back-btn'));
    act(() => { browserState.dispatchCommand('back'); });

    expect(goBack).toHaveBeenCalledTimes(2);
  });

  it('records the page title of the project tab', () => {
    const api = createBrowserAPI(off);
    const { container } = render(<MainPanel api={api} />);
    enter('browser-address-bar', 'https://example.com');

    act(() => {
      guestOf(container).dispatchEvent(Object.assign(new Event('page-title-updated'), { title: 'Example' }));
    });

    expect(browserState.currentTitle).toBe('Example');
    expect(api.window.setTitle).toHaveBeenLastCalledWith('Browser \u2014 Example');
  });

  it('drops a saved page from the card when its protocol is turned off', () => {
    const values: ProtocolSettings = { ...on };
    const listeners: Array<(key: string, value: unknown) => void> = [];
    const { container } = render(
      <BrowserCanvasWidget
        widgetId="widget-1"
        api={createBrowserAPI(values, listeners)}
        metadata={{ url: 'http://localhost:3000' }}
        onUpdateMetadata={vi.fn()}
        size={{ width: 800, height: 600 }}
      />,
    );
    expect(container.querySelector('webview')).not.toBeNull();

    values.allowLocalhost = false;
    act(() => { listeners.forEach((listener) => listener('allowLocalhost', false)); });

    expect(container.querySelector('webview')).toBeNull();
    expect(screen.getByText('Enter a URL above to browse')).toBeInTheDocument();
  });
});
