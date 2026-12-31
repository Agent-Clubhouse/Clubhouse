import { nativeImage, session, WebContentsView, type NativeImage, type WebContents } from 'electron';
import {
  CHAT_IMAGE_ANIMATION_LIMIT_MESSAGE, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_DIMENSION, CHAT_IMAGE_MAX_PIXELS,
  CHAT_IMAGE_SOURCE_LIMIT_MESSAGE, CHAT_IMAGE_SOURCE_MAX_BYTES, isChatImageType, mediaDimensions, mediaFrames, sniffMediaType,
} from '../../../shared/chat';
import { withTimeout } from '../../util/timeouts';

type Dimensions = NonNullable<ReturnType<typeof mediaDimensions>>;
type FitImage = Pick<NativeImage, 'isEmpty' | 'getSize' | 'toBitmap' | 'toJPEG' | 'toPNG'> & {
  resize(options: Parameters<NativeImage['resize']>[0]): FitImage;
};
type DecodeImage = (data: Buffer, mimeType: string, dimensions: Dimensions) => FitImage | Promise<FitImage>;
const DECODE_TIMEOUT_MS = 20_000;
const DECODE_CHUNK_BYTES = 4 * 1024 * 1024;
const DECODE_PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">',
);
let browserDecoderBusy = false;

interface FittedChatImage {
  data: Uint8Array;
  mimeType: string;
  dimensions: Dimensions;
}

export class ChatImageFitError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string) {
    super(message);
  }
}

/** Type of an attachable image, from magic bytes alone. */
export function sniffImage(data: Uint8Array): string | undefined {
  const mimeType = sniffMediaType(data.subarray(0, 16));
  return mimeType && isChatImageType(mimeType) ? mimeType : undefined;
}

function withinPixelLimits({ width, height }: Dimensions): boolean {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0
    && width <= CHAT_IMAGE_MAX_DIMENSION && height <= CHAT_IMAGE_MAX_DIMENSION && width * height <= CHAT_IMAGE_MAX_PIXELS;
}

function unreadable(): ChatImageFitError {
  return new ChatImageFitError('invalid_image', 422, 'The image could not be read');
}

function cannotFit(): ChatImageFitError {
  return new ChatImageFitError('image_fit_failed', 422, 'The image could not be fit to 3.75 MB');
}

async function browserImageAsPng(contents: WebContents, data: Buffer, mimeType: string, size: Dimensions): Promise<Buffer> {
  await contents.loadURL(DECODE_PAGE);
  const pngBytes: unknown = await contents.executeJavaScript(`(async () => {
    const bytes = Uint8Array.fromBase64(${JSON.stringify(data.toString('base64'))});
    const image = await createImageBitmap(new Blob([bytes], { type: ${JSON.stringify(mimeType)} }));
    try {
      if (image.width !== ${size.width} || image.height !== ${size.height}) throw new Error('Image size mismatch');
      const canvas = new OffscreenCanvas(image.width, image.height);
      canvas.getContext('2d').drawImage(image, 0, 0);
      globalThis.decodedPng = await canvas.convertToBlob({ type: 'image/png' });
      return globalThis.decodedPng.size;
    } finally { image.close(); }
  })()`);
  // An uncompressed RGBA canvas, row filter bytes, and bounded PNG overhead.
  const maxPngBytes = size.width * size.height * 4 + size.height + 1024 * 1024;
  if (typeof pngBytes !== 'number' || !Number.isSafeInteger(pngBytes) || pngBytes <= 0 || pngBytes > maxPngBytes) throw unreadable();
  const png = Buffer.alloc(pngBytes);
  // A full-resolution canvas can exceed the size of one Chromium IPC message.
  for (let offset = 0; offset < pngBytes; offset += DECODE_CHUNK_BYTES) {
    const end = Math.min(offset + DECODE_CHUNK_BYTES, pngBytes);
    const chunk: unknown = await contents.executeJavaScript(`globalThis.decodedPng.slice(${offset}, ${end}).arrayBuffer()`);
    if (!(chunk instanceof ArrayBuffer) || chunk.byteLength !== end - offset) throw unreadable();
    Buffer.from(chunk).copy(png, offset);
  }
  const dimensions = mediaDimensions(png, 'image/png');
  if (sniffImage(png) !== 'image/png' || dimensions?.width !== size.width || dimensions.height !== size.height
    || mediaFrames(png, 'image/png', dimensions) !== 'single') throw unreadable();
  return png;
}

