/**
 * Words and small calculations for the Dispatcher's Inspect tab (#3912). Kept
 * apart from the component so the rules (what counts as this session, what a
 * refusal means) are tested on their own.
 */
import type { DispatcherRole } from '../../../../shared/dispatcher-behavior';
import type { InspectorMemoryAccessEntry, InspectorSessions } from '../../../../shared/dispatcher-inspector';

/** A file the inspector wouldn't show, by its code. Sentences, so a row reads on its own. */
const FILE_ERRORS: Record<string, string> = {
  link: 'Not shown. Something in its path is a link, and the inspector never follows links.',
  not_file: 'Not shown. It isn’t a plain file.',
  too_large: 'Not shown. It is larger than the inspector reads.',
  changed: 'Not shown. It changed while it was being read. Refresh to try again.',
  hard_link: 'Not shown. It has more than one hard link, so its content may come from outside the Dispatcher’s folder.',
  outside: 'Not shown. This CLI names a file outside the Dispatcher’s folder.',
  invalid: 'The record couldn’t be read as a valid access record.',
  unreadable: 'Couldn’t be read.',
};

export function fileErrorText(code: string): string {
  return FILE_ERRORS[code] ?? FILE_ERRORS.unreadable;
}

/** What a rejected call says. Main rejects with `dispatcher_inspector:<code>` and nothing else. */
const REQUEST_ERRORS: Record<string, string> = {
  debug_off: 'Dispatcher debug is off.',
  missing: 'It isn’t there any more. Refresh to see what is.',
  no_agent: 'That part of the Dispatcher hasn’t been created yet.',
  invalid_request: 'That can’t be shown.',
};

export function requestErrorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = /dispatcher_inspector:([a-z_]+)/.exec(message)?.[1];
  if (!code) return 'Couldn’t load this.';
  return REQUEST_ERRORS[code] ?? fileErrorText(code);
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * When "this session" began: the earliest start among the roles that are
 * running, since both share one access record. Null when neither runs.
 */
export function sessionSince(sessions: InspectorSessions | null | undefined): number | null {
  if (!sessions) return null;
  const starts = (['work', 'chat'] as DispatcherRole[])
    .map((role) => sessions[role].startedAt)
    .filter((t): t is number => typeof t === 'number');
  return starts.length ? Math.min(...starts) : null;
}

export interface SessionMarks {
  read: boolean;
  written: boolean;
}

/** Whether a page was read or written at or after the session start. */
export function sessionMarks(entry: InspectorMemoryAccessEntry | undefined, since: number | null): SessionMarks {
  if (!entry || since === null) return { read: false, written: false };
  return { read: (entry.lastRead ?? -1) >= since, written: (entry.lastWrite ?? -1) >= since };
}

export function sessionMarkText(marks: SessionMarks): string | null {
  if (marks.read && marks.written) return 'Read and written this session';
  if (marks.read) return 'Read this session';
  if (marks.written) return 'Written this session';
  return null;
}
