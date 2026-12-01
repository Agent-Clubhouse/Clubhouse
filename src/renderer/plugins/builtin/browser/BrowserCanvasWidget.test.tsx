import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { BrowserCanvasWidget } from './BrowserCanvasWidget';
import { createMockAPI, createMockContext } from '../../testing';
import { createPluginAPI } from '../../plugin-api-factory';
import { manifest } from './manifest';
import { useAnnexClientStore } from '../../../stores/annexClientStore';

// ── Mock mcpBindingStore ────────────────────────────────────────────────

const mockRegisterWebview = vi.fn();
const mockUnregisterWebview = vi.fn();

vi.mock('../../../stores/mcpBindingStore', () => ({
  useMcpBindingStore: vi.fn((selector: (s: any) => any) =>
    selector({ registerWebview: mockRegisterWebview, unregisterWebview: mockUnregisterWebview }),
  ),
}));

// ── Helpers ─────────────────────────────────────────────────────────────

function createWidgetAPI(settingsOverrides: Record<string, unknown> = {}) {
  return createMockAPI({
    context: { mode: 'project', projectId: 'proj-1', projectPath: '/project' },
    settings: {
      get: <T = unknown>(key: string): T | undefined => {
        const defaults: Record<string, unknown> = {
          allowLocalhost: false,
          allowFileProtocol: false,
          ...settingsOverrides,
        };
        return defaults[key] as T | undefined;
      },
      getAll: () => ({ allowLocalhost: false, allowFileProtocol: false, ...settingsOverrides }),
      set: vi.fn(),
      onChange: () => ({ dispose: () => {} }),
    },
  });
}

const defaultProps = {
  widgetId: 'widget-1',
  api: createWidgetAPI(),
  metadata: { url: 'https://example.com' },
  onUpdateMetadata: vi.fn(),
  size: { width: 800, height: 600 },
};

/**
 * Find the <webview> element (rendered as HTMLUnknownElement in jsdom)
 * and add mock methods to simulate Electron's webview API.
 */
function getWebviewElement(container: HTMLElement): HTMLElement & Record<string, any> {
  const wv = container.querySelector('webview') as HTMLElement & Record<string, any>;
  if (!wv) throw new Error('webview element not found');
  return wv;
}

function addWebviewMethods(wv: HTMLElement & Record<string, any>, wcId = 42) {
  wv.getWebContentsId = vi.fn(() => wcId);
  wv.goBack = vi.fn();
  wv.goForward = vi.fn();
  wv.reload = vi.fn();
  wv.isDevToolsOpened = vi.fn(() => false);
  wv.openDevTools = vi.fn();
  wv.closeDevTools = vi.fn();
}

// ── Tests ───────────────────────────────────────────────────────────────

