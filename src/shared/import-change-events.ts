/**
 * The change event for repository imports (#5470), so an open view reads them
 * again when one changed instead of on a timer.
 *
 * On `/ws` it goes only to a desktop whose live control connection agreed to
 * `IMPORT_CHANGE_EVENTS_FEATURE`. A phone never opens that connection and an
 * older desktop never agrees, so neither is ever sent one, and both keep
 * polling. It carries nothing: imports are read through the usual authorized route.
 */
export const IMPORT_CHANGE_EVENTS_FEATURE = 'import-change-events-v1';

/** An import on the sending computer started, moved on, finished or was retired. */
export const PROJECT_IMPORTS_CHANGED_EVENT = 'project-imports:changed';
