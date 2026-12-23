import * as fsp from 'fs/promises';
import { fileURLToPath } from 'url';
import type { ContentBlock } from '../../shared/chat/events';
import { toPreWriteError } from '../../shared/chat/runtime';

export type ImageBlock = Extract<ContentBlock, { type: 'image' }>;

/** An image as base64: its inline data, or a local file read from `path` or a file: `uri`. `cli` names who can't take it. */
export async function imageData(block: ImageBlock, cli: string): Promise<string> {
  if (block.data) return block.data;
  const file = block.path ?? (block.uri?.startsWith('file:') ? fileURLToPath(block.uri) : undefined);
  if (!file) throw new Error(`${cli} chat can't attach an image from ${block.uri ?? 'nowhere'}: only inline data or local files`);
  return (await fsp.readFile(file)).toString('base64');
}

/** A message for a CLI that takes one text and its images apart. An image it can't take refuses the send. */
export async function textAndImages<T>(content: ContentBlock[], image: (block: ImageBlock) => Promise<T>, attemptId?: string): Promise<{ text: string; images: T[] }> {
  const text = content
    .map((b) => (b.type === 'text' ? b.text : b.type === 'file' ? b.path : b.type === 'resource' ? b.text ?? b.uri : ''))
    .filter(Boolean)
    .join('\n');
  try {
    return { text, images: await Promise.all(content.filter((b): b is ImageBlock => b.type === 'image').map(image)) };
  } catch (err) {
    throw toPreWriteError(err, 'invalid_image', attemptId);
  }
}
