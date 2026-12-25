import { lazyView } from '../../components/lazy-view';

/** Dispatcher loads the first time the user opens it, keeping its views off startup (#4515). */
export const DispatcherView = lazyView('Dispatcher', async () => (await import('./DispatcherView')).DispatcherView);
