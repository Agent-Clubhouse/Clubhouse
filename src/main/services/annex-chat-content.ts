import { isMediaRef } from '../../shared/chat';
import { readMedia } from './agent-runtime/chat-media';
import { ChatFileAccessError, readChatFilePreview } from './agent-runtime/chat-files';

import { MOBILE_CONTENT_MAX_BYTES } from '../../shared/annex-binary-limits';
export { MOBILE_CONTENT_MAX_BYTES } from '../../shared/annex-binary-limits';

/** No URLs or shell actions. The desktop preview policy resolves the path
 * (symlinks included) and performs the regular-file, type and size checks. */
export async function readMobileChatContent(query: URLSearchParams, agentId: string, enabled: () => boolean) {
  if (!enabled()) throw new Error('Rich content disabled');
  const mediaRef = query.get('mediaRef');
  const filePath = query.get('path');
  if ([...query.keys()].some((key) => key !== 'mediaRef' && key !== 'path')
    || query.getAll('mediaRef').length > 1 || query.getAll('path').length > 1
    || (mediaRef !== null) === (filePath !== null)) throw new Error('Invalid content request');
  if (mediaRef !== null && !isMediaRef(mediaRef)) throw new Error('Invalid reference');
  if (filePath !== null && (!filePath || filePath.length > 1024)) throw new Error('Invalid path');
  const content = mediaRef !== null
    ? { kind: 'image', name: mediaRef, ...await readMedia(agentId, mediaRef).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ChatFileAccessError('not_found');
      throw error;
    }) }
    : await readChatFilePreview(agentId, filePath!);
  if (!enabled()) throw new Error('Rich content disabled');
  const { data, ...metadata } = content;
  if (data && data.byteLength > MOBILE_CONTENT_MAX_BYTES) return { ...metadata, tooLarge: true };
  return { ...metadata, ...(data ? { base64: Buffer.from(data).toString('base64') } : {}) };
}
