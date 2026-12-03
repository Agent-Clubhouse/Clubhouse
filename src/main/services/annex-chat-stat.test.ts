import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('./agent-runtime/chat-files', () => ({ MAX_STAT_PATHS: 200, statChatPaths: vi.fn() }));
import { statChatPaths } from './agent-runtime/chat-files';
import { readMobileChatStat } from './annex-chat-stat';
beforeEach(() => vi.clearAllMocks());
it('rejects oversized and invalid queries before IO', async () => {
  for (const query of ['', 'other=x', 'path=', new URLSearchParams(Array.from({ length: 201 }, () => ['path', 'a.md'])).toString()]) {
    await expect(readMobileChatStat(new URLSearchParams(query), 'agent', () => true)).rejects.toThrow();
  }
  expect(statChatPaths).not.toHaveBeenCalled();
});
it('gates before and after IO and strips all content and extra metadata', async () => {
  vi.mocked(statChatPaths).mockResolvedValue([{ path: 'a.md', exists: true, kind: 'text', size: 99, name: 'a.md' }]);
  const query = new URLSearchParams('path=a.md');
  await expect(readMobileChatStat(query, 'agent', () => false)).rejects.toThrow();
  expect(statChatPaths).not.toHaveBeenCalled();
  expect(await readMobileChatStat(query, 'agent', () => true)).toEqual({ version: 1, paths: [{ path: 'a.md', exists: true, kind: 'text' }] });
  await expect(readMobileChatStat(query, 'agent', vi.fn().mockReturnValueOnce(true).mockReturnValue(false))).rejects.toThrow();
});
