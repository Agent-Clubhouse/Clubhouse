// @vitest-environment node
// Real pdf.js, both halves, over a MessagePort that stands in for the Worker (#4181).
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const port = vi.hoisted(() => ({ create: undefined as undefined | (() => unknown) }));
vi.mock('./pdf-loader', () => ({ createPdfWorker: () => port.create!() }));
// The legacy build is the one that runs under Node.
vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

const data = new Uint8Array(readFileSync(resolve(__dirname, '../../../../../../test/chat-media/two-pages.pdf')));

beforeAll(async () => {
  // pdf.js only accepts a `Worker` as a global worker port.
  vi.stubGlobal('Worker', MessagePort);
  // @ts-expect-error pdf.js ships no types for its worker build.
  const { WorkerMessageHandler } = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  port.create = () => {
    const channel = new MessageChannel();
    WorkerMessageHandler.initializeFromPort(channel.port2);
    return Object.assign(channel.port1, { terminate: () => channel.port1.close() });
  };
});

describe('reopening a PDF (#4181)', () => {
  it('opens again while the preview just closed is still being torn down', async () => {
    const { openPdf } = await import('./pdf-document');
    const first = await openPdf(data);
    first.close();
    // No await in between: what a preview swap does (chat popover -> Files, or a file reload).
    const second = await openPdf(data);
    expect(second.numPages).toBe(2);
    second.close();
  });

  it('leaves another open preview usable when one is closed', async () => {
    const { openPdf } = await import('./pdf-document');
    const [kept, closed] = await Promise.all([openPdf(data), openPdf(data)]);
    closed.close();
    const third = await openPdf(data);
    expect(kept.numPages).toBe(2);
    expect(third.numPages).toBe(2);
    kept.close();
    third.close();
  });
});
