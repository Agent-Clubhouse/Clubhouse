import { lazyView } from '../../components/lazy-view';
import { useCloseOnNavigation } from './useCloseOnNavigation';

/** Most launches never show the tour, so its scenes load when it opens (#4515). */
export const WelcomeTourContent = lazyView('the welcome tour', async () => (await import('./WelcomeTour')).WelcomeTour);

/** Opening anything else closes the tour, also while its scenes load or if they can't. */
export function WelcomeTour() {
  useCloseOnNavigation();
  return <WelcomeTourContent />;
}
