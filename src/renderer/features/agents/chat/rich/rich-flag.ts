import { sessionFlag } from '../session-flag';

/** The experimental settings key for rich chat content (#2349). */
export const RICH_CHAT_CONTENT_FLAG = 'richChatContent';

const flag = sessionFlag(RICH_CHAT_CONTENT_FLAG);
export const { load: loadRichChatContentFlag, reset: resetRichChatContentFlag } = flag;

/** Whether rich chat content is on; false until the setting has loaded, so a saved off never shows rich content. */
export function useRichChatContent(): boolean {
  return flag.useFlag() === true;
}
