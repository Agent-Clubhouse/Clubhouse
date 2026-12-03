/** Bounded diagnostics only: never retain the original error, path or PDF content. */
export type PdfErrorClass = 'timeout' | 'worker' | 'parse' | 'load';

export class PdfPreviewFailure extends Error {
  constructor(readonly errorClass: PdfErrorClass, password = false) {
    super(password ? 'password' : 'invalid');
  }
}
