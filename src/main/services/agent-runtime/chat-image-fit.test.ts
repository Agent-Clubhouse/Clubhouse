import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANIMATED_PNG_2X3, ANIMATED_PNG_WITH_POSTER_2X3, INCOMPLETE_APNG_2X3, ANIMATED_WEBP_2X3, gifFixture, JPEG_2X3, padPng, pngFixture, WEBP_2X3 } from '../../../shared/chat/media.fixtures';
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES } from '../../../shared/chat';
import { fitChatImage } from './chat-image-fit';

const electron = vi.hoisted(() => ({
  decode: vi.fn(), openView: vi.fn(), request: vi.fn(), permission: vi.fn(), prompt: vi.fn(),
}));
vi.mock('electron', () => ({
  nativeImage: { createFromBuffer: electron.decode },
  session: {
    fromPartition: () => ({
      webRequest: { onBeforeRequest: electron.request },
      setPermissionCheckHandler: electron.permission,
      setPermissionRequestHandler: electron.prompt,
    }),
  },
  WebContentsView: class {
    readonly webContents;
    constructor(options: unknown) { this.webContents = electron.openView(options); }
  },
}));

const SIZE = { width: 320, height: 200 };
function mockJpeg(width: number, height: number): Buffer {
  const result = Buffer.from(JPEG_2X3);
  const sof = result.indexOf(Buffer.from([0xff, 0xc0]));
  result.writeUInt16BE(height, sof + 5);
  result.writeUInt16BE(width, sof + 7);
  return result;
}

function padWebp(webp: Buffer): Buffer {
  const padding = Buffer.alloc(CHAT_IMAGE_MAX_BYTES + 2 - webp.length);
  padding.write('JUNK');
  padding.writeUInt32LE(padding.length - 8, 4);
  const result = Buffer.concat([webp, padding]);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}

interface CodecOptions {
  alpha?: number;
  jpegFits?: (width: number, quality: number) => boolean;
  pngFits?: (width: number) => boolean;
  size?: typeof SIZE;
}

function codec({ alpha = 255, jpegFits = () => true, pngFits = () => true, size = SIZE }: CodecOptions = {}) {
  const toJPEG = vi.fn((width: number, height: number, quality: number) =>
    jpegFits(width, quality) ? mockJpeg(width, height) : Buffer.alloc(CHAT_IMAGE_MAX_BYTES + 1));
  const toPNG = vi.fn((width: number, height: number) =>
    pngFixture(width, height, pngFits(width) ? CHAT_IMAGE_MAX_BYTES : CHAT_IMAGE_MAX_BYTES + 1));
  const bitmap = Buffer.alloc(size.width * size.height * 4);
  for (let i = 3; i < bitmap.length; i += 4) bitmap[i] = 255;
  bitmap[bitmap.length - 1] = alpha;
  const image = (width: number, height: number) => ({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => bitmap,
    toJPEG: (quality: number) => toJPEG(width, height, quality),
    toPNG: () => toPNG(width, height),
  });
  const resize = vi.fn(({ width, height }: { width?: number; height?: number }) => ({
    ...image(width!, height!),
    resize: () => { throw new Error('Always resize from the source image'); },
  }));
  const decode = vi.fn(() => ({ ...image(size.width, size.height), resize }));
  return { decode, resize, toJPEG, toPNG };
}

const source = () => pngFixture(SIZE.width, SIZE.height, CHAT_IMAGE_MAX_BYTES + 1);
const noDecode = vi.fn(() => { throw new Error('Unexpected decoder call'); });

