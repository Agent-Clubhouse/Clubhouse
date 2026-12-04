import { useRef, useState } from 'react';
import { confirmedWrite, SAVE_DRAFT_UNCONFIRMED } from './confirmedWrite';
import { sameSaved } from './sameSaved';

export type DraftSource = 'loading' | 'ready' | 'failed';

interface DraftState<T> {
  key: string;
  source: DraftSource;
  /** The last confirmed value. */
  base: T;
  value: T;
  saving: boolean;
  /** The line for the last save that wasn't confirmed. */
  error: string | null;
}

/**
 * One group of edits that waits for the save bar (#4352). Dirty is derived from
 * the value and the confirmed base. The draft belongs to `key`, what it edits:
 * under another key it reads as loading. Reading the same source again leaves
 * the edits in place until the new base arrives. A source that failed to read
 * has nothing to edit and refuses to save.
 */
export function useDraft<T>(key: string, empty: T, equals: (a: T, b: T) => boolean = sameSaved) {
  const blank = (): DraftState<T> => ({ key, source: 'loading', base: empty, value: empty, saving: false, error: null });
  const [state, setState] = useState<DraftState<T>>(blank);
  const current = state.key === key ? state : blank();
  /** Per key, moved when a save starts and ends: odd while one is out. */
  const marks = useRef(new Map<string, number>());
  const mark = () => marks.current.set(key, (marks.current.get(key) ?? 0) + 1);

  return {
    value: current.value,
    base: current.base,
    source: current.source,
    saving: current.saving,
    error: current.error,
    dirty: current.source === 'ready' && !equals(current.value, current.base),
    /** The source was read: it is the base now, and replaces the edits. */
    load: (base: T) => setState({ ...blank(), source: 'ready', base, value: base }),
    fail: () => setState({ ...blank(), source: 'failed' }),
    /** Call before a read. The check says it may still be applied: no save is out, nor started or ended since. */
    watch: () => {
      const at = marks.current.get(key) ?? 0;
      return () => at % 2 === 0 && (marks.current.get(key) ?? 0) === at;
    },
    /** A save made by the caller was confirmed: `saved` is the base now, and the edits stay. */
    commit: (saved: T) => setState((s) => (s.key === key ? { ...s, base: saved } : s)),
    edit: (change: Partial<T> | T) => setState((s) => {
      const from = s.key === key ? s : blank();
      const value = change && typeof change === 'object' ? { ...from.value, ...change } : change as T;
      return { ...from, value };
    }),
    discard: () => setState((s) => (s.key === key ? { ...s, value: s.base, error: null } : s)),
    /**
     * Writes the value, reads it back and compares. Unless that confirms it,
     * this throws, the edits and base stay as they were and `error` says so.
     * Edits made while it saves stay unsaved.
     */
    save: async (write: (value: T) => Promise<unknown>, readsBack: (value: T) => Promise<boolean>) => {
      if (current.source !== 'ready') throw new Error('Read the saved value before saving.');
      const sent = current.value;
      mark();
      setState((s) => (s.key === key ? { ...s, saving: true, error: null } : s));
      const confirmed = await confirmedWrite(() => write(sent), () => readsBack(sent)) === null;
      const line = confirmed ? null : SAVE_DRAFT_UNCONFIRMED;
      mark();
      setState((s) => (s.key === key ? { ...s, saving: false, error: line, base: confirmed ? sent : s.base } : s));
      if (line) throw new Error(line);
    },
  };
}
