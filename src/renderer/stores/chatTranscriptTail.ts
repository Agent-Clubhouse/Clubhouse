/**
 * Every chat view reads only the end of the transcript, its last this many
 * events; "Show earlier" loads the rest (#4463). A jump to something older
 * (Show in session, a subagent) loads the rest first. A resumed session
 * reloads the same way (#5366).
 */
export const CHAT_TRANSCRIPT_TAIL = 1500;