describe('BrowserCanvasWidget', () => {
  beforeEach(() => {
    mockRegisterWebview.mockClear();
    mockUnregisterWebview.mockClear();
  });

  describe('dom-ready registration', () => {
    it('does not crash when getWebContentsId throws before dom-ready', () => {
      // Default: the <webview> element has no getWebContentsId method,
      // which is equivalent to calling it before dom-ready (the try-catch
      // in the effect handles both the throw case and the missing method case).
      expect(() => {
        render(<BrowserCanvasWidget {...defaultProps} />);
      }).not.toThrow();
    });

    it('does not register webview before dom-ready fires', () => {
      render(<BrowserCanvasWidget {...defaultProps} />);
      // getWebContentsId doesn't exist on the jsdom element, so optional
      // chaining returns undefined — registration should not happen.
      expect(mockRegisterWebview).not.toHaveBeenCalled();
    });

    it('registers webview after dom-ready fires', () => {
      const { container } = render(<BrowserCanvasWidget {...defaultProps} />);
      const wv = getWebviewElement(container);
      // Simulate webview becoming ready: add the method, then dispatch dom-ready
      addWebviewMethods(wv, 42);
      act(() => { wv.dispatchEvent(new Event('dom-ready')); });
      expect(mockRegisterWebview).toHaveBeenCalledWith('widget-1', 42);
    });

    it('unregisters webview on unmount', () => {
      const { unmount } = render(<BrowserCanvasWidget {...defaultProps} />);
      unmount();
      expect(mockUnregisterWebview).toHaveBeenCalledWith('widget-1');
    });
  });

  describe('navigation handlers before dom-ready', () => {
    it('back button is a no-op before dom-ready', () => {
      const { container } = render(<BrowserCanvasWidget {...defaultProps} />);
      const wv = getWebviewElement(container);
      addWebviewMethods(wv);
      // Don't fire dom-ready — isDomReady is false
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      expect(wv.goBack).not.toHaveBeenCalled();
    });

    it('forward button is a no-op before dom-ready', () => {
      const { container } = render(<BrowserCanvasWidget {...defaultProps} />);
      const wv = getWebviewElement(container);
      addWebviewMethods(wv);
      fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
      expect(wv.goForward).not.toHaveBeenCalled();
    });

    it('reload button is a no-op before dom-ready', () => {
      const { container } = render(<BrowserCanvasWidget {...defaultProps} />);
      const wv = getWebviewElement(container);
      addWebviewMethods(wv);
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      expect(wv.reload).not.toHaveBeenCalled();
    });

    it('devtools button is a no-op before dom-ready', () => {
      const { container } = render(<BrowserCanvasWidget {...defaultProps} />);
      const wv = getWebviewElement(container);
      addWebviewMethods(wv);
      fireEvent.click(screen.getByRole('button', { name: 'Toggle DevTools' }));
      expect(wv.openDevTools).not.toHaveBeenCalled();
    });
  });

  describe('navigation handlers after dom-ready', () => {
    function renderAndReady() {
      const result = render(<BrowserCanvasWidget {...defaultProps} />);
      const wv = getWebviewElement(result.container);
      addWebviewMethods(wv, 42);
      act(() => { wv.dispatchEvent(new Event('dom-ready')); });
      return { ...result, wv };
    }

    it('back button calls goBack after dom-ready', () => {
      const { wv } = renderAndReady();
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      expect(wv.goBack).toHaveBeenCalled();
    });

    it('forward button calls goForward after dom-ready', () => {
      const { wv } = renderAndReady();
      fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
      expect(wv.goForward).toHaveBeenCalled();
    });

    it('reload button calls reload after dom-ready', () => {
      const { wv } = renderAndReady();
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      expect(wv.reload).toHaveBeenCalled();
    });

    it('devtools button calls openDevTools after dom-ready', () => {
      const { wv } = renderAndReady();
      fireEvent.click(screen.getByRole('button', { name: 'Toggle DevTools' }));
      expect(wv.openDevTools).toHaveBeenCalled();
    });
  });

  describe('address bar', () => {
    it('renders with the initial URL', () => {
      render(<BrowserCanvasWidget {...defaultProps} />);
      const input = screen.getByTestId('canvas-browser-address') as HTMLInputElement;
      expect(input.value).toBe('https://example.com');
    });

    it('shows empty state when no URL provided', () => {
      render(<BrowserCanvasWidget {...defaultProps} metadata={{}} />);
      expect(screen.getByText('Enter a URL above to browse')).toBeInTheDocument();
    });
  });

  describe("another computer's project (#2766)", () => {
    const remoteMetadata = { url: 'https://example.com', projectId: 'remote||sat-1||proj-1' };
    afterEach(() => useAnnexClientStore.setState({ satellites: [] }));

    it("names the computer the page is open on when it's known", () => {
      useAnnexClientStore.setState({ satellites: [{ id: 'sat-1', alias: 'Office Mac', snapshot: null }] as never });
      render(<BrowserCanvasWidget {...defaultProps} metadata={remoteMetadata} />);
      expect(screen.getByText('Viewing https://example.com on Office Mac.')).toBeInTheDocument();
    });

    it('says the other computer when it has no name', () => {
      useAnnexClientStore.setState({ satellites: [] });
      render(<BrowserCanvasWidget {...defaultProps} metadata={remoteMetadata} />);
      expect(screen.getByText('Viewing https://example.com on the other computer.')).toBeInTheDocument();
    });
  });
});

// ── Integration: projects permission enforcement ────────────────────────────
// Validates that the manifest fix (adding 'projects' to permissions) is
// reflected at the API factory level — not just the manifest shape.

describe('browser plugin projects permission integration', () => {
  it('api.projects.list() is callable when manifest declares projects permission', () => {
    const ctx = createMockContext({ pluginId: 'browser', scope: 'project', projectId: 'proj-1', projectPath: '/proj' });
    const api = createPluginAPI(ctx, 'project', manifest);
    // Should return a value (empty array from store) — not throw a permission-denied error
    expect(() => api.projects.list()).not.toThrow();
    expect(Array.isArray(api.projects.list())).toBe(true);
  });

  it('api.projects.list() throws permission-denied when manifest omits projects permission', () => {
    const restrictedManifest = {
      ...manifest,
      permissions: manifest.permissions!.filter((p) => p !== 'projects'),
    };
    const ctx = createMockContext({ pluginId: 'browser', scope: 'project', projectId: 'proj-1', projectPath: '/proj' });
    const api = createPluginAPI(ctx, 'project', restrictedManifest);
    expect(() => api.projects.list()).toThrow(/requires 'projects' permission/);
  });
});