async function decodeNativeImage(data: Buffer, mimeType: string, dimensions: Dimensions): Promise<NativeImage> {
  if (mimeType !== 'image/gif' && mimeType !== 'image/webp') return nativeImage.createFromBuffer(data);

  // NativeImage's standalone decoder may not support GIF/WebP. Decode the
  // validated single frame in an isolated, sandboxed Chromium renderer.
  if (browserDecoderBusy) throw new ChatImageFitError('image_fit_busy', 429, 'Another image is being fitted. Try again in a moment');
  browserDecoderBusy = true;
  let closeBrowser: () => void = () => {};
  try {
    // Defer the work one microtask so the slot and deadline cover the native probe too.
    const decode = Promise.resolve().then(async () => {
      const image = nativeImage.createFromBuffer(data);
      if (!image.isEmpty()) return image;

      const isolated = session.fromPartition('chat-image-decode', { cache: false });
      isolated.webRequest.onBeforeRequest(({ url }, respond) => respond({ cancel: url !== DECODE_PAGE }));
      isolated.setPermissionCheckHandler(() => false);
      isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
      const view = new WebContentsView({
        webPreferences: { session: isolated, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true, backgroundThrottling: false },
      });
      const contents = view.webContents;
      let rejectGone!: () => void;
      const gone = new Promise<never>((_resolve, reject) => { rejectGone = () => reject(unreadable()); });
      closeBrowser = () => {
        contents.removeListener('render-process-gone', rejectGone);
        contents.removeListener('destroyed', rejectGone);
        if (!contents.isDestroyed()) view.webContents.close();
      };
      contents.once('render-process-gone', rejectGone);
      contents.once('destroyed', rejectGone);
      contents.setAudioMuted(true);
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', (event) => event.preventDefault());
      return Promise.race([browserImageAsPng(contents, data, mimeType, dimensions), gone]);
    });
    const decoded = await withTimeout(decode, DECODE_TIMEOUT_MS, unreadable);
    return Buffer.isBuffer(decoded) ? nativeImage.createFromBuffer(decoded) : decoded;
  } finally {
    try { closeBrowser(); } finally { browserDecoderBusy = false; }
  }
}

/** Fit a supported attachment to the wire limit, without decoding in-cap images. */
export async function fitChatImage(data: Uint8Array, decode: DecodeImage = decodeNativeImage): Promise<FittedChatImage> {
  if (!data.byteLength) throw new ChatImageFitError('empty_body', 400, 'The pasted image is empty');
  if (data.byteLength > CHAT_IMAGE_SOURCE_MAX_BYTES) {
    throw new ChatImageFitError('too_large', 413, CHAT_IMAGE_SOURCE_LIMIT_MESSAGE);
  }
  const mimeType = sniffImage(data);
  if (!mimeType) throw new ChatImageFitError('unsupported_image', 415, 'Only PNG, JPEG, GIF or WebP images can be pasted');
  const dimensions = mediaDimensions(data, mimeType);
  if (!dimensions) throw unreadable();
  if (!withinPixelLimits(dimensions)) {
    throw new ChatImageFitError('image_dimensions_too_large', 413, 'Images must be at most 16,384 pixels per side and 64 megapixels');
  }
  const frames = mediaFrames(data, mimeType, dimensions);
  if (frames === 'invalid') throw unreadable();
  if (data.byteLength <= CHAT_IMAGE_MAX_BYTES) return { data, mimeType, dimensions };
  if (frames === 'animated') throw new ChatImageFitError('animated_image_too_large', 422, CHAT_IMAGE_ANIMATION_LIMIT_MESSAGE);

  let image: FitImage;
  let size: Dimensions;
  let transparent = false;
  try {
    image = await decode(Buffer.from(data), mimeType, dimensions);
    size = image.getSize();
    // A decoder may apply EXIF orientation, swapping the two axes.
    const matchesHeader = (size.width === dimensions.width && size.height === dimensions.height)
      || (size.width === dimensions.height && size.height === dimensions.width);
    if (image.isEmpty() || !withinPixelLimits(size) || !matchesHeader) throw unreadable();
    const bitmap = image.toBitmap();
    if (bitmap.length !== size.width * size.height * 4) throw unreadable();
    // NativeImage's bitmap has one alpha byte per pixel, at offset 3.
    for (let i = 3; i < bitmap.length; i += 4) {
      if (bitmap[i] < 255) {
        transparent = true;
        break;
      }
    }
  } catch (error) {
    if (error instanceof ChatImageFitError) throw error;
    throw unreadable();
  }

  const outputMime = transparent ? 'image/png' : 'image/jpeg';
  const accept = (bytes: Buffer, expected: Dimensions): FittedChatImage | undefined => {
    if (!bytes.length || bytes.length > CHAT_IMAGE_MAX_BYTES || sniffImage(bytes) !== outputMime) return undefined;
    const encodedSize = mediaDimensions(bytes, outputMime);
    if (encodedSize?.width === expected.width && encodedSize.height === expected.height
      && mediaFrames(bytes, outputMime, encodedSize) === 'single') {
      return { data: bytes, mimeType: outputMime, dimensions: encodedSize };
    }
    return undefined;
  };
  const encode = (candidate: FitImage, expected: Dimensions, jpegQualities: number[]): FittedChatImage | undefined => {
    if (transparent) return accept(candidate.toPNG(), expected);
    for (const quality of jpegQualities) {
      const result = accept(candidate.toJPEG(quality), expected);
      if (result) return result;
    }
    return undefined;
  };

  try {
    const full = encode(image, size, [95, 92, 88, 82]);
    if (full) return full;

    // Favor resolution first. For opaque images try quality 82 at a scale
    // before shrinking again, and keep quality 88 whenever that scale fits it.
    const shortSide = Math.min(size.width, size.height);
    const longSide = Math.max(size.width, size.height);
    // A very thin image can already be at the short-side floor before fitting.
    let low = Math.min(1, 64 / (shortSide > 64 ? shortSide : longSide));
    let high = 1;
    const atScale = (scale: number) => {
      const expected = { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
      return encode(image.resize({ ...expected, quality: 'best' }), expected, [88, 82]);
    };
    let best = low < high ? atScale(low) : undefined;
    for (let i = 0; i < 8 && low < high; i++) {
      const scale = (low + high) / 2;
      const fitted = atScale(scale);
      if (fitted) {
        best = fitted;
        low = scale;
      } else high = scale;
    }
    if (best) return best;
  } catch {
    throw cannotFit();
  }
  throw cannotFit();
}
