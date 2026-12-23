import { useEffect, useState } from 'react';
import { isGraduatedFlagOn } from '../../../../shared/graduated-flags';

/** One experimental setting, read once per app session: on unless it is saved off, and off when it can't be read. */
export function sessionFlag(key: string) {
  let promise: Promise<boolean> | null = null;
  /** The resolved flag, so panes mounted after the first load render the right view at once. */
  let value: boolean | null = null;

  const load = (): Promise<boolean> => {
    promise ??= Promise.resolve()
      .then(() => window.clubhouse.app.getExperimentalSettings())
      .then((s) => isGraduatedFlagOn(s, key))
      .catch(() => false)
      .then((v) => { value = v; return v; });
    return promise;
  };

  /** Forget the loaded flag (tests, the setting itself). */
  const reset = (): void => {
    promise = null;
    value = null;
  };

  /** The flag, or null until it has loaded once this app session. */
  const useFlag = (): boolean | null => {
    const [on, setOn] = useState(() => value);
    useEffect(() => {
      let cancelled = false;
      void load().then((v) => { if (!cancelled) setOn(v); });
      return () => { cancelled = true; };
    }, []);
    return on;
  };

  return { load, reset, useFlag };
}
