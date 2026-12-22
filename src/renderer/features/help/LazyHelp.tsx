import { lazyView } from '../../components/lazy-view';

/**
 * Help loads the first time it opens (#4515): its pages are a few hundred KB of
 * text. The article and the sidebar list share one copy of it.
 */
export const HelpView = lazyView('Help', async () => (await import('./HelpView')).HelpView);
export const HelpNav = lazyView('Help topics', async () => (await import('../../chrome/sidebar/HelpNav')).HelpNav);
