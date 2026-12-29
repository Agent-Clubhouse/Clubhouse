/**
 * PDF previews in chat (rich chat content, #2478), with pdf.js rather than
 * Chromium's PDF plugin (plugins stay off). Loaded only when a PDF preview
 * opens (pdf-loader.js). The bytes come from main's file preview, already
 * size-capped; pdf.js parses them in its worker and pages are drawn to a
 * canvas. Nothing is fetched: no font, CMap or wasm URLs are given, so
 * pdf.js falls back to system fonts and skips what needs them.
 */

import { PDFWorker, getDocument, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import { createPdfWorker } from './pdf-loader';
import { PdfPreviewFailure } from './pdf-errors';

/** A page is drawn at most this many device pixels: its own size can be anything. */
const MAX_CANVAS_PIXELS = 4096 * 4096;

/** Opening a PDF gives up after this long: a worker that never starts would otherwise leave it loading. */
const OPEN_TIMEOUT_MS = 20_000;

interface SharedWorker {
  port: Worker;
  pdf: PDFWorker;
}

let worker: SharedWorker | undefined;
const failedWorkers = new WeakSet<Worker>();

/**
 * One worker for every preview: starting one costs more than parsing a small PDF. One that fails is replaced next time.
 *
 * The PDFWorker is handed to each getDocument, so destroying one document leaves it alone. Through
 * GlobalWorkerOptions.workerPort, each document tore it down on close, and a document opened before
 * that finished was refused (#4181).
 */
function ensureWorker(): SharedWorker {
  if (worker) return worker;
  const port = createPdfWorker();
  const started = { port, pdf: PDFWorker.create({ port }) };
  port.addEventListener('error', () => {
    failedWorkers.add(port);
    if (worker !== started) return;
    worker = undefined;
    started.pdf.destroy();
    port.terminate();
  });
  worker = started;
  return started;
}

export interface OpenedPdf {
  numPages: number;
  /** Draw page `n` (1-based) into `canvas`, fit inside `width` x `height` CSS pixels. */
  renderPage(n: number, canvas: HTMLCanvasElement, width: number, height: number): { done: Promise<void>; cancel(): void };
  close(): void;
}

/** Open PDF bytes. Rejects with an Error whose message is 'password' or 'invalid'. */
export async function openPdf(data: Uint8Array): Promise<OpenedPdf> {
  let active: SharedWorker;
  try { active = ensureWorker(); }
  catch { throw new PdfPreviewFailure('worker'); } // Bounded class is shown in the preview attribute.
  let task: ReturnType<typeof getDocument>;
  let doc: PDFDocumentProxy;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // pdf.js moves the buffer to its worker: give it a copy, the caller keeps theirs.
    task = getDocument({ worker: active.pdf, data: data.slice(), isOffscreenCanvasSupported: false, enableXfa: false, stopAtErrors: false });
    doc = await Promise.race([task.promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new PdfPreviewFailure('timeout')), OPEN_TIMEOUT_MS); })]);
  } catch (err) {
    void task?.destroy();
    // With no onPassword handler pdf.js rejects a protected file: a prompt would need a UI of its own.
    const errorClass = failedWorkers.has(active.port) ? 'worker' : err instanceof PdfPreviewFailure ? err.errorClass : 'parse';
    throw new PdfPreviewFailure(errorClass, err instanceof Error && err.name === 'PasswordException');
  } finally {
    clearTimeout(timer);
  }
  return {
    numPages: doc.numPages,
    renderPage(n, canvas, width, height) {
      let rendering: RenderTask | undefined;
      let cancelled = false;
      const done = (async () => {
        const page = await doc.getPage(n);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        const ratio = window.devicePixelRatio || 1;
        const fit = Math.min(width / base.width, height / base.height);
        const scale = Math.min(fit * ratio, Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)));
        const viewport = page.getViewport({ scale });
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.style.width = `${Math.floor(base.width * fit)}px`;
        canvas.style.height = `${Math.floor(base.height * fit)}px`;
        rendering = page.render({ canvas, viewport });
        await rendering.promise;
      })();
      return { done, cancel: () => { cancelled = true; rendering?.cancel(); } };
    },
    close() { void task.destroy(); },
  };
}
