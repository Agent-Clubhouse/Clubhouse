import { lazyView } from '../../components/lazy-view';

/** Loads Markdown rendering (marked + highlight.js grammars) on first Markdown preview (#4515). */
export const MarkdownPreview = lazyView(
  'Markdown preview',
  async () => (await import(/* webpackChunkName: "markdown-preview" */ '../../plugins/builtin/files/MarkdownPreview')).MarkdownPreview,
);
