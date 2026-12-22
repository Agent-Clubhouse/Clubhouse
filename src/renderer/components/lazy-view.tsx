import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { rendererLog } from '../plugins/renderer-logger';

export type LazyView<P> = ComponentType<P> & {
  /** Load the code now, so the next render shows the view at once. */
  preload: () => Promise<void>;
};

const Loading = () => (
  <div role="status" className="flex items-center justify-center h-full text-ctp-subtext0 text-xs">Loading…</div>
);

/**
 * A view whose code loads the first time it's shown, so launch doesn't pay for
 * it (#4515). Once loaded it renders at once, like a normal component.
 *
 * Only a failed load is handled here, with a way to retry. An error thrown by
 * the view itself goes to the nearest error boundary, as it would without this.
 * A view that isn't a pane says where its failure goes with `placeFailure`.
 */
export function lazyView<P extends object>(
  name: string,
  load: () => Promise<ComponentType<P>>,
  fallback: ReactNode = <Loading />,
  placeFailure: (failure: ReactNode, props: P) => ReactNode = (failure) => failure,
): LazyView<P> {
  let View: ComponentType<P> | null = null;
  const preload = async () => { View ??= await load(); };

  function LazyViewHost(props: P) {
    const [loaded, setLoaded] = useState(View !== null);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (loaded || failed) return;
      let live = true;
      preload().then(
        () => { if (live) setLoaded(true); },
        (err: unknown) => {
          rendererLog('core:renderer', 'error', 'Could not load a view', { meta: { view: name, error: err instanceof Error ? err.message : String(err) } });
          if (live) setFailed(true);
        },
      );
      return () => { live = false; };
    }, [loaded, failed]);

    if (View) return <View {...props} />;
    if (!failed) return <>{fallback}</>;
    return placeFailure(
      <div role="alert" className="flex flex-col items-center justify-center gap-2 h-full text-ctp-subtext0 text-xs">
        <span>Could not load {name}.</span>
        <button type="button" className="px-2 py-1 rounded bg-surface-1 text-ctp-text hover:bg-surface-2 cursor-pointer" onClick={() => setFailed(false)}>Try again</button>
      </div>,
      props,
    );
  }
  LazyViewHost.displayName = `LazyView(${name})`;
  return Object.assign(LazyViewHost, { preload });
}
