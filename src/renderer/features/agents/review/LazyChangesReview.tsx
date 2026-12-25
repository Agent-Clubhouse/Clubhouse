import { lazyView } from '../../../components/lazy-view';

/** Loads ChangesReview on first open of the Changes review view (#4515). */
export const ChangesReview = lazyView(
  'Changes review',
  async () => (await import(/* webpackChunkName: "changes-review" */ './ChangesReview')).ChangesReview,
);
