import React, { Suspense, lazy } from 'react';
import { rendererLog } from '../../../plugins/renderer-logger';

const Editor = lazy(() => import('./MonacoDiffEditor').then(module => ({ default: module.MonacoDiffEditor })));

class DiffLoadBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) {
    rendererLog('core:renderer', 'error', 'Could not load the diff viewer', { meta: { error: error.message } });
  }
  render() {
    return this.state.failed
      ? <div role="alert" className="flex items-center justify-center h-full text-ctp-subtext0 text-xs">Could not load the diff viewer</div>
      : this.props.children;
  }
}

/** A chunk failure stays inside its panel or canvas widget. */
export function LazyMonacoDiffEditor({ fallback = <div role="status" className="flex items-center justify-center h-full text-ctp-subtext0 text-xs">Loading diff...</div>, ...props }: React.ComponentProps<typeof Editor> & { fallback?: React.ReactNode }) {
  return <DiffLoadBoundary><Suspense fallback={fallback}><Editor {...props} /></Suspense></DiffLoadBoundary>;
}
