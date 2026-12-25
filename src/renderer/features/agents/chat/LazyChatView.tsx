import { lazyView } from '../../../components/lazy-view';

/** Loads ChatView (Composer, PromptEditor, ProseMirror, ChatStream) on first chat pane open (#4515). */
const ChatView = lazyView(
  'Chat',
  async () => (await import(/* webpackChunkName: "chat-view" */ './ChatView')).default,
);

export default ChatView;
