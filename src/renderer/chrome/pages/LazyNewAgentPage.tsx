import { lazyView } from '../../components/lazy-view';

/** The New agent page, with the builder it can open, loads the first time it's shown (#4515). */
export const NewAgentPage = lazyView('New agent', async () => (await import('./NewAgentPage')).NewAgentPage);
