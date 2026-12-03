import { MAX_STAT_PATHS, statChatPaths } from './agent-runtime/chat-files';
import { MobileLinkQueryError } from './annex-chat-links';

/** Read-only metadata, using desktop chip resolution and its batch cap. */
export async function readMobileChatStat(query: URLSearchParams, agentId: string, enabled: () => boolean) {
  if (!enabled()) throw new Error('Rich content disabled');
  const paths = query.getAll('path');
  if ([...query.keys()].some((key) => key !== 'path') || !paths.length || paths.length > MAX_STAT_PATHS
    || paths.some((candidate) => !candidate || candidate.length > 1024)) throw new MobileLinkQueryError('Invalid stat request');
  const results = await statChatPaths(agentId, paths);
  if (!enabled()) throw new Error('Rich content disabled');
  return { version: 1, paths: results.map(({ path, exists, kind }) => ({ path, exists, ...(exists && kind ? { kind } : {}) })) };
}
