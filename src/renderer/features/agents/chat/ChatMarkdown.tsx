import { useRemoteChat } from './remote-chat';
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { renderMarkdownSafe } from '../../../utils/safe-markdown';
import { isRemoteAgentId, isRemoteProjectId } from '../../../stores/remoteProjectStore';
import { useSafeMarkdownLinks } from '../../../utils/safe-markdown-links';
import { createBlockSplitter } from './streaming-blocks';
import { tagLeadIns } from './lead-ins';
import { enrichMarkdownLinks, useRichLinks, useTokenHandlers } from './rich/RichLinks';
import { useRichChatContent } from './rich/rich-flag';
import { handleRemoteImageClick, hydrateLocalImages, mediaTargetOf, renderChatMarkdown } from './rich/markdown-images';
import { ChatMediaContext, ImageLightbox } from './rich/ChatImages';
import { fileMatcher, hydrateFileChips, markCodePaths, useFileChips } from './rich/file-chip-matching';
import { useMediaCards } from './rich/MediaCards';

/** Markdown re-renders at most this often while a message streams. */
const STREAMING_RENDER_MS = 80;

// Rich chat content (#2350): web images wait for a click and local ones go through main (#2422); off, the HTML is as before.
const renderHtml = (text: string, rich: boolean): string => (rich ? renderChatMarkdown(text) : renderMarkdownSafe(text));

/**
 * One top-level block of a streaming message (#4512). Memoized on its own
 * source, so a block that is complete keeps its DOM while later ones arrive.
 */
const MarkdownBlock = memo(function MarkdownBlock({ source, rich, links, repo }: { source: string; rich: boolean; links: boolean; repo: string | null }) {
  // The object is kept too: React may write the HTML again for a new one.
  const markup = useMemo(() => ({ __html: renderHtml(source, rich) }), [source, rich]);
  const el = useRef<HTMLDivElement>(null);
  const enriched = useRef<typeof markup | null>(null);
  useLayoutEffect(() => {
    if (!el.current) return;
    // Same HTML, new context (the repo resolved): start again from React's markup.
    if (links && enriched.current === markup) el.current.innerHTML = markup.__html;
    if (rich) tagLeadIns(el.current);
    if (!links) return;
    enrichMarkdownLinks(el.current, repo);
    enriched.current = markup;
  }, [markup, rich, links, repo]);
  return <div ref={el} className="chat-markdown-block" dangerouslySetInnerHTML={markup} />;
});

export const Markdown = memo(function Markdown({ text, streaming = false, className = '' }: { text: string; streaming?: boolean; className?: string }) {
  const [shown, setShown] = useState(text);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(text);
  latest.current = text;

  useEffect(() => {
    if (!streaming) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      setShown(text);
      return;
    }
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setShown(latest.current);
    }, STREAMING_RENDER_MS);
  }, [text, streaming]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const rich = useRichChatContent();
  // While streaming, each block renders on its own; the finished message renders whole, so links defined in another block resolve.
  const [splitBlocks] = useState(createBlockSplitter);
  const blocks = useMemo(() => (streaming ? splitBlocks(shown) : null), [streaming, shown, splitBlocks]);
  const html = useMemo(() => (streaming ? '' : renderHtml(shown, rich)), [streaming, shown, rich]);
  // Keep the object reference stable across non-HTML re-renders (e.g. lightbox state) so React does not rewrite innerHTML.
  const wholeMarkup = useMemo(() => ({ __html: html }), [html]);
  const mediaAgent = useContext(ChatMediaContext);
  const [viewing, setViewing] = useState<{ mediaRef: string; mimeType: string } | null>(null);
  // Rich links (#2351) rework the rendered, sanitized DOM; off, the element is exactly as before.
  const richLinks = useRichLinks();
  const richHandlers = useTokenHandlers(richLinks);
  const fileAgent = useFileChips();
  // Keep host provenance even when rich content is off and its contexts are null.
  const remote = !!useRemoteChat() || isRemoteAgentId(richLinks?.agentId || mediaAgent || fileAgent || '');
  const onClick = useSafeMarkdownLinks(!remote && !isRemoteProjectId(richLinks?.projectId || ''));
  // Returned audio and video become inline cards (#2425), placed once their chips are confirmed.
  const mediaCards = useMediaCards(fileAgent);
  const { scan: scanMedia } = mediaCards;
  const el = useRef<HTMLDivElement>(null);
  const enriched = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!el.current) return;
    const root = el.current;
    if (streaming) {
      // Each block enriches its own links. Chips, cards and local images wait for the message to finish.
      scanMedia(root);
      return;
    }
    // Same HTML, new context (the repo resolved): start again from React's markup.
    if (richLinks && enriched.current === html) root.innerHTML = html;
    if (rich) tagLeadIns(root);
    if (richLinks) {
      enrichMarkdownLinks(root, richLinks.repo, fileAgent ? [fileMatcher] : []);
      if (fileAgent) {
        markCodePaths(root);
        void hydrateFileChips(root, fileAgent).then(() => { if (root.isConnected) scanMedia(root, true); });
      }
      enriched.current = html;
    }
    // The rebuilt DOM has no card hosts yet: drop the old cards (pausing them).
    scanMedia(root);
    // Local images load as they near the viewport. A remote chat imports on its host through its namespaced id (#4668).
    const localImageAgent = mediaAgent && (isRemoteAgentId(mediaAgent) || !remote) ? mediaAgent : null;
    if (rich) return hydrateLocalImages(root, localImageAgent);
    return undefined;
  }, [html, rich, richLinks, fileAgent, streaming, mediaAgent, remote, scanMedia]);
  // The key gives the finished message its own element, so React never mixes block children with HTML it set.
  const bodyKey = blocks ? 'blocks' : 'whole';
  const body = blocks
    ? { children: blocks.map((source, i) => <MarkdownBlock key={i} source={source} rich={rich} links={!!richLinks} repo={richLinks?.repo ?? null} />) }
    : { dangerouslySetInnerHTML: wholeMarkup };
  if (rich || richLinks) {
    const linkClick = richHandlers.onClick ?? onClick;
    const onRichClick = (e: React.MouseEvent<HTMLDivElement>) => {
      const media = mediaAgent ? mediaTargetOf(e) : null;
      if (media) { e.preventDefault(); setViewing(media); return; }
      if (!handleRemoteImageClick(e)) linkClick(e);
    };
    return (
      <>
        <div key={bodyKey} ref={el} className={`chat-markdown ${className}`} {...richHandlers} onClick={onRichClick} {...body} />
        {viewing && mediaAgent && <ImageLightbox agentId={mediaAgent} target={{ kind: 'stored', ...viewing }} onClose={() => setViewing(null)} />}
        {mediaCards.portals}
      </>
    );
  }
  return <div key={bodyKey} className={`chat-markdown ${className}`} onClick={onClick} {...body} />;
});
