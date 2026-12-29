import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pdfjs = vi.hoisted(() => ({ getDocument: vi.fn(), createPdfWorker: vi.fn(), destroyWorker: vi.fn() }));
vi.mock('pdfjs-dist', () => ({
  getDocument: pdfjs.getDocument,
  PDFWorker: { create: () => ({ destroy: pdfjs.destroyWorker }) },
}));
vi.mock('./pdf-loader', () => ({ createPdfWorker: pdfjs.createPdfWorker }));

let worker: EventTarget & { terminate: ReturnType<typeof vi.fn> };
const bytes = new Uint8Array([37, 80, 68, 70]);
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  worker = Object.assign(new EventTarget(), { terminate: vi.fn() });
  pdfjs.createPdfWorker.mockReturnValue(worker);
});
afterEach(() => vi.useRealTimers());

describe('PDF open diagnostics (#4181)', () => {
  it('keeps timeout distinct and destroys the loading task at the existing deadline', async () => {
    vi.useFakeTimers();
    const destroy = vi.fn();
    pdfjs.getDocument.mockReturnValue({ promise: new Promise(() => {}), destroy });
    const { openPdf } = await import('./pdf-document');
    const result = openPdf(bytes);
    const assertion = expect(result).rejects.toMatchObject({ message: 'invalid', errorClass: 'timeout' });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('identifies a failed worker even when its task eventually times out', async () => {
    vi.useFakeTimers();
    pdfjs.getDocument.mockReturnValue({ promise: new Promise(() => {}), destroy: vi.fn() });
    const { openPdf } = await import('./pdf-document');
    const assertion = expect(openPdf(bytes)).rejects.toMatchObject({ message: 'invalid', errorClass: 'worker' });
    worker.dispatchEvent(new Event('error'));
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(pdfjs.destroyWorker).toHaveBeenCalledOnce();
  });

  it('identifies worker construction failure without retaining its message', async () => {
    pdfjs.createPdfWorker.mockImplementation(() => { throw new Error('/private/content worker error'); });
    const { openPdf } = await import('./pdf-document');
    await expect(openPdf(bytes)).rejects.toMatchObject({ message: 'invalid', errorClass: 'worker' });
  });

  it.each(['InvalidPDFException', 'PasswordException'])('classifies %s as parse and preserves the password message', async name => {
    const destroy = vi.fn();
    pdfjs.getDocument.mockReturnValue({ promise: Promise.reject(Object.assign(new Error('/private/content parse error'), { name })), destroy });
    const { openPdf } = await import('./pdf-document');
    await expect(openPdf(bytes)).rejects.toMatchObject({ message: name === 'PasswordException' ? 'password' : 'invalid', errorClass: 'parse' });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('classifies a synchronous parser failure', async () => {
    pdfjs.getDocument.mockImplementation(() => { throw new Error('/private/content parse error'); });
    const { openPdf } = await import('./pdf-document');
    await expect(openPdf(bytes)).rejects.toMatchObject({ message: 'invalid', errorClass: 'parse' });
  });
});
