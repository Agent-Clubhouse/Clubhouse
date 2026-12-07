/**
 * Webpack entry point (`plugin_sandbox_runtime`) for the isolated plugin
 * runtime OOPIF (`clubhouse-plugin-sandbox://<opaque-id>/__clubhouse_runtime/bootstrap.js`).
 *
 * Bundles the in-frame React 19 copy (`react`, `react-dom`, `react-dom/client`,
 * `react/jsx-runtime`) together with the bootstrap & SDK proxy — zero new
 * packages, zero host globals, zero preload.
 *
 * React globals are attached ONLY inside `loadReactRuntime()` after the first
 * broker `MessagePort` has been latched.
 */
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as jsxRuntime from 'react/jsx-runtime';
import { nativeDynamicImport } from '../native-import';
import { installRuntimeBootstrap } from './runtime-bootstrap';

if (typeof window !== 'undefined') {
  installRuntimeBootstrap({
    win: window,
    loadReactRuntime: () => {
      const g = globalThis as Record<string, unknown>;
      g.React = React;
      g.ReactDOM = ReactDOM;
      g.ReactDOMClient = ReactDOMClient;
      g.__REACT_JSX_RUNTIME__ = jsxRuntime;
    },
    importModule: (url) => nativeDynamicImport(url),
  });
}
