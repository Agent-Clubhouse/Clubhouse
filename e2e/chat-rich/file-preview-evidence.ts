import type { Page } from '@playwright/test';

interface PreviewEvidence {
  chip_clicked: boolean;
  preview_opened: boolean;
  preview_closed: boolean;
  preview_present: boolean;
  text_preview_seen: boolean;
  scroll_before_open: boolean;
  scroll_while_open: boolean;
  scroll_after_close: boolean;
  outside_pointer_while_open: boolean;
}
type EvidenceWindow = Window & { __clubhouseFilePreviewEvidence?: { facts: PreviewEvidence; stop(): void } };

/** Passive, fixed boolean facts only: no DOM text, paths, event targets or coordinates. */
export async function installFilePreviewEvidence(page: Page): Promise<void> {
  try { await bounded(page.evaluate(() => {
    const host = window as EvidenceWindow;
    host.__clubhouseFilePreviewEvidence?.stop();
    const facts: PreviewEvidence = { chip_clicked: false, preview_opened: false, preview_closed: false, preview_present: false,
      text_preview_seen: false, scroll_before_open: false, scroll_while_open: false, scroll_after_close: false, outside_pointer_while_open: false };
    const selector = '[data-testid="chat-file-preview"]';
    const containsPreview = (node: Node) => node instanceof Element && (node.matches(selector) || !!node.querySelector(selector));
    const sample = () => {
      const preview = document.querySelector(selector);
      facts.preview_present = !!preview;
      facts.preview_opened ||= !!preview;
      facts.text_preview_seen ||= !!preview?.querySelector('[data-testid="chat-file-preview-text"]');
    };
    const observer = new MutationObserver(records => {
      // Added and removed in one turn still counts as an open followed by a close.
      for (const record of records) {
        if ([...record.addedNodes].some(containsPreview)) facts.preview_opened = true;
        if ([...record.removedNodes].some(containsPreview)) facts.preview_closed = true;
      }
      sample();
    });
    observer.observe(document.body, { subtree: true, childList: true });
    const click = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-testid="chat-command-card"] pre [data-chat-file="text"]')) facts.chip_clicked = true;
    };
    const scroll = (event: Event) => {
      const preview = document.querySelector(selector);
      if (preview && event.target instanceof Node && preview.contains(event.target)) return;
      if (preview) facts.scroll_while_open = true;
      else if (facts.preview_closed) facts.scroll_after_close = true;
      else facts.scroll_before_open = true;
    };
    const pointer = (event: MouseEvent) => {
      const preview = document.querySelector(selector);
      if (preview && event.target instanceof Node && !preview.contains(event.target)) facts.outside_pointer_while_open = true;
    };
    document.addEventListener('click', click, true);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('mousedown', pointer, true);
    host.__clubhouseFilePreviewEvidence = { facts, stop() {
      observer.disconnect(); document.removeEventListener('click', click, true);
      window.removeEventListener('scroll', scroll, true); window.removeEventListener('mousedown', pointer, true);
    } };
    sample();
  })); } catch { /* Evidence setup must not replace the original UI assertions. */ }
}

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('evidence_unavailable')), 1_000); })]); }
  finally { clearTimeout(timer); }
}

export async function readFilePreviewEvidence(page: Page): Promise<PreviewEvidence | { collection: 'unavailable' }> {
  try { return await bounded(page.evaluate(() => {
    const facts = (window as EvidenceWindow).__clubhouseFilePreviewEvidence?.facts;
    if (!facts) return { collection: 'unavailable' as const };
    return { chip_clicked: facts.chip_clicked, preview_opened: facts.preview_opened, preview_closed: facts.preview_closed,
      preview_present: !!document.querySelector('[data-testid="chat-file-preview"]'), text_preview_seen: facts.text_preview_seen,
      scroll_before_open: facts.scroll_before_open, scroll_while_open: facts.scroll_while_open, scroll_after_close: facts.scroll_after_close,
      outside_pointer_while_open: facts.outside_pointer_while_open };
  })); } catch { return { collection: 'unavailable' }; }
}

export async function removeFilePreviewEvidence(page: Page): Promise<void> {
  try { await bounded(page.evaluate(() => {
    const host = window as EvidenceWindow; host.__clubhouseFilePreviewEvidence?.stop(); delete host.__clubhouseFilePreviewEvidence;
  })); } catch { /* Diagnostic cleanup cannot replace the original assertion failure. */ }
}
