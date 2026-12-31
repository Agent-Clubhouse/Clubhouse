import { describe, expect, it, vi } from 'vitest';
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES } from '../../../shared/chat';
import { fitChatImage } from './chat-image-fit';

vi.mock('electron', () => ({ nativeImage: { createFromBuffer: vi.fn() } }));

const SIZE = { width: 320, height: 200 };
function png(width: number, height: number, length = 45): Buffer {
  const data = Buffer.alloc(length);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(data);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  data.write('IEND', 37);
  return data;
}
function jpeg(width: number, height: number, length = 12): Buffer {
  const data = Buffer.alloc(length);
  Buffer.from('ffd8ffc0000b08', 'hex').copy(data);
  data.writeUInt16BE(height, 7);
  data.writeUInt16BE(width, 9);
  return data;
}

interface CodecOptions {
  alpha?: number;
  jpegFits?: (width: number, quality: number) => boolean;
  pngFits?: (width: number) => boolean;
  size?: typeof SIZE;
}

function codec({ alpha = 255, jpegFits = () => true, pngFits = () => true, size = SIZE }: CodecOptions = {}) {
  const toJPEG = vi.fn((width: number, height: number, quality: number) =>
    jpeg(width, height, jpegFits(width, quality) ? CHAT_IMAGE_MAX_BYTES : CHAT_IMAGE_MAX_BYTES + 1));
  const toPNG = vi.fn((width: number, height: number) =>
    png(width, height, pngFits(width) ? CHAT_IMAGE_MAX_BYTES : CHAT_IMAGE_MAX_BYTES + 1));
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

const source = () => png(SIZE.width, SIZE.height, CHAT_IMAGE_MAX_BYTES + 1);
const noDecode = vi.fn(() => { throw new Error('Unexpected decoder call'); });

describe('chat image fitting', () => {
  it('passes the exact bytes and format through at the wire boundary without decoding', async () => {
    const original = png(SIZE.width, SIZE.height, CHAT_IMAGE_MAX_BYTES);
    const result = await fitChatImage(original, noDecode);
    expect(result).toEqual({ data: original, mimeType: 'image/png', dimensions: SIZE });
    expect(result.data).toBe(original);
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('accepts the exact source cap and rejects a source one byte over it before decoding', async () => {
    const { decode } = codec();
    expect((await fitChatImage(png(SIZE.width, SIZE.height, CHAT_IMAGE_SOURCE_MAX_BYTES), decode)).mimeType).toBe('image/jpeg');
    expect(decode).toHaveBeenCalledOnce();
    await expect(fitChatImage(Buffer.alloc(CHAT_IMAGE_SOURCE_MAX_BYTES + 1), noDecode)).rejects.toThrow(expect.objectContaining({ statusCode: 413, code: 'too_large' }));
    expect(noDecode).not.toHaveBeenCalled();
  });

  it.each([[30_000, 30_000], [16_385, 1], [8000, 8001]])('blocks a %i × %i header even when the body is under the wire limit', async (width, height) => {
    await expect(fitChatImage(png(width, height), noDecode)).rejects.toThrow(expect.objectContaining({ code: 'image_dimensions_too_large' }));
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('rejects unreadable and zero dimensions, SVG and invalid magic before decoding', async () => {
    for (const invalid of [png(0, 25, CHAT_IMAGE_MAX_BYTES + 1), Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(CHAT_IMAGE_MAX_BYTES)])]) {
      await expect(fitChatImage(invalid, noDecode)).rejects.toThrow(expect.objectContaining({ code: 'invalid_image' }));
    }
    for (const invalid of [Buffer.from('<svg/>'), Buffer.from('not an image')]) {
      await expect(fitChatImage(invalid, noDecode)).rejects.toThrow(expect.objectContaining({ code: 'unsupported_image' }));
    }
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('blocks a WebP frame whose encoded dimensions disagree with the advertised canvas', async () => {
    const extended = Buffer.from('524946462400000057454250565038580a000000000000003f00003f00005650384c050000002f0000000000', 'hex');
    const oversized = Buffer.alloc(CHAT_IMAGE_MAX_BYTES + 1);
    extended.copy(oversized);
    await expect(fitChatImage(oversized, noDecode)).rejects.toThrow(expect.objectContaining({ code: 'invalid_image' }));
    expect(noDecode).not.toHaveBeenCalled();
  });

  it('rejects oversized GIF, WebP and PNG animation before decoding and preserves the small GIF', async () => {
    const frame = Buffer.from('2c0000000001000100000202440100', 'hex');
    const gif = Buffer.concat([Buffer.from('47494638396101000100800000000000ffffff', 'hex'), frame, frame, Buffer.from([0x3b])]);
    const webp = Buffer.from('524946461600000057454250565038580a00000002000000000000000000', 'hex');
    const apng = png(1, 1);
    apng.write('acTL', 37);
    expect((await fitChatImage(gif, noDecode)).data).toBe(gif);
    for (const animation of [gif, webp, apng]) {
      const oversized = Buffer.alloc(CHAT_IMAGE_MAX_BYTES + 1);
      animation.copy(oversized);
      await expect(fitChatImage(oversized, noDecode)).rejects.toThrow(expect.objectContaining({ code: 'animated_image_too_large', statusCode: 422 }));
    }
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
    const fitted = await fitChatImage(png(size.width, size.height, CHAT_IMAGE_MAX_BYTES + 1), decode);
    expect(fitted.dimensions).toMatchObject({ height: 52 });
    expect(fitted.dimensions?.width).toBeGreaterThanOrEqual(647);
    expect(fitted.dimensions?.width).toBeLessThanOrEqual(650);
  });
});
