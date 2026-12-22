/**
 * Main asks the window, before quitting, whether it holds unsaved edits: the
 * renderer cancels this DOM event when it does (#6130).
 */
export const UNSAVED_CHANGES_QUERY_EVENT = 'clubhouse:unsaved-changes-query';
