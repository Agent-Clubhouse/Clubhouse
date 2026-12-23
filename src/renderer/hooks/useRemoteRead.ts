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
  /** Run a change and show what it answers. One at a time, and only once there is a value. */
  save: (change: (value: T) => Promise<T>, failed: string | ((err: unknown) => string)) => Promise<void>;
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
  const update = (change: Partial<Held<T>>) => setHeld((now) => (now.scope === scope ? { ...now, ...change } : now));

  const reload = async () => {
    if (!connected) return;
    const mine = ++latest.current;
    const answer = (change: Partial<Held<T>>) => { if (mine === latest.current) update({ ...change, loading: false }); };
    update({ loading: true, error: null });
    try {
      const value = await read();
      answer({ value });
    } catch {
      // telemetry-exempt: shown to the user.
      answer({ error: failed });
    }
  };

  useEffect(() => {
    setHeld({ scope, ...nothing<T>() });
    void reload();
    return () => { latest.current++; };
  }, [scope]);

  const save: RemoteRead<T>['save'] = async (change, failedToSave) => {
    if (!connected || shown.saving || shown.value === null) return;
    update({ saving: true, error: null });
    try {
      update({ value: await change(shown.value) });
    } catch (err) {
      // telemetry-exempt: shown to the user.
      update({ error: typeof failedToSave === 'string' ? failedToSave : failedToSave(err) });
    } finally {
      update({ saving: false });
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
