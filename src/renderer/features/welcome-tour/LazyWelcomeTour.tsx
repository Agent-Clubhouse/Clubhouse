import { lazyView } from '../../components/lazy-view';

/** Most launches never show the tour, so its scenes load when it opens (#4515). */
export const WelcomeTour = lazyView('the welcome tour', async () => (await import('./WelcomeTour')).WelcomeTour);
