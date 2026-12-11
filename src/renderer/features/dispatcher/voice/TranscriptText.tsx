/**
 * A transcript line's markdown, formatted: emphasis, lists, headings, quotes,
 * code and tables, with the app's markdown parser and sanitizer, narrowed.
 * What was said or written is only ever shown: no link (its words stay), no
 * image (its description stays) and no HTML (it shows as the text it is).
 */
import { useMemo } from 'react';
import DOMPurify from 'dompurify';
import { Marked } from 'marked';

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const markdown = new Marked({
  renderer: {
    html: ({ text }) => escapeHtml(text),
    link({ tokens }) { return this.parser.parseInline(tokens); },
    image: ({ text }) => escapeHtml(text),
    checkbox: ({ checked }) => (checked ? '[x] ' : '[ ] '),
  },
});

const ALLOWED_TAGS = [
  'p', 'br', 'hr', 'strong', 'em', 'del', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
];

export function renderTranscriptMarkdown(text: string): string {
  const html = markdown.parse(text, { async: false }) as string;
  // The renderer above emits none of what is refused here; this holds if it ever does.
  return DOMPurify.sanitize(html, { ALLOWED_TAGS, ALLOWED_ATTR: ['start'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false });
}

export function TranscriptText({ text }: { text: string }) {
  const html = useMemo(() => renderTranscriptMarkdown(text), [text]);
  return <div className="chat-markdown text-ctp-text break-words" dangerouslySetInnerHTML={{ __html: html }} />;
}
