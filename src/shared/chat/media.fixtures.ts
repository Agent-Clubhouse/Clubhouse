/** Small raster fixtures and legal padding for attachment boundary tests. */
import { crc32, deflateSync } from 'node:zlib';

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

export function pngFixture(width = 1, height = 1, byteLength?: number): Buffer {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const ihdr = pngChunk('IHDR', header);
  const idat = pngChunk('IDAT', deflateSync(Buffer.alloc((width * 4 + 1) * height)));
  const iend = pngChunk('IEND', Buffer.alloc(0));
  const png = Buffer.concat([signature, ihdr, idat, iend]);
  return byteLength === undefined ? png : padPng(png, byteLength);
}

export function padPng(png: Buffer, byteLength: number): Buffer {
  const padding = pngChunk('raNd', Buffer.alloc(byteLength - png.length - 12));
  return Buffer.concat([png.subarray(0, -12), padding, png.subarray(-12)]);
}

export function gifFixture(frameCount = 1, byteLength?: number): Buffer {
  const header = Buffer.from('47494638396101000100800000000000ffffff', 'hex');
  const frame = Buffer.from('2c0000000001000100000202440100', 'hex');
  const trailer = Buffer.from([0x3b]);
  const frames = Array.from({ length: frameCount }, () => frame);
  if (byteLength === undefined) return Buffer.concat([header, ...frames, trailer]);
  // A GIF comment extension can fill the body without changing its frames.
  const padding = Buffer.alloc(byteLength - header.length - frameCount * frame.length - 1);
  if (padding.length < 3 || padding.length === 4) throw new Error('GIF fixture size is too small');
  padding.set([0x21, 0xfe]);
  for (let i = 2; i < padding.length - 1;) {
    const remaining = padding.length - 1 - i;
    let length = Math.min(255, remaining - 1);
    if (remaining - length === 2) length--;
    padding[i] = length;
    i += length + 1;
  }
  return Buffer.concat([header, padding, ...frames, trailer]);
}

export const JPEG_2X3 = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJIBoKv/2Q==', 'base64');
export const WEBP_2X3 = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAYAAAAdQvKJUuv+BiOh/AAA=', 'base64');
export const ANIMATED_WEBP_2X3 = Buffer.from('UklGRogAAABXRUJQVlA4WAoAAAACAAAAAQAAAgAAQU5JTQYAAAAAAAAAAABBTk1GKgAAAAAAAAAAAAEAAAIAAGQAAAJWUDhMEQAAAC8BgAAAB1C8olS6/4GI6H8AAEFOTUYqAAAAAAAAAAAAAQAAAgAAZAAAAFZQOEwRAAAALwGAAAAHUNpO16P/gYjofwAA', 'base64');

export const ANIMATED_PNG_2X3 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAACAAAAAwAAAAAAAAAAAAEACgAAUa8H6AAAABVJREFUeJxj1Ki41MDAwMDABCJQGAAvZAH4HjkzsQAAABpmY1RMAAAAAQAAAAIAAAADAAAAAAAAAAAAAQAKAADK3O08AAAAGWZkQVQAAAACeJxjTKng+s/AwMDABCJQGAAuJQHrPz3nvAAAAABJRU5ErkJggg==', 'base64');
export const ANIMATED_PNG_WITH_POSTER_2X3 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAACGFjVEwAAAACAAAAAPONk3AAAAAVSURBVHicY2RgYPjPwMDAwAQiUBgAF1UBBW1EmIEAAAAaZmNUTAAAAAAAAAACAAAAAwAAAAAAAAAAAAEACgAAUa8H6AAAABlmZEFUAAAAAXicY9SouNTAwMDAwAQiUBgAL2QB+NNIkVAAAAAaZmNUTAAAAAIAAAACAAAAAwAAAAAAAAAAAAEACgAAvDnUAQAAABlmZEFUAAAAA3icY0yp4PrPwMDAwAQiUBgALiUB6ygVg3wAAAAASUVORK5CYII=', 'base64');

// Drop the second frame's control and data chunks. The original acTL and IEND remain.
export const INCOMPLETE_APNG_2X3 = Buffer.concat([
  ANIMATED_PNG_2X3.subarray(0, ANIMATED_PNG_2X3.lastIndexOf('fcTL') - 4),
  ANIMATED_PNG_2X3.subarray(-12),
]);
