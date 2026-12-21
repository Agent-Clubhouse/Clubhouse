// The Browser's webview behaviour, shared by the project tab (main.ts) and the
// canvas card (BrowserCanvasWidget.tsx). Each host keeps its own toolbar, error
// banner and empty state; navigation, the guest's handlers and the <webview>
// element live here.

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import type { PluginAPI } from '../../../../shared/plugin-types';
import { BROWSER_WEBVIEW_PARTITION } from '../../../../shared/browser-partition';
import { validateUrl, normalizeAddress } from './url-validation';
import type { ProtocolSettings } from './url-validation';

/** The parts of Electron's <webview> used here. All optional: none exist until it attaches. */
type ElectronWebviewElement = HTMLWebViewElement & Partial<{
  getWebContentsId: () => number | undefined;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  isDevToolsOpened: () => boolean;
  openDevTools: () => void;
  closeDevTools: () => void;
}>;

/** The protocol settings as they are now, re-rendering when either changes. */
export function useProtocolSettings(api: PluginAPI): ProtocolSettings {
  const [, setRevision] = useState(0);

  useEffect(() => {
    const sub = api.settings.onChange((key: string) => {
      if (key === 'allowLocalhost' || key === 'allowFileProtocol') {
        setRevision((revision) => revision + 1);
      }
    });
    return () => sub.dispose();
  }, [api]);

  const allowLocalhost = api.settings.get<boolean>('allowLocalhost') ?? false;
  const allowFileProtocol = api.settings.get<boolean>('allowFileProtocol') ?? false;
  return useMemo(() => ({ allowLocalhost, allowFileProtocol }), [allowLocalhost, allowFileProtocol]);
}

/** Records which webContents belongs to a widget, so agents can drive it over MCP. */
export interface WebviewRegistration {
  widgetId: string;
  registerWebview: (widgetId: string, webContentsId: number) => void;
  unregisterWebview: (widgetId: string) => void;
}

export interface BrowserWebviewOptions {
  protocolSettings: ProtocolSettings;
  /** The address the host renders in the webview, or '' / undefined for none. */
  src: string | undefined;
  initialAddress?: string;
  /** Called with the normalized URL once it passes validation. */
  onNavigate: (url: string) => void;
  /** Ignore Back, Forward, Reload and DevTools until the guest has fired dom-ready. */
  requireDomReady?: boolean;
  registration?: WebviewRegistration;
  onPageTitle?: (title: string) => void;
}

export function useBrowserWebview({
  protocolSettings,
  src,
  initialAddress = '',
  onNavigate,
  requireDomReady = false,
  registration,
  onPageTitle,
}: BrowserWebviewOptions) {
  const [addressBar, setAddressBar] = useState(initialAddress);
  const [error, setError] = useState<string | null>(null);
  const webviewRef = useRef<HTMLWebViewElement>(null);
  const isDomReady = useRef(false);

  // Re-run the dom-ready effect when the <webview> element appears or goes
  // (e.g. a URL is entered after mount), not on every change of address.
  const isRendered = !!src;
  const widgetId = registration?.widgetId;
  const registerWebview = registration?.registerWebview;
  const unregisterWebview = registration?.unregisterWebview;

  useEffect(() => {
    const wv = webviewRef.current as ElectronWebviewElement | null;
    if (!wv) return;

    isDomReady.current = false;

    const register = (webContentsId: number) => {
      if (widgetId !== undefined) registerWebview?.(widgetId, webContentsId);
    };

    const handleDomReady = () => {
      isDomReady.current = true;
      const wcId = wv.getWebContentsId?.();
      if (wcId != null) {
        register(wcId);
      }
    };

    wv.addEventListener('dom-ready', handleDomReady);

    // If the webview is already ready (dom-ready fired before this effect
    // ran), register immediately so we don't silently miss it.
    try {
      const existingWcId = wv.getWebContentsId?.();
      if (existingWcId != null) {
        isDomReady.current = true;
        register(existingWcId);
      }
    } catch {
      // getWebContentsId throws if dom-ready hasn't fired yet — the
      // listener above will handle registration once it does.
    }

    return () => {
      wv.removeEventListener('dom-ready', handleDomReady);
      isDomReady.current = false;
      if (widgetId !== undefined) unregisterWebview?.(widgetId);
    };
  }, [widgetId, isRendered, registerWebview, unregisterWebview]);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv || !onPageTitle) return;
    const handleTitleUpdate = (e: Event) => {
      onPageTitle((e as Event & { title?: string }).title || '');
    };
    wv.addEventListener('page-title-updated', handleTitleUpdate);
    return () => {
      wv.removeEventListener('page-title-updated', handleTitleUpdate);
    };
  }, [src, onPageTitle]);

  const navigateTo = useCallback((rawUrl: string) => {
    const url = normalizeAddress(rawUrl);
    if (!url) return;

    const result = validateUrl(url, protocolSettings);
    if (!result.valid) {
      setError(result.error || 'Invalid URL.');
      return;
    }

    setError(null);
    setAddressBar(url);
    onNavigate(url);
  }, [protocolSettings, onNavigate]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      navigateTo(addressBar);
    }
  }, [addressBar, navigateTo]);

  /** The guest, if it can take a command now. */
  const commandTarget = useCallback((): ElectronWebviewElement | null => {
    if (requireDomReady && !isDomReady.current) return null;
    return webviewRef.current as ElectronWebviewElement | null;
  }, [requireDomReady]);

  const goBack = useCallback(() => {
    commandTarget()?.goBack?.();
  }, [commandTarget]);

  const goForward = useCallback(() => {
    commandTarget()?.goForward?.();
  }, [commandTarget]);

  const reload = useCallback(() => {
    commandTarget()?.reload?.();
  }, [commandTarget]);

  const toggleDevTools = useCallback(() => {
    const wv = commandTarget();
    if (!wv) return;
    if (wv.isDevToolsOpened?.()) {
      wv.closeDevTools?.();
    } else {
      wv.openDevTools?.();
    }
  }, [commandTarget]);

  return {
    webviewRef,
    addressBar,
    setAddressBar,
    error,
    navigateTo,
    handleKeyDown,
    goBack,
    goForward,
    reload,
    toggleDevTools,
  };
}

/** The guest page itself. The host decides whether to render it and what surrounds it. */
export function BrowserWebview({ webviewRef, src }: { webviewRef: React.RefObject<HTMLWebViewElement | null>; src: string }) {
  return (
    <webview
      ref={webviewRef}
      src={src}
      partition={BROWSER_WEBVIEW_PARTITION}
      className="w-full h-full"
      // Electron reads these as strings; React types them as booleans.
      {...({
        nodeintegration: 'false',
        sandbox: 'true',
        contextIsolation: 'true',
      } as unknown as React.WebViewHTMLAttributes<HTMLWebViewElement>)}
    />
  );
}