describe('chat image fitting', () => {
  it('passes the exact bytes and format through at the wire boundary without decoding', async () => {
    const original = pngFixture(SIZE.width, SIZE.height, CHAT_IMAGE_MAX_BYTES);
    const result = await fitChatImage(original, noDecode);
    expect(result).toEqual({ data: original, mimeType: 'image/png', dimensions: SIZE });
    expect(result.data).toBe(original);
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('accepts the exact source cap and rejects a source one byte over it before decoding', async () => {
    const { decode } = codec();
    expect((await fitChatImage(pngFixture(SIZE.width, SIZE.height, CHAT_IMAGE_SOURCE_MAX_BYTES), decode)).mimeType).toBe('image/jpeg');
    expect(decode).toHaveBeenCalledOnce();
    await expect(fitChatImage(Buffer.alloc(CHAT_IMAGE_SOURCE_MAX_BYTES + 1), noDecode)).rejects.toThrow(expect.objectContaining({ statusCode: 413, code: 'too_large' }));
    expect(noDecode).not.toHaveBeenCalled();
  });

  it.each([[30_000, 30_000], [16_385, 1], [8000, 8001]])('blocks a %i × %i header even when the body is under the wire limit', async (width, height) => {
    const bomb = pngFixture();
    bomb.writeUInt32BE(width, 16);
    bomb.writeUInt32BE(height, 20);
    await expect(fitChatImage(bomb, noDecode)).rejects.toThrow(expect.objectContaining({ code: 'image_dimensions_too_large' }));
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('rejects a zero-dimension PNG before passthrough or fitting', async () => {
    for (const input of [pngFixture(), source()]) {
      input.writeUInt32BE(0, 16);
      input.writeUInt32BE(0, 20);
      await expect(fitChatImage(input, noDecode)).rejects.toMatchObject({ code: 'invalid_image' });
    }
    expect(noDecode).not.toHaveBeenCalled();
  });

  it.each([
    ['JPEG', Buffer.from('ffd8ff', 'hex')],
    ['GIF', Buffer.from('GIF89a')],
    ['WebP', Buffer.from('RIFF\0\0\0\0WEBP')],
  ])('rejects a signature-only %s before passthrough', async (_type, body) => {
    await expect(fitChatImage(body, noDecode)).rejects.toMatchObject({ code: 'invalid_image' });
    expect(noDecode).not.toHaveBeenCalled();
  });

  it.each([
    ['PNG IEND', pngFixture()],
    ['GIF trailer', gifFixture()],
    ['animated GIF trailer', gifFixture(2)],
    ['JPEG EOI', JPEG_2X3],
    ['WebP RIFF end', WEBP_2X3],
    ['animated WebP RIFF end', ANIMATED_WEBP_2X3],
  ])('rejects bytes trailing the %s before passthrough', async (_type, original) => {
    const polyglot = Buffer.concat([original, Buffer.from('trailing data')]);
    await expect(fitChatImage(polyglot, noDecode)).rejects.toMatchObject({ code: 'invalid_image' });
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('rejects both directions of a WebP RIFF-length mismatch', async () => {
    for (const delta of [-2, 2]) {
      const altered = Buffer.from(WEBP_2X3);
      altered.writeUInt32LE(altered.length - 8 + delta, 4);
      await expect(fitChatImage(altered, noDecode)).rejects.toMatchObject({ code: 'invalid_image' });
    }
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('rejects PNG without image data, SVG and invalid magic before decoding', async () => {
    const emptyPng = Buffer.concat([pngFixture().subarray(0, 33), pngFixture().subarray(-12)]);
    await expect(fitChatImage(emptyPng, noDecode)).rejects.toMatchObject({ code: 'invalid_image' });
    for (const invalid of [Buffer.from('<svg/>'), Buffer.from('not an image')]) {
      await expect(fitChatImage(invalid, noDecode)).rejects.toMatchObject({ code: 'unsupported_image' });
    }
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('blocks a WebP frame whose encoded dimensions disagree with the advertised canvas', async () => {
    const animated = Buffer.from(ANIMATED_WEBP_2X3);
    animated[24] = 0; // Canvas width 1, with 2-pixel frames.
    await expect(fitChatImage(padWebp(animated), noDecode)).rejects.toMatchObject({ code: 'invalid_image' });
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('rejects oversized GIF, WebP and PNG animation and preserves the small originals', async () => {
    const gif = gifFixture(2);
    for (const original of [gif, ANIMATED_WEBP_2X3, ANIMATED_PNG_2X3, ANIMATED_PNG_WITH_POSTER_2X3, JPEG_2X3, WEBP_2X3]) {
      expect((await fitChatImage(original, noDecode)).data).toBe(original);
    }
    for (const oversized of [gifFixture(2, CHAT_IMAGE_MAX_BYTES + 1), padWebp(ANIMATED_WEBP_2X3), padPng(ANIMATED_PNG_2X3, CHAT_IMAGE_MAX_BYTES + 1)]) {
      await expect(fitChatImage(oversized, noDecode)).rejects.toMatchObject({ code: 'animated_image_too_large', statusCode: 422 });
    }
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('rejects a small APNG missing its advertised second frame before passthrough', async () => {
    await expect(fitChatImage(INCOMPLETE_APNG_2X3, noDecode)).rejects.toMatchObject({ code: 'invalid_image' });
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('tries opaque JPEG at full resolution in quality order and stops as soon as it fits', async () => {
    const { decode, toJPEG, toPNG, resize } = codec({ jpegFits: (_width, quality) => quality <= 92 });
    const result = await fitChatImage(source(), decode);
    expect(result).toMatchObject({ mimeType: 'image/jpeg', dimensions: SIZE });
    expect(toJPEG.mock.calls).toEqual([[320, 200, 95], [320, 200, 92]]);
    expect(toPNG).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
  });

  it('prefers more pixels at quality 82 to shrinking further at quality 88', async () => {
    const { decode, resize } = codec({ jpegFits: (width, quality) => width <= (quality === 82 ? 270 : 240) });
    const result = await fitChatImage(source(), decode);
    expect(result.dimensions?.width).toBeGreaterThanOrEqual(269);
    expect(result.dimensions?.width).toBeLessThanOrEqual(270);
    expect(result.dimensions?.height).toBe(Math.round(result.dimensions!.width * 200 / 320));
    expect(resize).toHaveBeenCalledTimes(9);
    expect(resize).toHaveBeenCalledWith(expect.objectContaining({ quality: 'best', height: 64 }));
  });

  it('re-encodes transparent PNG at full resolution before looking for a smaller PNG', async () => {
    const full = codec({ alpha: 254 });
    expect(await fitChatImage(source(), full.decode)).toMatchObject({ mimeType: 'image/png', dimensions: SIZE });
    expect(full.toPNG).toHaveBeenCalledExactlyOnceWith(320, 200);
    expect(full.resize).not.toHaveBeenCalled();
    expect(full.toJPEG).not.toHaveBeenCalled();

    const smaller = codec({ alpha: 0, pngFits: (width) => width <= 210 });
    const result = await fitChatImage(source(), smaller.decode);
    expect(result.dimensions?.width).toBeGreaterThanOrEqual(209);
    expect(result.dimensions?.width).toBeLessThanOrEqual(210);
    expect(result.mimeType).toBe('image/png');
    expect(smaller.toJPEG).not.toHaveBeenCalled();
    expect(result.data.byteLength).toBe(CHAT_IMAGE_MAX_BYTES);
  });

  it('refuses decoder size mismatches or invalid encoder output', async () => {
    const decoder = codec({ size: { width: 321, height: 200 } });
    await expect(fitChatImage(source(), decoder.decode)).rejects.toThrow(expect.objectContaining({ code: 'invalid_image' }));
    expect(decoder.toJPEG).not.toHaveBeenCalled();

    const encoder = codec();
    encoder.toJPEG.mockReturnValue(Buffer.from('not a JPEG'));
    await expect(fitChatImage(source(), encoder.decode)).rejects.toThrow(expect.objectContaining({ code: 'image_fit_failed', statusCode: 422 }));
  });

  it('can fit a thin image whose short side is already at the usual scaling floor', async () => {
    const size = { width: 800, height: 64 };
    const { decode } = codec({ size, alpha: 128, pngFits: (width) => width <= 650 });
    const fitted = await fitChatImage(pngFixture(size.width, size.height, CHAT_IMAGE_MAX_BYTES + 1), decode);
    expect(fitted.dimensions).toMatchObject({ height: 52 });
    expect(fitted.dimensions?.width).toBeGreaterThanOrEqual(647);
    expect(fitted.dimensions?.width).toBeLessThanOrEqual(650);
  });
});

describe('sandboxed image decoder', () => {
  beforeEach(() => {
    electron.decode.mockReset();
    electron.openView.mockReset();
    electron.request.mockReset();
    electron.permission.mockReset();
    electron.prompt.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => { vi.useRealTimers(); });

  function fallback() {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const contents = Object.assign(new EventEmitter(), {
      loadURL: vi.fn(async (_url: string) => {}),
      executeJavaScript: vi.fn(() => {
        entered();
        return new Promise(() => {});
      }),
      setAudioMuted: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      isDestroyed: vi.fn(() => false),
      close: vi.fn(),
    });
    electron.openView.mockReturnValue(contents);
    electron.decode.mockImplementationOnce(() => {
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      return { isEmpty: () => true };
    });
    return { contents, started, source: padWebp(WEBP_2X3) };
  }

  it.each(['render-process-gone', 'destroyed'])('tears down and releases admission immediately on %s', async (event) => {
    const { contents, started, source } = fallback();
    const rejected = expect(fitChatImage(source)).rejects.toMatchObject({ code: 'invalid_image' });
    await started;
    expect(contents.setAudioMuted).toHaveBeenCalledExactlyOnceWith(true);
    expect(electron.openView).toHaveBeenCalledWith(expect.objectContaining({
      webPreferences: expect.objectContaining({ webSecurity: true, sandbox: true, nodeIntegration: false, contextIsolation: true }),
    }));
    expect(decodeURIComponent(contents.loadURL.mock.calls[0][0])).toContain("default-src 'none'");
    const respond = vi.fn();
    electron.request.mock.calls[0][0]({ url: 'https://example.test' }, respond);
    expect(respond).toHaveBeenCalledWith({ cancel: true });
    expect(electron.permission.mock.calls[0][0]()).toBe(false);
    electron.prompt.mock.calls[0][0](contents, 'media', respond);
    expect(respond).toHaveBeenLastCalledWith(false);

    const destroy = event === 'destroyed';
    contents.isDestroyed.mockReturnValue(destroy);
    contents.emit(event);
    await rejected; // No clock advancement.
    expect(vi.getTimerCount()).toBe(0);
    expect(contents.close).toHaveBeenCalledTimes(destroy ? 0 : 1);
    expect(contents.listenerCount('destroyed')).toBe(0);
    expect(contents.listenerCount('render-process-gone')).toBe(0);

    electron.decode.mockImplementationOnce(codec({ size: { width: 2, height: 3 } }).decode);
    await expect(fitChatImage(source)).resolves.toMatchObject({ mimeType: 'image/jpeg' });
    expect(electron.decode).toHaveBeenCalledTimes(2);
  });

  it('rejects a busy GIF or WebP request before attempting its native decode', async () => {
    const { contents, started, source } = fallback();
    const rejected = expect(fitChatImage(source)).rejects.toMatchObject({ code: 'invalid_image' });
    await started;
    await expect(fitChatImage(gifFixture(1, CHAT_IMAGE_MAX_BYTES + 1))).rejects.toMatchObject({ code: 'image_fit_busy' });
    expect(electron.decode).toHaveBeenCalledOnce();
    contents.emit('render-process-gone');
    await rejected;
  });
});
