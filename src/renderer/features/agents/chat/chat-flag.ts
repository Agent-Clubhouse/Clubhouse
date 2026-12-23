import { sessionFlag } from './session-flag';

/** Same gate as main: Chat is on unless the flag is saved off. A read that fails shows the terminal. */
export const { load: loadChatFlag, reset: resetChatFlag, useFlag: useChatFlag } = sessionFlag('chat');
