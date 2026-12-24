import { useEffect, useRef, useState } from 'react';

/** The connection a page reads over. */
export interface RemoteConnection {
  fingerprint: string;
  connected: boolean;
  generation: number;
}

interface Held<T> {
  value: T | null;
  error: string | null;
  loading: boolean;
  saving: boolean;
}

export interface RemoteRead<T> extends Held<T> {
  set: (value: T) => void;
  /** Read again; what is shown stays until the answer. */
  reload: () => Promise<void>;
  /**
   * Run a change, one at a time and only once there is a value. It answers how
   * to change what is shown by then, which may be newer than `value`; nothing
   * leaves that as it is. A read under way meanwhile may be of before the
   * change, so it is asked again.
   */
  save: (change: (value: T) => Promise<((current: T) => T) | void>, failed: string | ((err: unknown) => string)) => Promise<void>;
}

const nothing = <T>(): Held<T> => ({ value: null, error: null, loading: false, saving: false });

/**
 * Something a paired computer answers, read whenever it connects. It belongs to
 * that computer, connection and `question`: once one of them changes it is no
 * longer shown, and answers that are still to come are dropped.
 */
export function useRemoteRead<T>(
  { fingerprint, connected, generation }: RemoteConnection,
  read: () => Promise<T>,
  failed: string,
  question = '',
): RemoteRead<T> {
  const scope = JSON.stringify([fingerprint, connected, generation, question]);
  const [held, setHeld] = useState<Held<T> & { scope: string }>({ scope, ...nothing<T>() });
  const shown: Held<T> = held.scope === scope ? held : nothing();
  const latest = useRef(0);
  const reading = useRef(false);
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  const update = (change: Partial<Held<T>>) => setHeld((now) => (now.scope === scope ? { ...now, ...change } : now));

  const ask = async (before: Partial<Held<T>>) => {
    if (!connected) return;
    const mine = ++latest.current;
    const answer = (change: Partial<Held<T>>) => {
      if (mine !== latest.current) return;
      reading.current = false;
      update({ ...change, loading: false });
    };
    reading.current = true;
    update({ ...before, loading: true });
    try {
      const value = await read();
      answer({ value });
    } catch {
      // telemetry-exempt: shown to the user.
      answer({ error: failed });
    }
  };
  const reload = () => ask({ error: null });

  useEffect(() => {
    setHeld({ scope, ...nothing<T>() });
    void reload();
    return () => { latest.current++; reading.current = false; };
  }, [scope]);

  const save: RemoteRead<T>['save'] = async (change, failedToSave) => {
    if (!connected || shown.saving || shown.value === null) return;
    update({ saving: true, error: null });
    try {
      const apply = await change(shown.value);
      if (apply) setHeld((now) => (now.scope === scope && now.value !== null ? { ...now, value: apply(now.value) } : now));
    } catch (err) {
      // telemetry-exempt: shown to the user.
      update({ error: typeof failedToSave === 'string' ? failedToSave : failedToSave(err) });
    } finally {
      update({ saving: false });
      // Why the change failed stays shown.
      if (reading.current && scopeNow.current === scope) void ask({});
    }
  };

  return { ...shown, set: (value) => update({ value }), reload, save };
}

/** Refuse an answer that isn't what was asked for, as from another version. */
export async function answerOf<T>(answer: Promise<unknown>, isValid: (value: unknown) => value is T): Promise<T> {
  const value = await answer;
  if (!isValid(value)) throw new Error('Unexpected answer');
  return value;
}
