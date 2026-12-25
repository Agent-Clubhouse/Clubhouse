import { lazyView } from '../../components/lazy-view';

/** Loads the Dispatcher's saved-conversation stream only when viewing a sleeping Dispatcher (#4515). */
export const DispatcherSavedConversation = lazyView(
  'Saved conversation',
  async () => (await import(/* webpackChunkName: "chat-view" */ './DispatcherSavedConversation')).DispatcherSavedConversation,
);
